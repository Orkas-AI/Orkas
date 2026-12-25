// Trusted browser chrome for the task-details Browser tab. Remote pages are
// native WebContentsViews owned by main; this renderer owns only controls and
// the rectangle where the active page is placed.
(function () {
  const log = typeof createLogger === 'function'
    ? createLogger('web-assist')
    : { warn() {} };

  let shell = null;
  let host = null;
  let tabsEl = null;
  let emptyEl = null;
  let addressInput = null;
  let statusEl = null;
  let backBtn = null;
  let forwardBtn = null;
  let reloadBtn = null;
  let moreBtn = null;
  let pageSizeBtn = null;
  let pageSizeEl = null;
  let annotateBtn = null;
  let addToChatBtn = null;
  let stripEl = null;
  let stripIconEl = null;
  let annotateExitBtn = null;
  let errorEl = null;
  let addressForm = null;
  let addressDisplayEl = null;
  let addressIconEl = null;
  let pageActionsEl = null;
  let pageSizeMenuOpen = false;
  let findEl = null;
  let findInput = null;
  let findCountEl = null;
  // The open find session: { tabId, text, timer }.
  let finding = null;
  // Address-bar history suggestions (Settings > General > Browser history).
  let suggestEl = null;
  let suggestions = [];
  let suggestIndex = -1;
  let suggestTimer = 0;
  let suggestRequest = 0;
  // The user's current annotation: { cid, tabId, number }. One at a time.
  let annotating = null;
  let activityEl = null;
  let activityListEl = null;
  let activityBtn = null;
  let expandBtn = null;
  let expanded = false;
  const expandedInerted = new Set();
  let permissionPromptEl = null;
  let activePermissionPrompt = null;
  let pageDialogEl = null;
  let activePageDialog = null;
  let resizeObserver = null;
  let layoutFrame = 0;
  let nativeVisible = false;
  let windowPresented = true;
  let nativeTabId = '';
  let layoutRevision = 0;
  let overlaySubscription = null;
  let panelOpen = false;
  let panelCid = '';
  let panelTab = 'files';
  let activeView = typeof currentView === 'string' ? currentView : '';
  let activeCid = typeof currentCid === 'string' ? currentCid : '';
  let contextEpoch = 0;
  let activityRequest = 0;
  let activityRefresh = null;
  let activityMeasureFrame = 0;
  let activityMeasuredWidth = 0;
  let currentState = null;
  let activationInFlight = null;
  let renderedTabId = '';
  let revealedTabKey = '';
  let addressDirty = false;
  const activeTabByCid = new Map();
  const tabOrderByCid = new Map();
  const defaultTabRequests = new Map();
  // Reveal once per task turn. Subsequent operations must not undo the user's
  // decision to close Task Details or inspect Files/Attachments instead.
  const revealedTasks = new Set();
  // Only actual browser work in this turn permits a reveal on task return.
  // A retained control binding describes page authority, not current activity.
  const browserActivityTasks = new Set();
  // Exposure source for event_browser_shown: an AI reveal marks itself while
  // it opens the panel; Task Details reports user or resume panel changes.
  // One takeover report per task turn: the user starts input on a page the
  // AI worked on in this turn. Tab ids last seen under user input.

  function label(key, fallback, vars) {
    const fill = text => (vars ? String(text).replace(/\{(\w+)\}/g, (m, name) => (vars[name] != null ? String(vars[name]) : m)) : text);
    try {
      const value = t(key, vars);
      return value === key ? fill(fallback) : value;
    } catch (_) {
      return fill(fallback);
    }
  }

  function icon(name, cls = 'ui-icon') {
    return typeof window.uiIconHtml === 'function' ? window.uiIconHtml(name, cls) : '';
  }

  function setButtonCopy(button, key, fallback) {
    if (!button) return;
    button.setAttribute('aria-label', label(key, fallback));
  }

  function bindButtonTooltip(root) {
    const tooltip = root.querySelector('.web-assist-button-tooltip');
    const page = root.querySelector('.web-assist-page');
    const controls = ':is(.web-assist-tabbar, .web-assist-toolbar, .web-assist-find, .web-assist-info, .web-assist-activity-header) button[aria-label]';
    let trigger = null;

    function show(button) {
      const bounds = root.contains(button) ? button.getBoundingClientRect() : null;
      const copy = bounds?.width && bounds.height ? button.getAttribute('aria-label') : '';
      trigger = copy ? button : null;
      tooltip.hidden = !trigger;
      if (!trigger) return;

      tooltip.textContent = copy;
      const chrome = root.getBoundingClientRect();
      const width = tooltip.offsetWidth;
      const height = tooltip.offsetHeight;
      const bottom = page.getBoundingClientRect().top - chrome.top;
      if (height > bottom) {
        tooltip.hidden = true;
        return;
      }
      const centered = bounds.left - chrome.left + (bounds.width - width) / 2;
      const offset = trigger.closest('.web-assist-tabbar')
        ? bounds.bottom + 4 : bounds.top - height - 4;
      tooltip.style.left = `${Math.max(8, Math.min(centered, root.clientWidth - width - 8))}px`;
      tooltip.style.top = `${Math.max(0, Math.min(offset - chrome.top, bottom - height))}px`;
    }

    root.addEventListener('pointerover', event => {
      if (event.pointerType === 'touch') return;
      const button = event.target.closest(controls);
      if (button && !button.contains(event.relatedTarget)) show(button);
    });
    root.addEventListener('pointerout', event => {
      if (trigger?.contains(event.target) && !trigger.contains(event.relatedTarget)) show(null);
    });
    root.addEventListener('focusin', event => {
      if (event.target.matches(controls) && event.target.matches(':focus-visible')) show(event.target);
    });
    root.addEventListener('focusout', event => { if (event.target === trigger) show(null); });
    root.addEventListener('click', () => show(null), true);
    root.addEventListener('scroll', () => show(null), true);
    root.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) show(null);
    });
    return () => { if (trigger) show(trigger); };
  }

  function tabsForConversation() {
    const tabs = Array.isArray(currentState?.tabs) ? currentState.tabs : [];
    return tabs.filter((tab) => tab && tab.conversation_id === activeCid);
  }

  /** The tab that took a closed one's place in this task: the next surviving
   * one in the order last shown, or else the previous. Main applies the same
   * rule to the tab it has active; this covers a task that was not in front. */
  function replacementTab(tabs, closedId) {
    const order = tabOrderByCid.get(activeCid) || [];
    const at = order.indexOf(closedId);
    if (at < 0) return null;
    const live = id => tabs.find(tab => tab.tab_id === id);
    const next = order.slice(at + 1).find(live) || order.slice(0, at).reverse().find(live);
    return next ? live(next) : null;
  }

  function selectedTab() {
    const tabs = tabsForConversation();
    if (!tabs.length) return null;
    const remembered = activeTabByCid.get(activeCid);
    const selected = tabs.find((tab) => tab.tab_id === remembered)
      || tabs.find((tab) => tab.tab_id === currentState?.active_tab_id)
      || replacementTab(tabs, remembered)
      || tabs[0];
    activeTabByCid.set(activeCid, selected.tab_id);
    tabOrderByCid.set(activeCid, tabs.map(tab => tab.tab_id));
    return selected;
  }

  function refreshBrowserCount() {
    const count = tabsForConversation().length;
    const countEl = document.getElementById('conversation-info-tab-count-browser');
    if (countEl) countEl.textContent = count ? String(count) : '';
  }

  function tabTitle(tab) {
    return String(tab.page_title || tab.label || tab.display_url || label('web_assist.new_tab', 'New tab'));
  }

  function renderTabs() {
    if (!tabsEl) return;
    // Keep live nodes during status updates: clearing the strip can reset its
    // scroll position and detach the focused or currently pressed tab.
    const items = new Map(Array.from(tabsEl.children, (item) => [item.dataset.tabId, item]));
    const tabs = tabsForConversation();
    const liveIds = new Set(tabs.map((tab) => tab.tab_id));
    const closed = [...items.values()].filter(item => !liveIds.has(item.dataset.tabId));
    // Scroll positions can be rounded at non-integer display scales.
    const keepInView = closed.length > 0 && Math.abs(activeTabOverflow()) <= 1;
    for (const item of closed) item.remove();
    const selected = selectedTab();
    let next = tabsEl.firstElementChild;
    for (const tab of tabs) {
      let item = items.get(tab.tab_id);
      if (!item) {
        item = document.createElement('div');
        item.className = 'web-assist-tab';
        item.dataset.tabId = tab.tab_id;
        item.setAttribute('role', 'tab');

        const glyph = document.createElement('span');
        glyph.className = 'web-assist-tab-glyph';
        glyph.setAttribute('aria-hidden', 'true');
        item.appendChild(glyph);

        const title = document.createElement('span');
        title.className = 'web-assist-tab-title';
        item.appendChild(title);

        // The shared attention dot (TOKENS): this page waits for the user.
        const attention = document.createElement('span');
        attention.className = 'task-unread-dot web-assist-tab-attention';
        attention.setAttribute('role', 'img');
        attention.hidden = true;
        item.appendChild(attention);

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'web-assist-tab-close';
        close.dataset.closeTab = tab.tab_id;
        close.innerHTML = icon('x', 'web-assist-tab-close-icon');
        item.appendChild(close);
      }
      item.classList.toggle('is-active', tab.tab_id === selected?.tab_id);
      item.classList.toggle('is-loading', tab.loading === true);
      item.classList.toggle('is-suspended', tab.suspended === true);
      item.classList.toggle('has-permission-request', !!tab.permission_request);
      item.classList.toggle('has-page-dialog', !!tab.page_dialog);
      renderTabGlyph(item.querySelector('.web-assist-tab-glyph'), tab);
      const attention = item.querySelector('.web-assist-tab-attention');
      attention.hidden = !(tab.permission_request || tab.page_dialog);
      attention.setAttribute('aria-label', label('web_assist.waiting_for_you', 'Waiting for you'));
      item.setAttribute('aria-selected', tab.tab_id === selected?.tab_id ? 'true' : 'false');
      item.tabIndex = tab.tab_id === selected?.tab_id ? 0 : -1;

      const title = item.querySelector('.web-assist-tab-title');
      const text = tabTitle(tab);
      if (title.textContent !== text) title.textContent = text;
      title.title = tab.suspended ? `${title.textContent} — ${label('web_assist.suspended', 'Inactive — reloads when opened')}` : title.textContent;
      setButtonCopy(item.querySelector('.web-assist-tab-close'), 'web_assist.close_tab', 'Close tab');
      if (item !== next) tabsEl.insertBefore(item, next);
      next = item.nextElementSibling;
    }
    revealActiveTab(keepInView);
  }

  /** How far the current tab is scrolled out of the strip; left is negative. */
  function activeTabOverflow() {
    const box = tabsEl.querySelector('.web-assist-tab.is-active')?.getBoundingClientRect();
    if (!box) return 0;
    const strip = tabsEl.getBoundingClientRect();
    return Math.min(0, box.left - strip.left) || Math.max(0, box.right - strip.right);
  }

  /** Scroll the strip to the current tab when the tab or the strip's width
   * changes; otherwise the user's own scroll stays. `keepInView`: a closed
   * tab must not push a current one that was in view out of it. */
  function revealActiveTab(keepInView = false) {
    const item = tabsEl?.querySelector('.web-assist-tab.is-active');
    if (!item || !tabsEl.clientWidth) return;
    const key = `${item.dataset.tabId} ${tabsEl.clientWidth}`;
    if (revealedTabKey === key && !keepInView) return;
    revealedTabKey = key;
    const overflow = activeTabOverflow();
    if (overflow) tabsEl.scrollLeft += overflow;
  }

  /** Leading tab state: busy (loading, or the AI reading or acting on it) or
   * a page the AI controls. Rewritten only when the kind changes. */
  function renderTabGlyph(glyph, tab) {
    if (!glyph) return;
    const kind = tab.loading || tab.assistant_action ? 'busy' : tab.assistant_controlled ? 'ai' : '';
    glyph.title = kind === 'ai' ? label('web_assist.assistant_ready', 'AI can operate this page') : '';
    if (glyph.dataset.kind === kind) return;
    glyph.dataset.kind = kind;
    glyph.innerHTML = kind === 'busy' ? icon('loader', 'ui-icon web-assist-spin') : kind === 'ai' ? icon('sparkles') : '';
  }

  function stateErrorText(code) {
    if (code === 'page_load_failed') return label('web_assist.page_load_failed', 'Page could not be loaded');
    if (code === 'page_unresponsive') return label('web_assist.page_unresponsive', 'Page is not responding');
    if (code === 'download_blocked') return label('web_assist.download_blocked', 'Downloads are not available here');
    return '';
  }

  function assistantStatusText(tab) {
    if (tab?.user_controlled) return label('web_assist.user_controlled', 'You are using this page; AI will resume after you stop');
    if (!tab?.assistant_controlled) return '';
    if (tab.assistant_action === 'observing') return label('web_assist.assistant_observing', 'AI is reading this page…');
    if (tab.assistant_action === 'acting') return label('web_assist.assistant_acting', 'AI is operating this page…');
    if (tab.assistant_action === 'waiting') return label('web_assist.assistant_waiting', 'AI is waiting for the page to change…');
    return label('web_assist.assistant_ready', 'AI can operate this page');
  }

  function rememberMainActiveTab(state) {
    const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
    const active = tabs.find((tab) => tab?.tab_id === state?.active_tab_id);
    if (active?.conversation_id) activeTabByCid.set(active.conversation_id, active.tab_id);
  }

  /** One line under the toolbar, in the existing order of precedence; the
   * hand-back button follows user control whatever line is shown. */
  function stripState(tab) {
    if (annotating) return { kind: 'annotate', icon: 'edit-pencil', text: label('web_assist.annotate_hint', 'Click an element or drag to select an area. Press Esc to stop.') };
    if (tab?.error_code === 'download_blocked') return { kind: 'warning', icon: 'warning', text: stateErrorText('download_blocked') };
    if (tab?.suspended) return { kind: 'running', icon: 'loader', text: label('web_assist.suspended', 'Inactive — reloads when opened') };
    // The prompt under this line waits for an answer, whoever gives it.
    if (tab?.page_dialog || tab?.permission_request) return { kind: 'user', icon: 'bell', text: label('web_assist.waiting_for_you', 'Waiting for you') };
    if (tab?.loading) return { kind: 'running', icon: 'loader', text: label('web_assist.loading', 'Loading…') };
    if (tab?.user_controlled) return { kind: 'user', icon: 'user', text: assistantStatusText(tab) };
    if (tab?.assistant_controlled && tab.assistant_action) return { kind: 'running', icon: 'loader', text: assistantStatusText(tab) };
    if (tab?.assistant_controlled) return { kind: 'idle', icon: 'sparkles', text: assistantStatusText(tab) };
    return null;
  }

  function renderStrip(tab, pageSize) {
    const state = stripState(tab);
    const userControlled = !!tab?.user_controlled;
    stripEl.hidden = !state && !pageSize && !userControlled;
    stripEl.dataset.kind = state?.kind || '';
    const iconName = state?.icon || '';
    if (stripIconEl.dataset.icon !== iconName) {
      stripIconEl.dataset.icon = iconName;
      stripIconEl.innerHTML = iconName ? icon(iconName, iconName === 'loader' ? 'ui-icon web-assist-spin' : 'ui-icon') : '';
    }
    statusEl.textContent = state?.text || '';
    annotateExitBtn.hidden = !annotating;
    const handback = shell.querySelector('[data-act="handback"]');
    handback.hidden = !userControlled;
    handback.textContent = label('web_assist.handback', 'Let AI continue');
  }

  /** Unfocused, the address reads as the site in body text and the rest in
   * secondary text, without the scheme. Focus shows the editable full URL. */
  function addressParts(value) {
    const text = String(value || '');
    try {
      const url = new URL(text);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return { host: text, rest: '' };
      return { host: url.host, rest: readableAddressRest(url) };
    } catch (_) {
      return { host: text, rest: '' };
    }
  }

  /** Path, query and fragment for display; percent-escapes read as characters. */
  function readableAddressRest(url) {
    const rest = `${url.pathname === '/' ? '' : url.pathname}${url.search}${url.hash}`;
    try { return decodeURI(rest); } catch (_) { return rest; }
  }

  function renderAddressDisplay(tab) {
    if (!addressForm) return;
    const iconName = tab?.display_url ? 'globe' : 'search';
    if (addressIconEl.dataset.icon !== iconName) {
      addressIconEl.dataset.icon = iconName;
      addressIconEl.innerHTML = icon(iconName);
    }
    const value = String(addressInput.value || '');
    const formatted = !!value && !addressDirty && document.activeElement !== addressInput;
    addressForm.classList.toggle('is-formatted', formatted);
    const parts = formatted ? addressParts(value) : { host: '', rest: '' };
    addressDisplayEl.firstElementChild.textContent = parts.host;
    addressDisplayEl.lastElementChild.textContent = parts.rest;
  }

  /** Narrow panels keep the address readable: page actions move into More. */
  function applyCompactLayout() {
    if (!shell) return;
    shell.classList.toggle('is-compact', shell.clientWidth > 0 && shell.clientWidth < 480);
  }

  function renderState(state) {
    if (state && typeof state === 'object') {
      currentState = state;
    }
    window.OverlayManager.setBrowserOpen(currentState?.open === true, currentState?.overlay_epoch);
    if (!shell) return;
    renderTabs();
    refreshBrowserCount();
    const tab = selectedTab();
    const hasPage = !!tab?.display_url;
    const pageError = pageErrorCode(tab);
    const changedTab = renderedTabId !== (tab?.tab_id || '');
    renderedTabId = tab?.tab_id || '';
    shell.classList.toggle('has-page', hasPage);
    shell.classList.toggle('is-loading', tab?.loading === true);
    emptyEl.hidden = hasPage || tab?.loading === true;
    // A failed or frozen page gives way to its explanation and a retry.
    errorEl.hidden = !pageError;
    if (pageError) {
      errorEl.querySelector('.web-assist-error-title').textContent = stateErrorText(pageError);
      const address = String(tab.address_url || tab.display_url || '');
      const url = errorEl.querySelector('.web-assist-error-url');
      url.textContent = address;
      url.title = address;
    }
    host.hidden = !hasPage || !!pageError;
    backBtn.disabled = !tab?.can_go_back;
    forwardBtn.disabled = !tab?.can_go_forward;
    reloadBtn.disabled = !tab?.display_url;
    // Page actions act on a page: a new tab shows none of them.
    pageActionsEl.hidden = !hasPage;
    moreBtn.hidden = !hasPage;
    pageSizeBtn.disabled = !tab?.display_url;
    const pageSize = pageSizeText(tab);
    pageSizeEl.textContent = pageSize;
    pageSizeBtn.classList.toggle('is-active', !!pageSize || pageSizeMenuOpen);
    // Annotation and find belong to one page of this task; leaving it ends them.
    if (annotating && (annotating.cid !== activeCid || annotating.tabId !== tab?.tab_id)) cancelAnnotation();
    if (finding && finding.tabId !== tab?.tab_id) closeFind();
    const capturable = !!tab?.display_url && tab.display_url !== 'about:blank' && !tab.suspended && !tab.loading;
    annotateBtn.disabled = !capturable && !annotating;
    annotateBtn.setAttribute('aria-pressed', annotating ? 'true' : 'false');
    addToChatBtn.disabled = !capturable || !!annotating;
    if (changedTab) addressDirty = false;
    if (addressInput && !addressDirty) {
      addressInput.value = String(tab?.address_url ?? tab?.display_url ?? '');
    }
    renderAddressDisplay(tab);
    renderStrip(tab, pageSize);
    renderPermissionPrompt();
    renderPageDialog();
    ensureMainActiveTab();
    syncVisibility();
  }

  function ensureShell() {
    if (shell && document.body.contains(shell)) return shell;
    const panel = document.getElementById('conversation-info-panel');
    if (!panel) throw new Error('task details are unavailable');
    shell = document.createElement('section');
    shell.className = 'web-assist-shell';
    shell.hidden = true;
    shell.setAttribute('aria-label', label('web_assist.title', 'Browser'));
    shell.innerHTML = `
      <div class="web-assist-tabbar">
        <div class="web-assist-tabs" role="tablist"></div>
        <div class="web-assist-tabbar-actions">
          <button type="button" class="web-assist-icon-btn web-assist-add-tab" data-act="add">${icon('plus')}</button>
          <span class="web-assist-tabbar-divider" aria-hidden="true"></span>
          <button type="button" class="web-assist-icon-btn web-assist-activity-btn" data-act="activity"
                  aria-expanded="false" aria-controls="web-assist-activity">${icon('clock')}</button>
          <button type="button" class="web-assist-icon-btn web-assist-expand-btn" data-act="expand"
                  aria-pressed="false">${icon('maximize')}</button>
        </div>
      </div>
      <div class="web-assist-toolbar">
        <div class="web-assist-navigation" role="group">
          <button type="button" class="web-assist-icon-btn" data-act="back">${icon('chevron-left')}</button>
          <button type="button" class="web-assist-icon-btn" data-act="forward">${icon('chevron-right')}</button>
          <button type="button" class="web-assist-icon-btn" data-act="reload">${icon('refresh')}</button>
        </div>
        <form class="web-assist-address-form">
          <span class="web-assist-address-icon" aria-hidden="true"></span>
          <input class="web-assist-address-input" type="text" inputmode="search" autocomplete="off"
                 spellcheck="false">
          <span class="web-assist-address-display" aria-hidden="true"><span class="web-assist-address-host"></span><span class="web-assist-address-rest"></span></span>
        </form>
        <div class="web-assist-page-actions" role="group">
          <button type="button" class="web-assist-icon-btn" data-act="annotate" aria-pressed="false">${icon('edit-pencil')}</button>
          <button type="button" class="web-assist-icon-btn" data-act="add-to-chat">${icon('message-square')}</button>
          <button type="button" class="web-assist-icon-btn" data-act="page-size" aria-haspopup="menu">${icon('monitor')}</button>
        </div>
        <button type="button" class="web-assist-icon-btn" data-act="more" aria-haspopup="menu" aria-expanded="false">${icon('more-horizontal')}</button>
      </div>
      <div class="web-assist-find" role="search" hidden>
        <label class="web-assist-find-field">
          ${icon('search', 'ui-icon web-assist-find-icon')}
          <input class="web-assist-find-input" type="text" autocomplete="off" spellcheck="false">
        </label>
        <span class="web-assist-find-count" aria-live="polite"></span>
        <button type="button" class="web-assist-icon-btn web-assist-find-previous" data-act="find-previous">${icon('chevron-down')}</button>
        <button type="button" class="web-assist-icon-btn" data-act="find-next">${icon('chevron-down')}</button>
        <span class="web-assist-find-spacer" aria-hidden="true"></span>
        <button type="button" class="web-assist-icon-btn" data-act="find-close">${icon('x')}</button>
      </div>
      <div class="web-assist-info" hidden>
        <span class="web-assist-status-icon" aria-hidden="true"></span>
        <div class="web-assist-status" role="status" aria-live="polite"></div>
        <button type="button" class="web-assist-strip-btn" data-act="annotate-exit" hidden></button>
        <button type="button" class="web-assist-strip-btn is-primary" data-act="handback" hidden></button>
        <span class="web-assist-page-size"></span>
      </div>
      <section id="web-assist-activity" class="web-assist-activity-popover" hidden aria-labelledby="web-assist-activity-title">
        <div class="web-assist-activity-header">
          <strong id="web-assist-activity-title"></strong>
          <button type="button" class="web-assist-icon-btn" data-act="close-activity">${icon('x')}</button>
        </div>
        <ol class="web-assist-trail-list"></ol>
      </section>
      <form class="web-assist-permission-prompt web-assist-page-dialog" hidden role="dialog" aria-modal="false" aria-labelledby="web-assist-page-dialog-title" aria-describedby="web-assist-page-dialog-message">
        <div class="web-assist-prompt-header">
          <span class="web-assist-prompt-icon" aria-hidden="true">${icon('globe')}</span>
          <strong id="web-assist-page-dialog-title" class="web-assist-prompt-title"></strong>
        </div>
        <p id="web-assist-page-dialog-message" class="web-assist-permission-message"></p>
        <div class="form-row" hidden><input type="text" maxlength="100000" autocomplete="off" aria-labelledby="web-assist-page-dialog-message"></div>
        <p class="web-assist-permission-error" role="status" hidden></p>
        <div class="web-assist-download-prompt-actions">
          <button type="button" class="btn btn-sm" data-act="cancel-dialog"></button>
          <button type="submit" class="btn btn-primary btn-sm" data-act="accept-dialog"></button>
        </div>
      </form>
      <section class="web-assist-permission-prompt" hidden role="dialog" aria-modal="false" aria-labelledby="web-assist-permission-title">
        <div class="web-assist-prompt-header">
          <span class="web-assist-prompt-icon" aria-hidden="true"></span>
          <span class="web-assist-prompt-heading">
            <strong id="web-assist-permission-title" class="web-assist-prompt-title"></strong>
            <span class="web-assist-prompt-site"></span>
          </span>
        </div>
        <p class="web-assist-permission-message"></p>
        <p class="web-assist-permission-error" role="status" hidden></p>
        <div class="web-assist-download-prompt-actions">
          <button type="button" class="btn btn-sm" data-act="deny-permission"></button>
          <button type="button" class="btn btn-primary btn-sm" data-act="allow-permission"></button>
        </div>
      </section>
      <div class="web-assist-page">
      <div class="web-assist-empty">
        <span class="web-assist-empty-icon">${icon('globe')}</span>
        <span class="web-assist-empty-title"></span>
        <span class="web-assist-empty-hint"></span>
      </div>
      <div class="web-assist-error" hidden aria-live="polite">
        <span class="web-assist-empty-icon is-error">${icon('warning')}</span>
        <span class="web-assist-empty-title web-assist-error-title"></span>
        <span class="web-assist-error-url"></span>
        <button type="button" class="btn btn-sm web-assist-error-reload" data-act="error-reload">${icon('refresh')}<span></span></button>
      </div>
      <div class="web-assist-native-host"></div>
      </div>
      <div class="action-tooltip web-assist-button-tooltip" aria-hidden="true" hidden></div>`;
    panel.appendChild(shell);
    const refreshTooltip = bindButtonTooltip(shell);

    host = shell.querySelector('.web-assist-native-host');
    tabsEl = shell.querySelector('.web-assist-tabs');
    emptyEl = shell.querySelector('.web-assist-empty');
    addressInput = shell.querySelector('.web-assist-address-input');
    statusEl = shell.querySelector('.web-assist-status');
    backBtn = shell.querySelector('[data-act="back"]');
    forwardBtn = shell.querySelector('[data-act="forward"]');
    reloadBtn = shell.querySelector('[data-act="reload"]');
    moreBtn = shell.querySelector('[data-act="more"]');
    stripEl = shell.querySelector('.web-assist-info');
    stripIconEl = shell.querySelector('.web-assist-status-icon');
    annotateExitBtn = shell.querySelector('[data-act="annotate-exit"]');
    errorEl = shell.querySelector('.web-assist-error');
    addressForm = shell.querySelector('.web-assist-address-form');
    addressDisplayEl = shell.querySelector('.web-assist-address-display');
    addressIconEl = shell.querySelector('.web-assist-address-icon');
    pageActionsEl = shell.querySelector('.web-assist-page-actions');
    pageSizeBtn = shell.querySelector('[data-act="page-size"]');
    pageSizeEl = shell.querySelector('.web-assist-page-size');
    annotateBtn = shell.querySelector('[data-act="annotate"]');
    addToChatBtn = shell.querySelector('[data-act="add-to-chat"]');
    findEl = shell.querySelector('.web-assist-find');
    findInput = shell.querySelector('.web-assist-find-input');
    findCountEl = shell.querySelector('.web-assist-find-count');
    findInput.addEventListener('input', () => scheduleFind());
    findInput.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); stepFind(!event.shiftKey); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFind(); }
    });
    shell.querySelector('[data-act="find-previous"]').addEventListener('click', () => stepFind(false));
    shell.querySelector('[data-act="find-next"]').addEventListener('click', () => stepFind(true));
    shell.querySelector('[data-act="find-close"]').addEventListener('click', () => closeFind());
    activityEl = shell.querySelector('.web-assist-activity-popover');
    activityListEl = shell.querySelector('.web-assist-trail-list');
    activityBtn = shell.querySelector('[data-act="activity"]');
    expandBtn = shell.querySelector('[data-act="expand"]');
    permissionPromptEl = shell.querySelector('.web-assist-permission-prompt:not(.web-assist-page-dialog)');
    pageDialogEl = shell.querySelector('.web-assist-page-dialog');
    pageDialogEl.addEventListener('submit', event => { event.preventDefault(); void answerPageDialog(true); });
    pageDialogEl.querySelector('[data-act="cancel-dialog"]').addEventListener('click', () => answerPageDialog(false));
    pageDialogEl.addEventListener('pointerdown', claimPageDialog);
    pageDialogEl.querySelector('input').addEventListener('input', claimPageDialog);
    permissionPromptEl.querySelector('[data-act="deny-permission"]').addEventListener('click', () => answerPermissionPrompt(false));
    permissionPromptEl.querySelector('[data-act="allow-permission"]').addEventListener('click', () => answerPermissionPrompt(true));
    activityBtn.addEventListener('click', () => setActivityOpen(activityEl.hidden));
    expandBtn.addEventListener('click', () => setExpanded(!expanded));
    shell.querySelector('[data-act="close-activity"]').addEventListener('click', () => setActivityOpen(false, true));
    document.addEventListener('pointerdown', (event) => {
      if (!activityEl.hidden && !activityEl.contains(event.target) && !activityBtn.contains(event.target)) setActivityOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229 || event.key !== 'Escape') return;
      // An earlier floating-layer listener may already have removed its root.
      // Its Escape must not also dismiss browser controls or leave full screen.
      if (event.defaultPrevented) return;
      const layer = window.OverlayManager.layerForEvent(event);
      if (layer && layer !== permissionPromptEl && layer !== pageDialogEl && layer !== activityEl) return;
      if (!pageDialogEl.hidden && pageDialogEl.contains(event.target)) {
        event.preventDefault(); void answerPageDialog(false); return;
      }
      if (!permissionPromptEl.hidden && shell.contains(event.target) && !dialogIsOpen()) {
        event.preventDefault();
        void answerPermissionPrompt(false);
        return;
      }
      if (!activityEl.hidden) {
        event.preventDefault();
        setActivityOpen(false, true);
        return;
      }
      // A dialog above the page owns Escape until it is dismissed, including
      // while the browser has no page and therefore no rectangle to occlude.
      if (!expanded || modalIsOpen() || dialogIsOpen()) return;
      event.preventDefault();
      setExpanded(false, true);
    });

    shell.querySelector('[data-act="add"]').addEventListener('click', addTab);
    shell.querySelector('[data-act="handback"]').addEventListener('click', async () => {
      const tab = selectedTab(); if (!tab) return;
      try { await window.orkas.invoke('webAssist.handback', { tabId: tab.tab_id }); }
      catch { log.warn('browser handback failed'); }
    });
    backBtn.addEventListener('click', () => navigate('back'));
    forwardBtn.addEventListener('click', () => navigate('forward'));
    reloadBtn.addEventListener('click', () => navigate('reload'));
    shell.querySelector('[data-act="error-reload"]').addEventListener('click', retryFailedPage);
    moreBtn.addEventListener('click', openMoreMenu);
    pageSizeBtn.addEventListener('click', () => openPageSizeMenu(pageSizeBtn));
    annotateExitBtn.addEventListener('click', () => cancelAnnotation());
    annotateBtn.addEventListener('click', () => { void toggleAnnotate(); });
    addToChatBtn.addEventListener('click', () => { void addPageToChat(); });
    // Browser chrome takes the same zoom and browser shortcuts as the page
    // (handled in main and forwarded as web-assist:shortcut).
    shell.addEventListener('keydown', (event) => {
      const action = browserShortcutKey(event);
      if (action) {
        event.preventDefault();
        if (!event.repeat) runShortcut(action);
        return;
      }
      const size = pageZoomKey(event);
      if (!size || !selectedTab()?.display_url) return;
      event.preventDefault();
      void setPageSize(size);
    });
    shell.querySelector('.web-assist-address-form').addEventListener('submit', (event) => { closeSuggestions(); void navigateToAddress(event); });
    addressInput.addEventListener('input', () => { addressDirty = true; requestSuggestions(); });
    addressInput.addEventListener('focus', () => renderAddressDisplay(selectedTab()));
    const resetAddressDraft = () => {
      addressDirty = false;
      const tab = selectedTab();
      // Do not rebuild the tab strip on blur: it can remove the clicked tab
      // between pointerdown and click, swallowing activation or close.
      addressInput.value = String(tab?.address_url ?? tab?.display_url ?? '');
    };
    addressInput.addEventListener('blur', () => { closeSuggestions(); resetAddressDraft(); renderAddressDisplay(selectedTab()); });
    addressInput.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (suggestions.length && suggestKey(event)) return;
      if (event.key !== 'Escape') return;
      event.preventDefault();
      resetAddressDraft();
    });
    tabsEl.addEventListener('click', (event) => {
      const close = event.target.closest('[data-close-tab]');
      if (close) {
        event.stopPropagation();
        closeTab(close.dataset.closeTab);
        return;
      }
      const tab = event.target.closest('.web-assist-tab[data-tab-id]');
      if (tab) activateTab(tab.dataset.tabId);
    });
    tabsEl.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      // Native buttons own Enter/Space; tab activation must not cancel close.
      if (event.target.closest('[data-close-tab]')) return;
      const tab = event.target.closest('.web-assist-tab[data-tab-id]');
      if (!tab || !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      activateTab(tab.dataset.tabId);
    });
    window.addEventListener('resize', scheduleLayout);
    window.addEventListener('resize', scheduleActivityMeasurement);
    window.addEventListener('i18n-change', event => {
      refreshCopy(event);
      refreshTooltip();
    });
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        applyCompactLayout();
        revealActiveTab();
        scheduleLayout();
        scheduleActivityMeasurement();
        refreshTooltip();
      });
      resizeObserver.observe(panel);
      resizeObserver.observe(shell);
      resizeObserver.observe(host);
      resizeObserver.observe(activityBtn);
      resizeObserver.observe(activityListEl);
    }
    overlaySubscription?.();
    overlaySubscription = window.OverlayManager.subscribe(() => {
      syncVisibility();
      scheduleLayout();
      revealCurrentTask();
    });
    refreshCopy();
    renderState(currentState);
    return shell;
  }

  function refreshCopy(event) {
    if (!shell) return;
    setButtonCopy(backBtn, 'web_assist.back', 'Back');
    setButtonCopy(forwardBtn, 'web_assist.forward', 'Forward');
    setButtonCopy(reloadBtn, 'web_assist.reload', 'Reload');
    setButtonCopy(moreBtn, 'common.more', 'More');
    setButtonCopy(pageSizeBtn, 'web_assist.page_size', 'Page size');
    setButtonCopy(annotateBtn, 'web_assist.annotate', 'Annotate');
    findInput.placeholder = label('web_assist.find_placeholder', 'Find in page');
    findInput.setAttribute('aria-label', findInput.placeholder);
    setButtonCopy(shell.querySelector('[data-act="find-previous"]'), 'web_assist.find_previous', 'Previous match');
    setButtonCopy(shell.querySelector('[data-act="find-next"]'), 'web_assist.find_next', 'Next match');
    setButtonCopy(shell.querySelector('[data-act="find-close"]'), 'web_assist.find_close', 'Close find');
    setButtonCopy(addToChatBtn, 'web_assist.add_to_chat', 'Add to chat');
    shell.querySelector('[data-act="handback"]').textContent = label('web_assist.handback', 'Let AI continue');
    annotateExitBtn.textContent = label('web_assist.annotate_exit', 'Stop annotating');
    errorEl.querySelector('[data-act="error-reload"] span').textContent = label('web_assist.reload', 'Reload');
    setButtonCopy(shell.querySelector('[data-act="add"]'), 'web_assist.add_tab', 'New tab');
    addressInput.placeholder = label('web_assist.address_placeholder', 'Search Bing or enter a URL');
    addressInput.setAttribute('aria-label', addressInput.placeholder);
    shell.querySelector('.web-assist-empty-title').textContent = label('web_assist.empty_title', 'Browse in this task');
    shell.querySelector('.web-assist-empty-hint').textContent = label('web_assist.empty_hint', 'Search Bing or enter a URL above.');
    permissionPromptEl.querySelector('#web-assist-permission-title').textContent = label('web_assist.permission_title', 'Website permission');
    permissionPromptEl.querySelector('[data-act="deny-permission"]').textContent = label('web_assist.permission_deny', 'Deny');
    permissionPromptEl.querySelector('[data-act="allow-permission"]').textContent = label('web_assist.permission_allow', 'Allow');
    pageDialogEl.querySelector('[data-act="cancel-dialog"]').textContent = label('common.cancel', 'Cancel');
    pageDialogEl.querySelector('[data-act="accept-dialog"]').textContent = label('common.confirm', 'Confirm');
    setButtonCopy(activityBtn, 'web_assist.activity', 'Activity');
    shell.querySelector('#web-assist-activity-title').textContent = label('web_assist.activity', 'Activity');
    setButtonCopy(shell.querySelector('[data-act="close-activity"]'), 'web_assist.activity_close', 'Close activity');
    refreshExpandCopy();
    if (!activityEl.hidden) renderActivity();
    renderState(currentState);
    if (event?.type === 'i18n-change' && activePermissionPrompt) {
      const epoch = contextEpoch;
      window.orkas.invoke('webAssist.state', {}).then(result => {
        if (epoch === contextEpoch && result?.state) renderState(result.state);
      }).catch(() => { log.warn('browser permission translation refresh failed'); });
    }
  }

  // Requests are delivered with trusted renderer state, so background tasks
  // retain their own prompt without polling ledgers on every page update.
  function renderPermissionPrompt() {
    if (!permissionPromptEl) return;
    const tab = selectedTab();
    const request = activeView === 'conversation' && panelOpen && panelTab === 'browser'
      && currentState?.active_tab_id === tab?.tab_id && !tab?.page_dialog ? tab?.permission_request : null;
    permissionPromptEl.hidden = !request;
    if (activityBtn) activityBtn.disabled = !!request;
    if (!request) { activePermissionPrompt = null; return; }
    permissionPromptEl.querySelector('.web-assist-permission-message').textContent = request.message;
    permissionPromptEl.querySelector('.web-assist-prompt-site').textContent = siteName(request.origin);
    const promptIcon = permissionPromptEl.querySelector('.web-assist-prompt-icon');
    const iconName = permissionIcon(request.permission);
    if (promptIcon.dataset.icon !== iconName) {
      promptIcon.dataset.icon = iconName;
      promptIcon.innerHTML = icon(iconName);
    }
    if (activePermissionPrompt?.id === request.id && activePermissionPrompt.epoch === contextEpoch) return;
    activePermissionPrompt = { ...request, tabId: tab.tab_id, epoch: contextEpoch };
    permissionPromptEl.querySelector('.web-assist-permission-error').hidden = true;
    permissionPromptEl.querySelectorAll('button').forEach(button => { button.disabled = false; });
    setActivityOpen(false);
    // Denial owns the default keyboard focus, and no background tab opens UI.
    permissionPromptEl.querySelector('[data-act="deny-permission"]').focus();
  }

  async function answerPermissionPrompt(allowed) {
    const request = activePermissionPrompt;
    if (!request || permissionPromptEl.hidden
      || permissionPromptEl.querySelector('[data-act="deny-permission"]').disabled) return;
    const isCurrent = () => activePermissionPrompt?.id === request.id && contextEpoch === request.epoch
      && selectedTab()?.tab_id === request.tabId && selectedTab()?.permission_request?.id === request.id;
    if (!isCurrent()) return;
    permissionPromptEl.querySelectorAll('button').forEach(button => { button.disabled = true; });
    try {
      const result = await window.orkas.invoke('webAssist.permissionResponse', {
        tabId: request.tabId, requestId: request.id, allowed,
      });
      if (!isCurrent()) return;
      if (!result?.handled) throw new Error('permission response failed');
      delete selectedTab().permission_request;
      renderState(currentState);
    } catch (_) {
      if (!isCurrent()) return;
      const error = permissionPromptEl.querySelector('.web-assist-permission-error');
      error.textContent = label('web_assist.permission_failed', 'Could not save your choice. Try again.');
      error.hidden = false;
    } finally {
      if (isCurrent()) permissionPromptEl.querySelectorAll('button').forEach(button => { button.disabled = false; });
    }
  }

  function renderPageDialog() {
    if (!pageDialogEl) return;
    const tab = selectedTab();
    const request = activeView === 'conversation' && panelOpen && panelTab === 'browser'
      && currentState?.active_tab_id === tab?.tab_id ? tab?.page_dialog : null;
    pageDialogEl.hidden = !request;
    if (activityBtn) activityBtn.disabled = !!request || !permissionPromptEl.hidden;
    if (!request) { activePageDialog = null; return; }
    pageDialogEl.querySelector('.web-assist-permission-message').textContent = request.message;
    // Name the page's site, as browsers do; a page without one keeps the generic title.
    const site = siteName(tab.display_url);
    pageDialogEl.querySelector('#web-assist-page-dialog-title').textContent = site
      ? label('web_assist.page_dialog_title', '{site} says', { site })
      : label('web_assist.title', 'Browser');
    pageDialogEl.querySelector('[data-act="accept-dialog"]').textContent = request.type === 'alert'
      ? label('common.ok', 'OK') : label('common.confirm', 'Confirm');
    if (activePageDialog?.id === request.id && activePageDialog.epoch === contextEpoch) return;
    activePageDialog = { id: request.id, tabId: tab.tab_id, epoch: contextEpoch };
    pageDialogEl.querySelector('.web-assist-permission-message').scrollTop = 0;
    pageDialogEl.querySelector('.web-assist-permission-error').hidden = true;
    pageDialogEl.querySelectorAll('button').forEach(button => { button.disabled = false; });
    const prompt = request.type === 'prompt';
    pageDialogEl.querySelector('.form-row').hidden = !prompt;
    pageDialogEl.querySelector('input').value = prompt ? request.value || '' : '';
    const cancel = pageDialogEl.querySelector('[data-act="cancel-dialog"]');
    cancel.hidden = request.type === 'alert';
    setActivityOpen(false);
    (prompt ? pageDialogEl.querySelector('input') : cancel.hidden
      ? pageDialogEl.querySelector('[data-act="accept-dialog"]') : cancel).focus();
  }

  function claimPageDialog() {
    if (!activePageDialog || pageDialogEl.hidden) return;
    void window.orkas.invoke('webAssist.dialogResponse', { tabId: activePageDialog.tabId,
      requestId: activePageDialog.id, editing: true, ...(selectedTab()?.page_dialog?.type === 'prompt'
        ? { value: pageDialogEl.querySelector('input').value } : {}) }).catch(() => { log.warn('browser dialog input claim failed'); });
  }

  async function answerPageDialog(accepted) {
    const request = activePageDialog;
    if (!request || pageDialogEl.hidden || pageDialogEl.querySelector('[data-act="accept-dialog"]').disabled) return;
    const isCurrent = () => activePageDialog?.id === request.id && contextEpoch === request.epoch
      && selectedTab()?.tab_id === request.tabId && selectedTab()?.page_dialog?.id === request.id;
    if (!isCurrent()) return;
    pageDialogEl.querySelectorAll('button').forEach(button => { button.disabled = true; });
    try {
      const result = await window.orkas.invoke('webAssist.dialogResponse', { tabId: request.tabId,
        requestId: request.id, accepted, ...(selectedTab().page_dialog.type === 'prompt'
          ? { value: pageDialogEl.querySelector('input').value } : {}) });
      if (!isCurrent()) return;
      if (!result?.handled) throw new Error('dialog response failed');
      delete selectedTab().page_dialog;
      renderState(currentState);
    } catch (_) {
      if (!isCurrent()) return;
      const error = pageDialogEl.querySelector('.web-assist-permission-error');
      error.textContent = label('web_assist.permission_failed', 'Could not save your choice. Try again.');
      error.hidden = false;
    } finally {
      if (isCurrent()) pageDialogEl.querySelectorAll('button').forEach(button => { button.disabled = false; });
    }
  }

  /** Host of an http(s) page or origin; empty for anything else. */
  function siteName(value) {
    try {
      const url = new URL(String(value || ''));
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.host : '';
    } catch (_) {
      return '';
    }
  }

  const PERMISSION_ICONS = { notifications: 'bell', media: 'camera', 'display-capture': 'monitor' };
  function permissionIcon(permission) {
    const name = String(permission || '');
    if (Object.hasOwn(PERMISSION_ICONS, name)) return PERMISSION_ICONS[name];
    return /clipboard/i.test(name) ? 'clipboard-list' : 'lock';
  }

  function setActivityOpen(open, restoreFocus = false) {
    if (!activityEl) return;
    activityEl.hidden = !open;
    activityBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      positionActivity();
      renderActivity();
      activityEl.querySelector('[data-act="close-activity"]').focus();
    } else {
      activityRequest += 1;
      activityRefresh = null;
      if (restoreFocus) activityBtn.focus();
    }
    syncVisibility();
  }

  function positionActivity() {
    if (!activityEl || activityEl.hidden) return;
    // Anchor in browser-chrome coordinates, including when the drawer moves
    // or fills the window. The page has a different origin below the toolbar.
    const bounds = shell.getBoundingClientRect();
    const anchor = activityBtn.getBoundingClientRect();
    const top = anchor.bottom - bounds.top + 4;
    const right = Math.max(8, Math.min(bounds.right - anchor.right,
      shell.clientWidth - activityEl.offsetWidth - 8));
    activityEl.style.top = `${top}px`;
    activityEl.style.right = `${right}px`;
    activityEl.style.maxHeight = `${Math.max(0, shell.clientHeight - top - 8)}px`;
  }

  function scheduleActivityMeasurement() {
    if (!activityEl || activityEl.hidden || activityMeasureFrame) return;
    activityMeasureFrame = window.requestAnimationFrame(() => {
      activityMeasureFrame = 0;
      positionActivity();
      if (activityListEl.clientWidth !== activityMeasuredWidth) measureActivityGroups();
    });
  }

  function measureActivityGroups() {
    if (!activityListEl || activityEl.hidden) return;
    const groups = Array.from(activityListEl.querySelectorAll('.web-assist-trail-group'));
    // Measure natural heights once per render/width change, before allowing
    // Chromium to skip offscreen contents. Guessed heights move the scrollbar
    // when long URLs or download controls enter the viewport. Batch writes and
    // reads so this does not force a separate layout for every group.
    groups.forEach(group => group.classList.remove('is-contained'));
    const heights = groups.map(group => group.getBoundingClientRect().height);
    groups.forEach((group, index) => {
      group.style.setProperty('--activity-group-height', `${heights[index]}px`);
      group.classList.add('is-contained');
    });
    activityMeasuredWidth = activityListEl.clientWidth;
  }

  // Collapse bursts into one read and at most one trailing read per in-flight
  // update. Closed panels do no work; reopening always reads the latest ledger.
  function refreshActivity(event) {
    if (activeView !== 'conversation' || event?.conversation_id !== activeCid || !activityEl || activityEl.hidden) return;
    if (activityRefresh) {
      activityRefresh.dirty = true;
      return activityRefresh.promise;
    }
    const job = { dirty: true, epoch: contextEpoch };
    activityRefresh = job;
    job.promise = Promise.resolve().then(async () => {
      while (activityRefresh === job && job.epoch === contextEpoch && !activityEl.hidden && job.dirty) {
        job.dirty = false;
        await renderActivity(true);
      }
    }).finally(() => {
      if (activityRefresh === job) activityRefresh = null;
    });
    return job.promise;
  }

  function activityLocale() {
    try {
      return typeof getLocaleMeta === 'function' && typeof getLang === 'function'
        ? getLocaleMeta(getLang()).intlLocale : undefined;
    } catch (_) {
      return undefined;
    }
  }

  /** Time of day in the interface language (the day is the group heading). */
  function activityTime(at) {
    try { return new Intl.DateTimeFormat(activityLocale(), { hour: 'numeric', minute: '2-digit' }).format(new Date(at)); }
    catch (_) { return new Date(at).toISOString().slice(11, 16); }
  }

  function activityDayKey(at) {
    const date = new Date(at);
    return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  }

  function activityDay(at) {
    const date = new Date(at);
    const today = new Date();
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (activityDayKey(at) === activityDayKey(today.getTime())) return label('sidebar.bucket.today', 'Today');
    if (activityDayKey(at) === activityDayKey(yesterday.getTime())) return label('sidebar.bucket.yesterday', 'Yesterday');
    try {
      return new Intl.DateTimeFormat(activityLocale(), {
        month: 'short', day: 'numeric', ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
      }).format(date);
    } catch (_) {
      return date.toISOString().slice(0, 10);
    }
  }

  /** A visit reads as its site and then the rest of the address, without the scheme. */
  function activityAddress(value) {
    const text = String(value || '');
    try {
      const url = new URL(text);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        const rest = `${url.pathname === '/' ? '' : url.pathname}${url.search}${url.hash}`;
        // Display only: percent-escapes read as the characters they stand for.
        try { return { host: url.host, rest: decodeURI(rest) }; } catch (_) { return { host: url.host, rest }; }
      }
    } catch (_) { /* shown as written */ }
    return { host: text, rest: '' };
  }

  // Read the bounded task ledgers on demand. A late response or detached grant
  // button must never affect another task, including after returning to this one.
  async function renderActivity(preserve = false) {
    if (!activityEl || activityEl.hidden || !activityListEl) return;
    const cid = activeView === 'conversation' ? activeCid : '';
    const epoch = contextEpoch;
    const request = ++activityRequest;
    if (!preserve || !activityListEl.children.length) {
      activityListEl.textContent = '';
      const loading = document.createElement('li');
      loading.className = 'web-assist-trail-empty';
      loading.textContent = label('web_assist.loading', 'Loading…');
      activityListEl.appendChild(loading);
    }
    const results = cid ? await Promise.allSettled([
      window.orkas.invoke('webAssist.navigations', { conversation_id: cid }),
      window.orkas.invoke('webAssist.downloads', { conversation_id: cid }),
    ]) : [];
    if (epoch !== contextEpoch || request !== activityRequest || activityEl.hidden) return;
    const scrollTop = preserve ? activityListEl.scrollTop : 0;
    activityListEl.textContent = '';
    const navigation = results[0]?.status === 'fulfilled' ? results[0].value : null;
    const downloads = results[1]?.status === 'fulfilled' ? results[1].value : null;
    const entries = [
      ...(navigation?.navigations || []).map(entry => ({ ...entry, kind: 'navigation' })),
      ...(downloads?.downloads || []).map(entry => ({ ...entry, kind: 'download' })),
    ].sort((a, b) => b.at - a.at);
    if (results.some(result => result.status === 'rejected' || result.value?.ok === false)) {
      const error = document.createElement('li');
      error.className = 'web-assist-trail-empty';
      error.textContent = label('web_assist.activity_failed', 'Some activity could not be loaded. Close and reopen to retry.');
      activityListEl.appendChild(error);
    } else if (!entries.length) {
      const empty = document.createElement('li');
      empty.className = 'web-assist-trail-empty';
      empty.textContent = label('web_assist.activity_empty', 'No visits or downloads in this task yet.');
      activityListEl.appendChild(empty);
    }
    let rowContainer = activityListEl;
    let day = '';
    for (const [index, entry] of entries.entries()) {
      // Contain small batches rather than individual rows: scrolling then
      // skips most paint work without relaying out hundreds of auto containers.
      // Keep every record and its controls in the DOM for find and keyboard use.
      if (entries.length > 40 && index % 20 === 0) {
        rowContainer = document.createElement('div');
        rowContainer.className = 'web-assist-trail-group';
        rowContainer.setAttribute('role', 'presentation');
        activityListEl.appendChild(rowContainer);
      }
      if (activityDayKey(entry.at) !== day) {
        day = activityDayKey(entry.at);
        const heading = document.createElement('li');
        heading.className = 'web-assist-trail-day';
        // A day label, not a visit: keep the list's item count equal to its records.
        heading.setAttribute('role', 'none');
        heading.textContent = activityDay(entry.at);
        rowContainer.appendChild(heading);
      }
      const download = entry.kind === 'download';
      const row = document.createElement('li');
      row.className = 'web-assist-trail-row';
      const marker = document.createElement('span');
      marker.className = 'web-assist-activity-marker';
      marker.innerHTML = icon(download ? 'download' : 'globe');
      if (download && entry.state === 'saved') marker.dataset.kind = 'saved';
      marker.title = download ? label('web_assist.activity_download', 'Download') : label('web_assist.activity_visit', 'Visit');
      const when = document.createElement('time');
      when.className = 'web-assist-trail-time';
      when.dateTime = new Date(entry.at).toISOString();
      when.textContent = activityTime(entry.at);
      const what = document.createElement('span');
      what.className = 'web-assist-trail-url';
      // Page-controlled text must never become markup.
      if (download) what.textContent = entry.filename;
      else {
        const address = activityAddress(entry.url);
        const host = document.createElement('span');
        host.className = 'web-assist-trail-host';
        host.textContent = address.host;
        const rest = document.createElement('span');
        rest.className = 'web-assist-trail-path';
        rest.textContent = address.rest;
        what.append(host, rest);
      }
      what.title = download ? `${entry.filename} — ${entry.origin}` : entry.url;
      row.append(marker, when, what);
      if (download) {
        const state = document.createElement('span');
        state.className = 'web-assist-activity-badge';
        state.dataset.state = String(entry.state || '');
        state.textContent = entry.state === 'downloading' ? label('web_assist.loading', 'Loading…') : entry.state === 'saved'
          ? label('web_assist.download_saved', 'saved to attachments')
          : label('web_assist.download_failed', 'failed');
        row.appendChild(state);
      }
      if (download && entry.state === 'saved') {
        const actions = document.createElement('div');
        actions.className = 'web-assist-download-actions';
        const buttons = [];
        let busy = false;
        const isCurrent = () => epoch === contextEpoch && cid === activeCid && activeView === 'conversation'
          && !activityEl.hidden && request === activityRequest;
        for (const action of ['view', 'reveal']) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn btn-ghost btn-sm';
          button.dataset.downloadAction = action;
          button.textContent = action === 'view'
            ? label('chat.process.action_view_file', 'View file')
            : label('chat.preview_reveal_title', 'Open in folder');
          button.addEventListener('click', async () => {
            if (busy || !isCurrent()) return;
            busy = true;
            buttons.forEach(item => { item.disabled = true; });
            try {
              // Resolve through the task attachment boundary; page filenames
              // must never be interpreted as arbitrary local paths.
              const file = await window.orkas.invoke('attachments.absPath', { cid, name: entry.filename });
              if (!isCurrent()) return;
              if (!file?.ok || !file.path) {
                uiToast(label('web_assist.download_unavailable', 'File unavailable. Check that the download finished and the file has not been moved or deleted.'), { variant: 'warning' });
                return;
              }
              if (action === 'view') await openChatFileViewer(file.path, entry.filename, { cid });
              else {
                const result = await window.orkas.invoke('workspace.revealPath', { path: file.path, cid });
                if (!result?.ok) throw new Error('reveal failed');
              }
            } catch (_) {
              if (isCurrent()) uiToast(label(action === 'reveal' ? 'contexts.reveal_failed' : 'web_assist.download_unavailable',
                'Could not open the file or its folder. Try again.'), { variant: 'warning' });
            } finally {
              busy = false;
              buttons.forEach(item => { item.disabled = false; });
            }
          });
          buttons.push(button);
          actions.appendChild(button);
        }
        row.appendChild(actions);
      }
      rowContainer.appendChild(row);
    }
    measureActivityGroups();
    activityListEl.scrollTop = scrollTop;
  }

  function ensureMainActiveTab(retry = false) {
    if (!windowPresented) return;
    const tab = selectedTab();
    if (tab?.suspended && tab.error_code && !retry) return;
    if (!tab || (currentState?.active_tab_id === tab.tab_id && !tab.suspended) || activationInFlight?.tabId === tab.tab_id) return;
    if (!(panelOpen && panelTab === 'browser' && activeView === 'conversation')) return;
    const request = { tabId: tab.tab_id };
    activationInFlight = request;
    window.orkas.invoke('webAssist.activateTab', { tabId: tab.tab_id }).then((result) => {
      if (activationInFlight === request && result?.ok && result.state) renderState(result.state);
    }).catch((error) => {
      log.warn('tab activation failed', { error: (error && error.message) || String(error) });
    }).finally(() => {
      // A newer selection owns presentation. A deferred wake is retried by the
      // native exit/window event, never by spinning on a suspended snapshot.
      if (activationInFlight === request) activationInFlight = null;
    });
  }

  function setWindowPresentation(payload) {
    if (typeof payload?.active !== 'boolean' || windowPresented === payload.active) return;
    windowPresented = payload.active;
    if (windowPresented) ensureMainActiveTab();
  }

  function dialogIsOpen() {
    return window.OverlayManager.hasModalLayers();
  }

  function modalIsOpen() {
    return window.OverlayManager.hasOpenLayers();
  }

  async function hideNativeView() {
    try {
      await window.orkas.invoke('webAssist.layout', {
        visible: false, overlayRevision: window.OverlayManager.version(), overlayEpoch: window.OverlayManager.epoch(),
      });
    } catch { log.warn('native view hide failed'); }
  }

  function syncVisibility() {
    if (!shell) return;
    const tab = selectedTab();
    const shown = panelOpen && panelTab === 'browser' && activeView === 'conversation' && !!activeCid;
    if (shown && tab?.suspended && !tab.error_code) ensureMainActiveTab();
    if (shell.hidden !== !shown) shell.hidden = !shown;
    const ready = shown && !tab?.suspended && !!tab?.display_url && !pageErrorCode(tab)
      && currentState?.active_tab_id === tab.tab_id;
    window.OverlayManager.setBrowserTarget(ready ? host : null);
    const next = ready && !window.OverlayManager.isBrowserOccluded();
    const nextTabId = ready ? tab.tab_id : '';
    if (nativeVisible === next && nativeTabId === nextTabId) return;
    layoutRevision += 1;
    nativeVisible = next;
    nativeTabId = nextTabId;
    if (next) scheduleLayout();
    // Occlusion is presentation only. Main retains the page's logical
    // selection, activity and viewport while its pixels are suppressed.
    else if (!ready && currentState?.open) void hideNativeView();
  }

  /** Load failures and frozen pages are shown in the page area. */
  function pageErrorCode(tab) {
    const code = tab?.error_code;
    return tab?.display_url && !tab.loading && (code === 'page_load_failed' || code === 'page_unresponsive') ? code : '';
  }

  function scheduleLayout() {
    if (!nativeVisible || !host || host.hidden || layoutFrame) return;
    layoutFrame = window.requestAnimationFrame(async () => {
      layoutFrame = 0;
      const request = layoutRevision;
      // Measure existing layers before every native reveal, including a panel
      // opened after a popup and a layout changed while awaiting main.
      window.OverlayManager.refresh();
      if (!await window.OverlayManager.settled() || request !== layoutRevision
        || !nativeVisible || !host || host.hidden) return;
      const rect = host.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 80) return;
      window.orkas.invoke('webAssist.layout', {
        x: Math.round(rect.left), y: Math.round(rect.top),
        width: Math.round(rect.width), height: Math.round(rect.height),
        overlayRevision: window.OverlayManager.version(), overlayEpoch: window.OverlayManager.epoch(),
      }).then((result) => {
        if (request !== layoutRevision || !nativeVisible) return;
        if (result?.ok) {
          window.OverlayManager.setPresentedBounds(result.bounds);
          if (result.state) renderState(result.state);
        }
      }).catch(() => { log.warn('native view layout failed'); });
    });
  }

  // In-app full screen. The browser fills the window while the task keeps its
  // live page, tabs and session; the stored panel width is left untouched so
  // returning restores the width the user chose.
  function refreshExpandCopy() {
    if (!expandBtn) return;
    const key = expanded ? 'web_assist.exit_full_screen' : 'web_assist.full_screen';
    const text = label(key, expanded ? 'Exit full screen' : 'Full screen');
    // Markup comes from the trusted icon set, never from page-controlled text.
    expandBtn.innerHTML = icon(expanded ? 'minimize' : 'maximize');
    expandBtn.setAttribute('aria-label', text);
    expandBtn.setAttribute('aria-pressed', String(expanded));
  }

  function setExpandedBackgroundInert(panel, next) {
    if (!next) {
      for (const element of expandedInerted) element.inert = false;
      expandedInerted.clear();
      return;
    }
    const app = panel?.closest('.app-container');
    if (!app) return;
    // Leave body-level dialogs outside the app available while the browser
    // covers the sidebar, composer and other app panels.
    for (let current = panel; current !== app; current = current.parentElement) {
      for (const sibling of current.parentElement.children) {
        if (sibling === current || sibling.inert) continue;
        sibling.inert = true;
        expandedInerted.add(sibling);
      }
    }
  }

  function setExpanded(next, restoreFocus = false) {
    const panel = document.getElementById('conversation-info-panel');
    const wanted = !!panel && !!next && panelOpen && panelTab === 'browser' && activeView === 'conversation';
    if (expanded !== wanted) {
      expanded = wanted;
      panel?.classList.toggle('is-web-assist-expanded', expanded);
      setExpandedBackgroundInert(panel, expanded);
      if (restoreFocus) expandBtn?.focus();
      // The native page is placed by rectangle, so it has to follow the new
      // host bounds even though visibility itself did not change.
      syncVisibility();
      scheduleLayout();
    }
    refreshExpandCopy();
  }

  function ensureDefaultTab() {
    if (!panelOpen || panelTab !== 'browser' || activeView !== 'conversation' || !activeCid) return Promise.resolve(false);
    if (defaultTabRequests.has(activeCid)) return defaultTabRequests.get(activeCid);
    if (tabsForConversation().length) return Promise.resolve(true);
    const cid = activeCid;
    const request = window.orkas.invoke('webAssist.addTab', { conversationId: cid, ifEmpty: true }).then((result) => {
      if (!result?.ok) throw new Error(result?.error || 'add failed');
      // A delayed response belongs to its original task, not the current one.
      if (activeCid === cid && activeView === 'conversation') renderState(result.state);
      return true;
    }).catch(() => {
      if (activeCid === cid && panelOpen && panelTab === 'browser' && typeof uiToast === 'function') {
        uiToast(label('web_assist.add_tab_failed', 'Could not add a browser tab.'), { variant: 'warning' });
      }
      log.warn('default tab creation failed');
      return false;
    }).finally(() => defaultTabRequests.delete(cid));
    defaultTabRequests.set(cid, request);
    return request;
  }

  async function addTab() {
    if (!activeCid) return false;
    const cid = activeCid;
    if (defaultTabRequests.has(cid)) await defaultTabRequests.get(cid);
    if (activeCid !== cid) return false;
    try {
      const result = await window.orkas.invoke('webAssist.addTab', { conversationId: cid });
      if (!result?.ok) throw new Error(result?.error || 'add failed');
      if (result.state?.active_tab_id) activeTabByCid.set(cid, result.state.active_tab_id);
      if (activeCid !== cid) return true;
      renderState(result.state);
      window.requestAnimationFrame(() => addressInput?.focus());
      return true;
    } catch (error) {
      if (typeof uiToast === 'function') uiToast(label('web_assist.add_tab_failed', 'Could not add a browser tab.'), { variant: 'warning' });
      log.warn('add tab failed', { error: (error && error.message) || String(error) });
      return false;
    }
  }

  async function activateTab(tabId) {
    if (!tabId) return;
    activeTabByCid.set(activeCid, tabId);
    renderState(currentState);
    ensureMainActiveTab(true);
  }

  async function closeTab(tabId) {
    if (!tabId) return;
    try {
      const result = await window.orkas.invoke('webAssist.closeTab', { tabId });
      if (!result?.ok) throw new Error(result?.error || 'close failed');
      if (activeTabByCid.get(activeCid) === tabId) activeTabByCid.delete(activeCid);
      renderState(result.state);
      await ensureDefaultTab();
    } catch (error) {
      if (typeof uiToast === 'function') uiToast(label('web_assist.close_failed', 'Could not close this browser tab.'), { variant: 'warning' });
      log.warn('close tab failed', { error: (error && error.message) || String(error) });
    }
  }

  async function navigateToAddress(event) {
    event.preventDefault();
    const cid = activeCid;
    const url = String(addressInput?.value || '').trim();
    if (!url) return;
    let tab = selectedTab();
    if (!tab && !await ensureDefaultTab()) return;
    if (activeCid !== cid) return;
    tab = selectedTab();
    if (!tab) return;
    try {
      addressDirty = false;
      const result = await window.orkas.invoke('webAssist.navigateTo', { tabId: tab.tab_id, url });
      if (!result?.ok) throw new Error(result?.error || 'navigation failed');
      renderState(result.state);
    } catch (error) {
      if (typeof uiToast === 'function') uiToast(label('web_assist.invalid_url', 'Enter a web address or search terms.'), { variant: 'warning' });
      log.warn('address navigation failed', { error: (error && error.message) || String(error) });
    }
  }

  async function navigate(action) {
    try {
      const result = await window.orkas.invoke('webAssist.navigate', { action });
      if (result?.ok && result.state) renderState(result.state);
    } catch (error) {
      log.warn('navigation failed', { action, error: (error && error.message) || String(error) });
    }
  }

  const PAGE_SIZES = [
    ['390x844', 'web_assist.size_phone', 'Phone'],
    ['768x1024', 'web_assist.size_tablet', 'Tablet'],
    ['1280x800', 'web_assist.size_desktop', 'Desktop'],
    ['1920x1080', 'web_assist.size_wide', 'Wide screen'],
  ];

  function pageSizeText(tab) {
    if (!tab?.page_size) return '';
    const zoom = Number.isFinite(tab.page_zoom) ? `${tab.page_zoom}%` : '';
    if (tab.page_size === 'scale') return zoom;
    // Main reports the size actually laid out, which a narrow panel can limit.
    const [width, height] = Array.isArray(tab.page_viewport) ? tab.page_viewport : String(tab.page_size).split('x');
    return [`${width} × ${height}`, zoom].filter(Boolean).join(' · ');
  }

  async function setPageSize(size) {
    const tab = selectedTab();
    if (!tab?.display_url) return;
    try {
      const result = await window.orkas.invoke('webAssist.setPageSize', { tabId: tab.tab_id, size });
      if (result?.state) renderState(result.state);
    } catch { log.warn('browser page size failed'); }
  }

  function setMenuOpen(button, open) {
    if (!button) return;
    if (button === pageSizeBtn) pageSizeMenuOpen = open;
    button.classList.toggle('is-active', open || (button === pageSizeBtn && !!pageSizeText(selectedTab())));
    if (button.hasAttribute('aria-expanded')) button.setAttribute('aria-expanded', String(open));
  }

  function openPageSizeMenu(anchor = pageSizeBtn) {
    const tab = selectedTab();
    if (!tab?.display_url || typeof showContextMenu !== 'function') return;
    const current = tab.page_size || 'auto';
    const choose = (size) => () => setPageSize(size);
    const mark = (size) => (current === size ? 'check' : undefined);
    const rect = anchor.getBoundingClientRect();
    const owner = anchor === pageSizeBtn ? pageSizeBtn : moreBtn;
    setMenuOpen(owner, true);
    showContextMenu({ clientX: anchor === pageSizeBtn ? rect.left : rect.right, clientY: rect.bottom + 4 }, [
      { label: label('web_assist.page_size_auto', 'Auto (desktop layout)'), trailingIcon: mark('auto'), onClick: choose('auto') },
      { label: label('web_assist.zoom_in', 'Zoom in'), separatorBefore: true, onClick: choose('zoom_in') },
      { label: label('web_assist.zoom_out', 'Zoom out'), onClick: choose('zoom_out') },
      ...PAGE_SIZES.map(([size, key, fallback], index) => {
        const [width, height] = size.split('x');
        return { label: `${label(key, fallback)} · ${width} × ${height}`, trailingIcon: mark(size), separatorBefore: index === 0, onClick: choose(size) };
      }),
    ], { onClose: () => setMenuOpen(owner, false) });
  }

  /** Less frequent page actions. A narrow panel also folds the page action
   * buttons in here so the address stays readable. */
  function openMoreMenu() {
    const tab = selectedTab();
    if (!tab?.display_url || typeof showContextMenu !== 'function') return;
    const compact = shell.classList.contains('is-compact');
    const capturable = tab.display_url !== 'about:blank' && !tab.suspended && !tab.loading;
    const items = compact ? [
      { label: label('web_assist.annotate', 'Annotate'), icon: 'edit-pencil', disabled: !capturable && !annotating, onClick: () => { void toggleAnnotate(); } },
      { label: label('web_assist.add_to_chat', 'Add to chat'), icon: 'message-square', disabled: !capturable || !!annotating, onClick: () => { void addPageToChat(); } },
      { label: label('web_assist.page_size', 'Page size'), icon: 'monitor', onClick: () => openPageSizeMenu(moreBtn) },
    ] : [];
    items.push(
      { label: label('web_assist.open_external', 'Open in default browser'), icon: 'external', separatorBefore: compact,
        disabled: tab.display_url === 'about:blank', onClick: openExternal },
      { label: label('web_assist.permissions', "Reset this site's permissions"), icon: 'undo', onClick: resetSitePermissions },
    );
    const rect = moreBtn.getBoundingClientRect();
    setMenuOpen(moreBtn, true);
    showContextMenu({ clientX: rect.right, clientY: rect.bottom + 4 }, items, { onClose: () => setMenuOpen(moreBtn, false) });
  }

  async function resetSitePermissions() {
    const tab = selectedTab();
    if (!tab) return;
    try {
      const result = await window.orkas.invoke('webAssist.resetPermissions', { tabId: tab.tab_id });
      if (!result?.ok) throw new Error(result?.code || 'reset failed');
      if (typeof uiToast === 'function') uiToast(label('web_assist.permissions_reset', "This site's permissions were reset."), { variant: 'success' });
    } catch { log.warn('browser permission reset failed'); }
  }

  /** The failed page's own retry: a suspended or unselected tab reloads by
   * activation, which is how main restores it. */
  function retryFailedPage() {
    const tab = selectedTab();
    if (!tab) return;
    if (tab.suspended || currentState?.active_tab_id !== tab.tab_id) { void activateTab(tab.tab_id); return; }
    void navigate('reload');
  }

  /** Cmd (macOS) or Ctrl with =/+, - or 0, as in Chrome; never during IME composition. */
  function pageZoomKey(event) {
    if (event.isComposing || event.keyCode === 229 || event.altKey) return '';
    const mac = /Mac/i.test(String(navigator.platform || ''));
    if (!(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return '';
    if (event.key === '=' || event.key === '+') return 'zoom_in';
    if (event.key === '-' || event.key === '_') return 'zoom_out';
    if (event.key === '0') return 'auto';
    return '';
  }

  // ── Bringing the page into this task's chat ──
  // The capture (masked screenshot) is saved by main as a pending attachment of
  // the task; the line below goes into the chat input for the user to finish.

  const CAPTURE_TARGET_TYPES = ['button', 'link', 'field', 'checkbox', 'select', 'image', 'heading'];
  const CAPTURE_TARGET_FALLBACK = { button: 'button', link: 'link', field: 'field', checkbox: 'checkbox', select: 'drop-down', image: 'image', heading: 'heading', element: 'element' };

  /** Address without scheme or trailing slash, as people write it. */
  function captureAddress(url) {
    return String(url || '').replace(/^https?:\/\//i, '').replace(/\/$/, '');
  }

  function captureTarget(target) {
    const type = CAPTURE_TARGET_TYPES.includes(target?.type) ? target.type : 'element';
    const name = label(`web_assist.target_${type}`, CAPTURE_TARGET_FALLBACK[type]);
    const text = String(target?.label || '').trim();
    const named = text ? label('web_assist.target_labeled', '{type} "{label}"', { type: name, label: text }) : name;
    // The element's CSS selector, a literal in every language, lets the Agent
    // find it in the page source.
    const selector = String(target?.selector || '').trim();
    return selector && !selector.includes('`') ? `${named} \`${selector}\`` : named;
  }

  /** The line a capture adds to the chat input. */
  function captureLine(result, number) {
    const url = captureAddress(result?.display_url);
    // Untitled: a site by its host, a local page by its file name.
    const local = /^(?:\/|[A-Za-z]:\\)/.test(url);
    const title = String(result?.title || '').trim() || (local ? url.split(/[\\/]/).pop() : url.split('/')[0]);
    if (result?.kind === 'page') return label('web_assist.page_line', '[Web page] {title} ({url})', { title, url });
    if (result?.kind === 'area') {
      return label('web_assist.annotation_area_line', '[Page note {n}] Selected area on {title} ({url}): ', { n: number, title, url });
    }
    return label('web_assist.annotation_element_line', '[Page note {n}] {target} on {title} ({url}): ',
      { n: number, title, url, target: captureTarget(result?.target) });
  }

  /** Next annotation number from the annotation chips already in this input. */
  function nextAnnotationNumber(cid) {
    const names = typeof window.chatDraftAttachmentNames === 'function' ? window.chatDraftAttachmentNames(cid) : [];
    const used = names.map(name => Number((/^page-annotation-(\d+)/.exec(name) || [])[1] || 0));
    return Math.min(99, Math.max(0, ...used) + 1);
  }

  /** Append the line on its own paragraph and leave the cursor after it. */
  function appendToChatInput(line) {
    const input = 'chat-input';
    if (typeof composerText !== 'function' || !document.getElementById(input)) return false;
    const current = composerText(input);
    const next = current + (current && !current.endsWith('\n') ? '\n' : '') + line;
    composerSetText(input, next);
    composerSetSelection(input, next.length);
    composerNotify(input);
    try { _composerApi(input)?.focus(); } catch (_) { /* focus is a convenience */ }
    return true;
  }

  function placeCaptureInChat(cid, result, number) {
    if (typeof window.addChatDraftAttachment === 'function') window.addChatDraftAttachment(cid, result.info);
    // The input on screen belongs to the current task; a capture finished
    // after the user left keeps only its attachment.
    if (cid === activeCid && activeView === 'conversation') appendToChatInput(captureLine(result, number));
  }

  function captureFailed(result) {
    // Attachment limits come back already localized from the attachment store.
    const own = ['too_many_attachments', 'file_too_large'].includes(result?.code) && result?.error;
    if (typeof uiToast === 'function') uiToast(own || label('web_assist.add_to_chat_failed', "Couldn't add this page to the chat."), { variant: 'warning' });
  }

  function cancelAnnotation() {
    if (!annotating || annotating.cancelling) return;
    annotating.cancelling = true;
    window.orkas.invoke('webAssist.cancelAnnotation', {}).catch(() => {});
  }

  async function toggleAnnotate() {
    if (annotating) { cancelAnnotation(); return; }
    const tab = selectedTab();
    const cid = activeCid;
    if (!cid || activeView !== 'conversation' || !tab?.tab_id) return;
    const session = { cid, tabId: tab.tab_id, number: nextAnnotationNumber(cid) };
    const finish = _chatAttachBeginOperation(cid);
    if (!finish) { uiToast(t('chat.attach_send_in_progress'), { variant: 'warning' }); return; }
    try {
      annotating = session;
      renderState(currentState);
      const result = await window.orkas.invoke('webAssist.annotate', { conversationId: cid, tabId: session.tabId, number: session.number, ..._queueAttachmentOptions(cid) });
      if (!result?.ok) {

        captureFailed(result);
        return;
      }
      if (result.cancelled) return;
      placeCaptureInChat(cid, result, session.number);

    } catch (error) {

      captureFailed(null);
      log.warn('browser annotation failed', { error: (error && error.message) || String(error) });
    } finally {
      finish();
      if (annotating === session) annotating = null;
      renderState(currentState);
    }
  }

  async function addPageToChat() {
    const tab = selectedTab();
    const cid = activeCid;
    if (!cid || activeView !== 'conversation' || !tab?.tab_id || annotating) return;
    const finish = _chatAttachBeginOperation(cid);
    if (!finish) { uiToast(t('chat.attach_send_in_progress'), { variant: 'warning' }); return; }
    addToChatBtn.disabled = true;
    try {
      const result = await window.orkas.invoke('webAssist.addPageToChat', { conversationId: cid, tabId: tab.tab_id, ..._queueAttachmentOptions(cid) });
      if (!result?.ok) {

        captureFailed(result);
        return;
      }
      placeCaptureInChat(cid, result, 0);

    } catch (error) {

      captureFailed(null);
      log.warn('browser page capture failed', { error: (error && error.message) || String(error) });
    } finally {
      finish();
      renderState(currentState);
    }
  }

  // ── Address-bar suggestions from local browsing history ──

  function closeSuggestions() {
    clearTimeout(suggestTimer);
    suggestRequest += 1;
    suggestions = [];
    suggestIndex = -1;
    if (suggestEl) { suggestEl.remove(); suggestEl = null; }
    addressInput?.setAttribute('aria-expanded', 'false');
  }

  function renderSuggestions() {
    if (!suggestions.length || !addressInput || document.activeElement !== addressInput) { closeSuggestions(); return; }
    if (!suggestEl) {
      suggestEl = document.createElement('div');
      suggestEl.className = 'context-menu web-assist-suggest';
      suggestEl.id = 'web-assist-suggest';
      suggestEl.setAttribute('role', 'listbox');
      document.body.appendChild(suggestEl);
      addressInput.setAttribute('aria-controls', suggestEl.id);
    }
    const rect = addressInput.getBoundingClientRect();
    Object.assign(suggestEl.style, { left: `${rect.left}px`, top: `${rect.bottom + 4}px`, width: `${rect.width}px` });
    suggestEl.innerHTML = suggestions.map((item, index) => `<button type="button" class="context-menu-item web-assist-suggest-item${index === suggestIndex ? ' is-active' : ''}" role="option" aria-selected="${index === suggestIndex}" data-index="${index}"><span class="web-assist-suggest-title">${escapeHtml(item.title || captureAddress(item.url))}</span><span class="web-assist-suggest-url">${escapeHtml(captureAddress(item.url))}</span></button>`).join('');
    for (const button of suggestEl.querySelectorAll('[data-index]')) {
      // Keep focus in the address bar: a blur would close the list first.
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => chooseSuggestion(Number(button.dataset.index)));
    }
    addressInput.setAttribute('aria-expanded', 'true');
  }

  function requestSuggestions() {
    clearTimeout(suggestTimer);
    const query = String(addressInput?.value || '').trim();
    if (!query) { closeSuggestions(); return; }
    suggestTimer = setTimeout(async () => {
      const request = ++suggestRequest;
      try {
        const result = await window.orkas.invoke('webAssist.suggest', { query });
        if (request !== suggestRequest || String(addressInput?.value || '').trim() !== query) return;
        suggestions = Array.isArray(result?.suggestions) ? result.suggestions.slice(0, 8) : [];
        suggestIndex = -1;
        renderSuggestions();
      } catch (_) {
        closeSuggestions();
      }
    }, 120);
  }

  function chooseSuggestion(index) {
    const item = suggestions[index];
    if (!item || !addressInput) return;
    addressInput.value = item.url;
    addressDirty = true;
    closeSuggestions();
    void navigateToAddress({ preventDefault() {} });
  }

  /** Arrow keys move through the list, Enter opens the choice, Esc closes it. */
  function suggestKey(event) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      // Cycles through no choice (-1, the typed text) and each suggestion.
      const next = suggestIndex + (event.key === 'ArrowDown' ? 1 : -1);
      suggestIndex = next >= suggestions.length ? -1 : next < -1 ? suggestions.length - 1 : next;
      renderSuggestions();
      return true;
    }
    if (event.key === 'Enter' && suggestIndex >= 0) {
      event.preventDefault();
      chooseSuggestion(suggestIndex);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSuggestions();
      return true;
    }
    return false;
  }

  // ── Browser shortcuts and find (Chrome's bindings) ──
  // Mirrors main `web_assist_shortcuts.ts::webAssistShortcut` for focus in the
  // browser chrome; the page's own keys arrive from main as web-assist:shortcut.
  const SHORTCUT_LETTERS = { KeyT: 't', KeyW: 'w', KeyL: 'l', KeyR: 'r', KeyF: 'f', KeyG: 'g' };
  function browserShortcutKey(event) {
    if (event.isComposing || event.keyCode === 229) return '';
    const mac = /Mac/i.test(String(navigator.platform || ''));
    const key = String(event.key || '');
    const code = String(event.code || '');
    const letter = SHORTCUT_LETTERS[code] || (key.length === 1 ? key.toLowerCase() : '');
    const primary = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (primary && !event.altKey) {
      if (letter === 't') return event.shiftKey ? 'reopen_tab' : 'new_tab';
      if (letter === 'g' && mac) return event.shiftKey ? 'find_previous' : 'find_next';
      if (event.shiftKey) return '';
      if (letter === 'w') return 'close_tab';
      if (letter === 'l') return 'focus_address';
      if (letter === 'r') return 'reload';
      if (letter === 'f') return 'find';
      if (mac && (code === 'BracketLeft' || key === '[')) return 'back';
      if (mac && (code === 'BracketRight' || key === ']')) return 'forward';
      return '';
    }
    if (mac || event.ctrlKey || event.metaKey) return '';
    if (event.altKey && !event.shiftKey && key === 'ArrowLeft') return 'back';
    if (event.altKey && !event.shiftKey && key === 'ArrowRight') return 'forward';
    if (event.altKey) return '';
    if (key === 'F5' && !event.shiftKey) return 'reload';
    if (key === 'F3') return event.shiftKey ? 'find_previous' : 'find_next';
    return '';
  }

  function runShortcut(action) {
    const tab = selectedTab();
    if (activeView !== 'conversation' || !activeCid) return;
    if (action === 'new_tab') { void addTab(); return; }
    if (action === 'reopen_tab') { void reopenClosedTab(); return; }
    if (action === 'focus_address') { addressInput?.focus(); addressInput?.select(); return; }
    if (!tab?.tab_id) return;
    if (action === 'close_tab') { void closeTab(tab.tab_id); return; }
    if (action === 'reload' || action === 'back' || action === 'forward') { void navigate(action); return; }
    if (action === 'find') { openFind(); return; }
    if (action === 'find_next' || action === 'find_previous') {
      if (!finding) openFind();
      else stepFind(action === 'find_next');
    }
  }

  async function reopenClosedTab() {
    const cid = activeCid;
    try {
      const result = await window.orkas.invoke('webAssist.reopenTab', { conversationId: cid });
      if (!result?.ok) throw new Error(result?.error || 'reopen failed');
      if (!result.reopened || activeCid !== cid) return;
      if (result.state?.active_tab_id) activeTabByCid.set(cid, result.state.active_tab_id);
      renderState(result.state);
    } catch (error) {
      log.warn('reopen tab failed', { error: (error && error.message) || String(error) });
    }
  }

  function openFind() {
    const tab = selectedTab();
    if (!findEl || !tab?.tab_id || !tab.display_url) return;
    if (!finding || finding.tabId !== tab.tab_id) finding = { tabId: tab.tab_id, text: '', timer: 0 };
    findEl.hidden = false;
    findInput.focus();
    findInput.select();
    if (findInput.value.trim()) runFind(true, true);
  }

  function scheduleFind() {
    if (!finding) return;
    clearTimeout(finding.timer);
    finding.timer = setTimeout(() => runFind(true, true), 150);
  }

  function runFind(forward, newSearch) {
    if (!finding) return;
    const text = findInput.value;
    finding.text = text;
    if (!text) findCountEl.textContent = '';
    window.orkas.invoke('webAssist.find', { tabId: finding.tabId, text, forward, newSearch }).catch(() => {});
  }

  function stepFind(forward) {
    if (!finding || !findInput.value) return;
    clearTimeout(finding.timer);
    runFind(forward, finding.text !== findInput.value);
  }

  function closeFind() {
    if (!finding) return;
    const tabId = finding.tabId;
    clearTimeout(finding.timer);
    finding = null;
    if (findEl) findEl.hidden = true;
    if (findCountEl) findCountEl.textContent = '';
    window.orkas.invoke('webAssist.stopFind', { tabId }).catch(() => {});
  }

  function showFindResult(result) {
    if (!finding || !findCountEl || result?.tab_id !== finding.tabId || !finding.text) return;
    const matches = Number(result.matches) || 0;
    findCountEl.textContent = matches
      ? `${Math.max(0, Number(result.active) || 0)}/${matches}`
      : (result.final ? label('web_assist.find_none', 'No results') : '');
  }

  async function openExternal() {
    try {
      const result = await window.orkas.invoke('webAssist.openExternal', {});
      if (!result?.ok) throw new Error(result?.error || 'open failed');
    } catch (error) {
      if (typeof uiToast === 'function') uiToast(label('web_assist.open_external_failed', 'Could not open this page in the default browser.'), { variant: 'warning' });
      log.warn('default browser open failed', { error: (error && error.message) || String(error) });
    }
  }

  async function close() {
    try {
      const result = await window.orkas.invoke('webAssist.close', {});
      if (!result?.ok) throw new Error(result?.error || 'close failed');
      renderState({ open: false, tabs: [] });
      return true;
    } catch (error) {
      log.warn('browser close failed', { error: (error && error.message) || String(error) });
      return false;
    }
  }

  async function openForModel(options) {
    const input = options && typeof options === 'object' ? options : {};
    const url = String(input.url || '').trim();
    if (!url || !activeCid || activeView !== 'conversation') return false;
    const cid = activeCid;
    const epoch = contextEpoch;
    ensureShell();
    try {
      const result = await window.orkas.invoke('webAssist.open', {
        url,
        label: input.label,
        conversationId: cid,
      });
      if (!result?.ok) throw new Error(result?.error || 'open failed');
      if (result.state?.active_tab_id) activeTabByCid.set(cid, result.state.active_tab_id);
      if (epoch !== contextEpoch) return true;
      renderState(result.state);
      if (openBrowserForAi(cid)) revealedTasks.add(cid);
      return true;
    } catch (error) {
      if (epoch === contextEpoch && typeof uiToast === 'function') uiToast(label('web_assist.open_failed', 'Web Assist could not open this page.'), { variant: 'warning' });
      log.warn('open failed', { error: (error && error.message) || String(error) });
      return false;
    }
  }

  /** A plain click on a web link in this task's transcript. Resolves false
   * when the link belongs in the default browser (the user's setting, a URL
   * the task browser cannot open, or a failure); the caller opens it there. */
  async function openChatLink(url) {
    const href = String(url || '').trim();
    if (!href || !activeCid || activeView !== 'conversation') return false;
    const cid = activeCid;
    const epoch = contextEpoch;
    try {
      const result = await window.orkas.invoke('webAssist.openChatLink', { url: href, conversationId: cid });
      if (!result?.ok) throw new Error(result?.error || 'open failed');
      if (result.target !== 'browser') return false;
      if (result.state?.active_tab_id) activeTabByCid.set(cid, result.state.active_tab_id);
      if (epoch !== contextEpoch) return true;
      ensureShell();
      renderState(result.state);
      window.ConversationInfo?.openAndSetTab('browser', cid);
      return true;
    } catch (error) {
      log.warn('chat link open failed', { error: (error && error.message) || String(error) });
      return false;
    }
  }

  /** A local HTML page the user opened from its preview, in this task's
   * browser. Resolves false when it could not be shown; the caller reports it. */
  async function openLocalPage(page) {
    const source = typeof page === 'string' ? { path: page } : { artifactId: page?.artifactId };
    if ((!source.path && !source.artifactId) || !activeCid || activeView !== 'conversation') return false;
    const cid = activeCid;
    const epoch = contextEpoch;
    try {
      const result = await window.orkas.invoke('webAssist.openLocalPage', { ...source, conversationId: cid });
      if (!result?.ok) throw new Error(result?.code || 'open failed');
      if (result.tab_id) activeTabByCid.set(cid, result.tab_id);
      if (epoch !== contextEpoch) return true;
      ensureShell();
      renderState(result.state);
      window.ConversationInfo?.openAndSetTab('browser', cid);
      return true;
    } catch (error) {
      log.warn('local page open failed', { error: (error && error.message) || String(error) });
      return false;
    }
  }

  function revealCurrentTask() {
    if (activeView !== 'conversation' || !activeCid || revealedTasks.has(activeCid)) return;
    if (!browserActivityTasks.has(activeCid)) return;
    if (!tabsForConversation().some(tab => tab.assistant_controlled)) return;
    if (panelOpen && panelTab === 'browser') { revealedTasks.add(activeCid); return; }
    if (window.OverlayManager.hasOpenLayers()) return;
    if (openBrowserForAi(activeCid)) revealedTasks.add(activeCid);
  }

  function openBrowserForAi(cid) {
    return !!window.ConversationInfo?.openAndSetTab('browser', cid);
  }

  function showFromMain(state, activityCid) {
    const ownerCid = String(activityCid || (state?.assistant_action ? state.conversation_id : '') || '');
    if (ownerCid) browserActivityTasks.add(ownerCid);
    // Background opens/reads carry only their task ID. They must not rebuild
    // browser chrome or replace the foreground task's live selection.
    if (Array.isArray(state?.tabs)) {
      ensureShell();
      currentState = state;
      rememberMainActiveTab(state);
      for (const tab of state.tabs) {
        if (tab?.assistant_action && tab.conversation_id) browserActivityTasks.add(tab.conversation_id);
      }
      renderState(state);
    }
    revealCurrentTask();
  }

  function beginTaskTurn(cid) {
    revealedTasks.delete(cid);
    browserActivityTasks.delete(cid);
  }

  function updateContext(view, cid) {
    const nextView = view || '';
    const nextCid = cid || '';
    if (activeView === nextView && activeCid === nextCid) return;
    cancelAnnotation();
    closeFind();
    // A panel that appears because the user returned to a task or view resumes it.
    activationInFlight = null;
    // setView publishes the task before its saved drawer arrives. Never use the
    // previous task's open Browser panel to activate the new task's selection.
    if (nextView === 'conversation' && panelOpen && panelCid !== nextCid) panelOpen = false;
    activeView = nextView;
    activeCid = nextCid;
    contextEpoch += 1;
    layoutRevision += 1;
    setActivityOpen(false);
    setExpanded(false);
    if (activityListEl) activityListEl.textContent = '';
  }

  function setContext(view, cid) {
    updateContext(view, cid);
    const epoch = contextEpoch;
    window.orkas.invoke('webAssist.setContext', {
      conversationId: activeView === 'conversation' ? activeCid : '',
    }).catch(() => { log.warn('context update failed'); });
    if (activeView === 'conversation') {
      window.orkas.invoke('webAssist.state', {}).then((result) => {
        if (epoch !== contextEpoch) return;
        if (result?.state) {
          renderState(result.state);
          revealCurrentTask();
        }
        ensureDefaultTab();
      }).catch(() => { log.warn('state reload failed'); });
    }
    renderState(currentState);
  }

  function setPanelState(open, tab, cid, reason) {
    panelCid = cid || activeCid;
    panelOpen = !!open;
    panelTab = tab || 'files';
    if (!panelOpen || panelTab !== 'browser') {
      activationInFlight = null;
      setActivityOpen(false);
      setExpanded(false);
      // A page the user can no longer see cannot be pointed at or searched.
      cancelAnnotation();
      closeFind();
    }
    if (cid) updateContext(activeView, cid);
    ensureShell();
    renderState(currentState);
    ensureDefaultTab();
  }

  function setResizing() {
    syncVisibility();
    scheduleLayout();
  }

  function isOpen() {
    return tabsForConversation().length > 0;
  }

  window.orkas.onPushEvent('web-assist:activity', refreshActivity);
  window.orkas.onPushEvent('web-assist:shortcut', (payload) => {
    if (payload?.tab_id && payload.tab_id === selectedTab()?.tab_id) runShortcut(payload.action);
  });
  window.orkas.onPushEvent('web-assist:find-result', showFindResult);
  window.orkas.onPushEvent('conversations:window-visibility', setWindowPresentation);
  window.orkas.onPushEvent('web-assist:state', (state) => {
    if (state?.assistant_action || state?.tabs?.some(tab => tab?.assistant_action)) {
      showFromMain(state);
    } else {
      rememberMainActiveTab(state);
      renderState(state);
    }
    const closedCid = state?.model_closed_conversation_id;
    if (closedCid && Array.isArray(state.tabs)
        && !state.tabs.some(tab => tab?.conversation_id === closedCid)) {
      // Automatic dismissal is not a manual opt-out from subsequent browsing.
      browserActivityTasks.delete(closedCid);
      if (window.ConversationInfo?.closeBrowserForTask(closedCid)) revealedTasks.delete(closedCid);
    }
  });
  window.orkas.onPushEvent('web-assist:show', (state) => showFromMain(state,
    String(state?.browser_activity_conversation_id || state?.conversation_id || '')));
  window.WebAssist = {
    openForModel,
    openChatLink,
    openLocalPage,
    close,
    isOpen,
    setContext,
    setPanelState,
    setResizing,
    beginTaskTurn,
  };
})();
