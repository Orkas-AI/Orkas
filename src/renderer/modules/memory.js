// Memory detail page + import/export flows.
//
// A view over the main-process `features/memory.ts` (channels in
// `ipc/memory.ts`): cross-session memory surfaced in Settings. The
// page shows "about you" entries (newest first, with author and edit time)
// and each existing Agent's experience and earlier notes.
//
// Limits live in the backend and travel in each list response
// (`entryCharLimit`, `usage`) — never hardcoded here. Entries are plain text.

const _MEM_IPC_CHANNELS = new Set([
  'memory.list',
  'memory.add',
  'memory.replace',
  'memory.remove',
  'memory.experience.list',
  'memory.experience.clear',
  'memory.exportInfo',
  'memory.reveal',
  'memory.importParse',
]);
const _memLog = (typeof createLogger === 'function')
  ? createLogger('memory')
  : { info() {}, warn() {} };

// Last list result per scope-key: { entries, items, usage, entryCharLimit }.
let _memData = {};
// Each Agent's experience: [{ agentId, name, content, legacy:[text] }].
let _memExperience = [];
let _memExperienceFailed = false;
let _memActiveTab = 'about';
let _memContentObserver;
// Inline editor state: at most one entry editable at a time.
//   { target /* scope-key */, mode:'edit'|'add', id?, oldText? } — null when closed.
let _memEditor = null;

function _memIc(name, className) {
  return (typeof uiIconHtml === 'function') ? uiIconHtml(name, className) : '';
}

function _memToast(msg, variant) {
  try {
    if (typeof uiToast === 'function') uiToast(msg, { variant: variant || 'info' });
  } catch (_) { /* presentation must not change a completed memory result */ }
}

function _memLogSafe(level, message, data) {
  try {
    if (_memLog && typeof _memLog[level] === 'function') _memLog[level](message, data || {});
  } catch (_) { /* diagnostics must not alter the operation result */ }
}

// The page edits only "about you"; the old shared facts are part of it.
function _memTarget(_target) {
  return 'user';
}

function _memChannel(channel) {
  return _MEM_IPC_CHANNELS.has(channel) ? channel : 'unknown';
}

function _memFailureDetails(result) {
  if (result && result.__memory_error_type && result.__memory_error_code) {
    return {
      error_type: result.__memory_error_type,
      error_code: result.__memory_error_code,
    };
  }
  const message = String((result && result.error) || '').trim().toLowerCase();
  if (message.startsWith('blocked:')) {
    return { error_type: 'validation', error_code: 'memory_content_blocked' };
  }
  if (message.includes('empty content')) {
    return { error_type: 'validation', error_code: 'memory_content_empty' };
  }
  if (message.startsWith('memory full')) {
    return { error_type: 'validation', error_code: 'memory_full' };
  }
  if (message.includes('old_text is required')) {
    return { error_type: 'validation', error_code: 'memory_entry_selector_missing' };
  }
  if (message.includes('old_text not found')) {
    return { error_type: 'validation', error_code: 'memory_entry_not_found' };
  }
  if (message.includes('old_text is ambiguous')) {
    return { error_type: 'validation', error_code: 'memory_entry_ambiguous' };
  }
  if (message.includes('ipc bridge unavailable')) {
    return { error_type: 'ipc', error_code: 'memory_ipc_unavailable' };
  }
  if (message.includes('no response')) {
    return { error_type: 'ipc', error_code: 'memory_ipc_no_response' };
  }
  return { error_type: 'runtime', error_code: 'memory_operation_failed' };
}

async function _memInvoke(channel, payload) {
  if (!window.orkas || typeof window.orkas.invoke !== 'function') {
    const failure = {
      ok: false,
      error: 'ipc bridge unavailable',
      __memory_error_type: 'ipc',
      __memory_error_code: 'memory_ipc_unavailable',
    };
    _memLogSafe('warn', 'memory IPC unavailable', {
      channel: _memChannel(channel),
      error_code: failure.__memory_error_code,
    });
    return failure;
  }

  try {
    const res = await window.orkas.invoke(channel, payload || {});
    const failure = res || {
      ok: false,
      error: 'no response',
      __memory_error_type: 'ipc',
      __memory_error_code: 'memory_ipc_no_response',
    };
    if (failure.ok === false) {
      const details = _memFailureDetails(failure);
      _memLogSafe('warn', 'memory operation rejected', {
        channel: _memChannel(channel),
        error_type: details.error_type,
        error_code: details.error_code,
      });
    }
    return failure;
  } catch (err) {
    const failure = {
      ok: false,
      error: (err && err.message) || String(err),
      __memory_error_type: 'ipc',
      __memory_error_code: 'memory_ipc_invoke_failed',
    };
    _memLogSafe('warn', 'memory IPC failed', {
      channel: _memChannel(channel),
      error_type: 'ipc',
      error_code: failure.__memory_error_code,
    });
    return failure;
  }
}

// ── Scope plumbing ───────────────────────────────────────────────────────────

// A scope-key → the IPC payload the backend expects. The page has one store.
function _memParseScope(_key) {
  return { target: 'user' };
}

function _memScopePayload(key, extra) {
  return Object.assign({}, _memParseScope(key), extra || {});
}

const _MEM_EMPTY_DATA = { entries: [], items: [], usage: { current: 0, limit: 0 }, entryCharLimit: 0 };

// ── Data load ──────────────────────────────────────────────────────────────

async function _memLoad() {
  const [listRes, experienceRes] = await Promise.all([
    _memInvoke('memory.list', _memParseScope('user')),
    _memInvoke('memory.experience.list', {}),
  ]);
  _memData = { user: (listRes && listRes.ok) ? listRes : _MEM_EMPTY_DATA };
  _memExperienceFailed = !(experienceRes.ok && Array.isArray(experienceRes.agents));
  _memExperience = _memExperienceFailed ? [] : experienceRes.agents;
}

async function _memReveal(target) {
  const result = await _memInvoke(
    'memory.reveal',
    _memParseScope(target),
  );
  return result;
}

// ── Page render ──────────────────────────────────────────────────────────────

async function renderMemoryPage() {
  const host = document.getElementById('memory-page');
  if (!host) return;
  await _memLoad();
  _memRenderInto(host);
}

function _memItems(data) {
  if (Array.isArray(data.items) && data.items.length) return data.items;
  return (data.entries || []).map((text) => ({ id: '', text, updatedAt: 0 }));
}

function _memRenderInto(host) {
  const data = _memData.user || _MEM_EMPTY_DATA;
  const total = _memItems(data).length;
  const experience = t('memory.section_experience');
  const renderTab = (tab, label, count = '') => {
    const selected = _memActiveTab === tab;
    return `<button type="button" class="memory-view-tab" role="tab" id="memory-tab-${tab}" data-mem-tab="${tab}" aria-controls="memory-panel-${tab}" aria-selected="${selected}" tabindex="${selected ? 0 : -1}">${escapeHtml(label)}${count}</button>`;
  };

  host.innerHTML = `
    <div class="memory-detail-header">
      <div class="memory-detail-title-row">
        <button type="button" class="btn btn-sm memory-back-btn" data-mem-action="back">${escapeHtml(t('common.back'))}</button>
        <div class="memory-detail-main">
          <div class="memory-detail-name-row">
            <h1 class="memory-detail-title">${escapeHtml(t('memory.title'))}</h1>
            <span class="memory-detail-count">${t('memory.count', { n: total })}</span>
          </div>
          <p class="memory-detail-desc">${escapeHtml(t('memory.page_desc'))}</p>
        </div>
        <div class="memory-detail-actions">
          <button type="button" class="btn btn-sm" data-mem-action="open-export">${_memIc('external')}<span>${escapeHtml(t('memory.export'))}</span></button>
          <button type="button" class="btn btn-sm btn-primary" data-mem-action="open-import">${_memIc('plus')}<span>${escapeHtml(t('memory.import'))}</span></button>
        </div>
      </div>
    </div>

    <div class="memory-scroll o-scroll">
      <div class="memory-col">
        <div class="memory-tabs" role="tablist" aria-label="${escapeHtml(t('memory.title'))}">
          ${renderTab('about', t('memory.section_about'), `<span class="memory-tab-count" aria-hidden="true">${total}</span>`)}
          ${renderTab('experience', experience)}
        </div>
        <section id="memory-panel-about" role="tabpanel" aria-labelledby="memory-tab-about" data-mem-panel="about" ${_memActiveTab === 'about' ? '' : 'hidden'}>
          ${_memRenderAbout(data)}
        </section>
        <section id="memory-panel-experience" role="tabpanel" aria-labelledby="memory-tab-experience" tabindex="0" data-mem-panel="experience" ${_memActiveTab === 'experience' ? '' : 'hidden'}>
          ${_memRenderExperience()}
        </section>
      </div>
    </div>
  `;

  if (typeof window.hydrateUiIcons === 'function') window.hydrateUiIcons(host);
  _memBindPage(host);
}

function _memAuthorLabel(author) {
  if (author === 'commander') return t('chat.recipient_commander');
  return t(`memory.author_${author}`);
}

function _memMetaLine(item) {
  const when = item.updatedAt ? formatTime(new Date(item.updatedAt).toISOString()) : '';
  const parts = [item.author ? _memAuthorLabel(item.author) : '', when].filter(Boolean);
  return parts.length ? `<span class="memory-entry-meta muted">${escapeHtml(parts.join(' · '))}</span>` : '';
}

// Keep the reading area above a single row of actions in both states.
function _memRenderContent(text, key, meta, actions) {
  const id = `memory-content-${escapeHtml(key)}`;
  return `
    <div class="memory-note">
      <div class="memory-entry-content" id="${id}"><div class="memory-entry-text">${escapeHtml(text)}</div></div>
      <div class="memory-entry-foot">
        <button type="button" class="settings-link-btn memory-entry-toggle" data-mem-disclosure="${escapeHtml(key)}" aria-expanded="false" aria-controls="${id}" hidden>
          <span class="memory-expand-label">${escapeHtml(t('memory.expand_content'))}</span>
          <span class="memory-collapse-label">${escapeHtml(t('memory.collapse_content'))}</span>
          ${_memIc('chevron-down')}
        </button>
        ${meta}
        <span class="memory-flex"></span>
        ${actions}
      </div>
    </div>
  `;
}

function _memRenderAbout(data) {
  const target = 'user';
  const items = _memItems(data);
  const usage = data.usage || { current: 0, limit: 0 };
  const rows = [];

  // "Add" inline editor at the top of the section when adding here.
  if (_memEditor && _memEditor.target === target && _memEditor.mode === 'add') {
    rows.push(_memRenderEditor(target, ''));
  }
  items.forEach((item, idx) => {
    const editing = _memEditor && _memEditor.target === target
      && _memEditor.mode === 'edit' && _memEditor.oldText === item.text;
    rows.push(editing ? _memRenderEditor(target, item.text) : _memRenderEntry(target, item, idx));
  });
  if (!rows.length) {
    rows.push(`<div class="memory-empty muted">${escapeHtml(t('memory.section_empty'))}</div>`);
  }
  return `
    <div class="memory-section">
      <div class="memory-section-head">
        <p class="memory-section-sub">${escapeHtml(t('memory.section_about_sub'))}</p>
        <button type="button" class="btn btn-sm" data-mem-action="add" data-mem-target="${escapeHtml(target)}">${_memIc('plus')}${escapeHtml(t('memory.add_entry'))}</button>
      </div>
      ${usage.full ? `<p class="memory-section-sub is-warn" role="status">${escapeHtml(t('memory.full_notice'))}</p>` : ''}
      <div class="settings-sheet memory-list">${rows.join('')}</div>
    </div>
  `;
}

function _memRenderEntry(target, item, idx) {
  const actions = `
    <button data-action-tooltip type="button" class="memory-icon-btn" data-mem-action="edit" data-mem-target="${escapeHtml(target)}" data-mem-idx="${idx}" aria-label="${escapeHtml(t('memory.edit'))}">${_memIc('edit-pencil')}</button>
    <button data-action-tooltip type="button" class="memory-icon-btn is-muted" data-mem-action="delete" data-mem-target="${escapeHtml(target)}" data-mem-idx="${idx}" aria-label="${escapeHtml(t('memory.delete'))}">${_memIc('trash')}</button>
  `;
  return `
    <article class="memory-entry">
      ${_memRenderContent(item.text, `about-${item.id || idx}`, _memMetaLine(item), actions)}
    </article>
  `;
}

// Each existing Agent gets one row, including its earlier per-Agent notes.
function _memRenderExperience() {
  const rows = _memExperience.map((row, agentIdx) => {
    const name = row.agentId === 'commander' ? t('chat.recipient_commander') : (row.name || row.agentId);
    const clear = `<button type="button" class="btn btn-sm" data-mem-action="clear-experience" data-mem-agent-idx="${agentIdx}">${escapeHtml(t('memory.experience_clear'))}</button>`;
    const legacy = (row.legacy || []).map((text, idx) => {
      const meta = `<span class="memory-entry-meta muted">${escapeHtml(t('memory.legacy_label'))}</span>`;
      const remove = `<button data-action-tooltip type="button" class="memory-icon-btn is-muted" data-mem-action="delete-legacy" data-mem-agent-idx="${agentIdx}" data-mem-idx="${idx}" aria-label="${escapeHtml(t('memory.delete'))}">${_memIc('trash')}</button>`;
      return `
        <div class="memory-experience-legacy">
          ${_memRenderContent(text, `legacy-${row.agentId}-${idx}`, meta, remove)}
        </div>
      `;
    }).join('');
    return `
      <article class="memory-entry">
        <h2 class="memory-entry-name">${escapeHtml(name)}</h2>
        ${row.content ? _memRenderContent(row.content, `experience-${row.agentId}`, '', clear) : ''}
        ${legacy}
      </article>
    `;
  });
  if (!rows.length) {
    rows.push(`<div class="memory-empty muted">${escapeHtml(t(_memExperienceFailed ? 'memory.error_generic' : 'memory.section_empty'))}</div>`);
  }
  return `
    <div class="memory-section">
      <div class="memory-section-head">
        <p class="memory-section-sub">${escapeHtml(t('memory.section_experience_sub'))}</p>
      </div>
      <div class="settings-sheet memory-list">${rows.join('')}</div>
    </div>
  `;
}

function _memRenderEditor(target, text) {
  const limit = (_memData[target] && _memData[target].entryCharLimit) || 0;
  return `
    <div class="memory-entry is-editing" data-mem-editor="${escapeHtml(target)}">
      <textarea class="memory-entry-textarea" rows="3">${escapeHtml(text)}</textarea>
      <div class="memory-entry-foot">
        <span class="memory-entry-charcount" data-mem-charcount>${(text || '').length}</span>
        <span class="memory-entry-charlimit muted"> / ${limit}</span>
        <span class="memory-flex"></span>
        <button type="button" class="btn btn-sm" data-mem-action="cancel-edit">${escapeHtml(t('memory.cancel'))}</button>
        <button type="button" class="btn btn-sm btn-primary" data-mem-action="save-edit" data-mem-target="${escapeHtml(target)}">${escapeHtml(t('memory.save'))}</button>
      </div>
    </div>
  `;
}

// ── Page events ──────────────────────────────────────────────────────────────

function _memBindPage(host) {
  host.querySelectorAll('[data-mem-action]').forEach((el) => {
    el.addEventListener('click', _memOnPageAction);
  });
  host.querySelectorAll('[data-mem-disclosure]').forEach((button) => {
    button.addEventListener('click', () => {
      button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
    });
  });
  // Observe the full text inside the preview so wrapping can change while it is clipped.
  _memContentObserver ??= new ResizeObserver((entries) => {
    const visible = entries.find(({ contentRect }) => contentRect.width > 0);
    if (!visible) return;
    const style = getComputedStyle(visible.target);
    const lineHeight = parseFloat(style.lineHeight);
    const previewLines = Number(style.getPropertyValue('--memory-preview-lines'));
    for (const { target, contentRect } of entries) {
      if (contentRect.width === 0) continue;
      const button = target.closest('.memory-note').querySelector('[data-mem-disclosure]');
      const hidden = Math.round(contentRect.height / lineHeight) <= previewLines;
      if (button.hidden !== hidden) button.hidden = hidden;
    }
  });
  _memContentObserver.disconnect();
  host.querySelectorAll('.memory-entry-text').forEach((text) => _memContentObserver.observe(text));
  const tabs = Array.from(host.querySelectorAll('[data-mem-tab]'));
  const activate = (tab) => {
    _memActiveTab = tab.dataset.memTab;
    for (const button of tabs) {
      const selected = button === tab;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    host.querySelectorAll('[data-mem-panel]').forEach((panel) => { panel.hidden = panel.dataset.memPanel !== _memActiveTab; });
    host.querySelector('.memory-scroll').scrollTop = 0;
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activate(tab));
    tab.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? tabs[0]
        : event.key === 'End' ? tabs.at(-1)
          : tabs[(index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
      activate(next);
      next.focus();
    });
  });
  // Live char count + limit guard on the open editor.
  const ta = host.querySelector('.memory-entry-textarea');
  if (ta) {
    const editorEl = ta.closest('[data-mem-editor]');
    const target = editorEl && editorEl.getAttribute('data-mem-editor');
    const countEl = editorEl && editorEl.querySelector('[data-mem-charcount]');
    const saveBtn = editorEl && editorEl.querySelector('[data-mem-action="save-edit"]');
    const sync = () => {
      const len = ta.value.length;
      if (countEl) countEl.textContent = String(len);
      const over = _memWouldOverflow(target, ta.value);
      if (countEl) countEl.classList.toggle('is-over', over);
      if (saveBtn) saveBtn.disabled = over || !ta.value.trim();
    };
    ta.addEventListener('input', sync);
    sync();
    // preventScroll: the editor is already in view (scroll is preserved across
    // the rerender) — focusing must not yank the page to the textarea.
    if (_memActiveTab === 'about') {
      try { ta.focus({ preventScroll: true }); } catch (_) { ta.focus(); }
    }
    // place caret at end
    try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (_) { /* noop */ }
  }
}

// Soft pre-check: is the entry longer than one entry may be? The backend is
// authoritative; this only drives the disabled-save affordance.
function _memWouldOverflow(target, newText) {
  const limit = (_memData[target] && _memData[target].entryCharLimit) || 0;
  return limit > 0 && (newText || '').trim().length > limit;
}

async function _memOnPageAction(e) {
  const el = e.currentTarget;
  const action = el.getAttribute('data-mem-action');
  const target = el.getAttribute('data-mem-target');
  const idx = el.getAttribute('data-mem-idx');
  const items = _memItems(_memData[target] || _MEM_EMPTY_DATA);

  switch (action) {
    case 'back':
      if (typeof setView === 'function') setView('settings');
      return;
    case 'open-import':
      _memOpenImport('paste');
      return;
    case 'open-export':
      _memOpenExport();
      return;
    case 'add':
      _memEditor = { target, mode: 'add' };
      _memRerender();
      return;
    case 'edit': {
      const item = items[Number(idx)];
      if (!item) return;
      _memEditor = { target, mode: 'edit', id: item.id, oldText: item.text };
      _memRerender();
      return;
    }
    case 'cancel-edit':
      _memEditor = null;
      _memRerender();
      return;
    case 'save-edit':
      await _memSaveEditor(target);
      return;
    case 'delete': {
      const item = items[Number(idx)];
      if (!item) return;
      await _memDelete(target, item);
      return;
    }
    case 'clear-experience': {
      const row = _memExperience[Number(el.getAttribute('data-mem-agent-idx'))];
      if (row) await _memClearExperience(row);
      return;
    }
    case 'delete-legacy': {
      const row = _memExperience[Number(el.getAttribute('data-mem-agent-idx'))];
      const text = row && (row.legacy || [])[Number(idx)];
      if (row && text) await _memDeleteLegacy(row, text);
      return;
    }
    default:
      return;
  }
}

function _memRerender() {
  const host = document.getElementById('memory-page');
  if (!host) return;
  // Preserve scroll across the full innerHTML rewrite — without this, opening /
  // saving / deleting an entry snaps the page back to the top.
  const prev = host.querySelector('.memory-scroll');
  const scrollTop = prev ? prev.scrollTop : 0;
  const expanded = new Set(Array.from(host.querySelectorAll('[data-mem-disclosure][aria-expanded="true"]'), (el) => el.dataset.memDisclosure));
  _memRenderInto(host);
  host.querySelectorAll('[data-mem-disclosure]').forEach((el) => {
    if (expanded.has(el.dataset.memDisclosure)) el.setAttribute('aria-expanded', 'true');
  });
  const next = host.querySelector('.memory-scroll');
  if (next) next.scrollTop = scrollTop;
}

// Reload the page data after a change, keeping the scroll position.
async function _memReloadAndRerender() {
  await _memLoad();
  _memRerender();
}

async function _memSaveEditor(target) {
  const safeTarget = _memTarget(target);
  const editorEl = document.querySelector(`[data-mem-editor="${CSS.escape(safeTarget)}"]`);
  const ta = editorEl && editorEl.querySelector('.memory-entry-textarea');
  if (!ta) return;
  const content = ta.value.trim();
  if (!content) return;
  const isEdit = _memEditor && _memEditor.mode === 'edit';
  const selector = isEdit ? (_memEditor.id ? { id: _memEditor.id } : { oldText: _memEditor.oldText }) : {};
  const res = isEdit
    ? await _memInvoke('memory.replace', _memScopePayload(safeTarget, { ...selector, content }))
    : await _memInvoke('memory.add', _memScopePayload(safeTarget, { content }));
  if (!res.ok) {
    _memToast(_memErrorToText(res.error), 'error');
    return;
  }
  _memEditor = null;
  await _memReloadAndRerender();
}

async function _memDelete(target, item) {
  const safeTarget = _memTarget(target);
  const ok = (typeof uiConfirm === 'function')
    ? await uiConfirm({ message: t('memory.delete_confirm'), okLabel: t('memory.delete'), cancelLabel: t('memory.cancel') })
    : true;
  if (!ok) return;
  const selector = item.id ? { id: item.id } : { oldText: item.text };
  const res = await _memInvoke('memory.remove', _memScopePayload(safeTarget, selector));
  if (!res.ok) {
    _memToast(_memErrorToText(res.error), 'error');
    return;
  }
  await _memReloadAndRerender();
}

async function _memClearExperience(row) {
  const name = row.agentId === 'commander' ? t('chat.recipient_commander') : (row.name || row.agentId);
  const ok = (typeof uiConfirmDanger === 'function')
    ? await uiConfirmDanger({ message: t('memory.experience_clear_confirm', { name }), dangerLabel: t('memory.experience_clear'), cancelLabel: t('memory.cancel') })
    : false;
  if (!ok) return;
  const res = await _memInvoke('memory.experience.clear', { agentId: row.agentId });
  if (!res.ok) { _memToast(t('memory.error_generic'), 'error'); return; }
  await _memReloadAndRerender();
}

async function _memDeleteLegacy(row, text) {
  const ok = (typeof uiConfirm === 'function')
    ? await uiConfirm({ message: t('memory.delete_confirm'), okLabel: t('memory.delete'), cancelLabel: t('memory.cancel') })
    : true;
  if (!ok) return;
  const res = await _memInvoke('memory.remove', { target: 'agent', agentId: row.agentId, oldText: text });
  if (!res.ok) { _memToast(_memErrorToText(res.error), 'error'); return; }
  await _memReloadAndRerender();
}

// Map the backend's English `{ok:false, error}` to a localized toast.
function _memErrorToText(error) {
  const e = String(error || '');
  if (/^blocked/i.test(e)) return t('memory.blocked_injection');
  if (/empty content/i.test(e)) return t('memory.error_empty');
  if (/^memory full/i.test(e)) return t('memory.error_full');
  return t('memory.error_generic');
}

// ── Modal shell ──────────────────────────────────────────────────────────────

let _memModalKeyHandler = null;

function _memCloseModal() {
  if (_memModalKeyHandler) {
    document.removeEventListener('keydown', _memModalKeyHandler);
    _memModalKeyHandler = null;
  }
  const host = document.getElementById('memory-modal-host');
  if (host) host.remove();
}

function _memOpenModal(width, innerHtml) {
  _memCloseModal();
  const host = document.createElement('div');
  host.id = 'memory-modal-host';
  host.className = 'memory-modal-overlay';
  host.innerHTML = `<div class="memory-modal" style="width:${width}px" role="dialog" aria-modal="true">${innerHtml}</div>`;
  document.body.appendChild(host);
  if (typeof window.hydrateUiIcons === 'function') window.hydrateUiIcons(host);
  // Esc close. Backdrop clicks are ignored to avoid accidental dismissals.
  const onKey = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') _memCloseModal();
  };
  _memModalKeyHandler = onKey;
  document.addEventListener('keydown', onKey);
  return host;
}

function _memModalHeader(title, step, sub) {
  return `
    <div class="memory-modal-head">
      <div class="memory-modal-head-main">
        <div class="memory-modal-head-titlerow">
          <h2 class="memory-modal-title">${escapeHtml(title)}</h2>
          ${step ? `<span class="memory-modal-step">${escapeHtml(step)}</span>` : ''}
        </div>
        ${sub ? `<p class="memory-modal-sub">${escapeHtml(sub)}</p>` : ''}
      </div>
      <button data-action-tooltip type="button" class="modal-close-btn" data-mem-action="modal-close" aria-label="${escapeHtml(t('common.close'))}">${_memIc('x', 'modal-close-icon')}</button>
    </div>
  `;
}

// ── Import flow (into "about you"; per-agent seeding is done inline) ──────────

let _memImportItems = []; // [{ text, target:'user', kind, threat, keep }]

function _memOpenImport(mode) {
  const host = _memOpenModal(560, `
    ${_memModalHeader(t('memory.import_title'), '1 / 2', t('memory.import_step1_sub'))}
    <div class="memory-modal-body">
      <div class="memory-import-tabs">
        <button type="button" class="memory-tab is-active" data-mem-import-tab="paste">${escapeHtml(t('memory.import_paste'))}</button>
        <button type="button" class="memory-tab" data-mem-import-tab="file">${escapeHtml(t('memory.import_file'))}</button>
        <span class="memory-flex"></span>
        <span class="memory-import-formats muted">${escapeHtml(t('memory.import_formats'))}</span>
      </div>
      <textarea class="memory-import-textarea" id="memory-import-text" placeholder="${escapeHtml(t('memory.import_placeholder'))}"></textarea>
    </div>
    <div class="memory-modal-foot">
      <span class="memory-import-stat muted" id="memory-import-stat"></span>
      <span class="memory-flex"></span>
      <button type="button" class="btn btn-sm" data-mem-action="modal-close">${escapeHtml(t('memory.cancel'))}</button>
      <button type="button" class="btn btn-sm btn-primary" id="memory-import-parse-btn">${escapeHtml(t('memory.parse'))}</button>
    </div>
  `);

  const ta = host.querySelector('#memory-import-text');
  const stat = host.querySelector('#memory-import-stat');
  const updateStat = () => {
    const v = ta.value;
    const lines = v.trim() ? v.trim().split(/\n+/).length : 0;
    stat.textContent = t('memory.import_stat', { lines, chars: v.length });
  };
  ta.addEventListener('input', updateStat);
  updateStat();

  host.querySelectorAll('[data-mem-import-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const which = tab.getAttribute('data-mem-import-tab');
      host.querySelectorAll('[data-mem-import-tab]').forEach((tt) => tt.classList.toggle('is-active', tt === tab));
      if (which === 'file') _memPickImportFile(ta, updateStat);
      else ta.focus();
    });
  });

  host.querySelector('#memory-import-parse-btn').addEventListener('click', () => _memDoParse(ta.value));
  host.querySelectorAll('[data-mem-action="modal-close"]').forEach((b) => b.addEventListener('click', _memCloseModal));

  if (mode === 'file') _memPickImportFile(ta, updateStat);
  else setTimeout(() => ta.focus(), 0);
}

async function _memPickImportFile(ta, updateStat) {
  try {
    const res = await window.orkas.invoke('common.pickFiles', {
      title: t('memory.import_file'),
      extensions: ['md', 'txt', 'json'],
      multiple: false,
    });
    const file = res && Array.isArray(res.files) ? res.files[0] : null;
    if (!file) return;
    ta.value = _memDecodeBase64Text(file.dataBase64 || '');
    updateStat();
  } catch (_) {
    _memToast(t('memory.error_generic'), 'error');
  }
}

function _memDecodeBase64Text(b64) {
  const bin = atob(String(b64 || ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

async function _memDoParse(text) {
  if (!text.trim()) { _memToast(t('memory.import_empty'), 'warning'); return; }
  const res = await _memInvoke('memory.importParse', { text });
  if (!res.ok || !Array.isArray(res.items)) {
    _memLogSafe('warn', 'memory import parse failed', {
      error_type: res.ok === false ? _memFailureDetails(res).error_type : 'runtime',
      error_code: res.ok === false ? _memFailureDetails(res).error_code : 'memory_import_parse_invalid',
    });
    _memToast(t('memory.error_generic'), 'error');
    return;
  }
  if (!res.items.length) { _memToast(t('memory.import_empty'), 'warning'); return; }
  // Flagged items default to unchecked; clean ones checked. Every item goes
  // to "about you" (the classifier's user/shared split no longer applies).
  _memImportItems = res.items.map((it) => ({
    ...it,
    target: 'user',
    keep: !it.threat,
  }));
  _memOpenImportReview();
}

function _memOpenImportReview() {
  const flagged = _memImportItems.filter((it) => it.threat).length;
  const bannerClean = flagged === 0;
  const banner = bannerClean
    ? `<div class="memory-safety-banner is-clean">${_memIc('check-circle')}<span>${escapeHtml(t('memory.safety_clean', { n: _memImportItems.length }))}</span></div>`
    : `<div class="memory-safety-banner is-flagged">${_memIc('warning')}<span>${escapeHtml(t('memory.safety_flagged', { n: flagged }))}</span></div>`;

  const rows = _memImportItems.map((it, i) => _memRenderImportRow(it, i)).join('');

  const host = _memOpenModal(620, `
    ${_memModalHeader(t('memory.review_title'), '2 / 2', t('memory.review_sub'))}
    <div class="memory-modal-body">
      ${banner}
      ${rows}
    </div>
    <div class="memory-modal-foot">
      <span class="memory-import-stat" id="memory-merge-summary"></span>
      <span class="memory-flex"></span>
      <button type="button" class="btn btn-sm" id="memory-review-back">${escapeHtml(t('memory.back'))}</button>
      <button type="button" class="btn btn-sm btn-primary" id="memory-review-merge"><span id="memory-merge-label"></span></button>
    </div>
  `);

  _memBindImportReview(host);
  _memUpdateMergeSummary(host);
}

function _memRenderImportRow(it, i) {
  const kindLabel = t('memory.kind_' + (it.kind || '').replace(/-/g, '_'));
  const threatLabel = it.threat ? t('memory.threat_' + it.threat.replace(/-/g, '_')) : '';
  return `
    <div class="memory-import-row${it.keep ? '' : ' is-off'}${it.threat ? ' is-threat' : ''}" data-mem-row="${i}">
      <button data-action-tooltip type="button" class="memory-check${it.keep ? ' is-on' : ''}" data-mem-action="toggle-keep" data-mem-row="${i}" aria-pressed="${it.keep}" data-i18n-aria-label="memory.include_entry" aria-label="${escapeHtml(t('memory.include_entry'))}">${it.keep ? _memIc('check') : ''}</button>
      <div class="memory-import-row-body">
        <div class="memory-import-row-text">${escapeHtml(it.text)}</div>
        <div class="memory-import-row-meta">
          ${kindLabel ? `<span class="memory-kind-pill">${escapeHtml(kindLabel)}</span>` : ''}
          ${threatLabel ? `<span class="memory-threat-pill">${escapeHtml(threatLabel)}</span>` : ''}
        </div>
      </div>
    </div>
  `;
}

function _memBindImportReview(host) {
  host.querySelectorAll('[data-mem-action="toggle-keep"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const i = Number(btn.getAttribute('data-mem-row'));
      _memImportItems[i].keep = !_memImportItems[i].keep;
      _memOpenImportReview(); // re-render keeps state simple
    });
  });
  host.querySelectorAll('[data-mem-action="modal-close"]').forEach((b) => b.addEventListener('click', _memCloseModal));
  host.querySelector('#memory-review-back').addEventListener('click', () => {
    _memOpenImport('paste');
  });
  host.querySelector('#memory-review-merge').addEventListener('click', () => {
    _memDoMerge();
  });
}

function _memUpdateMergeSummary(host) {
  const kept = _memImportItems.filter((it) => it.keep);
  const summary = host.querySelector('#memory-merge-summary');
  const label = host.querySelector('#memory-merge-label');
  if (summary) summary.textContent = t('memory.count', { n: kept.length });
  if (label) label.textContent = ' ' + t('memory.merge_action', { n: kept.length });
  const mergeBtn = host.querySelector('#memory-review-merge');
  if (mergeBtn) mergeBtn.disabled = kept.length === 0;
}

async function _memDoMerge() {
  const kept = _memImportItems.filter((it) => it.keep);
  if (!kept.length) return;
  let added = 0;
  let failed = 0;
  for (const it of kept) {
    const res = await _memInvoke('memory.add', _memScopePayload(_memTarget(it.target), { content: it.text }));
    if (res.ok) added++;
    else failed++;
  }
  _memCloseModal();
  if (added) _memToast(t('memory.merge_done', { n: added }), 'success');
  if (failed) _memToast(t('memory.merge_partial', { n: failed }), 'warning');
  await renderMemoryPage();
}

// ── Export flow ──────────────────────────────────────────────────────────────

async function _memOpenExport() {
  const info = await _memInvoke('memory.exportInfo', {});
  if (!info.ok || !info.files) { _memToast(t('memory.error_generic'), 'error'); return; }
  const files = info.files;

  // Each export row carries its scope-key + a raw-text payload, looked up by id.
  const rawByScope = {};
  const row = (scopeKey, f, name, label) => {
    rawByScope[scopeKey] = (f && f.raw) || '';
    return `
      <div class="memory-export-row" data-mem-export="${escapeHtml(scopeKey)}">
        <span class="memory-export-icon">${_memIc('file-text')}</span>
        <div class="memory-export-meta">
          <div class="memory-export-namerow">
            <span class="memory-export-name">${escapeHtml(name)}</span>
            <span class="memory-export-label muted">${escapeHtml(label)}</span>
          </div>
          <div class="memory-export-sub">${t('memory.count', { n: (f && f.count) || 0 })} · ${_memFmtSize((f && f.size) || 0)}</div>
        </div>
        <button type="button" class="btn btn-sm" data-mem-action="copy" data-mem-target="${escapeHtml(scopeKey)}"><span>${escapeHtml(t('memory.copy_content'))}</span></button>
        <button type="button" class="btn btn-sm" data-mem-action="reveal" data-mem-target="${escapeHtml(scopeKey)}"><span>${escapeHtml(t('memory.reveal_file'))}</span></button>
      </div>
    `;
  };

  const host = _memOpenModal(460, `
    ${_memModalHeader(t('memory.export_title'), '', t('memory.export_sub'))}
    <div class="memory-modal-body memory-export-body">
      ${row('user', files.user, t('memory.section_about'), '')}
    </div>
  `);

  host.querySelectorAll('[data-mem-action="modal-close"]').forEach((b) => b.addEventListener('click', _memCloseModal));
  host.querySelectorAll('[data-mem-action="copy"]').forEach((b) => {
    const labelEl = b.querySelector('span');
    const original = labelEl ? labelEl.textContent : '';
    b.addEventListener('click', async () => {
      const scopeKey = b.getAttribute('data-mem-target');
      const raw = rawByScope[scopeKey] || '';
      // Inline feedback (not a toast) — the toast host sits below this modal,
      // so a copy-success toast would be occluded. Swap the button label.
      let ok = true;
      try {
        await navigator.clipboard.writeText(raw);
      } catch (_) {
        ok = false;
      }
      if (labelEl) labelEl.textContent = ok ? t('memory.copied_inline') : t('memory.copy_failed');
      b.classList.add(ok ? 'is-copied' : 'is-copy-failed');
      setTimeout(() => {
        if (labelEl) labelEl.textContent = original;
        b.classList.remove('is-copied', 'is-copy-failed');
      }, 1600);
    });
  });
  host.querySelectorAll('[data-mem-action="reveal"]').forEach((b) => {
    b.addEventListener('click', () => {
      void _memReveal(b.getAttribute('data-mem-target'));
    });
  });
}

function _memFmtSize(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  return `${(b / 1024).toFixed(1)} KB`;
}

// ── Wiring ───────────────────────────────────────────────────────────────────

function _memInitSettingsEntry() {
  const card = document.getElementById('memory-entry-card');
  if (card && card.dataset.bound !== '1') {
    card.dataset.bound = '1';
    card.addEventListener('click', () => {
      if (typeof setView === 'function') setView('memory');
    });
  }
  // Fill the entry-card description (with live count) on first paint.
  _memRefreshEntryCount();

  const tabBtn = document.querySelector('[data-settings-tab="data"]');
  if (tabBtn && tabBtn.dataset.memoryBound !== '1') {
    tabBtn.dataset.memoryBound = '1';
    tabBtn.addEventListener('click', _memRefreshEntryCount);
  }
}

// This module is normally loaded lazily after DOMContentLoaded. Bind
// immediately in that case; retain the event path for eager/test loading.
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', _memInitSettingsEntry, { once: true });
} else {
  _memInitSettingsEntry();
}

// Re-render the page + close any open modal on language switch so dynamic copy
// follows the active language (static data-i18n is handled by applyDomI18n).
window.addEventListener('i18n-change', () => {
  _memCloseModal();
  const panel = document.getElementById('panel-memory');
  if (panel && panel.classList.contains('active')) renderMemoryPage();
  // Refresh the entry-card count regardless (it lives in the settings pane).
  _memRefreshEntryCount();
});

async function _memRefreshEntryCount() {
  const desc = document.getElementById('memory-entry-desc');
  if (!desc) return;
  // Settings memory count mirrors this page: user + global shared only.
  const info = await _memInvoke('memory.exportInfo', {});
  let n = 0;
  if (info && info.ok && info.files) {
    n += (info.files.user && info.files.user.count) || 0;
    n += (info.files.shared && info.files.shared.count) || 0;
  }
  desc.textContent = t('memory.entry_desc', { n });
}
