// Connectors panel — curated OAuth-only catalog of MCP-based integrations.
//
// Layout: a single scrollable grid view with two stacked sections — connected on top,
// available below, with category chips filtering the available section.
// Both groups hide themselves when empty.
//
// Click model: only the action buttons on a card are clickable. Clicking elsewhere on a card
// does nothing — users routinely hovered over cards to read descriptions and the old whole-card
// click handler was firing OAuth flows by accident. Buttons stop propagation as a defence in
// depth.
//
// OAuth flow UX: clicking Connect asks main to open the system browser, then the IPC returns
// immediately. The custom-scheme callback finishes exchange + provisioning independently and
// pushes `connectors:oauth-callback` when the user returns and `connectors:oauth-result` when the
// network work finishes. The card shows launch feedback until the result, independently of the
// two-second duplicate-click throttle. When the throttle expires the spinner remains but the button
// becomes clickable, so a browser launch that did not navigate can be retried. A callback starts a
// second busy phase until exchange + provisioning completes. Authorization expiry only clears
// busy feedback; it does not show an alert or count an abandoned flow as a connection failure.

const _connectorsLog = createLogger('connectors');
// Older caches can contain CLI connection states imported from another device.
const _CONNECTORS_RENDER_CACHE_VERSION = 4;
const _CONNECTORS_RENDER_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const _OAUTH_LAUNCH_THROTTLE_MS = 2000;
let _connectorsLegacyCachePurged = false;

function _connectorRequiresCredits(entry) {
  return !!(entry && entry.requires_credits === true);
}

function _connectorSetupRequirement(entry) {
  const requirement = entry && entry.connection_setup && entry.connection_setup.requirement;
  return requirement === 'provider_application' || requirement === 'business_qualification'
    ? requirement
    : '';
}

function _connectorCardBadges(entry) {
  const badges = [];
  if (_connectorRequiresCredits(entry)) {
    badges.push(`<span class="connector-card-credit-badge is-credit">${escapeHtml(t('connectors.badge.credits_required'))}</span>`);
  }
  const requirement = _connectorSetupRequirement(entry);
  if (requirement) {
    const key = requirement === 'business_qualification'
      ? 'connectors.badge.business_qualification'
      : 'connectors.badge.provider_setup';
    badges.push(`<span class="connector-card-credit-badge is-setup ${escapeHtml(requirement)}" title="${escapeHtml(t(key))}">${escapeHtml(t('connectors.badge.setup_required'))}</span>`);
  }
  return badges.length ? `<div class="connector-card-badges">${badges.join('')}</div>` : '';
}

function _connectorUnconnectedActionLabel(entry) {
  return _connectorSetupRequirement(entry)
    ? t('connectors.action.review_requirements')
    : t('connectors.action.connect');
}

function _connectorSupportsSetupAssist(entry) {
  if (!entry || entry._custom || _isConnectorVisibleDisabled(entry) || entry.unavailable_reason) return false;
  const setup = entry.connection_setup;
  if (entry.auth_mode === 'local_cli' || _connectorSetupRequirement(entry)
      || (setup && Array.isArray(setup.fields) && setup.fields.length)) return true;
  return (entry.connection_variants || []).some((variant) => {
    const child = _catalogEntryById(variant.catalog_id);
    return child && (child.auth_mode === 'local_cli' || _connectorSetupRequirement(child)
      || (child.connection_setup && child.connection_setup.fields && child.connection_setup.fields.length));
  });
}

const _connectorSetupAssistPending = new Set();

/** Start a separate task without consuming composer drafts or protected form values. */
async function _assistConnectorSetup(entry, button, onReady) {
  if (!_connectorSupportsSetupAssist(entry) || _connectorSetupAssistPending.has(entry.id)) return;
  if (!ensureModelConfigured()) return;
  _connectorSetupAssistPending.add(entry.id);
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
  let cid = '';
  let started = false;
  try {
    const name = _connectorDisplayName(entry) || entry.id;
    const request = t('connectors.setup.assist_request', { name, id: entry.id });
    const res = await apiFetch('/api/conversations/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'normal', title: t('connectors.setup.assist_title', { name }),
        assistance: { kind: 'connector_setup', connector_id: entry.id },
      }),
    });
    const data = await res.json();
    cid = data && data.ok && data.conversation && data.conversation.conversation_id;
    if (!cid) throw new Error('conversation_create_failed');
    _cacheCreatedConversation(data.conversation);
    renderConversationList();
    if (typeof onReady === 'function') onReady();
    setView('conversation', cid, { skipLoad: true });
    _restoreDraft(cid);
    setChatRecipient('conversation', { kind: 'commander' });
    const result = await sendInConversation(cid, request, { title_text: request }, {
      onStarted: () => { started = true; },
    });
    if (!started && (!result || !result.started)) throw new Error('send_not_started');
  } catch (_) {
    // Started turns already own their visible error/retry path.
    if (!started) {
      if (cid && currentCid === cid) {
        const input = document.getElementById('chat-input');
        if (input && !composerText(input)) {
          composerSetText(input, t('connectors.setup.assist_request', {
            name: _connectorDisplayName(entry) || entry.id, id: entry.id,
          }));
          composerNotify(input);
        }
      }
      await uiAlert(t('connectors.setup.assist_failed'));
    }
  } finally {
    _connectorSetupAssistPending.delete(entry.id);
    if (button) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
}

function _connectorErrorType(err) {
  const msg = String((err && (err.message || err.error)) || err || '').toLowerCase();
  if (/timeout|timed out/.test(msg)) return 'timeout';
  if (/network|fetch failed|econnreset|econnrefused|eai_again|enotfound/.test(msg)) return 'network';
  if (/cancelled|canceled|superseded/.test(msg)) return 'cancelled';
  if (/auth|grant|scope|oauth/.test(msg)) return 'auth';
  return 'exception';
}

function _connectorOperationErrorCode(errLike, fallback) {
  const raw = errLike && (errLike.error_code || errLike.code);
  if (typeof raw === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(raw)) return raw;
  return fallback;
}

function _connectorFailureDetail(errLike, fallbackCode) {
  return {
    error_code: _connectorOperationErrorCode(errLike, fallbackCode),
    error_type: _connectorErrorType(errLike),
  };
}

const CONNECT_CANCEL_CODES = new Set(['user_cancelled', 'superseded']);

function _isConnectCancel(errLike) {
  const code = errLike && typeof errLike.code === 'string' ? errLike.code : '';
  if (code && CONNECT_CANCEL_CODES.has(code)) return true;
  if (code && code !== 'unknown' && code !== 'E_UNKNOWN') return false;
  const msg = String((errLike && (errLike.error || errLike.message)) || '').toLowerCase();
  return msg.includes('superseded') || msg.includes('cancelled') || msg.includes('canceled');
}

function _isConnectTimeout(errLike) {
  return _connectorStructuredErrorCode(errLike) === 'e_network_timeout' || _connectorErrorType(errLike) === 'timeout';
}

function _handleConnectFailure(errLike, entry) {
  if (_isConnectCancel(errLike) || _isConnectTimeout(errLike)) return;
  _showConnectorOAuthError(errLike, entry);
}

let _connectorsState = {
  catalog: [],
  instances: [],
  loading: false,
  /** Per-card busy flag for in-app retry operations. OAuth callback finalization is tracked
   *  separately by `_oauthCallbackAttempts`. */
  connecting: new Set(),
};
let _connectorsSearchQuery = '';
let _connectorsActiveCategory = '';
let _connectorsHighlightedId = '';
let _connectorsHighlightTimer = null;

// Reuse the Agent category vocabulary with a connector-specific browse order. Classify the
// exposed capability: General holds cross-domain services, Office holds work/organization flows,
// and E-commerce holds storefront, merchandise, fulfillment, and store-specific marketing.
// The connector protocol's legacy categories remain intact.
const _CONNECTOR_CATEGORY_CODES = ['ecommerce', 'office', 'rnd', 'creation', 'data', 'education', 'general'];
const _CONNECTOR_CATEGORY_BY_ID = {
  'google-classroom': 'education',

  // Product design, localization, application membership, and development activity.
  linear: 'rnd',
  atlassian: 'rnd',
  memberstack: 'rnd',
  figma: 'rnd',
  zeplin: 'rnd',
  productboard: 'rnd',
  crowdin: 'rnd',
  wakatime: 'rnd',

  // Content authoring and publishing, including social and newsletter channels.
  webflow: 'creation',
  canva: 'creation',
  contentful: 'creation',
  facebook: 'creation',
  instagram: 'creation',
  linkedin: 'creation',
  pinterest: 'creation',
  reddit: 'creation',
  twitch: 'creation',
  youtube: 'creation',
  kit: 'creation',

  'google-analytics': 'data',
  segment: 'data',

  // Office suites, meetings, customer operations, marketing, and business accounting.
  feishu: 'office',
  lark: 'office',
  dingtalk: 'office',
  wecom: 'office',
  gsheets: 'office',
  'google-meet': 'office',
  'microsoft-teams': 'office',
  roam: 'office',
  webex: 'office',
  zoom: 'office',
  hubspot: 'office',
  salesforce: 'office',
  intercom: 'office',
  zendesk: 'office',
  mailchimp: 'office',
  'active-campaign': 'office',
  'customer-io': 'office',
  'constant-contact': 'office',
  'google-ads': 'office',
  'pinterest-ads': 'office',
  'reddit-ads': 'office',
  quickbooks: 'office',
  quaderno: 'office',
  taxjar: 'office',
  xero: 'office',
  netsuite: 'office',
  freshbooks: 'office',
  moneybird: 'office',
  harvest: 'office',
  apaleo: 'office',
  blackbaud: 'office',
  servicem8: 'office',
  eventbrite: 'office',

  // Payment services are shared infrastructure; storefront subscriptions/licenses stay E-commerce.
  stripe: 'general',
  paypal: 'general',
  'paypal-sandbox': 'general',
  square: 'general',
  'btcpay-server': 'general',
  hitpay: 'general',
  poof: 'general',
  reloadly: 'general',

  // File storage, delivery, links, forms, and personal utilities work across domains.
  gdrive: 'general',
  onedrive: 'general',
  box: 'general',
  dropbox: 'general',
  'google-photos': 'general',
  sendgrid: 'general',
  dub: 'general',
  linkhut: 'general',
  typeform: 'general',
  addresszen: 'general',
  splitwise: 'general',
  ynab: 'general',
  exist: 'general',
  yandex: 'general',
  'cdr-platform': 'general',
};
const _CONNECTOR_CATEGORY_ALIASES = {
  commerce: 'ecommerce',
  developer: 'rnd',
  productivity: 'office',
  communication: 'general',
  search: 'general',
};

function _connectorCategoryCode(entry) {
  if (!entry || entry._custom) return 'general';
  const assigned = Object.prototype.hasOwnProperty.call(_CONNECTOR_CATEGORY_BY_ID, entry.id)
    ? _CONNECTOR_CATEGORY_BY_ID[entry.id] : '';
  if (assigned) return assigned;
  if (_CONNECTOR_CATEGORY_CODES.includes(entry.category)) return entry.category;
  return Object.prototype.hasOwnProperty.call(_CONNECTOR_CATEGORY_ALIASES, entry.category)
    ? _CONNECTOR_CATEGORY_ALIASES[entry.category] : 'general';
}

function _renderConnectorCategories(items) {
  const present = new Set(items.map((item) => _connectorCategoryCode(item.entry)));
  if (_connectorsActiveCategory && !present.has(_connectorsActiveCategory)) {
    _connectorsActiveCategory = '';
  }
  const host = document.getElementById('connectors-categories');
  if (!host) return;
  if (!items.length) {
    host.innerHTML = '';
    return;
  }
  const codes = ['', ..._CONNECTOR_CATEGORY_CODES.filter((code) => present.has(code))];
  host.innerHTML = codes.map((code) => {
    const active = code === _connectorsActiveCategory;
    const label = code ? t(`connectors.category.${code}`) : t('marketplace.all');
    return `<button type="button" class="marketplace-chip${active ? ' is-active' : ''}" data-connectors-cat="${code}" aria-pressed="${active}">${escapeHtml(label)}</button>`;
  }).join('');
  host.querySelectorAll('[data-connectors-cat]').forEach((button) => {
    button.addEventListener('click', () => {
      _connectorsActiveCategory = button.dataset.connectorsCat || '';
      _renderConnectorsGrid();
      host.querySelector(`[data-connectors-cat="${_connectorsActiveCategory}"]`)?.focus();
    });
  });
}

let _connectorSetupDialogOpen = false;
// Correlates an accepted start with the later callback/result push. Entries
// intentionally remain when no callback arrives so a foreign result cannot
// mutate the card state.
const _pendingConnectAttempts = new Map();
// `catalog_id → { token, attemptId, timeoutId, throttled }` for browser-launch feedback. Feedback
// remains until launch failure, callback, or result; `throttled` independently blocks another
// click for two seconds. Clearing either concern never cancels main-process OAuth/result tracking.
const _oauthLaunchAttempts = new Map();
let _oauthLaunchToken = 0;
// `catalog_id → attempt_id` only while a provider callback is being exchanged/provisioned.
// Keeping the attempt id prevents a late result from an older superseded flow from clearing a
// newer callback's spinner on the same card.
const _oauthCallbackAttempts = new Map();
// Device-local CLI preparation is separate from account authorization. Each card has at most one
// explicit preflight/install phase, and a failed install remains visible until retry or success.
const _localCliInstallPhases = new Map();
const _localCliInstallErrors = new Map();
let _connectorsLoadSeq = 0;
const _connectorCardRenderKeys = new WeakMap();
let _closeConnectorCardMenu = null;

function _connectorsRenderCacheKey() {
  const uid = (typeof currentUserId === 'string' && currentUserId)
    ? currentUserId
    : ((typeof globalThis.currentUserId === 'string' && globalThis.currentUserId) ? globalThis.currentUserId : 'local');
  return `orkas.connectors.renderCache.v${_CONNECTORS_RENDER_CACHE_VERSION}.${uid}`;
}

function _purgeLegacyConnectorsRenderCaches() {
  if (_connectorsLegacyCachePurged) return;
  _connectorsLegacyCachePurged = true;
  try {
    const prefix = 'orkas.connectors.renderCache.v';
    const currentPrefix = `orkas.connectors.renderCache.v${_CONNECTORS_RENDER_CACHE_VERSION}.`;
    const doomed = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix) && !key.startsWith(currentPrefix)) doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
  } catch (_) { /* localStorage unavailable / quota — skip */ }
}

function _sanitizeConnectorArray(value, options = {}) {
  const arr = Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : [];
  if (!options.dropErrored) return arr;
  return arr.filter((item) => !(item.status && item.status.kind === 'error'));
}

function _readConnectorsRenderCache() {
  try {
    const raw = localStorage.getItem(_connectorsRenderCacheKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== _CONNECTORS_RENDER_CACHE_VERSION) return null;
    if (Date.now() - Number(parsed.updated_at || 0) > _CONNECTORS_RENDER_CACHE_TTL_MS) return null;
    const catalog = _sanitizeConnectorArray(parsed.catalog);
    const instances = _sanitizeConnectorArray(parsed.instances, { dropErrored: true });
    if (!catalog.length && !instances.length) return null;
    return { catalog, instances };
  } catch (_) {
    return null;
  }
}

function _hydrateConnectorsRenderCache() {
  if (_connectorsState.catalog.length || _connectorsState.instances.length) return false;
  const cached = _readConnectorsRenderCache();
  if (!cached) return false;
  _connectorsState.catalog = cached.catalog;
  _connectorsState.instances = cached.instances;
  return true;
}

function _persistConnectorsRenderCache() {
  if (!_connectorsState.catalog.length && !_connectorsState.instances.length) return;
  try {
    localStorage.setItem(_connectorsRenderCacheKey(), JSON.stringify({
      version: _CONNECTORS_RENDER_CACHE_VERSION,
      updated_at: Date.now(),
      catalog: _connectorsState.catalog,
      instances: _sanitizeConnectorArray(_connectorsState.instances, { dropErrored: true }),
    }));
  } catch (_) { /* localStorage unavailable / quota — skip */ }
}

let _connectorsLatestLoad = null;
async function loadConnectors() {
  let loading = _refreshConnectors();
  _connectorsLatestLoad = loading;
  // A tab-entry refresh can supersede an explicit navigation load. Its caller
  // still needs the final grid before focusing a card, rather than the stale
  // request's early return. Follow newer loads without issuing another fetch.
  for (;;) {
    await loading;
    if (loading === _connectorsLatestLoad) return;
    loading = _connectorsLatestLoad;
  }
}

async function _refreshConnectors() {
  const seq = ++_connectorsLoadSeq;
  _purgeLegacyConnectorsRenderCaches();
  _hydrateConnectorsRenderCache();
  _connectorsState.loading = true;
  _renderConnectorsGrid();
  try {
    const [catRes, listRes] = await Promise.all([
      window.orkas.invoke('connectors.catalog', {}).catch((err) => ({ ok: false, error: err })),
      window.orkas.invoke('connectors.list', {}).catch((err) => ({ ok: false, error: err })),
    ]);
    if (seq !== _connectorsLoadSeq) return;
    if (catRes && catRes.ok && Array.isArray(catRes.catalog)) {
      _connectorsState.catalog = catRes.catalog;
    } else {
      _connectorsLog.warn('catalog failed', { error_type: _connectorErrorType(catRes && catRes.error) });
    }
    if (listRes && listRes.ok && Array.isArray(listRes.instances)) {
      _connectorsState.instances = listRes.instances;
    } else {
      _connectorsLog.warn('list failed', { error_type: _connectorErrorType(listRes && listRes.error) });
    }
    _persistConnectorsRenderCache();
  } catch (err) {
    _connectorsLog.warn('list failed', { error_type: _connectorErrorType(err) });
  } finally {
    if (seq === _connectorsLoadSeq) {
      _connectorsState.loading = false;
      _renderConnectorsGrid();
    }
  }
}

/** Re-verify installed connectors on panel entry, then re-render with the real outcome.
 *
 *  Deliberately NOT awaited by `loadConnectors`: verification opens real connections and can take
 *  seconds, and the panel must paint immediately from persisted state. Cards start on their last
 *  known status and settle onto the verified one — a dead connector flips to the amber
 *  "未验证 · <reason>" card instead of sitting there green forever.
 *
 *  Cost is bounded in the manager (`verifyUsableConnectors`), not here: rows with a live connection
 *  or a recent successful connect are skipped, and concurrent runs coalesce. Fire-and-forget is
 *  safe — a failure just leaves the persisted status on screen. */
async function verifyConnectors() {
  const seq = _connectorsLoadSeq;
  try {
    const res = await window.orkas.invoke('connectors.verify', {});
    // A newer load superseded us — its own verify pass owns the screen now.
    if (seq !== _connectorsLoadSeq) return;
    if (res && res.ok && Array.isArray(res.instances)) {
      _connectorsState.instances = res.instances;
      _persistConnectorsRenderCache();
      _renderConnectorsGrid();
    }
  } catch (err) {
    _connectorsLog.warn('connector verification failed', { error_type: _connectorErrorType(err) });
  }
}

function _instanceById(id) {
  return _connectorsState.instances.find((i) => i.id === id) || null;
}

function _catalogEntryById(id) {
  return _connectorsState.catalog.find((entry) => entry && entry.id === id) || null;
}

function _connectorDisplayName(entry) {
  if (!entry) return '';
  const lang = (typeof getLang === 'function') ? getLang() : 'en';
  return String(lang).startsWith('zh')
    ? (entry.display_name_zh || entry.display_name || entry.id || '')
    : (entry.display_name_en || entry.display_name || entry.id || '');
}

// Chat configure cards name the connector they open. They read the page catalog when it is
// loaded, else the page's render cache, else one catalog fetch per session; none of these
// changes Connectors page state. A compatibility child is labeled as the card it opens.
let _connectorNavCatalog = null;
let _connectorNavCatalogLoad = null;

// The shipped raster is resolved by a fixed renderer-owned asset identifier.
const _OPENSEO_ICON_HTML = '<img src="assets/connectors/openseo.png" alt="">';

function _connectorNavTargetIn(catalog, id) {
  const find = (key) => catalog.find((entry) => entry && entry.id === key) || null;
  let entry = find(id);
  if (entry && entry.catalog_parent_id) entry = find(entry.catalog_parent_id) || entry;
  const name = _connectorDisplayName(entry);
  if (!name) return null;
  if (entry.id === 'openseo' && entry.icon_asset === 'openseo') return { name, iconHtml: _OPENSEO_ICON_HTML };
  const iconSvg = typeof sanitizeSvgIconHtml === 'function' ? sanitizeSvgIconHtml(entry.icon_svg) : '';
  return { name, iconSvg };
}

window.connectorNavTarget = function connectorNavTarget(id) {
  const targetId = String(id || '').trim();
  if (!targetId) return null;
  if (_connectorsState.catalog.length) return _connectorNavTargetIn(_connectorsState.catalog, targetId);
  if (!_connectorNavCatalog) {
    const cached = _readConnectorsRenderCache();
    if (cached && cached.catalog.length) _connectorNavCatalog = cached.catalog;
  }
  return _connectorNavCatalog ? _connectorNavTargetIn(_connectorNavCatalog, targetId) : null;
};

window.loadConnectorNavTarget = async function loadConnectorNavTarget(id) {
  const now = window.connectorNavTarget(id);
  if (now) return now;
  if (!_connectorNavCatalogLoad) {
    _connectorNavCatalogLoad = Promise.resolve()
      .then(() => window.orkas.invoke('connectors.catalog', {}))
      .then((res) => (res && res.ok && Array.isArray(res.catalog) ? _sanitizeConnectorArray(res.catalog) : null))
      .catch(() => null)
      .then((catalog) => {
        // A failed fetch may be retried by a later card; a completed one is reused.
        if (catalog) _connectorNavCatalog = catalog;
        else _connectorNavCatalogLoad = null;
        return catalog;
      });
  }
  await _connectorNavCatalogLoad;
  return window.connectorNavTarget(id);
};

// Connector catalog copy supports all UI locales; agent/skill description fallback is separate.
function _connectorCopy(item, field, lang) {
  if (!item) return '';
  const currentLanguage = (typeof getLang === 'function') ? getLang() : 'en';
  const normalizeCopyLocale = value => {
    const tag = String(value).toLowerCase().replace(/_/g, '-');
    return ['zh-tw', 'pt-pt', 'es-419'].includes(tag) ? tag : tag.split('-')[0];
  };
  const locale = normalizeCopyLocale(lang || currentLanguage);
  // Renderer-only copy leaves shared catalog setup guidance and model tool output intact.
  if (field === 'description' && item.id && !item._custom && typeof t === 'function'
      && locale === normalizeCopyLocale(currentLanguage)) {
    const key = `connectors.catalog.${item.id}.description`;
    const translated = t(key);
    if (translated && translated !== key) return translated;
  }
  return item[`${field}_${locale}`] || item[`${field}_en`] || item[`${field}_zh`] || '';
}

function _normalizeConnectorSearch(value) {
  const raw = String(value == null ? '' : value);
  try {
    return raw.normalize('NFKC').toLocaleLowerCase();
  } catch (_) {
    return raw.toLocaleLowerCase();
  }
}

/** Search every authored locale, independent of the current UI locale. */
function _connectorSearchText(entry) {
  if (!entry) return '';
  const parts = [
    entry.id,
    entry.display_name,
    entry.display_name_zh,
    entry.display_name_en,
    _connectorCopy(entry, 'description'),
    entry.description_zh,
    entry.description_en,
    entry.description_ja,
    entry.description_pt,
    entry.description_es,
    entry.description_fr,
    entry.description_ko,
    entry.description_de,
    entry.description_ru,
    entry.description_it,
    entry.category,
  ];
  if (Array.isArray(entry.connection_variants)) {
    for (const variant of entry.connection_variants) {
      parts.push(variant.catalog_id, variant.label_zh, variant.label_en, variant.label_ja, variant.label_pt, variant.label_es, variant.label_fr, variant.label_ko, variant.label_de, variant.label_ru, variant.label_it);
      const concrete = _catalogEntryById(variant.catalog_id);
      if (concrete && concrete !== entry) {
        parts.push(
          concrete.display_name,
          concrete.display_name_zh,
          concrete.display_name_en,
          _connectorCopy(concrete, 'description'),
          concrete.description_zh,
          concrete.description_en,
          concrete.description_ja,
          concrete.description_pt,
          concrete.description_es,
          concrete.description_fr,
          concrete.description_ko,
          concrete.description_de,
          concrete.description_ru,
          concrete.description_it,
        );
      }
    }
  }
  // Hidden compatibility children (for example the old standalone Lark entry) remain searchable
  // after the parent moves to a single automatic-detection connection flow.
  for (const concrete of _connectorsState.catalog) {
    if (!concrete || concrete.catalog_parent_id !== entry.id) continue;
    parts.push(
      concrete.id,
      concrete.display_name,
      concrete.display_name_zh,
      concrete.display_name_en,
      _connectorCopy(concrete, 'description'),
      concrete.description_zh,
      concrete.description_en,
      concrete.description_ja,
      concrete.description_pt,
      concrete.description_es,
      concrete.description_fr,
      concrete.description_ko,
      concrete.description_de,
      concrete.description_ru,
      concrete.description_it,
    );
  }
  if (Array.isArray(entry.bundle_member_ids)) {
    for (const memberId of entry.bundle_member_ids) {
      parts.push(memberId);
      const member = _catalogEntryById(memberId);
      if (member && member !== entry) {
        parts.push(
          member.display_name,
          member.display_name_zh,
          member.display_name_en,
          _connectorCopy(member, 'description'),
          member.description_zh,
          member.description_en,
          member.description_ja,
          member.description_pt,
          member.description_es,
          member.description_fr,
          member.description_ko,
          member.description_de,
          member.description_ru,
          member.description_it,
        );
      }
    }
  }
  return parts.filter(Boolean).join(' ');
}

function _connectorMatchesSearch(entry, query) {
  const terms = _normalizeConnectorSearch(query).trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const haystack = _normalizeConnectorSearch(_connectorSearchText(entry));
  return terms.every((term) => haystack.includes(term));
}

/** Map a concrete environment variant back to the single product card that owns it. */
function _catalogUiId(id) {
  const entry = _catalogEntryById(id);
  return (entry && entry.catalog_parent_id) || id;
}

function _instanceForCatalogEntry(entry) {
  const variantIds = Array.isArray(entry && entry.connection_variants)
    ? entry.connection_variants.map((variant) => variant.catalog_id)
    : [];
  for (const concrete of _connectorsState.catalog) {
    if (concrete && concrete.catalog_parent_id === entry.id && !variantIds.includes(concrete.id)) {
      variantIds.push(concrete.id);
    }
  }
  if (variantIds.length && !variantIds.includes(entry.id)) variantIds.unshift(entry.id);
  if (!variantIds.length) return _instanceById(entry.id);
  const installed = variantIds.map((id) => _instanceById(id)).filter(Boolean);
  return installed.find((inst) => inst.status && inst.status.kind === 'connected')
    || installed.find((inst) => inst.status && inst.status.kind === 'degraded')
    || installed[0]
    || null;
}

// Build a synthetic ConnectorInstance for a bundle entry. Bundle entries have no real instance
// (manager.connectViaOAuth provisions the N members instead) — but the renderer treats the
// bundle as a single card, so we derive an instance-shaped object: status=connected iff all
// members connected; account_label / enabled taken from the first member that has them.
function _deriveBundleInstance(entry) {
  const members = (entry.bundle_member_ids || []).map((id) => _instanceById(id)).filter(Boolean);
  if (!members.length) return null;  // no member installed yet → bundle shows as "available"
  const allConnected = members.length === entry.bundle_member_ids.length
    && members.every((m) => m.status && m.status.kind === 'connected');
  const anyErrored = members.find((m) => m.status && m.status.kind === 'error');
  // One unverified member makes the whole bundle unverified — a bundle card that claims "已连接"
  // while one of its five members can't reach its backend is the same lie at bundle scope.
  const anyDegraded = members.find((m) => m.status && m.status.kind === 'degraded');
  const accountLabel = members.map((m) => m.oauth_grant && m.oauth_grant.account_label).find(Boolean) || '';
  // For enabled: bundle is "enabled" iff every member is enabled (any disabled → show Enable).
  const allEnabled = members.every((m) => m.enabled !== false);
  return {
    id: entry.id,
    display_name: entry.display_name,
    status: allConnected
      ? { kind: 'connected', since: 0 }
      : (anyErrored
        ? { kind: 'error', message: anyErrored.status.message, at: 0 }
        : (anyDegraded
          ? {
            kind: 'degraded',
            message: anyDegraded.status.message,
            at: 0,
            last_verified_at: anyDegraded.status.last_verified_at,
          }
          : { kind: 'connecting' })),
    oauth_grant: accountLabel ? { account_label: accountLabel } : undefined,
    enabled: allEnabled,
    // Bundle marker so the click handlers fan out to all members.
    _bundle_member_ids: entry.bundle_member_ids,
  };
}

// True iff this connector id is verified live (last attempt succeeded + not user-disabled).
// Mirrors the main-side `resolveVisibleConnectors` filter so a queue-draft drained after the
// user disconnects / disables the connector can detect the dangling reference and degrade the
// message to plain text instead of injecting a `use <connector>` prefix the bus can't honor.
//
// `degraded` is deliberately NOT live here even though the main side still routes it: the LLM may
// retry a degraded connector (that is what heals it), but we must not advertise one to the *user*
// as ready, nor pin a composer draft to it.
function isConnectorLive(id) {
  const inst = _instanceById(id);
  return !!(inst && inst.status && inst.status.kind === 'connected' && inst.enabled !== false);
}

function _isLegacySandboxLocalApi(entry, instance) {
  return !!(entry && entry.auth_mode === 'local_api' && instance && instance.connection_environment === 'sandbox');
}

function _isReconnectableError(entry, instance) {
  return !!(
    entry
    && !_isLegacySandboxLocalApi(entry, instance)
    && (entry.transport_template || entry.auth_mode === 'composio')
    && instance
    && instance.status
    && instance.status.kind === 'error'
    && !/connector_secrets_unavailable/i.test(String(instance.status.message || ''))
  );
}

function _isConnectorVisibleDisabled(entry) {
  return !!(entry && entry.availability === 'visible_disabled');
}

function _showConnectorUnsupportedToast() {
  const message = t('connectors.toast.unsupported');
  if (typeof uiToast === 'function') uiToast(message, { variant: 'warning' });
  else uiAlert(message);
}

function _connectorErrorFallback(kind) {
  return ['network', 'reconnect', 'secrets'].includes(kind) ? t(`connectors.errors.${kind}`) : '';
}

function _formatConnectorStatusError(message) {
  return message ? _formatConnectError({ error: message }) : '';
}

/** "上次验证 5 天前" for a degraded card. Returns '' when we never recorded a successful connect
 *  (nothing truthful to say) so the caller falls back to the reason alone. */
function _formatLastVerified(ts) {
  const at = Number(ts) || 0;
  if (!at) return '';
  const mins = Math.floor((Date.now() - at) / 60000);
  if (mins < 1) return t('connectors.status.verified_just_now');
  if (mins < 60) return t('connectors.status.verified_minutes_ago', { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('connectors.status.verified_hours_ago', { n: hours });
  return t('connectors.status.verified_days_ago', { n: Math.floor(hours / 24) });
}

function listUsableConnectorsForPicker() {
  const catalogById = new Map((_connectorsState.catalog || []).map((entry) => [entry.id, entry]));
  const lang = (typeof getLang === 'function') ? getLang() : 'en';
  return (_connectorsState.instances || [])
    .filter((inst) => inst && inst.status && inst.status.kind === 'connected' && inst.enabled !== false)
    .map((inst) => {
      const entry = catalogById.get(inst.id) || _entryFromInstance(inst);
      const account = inst.oauth_grant && inst.oauth_grant.account_label ? inst.oauth_grant.account_label : '';
      return {
        id: inst.id,
        name: entry && !entry._custom
          ? (_connectorDisplayName(entry) || inst.display_name || inst.id)
          : (inst.display_name || entry.display_name || inst.id),
        description: _connectorCopy(entry, 'description', lang),
        account,
      };
    })
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base', numeric: true }));
}

window.focusConnectorById = async function focusConnectorById(id) {
  const targetId = String(id || '').trim();
  if (!targetId) return false;
  // The grid already shows the last completed load. Load first only when
  // nothing has been painted yet or a load is still in flight, whose final
  // paint would replace the card about to be focused.
  if (!_connectorsState.catalog.length || _connectorsState.loading) await loadConnectors();
  const uiId = _catalogUiId(targetId);
  const bundle = _connectorsState.catalog.find((entry) => Array.isArray(entry.bundle_member_ids)
    && entry.bundle_member_ids.includes(uiId));
  const cardId = bundle ? bundle.id : uiId;
  // An explicit navigation target must not depend on previous browse filters.
  const hadFilters = !!(_connectorsSearchQuery || _connectorsActiveCategory);
  _connectorsSearchQuery = '';
  _connectorsActiveCategory = '';
  const search = document.getElementById('connectors-search-input');
  if (search) search.value = '';
  // Loading already paints the grid. Reuse its nodes unless clearing filters changes the list.
  if (hadFilters) _renderConnectorsGrid();
  const card = Array.from(document.querySelectorAll('.connector-card[data-id]'))
    .find((candidate) => candidate.dataset.id === cardId);
  if (!card) return false;
  clearTimeout(_connectorsHighlightTimer);
  document.querySelectorAll('.connector-card.is-highlighted').forEach((el) => el.classList.remove('is-highlighted'));
  _connectorsHighlightedId = cardId;
  card.classList.add('is-highlighted');
  _connectorsHighlightTimer = setTimeout(() => {
    _connectorsHighlightedId = '';
    _connectorsHighlightTimer = null;
    document.querySelectorAll('.connector-card.is-highlighted').forEach((el) => el.classList.remove('is-highlighted'));
  }, 2500);
  card.setAttribute('tabindex', '-1');
  // Position synchronously: starting OAuth can repaint the grid and open the browser immediately.
  card.scrollIntoView({ block: 'center', behavior: 'instant' });
  card.focus({ preventScroll: true });
  return true;
};

// Commander connector_setup/start and the compatible
// open_app_view/connectors/configure route arrive here. For an unconfigured
// catalog connector, continue into the same protected setup form as a card click.
// Healthy/degraded/custom connectors keep the historical focus-only behavior;
// a reconnectable error re-enters the guided setup path. Explicit form entries
// count as user connect clicks rather than Commander-opened forms.
window.openConnectorSetupById = async function openConnectorSetupById(id, entryPoint = 'agent') {
  const targetId = String(id || '').trim();
  if (!targetId) return false;
  await loadConnectors();
  let entry = _catalogEntryById(targetId);
  if (entry && entry.catalog_parent_id) entry = _catalogEntryById(entry.catalog_parent_id);
  const installed = entry ? _instanceForCatalogEntry(entry) : null;
  if (!entry || (installed && !installed.reauthorization_required && !_isReconnectableError(entry, installed))) {
    return window.focusConnectorById(entry ? entry.id : targetId);
  }
  await window.focusConnectorById(entry.id);
  // The protected form is owned by the catalog, not by a filtered DOM card.
  // A user opening it must not reopen the guide and revoke Commander control.
  _runConnect(entry, entryPoint === 'form' ? 'form' : 'agent')
    .catch(() => uiAlert(t('connectors.errors.connect_failed')));
  return true;
};

// Brand color hex per PC/docs/design/README §Surface E. Used as background
// for the 32×32 letter square in `_renderCatalogCard` when no `icon_svg` is
// shipped. Lookup is by `entry.id` (catalog id, stable across releases) with
// a graphite fallback for unknown ids.
const _CONNECTOR_BRAND_TINT = {
  github: '#16181d',
  notion: '#000000',
  gmail: '#ea4335',
  linear: '#5e6ad2',
  slack: '#4a154b',
  gcal: '#4285f4',
  'google-calendar': '#4285f4',
  jira: '#0052cc',
  figma: '#0acf83',
  drive: '#4285f4',
  'google-drive': '#4285f4',
  'google-workspace': '#4285f4',
};

function _renderConnectorsGrid() {
  const gridView = document.getElementById('connectors-grid-view');
  if (!gridView) return;
  gridView.style.display = '';

  // Idempotent header-button wiring — the panel HTML is static, so bind once.
  const addBtn = document.getElementById('connectors-add-custom-btn');
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', () => {
      _openAddCustomDialog();
    });
  }
  const searchInput = document.getElementById('connectors-search-input');
  if (searchInput && !searchInput.dataset.bound) {
    searchInput.dataset.bound = '1';
    searchInput.value = _connectorsSearchQuery;
    searchInput.addEventListener('input', () => {
      _connectorsSearchQuery = searchInput.value;
      _renderConnectorsGrid();
    });
  }

  const groupConn = document.getElementById('connectors-group-connected');
  const groupAvail = document.getElementById('connectors-group-available');
  const gridConn = document.getElementById('connectors-grid-connected');
  const gridAvail = document.getElementById('connectors-grid-available');
  const empty = document.getElementById('connectors-empty');

  // Bundle handling — entries with `bundle_member_ids` are UI groupings. Members are hidden
  // (they don't show as separate cards) so the user sees one card per logical product.
  const bundleMemberIds = new Set();
  for (const entry of _connectorsState.catalog) {
    if (Array.isArray(entry.bundle_member_ids)) {
      for (const m of entry.bundle_member_ids) bundleMemberIds.add(m);
    }
  }

  // Partition catalog rows by whether there's a corresponding installed instance.
  //
  // `degraded` rows group here alongside `connected` ones: they are installed and authorized, and
  // a momentary backend 5xx must not yank every card down into "可用" and back. They are *not*
  // presented as connected — `_renderCatalogCard` gives them the unverified treatment (reason +
  // staleness + 重试). Grouping answers "is it installed"; the card answers "does it work".
  const connectedItems = [];
  const availableItems = [];
  for (const entry of _connectorsState.catalog) {
    if (entry.catalog_parent_id) continue;
    if (bundleMemberIds.has(entry.id)) continue;  // hide bundle members
    if (!_connectorMatchesSearch(entry, _connectorsSearchQuery)) continue;
    let inst = _instanceForCatalogEntry(entry);
    // For bundle entries: derive a synthetic "connected" instance when ALL members are
    // connected. The synthetic instance shape mirrors a real one so `_renderCatalogCard`
    // doesn't care it's a bundle.
    if (Array.isArray(entry.bundle_member_ids)) {
      inst = _deriveBundleInstance(entry);
    }
    if (inst && inst.status && (inst.status.kind === 'connected' || inst.status.kind === 'degraded')) {
      connectedItems.push({ entry, instance: inst });
    } else {
      availableItems.push({ entry, instance: inst });
    }
  }
  // Custom MCP instances have no catalog entry — render them from the
  // instance itself (derived entry carries the `_custom` marker so the card
  // renderer swaps OAuth actions for remove-only handling).
  for (const inst of _connectorsState.instances) {
    if (!inst || inst.origin !== 'custom') continue;
    const item = { entry: _entryFromInstance(inst), instance: inst };
    if (!_connectorMatchesSearch(item.entry, _connectorsSearchQuery)) continue;
    if (inst.status && (inst.status.kind === 'connected' || inst.status.kind === 'degraded')) connectedItems.push(item);
    else availableItems.push(item);
  }
  // A→Z within each group (CLAUDE.md §8 inventory ordering).
  const cmp = (a, b) => _connectorDisplayName(a.entry).localeCompare(_connectorDisplayName(b.entry), undefined, { sensitivity: 'base', numeric: true });
  connectedItems.sort(cmp);
  availableItems.sort(cmp);

  // Build chips before category filtering so selecting a chip does not remove its siblings.
  // A search or successful connection can remove the last match; recover to All in that case.
  _renderConnectorCategories(availableItems);
  const filteredAvailableItems = availableItems.filter((item) => !_connectorsActiveCategory
    || _connectorCategoryCode(item.entry) === _connectorsActiveCategory);

  // Render each group.
  _renderConnectorCards(gridConn, connectedItems);
  groupConn.style.display = connectedItems.length ? '' : 'none';

  _renderConnectorCards(gridAvail, filteredAvailableItems);
  groupAvail.style.display = availableItems.length ? '' : 'none';

  if (_connectorsState.loading && !_connectorsState.catalog.length) {
    empty.style.display = '';
    empty.textContent = t('common.loading');
  } else if (!connectedItems.length && !availableItems.length) {
    empty.style.display = '';
    empty.textContent = _connectorsSearchQuery.trim()
      ? t('connectors.search.empty')
      : t('connectors.empty');
  } else {
    empty.style.display = 'none';
  }

  // Surface E per-group count chips.
  const connCountEl = document.getElementById('connectors-group-connected-count');
  if (connCountEl) connCountEl.textContent = connectedItems.length > 0 ? String(connectedItems.length) : '';
  const availCountEl = document.getElementById('connectors-group-available-count');
  if (availCountEl) availCountEl.textContent = filteredAvailableItems.length > 0 ? String(filteredAvailableItems.length) : '';
}

function _renderConnectorCards(grid, items) {
  const previousCards = Array.from(grid.children);
  const byId = new Map(previousCards.map(card => [card.dataset.id, card]));
  const cards = items.map(({ entry, instance }) => _renderCatalogCard(entry, instance, byId.get(entry.id)));

  // Remove replaced cards before placing new ones, so a neighbor's update never moves an unchanged card.
  const retained = new Set(cards);
  for (const card of previousCards) {
    if (retained.has(card)) continue;
    if (card.classList.contains('is-menu-open')) _closeConnectorCardMenu?.();
    card.remove();
  }
  let cursor = grid.firstElementChild;
  for (const card of cards) {
    if (card === cursor) cursor = cursor.nextElementSibling;
    else grid.insertBefore(card, cursor);
  }
}

function _connectorSetupFieldHtml(field, index, lang) {
  const label = _connectorCopy(field, 'label', lang) || field.key;
  const help = _connectorCopy(field, 'help', lang);
  const controlId = `connector-setup-field-${index}`;
  const helpId = help ? `${controlId}-help` : '';
  const required = field.required === true;
  const describedBy = helpId ? ` aria-describedby="${helpId}"` : '';
  const requiredAttr = required ? ' required' : '';
  let controlHtml;
  if (field.input === 'choice' && Array.isArray(field.options)) {
    const optionsHtml = field.options.map((option) => {
      const optionLabel = _connectorCopy(option, 'label', lang) || option.value;
      return `<option value="${escapeHtml(option.value)}">${escapeHtml(optionLabel)}</option>`;
    }).join('');
    controlHtml = `<select id="${controlId}" class="connectors-connect-control" data-connector-field data-field-index="${index}"${describedBy}${requiredAttr}>
      <option value="">${escapeHtml(t('connectors.setup.select_placeholder'))}</option>
      ${optionsHtml}
    </select>`;
  } else {
    const inputType = field.input === 'secret' ? 'password' : 'text';
    const autocomplete = field.input === 'secret' ? 'new-password' : 'off';
    controlHtml = `<input type="${inputType}" id="${controlId}" class="connectors-connect-control" data-connector-field data-field-index="${index}" autocomplete="${autocomplete}" spellcheck="false"${describedBy}${requiredAttr} />`;
  }
  return `<div class="form-row">
    <label for="${controlId}">${escapeHtml(label)}${required ? '<span class="connectors-required-mark" aria-hidden="true"> *</span>' : ''}</label>
    ${controlHtml}
    ${help ? `<span class="form-hint" id="${helpId}">${escapeHtml(help)}</span>` : ''}
  </div>`;
}

function _connectorSetupMarkup(entry, fields, lang, dialogId) {
  const titleId = `${dialogId}-title`;
  const messageId = `${dialogId}-message`;
  const setup = (entry && entry.connection_setup) || {};
  const instructions = _connectorCopy(setup, 'instructions', lang);
  const guideLabel = _connectorCopy(setup, 'guide_label', lang);
  const guideUrl = String(setup.guide_url || '');
  const callbackUrl = String(setup.callback_url || '');
  const callbackHelp = _connectorCopy(setup, 'callback_help', lang);
  const callbackHtml = callbackUrl ? `<div class="form-row">
    <label for="${dialogId}-callback">${escapeHtml(t('connectors.setup.callback_label'))}</label>
    <div class="connectors-setup-callback-row">
      <input id="${dialogId}-callback" type="text" readonly value="${escapeHtml(callbackUrl)}" aria-describedby="${dialogId}-callback-help" />
      <button type="button" class="btn" data-act="copy-setup-callback" aria-label="${escapeHtml(t('connectors.setup.copy_callback'))}">${escapeHtml(t('common.copy'))}</button>
    </div>
    <span class="form-hint" role="status" aria-live="polite" data-act="callback-copy-status"></span>
    <span class="form-hint" id="${dialogId}-callback-help">${escapeHtml(callbackHelp)}</span>
  </div>` : '';
  const guideHtml = guideUrl && guideLabel
    ? `<button type="button" class="connectors-setup-guide-link" data-act="open-setup-guide" data-url="${escapeHtml(guideUrl)}">${escapeHtml(guideLabel)}</button>`
    : '';
  return `
    <div class="modal modal-card" role="dialog" aria-modal="true" aria-labelledby="${titleId}" aria-describedby="${dialogId}-file-analysis ${messageId}">
      <div class="connectors-connect-header">
        <div class="modal-header">
          <div class="modal-title" id="${titleId}">${escapeHtml(t('connectors.setup.form_title', { name: _connectorDisplayName(entry) || entry.id }))}</div>
          ${_connectorSupportsSetupAssist(entry) ? `<button type="button" class="btn btn-sm" data-act="setup-assist">${escapeHtml(t('connectors.setup.assist'))}</button>` : ''}
        </div>
        <div class="connectors-connect-intro" id="${dialogId}-file-analysis">${escapeHtml(t('connectors.setup.file_analysis_hint'))}</div>
      </div>
      <form class="connectors-connect-form" data-act="setup-form">
        <div class="connectors-connect-fields">
        ${instructions || guideHtml ? `<div class="connectors-setup-guidance">
          ${instructions ? `<div class="connectors-setup-instructions">${escapeHtml(instructions)}</div>` : ''}
          ${guideHtml}
        </div>` : ''}
          <div class="connectors-connect-intro" id="${messageId}">${escapeHtml(t(!fields.length && setup.requirement ? 'connectors.setup.prerequisites_message' : entry.auth_mode === 'local_api' && setup.requirement ? 'connectors.setup.user_app_message' : 'connectors.setup.form_message'))}</div>
          ${callbackHtml}
          ${fields.map((field, index) => _connectorSetupFieldHtml(field, index, lang)).join('')}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" data-act="cancel">${escapeHtml(t('common.cancel'))}</button>
          <button type="submit" class="btn btn-primary" data-act="submit">${escapeHtml(t('connectors.action.connect'))}</button>
        </div>
      </form>
    </div>`;
}

/** Refresh copy in place: input values, selected options, focus and event handlers stay intact. */
function _refreshConnectorDialogCopy(overlay, markup) {
  const template = document.createElement('div');
  template.innerHTML = markup;
  const selector = 'label, option, button, .modal-title, .form-hint:not([role="status"]), .connectors-connect-intro, .connectors-setup-instructions, .connector-custom-warning';
  const current = Array.from(overlay.querySelectorAll(selector));
  const translated = Array.from(template.querySelectorAll(selector));
  if (current.length !== translated.length) return;
  current.forEach((element, index) => {
    // Only labels contain authored required-marker markup; all other targets are text-only.
    if (element.tagName === 'LABEL') element.innerHTML = translated[index].innerHTML;
    else element.textContent = translated[index].textContent;
    const ariaLabel = translated[index].getAttribute('aria-label');
    if (ariaLabel) element.setAttribute('aria-label', ariaLabel);
  });
}

/** Collect every catalog-defined connection value in one reviewable, validated panel. */
function _collectConnectionParameters(entry, entryPoint = 'form') {
  const fields = entry && entry.connection_setup && entry.connection_setup.fields;
  if (!Array.isArray(fields) || (!fields.length && !_connectorSetupRequirement(entry))) return Promise.resolve({});
  if (_connectorSetupDialogOpen) return Promise.resolve(null);
  _connectorSetupDialogOpen = true;
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const dialogId = _uiNextDialogId();
    const overlay = document.createElement('div');
    overlay.id = 'connectors-connect-modal';
    overlay.className = 'modal-overlay ui-dialog-overlay open';
    const lang = (typeof getLang === 'function') ? getLang() : 'en';
    overlay.innerHTML = _connectorSetupMarkup(entry, fields, lang, dialogId);
    document.body.appendChild(overlay);

    const form = overlay.querySelector('[data-act="setup-form"]');
    const cancelBtn = overlay.querySelector('[data-act="cancel"]');
    const guideBtn = overlay.querySelector('[data-act="open-setup-guide"]');
    const controls = Array.from(overlay.querySelectorAll('[data-connector-field]'));
    const firstControl = controls[0] || cancelBtn;
    const releaseFocusGuard = _uiKeepDialogFocus(overlay, firstControl);
    let callbackCopyStatusKey = '';
    const onLanguageChanged = () => {
      _refreshConnectorDialogCopy(overlay, _connectorSetupMarkup(entry, fields, getLang(), dialogId));
      const copyStatus = overlay.querySelector('[data-act="callback-copy-status"]');
      if (copyStatus && callbackCopyStatusKey) copyStatus.textContent = t(callbackCopyStatusKey);
    };
    window.addEventListener('i18n-change', onLanguageChanged);
    let finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      _connectorSetupDialogOpen = false;
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('i18n-change', onLanguageChanged);
      releaseFocusGuard();
      overlay.remove();
      _uiRestoreDialogFocus(previousFocus);
      resolve(value);
    };
    const onKey = (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!_uiIsTopDialogOverlay(overlay)) return;
      if (_uiTrapDialogTab(overlay, event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(null);
      }
    };
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const values = {};
      controls.forEach((control) => {
        const field = fields[Number(control.dataset.fieldIndex)];
        if (field) values[field.key] = control.value;
      });
      finish(values);
    });
    cancelBtn.addEventListener('click', () => finish(null));
    const assistBtn = overlay.querySelector('[data-act="setup-assist"]');
    if (assistBtn) assistBtn.addEventListener('click', () => {
      _assistConnectorSetup(entry, assistBtn, () => finish(null));
    });
    if (entry.connection_setup.callback_url) {
      const copyBtn = overlay.querySelector('[data-act="copy-setup-callback"]');
      const copyStatus = overlay.querySelector('[data-act="callback-copy-status"]');
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(entry.connection_setup.callback_url);
          callbackCopyStatusKey = 'chat.copy_done';
        } catch (_) {
          callbackCopyStatusKey = 'connectors.setup.copy_callback_failed';
        }
        copyStatus.textContent = t(callbackCopyStatusKey);
      });
    }
    if (guideBtn) {
      // A direct user click remains a normal external-link action. Web Assist
      // is opened independently by the scoped Commander setup tool.
      guideBtn.addEventListener('click', () => {
        const url = String(guideBtn.dataset.url || '');
        if (!url) return;
        window.orkas.invoke('auth.openExternal', { url }).catch((error) => {
          _connectorsLog.warn('connector setup guide could not be opened', {
            connector_id: entry.id,
            error_type: _connectorErrorType(error),
          });
        });
      });
    }
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => {
      if (!finished && _uiIsTopDialogOverlay(overlay) && document.body.contains(overlay)) firstControl.focus();
    }, 0);
  });
}

function _renderCatalogCard(entry, instance, previousCard) {
  const e = entry || _entryFromInstance(instance);
  const installPhase = _localCliInstallPhases.get(e.id) || '';
  const installError = _localCliInstallErrors.get(e.id) || null;
  const launchAttempt = _oauthLaunchAttempts.get(e.id) || null;
  // Persisted/listed status can survive a restart; it is not proof of an active user attempt.
  // Only the current launch, matched authorization callback, or explicit retry owns busy feedback.
  const isConnecting = (_connectorsState.connecting && _connectorsState.connecting.has(e.id))
    || _oauthCallbackAttempts.has(e.id);
  const stale = instance?.status?.kind === 'degraded' && instance.status.message
    ? _formatLastVerified(instance.status.last_verified_at) : '';
  // The action handlers capture the catalog and instance records as well as the displayed state.
  const lang = typeof getLang === 'function' ? getLang() : 'en';
  const renderKey = JSON.stringify([lang, e, instance, installPhase, installError, launchAttempt?.throttled, isConnecting, stale]);
  if (previousCard && _connectorCardRenderKeys.get(previousCard) === renderKey) return previousCard;

  const displayName = _connectorDisplayName(e);
  const isOAuthPending = !!(e && e.unavailable_reason === 'oauth_pending');
  const isVisibleDisabled = _isConnectorVisibleDisabled(e);
  const connected = !!(instance && instance.status && instance.status.kind === 'connected');
  // An interrupted first CLI setup is still available to connect. Its failure is reported for
  // that attempt, rather than persisting as a service outage before it has ever been usable.
  // `tools_count` is what connectors.list sends; a render cache written by an
  // older build may still hold the `tools_cache` array.
  const unfinishedLocalCli = e.auth_mode === 'local_cli'
    && !(instance && (instance.tools_cached_at > 0 || instance.tools_count > 0
      || (Array.isArray(instance.tools_cache) && instance.tools_cache.length > 0)));
  const errored = !!(instance && instance.status && instance.status.kind === 'error' && !unfinishedLocalCli);
  // Authorized + cached, but the last connect/refresh failed. Stays in this group (a 30s backend
  // blip must not reshuffle every card out of the list) but must never render as connected: the
  // card states the reason and how stale it is, and offers 重试 instead of 使用.
  const degraded = !!(instance && instance.status && instance.status.kind === 'degraded');
  // `enabled` is per-user soft state attached by `connectors.list` IPC. Only meaningful for
  // connected cards (un-connected ones have nothing to disable). Default true when missing.
  const enabledFlag = instance && Object.prototype.hasOwnProperty.call(instance, 'enabled')
    ? !!instance.enabled
    : true;

  const card = document.createElement('div');
  _connectorCardRenderKeys.set(card, renderKey);
  // Connection progress replaces card nodes; keep the navigation cue until its original timer ends.
  card.className = `connector-card${connected && !enabledFlag ? ' is-disabled' : ''}${degraded ? ' is-unverified' : ''}${e.id === _connectorsHighlightedId ? ' is-highlighted' : ''}`;
  card.dataset.id = e.id;

  // Brand-color square per design (Surface E) — applied ONLY to the
  // fallback letter glyph (no icon_svg shipped). When a real icon_svg is
  // present, the SVG carries its own brand colors and a dark tint behind
  // it can swallow monochrome marks (GitHub `fill:#181717` on `#16181d`,
  // Notion `fill:#000` on `#000`, etc.) — the SVG sits on the card's own
  // surface instead.
  const brandTint = _CONNECTOR_BRAND_TINT[e.id] || '#16181d';
  const safeIconSvg = typeof sanitizeSvgIconHtml === 'function' ? sanitizeSvgIconHtml(e.icon_svg) : '';
  const iconHtml = e.id === 'openseo' && e.icon_asset === 'openseo'
    ? `<div class="connector-card-icon">${_OPENSEO_ICON_HTML}</div>`
    : safeIconSvg
    ? `<div class="connector-card-icon is-svg">${safeIconSvg}</div>`
    : `<div class="connector-card-icon is-fallback" style="background:${brandTint}">${escapeHtml((displayName || '?').slice(0, 1).toUpperCase())}</div>`;
  // Custom cards have no authored description — show the server summary
  // (url / command) so the user can tell their entries apart.
  const desc = e._custom
    ? _customTransportSummary(instance)
    : _connectorCopy(e, 'description');

  const accountLabel = (instance && instance.oauth_grant && instance.oauth_grant.account_label) || '';
  const accountLine = accountLabel || '';
  const errorMsg = errored && instance && instance.status && (_isLegacySandboxLocalApi(e, instance)
    ? t('connectors.setup.sandbox_disconnect_required') : instance.status.message);
  const degradedMsg = degraded && instance && instance.status && instance.status.message;
  const accessAdvisories = e.auth_mode === 'local_cli' && Array.isArray(instance?.access_advisories)
    ? [...new Set(instance.access_advisories)].filter(kind =>
      ['check_bot_availability', 'check_app_permissions', 'check_resource_access'].includes(kind)) : [];

  // The ⋯ menu lives on installed cards — it hosts the destructive disconnect action so it stays
  // one click away from accidental triggers. Un-connected / errored cards still surface the
  // disconnect action as a bottom-row button (they need it visible to recover; the disable toggle
  // doesn't apply when there's nothing to disable). Degraded cards keep the menu because their
  // bottom-row action is retry, while disconnect still needs to remain reachable.
  const menuHtml = (connected || degraded)
    ? `<button data-action-tooltip class="connector-card-menu-btn" data-act="menu" aria-label="${escapeHtml(t('common.more'))}" aria-expanded="false">⋯</button>`
    : '';

  // Bottom-row action:
  //   - connecting: retry/callback finalization stays disabled until completion.
  //   - browser launch: keep the spinner until the result, but disable during the 2s throttle.
  //   - connected: use in the Commander composer; enable / disable lives in the ⋯ menu
  //   - errored:   disconnect (recover from a stuck error state)
  //   - oauth_pending: disabled unavailable button
  //   - default (uninstalled): connect (start OAuth)
  let action = '';
  if (installPhase === 'checking') {
    action = `<button class="btn btn-sm btn-primary is-loading" data-act="connect" disabled aria-disabled="true" aria-busy="true">${escapeHtml(t('connectors.action.checking'))}</button>`;
  } else if (installPhase === 'installing') {
    action = `<button class="btn btn-sm btn-primary is-loading" data-act="connect" disabled aria-disabled="true" aria-busy="true">${escapeHtml(t('connectors.action.installing'))}</button>`;
  } else if (isConnecting) {
    action = `<button class="btn btn-sm btn-primary is-loading" data-act="connect" disabled aria-disabled="true" aria-busy="true">${escapeHtml(t('connectors.action.connecting'))}</button>`;
  } else if (launchAttempt) {
    const throttleAttrs = launchAttempt.throttled ? ' disabled aria-disabled="true"' : '';
    action = `<button class="btn btn-sm btn-primary is-loading" data-act="connect" aria-busy="true"${throttleAttrs}>${escapeHtml(t('connectors.action.connecting'))}</button>`;
  } else if (isOAuthPending) {
    action = `<button class="btn btn-sm" disabled>${escapeHtml(t('connectors.action.unavailable'))}</button>`;
  } else if (isVisibleDisabled) {
    action = `<button class="btn btn-sm btn-primary" data-act="unsupported-connect">${escapeHtml(t('connectors.action.connect'))}</button>`;
  } else if (connected) {
    const useTitle = escapeHtml(formatChatUseLabel({ kind: 'connector', id: e.id, name: displayName || e.id }));
    action = `<button class="agent-card-use connector-card-use" data-act="use-connector" title="${useTitle}" aria-label="${useTitle}" ${enabledFlag ? '' : 'disabled aria-disabled="true" tabindex="-1"'}>${escapeHtml(t('common.use'))}</button>`;
  } else if (degraded) {
    // Retry re-runs connect + token refresh (`connectors.refresh`) — NOT OAuth. The grant is fine;
    // what failed was reaching the backend. Offering "连接" here would send the user through a
    // pointless re-authorization for what is usually a server-side outage.
    action = `<button class="btn btn-sm btn-primary" data-act="retry-degraded">${escapeHtml(t('connectors.action.retry'))}</button>`;
  } else if (e._custom) {
    // OAuth servers need a new browser authorization when their grant is rejected.
    action = `
      <button class="btn btn-sm btn-primary" data-act="${instance?.custom_auth_mode === 'oauth' ? 'authorize-custom' : 'retry-custom'}">${escapeHtml(t(instance?.custom_auth_mode === 'oauth' ? 'connectors.custom.reauthorize' : 'connectors.action.retry'))}</button>
      <button class="btn btn-sm btn-danger" data-act="disconnect">${escapeHtml(t('connectors.action.disconnect'))}</button>`;
  } else if (_isReconnectableError(e, instance)) {
    action = `<button class="btn btn-sm btn-primary" data-act="connect">${escapeHtml(t('connectors.action.connect'))}</button>`;
  } else if (errored) {
    action = `<button class="btn btn-sm btn-danger" data-act="disconnect">${escapeHtml(t('connectors.action.disconnect'))}</button>`;
  } else if (installError) {
    action = `<button class="btn btn-sm btn-primary" data-act="connect">${escapeHtml(t('connectors.action.retry_install'))}</button>`;
  } else {
    action = `<button class="btn btn-sm btn-primary" data-act="connect">${escapeHtml(_connectorUnconnectedActionLabel(e))}</button>`;
  }

  let secondaryHtml = '';
  if (installError) {
    secondaryHtml = '<div class="connector-card-error"></div>';
  } else if (errorMsg) {
    secondaryHtml = '<div class="connector-card-error"></div>';
  } else if (degradedMsg) {
    secondaryHtml = '<div class="connector-card-unverified"></div>';
  } else if (accountLabel) {
    secondaryHtml = '<div class="connector-card-account muted"></div>';
  }
  const cardBadgesHtml = _connectorCardBadges(e);

  card.innerHTML = `
    <div class="connector-card-top">
      ${iconHtml}
      <div class="connector-card-headline">
        <div class="connector-card-name"></div>
        ${secondaryHtml}
      </div>
      ${menuHtml}
    </div>
    <div class="connector-card-desc muted"></div>
    ${accessAdvisories.length ? '<div class="connector-card-unverified" data-role="access-notice"></div>' : ''}
    <div class="connector-card-foot">${cardBadgesHtml}${action}</div>
  `;
  card.querySelector('.connector-card-name').textContent = displayName;
  card.querySelector('.connector-card-desc').textContent = desc;
  if (accessAdvisories.length) {
    card.querySelector('[data-role="access-notice"]').textContent = accessAdvisories
      .map(kind => t('connectors.permissions.' + kind)).join(' ');
  }
  if (installError) {
    const el = card.querySelector('.connector-card-error');
    const text = _formatLocalCliInstallError(installError, e);
    el.textContent = text;
    el.title = text;
  } else if (errorMsg) {
    const el = card.querySelector('.connector-card-error');
    const reason = _isLegacySandboxLocalApi(e, instance)
      ? t('connectors.setup.sandbox_disconnect_required') : _formatConnectorStatusError(errorMsg);
    const text = `${t('connectors.status.error')}: ${reason}`;
    el.textContent = text;
    el.title = text;
  } else if (degradedMsg) {
    const el = card.querySelector('.connector-card-unverified');
    const text = stale
      ? `${t('connectors.status.unverified')} · ${stale}: ${_formatConnectorStatusError(degradedMsg)}`
      : `${t('connectors.status.unverified')}: ${_formatConnectorStatusError(degradedMsg)}`;
    el.textContent = text;
    el.title = text;
  } else if (accountLabel) {
    const el = card.querySelector('.connector-card-account');
    el.textContent = accountLabel;
    el.title = accountLabel;
  }

  card.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const act = btn.dataset.act;
      if (act === 'connect') _runConnect(e);
      else if (act === 'unsupported-connect') _showConnectorUnsupportedToast();
      else if (act === 'disconnect') _quickDisconnect(e, instance);
      else if (act === 'menu') _openCardMenu(btn, e, instance);
      else if (act === 'use-connector' && enabledFlag) _useConnector(e, instance);
      else if (act === 'retry-custom') _retryConnect(e, 'connector_custom_retry', instance);
      else if (act === 'authorize-custom') _authorizeCustom(e, instance);
      else if (act === 'retry-degraded') _retryConnect(e, 'connector_degraded_retry', instance);
    });
  });
  return card;
}

// Card actions close on outside click, Escape or window scroll.
function _clearConnectorCardMenuState() {
  document.querySelectorAll('.connector-card.is-menu-open').forEach((card) => card.classList.remove('is-menu-open'));
  document.querySelectorAll('.connector-card-menu-btn[aria-expanded="true"]').forEach((btn) => {
    btn.setAttribute('aria-expanded', 'false');
  });
}

function _openCardMenu(anchorBtn, entry, instance) {
  const card = anchorBtn.closest('.connector-card');
  if (_closeConnectorCardMenu) {
    const wasOpen = card?.classList.contains('is-menu-open');
    _closeConnectorCardMenu();
    if (wasOpen) return;
  }
  if (card) card.classList.add('is-menu-open');
  anchorBtn.setAttribute('aria-expanded', 'true');
  const rect = anchorBtn.getBoundingClientRect();
  const pop = document.createElement('div');
  pop.className = 'connector-card-menu-popover';
  pop.style.top = '-9999px';
  pop.style.left = '-9999px';
  const enabledFlag = instance && Object.prototype.hasOwnProperty.call(instance, 'enabled')
    ? !!instance.enabled
    : true;
  const toggleLabel = enabledFlag ? t('component.disable') : t('component.enable');
  const wooManagement = entry.id === 'woocommerce' && typeof instance?.woocommerce_management_enabled === 'boolean';
  pop.innerHTML = `
    ${entry.auth_mode === 'local_cli' ? `<div class="connector-card-menu-item" data-act="reauthorize">${escapeHtml(t('connectors.action.authorize_permissions'))}</div>` : ''}
    <div class="connector-card-menu-item" data-act="toggle-enabled">${escapeHtml(toggleLabel)}</div>
    ${wooManagement ? `<button type="button" class="connector-card-menu-item" data-act="toggle-woo-management">${escapeHtml(t(instance.woocommerce_management_enabled
      ? 'connectors.woocommerce.management_disable' : 'connectors.woocommerce.management_enable'))}</button>` : ''}
    <div class="connector-card-menu-item is-danger" data-act="disconnect">${escapeHtml(t('connectors.action.disconnect'))}</div>
  `;
  document.body.appendChild(pop);
  const popRect = pop.getBoundingClientRect();
  const margin = 8;
  let left = rect.right - popRect.width;
  let top = rect.bottom + 6;
  if (left < margin) left = margin;
  if (left + popRect.width > window.innerWidth - margin) left = window.innerWidth - popRect.width - margin;
  if (top + popRect.height > window.innerHeight - margin) top = rect.top - popRect.height - 6;
  if (top < margin) top = margin;
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  const close = () => {
    _closeConnectorCardMenu = null;
    pop.remove();
    _clearConnectorCardMenuState();
    document.removeEventListener('mousedown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', close, true);
  };
  const onOutside = (ev) => { if (!pop.contains(ev.target) && ev.target !== anchorBtn) close(); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  _closeConnectorCardMenu = close;
  document.addEventListener('mousedown', onOutside, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', close, true);
  _closeConnectorCardMenu = close;

  pop.querySelectorAll('[data-act]').forEach((item) => {
    item.addEventListener('click', () => {
      close();
      const act = item.dataset.act;
      if (act === 'disconnect') _quickDisconnect(entry, instance);
      else if (act === 'reauthorize') _runConnect(entry);
      else if (act === 'toggle-enabled') _toggleConnectorEnabled(entry, instance, !enabledFlag);
      else if (act === 'toggle-woo-management') void _toggleWooCommerceManagement(instance);
    });
  });
}

async function _toggleWooCommerceManagement(instance) {
  const enabled = !instance.woocommerce_management_enabled;
  try {
    if (enabled && !await uiConfirm({
      message: t('connectors.woocommerce.management_confirm'),
      okLabel: t('component.enable'),
    })) return;
    const result = await window.orkas.invoke('connectors.set_woocommerce_management', {
      enabled, created_at: instance.created_at,
    });
    if (!result?.ok || result.instance?.woocommerce_management_enabled !== enabled) {
      uiAlert(t('component.toggle_failed'));
      return;
    }
    _connectorsState.instances = _connectorsState.instances.map(current =>
      current.id === instance.id && current.created_at === instance.created_at ? result.instance : current);
    _persistConnectorsRenderCache();
    _renderConnectorsGrid();
  } catch {
    uiAlert(t('component.toggle_failed'));
  }
}

function _useConnector(entry, instance) {
  if (!instance || !instance.status || instance.status.kind !== 'connected' || instance.enabled === false) return;
  const id = String((instance && instance.id) || (entry && entry.id) || '').trim();
  const name = String((entry && !entry._custom && _connectorDisplayName(entry))
    || (instance && instance.display_name) || (entry && entry.display_name) || id).trim();
  if (!id && !name) return;
  setView('new-chat');
  if (typeof setChatRecipient === 'function') {
    setChatRecipient('new-chat', { kind: 'commander' });
  }
  setChatConnector('new-chat', id || name, name || id);
  setTimeout(() => document.getElementById('new-chat-input')?.focus(), 50);
}

async function _toggleConnectorEnabled(entry, instance, nextEnabled) {
  // Bundle entry: fan out the toggle to every member id; bundle itself isn't an instance.
  const ids = Array.isArray(entry.bundle_member_ids) && entry.bundle_member_ids.length
    ? entry.bundle_member_ids.slice()
    : [(instance && instance.id) || entry.id];
  try {
    for (const id of ids) {
      const res = await window.orkas.invoke('connectors.set_enabled', { id, enabled: nextEnabled });
      if (!res || !res.ok) {
        _connectorsLog.warn('connector enable toggle failed', _connectorFailureDetail(res, 'set_enabled_failed'));
        uiAlert(_formatConnectError(res, 'component.toggle_failed'));
        return;
      }
    }
  } catch (err) {
    _connectorsLog.warn('connector enable toggle failed', _connectorFailureDetail(err, 'set_enabled_exception'));
    uiAlert(_formatConnectError(err, 'component.toggle_failed'));
    return;
  }
  // Refresh is presentation work after the mutation committed. It must never overwrite the
  // operation's terminal success with a second failure result.
  await loadConnectors();
}

function _entryFromInstance(instance) {
  return {
    id: instance.id,
    display_name: instance.display_name || instance.id,
    description_zh: '',
    description_en: '',
    _custom: instance.origin === 'custom',
  };
}

// One-line server summary for a custom card. Main strips transport secrets and
// sends only a display summary.
function _customTransportSummary(instance) {
  const tr = instance && instance.transport;
  if (!tr) return '';
  if (tr.kind === 'stdio' && typeof tr.command === 'string' && Number.isInteger(tr.argument_count) && tr.argument_count >= 0) {
    return tr.argument_count ? `${tr.command} (${t('connectors.custom.argument_count', { n: tr.argument_count })})` : tr.command;
  }
  if (tr.kind === 'streamable-http' || tr.kind === 'stdio') return tr.summary || '';
  return '';
}

async function _quickDisconnect(entry, instance) {
  const name = (!entry._custom && _connectorDisplayName(entry))
    || (instance && instance.display_name) || entry.display_name || entry.id;
  const ok = await uiConfirmDanger({
    title: t('connectors.confirm_disconnect_title', { name }),
    message: t('connectors.confirm_disconnect_msg'),
    dangerLabel: t('connectors.action.disconnect'),
  });
  if (!ok) return;
  // Bundle entry: disconnect every member instance. Members not yet installed are skipped (the
  // IPC just returns ok:false / removed:false which we treat as no-op).
  const ids = Array.isArray(entry.bundle_member_ids) && entry.bundle_member_ids.length
    ? entry.bundle_member_ids.slice()
    : [(instance && instance.id) || entry.id];
  try {
    for (const id of ids) {
      const res = await window.orkas.invoke('connectors.remove', { id });
      if (!res || (!res.ok && !/not found/i.test(res.error || ''))) {
        _connectorsLog.warn('connector disconnect failed', _connectorFailureDetail(res, 'disconnect_failed'));
        uiAlert(_formatConnectError(res, 'connectors.errors.remove_failed'));
        return;
      }
    }
  } catch (err) {
    _connectorsLog.warn('connector disconnect failed', _connectorFailureDetail(err, 'disconnect_exception'));
    uiAlert(_formatConnectError(err, 'connectors.errors.remove_failed'));
    return;
  }
  await loadConnectors();
}

function _formatLocalCliInstallError(errLike, entry) {
  const code = _connectorStructuredErrorCode(errLike);
  const keyByCode = {
    local_cli_runtime_missing: 'connectors.local_cli.install_runtime_missing',
    local_cli_install_registry_unavailable: 'connectors.local_cli.install_registry_unavailable',
    local_cli_install_integrity_mismatch: 'connectors.local_cli.install_integrity_mismatch',
    local_cli_install_timeout: 'connectors.local_cli.install_timeout',
    local_cli_install_failed: 'connectors.local_cli.install_failed',
  };
  const config = entry && entry.local_cli;
  const cli = String((errLike && errLike.cli) || (config && config.executable) || 'CLI');
  return t(keyByCode[code] || 'connectors.local_cli.install_failed', { cli });
}

async function _ensureLocalCliReady(uiEntry, targetEntry) {
  if (!targetEntry || targetEntry.auth_mode !== 'local_cli' || !targetEntry.local_cli) return true;
  const uiId = uiEntry.id;
  if (_localCliInstallPhases.has(uiId)) return false;
  const cli = targetEntry.local_cli.executable || 'CLI';
  _localCliInstallPhases.set(uiId, 'checking');
  _renderConnectorsGrid();
  let statusResponse;
  try {
    statusResponse = await window.orkas.invoke('connectors.local_cli_status', {
      catalog_id: targetEntry.id,
    });
  } catch (error) {
    statusResponse = { ok: false, code: 'local_cli_install_failed', error };
  }
  _localCliInstallPhases.delete(uiId);
  const status = statusResponse && statusResponse.status;
  if (!statusResponse || !statusResponse.ok || !status) {
    const failure = {
      code: _connectorStructuredErrorCode(statusResponse) || 'local_cli_install_failed',
      cli,
    };
    _localCliInstallErrors.set(uiId, failure);
    _renderConnectorsGrid();
    uiAlert(_formatLocalCliInstallError(failure, targetEntry));
    return false;
  }
  if (status.installed) {
    _localCliInstallErrors.delete(uiId);
    _renderConnectorsGrid();
    return true;
  }
  if (status.runtime_ready === false) {
    const failure = { code: 'local_cli_runtime_missing', cli };
    _localCliInstallErrors.set(uiId, failure);
    _renderConnectorsGrid();
    uiAlert(_formatLocalCliInstallError(failure, targetEntry));
    return false;
  }

  _localCliInstallErrors.delete(uiId);
  _localCliInstallPhases.set(uiId, 'installing');
  _renderConnectorsGrid();
  try {
    const result = await window.orkas.invoke('connectors.install_local_cli', {
      catalog_id: targetEntry.id,
    });
    if (!result || !result.ok || !result.status || result.status.installed !== true) {
      const failure = {
        code: _connectorStructuredErrorCode(result) || 'local_cli_install_failed',
        cli,
      };
      _localCliInstallErrors.set(uiId, failure);
      uiAlert(_formatLocalCliInstallError(failure, targetEntry));
      return false;
    }
    _localCliInstallErrors.delete(uiId);
    return true;
  } catch (error) {
    const failure = {
      code: _connectorStructuredErrorCode(error) || 'local_cli_install_failed',
      cli,
    };
    _localCliInstallErrors.set(uiId, failure);
    uiAlert(_formatLocalCliInstallError(failure, targetEntry));
    return false;
  } finally {
    _localCliInstallPhases.delete(uiId);
    _renderConnectorsGrid();
  }
}

async function _runConnect(entry, entryPoint = 'form') {
  if (_isConnectorVisibleDisabled(entry)) {
    _showConnectorUnsupportedToast();
    return;
  }
  if (_localCliInstallPhases.has(entry.id)) return;
  const installed = _instanceForCatalogEntry(entry);
  if (_isLegacySandboxLocalApi(entry, installed)) {
    uiAlert(t('connectors.setup.sandbox_disconnect_required'));
    return;
  }
  const currentLaunch = _oauthLaunchAttempts.get(entry.id);
  if ((_connectorsState.connecting && _connectorsState.connecting.has(entry.id))
      || (currentLaunch && currentLaunch.throttled) || _oauthCallbackAttempts.has(entry.id)) return;
  let targetEntry = entry;
  const installedEntry = installed && _catalogEntryById(installed.id);
  if (installedEntry && installedEntry.catalog_parent_id === entry.id) {
    // Reauthorization of a legacy variant retains its original endpoint.
    targetEntry = installedEntry;
  } else if (Array.isArray(entry.connection_variants) && entry.connection_variants.length
      && !(installedEntry?.id === entry.id && entry.connection_variant_kind === 'method')) {
    const lang = (typeof getLang === 'function') ? getLang() : 'en';
    const variantKind = ['region', 'method'].includes(entry.connection_variant_kind)
      ? entry.connection_variant_kind : 'environment';
    const choice = await uiChoice({
      title: t(`connectors.setup.${variantKind}_title`, { name: _connectorDisplayName(entry) || entry.id }),
      ...(variantKind === 'method' ? {} : { message: t(`connectors.setup.${variantKind}_message`) }),
      choices: entry.connection_variants.map((variant) => ({
        id: variant.catalog_id,
        label: _connectorCopy(variant, 'label', lang),
        ...(variantKind === 'method' && variant.catalog_id === entry.id ? { style: '' } : {}),
      })),
    });
    if (!choice) return;
    targetEntry = _catalogEntryById(choice);
    if (!targetEntry) {
      uiAlert(t('connectors.errors.connect_failed'));
      return;
    }
  }

  if (targetEntry.auth_mode === 'local_cli' && !(await _ensureLocalCliReady(entry, targetEntry))) return;

  let connectionParameters;
  const fields = targetEntry.connection_setup && targetEntry.connection_setup.fields;
  if (Array.isArray(fields) && (fields.length || _connectorSetupRequirement(targetEntry))) {
    connectionParameters = await _collectConnectionParameters(targetEntry, entryPoint);
    if (connectionParameters === null) return;
  }
  // The disabled button is the primary guard during the 2s launch throttle; this state guard also
  // closes the same-tick gap before re-render and protects programmatic/double invocations.
  const activeLaunch = _oauthLaunchAttempts.get(entry.id);
  if ((_connectorsState.connecting && _connectorsState.connecting.has(entry.id))
      || (activeLaunch && activeLaunch.throttled)
      || _oauthCallbackAttempts.has(entry.id)) return;

  if (targetEntry.requires_credits === true || targetEntry.auth_mode === 'composio') {
    const credential = await window.orkas.invoke('orkasApi.getStatus');
    if (!credential || !credential.ok || !credential.configured) {
      setView('settings');
      if (typeof window.activateSettingsTab === 'function') window.activateSettingsTab('credentials');
      const input = document.getElementById('settings-orkas-api-key-input');
      setTimeout(() => input && input.focus(), 0);
      if (typeof uiToast === 'function') uiToast(t('connectors.errors.api_key_required'));
      return;
    }
  }

  const launchToken = ++_oauthLaunchToken;
  const launchAttempt = {
    token: launchToken,
    attemptId: '',
    timeoutId: null,
    throttled: true,
  };
  _oauthLaunchAttempts.set(entry.id, launchAttempt);
  launchAttempt.timeoutId = setTimeout(() => {
    const current = _oauthLaunchAttempts.get(entry.id);
    if (!current || current.token !== launchToken) return;
    current.throttled = false;
    current.timeoutId = null;
    if (currentView === 'connectors') _renderConnectorsGrid();
  }, _OAUTH_LAUNCH_THROTTLE_MS);
  _renderConnectorsGrid();
  let accepted = false;
  try {
    const res = await window.orkas.invoke('connectors.start_oauth', {
      catalog_id: targetEntry.id,
      ...(connectionParameters ? { connection_parameters: connectionParameters } : {}),
    });
    if (res && res.ok && res.started && typeof res.attempt_id === 'string' && res.attempt_id) {
      accepted = true;
      _pendingConnectAttempts.set(res.attempt_id, { uiCatalogId: entry.id });
      const launch = _oauthLaunchAttempts.get(entry.id);
      if (launch && launch.token === launchToken) launch.attemptId = res.attempt_id;
    } else if (res && !res.ok && res.requires_api_key) {
      setView('settings');
      if (typeof window.activateSettingsTab === 'function') window.activateSettingsTab('credentials');
      const input = document.getElementById('settings-orkas-api-key-input');
      setTimeout(() => input && input.focus(), 0);
      if (typeof uiToast === 'function') uiToast(t('connectors.errors.api_key_required'));
    } else if (res && !res.ok) {
      _handleConnectFailure(res, entry);
    } else {
      _handleConnectFailure({ code: 'empty_response' }, entry);
    }
  } catch (err) {
    _handleConnectFailure(err, entry);
  } finally {
    if (!accepted) _finishOAuthLaunchFeedback(entry.id, launchToken);
  }
}

function _startOAuthLaunchFeedback(uiCatalogId) {
  const previous = _oauthLaunchAttempts.get(uiCatalogId);
  if (previous) clearTimeout(previous.timeoutId);
  const launchToken = ++_oauthLaunchToken;
  const launchAttempt = {
    token: launchToken,
    attemptId: '',
    timeoutId: null,
    throttled: true,
  };
  _oauthLaunchAttempts.set(uiCatalogId, launchAttempt);
  launchAttempt.timeoutId = setTimeout(() => {
    const current = _oauthLaunchAttempts.get(uiCatalogId);
    if (!current || current.token !== launchToken) return;
    current.throttled = false;
    current.timeoutId = null;
    if (currentView === 'connectors') _renderConnectorsGrid();
  }, _OAUTH_LAUNCH_THROTTLE_MS);
  _renderConnectorsGrid();
  return launchAttempt;
}

function _finishOAuthLaunchFeedback(uiCatalogId, launchToken) {
  const launch = _oauthLaunchAttempts.get(uiCatalogId);
  if (!launch || launch.token !== launchToken) return;
  clearTimeout(launch.timeoutId);
  _oauthLaunchAttempts.delete(uiCatalogId);
  if (currentView === 'connectors') _renderConnectorsGrid();
}

function _handleOAuthCallback(info) {
  if (!info || typeof info.attempt_id !== 'string' || typeof info.catalog_id !== 'string') return;
  // Ignore stale or foreign callbacks. Every renderer-initiated flow records its attempt as soon as
  // main accepts the launch, before an external browser can return to this process.
  if (!_pendingConnectAttempts.has(info.attempt_id)) return;
  const pending = _pendingConnectAttempts.get(info.attempt_id);
  const uiCatalogId = (pending && pending.uiCatalogId) || _catalogUiId(info.catalog_id);
  const launch = _oauthLaunchAttempts.get(uiCatalogId);
  if (launch && launch.attemptId !== info.attempt_id) return;
  const callbackAttempt = _oauthCallbackAttempts.get(uiCatalogId);
  if (callbackAttempt && callbackAttempt !== info.attempt_id) return;
  if (launch && launch.attemptId === info.attempt_id) {
    clearTimeout(launch.timeoutId);
    _oauthLaunchAttempts.delete(uiCatalogId);
  }
  _oauthCallbackAttempts.set(uiCatalogId, info.attempt_id);
  _renderConnectorsGrid();
}

const _completedOAuthAttempts = new Set();
function _handleOAuthConnectResult(info) {
  if (!info || typeof info.attempt_id !== 'string' || typeof info.catalog_id !== 'string') return;
  // A repeated deep-link push must not multiply the success-rate denominator.
  if (_completedOAuthAttempts.has(info.attempt_id)) return;
  _completedOAuthAttempts.add(info.attempt_id);
  if (_completedOAuthAttempts.size > 200) _completedOAuthAttempts.delete(_completedOAuthAttempts.values().next().value);
  let busyChanged = false;
  const pending = _pendingConnectAttempts.get(info.attempt_id) || null;
  const uiCatalogId = (pending && pending.uiCatalogId) || _catalogUiId(info.catalog_id);
  const launch = _oauthLaunchAttempts.get(uiCatalogId);
  if (launch && launch.attemptId === info.attempt_id) {
    clearTimeout(launch.timeoutId);
    _oauthLaunchAttempts.delete(uiCatalogId);
    busyChanged = true;
  }
  if (_oauthCallbackAttempts.get(uiCatalogId) === info.attempt_id) {
    _oauthCallbackAttempts.delete(uiCatalogId);
    busyChanged = true;
  }
  if (pending) _pendingConnectAttempts.delete(info.attempt_id);
  // Explicit retry operations own their separate busy flag and release it in their own finally.
  if (busyChanged) _renderConnectorsGrid();
  if (info.code === 'flow_timeout') return;
  const entry = _connectorsState.catalog.find((item) => item && item.id === info.catalog_id) || { id: info.catalog_id };
  if (info.result !== 'success') {
    const errLike = {
      code: info.code || 'oauth_failed', error: info.error || 'connector authorization failed',
      authorization_detail: info.authorization_detail,
    };
    const cancelled = _isConnectCancel(errLike);
    // Failed first CLI setups return to the ordinary Connect card, so report their transport
    // failure here too. Other transports retain the resulting error on their connector card.
    if (!cancelled && !_isConnectTimeout(errLike)
        && (errLike.code !== 'mcp_connect_failed' || entry.auth_mode === 'local_cli')) {
      const display = info.display_name ? info
        : _catalogEntryById(uiCatalogId) || _instanceById(uiCatalogId);
      _showConnectorOAuthError(errLike, display);
    }
  }
  if (currentView === 'connectors') loadConnectors();
}

/** Re-run connect + token refresh for an installed instance (`connectors.refresh`), never OAuth.
 *  Shared by the custom-server retry and the degraded-card retry. */
async function _retryConnect(entry, event, instance) {
  // Bundle cards are synthetic; only their member instances exist in main. Retry every member and
  // report success only when every latest status is actually connected.
  const ids = Array.isArray(entry.bundle_member_ids) && entry.bundle_member_ids.length
    ? entry.bundle_member_ids.slice()
    : [(instance && instance.id) || entry.id];
  _connectorsState.connecting.add(entry.id);
  _renderConnectorsGrid();
  try {
    const results = await Promise.all(ids.map(async (id) => {
      try {
        const res = await window.orkas.invoke('connectors.refresh', { id });
        const status = res && res.instance && res.instance.status;
        if (res && res.ok && status && status.kind === 'connected') return null;
        const error = (res && (res.error || (status && status.message))) || t('connectors.errors.connect_failed');
        return {
          error,
          ..._connectorFailureDetail({ ...(res || {}), error }, 'refresh_failed'),
        };
      } catch (err) {
        return {
          error: (err && err.message) || t('connectors.errors.connect_failed'),
          ..._connectorFailureDetail(err, 'refresh_exception'),
        };
      }
    }));
    const failures = results.filter(Boolean);
    if (failures.length) {
      const firstFailure = failures[0];
      uiAlert(_formatConnectorStatusError(firstFailure.error));
    } else {
    }
  } catch (err) {
    const failure = _connectorFailureDetail(err, 'refresh_exception');
    uiAlert(_formatConnectorStatusError((err && err.message) || ''));
  } finally {
    _connectorsState.connecting.delete(entry.id);
    await loadConnectors();
  }
}

// "KEY: value" per line → object. Returns null on a malformed line so the
// dialog can refuse submission instead of silently dropping the line.
function _parseHeaderLines(text) {
  const out = {};
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) return null;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

// "KEY=value" per line → object. Same null-on-malformed contract.
function _parseEnvLines(text) {
  const out = {};
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) return null;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

// Add-custom-MCP-server dialog. The form IS the consent surface (plan §C3):
// for stdio the user types the exact command that will run on their machine,
// and the warning line states that plainly. Submission funnels into the
// single validated IPC route `connectors.add_custom`. Remote OAuth starts
// asynchronously and finishes through the shared connector OAuth result event.
function _customConnectorMarkup() {
  return `
    <div class="modal modal-standard ui-dialog connector-custom-dialog" role="dialog" aria-modal="true" aria-labelledby="connector-custom-title">
      <div class="modal-title ui-dialog-title" id="connector-custom-title">${escapeHtml(t('connectors.custom.title'))}</div>
      <div class="modal-body">
      <div class="form-row">
        <label>${escapeHtml(t('connectors.custom.name_label'))}</label>
        <input type="text" data-f="name" maxlength="64" />
      </div>
      <div class="form-row">
        <label>${escapeHtml(t('connectors.custom.kind_label'))}</label>
        <select data-f="kind">
          <option value="streamable-http">${escapeHtml(t('connectors.custom.kind_http'))}</option>
          <option value="stdio">${escapeHtml(t('connectors.custom.kind_stdio'))}</option>
        </select>
      </div>
      <div data-sec="http">
        <div class="form-row">
          <label>${escapeHtml(t('connectors.custom.url_label'))}</label>
          <input type="text" data-f="url" placeholder="https://example.com/mcp" />
        </div>
        <div class="form-row">
          <label>${escapeHtml(t('connectors.custom.auth_label'))}</label>
          <select data-f="auth_mode">
            <option value="none">${escapeHtml(t('connectors.custom.auth_none'))}</option>
            <option value="oauth">${escapeHtml(t('connectors.custom.auth_oauth'))}</option>
          </select>
        </div>
        <div class="form-row">
          <label>${escapeHtml(t('connectors.custom.headers_label'))}</label>
          <textarea data-f="headers" rows="2" placeholder="Authorization: Bearer ..."></textarea>
        </div>
      </div>
      <div data-sec="stdio" style="display:none">
        <div class="form-row">
          <label>${escapeHtml(t('connectors.custom.command_label'))}</label>
          <input type="text" data-f="command" placeholder="npx" />
        </div>
        <div class="form-row">
          <label>${escapeHtml(t('connectors.custom.args_label'))}</label>
          <textarea data-f="args" rows="2" placeholder="-y&#10;@scope/mcp-server"></textarea>
        </div>
        <div class="form-row">
          <label>${escapeHtml(t('connectors.custom.env_label'))}</label>
          <textarea data-f="env" rows="2" placeholder="API_KEY=..."></textarea>
        </div>
        <div class="muted connector-custom-warning">${escapeHtml(t('connectors.custom.stdio_warning'))}</div>
      </div>
      </div>
      <div class="modal-actions">
        <button class="btn" data-act="cancel">${escapeHtml(t('common.cancel'))}</button>
        <button class="btn btn-primary" data-act="ok">${escapeHtml(t('connectors.custom.submit'))}</button>
      </div>
    </div>
  `;
}

function _openAddCustomDialog() {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay ui-dialog-overlay open';
  overlay.innerHTML = _customConnectorMarkup();
  document.body.appendChild(overlay);

  const f = (name) => overlay.querySelector(`[data-f="${name}"]`);
  let oauthInFlight = false;
  const secHttp = overlay.querySelector('[data-sec="http"]');
  const secStdio = overlay.querySelector('[data-sec="stdio"]');
  f('kind').addEventListener('change', () => {
    const stdio = f('kind').value === 'stdio';
    secHttp.style.display = stdio ? 'none' : '';
    secStdio.style.display = stdio ? '' : 'none';
  });

  const onLanguageChanged = () => {
    _refreshConnectorDialogCopy(overlay, _customConnectorMarkup());
    const submit = overlay.querySelector('[data-act="ok"]');
    if (submit.disabled) submit.textContent = t('connectors.action.connecting');
  };
  window.addEventListener('i18n-change', onLanguageChanged);
  const close = () => {
    if (oauthInFlight) void window.orkas.invoke('connectors.cancel_oauth', {});
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('i18n-change', onLanguageChanged);
    overlay.remove();
  };
  const onKey = (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey, true);
  overlay.querySelector('[data-act="cancel"]').addEventListener('click', close);

  const okBtn = overlay.querySelector('[data-act="ok"]');
  okBtn.addEventListener('click', async () => {
    const kind = f('kind').value;
    let transport;
    if (kind === 'stdio') {
      const env = _parseEnvLines(f('env').value);
      if (env === null) {
        uiAlert(t('connectors.custom.bad_env'));
        return;
      }
      transport = {
        kind: 'stdio',
        command: f('command').value.trim(),
        args: f('args').value.split('\n').map((s) => s.trim()).filter(Boolean),
        env,
      };
    } else {
      const headers = _parseHeaderLines(f('headers').value);
      if (headers === null) {
        uiAlert(t('connectors.custom.bad_headers'));
        return;
      }
      transport = { kind: 'streamable-http', url: f('url').value.trim(), headers };
    }
    okBtn.disabled = true;
    okBtn.textContent = t('connectors.action.connecting');
    oauthInFlight = kind === 'streamable-http' && f('auth_mode').value === 'oauth';
    let added = false;
    try {
      const res = await window.orkas.invoke('connectors.add_custom', {
        display_name: f('name').value.trim(),
        transport,
        auth_mode: kind === 'streamable-http' ? f('auth_mode').value : 'none',
      });
      if (res && res.ok && res.instance) {
        if (res.started && typeof res.attempt_id === 'string') {
          const launch = _startOAuthLaunchFeedback(res.instance.id);
          launch.attemptId = res.attempt_id;
          _pendingConnectAttempts.set(res.attempt_id, { uiCatalogId: res.instance.id });
        }
        added = true;
        oauthInFlight = false;
        close();
        const st = res.instance.status || {};
        if (st.kind === 'connected') {
          if (typeof uiToast === 'function') uiToast(t('connectors.custom.added'), { variant: 'success' });
        } else if (st.kind === 'error') {
          uiAlert(`${t('connectors.status.error')}: ${_formatConnectorStatusError(st.message)}`);
        } else if (st.kind === 'degraded') {
          // Added, but we could not verify it once — say so rather than falling through silently
          // (the old if/else-if pair had no branch for this and showed nothing at all).
          uiAlert(`${t('connectors.status.unverified')}: ${_formatConnectorStatusError(st.message)}`);
        }
      } else {
        _connectorsLog.warn('custom connector add failed', _connectorFailureDetail(res, 'custom_add_failed'));
        uiAlert(_formatConnectError(res));
      }
    } catch (err) {
      _connectorsLog.warn('custom connector add failed', _connectorFailureDetail(err, 'custom_add_exception'));
      uiAlert(_formatConnectError(err));
    } finally {
      oauthInFlight = false;
      okBtn.disabled = false;
      okBtn.textContent = t('connectors.custom.submit');
    }
    if (added) await loadConnectors();
  });
  setTimeout(() => f('name').focus(), 0);
}

async function _authorizeCustom(entry, instance) {
  const currentLaunch = _oauthLaunchAttempts.get(entry.id);
  if (_connectorsState.connecting.has(entry.id) || _oauthCallbackAttempts.has(entry.id)
      || (currentLaunch && currentLaunch.throttled)) return;
  const startedAt = performance.now();
  const launch = _startOAuthLaunchFeedback(entry.id);
  let accepted = false;
  try {
    const res = await window.orkas.invoke('connectors.authorize_custom', { id: instance.id });
    if (res && res.ok && res.started && typeof res.attempt_id === 'string') {
      accepted = true;
      launch.attemptId = res.attempt_id;
      _pendingConnectAttempts.set(res.attempt_id, { uiCatalogId: instance.id });
    } else {
      _handleConnectFailure(res || { code: 'empty_response' }, entry);
    }
  } catch (err) {
    _handleConnectFailure(err, entry);
  } finally {
    if (!accepted) _finishOAuthLaunchFeedback(entry.id, launch.token);
  }
  await loadConnectors();
}

function _connectorStructuredErrorCode(errLike) {
  if (!errLike || typeof errLike !== 'object') return '';
  const nested = errLike.error && typeof errLike.error === 'object' ? errLike.error : null;
  return String(errLike.code || errLike.error_code || (nested && nested.code) || '').trim().toLowerCase();
}

function _showConnectorOAuthError(errLike, entry) {
  const name = _connectorDisplayName(entry);
  const detail = _formatConnectError(errLike);
  uiAlert(name ? t('connectors.errors.named_authorization', { name, detail }) : detail);
}

function _formatConnectError(errLike, fallbackKey = 'connectors.errors.connect_failed') {
  const code = String((errLike && errLike.code) || '');
  // Main supplies this dedicated, sanitized field; generic raw errors never opt in.
  if (code === 'local_cli_authorization_failed' && typeof errLike.authorization_detail === 'string') {
    const detail = errLike.authorization_detail.trim().slice(0, 1200);
    if (detail) return t('connectors.errors.authorization_failed_detail', { detail });
  }
  const msg = String((errLike && (errLike.error || errLike.message)) || '');
  const marker = code + ' ' + msg;
  if (code === 'connector_production_only') return t('connectors.setup.production_only');
  if (code === 'connector_sandbox_disconnect_required') return t('connectors.setup.sandbox_disconnect_required');
  if (/connector_unsupported/i.test(marker)) return t('connectors.toast.unsupported');
  if (/missing_required_scopes|missing required scopes/i.test(marker)) return t('connectors.errors.missing_required_scopes');
  if (/storage_unavailable/i.test(marker)) return t('connectors.errors.storage_unavailable');
  if (/connector_secrets_unavailable/i.test(marker)) return _connectorErrorFallback('secrets');
  if (/local_api_credentials_missing|local_cli_credentials_missing/i.test(marker)) return _connectorErrorFallback('reconnect');
  if (/invalid_grant|connector_reconnect_required|reconnect required|grant not found|授权已失效|Authorization expired|認証の有効期限|A autorização expirou/i.test(marker)) return _connectorErrorFallback('reconnect');
  if (/seller_shop_mismatch/i.test(marker)) return t('connectors.seller.shop_mismatch');
  if (/seller_request_failed/i.test(marker)) return t('connectors.seller.request_failed');
  if (/HTTP 5\d{2}|exchange_http_5xx/i.test(marker)) return _connectorErrorFallback('network');
  if (/fetch failed|network|timeout|timed out|econnreset|econnrefused|eai_again|enotfound|socket|connection (closed|reset|dropped)|terminated|refresh_failed|刷新授权失败|failed to refresh authorization|認証の更新に失敗|Falha ao atualizar a autorização/i.test(marker)) return _connectorErrorFallback('network');
  if (/composio_not_configured|discord_client_invalid|unsupported_provider|invalid_catalog_id/i.test(marker)) return t('connectors.errors.service_configuration');
  if (/does not advertise registration_endpoint|does not support client metadata or DCR registration|DCR unsupported|protected resource metadata missing|compatible token_endpoint_auth_method/i.test(marker)) return t('connectors.errors.service_configuration');
  if (/DCR registration failed|token endpoint HTTP 4\d{2}|HTTP 40[13]/i.test(marker)) return t('connectors.errors.authorization_failed');
  if (/state_expired|invalid_state|bad_state|oauth_code_invalid|exchange_http_4xx|missing_exchange_code/i.test(marker)) return t('connectors.errors.authorization_expired');
  if (/local_api_authorization_failed|seller_authorization_failed/i.test(marker)) return t('connectors.seller.authorization_failed');
  if (/local_cli_authorization_failed|provider_error|access_denied|authorization_failed|exchange_failed|dcr_registration_failed/i.test(marker)) return t('connectors.errors.authorization_failed');
  if (/invalid (connector|Shopify|Lightspeed|Commerce Layer|WooCommerce|NetSuite|Shopee|TikTok|URL)|connector parameter required|unexpected connector|unknown connector parameter|connection parameters|invalid_configuration/i.test(marker)) return t('connectors.errors.invalid_configuration');
  // Unstructured provider output is not a public error message.
  return t(fallbackKey);
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;',
  })[c]);
}

window.addEventListener('i18n-change', () => {
  if (currentView === 'connectors') _renderConnectorsGrid();
});

// Refresh the grid when a connector or client-config push arrives. Right now the
// only consumer is the connectors panel itself, but registering at module load lets future
// background events (token expiry notifications etc.) refresh the panel automatically.
if (window.orkas && typeof window.orkas.onPushEvent === 'function') {
  try {
    window.orkas.onPushEvent('connectors:changed', () => {
      if (currentView === 'connectors') loadConnectors();
    });
    window.orkas.onPushEvent('connectors:oauth-callback', _handleOAuthCallback);
    window.orkas.onPushEvent('connectors:oauth-result', _handleOAuthConnectResult);
    window.orkas.onPushEvent('client-config:changed', () => {
      if (currentView === 'connectors') loadConnectors();
    });
    // Commander-driven custom MCP install: the agent calls add_custom_connector,
    // main pushes the confirm request, the user must approve here before it
    // installs (the stdio command / http url is shown verbatim — the consent
    // surface). Queue FIFO so concurrent installs don't stack dialogs.
    window.orkas.onPushEvent('connectors:install-confirm', (info) => {
      if (!info || typeof info.request_id !== 'string') return;
      _connectorInstallQueue.push(info);
      _drainConnectorInstallQueue();
    });
    window.orkas.onPushEvent('connectors:install-confirm-cancelled', (payload) => {
      const ids = Array.isArray(payload && payload.request_ids)
        ? payload.request_ids.filter((id) => typeof id === 'string')
        : [];
      for (const id of ids) {
        _connectorInstallCancelled.add(id);
        const controller = _connectorInstallControllers.get(id);
        if (controller) controller.abort();
      }
      if (ids.length) {
        const cancelled = new Set(ids);
        for (let i = _connectorInstallQueue.length - 1; i >= 0; i -= 1) {
          if (cancelled.has(_connectorInstallQueue[i] && _connectorInstallQueue[i].request_id)) {
            _connectorInstallQueue.splice(i, 1);
          }
        }
      }
    });
  } catch (_err) { /* event not supported; harmless */ }
}

const _connectorInstallQueue = [];
let _connectorInstallDialogOpen = false;
const _connectorInstallCancelled = new Set();
const _connectorInstallControllers = new Map();

async function _drainConnectorInstallQueue() {
  if (_connectorInstallDialogOpen) return;
  _connectorInstallDialogOpen = true;
  try {
    while (_connectorInstallQueue.length) {
      const info = _connectorInstallQueue.shift();
      const requestId = String(info.request_id || '');
      if (_connectorInstallCancelled.delete(requestId)) continue;
      const warn = info.kind === 'stdio' ? `\n\n${t('connectors.install_confirm.stdio_warning')}` : '';
      let ok = false;
      let dialogFailed = false;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) _connectorInstallControllers.set(requestId, controller);
      try {
        ok = await uiConfirm({
          context: info,
          message: `${t('connectors.install_confirm.message', { name: info.display_name })}\n\n${typeof info.target === 'string' ? t(info.kind === 'stdio' ? 'connectors.install_confirm.stdio_summary' : 'connectors.install_confirm.http_summary', { target: info.target }) : info.summary}${warn}`,
          okLabel: t('connectors.install_confirm.approve'),
          cancelLabel: t('connectors.install_confirm.decline'),
          ...(controller ? { signal: controller.signal } : {}),
        });
      } catch (_err) {
        // A broken consent surface must fail closed and immediately unblock the Agent request.
        dialogFailed = true;
        _connectorsLog.warn('install confirm dialog failed; denying request');
      }
      _connectorInstallControllers.delete(requestId);
      if (_connectorInstallCancelled.delete(requestId)) continue;
      try {
        const response = await window.orkas.invoke('connectors.install_confirm_response', {
          request_id: info.request_id,
          approved: !!ok,
        });
        const stale = response && response.handled === false;
        if (ok && !stale && currentView === 'connectors') loadConnectors();
      } catch (err) {
        _connectorsLog.warn('install confirm response failed', { error_type: _connectorErrorType(err) });
      }
    }
  } finally {
    _connectorInstallDialogOpen = false;
  }
}
