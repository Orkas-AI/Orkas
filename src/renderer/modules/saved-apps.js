// "My Apps" — the panel listing user-kept copies of `create_artifact` bundles
// (`<uid>/cloud/saved_apps/<appId>/`, written by `features/saved_apps.ts`).
//
// Apps land here via the chat-bubble artifact card's `⋯` → "Save" or via
// "Save as app" on a generated HTML bundle. Clicking a card opens the saved
// bundle in an in-app floating iframe over `chat-app://saved/...`; the per-card
// `⋯` menu has rename / edit / share or publication actions / delete.
//
// Classic script — no import/export. Global `loadSavedApps` is exposed via
// `window.*`. Loaded after `agents.js` in index.html.

(function () {
  const artifactSecurity = window.OrkasArtifactSecurity;
  if (!artifactSecurity) throw new Error('artifact-security.js must load before saved-apps.js');
  const _appsLog = (typeof createLogger === 'function') ? createLogger('saved-apps') : { warn: () => {}, error: () => {} };
  let _appsCache = null; // last fetched list (for the i18n-change re-render)
  let _appsLocalCache = null;
  let _unavailableAppIds = new Set();
  let _appsLoadGeneration = 0;
  let _appsBuiltinCache = [];
  let _editRequest = null;
  let _appViewerEl = null;
  let _appViewerFrame = null;
  let _appViewerTitle = null;
  let _appViewerKeyHandler = null;

  function _t(key, fallback, vars) {
    try { if (typeof t === 'function') { const v = t(key, vars); if (v && v !== key) return v; } } catch (_) {}
    // Translation missing — interpolate the fallback ourselves so {vars} still resolve.
    if (vars && typeof fallback === 'string') {
      return fallback.replace(/\{(\w+)\}/g, (m, n) => (vars[n] != null ? String(vars[n]) : m));
    }
    return fallback;
  }

  // Raw failures can carry local paths and internals; callers record only the
  // stable failure code, and the user sees only the localized action copy.
  function _fail(message) {
    try { if (typeof uiAlert === 'function') uiAlert(message); } catch (_) {}
  }

  const _SAVED_APP_STABLE_ERROR_CODES = new Set([
    'invalid_response',
    'invalid_title',
    'permission_denied',
    'saved_app_delete_failed',
    'saved_app_edit_failed',
    'saved_app_not_found',
    'saved_app_open_failed',
    'saved_app_rename_failed',
    'saved_app_viewer_failed',
  ]);

  function _savedAppFailureCode(value, fallback) {
    const rawCode = String((value && (value.error_code || value.code)) || '').toLowerCase();
    if (rawCode === 'not_found') return 'saved_app_not_found';
    if (rawCode === 'forbidden') return 'permission_denied';
    if (rawCode === 'bad_input') return 'invalid_response';
    if (_SAVED_APP_STABLE_ERROR_CODES.has(rawCode)) return rawCode;
    const message = String((value && (value.error || value.message)) || value || '').toLowerCase();
    if (/not found|missing (?:its )?html entry/.test(message)) return 'saved_app_not_found';
    if (/outside .*workspace|path traversal|symlink escape|forbidden/.test(message)) return 'permission_denied';
    if (/title required/.test(message)) return 'invalid_title';
    if (/create a conversation|attach .*app source|open.*editing/.test(message)) return 'saved_app_edit_failed';
    if (/rename/.test(message)) return 'saved_app_rename_failed';
    if (/delete/.test(message)) return 'saved_app_delete_failed';
    return _SAVED_APP_STABLE_ERROR_CODES.has(fallback) ? fallback : 'invalid_response';
  }

  function _savedAppFailure(value, fallback, fallbackType = 'operation') {
    const errorCode = _savedAppFailureCode(value, fallback);
    let errorType = fallbackType;
    if (errorCode === 'invalid_response' || errorCode === 'invalid_title') errorType = 'validation';
    else if (errorCode === 'permission_denied') errorType = 'authorization';
    else if (errorCode === 'saved_app_viewer_failed') errorType = 'presentation';
    else if (errorCode === 'saved_app_not_found') errorType = 'operation';
    return { error_type: errorType, error_code: errorCode };
  }

  function _appsLogFailure(action, data) {
    _appsLog.warn('saved app operation failed', { action, ...(data || {}) });
  }


  function _esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function _ensureAppViewer() {
    if (_appViewerEl) return _appViewerEl;
    const closeLabel = _t('chat.preview_close_title', 'Close');
    const root = document.createElement('div');
    root.className = 'saved-app-viewer';
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML = `
      <div class="saved-app-viewer-backdrop"></div>
      <div class="saved-app-viewer-stage">
        <div class="saved-app-viewer-header">
          <span class="saved-app-viewer-title"></span>
          <button data-action-tooltip type="button" class="modal-close-btn saved-app-viewer-close" aria-label="${_esc(closeLabel)}">${typeof window.uiIconHtml === 'function' ? window.uiIconHtml('x', 'modal-close-icon') : '×'}</button>
        </div>
        <iframe class="saved-app-viewer-frame" sandbox="${artifactSecurity.SANDBOX}" referrerpolicy="no-referrer" title=""></iframe>
      </div>
    `;
    document.body.appendChild(root);
    _appViewerEl = root;
    _appViewerFrame = root.querySelector('.saved-app-viewer-frame');
    _appViewerTitle = root.querySelector('.saved-app-viewer-title');
    root.querySelector('.saved-app-viewer-close').addEventListener('click', _closeAppViewer);
    window.addEventListener('i18n-change', () => {
      if (!_appViewerEl) return;
      const btn = _appViewerEl.querySelector('.saved-app-viewer-close');
      const label = _t('chat.preview_close_title', 'Close');
      if (btn) btn.setAttribute('aria-label', label);
    });
    window.addEventListener('message', (ev) => {
      if (!_appViewerFrame || !artifactSecurity.trustedArtifactMessage(ev, _appViewerFrame)) return;
      if (window.OrkasWebAppHost.isManaged(_appViewerFrame)) return;
      const data = ev.data;
      if (String(data.type || '') !== 'open-external') return;
      const url = artifactSecurity.safeExternalHttpUrl(data.url);
      if (url) { try { window.open(url, '_blank', 'noopener'); } catch (_) {} }
    });
    return root;
  }

  function _closeAppViewer() {
    if (!_appViewerEl) return;
    _appViewerEl.classList.remove('is-open');
    _appViewerEl.setAttribute('aria-hidden', 'true');
    if (_appViewerFrame) {
      window.OrkasWebAppHost.release(_appViewerFrame);
      _appViewerFrame.removeAttribute('src');
      _appViewerFrame.setAttribute('title', '');
    }
    if (_appViewerTitle) _appViewerTitle.textContent = '';
    if (_appViewerKeyHandler) {
      document.removeEventListener('keydown', _appViewerKeyHandler);
      _appViewerKeyHandler = null;
    }
    window.OrkasPreviewHost?.close();
  }

  function _openAppViewer(info, title) {
    const root = _ensureAppViewer();
    if (_appViewerTitle) _appViewerTitle.textContent = title || _t('artifact.title', 'Interactive app');
    if (_appViewerFrame) {
      _appViewerFrame.setAttribute('title', title || _t('artifact.title', 'Interactive app'));
      window.OrkasWebAppHost.attach(_appViewerFrame, info);
    }
    root.classList.add('is-open');
    root.setAttribute('aria-hidden', 'false');
    if (!_appViewerKeyHandler) {
      _appViewerKeyHandler = (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape' && _appViewerEl && _appViewerEl.classList.contains('is-open')) _closeAppViewer();
      };
      document.addEventListener('keydown', _appViewerKeyHandler);
    }
  }

  // ── per-card "⋯" row menu (one shared element, like agents.js) ──────────
  let _rowMenuEl = null;
  let _rowMenuAppId = null;
  let _rowMenuAnchor = null;
  // Items for a non-card owner (publication data actions) sharing this menu.
  let _rowMenuCustom = null;

  function _closeRowMenu(restoreFocus = false) {
    const anchor = _rowMenuAnchor;
    if (_rowMenuEl) _rowMenuEl.style.display = 'none';
    anchor?.setAttribute('aria-expanded', 'false');
    for (const el of document.querySelectorAll('.app-card.is-menu-open')) el.classList.remove('is-menu-open');
    _rowMenuAppId = null;
    _rowMenuAnchor = null;
    _rowMenuCustom = null;
    if (restoreFocus === true && anchor?.isConnected) _uiRestoreDialogFocus(anchor, { preventScroll: true });
  }

  function _ensureRowMenuEl() {
    if (_rowMenuEl) return _rowMenuEl;
    const el = document.createElement('div');
    el.className = 'app-row-menu';
    el.setAttribute('role', 'menu');
    el.tabIndex = -1;
    el.style.display = 'none';
    document.body.appendChild(el);
    document.addEventListener('click', (e) => {
      if (el.style.display === 'none') return;
      if (el.contains(e.target)) return;
      if (e.target && e.target.closest && e.target.closest('[data-app-more]')) return;
      _closeRowMenu();
    });
    document.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || el.style.display === 'none') return;
      if (e.key === 'Escape') { e.preventDefault(); _closeRowMenu(true); }
    });
    el.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const items = [...el.querySelectorAll('[role="menuitem"]:not(:disabled)')];
      const current = items.indexOf(document.activeElement);
      let next;
      if (e.key === 'ArrowDown') next = (current + 1) % items.length;
      else if (e.key === 'ArrowUp') next = (current - 1 + items.length) % items.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = items.length - 1;
      else if (e.key === 'Tab') { _closeRowMenu(true); return; }
      else return;
      e.preventDefault();
      items[next]?.focus({ preventScroll: true });
    });
    window.addEventListener('scroll', _closeRowMenu, true);
    window.addEventListener('resize', _closeRowMenu);
    window.addEventListener('i18n-change', _closeRowMenu);
    _rowMenuEl = el;
    return el;
  }

  function _positionRowMenu(el, anchorEl) {
    el.style.display = 'block';
    el.style.left = '-9999px';
    el.style.top = '-9999px';
    const rect = anchorEl.getBoundingClientRect();
    const mr = el.getBoundingClientRect();
    const margin = 8;
    const gap = 4;
    let left = rect.right - mr.width;
    if (left < margin) left = margin;
    if (left + mr.width > window.innerWidth - margin) left = window.innerWidth - mr.width - margin;
    const below = rect.bottom + gap + mr.height <= window.innerHeight - margin;
    const top = below ? rect.bottom + gap : Math.max(margin, rect.top - mr.height - gap);
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }

  function _appendRowMenuItem(el, action, label, danger, disabled, onSelect) {
    const it = document.createElement('button');
    it.type = 'button';
    it.setAttribute('role', 'menuitem');
    it.tabIndex = -1;
    it.className = 'app-row-menu-item' + (danger ? ' is-danger' : '');
    it.dataset.action = action;
    it.textContent = label;
    it.disabled = !!disabled;
    it.addEventListener('click', (e) => { e.stopPropagation(); onSelect(); });
    el.appendChild(it);
  }

  function _renderRowMenuItems(el) {
    el.innerHTML = '';
    if (_rowMenuCustom) {
      for (const item of _rowMenuCustom.items) {
        _appendRowMenuItem(el, item.action, item.label, item.danger, item.disabled, () => {
          if (item.disabled) return;
          _closeRowMenu(true);
          item.onSelect();
        });
      }
      return;
    }
    const app = (_appsCache || []).find(row => row.id === _rowMenuAppId);
    const defs = [
      ['rename', _t('apps.rename', 'Rename'), false],
      ['edit', _t(_editRequest ? 'common.loading' : 'apps.edit', 'Edit'), false],
      ['publish', _t('apps.publish_action', 'Publish'), false],
      ['delete', _t('apps.delete', 'Delete'), true],
    ];
    for (const [action, label, danger] of defs) {
      if (app?.source === 'builtin' && action !== 'edit') continue;
      _appendRowMenuItem(el, action, app?.source === 'builtin' ? _t('apps.edit_copy', 'Edit') : label, danger, action === 'edit' && !!_editRequest, () => {
        const id = _rowMenuAppId;
        _closeRowMenu(true);
        if (!id) return;
        if (action === 'publish') void window.OrkasCommercialEntry?.show();
        else if (action === 'edit') _editApp(id);
        else if (action === 'rename') _renameApp(id);
        else if (action === 'delete') _deleteApp(id);
      });
    }
  }

  function _toggleRowMenu(anchorBtn, appId) {
    const el = _ensureRowMenuEl();
    if (el.style.display !== 'none' && _rowMenuAppId === appId) { _closeRowMenu(true); return; }
    _closeRowMenu();
    _rowMenuAppId = appId;
    _rowMenuAnchor = anchorBtn;
    anchorBtn.setAttribute('aria-expanded', 'true');
    const card = anchorBtn.closest && anchorBtn.closest('.app-card');
    if (card) card.classList.add('is-menu-open');
    _renderRowMenuItems(el);
    _positionRowMenu(el, anchorBtn);
    el.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
  }

  /** Shared three-dot menu for another owner: items are
   *  { action, label, danger?, disabled?, onSelect }. Keyboard, dismissal and
   *  focus restoration match the app-card menu. */
  function _toggleActionMenu(anchorBtn, items) {
    const el = _ensureRowMenuEl();
    if (el.style.display !== 'none' && _rowMenuAnchor === anchorBtn) { _closeRowMenu(true); return; }
    _closeRowMenu();
    _rowMenuCustom = { items: Array.isArray(items) ? items : [] };
    _rowMenuAnchor = anchorBtn;
    anchorBtn.setAttribute('aria-expanded', 'true');
    _renderRowMenuItems(el);
    _positionRowMenu(el, anchorBtn);
    (el.querySelector('[role="menuitem"]:not(:disabled)') || el).focus({ preventScroll: true });
  }
  window.AppActionMenu = { toggle: _toggleActionMenu, close: () => { if (_rowMenuCustom) _closeRowMenu(); } };

  // ── actions ─────────────────────────────────────────────────────────────
  async function _openApp(appId, online = false, selected = (_appsCache || []).find(row => row.id === appId)) {
    if (window.OrkasPreviewWindows) {
      const app = selected;
      const result = await window.OrkasPreviewWindows.open({ kind: 'app', appId, title: app?.title || _t('artifact.title', 'Interactive app') });
      if (!result?.ok) _appsLogFailure('saved_app_open', { error_type: 'presentation', error_code: 'saved_app_viewer_failed' });
      return !!result?.ok;
    }
    let r;
    try {
      r = await window.orkas.invoke('savedApps.openInApp', { appId: String(appId) });
    } catch (err) {
      _appsLogFailure('saved_app_open', _savedAppFailure(err, 'saved_app_open_failed', 'ipc'));
      _fail(_t('apps.open_failed', 'Could not open the app'), err);
      return false;
    }
    if (!r || r.ok === false || !r.url) {
        const failure = _savedAppFailure(r, r && r.ok === false ? 'saved_app_open_failed' : 'invalid_response');
      _appsLogFailure('saved_app_open', failure);
      _fail(_t('apps.open_failed', 'Could not open the app'), { message: (r && r.error) || 'open failed' });
      return false;
    }
    try {
      const app = selected;
      _openAppViewer(r, (app && app.title) || _t('artifact.title', 'Interactive app'));
    } catch (err) {
      _appsLogFailure('saved_app_open', _savedAppFailure(err, 'saved_app_viewer_failed', 'presentation'));
      _fail(_t('apps.open_failed', 'Could not open the app'));
      return false;
    }

    return true;
  }


  // Resolve from the active account on each interaction. Coalesce simultaneous
  // footer labels only; retaining a completed list could reopen a deleted app.
  let _navRead = null;
  async function _appNavTarget(targetId) {
    if (typeof targetId !== 'string' || !targetId.trim() || targetId.length > 160 || /[\u0000-\u001f\u007f]/.test(targetId)) return null;
    const user = currentUserId;
    if (!_navRead || _navRead.user !== user) {
      const read = { user, promise: Promise.resolve(window.orkas.invoke('savedApps.list', { localOnly: true })) };
      _navRead = read;
      void read.promise.finally(() => { if (_navRead === read) _navRead = null; }).catch(() => {});
    }
    const result = await _navRead.promise;
    if (user !== currentUserId || !result || result.ok === false || !Array.isArray(result.apps)) return null;
    const apps = result.apps.concat(Array.isArray(result.builtinApps) ? result.builtinApps : []);
    const target = targetId.trim();
    const byId = apps.find(app => app.id === target);
    if (byId) return byId;
    if (result.unavailableAppIds?.length) return null;
    const matches = apps.filter(app => app.title === target);
    return matches.length === 1 ? matches[0] : null;
  }
  window.loadSavedAppNavTarget = async targetId => {
    const app = await _appNavTarget(targetId);
    return app ? { name: app.title } : null;
  };
  window.openSavedAppById = async targetId => {
    const user = currentUserId;
    const app = await _appNavTarget(targetId);
    return user === currentUserId && app ? _openApp(app.id, false, app) : false;
  };

  // "Edit" — backend creates a fresh conversation with the app's source bundled
  // in as an `app-source.md` attachment; we navigate with an empty draft
  // (mirrors `agents.js::useAgent`'s create-conv-and-go pattern, but doesn't
  // auto-send — the user completes the request and hits Send).
  window.openSavedAppPreview = _openAppViewer;

  function _syncEditState() {
    for (const card of document.querySelectorAll('.app-card')) {
      const busy = _editRequest?.appId === card.dataset.appId;
      card.setAttribute('aria-busy', String(busy));
      let status = card.querySelector('[data-app-edit-status]');
      if (!busy) { status?.remove(); continue; }
      if (!status) {
        status = document.createElement('span');
        status.className = 'app-card-time';
        status.dataset.appEditStatus = '1';
        status.setAttribute('role', 'status');
        card.querySelector('.app-card-meta')?.appendChild(status);
      }
      status.textContent = _t('common.loading', 'Loading…');
    }
    if (_rowMenuAppId && _rowMenuEl) _renderRowMenuItems(_rowMenuEl);
  }

  async function _editApp(appId) {
    if (_editRequest) return;
    const request = { appId: String(appId) };
    _editRequest = request;
    _syncEditState();
    const originView = typeof currentView === 'undefined' ? null : currentView;
    const originCid = typeof currentCid === 'undefined' ? null : currentCid;
    try { await _prepareEditApp(request, originView, originCid); }
    finally {
      if (_editRequest === request) { _editRequest = null; _syncEditState(); }
    }
  }

  async function _prepareEditApp(request, originView, originCid) {
    const appId = request.appId;
    let r;
    try {
      r = await window.orkas.invoke('savedApps.openForEditing', {
        appId: String(appId),
      });
    } catch (err) {
      if (_editRequest !== request) return;
      _appsLogFailure('saved_app_manage', { action: 'edit', ..._savedAppFailure(err, 'saved_app_edit_failed', 'ipc') });
      _fail(_t('apps.edit_failed', 'Could not open an edit conversation'));
      return;
    }
    if (_editRequest !== request) return;
    if (!r || r.ok === false) {
      _appsLogFailure('saved_app_manage', { action: 'edit', ..._savedAppFailure(r, 'saved_app_edit_failed') });
      _fail(_t('apps.edit_failed', 'Could not open an edit conversation'));
      return;
    }
    const conv = r.conversation;
    if (!conv || !conv.conversation_id) {
      _appsLogFailure('saved_app_manage', { action: 'edit', ..._savedAppFailure(r, 'invalid_response') });
      _fail(_t('apps.edit_failed', 'Could not open an edit conversation'));
      return;
    }
    // Add to the sidebar list. Set last_active_at explicitly — backend
    // create response doesn't include the derived field, so timeBucket
    // would otherwise put this brand-new row in the 'older' bucket.
    try {
      if (typeof conversations !== 'undefined' && Array.isArray(conversations)) {
        conv.last_active_at = new Date().toISOString();
        _cacheCreatedConversation(conv);
        if (typeof renderConversationList === 'function') renderConversationList();
      }
    } catch (_) {}
    // Keep a task prepared after navigation in the sidebar, without stealing
    // the user's current view or replacing a draft they have since opened.
    if ((originView !== null && currentView !== originView) || (originCid !== null && currentCid !== originCid)) return;
    // Navigate (skipLoad — the conv is brand new, nothing to fetch).
    _closeRowMenu();
    try { setView('conversation', conv.conversation_id, { skipLoad: true }); } catch (_) {}
    // Clear the draft + refresh the attachment chips so `app-source.md` shows
    // (setView with skipLoad doesn't restore drafts or re-sync attachments).
    try {
      const input = document.getElementById('chat-input');
      if (input) {
        composerSetText(input, '');
        composerSetPlaceholder(input, _t('skills.chat_input_placeholder', 'Describe what to change...'));
        if (typeof autoGrow === 'function') autoGrow(input, 200);
        if (typeof _saveDraft === 'function') _saveDraft(conv.conversation_id);
        setTimeout(() => {
          if (typeof currentCid !== 'undefined' && currentCid !== conv.conversation_id) return;
          try { input.focus(); } catch (_) {}
        }, 0);
      }
      if (typeof _chatAttachRefreshFromServer === 'function') _chatAttachRefreshFromServer(conv.conversation_id);
    } catch (_) {
      _appsLogFailure('saved_app_edit_presentation', {
        error_type: 'presentation',
        error_code: 'saved_app_viewer_failed',
      });
    }
  }

  window.editSavedAppForWeb = _editApp;

  async function _renameApp(appId) {
    const cur = (_appsCache || []).find((a) => a.id === appId);
    let next = null;
    try {
      if (typeof uiPrompt === 'function') next = await uiPrompt(_t('apps.rename_prompt', 'New name:'), (cur && cur.title) || '');
    } catch (_) { next = null; }
    if (next == null) return; // cancelled
    next = String(next).trim();
    if (!next || (cur && next === cur.title)) return;

    let r;
    try {
      r = await window.orkas.invoke('savedApps.rename', { appId: String(appId), title: next });
    } catch (err) {
      _appsLogFailure('saved_app_manage', { action: 'rename', ..._savedAppFailure(err, 'saved_app_rename_failed', 'ipc') });
      _fail(_t('apps.rename_failed', 'Could not rename'), err);
      return;
    }
    if (!r || r.ok === false) {
      _appsLogFailure('saved_app_manage', { action: 'rename', ..._savedAppFailure(r, 'saved_app_rename_failed') });
      _fail(_t('apps.rename_failed', 'Could not rename'), { message: (r && r.error) || 'rename failed' });
      return;
    }

    try { loadSavedApps(true); } catch (_) {
      _appsLogFailure('saved_app_refresh', { error_type: 'presentation', error_code: 'saved_app_viewer_failed' });
    }
  }

  async function _deleteApp(appId) {
    const cur = (_appsCache || []).find((a) => a.id === appId);
    const name = (cur && cur.title) || _t('artifact.title', 'Interactive app');
    const message=_t('apps.delete_data_confirm','Delete "{name}" and its local data? Data cannot be recovered.',{name});
    let ok = false;
    try {
      if (typeof uiConfirmDanger === 'function') {
        ok = await uiConfirmDanger({
          message,
          dangerLabel: _t('apps.delete', 'Delete'),
        });
      } else if (typeof uiConfirm === 'function') {
        ok = await uiConfirm(message);
      } else { ok = true; }
    } catch (_) { ok = false; }
    if (!ok) return;

    let r;
    try {
      r = await window.orkas.invoke('savedApps.delete', { appId: String(appId) });
    } catch (err) {
      _appsLogFailure('saved_app_manage', { action: 'delete', ..._savedAppFailure(err, 'saved_app_delete_failed', 'ipc') });
      _fail(_t('apps.delete_failed', 'Could not delete'), err);
      return;
    }
    if (!r || r.ok === false) {
      _appsLogFailure('saved_app_manage', { action: 'delete', ..._savedAppFailure(r, 'saved_app_delete_failed') });
      _fail(_t('apps.delete_failed', 'Could not delete'), { message: (r && r.error) || 'delete failed' });
      return;
    }

    try { loadSavedApps(true); } catch (_) {
      _appsLogFailure('saved_app_refresh', { error_type: 'presentation', error_code: 'saved_app_viewer_failed' });
    }
  }

  // Short relative formatter for the meta row's "updated" slot.
  // Buckets: <60s → just now; same day → HH:mm; <7d → Nd; else YYYY-MM-DD.
  function _currentLang() {
    try {
      if (typeof getLang === 'function') return getLang();
    } catch (_) {}
    try {
      return document.documentElement.getAttribute('lang') || navigator.language || 'en';
    } catch (_) {
      return 'en';
    }
  }

  function _relativeDays(value) {
    try {
      return new Intl.RelativeTimeFormat(_currentLang(), { numeric: 'auto' }).format(value, 'day');
    } catch (_) {
      return `${Math.abs(value)} days ago`;
    }
  }

  function _formatRelative(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const diffMs = now.getTime() - d.getTime();
    if (diffMs < 60_000) return _t('common.just_now', 'just now');
    if (d.toDateString() === now.toDateString()) {
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
    const days = Math.floor(diffMs / 86_400_000);
    if (days < 7) return _relativeDays(-Math.max(1, days));
    const yyyy = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mo}-${da}`;
  }

  // ── render ──────────────────────────────────────────────────────────────
  const _appTemplates = [
    { id: 'products', icon: 'shopping-cart', tone: 'amber' },
    { id: 'converter', icon: 'refresh', tone: 'blue' },
    { id: 'flashcards', icon: 'book-open', tone: 'green' },
    { id: 'game', icon: 'play', tone: 'violet' },
  ];
  let _createPanel = null;
  let _createDraft = null; // Window-only; never persisted or shared between accounts.

  function _createTemplateId(value) {
    return _appTemplates.some(item => item.id === value) ? value : 'custom';
  }


  async function _createAppTask(prompt, onReady, appType) {
    let stage = 'preflight';
    let started = false;
    try {
      if (!ensureModelConfigured()) { _appsLog.warn('app creation did not start', { error_code: 'model_not_configured' }); return false; }
      stage = 'conversation_create';
      const result = await window.orkas.invoke('conversations.create', {
        title: _autoTitle(prompt), assistance: { kind: 'app_creation', appType },
      });
      const conversation = result && result.ok !== false && result.conversation;
      const cid = conversation && conversation.conversation_id;
      if (!cid) throw new Error('conversation_create_failed');
      conversation.last_active_at = new Date().toISOString();
      _cacheCreatedConversation(conversation);
      renderConversationList();
      onReady();
      setView('conversation', cid, { skipLoad: true });
      _restoreDraft(cid);
      setChatRecipient('conversation', { kind: 'commander' });
      _rememberSentComposerSnapshot(cid, { text: prompt, recipient: { kind: 'commander' }, references: [], attachments: [] });
      stage = 'send';
      await sendInConversation(cid, prompt, { title_text: prompt }, {
        source_view: 'conversation', restoreComposerOnFailure: true,
        onAccepted: () => { started = true; },
      });
      if (!started) throw new Error('send_not_started');
      return true;
    } catch (_) {
      // Once accepted, the task owns its execution errors and retry controls.
      if (!started) {
        _appsLog.warn('app creation did not start', { error_code: stage === 'preflight' ? 'model_not_configured' : stage === 'conversation_create' ? 'conversation_create_failed' : 'send_not_started' });
        await uiAlert(_t('apps.create_failed', 'Could not start app creation. Please try again.'));
      }
      return started;
    }
  }

  function _openCreatePanel(draft = '', selectedTemplate = 'custom') {
    if (_createPanel) return;
    _closeRowMenu();
    const previousFocus = document.activeElement;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay ui-dialog-overlay open apps-create-overlay';
    const label = (key) => _esc(_t(key, key));
    overlay.innerHTML = `
      <div class="modal modal-standard apps-create-panel" role="dialog" aria-modal="true" aria-labelledby="apps-create-title">
        <div class="modal-header">
          <div class="modal-title">
            <h2 id="apps-create-title">${label('apps.create_title')}</h2>
          </div>
        </div>
        <div class="form-row apps-create-idea">
          <label for="apps-create-idea">${label('apps.idea_label')}</label>
          <textarea id="apps-create-idea" rows="4" placeholder="${label('apps.idea_placeholder')}"></textarea>
        </div>
        <div class="apps-create-section">
          <h3>${label('apps.templates_title')}</h3>
        </div>
        <div class="apps-template-grid">
          ${_appTemplates.map((item) => `
            <button type="button" class="apps-template" data-app-template="${item.id}">
              <span class="app-card-icon is-${item.tone}">${uiIconHtml(item.icon)}</span>
              <span class="apps-template-content">
                <strong>${label(`apps.template_${item.id}_title`)}</strong>
                <span>${label(`apps.template_${item.id}_description`)}</span>
              </span>
            </button>
          `).join('')}
        </div>
        <div class="modal-actions apps-create-actions">
          <div class="header-actions">
            <button type="button" class="btn" data-create-cancel>${label('common.cancel')}</button>
            <button type="button" class="btn btn-primary" data-create-submit>${label('apps.create')}</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const idea = overlay.querySelector('#apps-create-idea');
    const createButton = overlay.querySelector('[data-create-submit]');
    const cancelButton = overlay.querySelector('[data-create-cancel]');
    let submitting = false;
    idea.value = draft;
    const updateSubmit = () => { createButton.disabled = submitting || !idea.value.trim(); };
    idea.addEventListener('input', updateSubmit);
    updateSubmit();
    const releaseFocusGuard = _uiKeepDialogFocus(overlay, idea);
    const close = (retainDraft = true) => {
      if (!overlay.isConnected) return;
      _createDraft = retainDraft ? { idea: idea.value, template: selectedTemplate } : null;
      releaseFocusGuard();
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      _createPanel = null;
      _uiRestoreDialogFocus(previousFocus);
    };
    const onKey = (event) => {
      if (event.isComposing || event.keyCode === 229 || !_uiIsTopDialogOverlay(overlay)) return;
      if (_uiTrapDialogTab(overlay, event)) return;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (!submitting) {  close(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('click', async (event) => {
      if (submitting) return;
      if (event.target === overlay || event.target.closest('[data-create-cancel]')) {
         close(); return;
      }
      const template = event.target.closest('[data-app-template]');
      if (template) {
        selectedTemplate = _createTemplateId(template.dataset.appTemplate);

        idea.value = _t(`apps.template_${template.dataset.appTemplate}_prompt`, '');
        updateSubmit();
        idea.focus();
        return;
      }
      if (!event.target.closest('[data-create-submit]') || !idea.value.trim()) return;

      submitting = true;
      updateSubmit();
      cancelButton.disabled = true;
      idea.disabled = true;
      createButton.setAttribute('aria-busy', 'true');
      overlay.querySelectorAll('[data-app-template]').forEach(button => { button.disabled = true; });
      await _createAppTask(idea.value, () => close(false), 'local');
      submitting = false;
      updateSubmit();
      cancelButton.disabled = false;
      idea.disabled = false;
      createButton.removeAttribute('aria-busy');
      overlay.querySelectorAll('[data-app-template]').forEach(button => { button.disabled = false; });
    });
    _createPanel = { close, getDraft: () => idea.value, getTemplate: () => selectedTemplate, isSubmitting: () => submitting };
    idea.focus();
  }

  function _renderApps(apps) {
    const grid = document.getElementById('apps-grid');
    const empty = document.getElementById('apps-empty');
    const warning = document.getElementById('apps-list-warning');
    const countEl = document.getElementById('apps-page-header-count');
    if (!grid) return;
    const focused = document.activeElement;
    const focusedCard = grid.contains(focused) ? focused.closest('.app-card') : null;
    const focusedAppId = focusedCard?.dataset.appId;
    const focusedMore = !!focusedCard && focused.matches('[data-app-more]');
    const focusedDetails = !!focusedCard && focused.matches('[data-app-details]');
    const focusedAction = focusedCard && focused.dataset.appAction;
    const focusedMenuAction = _rowMenuAppId && _rowMenuEl?.contains(focused) ? focused.dataset.action : null;
    let replacementFocus = null;
    let replacementAnchor = null;
    grid.innerHTML = '';
    const validApps = (Array.isArray(apps) ? apps : []).filter(app => {
      if (!app || !app.id) return false;
      return true;
    });
    const custom = validApps.filter(app => app.source !== 'builtin');
    const platform = validApps.filter(app => app.source === 'builtin');
    // Preserve each owning pool's existing order.
    const list = custom.concat(platform);
    const partial = _unavailableAppIds.size > 0;
    if (warning) {
      warning.hidden = !partial;
      const message = partial ? _t('apps.list_partial', 'Some apps could not be loaded.') : '';
      if (warning.textContent !== message) warning.textContent = message;
    }
    if (empty) empty.style.display = list.length || partial ? 'none' : '';
    if (countEl) countEl.textContent = list.length && !partial ? String(list.length) : '';
    grid.classList.add('is-sectioned');
    const sections = new Map();
    for (const [source, label, rows] of [
      ['custom', _t('apps.custom_group', 'Custom'), custom],
      ['builtin', _t('apps.platform_group', 'Platform'), platform],
    ]) {
      if (!rows.length) continue;
      const section = document.createElement('section');
      section.className = 'skills-source-section';
      section.dataset.appSource = source;
      section.setAttribute('aria-label',label);
      const heading = document.createElement('div');
      heading.className = 'skills-source-section-head';
      const title = document.createElement('span'); title.textContent = label;
      const count = document.createElement('span'); count.className = 'skills-source-section-count'; count.textContent = String(rows.length);
      heading.append(title, count);
      const cards = document.createElement('div'); cards.className = 'skills-source-section-grid';
      section.append(heading, cards); grid.appendChild(section); sections.set(source, cards);
    }

    const moreSvg = (typeof uiIconHtml === 'function')
      ? uiIconHtml('more-horizontal', 'ui-icon app-card-more-icon')
      : '';

    for (const a of list) {
      if (!a || !a.id) continue;
      const title = (a.source === 'builtin' && a.titleKey ? _t(a.titleKey,a.title) : a.title) || _t('artifact.title', 'Interactive app');
      const card = document.createElement('div');
      card.className = 'app-card';
      card.dataset.appId = a.id;
      card.setAttribute('role', 'button');
      card.tabIndex = 0;
      card.setAttribute('aria-label', `${title} · ${a.local === false
        ? _t('apps.publish_visit', 'Visit online') : _t('apps.open_hint', 'Open in Orkas')}`);

      // Identity-based decoration stays stable across renames and sorting.
      const tones = ['violet', 'blue', 'green', 'amber', 'rose'];
      let hash = 0;
      for (const char of String(a.id)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
      const icon = document.createElement('span');
      icon.className = `app-card-icon is-${tones[hash % tones.length]}`;
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = uiIconHtml(a.source === 'builtin' ? a.icon || 'layout-grid' : 'layout-grid');
      const header = document.createElement('div');
      header.className = 'app-card-header';
      header.appendChild(icon);

      const titleBlock = document.createElement('div');
      titleBlock.className = 'app-card-title-block';

      const name = document.createElement('div');
      name.className = 'app-card-name';
      name.textContent = title;
      titleBlock.appendChild(name);
      let details = null;
      let actions = null;
      if (a.source !== 'builtin' && a.local !== false) {
        actions = document.createElement('div');
        actions.className = 'app-card-actions';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-sm app-card-action';
        button.dataset.appAction = 'publish';
        button.textContent = _t('apps.publish_action', 'Publish');
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          _closeRowMenu();
          void window.OrkasCommercialEntry?.show();
        });
        actions.appendChild(button);
      }


      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'app-card-more';
      more.dataset.appMore = '1';
      more.innerHTML = moreSvg || '<span aria-hidden="true">...</span>';
      more.setAttribute('data-action-tooltip', '');
      more.setAttribute('data-i18n-aria-label', 'common.more');
      more.setAttribute('aria-label', _t('common.more', 'More'));
      more.setAttribute('aria-haspopup', 'menu');
      more.setAttribute('aria-expanded', 'false');

      header.appendChild(more);
      header.appendChild(titleBlock);
      card.appendChild(header);

      const meta = document.createElement('div');
      meta.className = 'app-card-meta';
      if (a.source === 'builtin' && a.description) {
        const description = document.createElement('span');
        description.textContent = a.descriptionKey ? _t(a.descriptionKey,a.description) : a.description; meta.appendChild(description);
      }
      const updated = _formatRelative(a.savedAt);
      if (updated) {
        const u = document.createElement('span');
        u.className = 'app-card-time';
        u.textContent = _t('apps.saved_at_hint', 'Saved {time}', { time: updated });
        meta.appendChild(u);
      }
      const footer = document.createElement('div');
      footer.className = 'app-card-footer';
      footer.appendChild(meta);
      if (actions) footer.appendChild(actions);
      card.appendChild(footer);

      card.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-app-more]')) {
          e.stopPropagation();
          _toggleRowMenu(more, a.id);
          return;
        }
        _openApp(a.id);
      });
      card.addEventListener('keydown', (e) => {
        if (e.target && e.target.closest && e.target.closest('button')) return;
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          _openApp(a.id);
        }
      });
      sections.get(a.source === 'builtin' ? 'builtin' : 'custom').appendChild(card);
      if (a.id === focusedAppId) replacementFocus = focusedMore ? more : focusedDetails && details ? details
        : (focusedAction && card.querySelector(`[data-app-action="${focusedAction}"]`)) || card;
      if (a.id === _rowMenuAppId) replacementAnchor = more;
    }
    _syncEditState();
    if (replacementFocus) _uiRestoreDialogFocus(replacementFocus, { preventScroll: true });
    if (_rowMenuAppId) {
      if (replacementAnchor) {
        _rowMenuAnchor = replacementAnchor;
        replacementAnchor.setAttribute('aria-expanded', 'true');
        replacementAnchor.closest('.app-card').classList.add('is-menu-open');
        _renderRowMenuItems(_rowMenuEl);
        _positionRowMenu(_rowMenuEl, replacementAnchor);
        if (focusedMenuAction) {
          const replacement = [..._rowMenuEl.children].find(item => item.dataset.action === focusedMenuAction)
            || _rowMenuEl.querySelector('[role="menuitem"]') || replacementAnchor;
          replacement.focus({ preventScroll: true });
        }
      } else _closeRowMenu();
    }
    if ((focusedAppId && !replacementFocus) || (focusedMenuAction && !replacementAnchor)) {
      document.getElementById('apps-create-btn')?.focus({ preventScroll: true });
    }
  }


  function repaintSavedApps() {
    if (!_appsLocalCache) return;
    _appsCache = _appsLocalCache.concat(_appsBuiltinCache).filter(app => !_unavailableAppIds.has(app.id));
    _renderApps(_appsCache);
  }

  async function loadSavedApps(_force, options) {
    const request=++_appsLoadGeneration;
    if (options?.reset) {
      _editRequest = null;
      _appsBuiltinCache = [];
      _createPanel?.close(false);
      _createDraft = null;
      _appsCache = null;
      _appsLocalCache = null;
      _unavailableAppIds = new Set();
      _closeRowMenu();
      _renderApps([]);
    }
    const createButton = document.getElementById('apps-create-btn');
    if (createButton) createButton.onclick = () => {
      if (_createPanel) return;
      _openCreatePanel(_createDraft?.idea ?? '', _createDraft?.template ?? 'custom');
    };
    // Read local app inventory without publication revalidation.
    try {
      const r = await window.orkas.invoke('savedApps.list', { localOnly: true });
      if(request!==_appsLoadGeneration)return;
      if (!r || r.ok === false || !Array.isArray(r.apps)) throw new Error('saved_app_list_failed');
      _appsLocalCache = r.apps;
      _appsBuiltinCache = Array.isArray(r.builtinApps) ? r.builtinApps : [];
      _unavailableAppIds = new Set(Array.isArray(r.unavailableAppIds) ? r.unavailableAppIds : []);
      return repaintSavedApps();
    } catch (_) {
      if(request!==_appsLoadGeneration)return;
      _appsLog.warn('savedApps.list failed', { error_code: 'saved_app_list_failed' });
      _appsCache = _appsCache || [];
    }
    _renderApps(_appsCache);
  }

  window.addEventListener('i18n-change', () => {
    _closeRowMenu();
    if (_appsCache) _renderApps(_appsCache);
    if (_createPanel && !_createPanel.isSubmitting()) {
      const selectedTemplate = _createPanel.getTemplate();
      const draft = _createPanel.getDraft();
      _createPanel.close();
      _openCreatePanel(draft, selectedTemplate);
    }
  });

  window.loadSavedApps = loadSavedApps;
  window.repaintSavedApps = repaintSavedApps;
})();
