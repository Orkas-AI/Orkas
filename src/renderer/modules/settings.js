// ─── Settings (entries-based: picker + priority list) ────────────────────
// The page is split in two:
//   1. "Add model auth": pick provider + model, then "+ Add account" →
//      either an API Key form or the OAuth flow, depending on what the
//      provider supports. On success we auto-create a priority-list
//      entry pointing at the new credential.
//   2. "Model configuration (by priority)": ordered list of
//      (provider, model, profile) entries. The first available entry is the
//      default model; later available items are the fallback chain. Available
//      rows are drag-reorderable. Disabled official rows stay at the bottom
//      as gray, non-rotating entries with an Enable action.

const _settingsLog = createLogger('settings');
const _OPENROUTER_CUSTOM_MODEL_VALUE = '__openrouter_custom_model__';
const _ORKAS_API_PROVIDER_ID = 'orkas-api';
const _ORKAS_API_KEYS_URL = 'https://orkas.ai/views/account/account.html#api-keys';

function _settingsLocalizedOrkasWebUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ''));
    if (url.origin !== 'https://orkas.ai') return String(rawUrl || '');
    const current = String(typeof getLang === 'function' ? getLang() : 'en').trim().toLowerCase();
    const lang = ['zh', 'en', 'ja', 'pt'].includes(current) ? current : 'en';
    url.searchParams.set('lang', lang);
    return url.toString();
  } catch (_) {
    return String(rawUrl || '');
  }
}

function _settingsIsOpenRouterCustomModel(providerId, modelId) {
  return providerId === 'openrouter' && modelId === _OPENROUTER_CUSTOM_MODEL_VALUE;
}

function _settingsResolveApiKeyModelId(providerId, selectedModelId, enteredModelId) {
  return _settingsIsOpenRouterCustomModel(providerId, selectedModelId)
    ? String(enteredModelId || '').trim()
    : String(selectedModelId || '').trim();
}

let _settingsState = {
  providers: [],      // from auth.listProviders  [{id, label, supportsApiKey, supportsOAuth, profiles, ...}]
  entries: [],        // from auth.listEntries
  modelsCache: {},    // provider → [{id, name}]
  pickerProviderSel: null,
  pickerModelSel: null,
  pickerProviderEl: null,
  pickerModelEl: null,
  addBtnEl: null,
  ttsPresets: [],
  ttsProfiles: [],
  ttsProviderSel: null,
  ttsModelSel: null,
  dragState: null,
  taskNotifications: {
    enabled: true,
    permission: { state: 'unknown', can_open_settings: false },
  },
  taskNotificationsBound: false,
  taskNotificationsToggleEpoch: 0,
  taskNotificationPermissionRefreshTimer: null,
  taskNotificationPermissionLogKey: '',
  metacognition: null,
  metacognitionToggleEpoch: 0,
  localExecModeEpoch: 0,
  clientConfigBound: false,
  recycleBound: false,
  orkasApiCredential: null,
  orkasApiEditing: false,
};

function _settingsLogOperationResult(eventAction, startedAt, result, data, errorCode = '', errorType = 'operation') {
  const payload = {
    result,
    duration_ms: Math.max(0, Date.now() - startedAt),
    ...(data || {}),
  };
  if (result !== 'success') {
    payload.error_code = errorCode || 'unknown';
    payload.error_type = errorType;
  }
  const level = result === 'failure' ? 'warn' : 'info';
  _settingsLog[level]('settings operation result', { operation: eventAction, ...payload });
}

function _settingsResultErrorCode(res, fallback = 'operation_failed') {
  const code = String((res && res.code) || '').trim();
  return /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : fallback;
}

window.addEventListener('orkas:model-thinking-changed', (event) => {
  const updated = _applyModelThinkingUpdates(_settingsState.entries, event.detail);
  for (const row of document.querySelectorAll('.entry-row[data-entry-id]')) {
    if (updated.has(row.dataset.entryId)) row._refreshThinkingLabel?.();
  }
});

async function _settingsSafeCall(label, fn) {
  if (typeof fn !== 'function') return;
  try {
    await fn();
  } catch (err) {
    _settingsLog.warn(`${label} failed`, { error: (err && err.message) || String(err) });
  }
}

async function loadSettings() {
  // Preserve the eager tab selection when deferred Settings content loads.
  if (typeof initSettingsTabs === 'function') initSettingsTabs();
  // Models pane chrome: purpose sub-tabs, the add dialog and cross-tab jumps.
  // Bound before the async reads so the first click is never lost.
  _settingsBindModelTabsOnce();
  _settingsBindAddModalOnce();
  _settingsBindNavOnce();
  _settingsBindLanguageOnce();
  _settingsBindChatLinksOnce();
  _settingsBindBrowserOnce();
  _settingsBindTaskNotificationsOnce();
  _settingsBindClientConfigOnce();
  _settingsBindRecycleBinOnce();
  _settingsBindOrkasApiOnce();
  _settingsBindMetacognitionOnce();
  _settingsRenderTaskNotifications();
  _settingsRenderLocalExec();
  _settingsSyncLanguageRadio();
  await Promise.all([
    _settingsSafeCall('custom validation refresh', _settingsRefreshOperatorPolicy),
    _settingsSafeCall('settings providers refresh', _settingsRefreshProviders),
    _settingsSafeCall('settings entries refresh', _settingsRefreshEntries),
    _settingsSafeCall('settings local execution refresh', _settingsRefreshLocalExec),
    _settingsSafeCall('settings search refresh', _settingsRefreshSearchProfiles),
    _settingsSafeCall('settings image refresh', _settingsRefreshImageProfiles),
    _settingsSafeCall('settings video refresh', _settingsRefreshVideoProfiles),
    _settingsSafeCall('settings tts refresh', _settingsRefreshTtsProfiles),
    _settingsSafeCall('settings Orkas API credential refresh', _settingsRefreshOrkasApiCredential),
    _settingsSafeCall('settings task notifications refresh', _settingsRefreshTaskNotifications),
    _settingsSafeCall('settings metacognition refresh', _settingsRefreshMetacognition),
    _settingsSafeCall('settings data root refresh', _settingsRefreshDataRoot),
    _settingsSafeCall('settings recycle bin refresh', _settingsRefreshRecycleBin),
    _settingsSafeCall('settings chat links refresh', _settingsRefreshChatLinks),
  ]);
  await _settingsSafeCall('settings picker render', _settingsRenderPicker);
  await _settingsSafeCall('settings entries render', _settingsRenderEntries);
  await _settingsSafeCall('settings local execution render', _settingsRenderLocalExec);
  await _settingsSafeCall('settings search render', _settingsRenderSearchSection);
  await _settingsSafeCall('settings image render', _settingsRenderImageSection);
  await _settingsSafeCall('settings video render', _settingsRenderVideoSection);
  await _settingsSafeCall('settings tts render', _settingsRenderTtsEntries);
  await _settingsSafeCall('settings task notifications render', _settingsRenderTaskNotifications);
  await _settingsSafeCall('settings metacognition render', _settingsRenderMetacognition);
  await _settingsSafeCall('settings data root render', _settingsRenderDataRoot);

}

// ── Native task notifications ──
// Stored at preferences.json::task_notifications_enabled. Missing means ON;
// the main-process notification outlet reads the same preference at delivery
// time, so changes apply immediately to manual and scheduled tasks.

function _settingsTaskNotificationPermissionState(state) {
  return String(state?.permission?.state || 'unknown');
}

function _settingsNormalizeTaskNotificationPermission(permission) {
  return {
    state: String(permission && permission.state || 'unknown'),
    can_open_settings: !!(permission && permission.can_open_settings),
  };
}

function _settingsLogTaskNotificationPermission(source) {
  const state = _settingsState.taskNotifications || {
    enabled: true,
    permission: { state: 'unknown', can_open_settings: false },
  };
  const permissionState = _settingsTaskNotificationPermissionState(state);
  const key = `${!!state.enabled}:${permissionState}`;
  if (_settingsState.taskNotificationPermissionLogKey === key) return;
  _settingsState.taskNotificationPermissionLogKey = key;
  const payload = {
    enabled: !!state.enabled,
    permission_state: permissionState,
    source: String(source || 'settings_load'),
  };
  _settingsLog.info('task notification state observed', payload);
}

async function _settingsRefreshTaskNotifications(source = 'settings_load') {
  const epoch = _settingsState.taskNotificationsToggleEpoch;
  try {
    const res = await window.orkas.invoke('prefs.getTaskNotifications');
    if (!res || !res.ok) return false;
    const permission = _settingsNormalizeTaskNotificationPermission(res.permission);
    if (epoch !== _settingsState.taskNotificationsToggleEpoch) {
      // The preference read is stale, but the OS permission is an independent
      // device constraint. Preserve the newer user choice while still applying
      // the permission result and its recovery UI.
      _settingsState.taskNotifications = {
        ...(_settingsState.taskNotifications || { enabled: true }),
        permission,
      };
    } else {
      _settingsState.taskNotifications = {
        enabled: !!res.enabled,
        permission,
      };
    }
  } catch (_) {
    return false;
  }
  _settingsLogTaskNotificationPermission(source);
  _settingsRenderTaskNotifications();
  return true;
}

function _settingsBindTaskNotificationsOnce() {
  if (_settingsState.taskNotificationsBound) return;
  _settingsState.taskNotificationsBound = true;
  window.addEventListener('focus', () => {
    // The user can change the permission by opening System Settings directly,
    // so refresh on every return to Orkas rather than only after our own link.
    if (typeof currentView !== 'undefined' && currentView !== 'settings') return;
    if (_settingsState.taskNotificationPermissionRefreshTimer) {
      clearTimeout(_settingsState.taskNotificationPermissionRefreshTimer);
    }
    _settingsState.taskNotificationPermissionRefreshTimer = setTimeout(async () => {
      _settingsState.taskNotificationPermissionRefreshTimer = null;
      await _settingsRefreshTaskNotifications('window_focus');
      _settingsRenderTaskNotifications();
    }, 350);
  });
}

function _settingsRenderTaskNotifications() {
  const cb = document.getElementById('settings-task-notifications-toggle');
  if (!cb) return;
  const state = _settingsState.taskNotifications || {
    enabled: true,
    permission: { state: 'unknown', can_open_settings: false },
  };
  cb.checked = !!state.enabled;

  const warning = document.getElementById('settings-task-notification-permission');
  const warningText = document.getElementById('settings-task-notification-permission-text');
  const openBtn = document.getElementById('settings-task-notification-open-settings');
  const permissionState = String(state.permission && state.permission.state || 'unknown');
  const permissionBlocked = state.enabled
    && (permissionState === 'denied' || permissionState === 'presentation_disabled');
  if (warning) warning.hidden = !permissionBlocked;
  if (warningText) {
    const warningKey = permissionState === 'presentation_disabled'
      ? 'settings.task_notifications.presentation_disabled'
      : 'settings.task_notifications.permission_disabled';
    warningText.dataset.i18n = warningKey;
    warningText.textContent = t(warningKey);
  }
  if (openBtn) {
    openBtn.hidden = !(state.permission && state.permission.can_open_settings);
    if (!openBtn.dataset.bound) {
      openBtn.addEventListener('click', async () => {
        openBtn.disabled = true;
        try {
          const res = await window.orkas.invoke('prefs.openTaskNotificationSettings');
          if (!res || !res.ok || !res.opened) {
            _settingsLog.warn('open task notification settings rejected', {
              error_code: 'open_settings_rejected',
            });
          }
        } catch (err) {
          _settingsLog.warn('open task notification settings failed', {
            error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
          });
        } finally {
          openBtn.disabled = false;
        }
      });
      openBtn.dataset.bound = '1';
    }
  }
  if (!cb.dataset.bound) {
    cb.addEventListener('change', async () => {
      _settingsState.taskNotificationsToggleEpoch += 1;
      const next = !!cb.checked;
      const currentState = _settingsState.taskNotifications || {
        enabled: true,
        permission: { state: 'unknown', can_open_settings: false },
      };
      const previous = !!currentState.enabled;
      const permissionState = _settingsTaskNotificationPermissionState(currentState);
      // Keep state aligned with the already-changed checkbox while persistence
      // is pending. A concurrent permission refresh can then render without
      // visually rolling the user's choice back.
      _settingsState.taskNotifications = { ...currentState, enabled: next };
      _settingsLog.info('task notification toggle requested', {
        previous_enabled: previous,
        enabled: next,
        permission_state: permissionState,
      });
      cb.disabled = true;
      try {
        const res = await window.orkas.invoke('prefs.setTaskNotifications', { enabled: next });
        const savedEnabled = !!(res && res.enabled);
        const latestState = _settingsState.taskNotifications || currentState;
        if (res && res.ok && savedEnabled === next) {
          _settingsState.taskNotifications = {
            ...latestState,
            enabled: savedEnabled,
            permission: res.permission
              ? _settingsNormalizeTaskNotificationPermission(res.permission)
              : latestState.permission,
          };
          const savedPermissionState = _settingsTaskNotificationPermissionState(_settingsState.taskNotifications);
          _settingsLog.info('task notification toggle saved', {
            previous_enabled: previous,
            enabled: savedEnabled,
            permission_state: savedPermissionState,
          });
          _settingsLogTaskNotificationPermission('toggle_result');
        } else {
          const actualEnabled = res && res.ok ? savedEnabled : previous;
          _settingsState.taskNotifications = {
            ...latestState,
            enabled: actualEnabled,
            permission: res && res.permission
              ? _settingsNormalizeTaskNotificationPermission(res.permission)
              : latestState.permission,
          };
          const mismatch = !!(res && res.ok);
          _settingsLog.warn('set task notifications rejected', {
            target_enabled: next,
            actual_enabled: actualEnabled,
            error_code: mismatch ? 'update_mismatch' : 'update_rejected',
          });
          if (mismatch) _settingsLogTaskNotificationPermission('toggle_result');
        }
      } catch (err) {
        _settingsState.taskNotifications = {
          ...(_settingsState.taskNotifications || currentState),
          enabled: previous,
        };
        _settingsLog.warn('set task notifications failed', {
          error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
        });
      } finally {
        cb.disabled = false;
        _settingsRenderTaskNotifications();
      }
    });
    cb.dataset.bound = '1';
  }
}

function _settingsBindClientConfigOnce() {
  if (_settingsState.clientConfigBound || typeof window.orkas?.onPushEvent !== 'function') return;
  _settingsState.clientConfigBound = true;
  window.orkas.onPushEvent('client-config:changed', (payload) => {
    const keys = Array.isArray(payload?.keys) ? payload.keys : [];
    if (!keys.includes('model_catalog') && !keys.includes('model.deepseek.enabled')) return;
    _settingsState.modelsCache = {};
    if (typeof refreshModelGuard === 'function') void refreshModelGuard().catch(() => {});
    if (currentView !== 'settings') return;
    void _settingsSafeCall('client config model refresh', async () => {
      await Promise.all([_settingsRefreshProviders(), _settingsRefreshEntries()]);
      await _settingsRenderPicker();
      _settingsRenderEntries();
    });
  });
}

// ── Local recycle bin ──

function _settingsRecycleAvailable() {
  return !!(
    window.orkas
    && window.orkas.recycleBin
    && typeof window.orkas.recycleBin.list === 'function'
  );
}

const _settingsRecycleExpandedIds = new Set();
let _settingsRecycleBatches = [];
let _settingsRecycleBusy = false;
let _settingsRecycleClearProgress = null;

function _settingsRecycleAutomationKey(item) {
    const path = String(item?.path || '').replace(/\\/g, '/');
    const root = /^cloud\/(?:projects\/[^/]+\/)?auto_tasks\/[^/]+(?=\/|$)/.exec(path);
    return root ? root[0] : String(item?.id || item?.title || '');
  }

function _settingsRecycleDetailRows(batch) {
    const displayItems = _settingsRecycleDisplayItems(batch);
    const rows = [];
    const seen = new Set();
    for (const item of displayItems) {
      const automation = _settingsRecycleCategoryKey(item?.category) === 'auto_task';
      const title = automation
        ? String(item?.title || '').trim() || t('settings.recycle.display_unknown')
        : _settingsRecycleItemTitle(item);
      const category = _settingsRecycleCategoryLabel(item?.category);
      const pathValue = String(item?.path || '').replace(/^cloud\//, '');
      const key = automation ? _settingsRecycleAutomationKey(item) : `${category}\n${title}\n${pathValue}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ category, title, path: pathValue, automation,
        detail: automation ? String(item?.detail || '').trim() : '',
        tooltip: [String(item?.title || '').trim(), automation ? item?.id : '', pathValue].filter(Boolean).join('\n'),
      });
    }
    if (!rows.length) {
      for (const item of Array.isArray(batch?.items) ? batch.items : []) {
        const pathValue = String(item?.path || '').replace(/^cloud\//, '');
        if (!pathValue || seen.has(pathValue)) continue;
        seen.add(pathValue);
        rows.push({
          category: _settingsRecycleCategoryLabel('file'),
          title: _settingsRecyclePathTitle(pathValue),
          path: pathValue,
        });
      }
    }
    return rows;
  }


function _settingsRecycleCategoryKey(category) {
  const value = String(category || '').replace(/[^A-Za-z0-9_]/g, '');
  return value || 'other';
}

function _settingsRecyclePathTitle(pathValue) {
  const clean = String(pathValue || '').replace(/\\/g, '/').replace(/^cloud\//, '');
  const parts = clean.split('/').filter(Boolean);
  return parts[parts.length - 1] || clean || t('settings.recycle.display_unknown');
}

function _settingsRecycleCoreId(item, category) {
  if (_settingsRecycleCategoryKey(item?.category) !== category) return '';
  const id = String(item?.id || '').trim();
  if (/^[A-Za-z0-9_.-]+$/.test(id)) return id;
  const pathValue = String(item?.path || '').replace(/\\/g, '/');
  const match = new RegExp(`^cloud/${category}s/([^/]+)/`).exec(pathValue);
  if (match && /^[A-Za-z0-9_.-]+$/.test(match[1])) return match[1];
  const title = String(item?.title || '').trim();
  return /^[A-Za-z0-9_.-]+$/.test(title) ? title : '';
}

function _settingsRecycleAssociatedTarget(item) {
  const category = _settingsRecycleCategoryKey(item?.category);
  if (category === 'edit_conversation') {
    const match = /^(agent|skill):(.+)$/.exec(String(item?.id || ''));
    if (match && /^[A-Za-z0-9_.-]+$/.test(match[2])) {
      return { kind: match[1], id: match[2] };
    }
  }
  if (category === 'conversation') {
    const raw = String(item?.id || item?.title || _settingsRecyclePathTitle(item?.path || '')).trim();
    const match = /^(agent|skill)-(.+)\.jsonl$/.exec(raw);
    if (match && /^[A-Za-z0-9_.-]+$/.test(match[2])) {
      return { kind: match[1], id: match[2] };
    }
  }
  return null;
}

function _settingsRecycleDisplayItems(batch) {
  const items = Array.isArray(batch?.display_items) ? batch.display_items : [];
  const agentIds = new Set();
  const skillIds = new Set();
  for (const item of items) {
    const agentId = _settingsRecycleCoreId(item, 'agent');
    if (agentId) agentIds.add(agentId);
    const skillId = _settingsRecycleCoreId(item, 'skill');
    if (skillId) skillIds.add(skillId);
  }
  const collapsed = items.filter((item) => {
    const target = _settingsRecycleAssociatedTarget(item);
    if (!target) return true;
    return target.kind === 'skill' ? !skillIds.has(target.id) : !agentIds.has(target.id);
  });
  const supplemental = new Set(['file', 'settings', 'marketplace', 'other']);
  const hasCore = collapsed.some((item) => !supplemental.has(_settingsRecycleCategoryKey(item?.category)));
  return hasCore
    ? collapsed.filter((item) => !supplemental.has(_settingsRecycleCategoryKey(item?.category)))
    : collapsed;
}

function _settingsRecycleListJoin(items) {
  const values = Array.from(new Set((items || []).map((item) => String(item || '').trim()).filter(Boolean)));
  if (values.length <= 1) return values[0] || '';
  const lang = (typeof getLang === 'function' ? getLang() : '')
    || document.documentElement?.lang
    || (typeof navigator !== 'undefined' ? navigator.language : '')
    || '';
  if (/^ja/i.test(lang)) return values.join('、');
  if (/^en/i.test(lang)) return values.join(', ');
  return values.join('，');
}

function _settingsRecycleTitle(batch) {
    const displayItems = _settingsRecycleDisplayItems(batch);
    const groups = new Map();
    const taskIds = new Set();
    for (const item of displayItems) {
      const title = String(item?.title || '').trim();
      if (!title) continue;
      const category = _settingsRecycleCategoryKey(item?.category);
      if (category === 'auto_task') {
        const key = _settingsRecycleAutomationKey(item);
        if (taskIds.has(key)) continue;
        taskIds.add(key);
      }
      const text = title;
      const list = groups.get(category) || [];
      if (category === 'auto_task' || !list.includes(text)) list.push(text);
      groups.set(category, list);
    }
    if (groups.size > 0) {
      const groupJoiner = t('settings.recycle.display_group_joiner');
      const separator = groupJoiner === 'settings.recycle.display_group_joiner' ? '；' : groupJoiner;
      return Array.from(groups.entries()).map(([category, titles]) => {
        const label = t(`settings.recycle.display_${category}`);
        if (category === 'auto_task' && titles.length > 1) {
          return t('settings.recycle.automation_count').replace('{count}', String(titles.length));
        }
        return t('settings.recycle.display_group')
          .replace('{type}', label)
          .replace('{items}', _settingsRecycleListJoin(titles.length > 3 ? [...titles.slice(0, 3), `+${titles.length - 3}`] : titles));
      }).join(separator);
    }
    const label = String(batch?.label || batch?.display_title || '').trim();
    if (label) return label;
    const previews = Array.isArray(batch?.paths_preview) ? batch.paths_preview : [];
    const names = previews.map(_settingsRecyclePathTitle).filter(Boolean);
    return names.length ? _settingsRecycleListJoin(names) : t('settings.recycle.display_unknown');
  }

function _settingsRecycleCategoryLabel(category) {
  const key = _settingsRecycleCategoryKey(category);
  const labelKey = `settings.recycle.display_${key}`;
  const label = t(labelKey);
  return label === labelKey ? t('settings.recycle.display_other') : label;
}

function _settingsRecycleItemTitle(item) {
  const title = String(item?.title || '').trim() || t('settings.recycle.display_unknown');
  const detail = String(item?.detail || '').trim();
  if (!detail) return title;
  return t('settings.recycle.display_with_detail')
    .replace('{title}', title)
    .replace('{detail}', detail);
}

function _settingsRecycleDetailsHtml(batch) {
    const rows = _settingsRecycleDetailRows(batch);
    if (!rows.length) return '';
    return `
      <div class="settings-recycle-details">
        ${rows.map((row) => `
          <div class="settings-recycle-detail-row${row.automation ? ' is-auto-task' : ''}" title="${escapeHtml(row.tooltip || row.title)}">
            ${row.automation ? `
              <div class="settings-recycle-main">
                <div class="settings-recycle-detail-title">${escapeHtml(row.title)}</div>
                ${row.detail ? `<div class="settings-recycle-meta">${escapeHtml(row.detail)}</div>` : ''}
              </div>
            ` : `
              <span class="settings-recycle-detail-category">${escapeHtml(row.category)}</span>
              <span class="settings-recycle-detail-title">${escapeHtml(row.title)}</span>
              ${row.path ? `<span class="settings-recycle-detail-path" title="${escapeHtml(row.path)}">${escapeHtml(row.path)}</span>` : ''}
            `}
          </div>
        `).join('')}
      </div>
    `;
  }

function _settingsRecycleRowHtml(batch) {
  const id = escapeHtml(String(batch?.id || ''));
  const title = escapeHtml(_settingsRecycleTitle(batch));
  const timestamp = Number(batch?.created_at_ms) || 0;
  const date = timestamp ? new Date(timestamp).toLocaleString() : '';
  const deletedAt = t('settings.recycle.deleted_at').replace('{date}', date);
  const expanded = _settingsRecycleExpandedIds.has(String(batch?.id || ''));
  return `
    <div class="settings-recycle-row${expanded ? ' is-expanded' : ''}">
      <div class="settings-recycle-row-head">
        <div class="settings-recycle-main">
          <div class="settings-recycle-name">${title}</div>
          <div class="settings-recycle-meta">${escapeHtml(deletedAt)}</div>
        </div>
        <div class="settings-recycle-actions">
          <button class="btn btn-sm" type="button" data-recycle-view="${id}" aria-expanded="${expanded ? 'true' : 'false'}">${escapeHtml(t(expanded ? 'settings.recycle.collapse' : 'settings.recycle.view'))}</button>
          <button class="btn btn-sm" type="button" data-recycle-restore="${id}">${escapeHtml(t('settings.recycle.restore'))}</button>
          <button class="btn btn-sm btn-danger" type="button" data-recycle-delete="${id}">${escapeHtml(t('settings.recycle.delete'))}</button>
        </div>
      </div>
      ${expanded ? _settingsRecycleDetailsHtml(batch) : ''}
    </div>
  `;
}

function _settingsRenderRecycleBin() {
  const body = document.getElementById('settings-recycle-body');
  if (!body) return;
  const rows = _settingsRecycleBatches;
  _settingsRenderRecycleClearButton();
  body.innerHTML = `<div class="settings-recycle-scroll" data-recycle-source="local">${rows.length ? rows.map(_settingsRecycleRowHtml).join('') : '<div class="settings-empty">' + escapeHtml(t('settings.recycle.empty')) + '</div>'}</div>`;
}

async function _settingsRefreshRecycleBin() {
  if (!_settingsRecycleAvailable()) return;
  try {
    const res = await window.orkas.recycleBin.list();
    if (res?.ok === false || !Array.isArray(res?.batches)) throw new Error('recycle_list_failed');
    _settingsRecycleBatches = res.batches;
  } catch (_) { _settingsLog.warn('recycle bin refresh failed', { code: 'recycle_list_failed' }); }
  _settingsRenderRecycleBin();
}

// Shared local-data actions use this refresh hook without the hosted sync module.
window.initRecycleBin = async function () {
  _settingsBindRecycleBinOnce();
  await _settingsRefreshRecycleBin();
};

function _settingsRenderRecycleClearButton() {
  const button = document.getElementById('settings-recycle-clear');
  if (!button) return;
  const progress = _settingsRecycleClearProgress;
  button.disabled = !_settingsRecycleBatches.length || progress !== null || typeof window.orkas?.recycleBin?.delete !== 'function';
  button.textContent = progress
    ? t('settings.recycle.clearing').replace('{done}', String(progress.done)).replace('{total}', String(progress.total))
    : t('settings.recycle.clear');
}

async function _settingsClearRecycleBin() {
  if (_settingsRecycleBusy || !_settingsRecycleBatches.length || !_settingsRecycleAvailable()
      || typeof window.orkas.recycleBin.delete !== 'function') return;
  const ids = _settingsRecycleBatches.map(batch => String(batch.id));
  _settingsRecycleBusy = true;
  try {
    if (!await uiConfirmDanger({ title: t('settings.recycle.clear_title'),
      message: t('settings.recycle.clear_confirm').replace('{source}', t('settings.recycle.title')).replace('{count}', String(ids.length)),
      dangerLabel: t('settings.recycle.clear') })) return;
    _settingsRecycleClearProgress = { done: 0, total: ids.length };
    _settingsRenderRecycleClearButton();
    for (const id of ids) {
      const result = await window.orkas.recycleBin.delete(id);
      if (result?.ok === false || result?.deleted !== true) throw new Error('recycle_delete_failed');
      _settingsRecycleExpandedIds.delete(id);
      _settingsRecycleClearProgress.done += 1;
      _settingsRenderRecycleClearButton();
    }
    if (typeof uiToast === 'function') uiToast(t('settings.recycle.cleared'), { variant: 'success' });
  } catch (_) {
    _settingsLog.warn('recycle bin clearing failed', { code: 'recycle_delete_failed' });
    if (typeof uiToast === 'function') uiToast(t('settings.recycle.clear_failed'), { variant: 'error' });
  } finally {
    _settingsRecycleClearProgress = null;
    _settingsRecycleBusy = false;
    await _settingsRefreshRecycleBin();
  }
}


function _settingsBindRecycleBinOnce() {
  if (_settingsState.recycleBound) return;
  const body = document.getElementById('settings-recycle-body');
  if (!body) return;
  _settingsState.recycleBound = true;
  document.getElementById('settings-recycle-clear')?.addEventListener('click', _settingsClearRecycleBin);
  body.addEventListener('click', async (event) => {
    if (_settingsRecycleBusy) return;
    const viewButton = event.target?.closest?.('[data-recycle-view]');
    if (viewButton) {
      const id = viewButton.getAttribute('data-recycle-view') || '';
      if (!id) return;
      if (_settingsRecycleExpandedIds.has(id)) _settingsRecycleExpandedIds.delete(id);
      else _settingsRecycleExpandedIds.add(id);
      await _settingsRefreshRecycleBin();
      return;
    }
    const button = event.target?.closest?.('[data-recycle-restore], [data-recycle-delete]');
    if (!button || !_settingsRecycleAvailable()) return;
    const deleting = button.hasAttribute('data-recycle-delete');
    const id = button.getAttribute(deleting ? 'data-recycle-delete' : 'data-recycle-restore') || '';
    if (!id) return;
    _settingsRecycleBusy = true;
    try {
    const confirmed = deleting && typeof uiConfirmDanger === 'function'
      ? await uiConfirmDanger({
          title: t('settings.recycle.delete_title'),
          message: t('settings.recycle.delete_confirm'),
          dangerLabel: t('settings.recycle.delete'),
        })
      : await uiConfirm({
          message: t(deleting ? 'settings.recycle.delete_confirm' : 'settings.recycle.restore_confirm'),
          okLabel: t(deleting ? 'settings.recycle.delete' : 'settings.recycle.restore'),
        });
    if (!confirmed) { _settingsRecycleBusy = false; _settingsRenderRecycleBin(); return; }
    button.disabled = true;
    try {
      if (deleting) {
        const res = await window.orkas.recycleBin.delete(id);
        if (!res?.deleted) throw new Error(t('settings.recycle.delete_not_found'));
        _settingsRecycleExpandedIds.delete(id);
      } else {
        const result = await window.orkas.recycleBin.restore(id);
        if (!result || result.ok === false
          || !Object.prototype.hasOwnProperty.call(result, 'restored')
          || !Number.isFinite(Number(result.restored))) {
          throw new Error(t('settings.recycle.restore_failed'));
        }
        const failed = Math.max(0, Number(result.failed)
          || (Array.isArray(result.failed_paths) ? result.failed_paths.length : 0));
        const changedValue = Number(result.changed);
        const changed = Number.isFinite(changedValue) ? Math.max(0, changedValue)
          : Math.max(0, Number(result.restored) || 0)
            + Math.max(0, Number(result.skipped)
              || (Array.isArray(result.skipped_paths) ? result.skipped_paths.length : 0))
            + Math.max(0, Number(result.reactivated)
              || (Array.isArray(result.reactivated_paths) ? result.reactivated_paths.length : 0));
        if (typeof uiToast === 'function') {
          const key = failed > 0 ? 'settings.recycle.restore_partial'
            : changed <= 0 ? 'settings.recycle.restore_no_changes' : 'settings.recycle.restored';
          uiToast(t(key).replace('{count}', String(failed > 0 ? failed : changed)), {
            variant: failed > 0 || changed <= 0 ? 'warning' : 'success',
          });
        }
        // The restore has committed; refresh failures must not report that it failed.
        await Promise.all([
          _settingsSafeCall('restored Agents refresh', typeof loadAgents === 'function' ? () => loadAgents(true) : null),
          _settingsSafeCall('restored Skills refresh', typeof loadSkills === 'function' ? () => loadSkills(true) : null),
          _settingsSafeCall('restored projects refresh', typeof loadProjects === 'function' ? () => loadProjects(true) : null),
          _settingsSafeCall('restored conversations refresh', typeof loadConversations === 'function' ? () => loadConversations() : null),
          _settingsSafeCall('restored resources refresh', typeof loadContexts === 'function' ? () => loadContexts() : null),
          _settingsSafeCall('restored apps refresh', typeof window.loadSavedApps === 'function' ? () => window.loadSavedApps(true, { localOnly: true }) : null),
          _settingsSafeCall('restored automation refresh', typeof window.loadAutoList === 'function' ? () => window.loadAutoList(true) : null),
          _settingsSafeCall('restored project automation refresh', typeof _projectDetailPid !== 'undefined' && _projectDetailPid && typeof window.loadProjectAutoList === 'function' ? () => window.loadProjectAutoList(_projectDetailPid) : null),
          _settingsSafeCall('restored project detail refresh', typeof _projectDetailPid !== 'undefined' && _projectDetailPid && typeof loadProjectDetail === 'function' ? () => loadProjectDetail(_projectDetailPid) : null),
        ]);
      }
    } catch (err) {
      _settingsLog.warn(`recycle bin ${deleting ? 'delete' : 'restore'} failed`, {
        error: (err && err.message) || String(err),
      });
      if (typeof uiAlert === 'function') {
        await uiAlert((err && err.message) || t(
          deleting ? 'settings.recycle.delete_failed' : 'settings.recycle.restore_failed',
        ));
      }
    } finally {
      button.disabled = false;
      _settingsRecycleBusy = false;
      await _settingsRefreshRecycleBin();
    }
    } finally { _settingsRecycleBusy = false; _settingsRenderRecycleBin(); }
  });
}

// ── Tool execution access permission ──

const _LOCALEXEC_MODES = ['workspace_approval', 'all_files_approval', 'all_files_auto'];

async function _settingsRefreshLocalExec() {
  const epoch = _settingsState.localExecModeEpoch;
  const res = await window.orkas.invoke('permissions.getLocalExec');
  if (epoch !== _settingsState.localExecModeEpoch) return;
  const mode = (res && res.ok && _LOCALEXEC_MODES.includes(res.mode)) ? res.mode : 'all_files_approval';
  _settingsState.localExec = { mode };
  _settingsRenderLocalExec();
}

function _settingsRenderLocalExec() {
  const container = document.getElementById('settings-localexec-modes');
  if (!container) return;
  const mode = (_settingsState.localExec && _settingsState.localExec.mode) || 'all_files_approval';
  const radios = container.querySelectorAll('input[name="localexec-mode"]');
  radios.forEach((r) => { r.checked = (r.value === mode); });
  if (!container.dataset.bound) {
    radios.forEach((radio) => {
      radio.addEventListener('change', async () => {
        if (!radio.checked) return;
        _settingsState.localExecModeEpoch += 1;
        const startedAt = Date.now();
        const next = radio.value;
        const prev = (_settingsState.localExec && _settingsState.localExec.mode) || 'all_files_approval';
        try {
          const res = await window.orkas.invoke('permissions.setLocalExecMode', { mode: next });
          const returnedMode = res && _LOCALEXEC_MODES.includes(res.mode) ? res.mode : '';
          if (res && res.ok && returnedMode === next) {
            _settingsState.localExec = { mode: res.mode };
            _settingsRenderLocalExec();
          } else {
            const actual = res && res.ok && returnedMode ? returnedMode : prev;
            _settingsState.localExec = { mode: actual };
            _settingsRenderLocalExec();
            _settingsLogOperationResult(
              'localexec_mode_change_result', startedAt, 'failure',
              { target_mode: next, actual_mode: actual },
              res && res.ok ? 'update_mismatch' : 'update_rejected',
            );
          }
        } catch (err) {
          _settingsState.localExec = { mode: prev };
          _settingsRenderLocalExec();
          _settingsLogOperationResult(
            'localexec_mode_change_result', startedAt, 'failure',
            { target_mode: next, actual_mode: prev }, 'invoke_failed', 'ipc',
          );
          _settingsLog.warn('local exec mode set failed', {
            error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
          });
        }
      });
    });
    container.dataset.bound = '1';
  }
}

// ── Metacognition (agent self-evolution) ──
// Stored at preferences.json::metacognition_enabled. The env var
// `ORKAS_METACOGNITION='0'` is still a higher-priority kill switch
// (surfaced as `envForcedOff`); when active, the UI greys out the
// toggle and shows an explanatory hint.

async function _settingsRefreshMetacognition(options = {}) {
  const epoch = _settingsState.metacognitionToggleEpoch;
  const hasFailureFallback = typeof options.failureFallbackEnabled === 'boolean';
  try {
    const res = await window.orkas.invoke('prefs.getMetacognition');
    const refreshed = (res && res.ok)
      ? { enabled: !!res.enabled, envForcedOff: !!res.envForcedOff }
      : {
          enabled: hasFailureFallback ? options.failureFallbackEnabled : true,
          envForcedOff: false,
        };
    if (epoch !== _settingsState.metacognitionToggleEpoch) {
      if (!res || !res.ok) return;
      // A newer user preference supersedes only the stale enabled value. The
      // environment kill switch is an independent, authoritative capability
      // gate and must still reach the UI.
      _settingsState.metacognition = {
        ...(_settingsState.metacognition || { enabled: true }),
        envForcedOff: refreshed.envForcedOff,
      };
      // Rendering a forced-off result immediately is required for correctness.
      // A false result can wait for the pending write, keeping the control
      // disabled until that write settles.
      if (refreshed.envForcedOff) _settingsRenderMetacognition();
      return !!(res && res.ok);
    }
    _settingsState.metacognition = refreshed;
    // This read is independent of the other settings requests. Render it as
    // soon as it resolves instead of leaving the toggle stale until the
    // slowest request in loadSettings() finishes.
    _settingsRenderMetacognition();
    return !!(res && res.ok);
  } catch (_) {
    if (epoch !== _settingsState.metacognitionToggleEpoch) return false;
    _settingsState.metacognition = {
      enabled: hasFailureFallback ? options.failureFallbackEnabled : true,
      envForcedOff: false,
    };
    _settingsRenderMetacognition();
    return false;
  }
}

function _settingsBindMetacognitionOnce() {
  const cb = document.getElementById('settings-metacognition-toggle');
  if (!cb || cb.dataset.bound) return;
  cb.addEventListener('change', async () => {
    if (cb.disabled) return;
    const epoch = ++_settingsState.metacognitionToggleEpoch;
    const next = !!cb.checked;
    const previous = !!(_settingsState.metacognition && _settingsState.metacognition.enabled);
    _settingsState.metacognition = {
      envForcedOff: false,
      ...(_settingsState.metacognition || {}),
      enabled: next,
    };
    cb.disabled = true;
    try {
      const res = await window.orkas.invoke('prefs.setMetacognition', { enabled: next });
      if (epoch !== _settingsState.metacognitionToggleEpoch) return;
      if (res && res.ok) {
        _settingsState.metacognition = { ..._settingsState.metacognition, enabled: !!res.enabled };
      } else {
        // The initial preference read may have been in flight when the user
        // clicked. Its enabled value is intentionally ignored after the epoch
        // changes, so a rejected write must fetch the persisted truth again
        // instead of rolling back to a possibly uninitialized placeholder.
        await _settingsRefreshMetacognition({ failureFallbackEnabled: previous });
        _settingsLog.warn('setMetacognition rejected', { error_code: 'update_rejected' });
      }
    } catch (err) {
      if (epoch !== _settingsState.metacognitionToggleEpoch) return;
      await _settingsRefreshMetacognition({ failureFallbackEnabled: previous });
      _settingsLog.warn('setMetacognition failed', {
        error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
      });
    } finally {
      if (epoch === _settingsState.metacognitionToggleEpoch) {
        _settingsRenderMetacognition();
      }
    }
  });
  cb.dataset.bound = '1';
}

function _settingsRenderMetacognition() {
  const cb = document.getElementById('settings-metacognition-toggle');
  const status = document.getElementById('settings-metacognition-status');
  if (!cb) return;
  const s = _settingsState.metacognition || { enabled: true, envForcedOff: false };
  cb.checked = s.envForcedOff ? false : !!s.enabled;
  cb.disabled = !!s.envForcedOff;
  if (status) {
    status.textContent = s.envForcedOff ? t('settings.metacognition.env_forced_off') : '';
  }
  _settingsBindMetacognitionOnce();
}

// ── Data root row ──
// Read-only display of the unified data root path; click to open it in
// the OS file manager via the `app.openDataRoot` IPC.

async function _settingsRefreshDataRoot() {
  try {
    const res = await window.orkas.invoke('app.dataRootPath');
    _settingsState.dataRoot = (res && res.ok && res.path) ? String(res.path) : '';
  } catch (_) {
    _settingsState.dataRoot = '';
  }
}

function _settingsRenderDataRoot() {
  const btn = document.getElementById('settings-data-root-btn');
  const span = document.getElementById('settings-data-root-path');
  if (!btn || !span) return;
  span.textContent = _settingsState.dataRoot || '';
  if (!btn.dataset.bound) {
    btn.addEventListener('click', async () => {
      let res;
      try {
        res = await window.orkas.invoke('app.openDataRoot');
      } catch (err) {
        _settingsLog.warn('open data root failed', {
          error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
        });
        return;
      }
      if (!res || res.ok === false) {
        _settingsLog.warn('open data root rejected', { error_code: 'open_rejected' });
        return;
      }
    });
    btn.dataset.bound = '1';
  }
}

// ── Language dropdown ──
// Bound once on first panel open; `loadSettings` then calls _settingsSyncLanguageRadio()
// to re-sync the dropdown's current value with whatever setLang() last persisted.
// Option labels are each language's autonym (本族语自称), intentionally NOT routed
// through t() — a Chinese user picking "English" should see "English", not the
// translation of "English" in the current UI language.

let _settingsLanguageSel = null;   // _aiSelectMount api

const _SETTINGS_LANG_OPTIONS = [
  ...((typeof getSupportedLanguages === 'function')
    ? getSupportedLanguages().map((l) => ({ value: l.code, label: l.label }))
    : [
        { value: 'zh', label: '简体中文' },
        { value: 'en', label: 'English' },
        { value: 'ja', label: '日本語' },
      ]),
];

function _settingsBindLanguageOnce() {
  if (_settingsLanguageSel) return;
  const el = document.getElementById('settings-language-select');
  if (!el) return;
  _settingsLanguageSel = _aiSelectMount(el, {
    ariaLabel: t('settings.language.title'),
    options: _SETTINGS_LANG_OPTIONS,
    value: (typeof getLang === 'function') ? getLang() : 'en',
  });
  _settingsLanguageSel.onChange(async (next) => {
    if (typeof isSupportedLang === 'function' && !isSupportedLang(next)) return;
    try {
      const applied = await setLang(next);
      if (applied !== next) return; // superseded by a newer user choice
      _settingsLog.info('language changed', { lang: applied });
    } catch {
      _settingsSyncLanguageRadio();
      _settingsLog.warn('language change failed');
      await uiAlert(t('settings.language.change_failed'));
    }
  });
}

// ── Links in chat ──
// Stored at preferences.json::chat_link_browser. Main reads it when a link is
// clicked, so this control only shows and saves the choice.

let _settingsChatLinksSel = null;
let _settingsChatLinksEpoch = 0;

function _settingsChatLinkOptions() {
  return [
    { value: 'orkas', label: t('settings.chat_links.orkas') },
    { value: 'default', label: t('settings.chat_links.default') },
  ];
}

function _settingsBindChatLinksOnce() {
  if (_settingsChatLinksSel) return;
  const el = document.getElementById('settings-chat-links-select');
  if (!el) return;
  _settingsChatLinksSel = _aiSelectMount(el, {
    ariaLabel: t('settings.chat_links.title'),
    options: _settingsChatLinkOptions(),
    value: 'orkas',
  });
  _settingsChatLinksSel.onChange(async (next) => {
    if (next !== 'orkas' && next !== 'default') return;
    const epoch = ++_settingsChatLinksEpoch;
    try {
      const res = await window.orkas.invoke('prefs.setChatLinkBrowser', { browser: next });
      if (!res || !res.ok) throw new Error('save failed');
    } catch (_) {
      if (epoch !== _settingsChatLinksEpoch) return;
      _settingsLog.warn('chat link browser save failed');
      if (typeof uiToast === 'function') uiToast(t('settings.chat_links.save_failed'), { variant: 'error' });
      await _settingsRefreshChatLinks();
    }
  });
}

async function _settingsRefreshChatLinks() {
  const epoch = _settingsChatLinksEpoch;
  try {
    const res = await window.orkas.invoke('prefs.getChatLinkBrowser');
    if (!res || !res.ok || epoch !== _settingsChatLinksEpoch || !_settingsChatLinksSel) return;
    _settingsChatLinksSel.setValue(res.browser === 'default' ? 'default' : 'orkas');
  } catch (_) { /* keep the shown choice; the next open reads it again */ }
}

// ── Browser (task browser data on this computer) ──
// History (main `web_assist_history.ts`), the site choices remembered this
// session, and clearing the browser profile, all through webAssist.* IPC.

let _settingsBrowserBound = false;

function _settingsBindBrowserOnce() {
  if (_settingsBrowserBound) return;
  const history = document.getElementById('settings-browser-history');
  const permissions = document.getElementById('settings-browser-permissions');
  const clear = document.getElementById('settings-browser-clear');
  if (!history || !permissions || !clear) return;
  _settingsBrowserBound = true;
  history.addEventListener('click', () => { void _settingsOpenBrowserHistory(); });
  permissions.addEventListener('click', () => { void _settingsOpenSitePermissions(); });
  clear.addEventListener('click', () => _settingsOpenClearBrowsingData());
}

function _settingsBrowserDialog(titleId, title, body, actions) {
  const previousFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay ui-dialog-overlay open';
  overlay.innerHTML = `<div class="modal modal-standard ui-dialog settings-browser-dialog" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
    <div class="modal-title ui-dialog-title" id="${titleId}">${escapeHtml(title)}</div>
    <div class="modal-body">${body}</div>
    <div class="modal-actions">${actions}</div>
  </div>`;
  document.body.appendChild(overlay);
  const onKey = (event) => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    close();
  };
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
  };
  document.addEventListener('keydown', onKey, true);
  overlay.addEventListener('mousedown', (event) => { if (event.target === overlay) close(); });
  return { overlay, close };
}

function _settingsBrowserTime(at) {
  try {
    return new Date(at).toLocaleString(typeof getLang === 'function' ? getLang() : undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch (_) {
    return new Date(at).toLocaleString();
  }
}

async function _settingsOpenBrowserHistory() {
  const { overlay, close } = _settingsBrowserDialog('settings-browser-history-title', t('settings.browser.history_title'),
    `<input type="search" class="settings-browser-search" data-f="query" autocomplete="off" data-i18n-placeholder="settings.browser.history_search" data-i18n-aria-label="settings.browser.history_search">
     <div class="settings-browser-list settings-browser-history-scroll">
       <div role="list"></div>
       <div class="settings-empty" role="status" hidden></div>
     </div>
     <div class="ui-dialog-error" role="alert" data-i18n="settings.browser.history_failed" hidden></div>
     <button type="button" class="settings-link-btn settings-browser-history-more" data-act="more" hidden></button>`,
    `<button type="button" class="btn btn-danger" data-act="clear-all" data-i18n="settings.browser.history_clear_all"></button>
     <button type="button" class="btn btn-primary" data-act="close" data-i18n="common.close"></button>`);
  const scroll = overlay.querySelector('.settings-browser-history-scroll');
  const list = scroll.querySelector('[role="list"]');
  const status = scroll.querySelector('[role="status"]');
  const error = overlay.querySelector('[role="alert"]');
  const more = overlay.querySelector('[data-act="more"]');
  const closeButton = overlay.querySelector('[data-act="close"]');
  const query = overlay.querySelector('[data-f="query"]');
  overlay.querySelector('.modal-title').dataset.i18n = 'settings.browser.history_title';
  applyDomI18n(overlay);
  let request = 0;
  let timer = 0;
  let cursor;
  const setLabel = (element, key) => {
    element.hidden = !key;
    element.dataset.i18n = key || '';
    element.textContent = key ? t(key) : '';
  };
  const showEmpty = (text) => setLabel(status, text ? 'settings.browser.history_no_match' : 'settings.browser.history_empty');
  const load = async (append = false) => {
    if (!overlay.isConnected) return;
    clearTimeout(timer);
    const current = ++request;
    const text = query.value.trim();
    if (!append) cursor = undefined;
    scroll.hidden = false;
    scroll.setAttribute('aria-busy', 'true');
    error.hidden = true;
    more.setAttribute('aria-disabled', 'true');
    if (append || document.activeElement === more) setLabel(more, 'common.loading');
    else setLabel(more);
    if (!list.childElementCount) setLabel(status, 'common.loading');

    let result = null;
    try { result = await window.orkas.invoke('webAssist.history', { query: text, limit: 50, before: cursor }); } catch (_) { result = null; }
    if (current !== request || !overlay.isConnected) return;
    scroll.removeAttribute('aria-busy');
    more.removeAttribute('aria-disabled');
    setLabel(status);
    if (!result?.ok || !Array.isArray(result.entries)) {
      if (!append) list.replaceChildren();
      scroll.hidden = !list.childElementCount;
      error.hidden = false;
      setLabel(more, 'settings.browser.history_retry');
      return;
    }
    const deleteLabel = escapeHtml(t('settings.browser.history_delete'));
    const rows = result.entries.map((entry) => `<div class="settings-browser-item" role="listitem">
      <div class="settings-browser-item-copy">
        <div class="settings-browser-item-title">${escapeHtml(entry.title || entry.url)}</div>
        <div class="settings-browser-item-meta"><time data-at="${entry.at}">${escapeHtml(_settingsBrowserTime(entry.at))}</time> · ${escapeHtml(entry.url)}</div>
      </div>
      <button data-action-tooltip type="button" class="web-assist-icon-btn" data-delete="${escapeHtml(entry.id)}" data-i18n-aria-label="settings.browser.history_delete"
        aria-label="${deleteLabel}">${typeof uiIconHtml === 'function' ? uiIconHtml('x') : '×'}</button>
    </div>`).join('');
    if (append) list.insertAdjacentHTML('beforeend', rows);
    else {
      list.innerHTML = rows;
      scroll.scrollTop = 0;
    }
    if (!list.childElementCount) showEmpty(text);
    cursor = result.nextCursor;
    if (cursor === undefined && document.activeElement === more) closeButton.focus({ preventScroll: true });
    setLabel(more, cursor === undefined ? undefined : 'settings.browser.history_more');
  };
  list.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-delete]');
    if (!button) return;
    const id = button.dataset.delete;
    button.disabled = true;
    let result;
    try {
      result = await window.orkas.invoke('webAssist.deleteHistory', { ids: [id] });
      if (!result?.ok) throw new Error('delete failed');
    } catch (_) {
      button.disabled = false;
      _settingsLog.warn('browser history delete failed');
      if (overlay.isConnected) uiToast(t('settings.browser.clear_failed'), { variant: 'error' });
      return;
    }
    if (!overlay.isConnected) return;
    if (!result.removed) {
      await load();
      return;
    }
    for (const match of list.querySelectorAll(`[data-delete="${CSS.escape(id)}"]`)) {
      match.closest('[role="listitem"]')?.remove();
    }
    if (!list.childElementCount && scroll.getAttribute('aria-busy') !== 'true') {
      if (cursor !== undefined) await load(true);
      else showEmpty(query.value.trim());
    }
  });
  query.addEventListener('input', () => {
    clearTimeout(timer);
    request += 1;
    scroll.setAttribute('aria-busy', 'true');
    error.hidden = true;
    setLabel(more);
    timer = setTimeout(load, 150);
  });
  more.addEventListener('click', () => {
    if (more.getAttribute('aria-disabled') !== 'true') return load(cursor !== undefined);
  });
  closeButton.addEventListener('click', close);
  overlay.querySelector('[data-act="clear-all"]').addEventListener('click', async () => {
    const confirmed = await uiConfirmDanger({
      title: t('settings.browser.history_clear_confirm'),
      message: t('settings.browser.history_clear_confirm_body'),
      dangerLabel: t('settings.browser.history_clear_all'),
      onConfirm: async () => {
        const result = await window.orkas.invoke('webAssist.clearData', { history: true });
        if (!result || !result.ok) throw new Error('clear failed');
      },
      errorMessage: t('settings.browser.clear_failed'),
    });
    if (confirmed) await load();
  });
  query.focus();
  await load();
}

async function _settingsOpenSitePermissions() {
  const { overlay, close } = _settingsBrowserDialog('settings-browser-permissions-title', t('settings.browser.permissions_title'),
    '<div class="settings-browser-list" role="list"></div>',
    `<button type="button" class="btn" data-act="reset-all">${escapeHtml(t('settings.browser.permissions_reset_all'))}</button>
     <button type="button" class="btn btn-primary" data-act="close">${escapeHtml(t('common.close'))}</button>`);
  const list = overlay.querySelector('.settings-browser-list');
  const resetAll = overlay.querySelector('[data-act="reset-all"]');
  const load = async () => {
    let result = null;
    try { result = await window.orkas.invoke('webAssist.sitePermissions', {}); } catch (_) { result = null; }
    if (!overlay.isConnected) return;
    const sites = new Map();
    for (const row of (result && result.ok && Array.isArray(result.sites) ? result.sites : [])) {
      if (!sites.has(row.origin)) sites.set(row.origin, []);
      sites.get(row.origin).push(t(row.allowed ? 'settings.browser.permission_allowed' : 'settings.browser.permission_blocked', { permission: row.label }));
    }
    resetAll.disabled = !sites.size;
    if (!sites.size) {
      list.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.browser.permissions_empty'))}</div>`;
      return;
    }
    list.innerHTML = [...sites.entries()].map(([origin, choices]) => `<div class="settings-browser-item" role="listitem">
      <div class="settings-browser-item-copy">
        <div class="settings-browser-item-title">${escapeHtml(origin)}</div>
        <div class="settings-browser-item-meta">${escapeHtml(choices.join(' · '))}</div>
      </div>
      <button type="button" class="settings-link-btn" data-reset="${escapeHtml(origin)}">${escapeHtml(t('settings.browser.permissions_reset'))}</button>
    </div>`).join('');
  };
  list.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-reset]');
    if (!button) return;
    button.disabled = true;
    try { await window.orkas.invoke('webAssist.resetSitePermissions', { origin: button.dataset.reset }); } catch (_) { _settingsLog.warn('site permission reset failed'); }
    await load();
  });
  resetAll.addEventListener('click', async () => {
    resetAll.disabled = true;
    try { await window.orkas.invoke('webAssist.resetSitePermissions', {}); } catch (_) { _settingsLog.warn('site permission reset failed'); }
    await load();
  });
  overlay.querySelector('[data-act="close"]').addEventListener('click', close);
  await load();
}

function _settingsOpenClearBrowsingData() {
  const option = (field, key, hintKey) => `<label class="settings-browser-check">
      <input type="checkbox" data-f="${field}" checked>
      <span><span>${escapeHtml(t(key))}</span>${hintKey ? `<span class="settings-browser-check-hint">${escapeHtml(t(hintKey))}</span>` : ''}</span>
    </label>`;
  const { overlay, close } = _settingsBrowserDialog('settings-browser-clear-title', t('settings.browser.clear_title'),
    option('history', 'settings.browser.clear_history')
    + option('cookies', 'settings.browser.clear_cookies', 'settings.browser.clear_cookies_hint')
    + option('cache', 'settings.browser.clear_cache')
    + '<div class="ui-dialog-error" role="alert" hidden></div>',
    `<button type="button" class="btn" data-act="cancel">${escapeHtml(t('common.cancel'))}</button>
     <button type="button" class="btn btn-danger" data-act="clear">${escapeHtml(t('settings.browser.clear_submit'))}</button>`);
  const submit = overlay.querySelector('[data-act="clear"]');
  const error = overlay.querySelector('.ui-dialog-error');
  const checked = (field) => overlay.querySelector(`[data-f="${field}"]`).checked;
  const sync = () => { submit.disabled = !['history', 'cookies', 'cache'].some(checked); };
  overlay.querySelectorAll('input[type="checkbox"]').forEach((box) => box.addEventListener('change', sync));
  overlay.querySelector('[data-act="cancel"]').addEventListener('click', close);
  submit.addEventListener('click', async () => {
    submit.disabled = true;
    error.hidden = true;
    let result = null;
    try {
      result = await window.orkas.invoke('webAssist.clearData', { history: checked('history'), cookies: checked('cookies'), cache: checked('cache') });
    } catch (_) { result = null; }
    if (result && result.ok) {
      close();
      if (typeof uiToast === 'function') uiToast(t('settings.browser.clear_done'), { variant: 'success' });
      return;
    }
    error.textContent = t('settings.browser.clear_failed');
    error.hidden = false;
    sync();
  });
  overlay.querySelector('[data-f="history"]').focus();
}

function _settingsSyncLanguageRadio() {
  // Function name kept for caller-side compatibility; semantics is now "sync dropdown value".
  const cur = (typeof getLang === 'function') ? getLang() : 'en';
  if (_settingsLanguageSel) {
    _settingsLanguageSel.setValue(cur);
    _settingsLanguageSel.setAriaLabel(t('settings.language.title'));
  }
}

// Keep the radio in sync if some other code path changes language, and
// re-render sections whose text is written by JS (so their content
// isn't refreshed by applyDomI18n's data-i18n sweep).
window.addEventListener('i18n-change', () => {
  _settingsRenderRecycleBin();
  void _settingsRefreshOperatorPolicy();
  document.querySelectorAll('.settings-browser-history-scroll time[data-at]').forEach((time) => {
    time.textContent = _settingsBrowserTime(Number(time.dataset.at));
  });
  _settingsSyncLanguageRadio();
  if (_settingsChatLinksSel) {
    _settingsChatLinksSel.setOptions(_settingsChatLinkOptions());
    _settingsChatLinksSel.setAriaLabel(t('settings.chat_links.title'));
  }
  _settingsRenderLocalExec();
  _settingsRenderPicker();
  _settingsRenderEntries();
  _settingsRenderSearchSection();
  _settingsRenderImageSection();
  _settingsRenderVideoSection();
  _settingsRenderTtsEntries();
  _settingsRenderOrkasApiCard();
  _settingsRenderMetacognition();
  _settingsRenderAddModalTitle();
});

// ── Models pane: purpose sub-tabs (对话 / 搜索 / 图片 / 视频 / 语音) ──
// Pure view state — every list keeps its own container + render function, the
// sub-tabs only decide which `[data-settings-model-panel]` is visible.

const _SETTINGS_MODEL_KINDS = ['chat', 'search', 'image', 'video', 'tts'];

function _settingsQueryAll(selector) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
  return Array.from(document.querySelectorAll(selector) || []);
}

function _settingsBindModelTabsOnce() {
  if (_settingsState.modelTabsBound) return;
  const tabs = _settingsQueryAll('[data-settings-model-tab]');
  if (!tabs.length) return;
  _settingsState.modelTabsBound = true;
  tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      _settingsActivateModelTab(btn.dataset.settingsModelTab, { explicit: true });
    });
    btn.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const list = _settingsQueryAll('[data-settings-model-tab]');
      const idx = list.indexOf(btn);
      if (idx < 0) return;
      e.preventDefault();
      const next = e.key === 'Home' ? 0
        : e.key === 'End' ? list.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
      _settingsActivateModelTab(list[next].dataset.settingsModelTab, { focus: true, explicit: true });
    });
  });
  // Initial / programmatic activation does not represent a user navigation.
  _settingsActivateModelTab(_settingsState.modelTab || 'chat');
}

function _settingsActivateModelTab(kind, opts = {}) {
  const target = _SETTINGS_MODEL_KINDS.includes(kind) ? kind : 'chat';
  _settingsState.modelTab = target;
  _settingsQueryAll('[data-settings-model-tab]').forEach((btn) => {
    const active = btn.dataset.settingsModelTab === target;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.tabIndex = active ? 0 : -1;
    if (active && opts.focus && typeof btn.focus === 'function') btn.focus();
  });
  _settingsQueryAll('[data-settings-model-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.settingsModelPanel !== target;
  });
}

// ── Models pane: add dialog ──
// The five add forms (#settings-picker-*, #settings-search-*, …) are mounted
// permanently inside #settings-add-modal so their pickers are created once;
// opening the dialog just reveals the form for `kind`. Success paths close it
// (see _settingsCloseAddModal call sites); validation errors keep it open with
// the inline status text.

const _SETTINGS_ADD_STATUS_ID = {
  chat: 'settings-picker-status',
  search: 'settings-search-status',
  image: 'settings-image-status',
  video: 'settings-video-status',
  tts: 'settings-tts-status',
};

function _settingsAddModalTitleKey(kind) {
  return `settings.models.add_${_SETTINGS_MODEL_KINDS.includes(kind) ? kind : 'chat'}`;
}

function _settingsRenderAddModalTitle() {
  const title = document.getElementById('settings-add-modal-title');
  if (!title || !_settingsState.addModalKind) return;
  const key = _settingsAddModalTitleKey(_settingsState.addModalKind);
  if (title.dataset) title.dataset.i18n = key;
  title.textContent = t(key);
}

function _settingsBindAddModalOnce() {
  if (_settingsState.addModalBound) return;
  const overlay = document.getElementById('settings-add-modal');
  if (!overlay) return;
  _settingsState.addModalBound = true;
  _settingsQueryAll('[data-settings-add]').forEach((btn) => {
    btn.addEventListener('click', () => _settingsOpenAddModal(btn.dataset.settingsAdd));
  });
  _settingsQueryAll('#settings-add-modal [data-settings-add-cancel]').forEach((btn) => {
    btn.addEventListener('click', () => _settingsCloseAddModal());
  });
  const closeBtn = document.getElementById('settings-add-modal-close');
  if (closeBtn) closeBtn.addEventListener('click', () => _settingsCloseAddModal());
}

function _settingsOpenAddModal(kind) {
  if (!_SETTINGS_MODEL_KINDS.includes(kind)) return;
  const overlay = document.getElementById('settings-add-modal');
  if (!overlay) return;
  _settingsState.addModalKind = kind;
  _settingsQueryAll('#settings-add-modal [data-settings-add-form]').forEach((form) => {
    form.hidden = form.dataset.settingsAddForm !== kind;
  });
  _settingsRenderAddModalTitle();
  // A stale "added" / error line from the previous visit must not greet the
  // user as if it described this attempt.
  _settingsSetStatus(_SETTINGS_ADD_STATUS_ID[kind], '', '');
  _settingsState.addModalReturnFocus = (typeof document !== 'undefined' && document.activeElement) || null;
  _settingsOpenModal(overlay);
  setTimeout(() => {
    const first = typeof overlay.querySelector === 'function'
      ? overlay.querySelector('[data-settings-add-form]:not([hidden]) .ai-select-trigger')
      : null;
    if (first && typeof first.focus === 'function') first.focus();
  }, 0);
}

function _settingsCloseAddModal() {
  const overlay = document.getElementById('settings-add-modal');
  if (!overlay || !overlay.classList || !overlay.classList.contains('open')) return;
  _settingsCloseModal(overlay);
  _settingsState.addModalKind = '';
  const back = _settingsState.addModalReturnFocus;
  _settingsState.addModalReturnFocus = null;
  if (back && typeof back.focus === 'function' && back.isConnected !== false) {
    try { back.focus(); } catch (_) {}
  }
}

// ── Cross-tab jumps from inside a pane (e.g. account › "管理数据" → 数据) ──

function _settingsBindNavOnce() {
  if (_settingsState.navBound) return;
  const buttons = _settingsQueryAll('[data-settings-goto]');
  if (!buttons.length) return;
  _settingsState.navBound = true;
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = String(btn.dataset.settingsGoto || '');
      if (tab && typeof window.activateSettingsTab === 'function') window.activateSettingsTab(tab);
    });
  });
}

async function _settingsRefreshProviders() {
  const res = await window.orkas.invoke('auth.listProviders');
  if (res && !res.ok && res.code === 'MODEL_CONFIG_READ_FAILED') {
    if (typeof uiToast === 'function') uiToast(res.error, { variant: 'error' });
    return;
  }
  _settingsState.providers = (res && res.ok && Array.isArray(res.providers)) ? res.providers : [];
}

async function _settingsRefreshEntries() {
  const entriesRes = await window.orkas.invoke('auth.listEntries', { includeUnavailable: true });
  if (entriesRes && !entriesRes.ok && entriesRes.code === 'MODEL_CONFIG_READ_FAILED') {
    if (typeof uiToast === 'function') uiToast(entriesRes.error, { variant: 'error' });
    return;
  }
  _settingsState.entries = (entriesRes && entriesRes.ok && Array.isArray(entriesRes.entries))
    ? entriesRes.entries
    : [];
  _settingsEmitModelEntriesChanged();
}

function _settingsRenderOrkasApiCard() {
  const credential = _settingsState.orkasApiCredential;
  const configured = !!(credential && credential.configured);
  const saved = document.getElementById('settings-orkas-api-saved');
  const editor = document.getElementById('settings-orkas-api-editor');
  const masked = document.getElementById('settings-orkas-api-key-masked');
  const cancel = document.getElementById('settings-orkas-api-cancel');
  if (saved) saved.hidden = !configured;
  if (editor) editor.hidden = configured && !_settingsState.orkasApiEditing;
  if (cancel) cancel.hidden = !configured || !_settingsState.orkasApiEditing;
  if (masked) masked.textContent = configured ? String(credential.keyMasked || '') : '';
  const status = document.getElementById('settings-orkas-api-status');
  const key = status && status.getAttribute('data-i18n');
  if (status && key) status.textContent = t(key);
}

async function _settingsRefreshOrkasApiCredential() {
  const res = await window.orkas.invoke('orkasApi.getStatus');
  _settingsState.orkasApiCredential = res && res.ok ? res : null;
  _settingsRenderOrkasApiCard();
}

async function _settingsRefreshAllCredentialSections() {
  await Promise.all([
    _settingsRefreshProviders(),
    _settingsRefreshEntries(),
    _settingsRefreshSearchProfiles(),
    _settingsRefreshImageProfiles(),
    _settingsRefreshVideoProfiles(),
    _settingsRefreshTtsProfiles(),
    _settingsRefreshOrkasApiCredential(),
  ]);
  await _settingsRenderPicker();
  await _settingsRenderEntries();
  _settingsRenderSearchSection();
  _settingsRenderImageSection();
  _settingsRenderVideoSection();
  _settingsRenderTtsEntries();
  _settingsRenderOrkasApiCard();
}

function _settingsBindOrkasApiOnce() {
  if (_settingsState.orkasApiBound) return;
  const createBtn = document.getElementById('settings-orkas-api-create-key');
  const configureBtn = document.getElementById('settings-orkas-api-configure');
  const editBtn = document.getElementById('settings-orkas-api-edit');
  const deleteBtn = document.getElementById('settings-orkas-api-delete');
  const cancelBtn = document.getElementById('settings-orkas-api-cancel');
  const keyInput = document.getElementById('settings-orkas-api-key-input');
  if (!createBtn || !configureBtn || !editBtn || !deleteBtn || !cancelBtn || !keyInput) return;
  _settingsState.orkasApiBound = true;

  createBtn.addEventListener('click', async () => {
    const url = _settingsLocalizedOrkasWebUrl(_ORKAS_API_KEYS_URL);
    const res = await window.orkas.invoke('auth.openExternal', { url });
    if (!res || !res.ok) {
      _settingsSetI18nStatus('settings-orkas-api-status', 'error', 'settings.orkas_api.open_failed');
    }
  });

  editBtn.addEventListener('click', () => {
    _settingsState.orkasApiEditing = true;
    keyInput.value = '';
    _settingsRenderOrkasApiCard();
    keyInput.focus();
  });

  cancelBtn.addEventListener('click', () => {
    _settingsState.orkasApiEditing = false;
    keyInput.value = '';
    _settingsRenderOrkasApiCard();
  });

  deleteBtn.addEventListener('click', async () => {
    if (!(await uiConfirm(t('settings.orkas_api.delete_confirm')))) return;
    deleteBtn.disabled = true;
    try {
      const res = await window.orkas.invoke('orkasApi.remove');
      if (!res || !res.ok) throw new Error((res && res.error) || t('settings.orkas_api.delete_failed'));
      _settingsState.orkasApiCredential = null;
      _settingsState.orkasApiEditing = false;
      await _settingsRefreshAllCredentialSections();
      if (typeof refreshModelGuard === 'function') {
        await Promise.resolve(refreshModelGuard()).catch(() => {});
      }
      _settingsSetStatus('settings-orkas-api-status', '', '');
    } catch (err) {
      _settingsSetStatus(
        'settings-orkas-api-status',
        'error',
        (err && err.message) || t('settings.orkas_api.delete_failed'),
      );
    } finally {
      deleteBtn.disabled = false;
    }
  });

  const configure = async () => {
    const apiKey = String(keyInput.value || '').trim();
    if (!apiKey) {
      _settingsSetI18nStatus('settings-orkas-api-status', 'error', 'settings.orkas_api.key_required');
      return;
    }
    configureBtn.disabled = true;
    _settingsSetI18nStatus('settings-orkas-api-status', 'busy', 'settings.orkas_api.configuring');
    try {
      const res = await window.orkas.invoke('orkasApi.save', { apiKey });
      if (!res || !res.ok) {
        if (res && res.error) {
          _settingsSetStatus('settings-orkas-api-status', 'error', res.error);
        } else {
          _settingsSetI18nStatus('settings-orkas-api-status', 'error', 'settings.orkas_api.configure_failed');
        }
        return;
      }
      keyInput.value = '';
      _settingsState.orkasApiCredential = res;
      _settingsState.orkasApiEditing = false;
      await _settingsRefreshAllCredentialSections();
      if (typeof refreshModelGuard === 'function') {
        await Promise.resolve(refreshModelGuard()).catch(() => {});
      }
      _settingsSetStatus('settings-orkas-api-status', '', '');
    } catch (err) {
      if (err && err.message) {
        _settingsSetStatus('settings-orkas-api-status', 'error', err.message);
      } else {
        _settingsSetI18nStatus('settings-orkas-api-status', 'error', 'settings.orkas_api.configure_failed');
      }
    } finally {
      configureBtn.disabled = false;
    }
  };
  configureBtn.addEventListener('click', configure);
  keyInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    void configure();
  });
}

async function _settingsGetModels(providerId) {
  if (!providerId) return [];
  if (_settingsState.modelsCache[providerId]) return _settingsState.modelsCache[providerId];
  const res = await window.orkas.invoke('auth.listModels', { provider: providerId });
  const list = (res && res.ok && Array.isArray(res.models)) ? res.models : [];
  _settingsState.modelsCache[providerId] = list;
  return list;
}

// ── Picker (provider + model + add button) ──

function _settingsProviderDisplayName(provider) {
  if (!provider) return '';
  return provider.labelKey ? t(provider.labelKey) : (provider.label || provider.id || '');
}

async function _settingsRenderPicker() {
  const providerEl = document.getElementById('settings-picker-provider');
  const modelEl    = document.getElementById('settings-picker-model');
  if (!providerEl || !modelEl) return;

  const providerOptions = _settingsState.providers.map((p) => {
    const baseLabel = _settingsProviderDisplayName(p);
    const label = p.recommended ? `${baseLabel} ${t('settings.picker.recommended_suffix')}` : baseLabel;
    let authHint = '';
    if (p.supportsOAuth && p.supportsApiKey)       authHint = t('settings.oauth.support_api_and_oauth');
    else if (p.supportsOAuth && !p.supportsApiKey) authHint = t('settings.oauth.support_oauth_only');
    else if (p.supportsApiKey)                     authHint = t('settings.oauth.support_api_only');
    // subscriptionNote is the "wrong-account → 401 wastes the key"
    // class of critical prerequisite, so it goes first; the auth
    // capability hint comes second. Join with ' · ' when both exist.
    // subscriptionNote is an i18n key (see the field comment in
    // provider_catalog.ts) — translated on render.
    const subNote = p.subscriptionNote ? t(p.subscriptionNote) : '';
    const hint = [subNote, authHint].filter(Boolean).join(' · ');
    return { value: p.id, label, hint };
  });

  const prevProvider = _settingsState.pickerProviderSel?.getValue()
    || providerEl.dataset.value
    || '';
  if (!_settingsState.pickerProviderSel || _settingsState.pickerProviderEl !== providerEl) {
    _settingsState.pickerProviderEl = providerEl;
    _settingsState.pickerProviderSel = _aiSelectMount(providerEl, {
      placeholder: t('settings.picker.select_provider'),
    });
    _settingsState.pickerProviderSel.onChange(async (val) => {
      await _settingsPopulatePickerModel(val, '');
      _settingsSetStatus('settings-picker-status', '', '');
    });
  }
  _settingsState.pickerProviderSel.setOptions(providerOptions, {
    value: prevProvider,
    placeholder: t('settings.picker.select_provider'),
  });

  const prevModel = _settingsState.pickerModelSel?.getValue()
    || modelEl.dataset.value
    || '';
  if (!_settingsState.pickerModelSel || _settingsState.pickerModelEl !== modelEl) {
    _settingsState.pickerModelEl = modelEl;
    _settingsState.pickerModelSel = _aiSelectMount(modelEl, {
      placeholder: t('settings.picker.pick_provider_first'),
    });
    _settingsState.pickerModelSel.onChange((val) => {
      _settingsSetStatus('settings-picker-status', '', '');
    });
  }
  await _settingsPopulatePickerModel(
    _settingsState.pickerProviderSel.getValue(),
    prevModel,
  );

  const addBtn = document.getElementById('settings-add-entry-btn');
  if (addBtn && _settingsState.addBtnEl !== addBtn) {
    _settingsState.addBtnEl = addBtn;
    addBtn.addEventListener('click', _settingsClickAddEntry);
  }
}

async function _settingsPopulatePickerModel(providerId, selected) {
  const sel = _settingsState.pickerModelSel;
  if (!sel) return;
  const provider = _settingsState.providers.find((p) => p.id === providerId);
  const modelRow = document.getElementById('settings-picker-model-row');
  const isCustom = !!provider?.customOpenAICompatible;
  if (modelRow) modelRow.hidden = isCustom;
  if (isCustom) {
    sel.setOptions([], {
      value: '',
      placeholder: t('settings.picker.custom_config_in_dialog'),
    });
    return;
  }
  const models = await _settingsGetModels(providerId);
  // Provider changes can overlap network requests. Ignore a late response
  // from the previously selected provider instead of rendering a model list
  // that the main-process catalog will reject for the current provider.
  if ((_settingsState.pickerProviderSel?.getValue() || '') !== providerId) return;
  const options = models.map((m) => ({ value: m.id, label: m.name || m.id }));
  if (providerId === 'openrouter') {
    options.unshift({
      value: _OPENROUTER_CUSTOM_MODEL_VALUE,
      label: t('settings.picker.openrouter_custom_model'),
      hint: t('settings.picker.openrouter_custom_hint'),
    });
  }
  sel.setOptions(
    options,
    { value: selected || '', placeholder: providerId ? t('settings.picker.select_model') : t('settings.picker.pick_provider_first') },
  );
}

async function _settingsClickAddEntry() {
  const providerId = _settingsState.pickerProviderSel?.getValue() || '';
  if (!providerId) { _settingsSetStatus('settings-picker-status', 'error', t('settings.picker.error_provider_needed')); return; }

  const provider = _settingsState.providers.find((p) => p.id === providerId);
  if (!provider) { _settingsSetStatus('settings-picker-status', 'error', t('settings.picker.error_provider_missing')); return; }
  if (provider.customOpenAICompatible) {
    _settingsSetStatus('settings-picker-status', '', '');
    _settingsShowCustomModelForm(provider);
    return;
  }

  const modelId = _settingsState.pickerModelSel?.getValue() || '';
  if (!modelId) { _settingsSetStatus('settings-picker-status', 'error', t('settings.picker.error_model_needed')); return; }

  _settingsSetStatus('settings-picker-status', '', '');
  _settingsChooseAccountMethod(provider, modelId);
}

// ── Method chooser + credential forms ──

function _settingsChooseAccountMethod(provider, modelId) {
  if (_settingsIsOpenRouterCustomModel(provider.id, modelId)) {
    _settingsShowApiKeyForm(provider, modelId);
    return;
  }

  const hasApi   = !!provider.supportsApiKey;
  const hasOAuth = !!provider.supportsOAuth;

  if (hasApi && hasOAuth) {
    // Present the two-tile chooser first.
    const overlay = document.getElementById('add-account-modal');
    const title   = document.getElementById('add-account-title');
    const body    = document.getElementById('add-account-body');
    const actions = document.getElementById('add-account-actions');
    if (!overlay || !title || !body || !actions) return;
    // The picker dialog hands over to the credential dialog — never stack them.
    _settingsCloseAddModal();

    title.textContent = t('settings.modal.add_account_title_with_provider', { provider: provider.label || provider.id });
    body.innerHTML = `
      <div class="method-chooser">
        <div class="method-tile" data-method="api_key">
          <div class="method-title">${escapeHtml(t('settings.modal.method_api_title'))}</div>
          <div class="method-hint">${escapeHtml(t('settings.modal.method_api_hint'))}</div>
        </div>
        <div class="method-tile" data-method="oauth">
          <div class="method-title">${escapeHtml(t('settings.modal.method_oauth_title'))}</div>
          <div class="method-hint">${escapeHtml(t('settings.modal.method_oauth_hint'))}</div>
        </div>
      </div>
    `;
    actions.innerHTML = '';
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn';
    cancelBtn.textContent = t('common.cancel');
    cancelBtn.onclick = () => _settingsCloseModal(overlay);
    actions.appendChild(cancelBtn);

    body.querySelector('.method-chooser').addEventListener('click', (e) => {
      const tile = e.target.closest('.method-tile');
      if (!tile) return;
      const method = tile.dataset.method;
      _settingsCloseModal(overlay);
      if (method === 'api_key') _settingsShowApiKeyForm(provider, modelId);
      else _settingsStartOAuthFlow(provider, modelId);
    });

    _settingsOpenModal(overlay);
    return;
  }

  if (hasOAuth && !hasApi) { _settingsStartOAuthFlow(provider, modelId); return; }
  _settingsShowApiKeyForm(provider, modelId);
}

function _settingsShowApiKeyForm(provider, modelId) {
  const overlay = document.getElementById('add-account-modal');
  const title   = document.getElementById('add-account-title');
  const body    = document.getElementById('add-account-body');
  const actions = document.getElementById('add-account-actions');
  if (!overlay || !title || !body || !actions) return;

  _settingsCloseAddModal();
  title.textContent = t('settings.modal.api_key_form_title', { provider: provider.label || provider.id });
  // docs_prefix has `{url}` which we fill with a marked-up span; escape the
  // surrounding text but keep the span as raw HTML.
  const docsUrlMarkup = `<span class="form-hint-url">${escapeHtml(provider.docsUrl || '')}</span>`;
  const docsRaw = t('settings.modal.docs_prefix', { url: '\u0001URL\u0001' });
  const docsHtml = provider.docsUrl
    ? `<div class="form-hint">${escapeHtml(docsRaw).replace(escapeHtml('\u0001URL\u0001'), docsUrlMarkup)}</div>`
    : '';
  const subNoteHtml = provider.subscriptionNote
    ? `<div class="form-hint form-hint-warn">${escapeHtml(t(provider.subscriptionNote))}</div>`
    : '';
  const enterOpenRouterModel = _settingsIsOpenRouterCustomModel(provider.id, modelId);
  const openRouterModelHtml = enterOpenRouterModel
    ? `<div class="form-row">
      <label>${escapeHtml(t('settings.custom.model_id'))}</label>
      <input type="text" class="openrouter-model-input form-input" placeholder="x-ai/grok-4.20" autocomplete="off" spellcheck="false" />
      <div class="form-hint">${escapeHtml(t('settings.picker.openrouter_custom_hint'))}</div>
    </div>`
    : '';
  body.innerHTML = `
    ${subNoteHtml}
    ${openRouterModelHtml}
    <div class="form-row">
      <label>${escapeHtml(t('settings.modal.label'))}</label>
      <input type="text" class="api-label-input form-input" placeholder="${escapeHtml(t('settings.modal.label_placeholder'))}" autocomplete="off" spellcheck="false" />
    </div>
    <div class="form-row">
      <label>API Key</label>
      <input type="password" class="api-key-input form-input" placeholder="sk-…" autocomplete="new-password" spellcheck="false" />
    </div>
    ${docsHtml}
    <div class="form-msg"></div>
  `;
  actions.innerHTML = '';

  const modelInput = body.querySelector('.openrouter-model-input');
  const labelInput = body.querySelector('.api-label-input');
  const keyInput   = body.querySelector('.api-key-input');
  const msg        = body.querySelector('.form-msg');

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn';
  cancelBtn.textContent = t('common.cancel');
  cancelBtn.onclick = () => _settingsCloseModal(overlay);

  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn btn-primary';
  saveBtn.textContent = t('settings.save');
  const save = async () => {
    if (saveBtn.disabled || overlay._onKey !== formOwner) return;
    const resolvedModelId = _settingsResolveApiKeyModelId(provider.id, modelId, modelInput?.value);
    const label  = (labelInput.value || '').trim();
    const apiKey = (keyInput.value || '').trim();
    if (!resolvedModelId) {
      msg.textContent = t('settings.custom.error_model');
      msg.className = 'form-msg error';
      modelInput?.focus();
      return;
    }
    if (!apiKey) {
      msg.textContent = t('settings.paste_key_first');
      msg.className = 'form-msg error';
      return;
    }
    saveBtn.disabled = true;
    msg.textContent = t('settings.save_loading'); msg.className = 'form-msg';
    _settingsLog.info('add api key', { provider: provider.id, model: resolvedModelId, has_label: !!label });
    let addRes = null;
    try {
      addRes = await window.orkas.invoke('auth.addApiKeyEntry', {
        provider: provider.id,
        model: resolvedModelId,
        apiKey,
        label: label || undefined,
      });
    } catch (_) {
      addRes = { ok: false, code: 'invoke_failed' };
    }
    if (overlay._onKey !== formOwner) {
      if (addRes && addRes.ok) await _settingsReload();
      return;
    }
    if (!addRes || !addRes.ok) {
      saveBtn.disabled = false;
      msg.textContent = (addRes && addRes.error) || t('settings.save_failed');
      msg.className = 'form-msg error';
      _settingsLog.warn('add api key failed', { provider: provider.id, error: addRes && addRes.error });
      return;
    }
    saveBtn.disabled = false;
    _settingsCloseModal(overlay);
    await _settingsReload();
  };
  saveBtn.onclick = save;
  // IME guard (CLAUDE.md §8): Enter on these inputs advances focus / saves;
  // skip while a Chinese / Japanese / Korean candidate is being composed.
  modelInput?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { labelInput.focus(); e.preventDefault(); }
  });
  labelInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { keyInput.focus(); e.preventDefault(); }
  });
  keyInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { save(); e.preventDefault(); }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  _settingsOpenModal(overlay);
  const formOwner = overlay._onKey;
  setTimeout(() => (modelInput || labelInput).focus(), 0);
}

function _settingsCustomModelError(code, fallback) {
  const key = ({
    CUSTOM_BASE_URL_REQUIRED: 'settings.custom.error_base_url',
    CUSTOM_BASE_URL_INVALID: 'settings.custom.error_base_url_invalid',
    CUSTOM_MODEL_REQUIRED: 'settings.custom.error_model',
    CUSTOM_API_KEY_REQUIRED: 'settings.custom.error_api_key',
    CUSTOM_API_KEY_INVALID: 'settings.custom.error_api_key_invalid',
    CUSTOM_TOKEN_LIMIT_INVALID: 'settings.custom.error_token_limits',
  })[String(code || '')];
  return key ? t(key) : (fallback || t('settings.save_failed'));
}

function _settingsValidateCustomBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return 'CUSTOM_BASE_URL_REQUIRED';
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return 'CUSTOM_BASE_URL_INVALID';
    if (url.username || url.password || url.search || url.hash) return 'CUSTOM_BASE_URL_INVALID';
  } catch (_) {
    return 'CUSTOM_BASE_URL_INVALID';
  }
  return '';
}

function _settingsNormalizeCustomBaseUrl(value, protocol) {
  const raw = String(value || '').trim();
  try {
    const url = new URL(raw);
    // Main owns Anthropic suffix conversion; sending its canonical result
    // through that boundary again can remove part of a gateway prefix.
    if (protocol === 'anthropic' || protocol === 'responses') return raw;
    const chatPathIndex = url.pathname.search(/\/chat(?:\/|$)/i);
    if (chatPathIndex >= 0) {
      url.pathname = url.pathname.slice(0, chatPathIndex).replace(/\/+$/, '') || '/';
    }
    return url.toString().replace(/\/+$/, '');
  } catch (_) {
    return raw;
  }
}

function _settingsBuildCustomModelPayload(values) {
  const contextWindow = String(values.contextWindow ?? '').trim();
  const maxTokens = String(values.maxTokens ?? '').trim();
  return {
    label: String(values.label || '').trim(),
    protocol: values.protocol === 'anthropic' ? 'anthropic' : values.protocol === 'responses' ? 'responses' : 'openai',
    baseUrl: _settingsNormalizeCustomBaseUrl(values.baseUrl, values.protocol),
    model: String(values.model || '').trim(),
    apiKey: String(values.apiKey || '').trim(),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
  };
}

function _settingsShowCustomModelForm(provider) {
  const overlay = document.getElementById('add-account-modal');
  const title = document.getElementById('add-account-title');
  const body = document.getElementById('add-account-body');
  const actions = document.getElementById('add-account-actions');
  if (!overlay || !title || !body || !actions) return;

  // Hand over from the purpose-specific picker to the credential dialog.
  // Keeping both overlays open traps focus behind the topmost dialog.
  _settingsCloseAddModal();
  title.innerHTML = `
    <span class="modal-title-text">${escapeHtml(t('settings.custom.title'))}</span>
    <span class="form-hint custom-model-intro">${escapeHtml(t('settings.custom.compat_hint'))}</span>
  `;
  body.innerHTML = `
    <div class="form-row">
      <label>${escapeHtml(t('settings.custom.label'))}</label>
      <input type="text" class="custom-label-input form-input" placeholder="${escapeHtml(t('settings.custom.label_placeholder'))}" autocomplete="off" spellcheck="false" />
    </div>
    <div class="form-row settings-form-row">
      <label>${escapeHtml(t('settings.custom.protocol'))}</label>
      <div class="ai-select custom-protocol-input"></div>
    </div>
    <div class="form-row">
      <label for="custom-model-base-url">${escapeHtml(t('settings.custom.base_url'))}</label>
      <input id="custom-model-base-url" type="text" class="custom-base-url-input form-input" placeholder="https://api.example.com/v1" autocomplete="off" spellcheck="false" />
    </div>
    <div class="form-row">
      <label for="custom-model-api-key">API Key</label>
      <input id="custom-model-api-key" type="password" class="custom-key-input form-input" placeholder="sk-…" autocomplete="new-password" spellcheck="false" />
    </div>
    <div class="form-row">
      <label for="custom-model-id">${escapeHtml(t('settings.custom.model_id'))}</label>
      <input id="custom-model-id" type="text" class="custom-model-input form-input" placeholder="${escapeHtml(t('settings.custom.model_placeholder'))}" autocomplete="off" spellcheck="false" />
    </div>
    <div class="custom-model-limits">
      <div class="form-row">
        <label for="custom-model-context-window">${escapeHtml(t('settings.custom.context_window'))}</label>
        <input id="custom-model-context-window" type="number" class="custom-context-window-input form-input" min="32000" max="16777216" step="1" placeholder="131072" inputmode="numeric" aria-describedby="custom-model-context-window-hint" />
        <div id="custom-model-context-window-hint" class="form-hint">${escapeHtml(t('settings.custom.context_window_hint'))}</div>
      </div>
      <div class="form-row">
        <label for="custom-model-max-tokens">${escapeHtml(t('settings.custom.max_tokens'))}</label>
        <input id="custom-model-max-tokens" type="number" class="custom-max-tokens-input form-input" min="1" max="16777216" step="1" placeholder="16384" inputmode="numeric" aria-describedby="custom-model-max-tokens-hint" />
        <div id="custom-model-max-tokens-hint" class="form-hint">${escapeHtml(t('settings.custom.max_tokens_hint'))}</div>
      </div>
    </div>
    <div class="form-msg"></div>
  `;
  actions.innerHTML = '';

  const labelInput = body.querySelector('.custom-label-input');
  const protocolInput = body.querySelector('.custom-protocol-input');
  const baseUrlInput = body.querySelector('.custom-base-url-input');
  const modelInput = body.querySelector('.custom-model-input');
  const keyInput = body.querySelector('.custom-key-input');
  const contextWindowInput = body.querySelector('.custom-context-window-input');
  const maxTokensInput = body.querySelector('.custom-max-tokens-input');
  const msg = body.querySelector('.form-msg');
  const protocolSelect = _aiSelectMount(protocolInput, {
    options: [
      { value: 'openai', label: t('settings.custom.protocol_openai') },
      { value: 'responses', label: t('settings.custom.protocol_responses') },
      { value: 'anthropic', label: t('settings.custom.protocol_anthropic') },
    ],
    value: 'openai',
    ariaLabel: t('settings.custom.protocol'),
  });
  protocolSelect.onChange((value) => {
    baseUrlInput.placeholder = value === 'anthropic'
      ? 'https://api.example.com' : 'https://api.example.com/v1';
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn';
  cancelBtn.textContent = t('common.cancel');
  cancelBtn.onclick = () => _settingsCloseModal(overlay);

  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn btn-primary';
  saveBtn.textContent = t('settings.save');
  const save = async () => {
    if (saveBtn.disabled || overlay._onKey !== formOwner) return;
    const payload = _settingsBuildCustomModelPayload({
      label: labelInput.value,
      protocol: protocolSelect.getValue(),
      baseUrl: baseUrlInput.value,
      model: modelInput.value,
      apiKey: keyInput.value,
      contextWindow: contextWindowInput.value,
      maxTokens: maxTokensInput.value,
    });
    const { label, baseUrl, model, apiKey } = payload;
    let errorCode = _settingsValidateCustomBaseUrl(baseUrl);
    if (!errorCode && !apiKey) errorCode = 'CUSTOM_API_KEY_REQUIRED';
    if (!errorCode && !model) errorCode = 'CUSTOM_MODEL_REQUIRED';
    if (!errorCode && (contextWindowInput.validity?.badInput || maxTokensInput.validity?.badInput)) {
      errorCode = 'CUSTOM_TOKEN_LIMIT_INVALID';
    }
    if (errorCode) {
      msg.textContent = _settingsCustomModelError(errorCode);
      msg.className = 'form-msg error';
      return;
    }

    saveBtn.disabled = true;
    msg.textContent = t('settings.save_loading');
    msg.className = 'form-msg';
    _settingsLog.info('add custom model', { provider: provider.id, model, has_label: !!label });
    let addRes = null;
    try {
      addRes = await window.orkas.invoke('auth.addCustomModelEntry', payload);
    } catch (_) {
      addRes = { ok: false, code: 'invoke_failed' };
    }
    if (overlay._onKey !== formOwner) {
      if (addRes && addRes.ok) await _settingsReload();
      return;
    }
    if (!addRes || !addRes.ok) {
      saveBtn.disabled = false;
      msg.textContent = _settingsCustomModelError(addRes && addRes.code, addRes && addRes.error);
      msg.className = 'form-msg error';
      _settingsLog.warn('add custom model failed', {
        provider: provider.id,
        model,
        error_code: addRes && addRes.code,
      });
      return;
    }
    saveBtn.disabled = false;
    _settingsCloseModal(overlay);
    await _settingsReload();
  };
  saveBtn.onclick = save;

  const focusNextOnEnter = (input, next) => {
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { next.focus(); e.preventDefault(); }
    });
  };
  focusNextOnEnter(labelInput, protocolInput.querySelector('.ai-select-trigger'));
  focusNextOnEnter(baseUrlInput, keyInput);
  focusNextOnEnter(keyInput, modelInput);
  focusNextOnEnter(modelInput, contextWindowInput);
  focusNextOnEnter(contextWindowInput, maxTokensInput);
  maxTokensInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { save(); e.preventDefault(); }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  _settingsOpenModal(overlay);
  const formOwner = overlay._onKey;
  setTimeout(() => labelInput.focus(), 0);
}

function _settingsOpenModal(overlay) {
  overlay.classList.add('open');
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    // An open dropdown inside the dialog owns this Escape (it closes itself
    // on the bubbling phase); only a second Escape dismisses the dialog.
    if (typeof overlay.querySelector === 'function' && overlay.querySelector('.ai-select.open')) return;
    if (overlay.id === 'settings-add-modal') _settingsCloseAddModal();
    else _settingsCloseModal(overlay);
  };
  overlay._onKey = onKey;
  document.addEventListener('keydown', onKey, true);
}

function _settingsCloseModal(overlay) {
  overlay.classList.remove('open');
  if (overlay._onKey) {
    document.removeEventListener('keydown', overlay._onKey, true);
    delete overlay._onKey;
  }
}

// ── OAuth flow modal ──

let _oauthFlowPollTimer = null;
let _oauthFlowId        = null;
let _oauthFlowTarget = null;
let _oauthFlowOwner = null;

async function _settingsStartOAuthFlow(provider, modelId) {
  const overlay   = document.getElementById('oauth-flow-modal');
  const title     = document.getElementById('oauth-flow-title');
  const body      = document.getElementById('oauth-flow-body');
  const closeBtn  = document.getElementById('oauth-flow-close-btn');
  if (!overlay || !title || !body || !closeBtn) return;

  // OAuth back-end may be different from the user-picked provider (e.g.
  // openai → openai-codex). `oauthProvider` is the id we actually log into.
  const oauthProviderId = provider.oauthProvider || provider.id;
  const aliased = oauthProviderId !== provider.id;

  _settingsCloseAddModal();
  if (_oauthFlowOwner) _oauthFlowOwner.closeFlow();
  const owner = { closeFlow: null, settling: false };
  _oauthFlowTarget = { provider, modelId, oauthProviderId };
  title.textContent = t('settings.oauth.title_prefix', { provider: provider.label || provider.id });
  const aliasTip = aliased
    ? `<div class="oauth-flow-hint">${escapeHtml(t('settings.oauth.alias_tip', { provider: oauthProviderId }))}</div>`
    : '';
  body.innerHTML = `<div class="oauth-flow-stage">${escapeHtml(t('settings.oauth.starting'))}</div>${aliasTip}`;
  overlay.classList.add('open');

  const closeFlow = () => {
    if (_oauthFlowOwner !== owner) return;
    if (_oauthFlowPollTimer) { clearInterval(_oauthFlowPollTimer); _oauthFlowPollTimer = null; }
    if (_oauthFlowId) {
      window.orkas.invoke('auth.cancelOAuthFlow', { flowId: _oauthFlowId }).catch(() => {});
    }
    _oauthFlowId = null;
    _oauthFlowTarget = null;
    _oauthFlowOwner = null;
    overlay.classList.remove('open');
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e) => { if (e.key === 'Escape') closeFlow(); };
  owner.closeFlow = closeFlow;
  _oauthFlowOwner = owner;
  closeBtn.onclick = closeFlow;
  document.addEventListener('keydown', onKey, true);

  _settingsLog.info('oauth start', { provider: oauthProviderId });
  let startRes = null;
  try {
    startRes = await window.orkas.invoke('auth.startOAuth', { provider: oauthProviderId });
  } catch (_) {
    startRes = { ok: false, code: 'invoke_failed' };
  }
  if (_oauthFlowOwner !== owner) {
    if (startRes && startRes.ok && startRes.flowId) {
      window.orkas.invoke('auth.cancelOAuthFlow', { flowId: startRes.flowId }).catch(() => {});
    }
    return;
  }
  if (!startRes || !startRes.ok) {
    body.innerHTML = `<div class="oauth-flow-stage error">${escapeHtml((startRes && startRes.error) || t('settings.oauth.start_failed'))}</div>`;
    _settingsLog.warn('oauth start failed', { provider: oauthProviderId, error: startRes && startRes.error });
    return;
  }
  _oauthFlowId = startRes.flowId;

  let lastKind = '';
  _oauthFlowPollTimer = setInterval(async () => {
    if (_oauthFlowOwner !== owner || !_oauthFlowId) return;
    const res = await window.orkas.invoke('auth.pollOAuthFlow', { flowId: _oauthFlowId });
    if (_oauthFlowOwner !== owner) return;
    if (!res || !res.ok) return;
    const status = res.status || {};
    if (status.kind === lastKind && status.kind !== 'done' && status.kind !== 'error') return;
    lastKind = status.kind;
    _oauthFlowRender(provider, status, closeFlow);
  }, 400);
}

function _oauthFlowRender(provider, status, closeFlow) {
  const body = document.getElementById('oauth-flow-body');
  if (!body) return;
  const owner = _oauthFlowOwner;
  if (!owner || owner.closeFlow !== closeFlow || owner.settling) return;
  const isCurrent = () => _oauthFlowOwner === owner;

  if (status.kind === 'starting' || status.kind === 'progress') {
    body.innerHTML = `<div class="oauth-flow-stage">${escapeHtml(status.message || t('settings.oauth.processing'))}</div>`;
    return;
  }

  if (status.kind === 'awaiting_auth') {
    const url = status.url || '';
    const instructions = status.instructions || '';
    // Device-code flows (e.g. MiniMax) don't run a local callback server,
    // so the "paste callback URL" box doesn't apply — the user_code in
    // instructions is what carries the flow forward.
    const usesCallbackServer = status.usesCallbackServer !== false;
    const topHint = usesCallbackServer
      ? t('settings.oauth.top_hint_browser')
      : t('settings.oauth.top_hint_page');
    const subHint = usesCallbackServer
      ? t('settings.oauth.sub_hint_callback')
      : t('settings.oauth.sub_hint_devicecode');
    body.innerHTML = `
      <div class="oauth-flow-stage">${escapeHtml(topHint)}</div>
      <div class="oauth-flow-hint">${escapeHtml(subHint)}</div>
      <div class="oauth-flow-actions">
        <button class="btn oauth-open-btn">${escapeHtml(t('settings.oauth.reopen'))}</button>
        <button class="btn oauth-copy-btn">${escapeHtml(t('settings.oauth.copy_link'))}</button>
      </div>
      ${(!usesCallbackServer && instructions) ? `<div class="oauth-flow-tip oauth-flow-tip-multiline">${escapeHtml(instructions)}</div>` : ''}
      ${usesCallbackServer ? `
      <div class="oauth-manual-row">
        <input type="text" class="oauth-manual-input form-input" placeholder="${escapeHtml(t('settings.oauth.manual_placeholder'))}" autocomplete="off" spellcheck="false" />
        <button class="btn oauth-manual-submit-btn">${escapeHtml(t('settings.oauth.submit'))}</button>
      </div>` : ''}
    `;
    body.querySelector('.oauth-open-btn').onclick = () => {
      window.orkas.invoke('auth.openExternal', { url }).catch(() => {});
    };
    body.querySelector('.oauth-copy-btn').onclick = async () => {
      try { await navigator.clipboard.writeText(url); } catch (_) {}
    };
    if (usesCallbackServer) {
      const input = body.querySelector('.oauth-manual-input');
      const submit = async () => {
        const val = (input.value || '').trim();
        if (!val) return;
        body.innerHTML = `<div class="oauth-flow-stage">${escapeHtml(t('settings.oauth.submitting'))}</div>`;
        await window.orkas.invoke('auth.submitOAuthInput', { flowId: _oauthFlowId, value: val });
      };
      body.querySelector('.oauth-manual-submit-btn').onclick = submit;
      input.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { submit(); e.preventDefault(); }
      });
    }
    return;
  }

  if (status.kind === 'awaiting_input') {
    const prompt = status.prompt || {};
    const msg = prompt.message || t('settings.oauth.enter_prompt_fallback');
    const placeholder = prompt.placeholder || '';
    body.innerHTML = `
      <div class="oauth-flow-stage">${escapeHtml(msg)}</div>
      <div class="form-row">
        <input type="text" class="oauth-input form-input" placeholder="${escapeHtml(placeholder)}" autocomplete="off" spellcheck="false" />
      </div>
      <div class="oauth-flow-actions">
        <button class="btn btn-primary oauth-submit-btn">${escapeHtml(t('settings.oauth.submit'))}</button>
      </div>
    `;
    const input = body.querySelector('.oauth-input');
    const submit = async () => {
      const val = input.value || '';
      if (!val && !prompt.allowEmpty) return;
      body.innerHTML = `<div class="oauth-flow-stage">${escapeHtml(t('settings.oauth.submitting'))}</div>`;
      await window.orkas.invoke('auth.submitOAuthInput', { flowId: _oauthFlowId, value: val });
    };
    body.querySelector('.oauth-submit-btn').onclick = submit;
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { submit(); e.preventDefault(); }
    });
    setTimeout(() => input.focus(), 0);
    return;
  }

  if (status.kind === 'done') {
    // Finish an admitted write and its failure cleanup with captured inputs;
    // only its view updates belong to this dialog.
    owner.settling = true;
    const target = _oauthFlowTarget;
    const profileId = status.profileId || '';
    body.innerHTML = `<div class="oauth-flow-stage ok">${escapeHtml(t('settings.oauth.success_writing'))}</div>`;
    if (_oauthFlowPollTimer) { clearInterval(_oauthFlowPollTimer); _oauthFlowPollTimer = null; }
    (async () => {
      const removeNewCredential = async () => {
        if (!profileId) return;
        await window.orkas.invoke('auth.removeCredential', { profileId }).catch(() => {});
      };
      const failEntrySave = async (errorCode, message, logContext = {}) => {
        await removeNewCredential();
        if (isCurrent()) {
          body.innerHTML = `<div class="oauth-flow-stage error">${escapeHtml(message || t('settings.add_entry_failed'))}</div>`;
        }
        _settingsLog.warn('oauth entry save failed', {
          error_code: errorCode,
          ...logContext,
        });
      };

      if (!target || !target.modelId || !profileId) {
        await failEntrySave('entry_context_missing', t('settings.add_entry_failed'));
        return;
      }

      try {
        // profileId is namespaced with the OAuth back-end provider (e.g.
        // `openai-codex:default`), so the entry must use the same provider
        // or addEntry will reject it as a cross-provider mismatch.
        const entryProvider = target.oauthProviderId || target.provider.id;
        // The user picked a model from the user-facing provider (e.g.
        // `openai`), but OAuth's back-end (e.g. `openai-codex`) may expose
        // a different model list. Remap to a supported model if needed, or
        // the chat-time call will throw "model not found".
        let model = target.modelId;
        if (entryProvider !== target.provider.id) {
          const modelsRes = await window.orkas.invoke('auth.listModels', { provider: entryProvider });
          const supported = (modelsRes && modelsRes.ok && Array.isArray(modelsRes.models)) ? modelsRes.models : [];
          const hit = supported.find(m => m.id === model);
          if (!hit && supported.length) model = supported[0].id;
        }
        const entryRes = await window.orkas.invoke('auth.addEntry', {
          provider: entryProvider,
          model,
          profileId,
        });
        if (!entryRes || !entryRes.ok) {
          // The OAuth profile was created specifically for this flow. If its
          // model entry cannot be committed, remove it again so a catalog
          // race or write failure cannot look successful or leave hidden
          // credential-only state.
          const message = (entryRes && entryRes.error) || t('settings.add_entry_failed');
          await failEntrySave(_settingsResultErrorCode(entryRes, 'entry_save_failed'), message, {
            provider: entryProvider,
            model,
          });
          return;
        }
      } catch (err) {
        await failEntrySave('invoke_failed', t('settings.add_entry_failed'), {
          error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
        });
        return;
      }
      if (isCurrent()) closeFlow();
      await _settingsReload();
    })();
    return;
  }

  if (status.kind === 'error') {
    owner.settling = true;
    body.innerHTML = `<div class="oauth-flow-stage error">${escapeHtml(status.error || t('settings.oauth.auth_failed'))}</div>`;
    if (_oauthFlowPollTimer) { clearInterval(_oauthFlowPollTimer); _oauthFlowPollTimer = null; }
    return;
  }
}

// ── Entries list (priority, drag-reorderable) ──

function _settingsRenderEntries() {
  const container = document.getElementById('settings-entries');
  if (!container) return;
  container.innerHTML = '';

  if (!_settingsState.entries.length) {
    container.innerHTML = `<div class="settings-empty" data-i18n="settings.entries.empty">${escapeHtml(t('settings.entries.empty'))}</div>`;
    return;
  }

  const displayedEntries = _settingsState.entries.filter((entry) => (
    entry && entry.profileType !== 'managed'
  ));
  const orderedEntries = [
    ...displayedEntries.filter(entry => entry.availability !== 'context_too_small'),
    ...displayedEntries.filter(entry => entry.availability === 'context_too_small'),
  ];
  let priorityIdx = 0;
  orderedEntries.forEach(entry => {
    const blocked = entry.availability === 'context_too_small';
    container.appendChild(_settingsRenderEntryRow(entry, blocked ? null : priorityIdx));
    if (!blocked) priorityIdx += 1;
  });
}

function _settingsEntryModelState(entry, list) {
  const unavailable = entry.modelAvailable === false;
  const models = Array.isArray(list) ? [...list] : [];
  if (!unavailable && entry.provider === 'openrouter' && entry.model
      && !models.some((model) => model.id === entry.model)) {
    models.unshift({ id: entry.model, name: entry.model });
  }
  return {
    unavailable,
    options: models.map(m => ({ value: m.id, label: m.name || m.id })),
    value: unavailable ? '' : entry.model,
    placeholder: unavailable
      ? t('settings.entries.model_unavailable')
      : (entry.modelName || entry.model),
  };
}

function _settingsEntryProblem(entry) {
  if (entry.availability === 'context_too_small' && entry.availabilityReason) {
    return entry.availabilityReason;
  }
  if (entry.profileAvailable === false) {
    return t('settings.entries.credential_missing');
  }
  if (entry.modelAvailable === false) {
    return t('settings.entries.model_unavailable');
  }
  return '';
}

async function _settingsUpdateEntryModel(entry, model, modelSel) {
  const requestedModel = String(model || '').trim();
  if (
    !entry
    || !entry.entryId
    || !requestedModel
    || requestedModel === String(entry.model || '').trim()
  ) return false;
  let res = null;
  try {
    res = await window.orkas.invoke('auth.updateEntryModel', {
      entryId: entry.entryId,
      model: requestedModel,
    });
  } catch (_) {
    res = { ok: false, code: 'invoke_failed' };
  }
  if (!res || !res.ok) {
    const errorCode = _settingsResultErrorCode(res);
    _settingsLog.warn('model configuration update failed', { error_code: errorCode });
    await uiAlert((res && res.error) || t('settings.entries.switch_model_failed'));
    modelSel?.setValue(entry.model);
    return false;
  }
  await _settingsReload();
  return true;
}

function _settingsRenderEntryRow(entry, priorityIdx) {
  const capacityBlocked = entry.availability === 'context_too_small';
  const row = document.createElement('div');
  row.className = 'entry-row' + (priorityIdx === 0 ? ' is-default' : '');
  row.dataset.entryId = entry.entryId;
  row.draggable = !capacityBlocked;

  const rank = document.createElement('div');
  rank.className = 'entry-rank';
  rank.textContent = capacityBlocked ? '' : priorityIdx === 0
    ? t('settings.entries.default_tag')
    : `#${priorityIdx + 1}`;
  row.appendChild(rank);

  const main = document.createElement('div');
  main.className = 'entry-main';
  const primary = document.createElement('div');
  primary.className = 'entry-primary';
  const providerName = entry.providerLabelKey ? t(entry.providerLabelKey) : (entry.providerLabel || entry.provider);
  const isOrkasApi = entry.provider === _ORKAS_API_PROVIDER_ID;
  const recommendedModelTag = isOrkasApi && entry.recommended === true
    ? `<span class="entry-model-recommended">${escapeHtml(t(entry.model === 'orkas-llm-1.5'
      ? 'new_chat.model_picker.recommended_with_savings'
      : 'settings.orkas_api.recommended'))}</span>`
    : '';
  const hasThinking = entry.selectable !== false;
  const modelControl = entry.modelEditable === false && !hasThinking
    ? `<span class="entry-model-static"><span class="entry-model-static-name">${escapeHtml(entry.modelName || entry.model)}</span></span>`
    : '<div class="ai-select ai-select-compact entry-model-select"></div>';
  primary.innerHTML = `
    <span class="entry-provider">${escapeHtml(providerName)}</span>
    <span class="entry-sep">·</span>
    ${modelControl}${recommendedModelTag}
    <span class="entry-account-chip" title="${escapeHtml(t('settings.entries.account_title'))}">@ ${escapeHtml(entry.profileLabel || '')}</span>
  `;
  main.appendChild(primary);

  // Inline model picker — lets users switch the entry's model without
  // deleting + re-adding. auth.listModels is the shortcut catalog; a valid
  // manually entered OpenRouter id is injected only for its existing row so
  // the picker can continue to display that saved selection.
  const modelEl = primary.querySelector('.entry-model-select');
  if (modelEl) {
    const fixedModel = entry.modelEditable === false;
    const initialModelState = _settingsEntryModelState(entry, fixedModel ? [{ id: entry.model, name: entry.modelName }] : []);
    const thinking = hasThinking ? _createModelThinkingBar({
      read: async () => {
        const result = await window.orkas.invoke('auth.getEntryThinking', { entryId: entry.entryId });
        return result?.model === entry.model ? result : null;
      },
      save: (model, level) => _saveModelThinking(entry.entryId, model, level),
      onLayout: width => {
        modelSel.state.minWidth = width;
        modelSel.reposition();
      },
    }) : null;
    const modelSel = _aiSelectMount(modelEl, {
      placeholder: initialModelState.placeholder,
      options: initialModelState.options,
      value: initialModelState.value,
      ...(thinking ? {
        popupHeader: thinking.element,
        onOpen: thinking.refresh,
        onReposition: thinking.updateEdges,
        formatTriggerLabel: option => _modelLabelWithThinking(option.label, entry.thinkingLevel),
      } : {}),
    });
    if (thinking) row._refreshThinkingLabel = () => modelSel.setValue(entry.model);
    // Prevent drag from starting when interacting with the picker.
    modelEl.addEventListener('mousedown', (e) => e.stopPropagation());
    modelEl.setAttribute('draggable', 'false');
    if (!fixedModel) void (async () => {
      const res = await window.orkas.invoke('auth.listModels', { provider: entry.provider });
      const list = (res && res.ok && Array.isArray(res.models)) ? res.models : [];
      const modelState = _settingsEntryModelState(entry, list);
      modelSel.setOptions(modelState.options, {
        value: modelState.value,
        placeholder: modelState.placeholder,
      });
      modelSel.onChange(async (val) => {
        await _settingsUpdateEntryModel(entry, val, modelSel);
      });
    })();
  }

  const meta = document.createElement('div');
  meta.className = 'entry-meta';
  const badge = document.createElement('span');
  if (isOrkasApi) {
    badge.className = 'account-type-badge';
    badge.textContent = 'Orkas';
  } else if (entry.profileType === 'oauth') {
    badge.className = 'account-type-badge oauth' + (entry.oauthExpired ? ' expired' : '');
    badge.textContent = entry.oauthExpired ? t('settings.entries.oauth_expired') : t('settings.entries.oauth_badge');
  } else {
    badge.className = 'account-type-badge';
    badge.textContent = 'API Key';
  }
  meta.appendChild(badge);

  if (isOrkasApi && Array.isArray(entry.includedModels) && entry.includedModels.length) {
    const included = document.createElement('span');
    included.className = 'entry-included-models';
    included.textContent = t('settings.orkas_api.includes', {
      models: entry.includedModels.join(' · '),
    });
    meta.appendChild(included);
  }

  if (entry.profileMasked && !isOrkasApi) {
    const mask = document.createElement('span');
    mask.className = 'account-mask';
    mask.textContent = entry.profileMasked;
    meta.appendChild(mask);
  }
  main.appendChild(meta);

  const status = document.createElement('div');
  status.className = 'entry-status';
  const entryProblem = _settingsEntryProblem(entry);
  if (entryProblem) {
    status.className += ' error';
    status.textContent = entryProblem;
  }
  main.appendChild(status);
  row.appendChild(main);

  const actions = document.createElement('div');
  actions.className = 'entry-actions';

  const testBtn = document.createElement('button');
  testBtn.className = 'icon-btn';
  testBtn.textContent = t('settings.entries.test');
  testBtn.onclick = () => _settingsTestEntry(entry, status);
  actions.appendChild(testBtn);

  const delBtn = document.createElement('button');
  delBtn.className = 'icon-btn danger';
  delBtn.textContent = t('common.delete');
  delBtn.onclick = () => _settingsRemoveEntry(entry);
  actions.appendChild(delBtn);

  row.appendChild(actions);

  if (!capacityBlocked) _settingsAttachReorderDnd(row, {
    kind: 'chat',
    id: entry.entryId,
    getIds: () => _settingsState.entries
      .filter(entry => entry.availability !== 'context_too_small')
      .map(entry => entry.entryId),
    ipcName: 'auth.reorderEntries',
    onSuccess: (res) => {
      _settingsState.entries = Array.isArray(res.entries) ? res.entries : _settingsState.entries;
      _settingsEmitModelEntriesChanged();
      _settingsRenderEntries();
    },
  });

  return row;
}

// Shared row drag-and-drop reorder. `kind` discriminates between the three
// lists (chat / search / image) so a drag started in one list can't drop
// into another — without the check, dragover would still highlight foreign
// rows and the drop handler would feed a stranger's id to the wrong reorder
// IPC. `getIds` is read at drop time (not bound at attach time) so each row
// sees the current state's id order even after re-renders.
async function _settingsAttachReorderDnd(row, opts) {
  const { kind, id, getIds, ipcName, onSuccess } = opts;
  row.draggable = true;
  const handle = document.createElement('div');
  handle.className = 'entry-drag-handle';
  handle.title = t('settings.entries.drag_title');
  handle.textContent = '⋮⋮';
  row.prepend(handle);
  // Keyboard / pointer alternative to dragging: ↑ ↓ move the row one slot
  // through the same reorder IPC, so the persisted order contract is shared.
  const orderIds = getIds();
  const orderIdx = orderIds.indexOf(id);
  const sort = document.createElement('div');
  sort.className = 'entry-sort';
  const makeSortButton = (delta, labelKey, glyph) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'entry-sort-btn';
    btn.textContent = glyph;
    btn.setAttribute('data-action-tooltip', '');
    btn.setAttribute('data-i18n-aria-label', labelKey);
    btn.setAttribute('aria-label', t(labelKey));
    btn.disabled = orderIdx < 0
      || (delta < 0 ? orderIdx === 0 : orderIdx >= orderIds.length - 1);
    btn.addEventListener('mousedown', (e) => e.stopPropagation());
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await _settingsMoveEntry(opts, delta);
      } finally {
        const currentIds = getIds();
        const currentIdx = currentIds.indexOf(id);
        btn.disabled = currentIdx < 0
          || (delta < 0 ? currentIdx === 0 : currentIdx >= currentIds.length - 1);
      }
    });
    return btn;
  };
  sort.appendChild(makeSortButton(-1, 'settings.entries.move_up', '↑'));
  sort.appendChild(makeSortButton(1, 'settings.entries.move_down', '↓'));
  sort.setAttribute('draggable', 'false');
  row.appendChild(sort);
  row.addEventListener('dragstart', (e) => {
    _settingsState.dragState = { kind, id };
    row.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', id); } catch (_) {}
  });
  row.addEventListener('dragend', () => {
    row.classList.remove('dragging');
    row.parentElement?.querySelectorAll('.entry-row').forEach((r) => r.classList.remove('drop-before', 'drop-after'));
    _settingsState.dragState = null;
  });
  row.addEventListener('dragover', (e) => {
    const ds = _settingsState.dragState;
    if (!ds || ds.kind !== kind) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = row.getBoundingClientRect();
    const before = (e.clientY - rect.top) < rect.height / 2;
    row.classList.toggle('drop-before', before);
    row.classList.toggle('drop-after', !before);
  });
  row.addEventListener('dragleave', () => {
    row.classList.remove('drop-before', 'drop-after');
  });
  row.addEventListener('drop', async (e) => {
    const ds = _settingsState.dragState;
    if (!ds || ds.kind !== kind) return;
    e.preventDefault();
    row.classList.remove('drop-before', 'drop-after');
    const srcId = ds.id;
    if (srcId === id) return;
    const rect = row.getBoundingClientRect();
    const before = (e.clientY - rect.top) < rect.height / 2;
    const ids = [...getIds()];
    const srcIdx = ids.indexOf(srcId);
    if (srcIdx < 0) return;
    ids.splice(srcIdx, 1);
    let refIdx = ids.indexOf(id);
    if (refIdx < 0) refIdx = ids.length;
    ids.splice(before ? refIdx : refIdx + 1, 0, srcId);
    const res = await window.orkas.invoke(ipcName, { orderedIds: ids });
    if (res && res.ok) {
      await onSuccess(res);
    } else {
      await uiAlert((res && res.error) || t('settings.entries.reorder_failed'));
    }
  });
}

// Move `opts.id` by `delta` slots (−1 up / +1 down) within its list. Reads the
// current id order at click time like the drop handler does, so a stale row
// (re-rendered since attach) can never write an outdated order.
async function _settingsMoveEntry(opts, delta) {
  const { id, getIds, ipcName, onSuccess } = opts;
  const ids = [...getIds()];
  const idx = ids.indexOf(id);
  const target = idx + delta;
  if (idx < 0 || target < 0 || target >= ids.length) return false;
  ids.splice(idx, 1);
  ids.splice(target, 0, id);
  let res = null;
  try {
    res = await window.orkas.invoke(ipcName, { orderedIds: ids });
  } catch (_) {
    res = { ok: false, code: 'invoke_failed' };
  }
  if (res && res.ok) {
    await onSuccess(res);
    return true;
  }
  await uiAlert((res && res.error) || t('settings.entries.reorder_failed'));
  return false;
}

async function _settingsTestEntry(entry, statusEl) {
  statusEl?.removeAttribute('title');
  _settingsSetRowStatus(statusEl, 'busy', t('settings.entries.testing'), 'entry-status');
  const res = await window.orkas.invoke('auth.testConnection', {
    provider: entry.provider,
    model: entry.model,
    profileId: entry.profileId,
  });
  if (res && res.ok) {
    const ms = typeof res.durationMs === 'number' ? `${res.durationMs}ms` : '';
    _settingsSetRowStatus(statusEl, 'ok', t('settings.entries.conn_ok', { ms }).trim(), 'entry-status');
  } else {
    const msg = (res && res.error) || t('settings.entries.conn_failed');
    _settingsSetRowStatus(statusEl, 'error', msg.slice(0, 160), 'entry-status');
    if (statusEl && msg.length > 160) statusEl.title = msg;
  }
}

async function _settingsRemoveEntry(entry) {
  const providerName = entry.providerLabelKey ? t(entry.providerLabelKey) : (entry.providerLabel || entry.provider);
  const title = `${providerName} · ${entry.modelName || entry.model} · ${entry.profileLabel}`;
  if (!(await uiConfirm(t('settings.entries.delete_confirm', { title })))) return;
  _settingsLog.info('remove entry', {
    entry_id: entry.entryId,
    provider: entry.provider,
    model: entry.model,
  });
  let res;
  try { res = await window.orkas.invoke('auth.removeEntry', { entryId: entry.entryId }); }
  catch (_) { res = { ok: false, code: 'invoke_failed' }; }
  if (!res || !res.ok) {
    _settingsLog.warn('remove entry failed', { entry_id: entry.entryId, error: res && res.error });
    await uiAlert((res && res.error) || t('settings.entries.delete_failed'));
    return;
  }
  await _settingsReload();
}

// ── Helpers ──

async function _settingsReload() {
  await Promise.all([_settingsRefreshProviders(), _settingsRefreshEntries()]);
  _settingsRenderPicker();
  _settingsRenderEntries();
  // The priority list just changed — re-check the model-guard flag so the
  // top banner and gated actions unlock (or re-lock, after removing the
  // last entry) without waiting for a reload.
  if (typeof refreshModelGuard === 'function') {
    refreshModelGuard().catch(() => {});
  }
}

function _settingsSetStatus(id, kind, text) {
  const el = document.getElementById(id);
  if (!el) return;
  el.removeAttribute('data-i18n');
  el.textContent = text || '';
  el.className = 'settings-status' + (kind ? ` ${kind}` : '');
}

function _settingsSetI18nStatus(id, kind, key) {
  const el = document.getElementById(id);
  if (!el) return;
  el.setAttribute('data-i18n', key);
  el.textContent = t(key);
  el.className = 'settings-status' + (kind ? ` ${kind}` : '');
}

function _settingsSetRowStatus(el, kind, text, baseCls = 'account-row-status') {
  if (!el) return;
  el.textContent = text || '';
  el.className = baseCls + (kind ? ` ${kind}` : '');
}

// ── Search API key section ──────────────────────────────────────────────
//
// Shape mirrors the chat-entries list visually but uses simpler rows
// (provider + label + delete). Provider list is fixed (Tavily / Serper /
// Brave Search API / Baidu AI Search); see search-adapters.ts for the
// canonical registry.

function _settingsVisibleApiProfiles(profiles) {
  return (Array.isArray(profiles) ? profiles : []).filter((profile) => (
    profile && profile.managed !== true && !String(profile.id || '').startsWith('managed:')
  ));
}

function _settingsApiProfileIsUnavailable(profile) {
  return profile?.available === false
    || (profile?.availability === 'model_unavailable' && profile.selectable === false);
}

function _settingsSortApiProfiles(profiles) {
  const list = _settingsVisibleApiProfiles(profiles);
  return [
    ...list.filter(profile => !_settingsApiProfileIsUnavailable(profile)),
    ...list.filter(profile => _settingsApiProfileIsUnavailable(profile)),
  ];
}

function _settingsOrkasServiceLabel(service) {
  return `Orkas · ${service}`;
}

const _SEARCH_PROVIDER_OPTIONS = [
  { id: 'orkas-api',          label: _settingsOrkasServiceLabel('Search'), docs: _ORKAS_API_KEYS_URL },
  { id: 'tavily',            label: 'Tavily', docs: 'https://tavily.com/' },
  { id: 'deepseek',          label: 'DeepSeek', docs: 'https://api-docs.deepseek.com/guides/search/' },
  { id: 'serper',            label: 'Serper', docs: 'https://serper.dev/' },
  { id: 'brave-search',      label: 'Brave', docs: 'https://brave.com/search/api/' },
  { id: 'baidu-ai-search',   label: 'Baidu', docs: 'https://cloud.baidu.com/doc/qianfan-api/s/em82g4tlk' },
  { id: 'metaso',            label: 'Metaso', docs: 'https://metaso.cn/' },
];

function _searchProviderLabel(id) {
  const hit = _SEARCH_PROVIDER_OPTIONS.find((p) => p.id === id);
  return hit ? hit.label : id;
}

async function _settingsRefreshSearchProfiles() {
  const res = await window.orkas.invoke('searchAuth.list');
  _settingsState.searchProfiles = (res && res.ok && Array.isArray(res.profiles)) ? res.profiles : [];
  _settingsRenderOrkasApiCard();
}

function _settingsRenderSearchSection() {
  _settingsRenderSearchPicker();
  _settingsRenderSearchEntries();
}

function _settingsRenderSearchPicker() {
  const el = document.getElementById('settings-search-provider');
  if (!el) return;
  if (!_settingsState.searchProviderSel) {
    _settingsState.searchProviderSel = _aiSelectMount(el, {
      placeholder: t('settings.search.pick_provider'),
    });
    _settingsState.searchProviderSel.onChange(() => {
      _settingsSetStatus('settings-search-status', '', '');
    });
  }
  // setOptions on every call — the second arg refreshes the placeholder so a
  // mid-session language switch updates the dropdown header text.
  const prev = _settingsState.searchProviderSel.getValue();
  _settingsState.searchProviderSel.setOptions(
    _SEARCH_PROVIDER_OPTIONS.map((p) => ({ value: p.id, label: p.label, hint: p.docs })),
    { value: prev || '', placeholder: t('settings.search.pick_provider') },
  );
  const addBtn = document.getElementById('settings-search-add-btn');
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', _settingsClickAddSearchKey);
  }
}

async function _settingsClickAddSearchKey() {
  const provider = _settingsState.searchProviderSel?.getValue() || '';
  const input = document.getElementById('settings-search-key-input');
  const apiKey = (input?.value || '').trim();
  if (!provider) { _settingsSetStatus('settings-search-status', 'error', t('settings.search.error_provider_needed')); return; }
  if (!apiKey)   { _settingsSetStatus('settings-search-status', 'error', t('settings.search.error_key_needed')); return; }
  _settingsSetStatus('settings-search-status', 'busy', t('settings.search.adding'));
  try {
    const res = await window.orkas.invoke('searchAuth.add', { provider, apiKey, label: 'default' });
    if (!res || !res.ok) {
      _settingsSetStatus('settings-search-status', 'error', (res && res.error) || t('settings.search.add_failed'));
      return;
    }
    if (input) input.value = '';
    _settingsSetStatus('settings-search-status', 'ok', t('settings.search.add_ok'));
    _settingsCloseAddModal();
    await _settingsRefreshSearchProfiles();
    _settingsRenderSearchEntries();
  } catch (err) {
    _settingsSetStatus('settings-search-status', 'error', (err && err.message) || String(err));
  }
}

function _settingsRenderSearchEntries() {
  const container = document.getElementById('settings-search-entries');
  if (!container) return;
  container.innerHTML = '';
  const list = _settingsVisibleApiProfiles(_settingsState.searchProfiles);
  if (!list.length) {
    container.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.search.empty'))}</div>`;
    return;
  }
  list.forEach((p, idx) => {
    const row = document.createElement('div');
    row.className = 'entry-row' + (idx === 0 ? ' is-default' : '');
    row.dataset.profileId = p.id;

    const rank = document.createElement('div');
    rank.className = 'entry-rank';
    rank.textContent = idx === 0 ? t('settings.search.active_tag') : `#${idx + 1}`;
    row.appendChild(rank);

    const main = document.createElement('div');
    main.className = 'entry-main';
    const primary = document.createElement('div');
    primary.className = 'entry-primary';
    const isOrkasApi = p.provider === _ORKAS_API_PROVIDER_ID;
    const providerLabel = isOrkasApi
      ? _settingsOrkasServiceLabel('Search')
      : _searchProviderLabel(p.provider);
    primary.innerHTML = `
      <span class="entry-provider">${escapeHtml(providerLabel)}</span>
      <span class="entry-sep">·</span>
      <span class="entry-account-chip">@ ${escapeHtml(isOrkasApi ? 'Orkas' : (p.label || 'default'))}</span>
      ${p.apiKeyMasked ? `<span class="account-mask">${escapeHtml(p.apiKeyMasked)}</span>` : ''}
    `;
    main.appendChild(primary);
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'entry-actions';
    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.textContent = t('settings.delete');
    delBtn.addEventListener('click', async () => {
      const ok = await uiConfirm(t('settings.search.confirm_delete', { provider: _searchProviderLabel(p.provider) }));
      if (!ok) return;
      const res = await window.orkas.invoke('searchAuth.remove', { id: p.id });
      if (res && res.ok) {
        await _settingsRefreshSearchProfiles();
        _settingsRenderSearchEntries();
      }
    });
    actions.appendChild(delBtn);
    row.appendChild(actions);

    _settingsAttachReorderDnd(row, {
      kind: 'search',
      id: p.id,
      getIds: () => _settingsVisibleApiProfiles(_settingsState.searchProfiles).map((x) => x.id),
      ipcName: 'searchAuth.reorder',
      onSuccess: async () => {
        await _settingsRefreshSearchProfiles();
        _settingsRenderSearchEntries();
      },
    });

    container.appendChild(row);
  });
}

// ── Image generation API key section ────────────────────────────────────
//
// Multi-model providers are flattened into individual choices. The picker
// shows DouBao · Seedream 5.0 Flash / Pro directly, while the main process
// still persists provider=doubao plus the selected model id.

const _IMAGE_PROVIDER_OPTIONS = [
  { id: 'orkas-api', provider: 'orkas-api', model: 'orkas-image', label: _settingsOrkasServiceLabel('Image'), docs: _ORKAS_API_KEYS_URL },
  {"id": "openai:gpt-image-2", "label": "OpenAI · GPT Image 2", "docs": "https://platform.openai.com/api-keys", "provider": "openai", "model": "gpt-image-2"},
  {"id": "openai:gpt-image-2.5-flare", "label": "OpenAI · GPT Image 2.5 Flare", "docs": "https://platform.openai.com/api-keys", "provider": "openai", "model": "gpt-image-2.5-flare"},
  {"id": "openai:gpt-image-2.5-sunburst", "label": "OpenAI · GPT Image 2.5 Sunburst", "docs": "https://platform.openai.com/api-keys", "provider": "openai", "model": "gpt-image-2.5-sunburst"},
  {"id": "google:gemini-nano-banana-2.1", "label": "Google · Nano Banana 2.1", "docs": "https://aistudio.google.com/app/apikey", "provider": "google", "model": "gemini-nano-banana-2.1"},
  {"id": "google:gemini-3.1-flash-image-preview", "label": "Google · Nano Banana 2", "docs": "https://aistudio.google.com/app/apikey", "provider": "google", "model": "gemini-3.1-flash-image-preview"},
  {"id": "doubao:doubao-seedream-5-0-flash-260915", "label": "DouBao · Seedream 5.0 Flash", "docs": "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey", "provider": "doubao", "model": "doubao-seedream-5-0-flash-260915"},
  {"id": "doubao:doubao-seedream-5-0-pro-260628", "label": "DouBao · Seedream 5.0 Pro", "docs": "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey", "provider": "doubao", "model": "doubao-seedream-5-0-pro-260628"},
];

function _imageProviderLabel(provider, model) {
  const hit = _settingsImageProviderOptions().find((option) => (
    (option.provider || option.id) === provider
    && (!model || !option.model || option.model === model)
  ));
  return hit ? hit.label : provider;
}

async function _settingsRefreshImageProfiles() {
  const res = await window.orkas.invoke('imageAuth.list');
  _settingsState.imageProfiles = (res && res.ok && Array.isArray(res.profiles)) ? res.profiles : [];
  _settingsState.imageProviderOptions = res?.ok && res.providers?.length ? res.providers : _IMAGE_PROVIDER_OPTIONS;
  _settingsRenderOrkasApiCard();
}

function _settingsRenderImageSection() {
  _settingsRenderImagePicker();
  _settingsRenderImageEntries();
}

function _settingsRenderImagePicker() {
  const el = document.getElementById('settings-image-provider');
  if (!el) return;
  if (!_settingsState.imageProviderSel) {
    _settingsState.imageProviderSel = _aiSelectMount(el, {
      placeholder: t('settings.image.pick_provider'),
    });
    _settingsState.imageProviderSel.onChange(() => {
      _settingsSetStatus('settings-image-status', '', '');
    });
  }
  const prev = _settingsState.imageProviderSel.getValue();
  _settingsState.imageProviderSel.setOptions(
    _settingsImageProviderOptions().map((p) => ({ value: p.id, label: p.label, hint: p.docs })),
    { value: prev || '', placeholder: t('settings.image.pick_provider') },
  );
  const addBtn = document.getElementById('settings-image-add-btn');
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', _settingsClickAddImageKey);
  }
}

async function _settingsClickAddImageKey() {
  const providerOpt = _imageProviderOption(_settingsSelectedImageOptionId());
  const provider = providerOpt?.provider || providerOpt?.id || '';
  const model = providerOpt?.model || '';
  const input = document.getElementById('settings-image-key-input');
  const apiKey = (input?.value || '').trim();
  if (!provider) { _settingsSetStatus('settings-image-status', 'error', t('settings.image.error_provider_needed')); return; }
  if (!apiKey)   { _settingsSetStatus('settings-image-status', 'error', t('settings.image.error_key_needed')); return; }
  _settingsSetStatus('settings-image-status', 'busy', t('settings.image.adding'));
  try {
    const res = await window.orkas.invoke('imageAuth.add', { provider, model, apiKey, label: 'default' });
    if (!res || !res.ok) {
      _settingsSetStatus('settings-image-status', 'error', (res && res.error) || t('settings.image.add_failed'));
      return;
    }
    if (input) input.value = '';
    _settingsSetStatus('settings-image-status', 'ok', t('settings.image.add_ok'));
    _settingsCloseAddModal();
    await _settingsRefreshImageProfiles();
    _settingsRenderImageEntries();
  } catch (err) {
    _settingsSetStatus('settings-image-status', 'error', (err && err.message) || String(err));
  }
}

function _settingsRenderImageEntries() {
  const container = document.getElementById('settings-image-entries');
  if (!container) return;
  container.innerHTML = '';
  const list = _settingsVisibleApiProfiles(_settingsState.imageProfiles);
  if (!list.length) {
    container.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.image.empty'))}</div>`;
    return;
  }
  list.forEach((p, idx) => {
    const row = document.createElement('div');
    row.className = 'entry-row' + (idx === 0 ? ' is-default' : '');
    row.dataset.profileId = p.id;

    const rank = document.createElement('div');
    rank.className = 'entry-rank';
    rank.textContent = idx === 0 ? t('settings.image.active_tag') : `#${idx + 1}`;
    row.appendChild(rank);

    const main = document.createElement('div');
    main.className = 'entry-main';
    const primary = document.createElement('div');
    primary.className = 'entry-primary';
    const isOrkasApi = p.provider === _ORKAS_API_PROVIDER_ID;
    const providerLabel = isOrkasApi
      ? _settingsOrkasServiceLabel('Image')
      : _imageProviderLabel(p.provider, p.model);
    primary.innerHTML = `
      <span class="entry-provider">${escapeHtml(providerLabel)}</span>
      <span class="entry-sep">·</span>
      <span class="entry-account-chip">@ ${escapeHtml(isOrkasApi ? 'Orkas' : (p.label || 'default'))}</span>
      ${p.apiKeyMasked ? `<span class="account-mask">${escapeHtml(p.apiKeyMasked)}</span>` : ''}
    `;
    main.appendChild(primary);
    if (isOrkasApi) {
      const model = document.createElement('div');
      model.className = 'entry-included-models entry-media-model';
      model.textContent = 'Seedream 5.0 Flash';
      main.appendChild(model);
    }
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'entry-actions';
    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.textContent = t('settings.delete');
    delBtn.addEventListener('click', async () => {
      const ok = await uiConfirm(t('settings.image.confirm_delete', { provider: _imageProviderLabel(p.provider, p.model) }));
      if (!ok) return;
      const res = await window.orkas.invoke('imageAuth.remove', { id: p.id });
      if (res && res.ok) {
        await _settingsRefreshImageProfiles();
        _settingsRenderImageEntries();
      }
    });
    actions.appendChild(delBtn);
    row.appendChild(actions);

    _settingsAttachReorderDnd(row, {
      kind: 'image',
      id: p.id,
      getIds: () => _settingsVisibleApiProfiles(_settingsState.imageProfiles).map((x) => x.id),
      ipcName: 'imageAuth.reorder',
      onSuccess: async () => {
        await _settingsRefreshImageProfiles();
        _settingsRenderImageEntries();
      },
    });

    container.appendChild(row);
  });
}

// ── Video generation API key section ────────────────────────────────────
//
// Dedicated BYO video-generation credentials. The open-source build exposes
// User-owned provider keys only; account-managed providers stay stripped.

const _VIDEO_AUTH_PROVIDER_OPTIONS = [
  {id:'orkas-api',provider:'orkas-api',model:'orkas-video',label:_settingsOrkasServiceLabel('Video'),docs:_ORKAS_API_KEYS_URL},
  { id: 'doubao:doubao-seedance-2-6-261215', provider: 'doubao', model: 'doubao-seedance-2-6-261215', label: 'Seedance 2.6' },
  { id: 'doubao:doubao-seedance-2-5-260628', provider: 'doubao', model: 'doubao-seedance-2-5-260628', label: 'Seedance 2.5' },
  { id: 'doubao:doubao-seedance-2-5-flash', provider: 'doubao', model: 'doubao-seedance-2-5-flash', label: 'Seedance 2.5 Flash' },
  { id: 'doubao:doubao-seedance-2-0-260128', provider: 'doubao', model: 'doubao-seedance-2-0-260128', label: 'Doubao Seedance 2.0' },
  { id: 'doubao:doubao-seedance-2-0-fast-260128', provider: 'doubao', model: 'doubao-seedance-2-0-fast-260128', label: 'Doubao Seedance 2.0 Fast' },
  { id: 'doubao:doubao-seedance-2-0-mini', provider: 'doubao', model: 'doubao-seedance-2-0-mini', label: 'Doubao Seedance 2.0 Mini' },
  { id: 'minimax:MiniMax-H3', provider: 'minimax', model: 'MiniMax-H3', label: 'MiniMax H3' },
  { id: 'minimax:MiniMax-H3-Highspeed', provider: 'minimax', model: 'MiniMax-H3-Highspeed', label: 'MiniMax H3 Highspeed' },
  { id: 'minimax:MiniMax-H3-Lite', provider: 'minimax', model: 'MiniMax-H3-Lite', label: 'MiniMax H3 Lite' },
  { id: 'minimax:MiniMax-H3-Max', provider: 'minimax', model: 'MiniMax-H3-Max', label: 'MiniMax H3 Max' },
  { id: 'vidu:viduq3-pro', provider: 'vidu', model: 'viduq3-pro', label: 'Vidu Q3 Pro' },
  { id: 'vidu:viduq3-turbo', provider: 'vidu', model: 'viduq3-turbo', label: 'Vidu Q3 Turbo' },
  { id: 'kling:kling-v4-0', provider: 'kling', model: 'kling-v4-0', label: 'Kling 4.0' },
  { id: 'kling:kling-v4-0-flash', provider: 'kling', model: 'kling-v4-0-flash', label: 'Kling 4.0 Flash' },
  { id: 'google', provider: 'google', model: 'gemini-omni-1.1-flash', label: 'Gemini Omni 1.1 Flash' },
  { id: 'google-cloud:veo-3.1-generate-001', provider: 'google-cloud', model: 'veo-3.1-generate-001', label: 'Google Cloud Veo 3.1' },
  { id: 'google-cloud:veo-3.1-fast-generate-001', provider: 'google-cloud', model: 'veo-3.1-fast-generate-001', label: 'Google Cloud Veo 3.1 Fast' },
  { id: 'google-cloud:veo-3.1-lite-generate-001', provider: 'google-cloud', model: 'veo-3.1-lite-generate-001', label: 'Google Cloud Veo 3.1 Lite' },
  { id: 'aliyun:happywan', provider: 'aliyun', model: 'happywan', label: 'HappyWan' },
  { id: 'aliyun:happywan-prime', provider: 'aliyun', model: 'happywan-prime', label: 'HappyWan Prime' },
  { id: 'aliyun:wan3.0-video', provider: 'aliyun', model: 'wan3.0-video', label: 'Wan 3.0' },
  { id: 'aliyun:wan3.0-video-prime', provider: 'aliyun', model: 'wan3.0-video-prime', label: 'Wan 3.0 Prime' },
  { id: 'runway', provider: 'runway', model: 'gen4.5', label: 'Runway Gen-4.5' },
];

function _settingsVideoProviderOptions() {
  return Array.isArray(_settingsState.videoAuthProviderOptions) && _settingsState.videoAuthProviderOptions.length
    ? _settingsState.videoAuthProviderOptions
    : _VIDEO_AUTH_PROVIDER_OPTIONS;
}

function _videoProviderLabel(provider, model) {
  if (provider === _ORKAS_API_PROVIDER_ID) return _settingsOrkasServiceLabel('Video');
  const hit = _settingsVideoProviderOptions().find((option) => (
    (option.provider || option.id) === provider
    && (!model || !option.model || option.model === model)
  ));
  if (hit) return hit.label;
  const legacy = {
    'MiniMax-Hailuo-2.3': 'MiniMax · Hailuo 2.3',
    'kling-v3-0-turbo': 'Kling · 3.0 Turbo',
    'veo-3.1-generate-preview': 'Google · Veo 3.1 Preview',
    'doubao-seedance-2-0-mini-260615': 'DouBao · Seedance 2.0 Mini',
  };
  return legacy[model] || `${provider}${model ? ` · ${model}` : ''}`;
}

function _videoProviderOption(id) {
  return _settingsVideoProviderOptions().find((option) => option.id === id) || null;
}

function _settingsSelectedVideoProvider() {
  return _settingsState.videoProviderSel?.getValue()
    || document.getElementById('settings-video-provider')?.dataset?.value
    || '';
}

async function _settingsRefreshVideoProfiles() {
  const res = await window.orkas.invoke('videoAuth.list');
  _settingsState.videoProfiles = (res && res.ok && Array.isArray(res.profiles)) ? res.profiles : [];
  _settingsState.videoAuthProviderOptions = (res && res.ok && Array.isArray(res.providers) && res.providers.length)
    ? res.providers
    : _VIDEO_AUTH_PROVIDER_OPTIONS;
  _settingsRenderOrkasApiCard();
}

async function _settingsVideoProfilesChanged() {
  window.VideoCanvas?.refreshModelOptions?.();
  await _settingsRefreshVideoProfiles();
}

function _settingsRenderVideoSection() {
  _settingsRenderVideoPicker();
  _settingsRenderVideoEntries();
}

function _settingsRenderVideoPicker() {
  const providerEl = document.getElementById('settings-video-provider');
  if (!providerEl) return;
  const regionEl = document.getElementById('settings-video-region');
  if (regionEl && !_settingsState.videoRegionSel) {
    _settingsState.videoRegionSel = _aiSelectMount(regionEl, {
      options: ['cn-beijing', 'ap-southeast-1', 'ap-northeast-1', 'eu-central-1', 'us-east-1', 'cn-hongkong'].map(value => ({ value, label: value })),
      value: 'cn-beijing',
    });
  }
  if (!_settingsState.videoProviderSel) {
    _settingsState.videoProviderSel = _aiSelectMount(providerEl, {
      placeholder: t('settings.video.pick_provider'),
    });
    _settingsState.videoProviderSel.onChange((optionId) => {
      _settingsToggleVideoKeyInput();
      _settingsSetStatus('settings-video-status', '', '');
    });
  }
  const prevProvider = _settingsState.videoProviderSel.getValue();
  const providers = _settingsVideoProviderOptions();
  _settingsState.videoProviderSel.setOptions(
    providers.map((p) => ({
      value: p.id,
      label: p.label,
      hint: p.docs,
    })),
    { value: prevProvider || '', placeholder: t('settings.video.pick_provider') },
  );
  _settingsToggleVideoKeyInput();
  requestAnimationFrame(() => _settingsToggleVideoKeyInput());
  const addBtn = document.getElementById('settings-video-add-btn');
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', _settingsClickAddVideoKey);
  }
}

async function _settingsClickAddVideoKey() {
  const option = _videoProviderOption(_settingsSelectedVideoProvider());
  const provider = option?.provider || option?.id || '';
  const model = option?.model || '';
  const input = document.getElementById('settings-video-key-input');
  const apiKey = (input?.value || '').trim();
  if (!provider) { _settingsSetStatus('settings-video-status', 'error', t('settings.video.error_provider_needed')); return; }
  if (!model && provider !== _ORKAS_API_PROVIDER_ID) { _settingsSetStatus('settings-video-status', 'error', t('settings.video.error_model_needed')); return; }
  if (!apiKey) { _settingsSetStatus('settings-video-status', 'error', t('settings.video.error_key_needed')); return; }
  _settingsSetStatus('settings-video-status', 'busy', t('settings.video.adding'));
  try {
    const res = await window.orkas.invoke('videoAuth.add', { provider, model, apiKey, label: 'default', ...(provider === 'aliyun' ? { workspaceId: document.getElementById('settings-video-workspace-input')?.value?.trim() || '', region: _settingsState.videoRegionSel?.getValue() || 'cn-beijing' } : {}) });
    if (!res || !res.ok) {
      _settingsSetStatus('settings-video-status', 'error', res?.errorKey ? t(res.errorKey) : (res && res.error) || t('settings.video.add_failed'));
      return;
    }
    if (input) input.value = '';
    const workspaceInput = document.getElementById('settings-video-workspace-input');
    if (workspaceInput) workspaceInput.value = '';
    _settingsSetStatus('settings-video-status', 'ok', t('settings.video.add_ok'));
    _settingsCloseAddModal();
    await _settingsVideoProfilesChanged();
    _settingsRenderVideoEntries();
  } catch (err) {
    _settingsSetStatus('settings-video-status', 'error', (err && err.message) || String(err));
  }
}

function _settingsRenderVideoEntries() {
  const container = document.getElementById('settings-video-entries');
  if (!container) return;
  container.innerHTML = '';
  const list = _settingsSortApiProfiles(_settingsState.videoProfiles);
  if (!list.length) {
    container.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.video.empty'))}</div>`;
    return;
  }
  let priorityIdx = 0;
  list.forEach((p) => {
    const available = !_settingsApiProfileIsUnavailable(p);
    const idx = available ? priorityIdx++ : null;
    const row = document.createElement('div');
    const isDefault = idx === 0;
    row.className = 'entry-row' + (isDefault ? ' is-default' : '');
    row.dataset.profileId = p.id;

    const rank = document.createElement('div');
    rank.className = 'entry-rank';
    rank.textContent = !available ? t('new_chat.model_picker.unavailable')
      : isDefault ? t('settings.video.active_tag') : `#${idx + 1}`;
    row.appendChild(rank);

    const main = document.createElement('div');
    main.className = 'entry-main';
    const primary = document.createElement('div');
    primary.className = 'entry-primary';
    const isOrkasApi = p.provider === _ORKAS_API_PROVIDER_ID;
    const providerLabel = isOrkasApi
      ? _settingsOrkasServiceLabel('Video')
      : _videoProviderLabel(p.provider, p.model);
    primary.innerHTML = `
      <span class="entry-provider">${escapeHtml(providerLabel)}</span>
      <span class="entry-sep">·</span>
      <span class="entry-account-chip">@ ${escapeHtml(isOrkasApi ? 'Orkas' : (p.label || 'default'))}</span>
      ${p.apiKeyMasked ? `<span class="account-mask">${escapeHtml(p.apiKeyMasked)}</span>` : ''}
    `;
    main.appendChild(primary);
    if (isOrkasApi) {
      const model = document.createElement('div');
      model.className = 'entry-included-models entry-media-model';
      model.textContent = 'Seedance 2.0/2.5';
      main.appendChild(model);
    }
    if (!available) {
      const reason = document.createElement('div');
      reason.className = 'form-hint';
      reason.textContent = t('settings.video.provider_unavailable');
      main.appendChild(reason);
    }
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'entry-actions';
    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.textContent = t('settings.delete');
    delBtn.addEventListener('click', async () => {
      const ok = await uiConfirm(t('settings.video.confirm_delete', { provider: _videoProviderLabel(p.provider, p.model) }));
      if (!ok) return;
      const res = await window.orkas.invoke('videoAuth.remove', { id: p.id });
      if (res && res.ok) {
        await _settingsVideoProfilesChanged();
        _settingsRenderVideoEntries();
      }
    });
    actions.appendChild(delBtn);
    row.appendChild(actions);

    if (available) _settingsAttachReorderDnd(row, {
      kind: 'video',
      id: p.id,
      getIds: () => _settingsVisibleApiProfiles(_settingsState.videoProfiles)
        .filter(profile => !_settingsApiProfileIsUnavailable(profile)).map((x) => x.id),
      ipcName: 'videoAuth.reorder',
      onSuccess: async () => {
        await _settingsVideoProfilesChanged();
        _settingsRenderVideoEntries();
      },
    });

    container.appendChild(row);
  });
}

// ── Text-to-speech API key section ─────────────────────────────────────────

async function _settingsRefreshTtsProfiles() {
  const res = await window.orkas.invoke('ttsAuth.list');
  if (!res || !res.ok) return;
  _settingsState.ttsPresets = Array.isArray(res.presets) ? res.presets : [];
  _settingsState.ttsProfiles = Array.isArray(res.profiles) ? res.profiles : [];
  _settingsRenderOrkasApiCard();
  const providerEl = document.getElementById('settings-tts-provider');
  if (providerEl && !_settingsState.ttsProviderSel) {
    _settingsState.ttsProviderSel = _aiSelectMount(providerEl, { placeholder: t('settings.tts.pick_provider') });
    _settingsState.ttsProviderSel.onChange((id) => {
      _settingsTtsPrefillProvider(id);
      _settingsTtsApplyProviderFields(id);
      _settingsSetStatus('settings-tts-status', '', '');
    });
  }
  if (_settingsState.ttsProviderSel) {
    const prev = _settingsState.ttsProviderSel.getValue();
    _settingsState.ttsProviderSel.setOptions(
      (_settingsState.ttsPresets || []).map((p) => ({ value: p.id, label: p.label, hint: p.docs })),
      { value: prev || '', placeholder: t('settings.tts.pick_provider') },
    );
    _settingsTtsApplyProviderFields(_settingsState.ttsProviderSel.getValue());
  }
  const addBtn = document.getElementById('settings-tts-add-btn');
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', _settingsClickAddTts);
  }
  _settingsRenderTtsEntries();
}

function _settingsTtsPreset(providerId) {
  return (_settingsState.ttsPresets || []).find((p) => p.id === providerId);
}

function _ttsProviderLabel(id) {
  if (id === _ORKAS_API_PROVIDER_ID || id === 'orkas-voice') return _settingsOrkasServiceLabel('Voice');
  const hit = (_settingsState.ttsPresets || []).find((p) => p.id === id);
  return hit ? hit.label : (id || 'custom');
}

function _settingsTtsPrefillProvider(providerId) {
  const preset = _settingsTtsPreset(providerId);
  const baseInput = document.getElementById('settings-tts-base-input');
  const modelInput = document.getElementById('settings-tts-model-input');
  const voiceInput = document.getElementById('settings-tts-voice-input');
  const resInput = document.getElementById('settings-tts-doubao-resource');
  if (baseInput) baseInput.value = preset?.baseUrl || '';
  if (modelInput) modelInput.value = preset?.defaultModel || '';
  const modelEl = document.getElementById('settings-tts-model-select');
  if (modelEl && !_settingsState.ttsModelSel) {
    _settingsState.ttsModelSel = _aiSelectMount(modelEl, { placeholder: t('settings.tts.model') });
    _settingsState.ttsModelSel.onChange((model) => {
      if (modelInput) modelInput.value = model;
      const current = _settingsTtsPreset(_settingsState.ttsProviderSel?.getValue());
      const entry = current?.models?.find((item) => item.id === model);
      const voice = document.getElementById('settings-tts-voice-input');
      if (voice) { voice.value = ''; voice.placeholder = entry?.defaultVoice || t('settings.tts.voice'); }
    });
  }
  _settingsState.ttsModelSel?.setOptions((preset?.models || []).map((entry) => ({ value: entry.id, label: entry.name })),
    { value: preset?.defaultModel || '', placeholder: t('settings.tts.model') });
  if (voiceInput) {
    voiceInput.value = '';
    voiceInput.placeholder = preset?.defaultVoice || t('settings.tts.voice');
  }
  const workspaceInput = document.getElementById('settings-tts-workspace-input');
  if (workspaceInput) workspaceInput.value = '';
  if (resInput) resInput.value = preset?.defaultResourceId || '';
}

function _settingsTtsSetRowHidden(selector, hidden) {
  document.querySelectorAll(selector).forEach((el) => {
    el.hidden = !!hidden;
    el.style.display = hidden ? 'none' : '';
    el.setAttribute('aria-hidden', hidden ? 'true' : 'false');
  });
}

function _settingsTtsApplyProviderFields(providerId) {
  const preset = _settingsTtsPreset(providerId);
  const isCustom = providerId === 'custom';
  const needsVoice = !!providerId;
  _settingsTtsSetRowHidden('#settings-tts-key-row', false);
  _settingsTtsSetRowHidden('.tts-row-base, .tts-row-model', !isCustom);
  _settingsTtsSetRowHidden('.tts-row-model-select', !preset?.models?.length);
  _settingsTtsSetRowHidden('#settings-tts-workspace-row', providerId !== 'aliyun');
  _settingsTtsSetRowHidden('.tts-row-voice', !needsVoice);
  _settingsTtsSetRowHidden('.tts-row-doubao-res', true);
}

function _settingsTtsAddFailure(errorLike) {
  const errorCode = String(errorLike?.code || '').trim();
  const storageFull = errorCode === 'ENOSPC';
  return {
    message: storageFull ? t('settings.storage_full') : t('settings.tts.add_failed'),
    errorCode: errorCode || 'unknown',
    errorType: storageFull ? 'storage' : 'operation',
  };
}

async function _settingsClickAddTts() {
  const provider = _settingsState.ttsProviderSel?.getValue() || '';
  if (!provider) { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_provider_needed')); return; }
  const preset = _settingsTtsPreset(provider);
  const apiKey = (document.getElementById('settings-tts-key-input')?.value || '').trim();
  const voice = (document.getElementById('settings-tts-voice-input')?.value || '').trim();
  if (!apiKey) { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_key_needed')); return; }

  let payload;
  if (provider === 'doubao') {
    // Doubao V3: only the API key is required; voice (speaker) + resource id
    // default server-side (the user overrides them for their activated voice).
    const resourceId = (document.getElementById('settings-tts-doubao-resource')?.value || '').trim();
    payload = { provider, apiKey, voice: voice || (preset?.defaultVoice || ''), resourceId };
  } else {
    // Model-specific defaults also cover clone-only models without a public voice.
    const baseUrl = (document.getElementById('settings-tts-base-input')?.value || '').trim() || (preset?.baseUrl || '');
    const model = (preset?.models?.length ? _settingsState.ttsModelSel?.getValue() : '')
      || (document.getElementById('settings-tts-model-input')?.value || '').trim() || (preset?.defaultModel || '');
    const modelPreset = preset?.models?.find((entry) => entry.id === model);
    const finalVoice = voice || (modelPreset ? modelPreset.defaultVoice || '' : preset?.defaultVoice || '');
    if (!baseUrl && provider !== 'aliyun') { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_base_needed')); return; }
    if (!model) { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_model_needed')); return; }
    // Voice is required when the provider has no default to fall back on
    // (ElevenLabs / custom have none; OpenAI defaults to alloy).
    if (!finalVoice) { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_voice_needed')); return; }
    payload = { provider, baseUrl, model, apiKey, voice: finalVoice,
      ...(provider === 'aliyun' ? { workspaceId: document.getElementById('settings-tts-workspace-input')?.value?.trim() || '' } : {}) };
  }

  _settingsSetStatus('settings-tts-status', 'busy', t('settings.tts.adding'));
  try {
    const res = await window.orkas.invoke('ttsAuth.add', payload);
    if (!res || !res.ok) {
      const failure = _settingsTtsAddFailure(res);
      _settingsSetStatus('settings-tts-status', 'error', failure.message);
      return;
    }
    const keyInput = document.getElementById('settings-tts-key-input');
    if (keyInput) keyInput.value = '';
    _settingsSetStatus('settings-tts-status', 'ok', t('settings.tts.add_ok'));
    _settingsCloseAddModal();
    await _settingsRefreshTtsProfiles();
  } catch (err) {
    const failure = _settingsTtsAddFailure(err);
    _settingsSetStatus('settings-tts-status', 'error', failure.message);
    _settingsLog.warn('add TTS provider failed', {
      error_type: failure.errorType,
      error_code: failure.errorCode,
    });
  }
}

function _settingsRenderTtsEntries() {
  const container = document.getElementById('settings-tts-entries');
  if (!container) return;
  container.innerHTML = '';
  const list = _settingsVisibleApiProfiles(_settingsState.ttsProfiles);
  if (!list.length) {
    container.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.tts.empty'))}</div>`;
    return;
  }
  list.forEach((p, idx) => {
    const row = document.createElement('div');
    row.className = 'entry-row' + (idx === 0 ? ' is-default' : '');
    row.dataset.profileId = p.id;

    const rank = document.createElement('div');
    rank.className = 'entry-rank';
    rank.textContent = idx === 0 ? t('settings.tts.active_tag') : `#${idx + 1}`;
    row.appendChild(rank);

    const main = document.createElement('div');
    main.className = 'entry-main';
    const primary = document.createElement('div');
    primary.className = 'entry-primary';
    const isOrkasApi = p.provider === _ORKAS_API_PROVIDER_ID;
    const detail = isOrkasApi
      ? ''
      : (p.provider === 'doubao' ? (p.resourceId || '') : (p.model || ''));
    const providerLabel = isOrkasApi
      ? _settingsOrkasServiceLabel('Voice')
      : _ttsProviderLabel(p.provider);
    primary.innerHTML = `
      <span class="entry-provider">${escapeHtml(providerLabel)}</span>
      ${detail ? `<span class="entry-sep">·</span><span class="entry-model">${escapeHtml(detail)}</span>` : ''}
      <span class="entry-sep">·</span>
      <span class="entry-account-chip">@ ${escapeHtml(isOrkasApi ? 'Orkas' : (p.label || 'default'))}</span>
      ${p.apiKeyMasked ? `<span class="account-mask">${escapeHtml(p.apiKeyMasked)}</span>` : ''}
    `;
    main.appendChild(primary);
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'entry-actions';
    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.textContent = t('settings.delete');
    delBtn.addEventListener('click', async () => {
      const ok = await uiConfirm(t('settings.tts.confirm_delete', { provider: _ttsProviderLabel(p.provider) }));
      if (!ok) return;
      const res = await window.orkas.invoke('ttsAuth.remove', { id: p.id });
      if (res && res.ok) await _settingsRefreshTtsProfiles();
    });
    actions.appendChild(delBtn);
    row.appendChild(actions);

    _settingsAttachReorderDnd(row, {
      kind: 'tts',
      id: p.id,
      getIds: () => _settingsVisibleApiProfiles(_settingsState.ttsProfiles).map((x) => x.id),
      ipcName: 'ttsAuth.reorder',
      onSuccess: async () => {
        await _settingsRefreshTtsProfiles();
        _settingsRenderTtsEntries();
      },
    });

    container.appendChild(row);
  });
}

function _settingsEmitModelEntriesChanged() {
  try {
    window.dispatchEvent(new CustomEvent('orkas:model-entries-changed', {
      detail: {},
    }));
  } catch (_) { /* renderer may be tearing down */ }
}

function _settingsImageProviderOptions() {
  return Array.isArray(_settingsState.imageProviderOptions) && _settingsState.imageProviderOptions.length
    ? _settingsState.imageProviderOptions
    : _IMAGE_PROVIDER_OPTIONS;
}

function _imageProviderOption(id) {
  return _settingsImageProviderOptions().find((p) => p.id === id) || null;
}

function _settingsSelectedImageOptionId() {
  return _settingsState.imageProviderSel?.getValue()
    || document.getElementById('settings-image-provider')?.dataset?.value
    || '';
}


async function _settingsRefreshOperatorPolicy() {
  const toggle = document.getElementById('settings-operator-toggle');
  const status = document.getElementById('settings-operator-status');
  if (!toggle || !status) return;
  const render = (value) => {
    toggle.checked = !!value.enabled;
    status.textContent = t(`quality.operator.${value.state || 'invalid'}`, { count: value.ruleCount || 0 });
  };
  if (!toggle.dataset.bound) {
    toggle.dataset.bound = '1';
    toggle.addEventListener('change', async () => {
      toggle.disabled = true;
      try { render(await window.orkas.invoke('quality.setOperatorEnabled', { enabled: toggle.checked })); }
      catch (_) { status.textContent = t('quality.operator.invalid'); }
      finally { toggle.disabled = false; }
    });
    document.getElementById('settings-operator-file').addEventListener('click', async () => {
      try { await window.orkas.invoke('quality.openOperatorFile'); }
      catch (_) { status.textContent = t('quality.operator.invalid'); }
    });
    document.getElementById('settings-operator-reload').addEventListener('click', _settingsRefreshOperatorPolicy);
  }
  try { render(await window.orkas.invoke('quality.operatorStatus')); }
  catch (_) { status.textContent = t('quality.operator.invalid'); }
}

function _settingsToggleVideoKeyInput() {
  const input = document.getElementById('settings-video-key-input');
  const option = _videoProviderOption(_settingsSelectedVideoProvider());
  const provider = option?.provider || option?.id;
  const cloud = provider === 'google-cloud';
  const label = document.getElementById('settings-video-key-label');
  const labelKey = cloud ? 'settings.video.service_account' : 'settings.video.api_key';
  if (label) { label.dataset.i18n = labelKey; label.textContent = t(labelKey); }
  if (input) input.placeholder = cloud ? '{"type":"service_account",…}' : '';
  for (const id of ['settings-video-workspace-row', 'settings-video-region-row']) {
    const field = document.getElementById(id);
    if (field) { field.hidden = provider !== 'aliyun'; field.style.display = provider === 'aliyun' ? '' : 'none'; }
  }
}
