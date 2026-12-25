/* Orkas Frontend */

let currentUserId = '';
let accessPassword = '';

// current view: 'new-chat' | 'conversation' | 'agents'
let currentView = 'new-chat';
let currentCid = null;
let conversations = [];
let _pendingTaskNotificationNavigation = null;
let _pendingSkillCreateOpen = false;

// Per-conversation pending state
// key: cid, value: { loadingEl: HTMLElement | null, needsIndicator: bool,
//                    controller: AbortController | null, aborted: bool }
const pendingConvs = new Map();
// Group-chat runtime state is emitted independently from the request
// controller. Keep it in the same pending predicate so delegated agents keep
// the send button in "replying/stop" mode until the whole turn is quiescent.
const groupBusyConvs = new Map();
let _groupBusyRevision = 0;

function isGroupConversationBusy(cid) { return groupBusyConvs.has(cid); }

function setGroupConversationBusy(cid, busy) {
  if (!cid) return;
  if (busy) groupBusyConvs.set(cid, ++_groupBusyRevision);
  else {
    groupBusyConvs.delete(cid);
    globalThis.window?.OpenSourceSupport?.onIdle?.(cid);
  }
  try { window.VideoCanvas?.notifyBusy?.(cid, !!busy); } catch (_) { /* optional surface */ }
}

function isConvPending(cid) {
  return pendingConvs.has(cid) || isGroupConversationBusy(cid);
}

function _isPlainComposerEnter(e) {
  return e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
}

function _insertComposerNewline(el) {
  const editor = _composerApi(el);
  if (editor) { OrkasEditor.splitBlock(editor.view.state, editor.view.dispatch); return; }
  if (!el || typeof el.value !== 'string') return;
  const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
  const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
  if (typeof el.setRangeText === 'function') {
    el.setRangeText('\n', start, end, 'end');
  } else {
    el.value = `${el.value.slice(0, start)}\n${el.value.slice(end)}`;
    el.selectionStart = el.selectionEnd = start + 1;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function _handleModifiedComposerEnter(e) {
  if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return false;
  e.preventDefault();
  _insertComposerNewline(e.currentTarget);
  return true;
}

function _normalizeTaskNotificationNavigation(payload) {
  const userId = typeof payload?.user_id === 'string'
    ? payload.user_id.trim()
    : '';
  const conversationId = typeof payload?.conversation_id === 'string'
    ? payload.conversation_id.trim()
    : '';
  const terminalStatus = typeof payload?.terminal_status === 'string'
    ? payload.terminal_status
    : '';
  if (!userId || !/^[A-Za-z0-9_-]+$/.test(userId)) return null;
  if (!conversationId || !/^[A-Za-z0-9_-]+$/.test(conversationId)) return null;
  if (!['completed', 'stopped', 'failed', 'waiting_input'].includes(terminalStatus)) return null;
  return { userId, conversationId, terminalStatus };
}

function _openTaskNotificationConversation(payload) {
  const target = _normalizeTaskNotificationNavigation(payload);
  if (!target) return false;
  if (!currentUserId) {
    _pendingTaskNotificationNavigation = {
      user_id: target.userId,
      conversation_id: target.conversationId,
      terminal_status: target.terminalStatus,
    };
    return false;
  }
  _pendingTaskNotificationNavigation = null;
  if (currentUserId !== target.userId) return false;
  setView('conversation', target.conversationId, { entryPoint: 'task_notification' });
  return true;
}

function _consumePendingTaskNotificationConversation() {
  if (!_pendingTaskNotificationNavigation) return false;
  return _openTaskNotificationConversation(_pendingTaskNotificationNavigation);
}

// Keep the shared routing wrapper because every sidebar handler calls it.
function _setViewFromSidebar(targetView) {
  // The shell becomes clickable before asynchronous boot stages finish.
  // Preserve explicit user navigation over the later startup restore.
  if (typeof _markBootUserNavigation === 'function') _markBootUserNavigation();
  setView(targetView);
}

const _DRAFT_KEY = (cid) => `draft_${cid}`;

// Polling: detect assistant responses even after page refresh / reconnect
const pollTimers = new Map();    // cid → setInterval id
// A timer may fire again while its previous async request is still pending.
// Keep this separate from pollTimers so stop/restart cannot create overlapping
// work for the same conversation while an old IPC invoke drains.
const pollInFlight = new Map();  // cid → unique request token
const pollMsgCounts = new Map(); // cid → last known visible message identity

// Per-conversation cached enabled state of the bound agent. Backend stamps
// `agent_enabled` on the conversation payload at history-load time; this
// map mirrors it for UI guards (input disable + banner). Refreshed on each
// `loadConversationHistory` call. True for conversations with no agent_id.
const convAgentEnabledByCid = new Map();

// Backend `/api/conversations/<cid>/history` returns raw GroupMessage
// records (`{id, ts, from, to, text, ...}`) — NOT the legacy
// `{role, content, time}` shape. `loadConversationHistory` translates via
// `_groupMsgToLegacy`; the polling rescue path forgot to. Polling now
// looks at `from` directly: anything not `'user'` is an assistant-side
// reply (commander or any agent), and `from === 'user'` is a user
// message. Without this, polling never recognised the agent's reply, so
// the "thinking…" loadingEl created for mid-turn opens stayed pinned
// forever (visible as a stuck `智能体 思考中…` bubble below the actual
// reply — the symptom that surfaced once scheduled-task fires made the
// "open conv mid-turn without a local ctrl" path common).
function _isPolledAssistantMsg(m) { return !!(m && m.from && m.from !== 'user'); }
function _isPolledUserMsg(m) { return !!(m && m.from === 'user'); }
function _polledMessageKey(m) {
  if (!m) return '';
  return String(m.id || `${m.from || ''}\u0000${m.ts || ''}\u0000${m.text || ''}`);
}

function _pollRuntimeRequestUrl(cid) {
  const projectId = typeof _projectIdForConversation === 'function'
    ? _projectIdForConversation(cid)
    : '';
  return `/api/conversations/${encodeURIComponent(cid)}/runtime?project_id=${encodeURIComponent(projectId)}`;
}

function startPolling(cid) {
  if (pollTimers.has(cid)) return;
  const timer = setInterval(async () => {
    // Timer identity, rather than mere map membership, is the cancellation
    // token. `clearInterval` prevents future callbacks but cannot cancel a
    // polling request that an earlier tick already started; the cid may also
    // be stopped and re-started while that request is in flight.
    if (pollTimers.get(cid) !== timer || pollInFlight.has(cid)) return;
    const pendingOwner = pendingConvs.get(cid);
    if (pendingOwner?.confirmingSend) return;
    const requestToken = {};
    pollInFlight.set(cid, requestToken);
    try {
      // Polling is only a liveness fallback. While a turn is running, read the
      // tiny runtime state instead of repeatedly parsing the last message page.
      // A single history read is deferred until runtime becomes idle.
      const runtimeRes = await apiFetch(_pollRuntimeRequestUrl(cid));
      const runtimeData = await runtimeRes.json();
      // The live stream may have completed while either await above was in
      // flight. Never let that stale poll fall through to _onPolledResponse:
      // it would reload the whole transcript after the final bubble was
      // already painted, causing a visible "Loading…" flash on every reply.
      if (pollTimers.get(cid) !== timer || pendingConvs.get(cid) !== pendingOwner || pendingOwner?.confirmingSend) return;
      if (!runtimeRes.ok || !runtimeData || runtimeData.ok === false) return;
      const hasServerRuntime = Object.prototype.hasOwnProperty.call(runtimeData, 'processing');
      const runtimeBusy = hasServerRuntime
        ? runtimeData.processing === true
        : isGroupConversationBusy(cid);
      const since = runtimeData.processing_since;
      const elapsedSec = since
        ? (Date.now() - new Date(since).getTime()) / 1000
        : 0;
      const runtimeTimedOut = runtimeBusy && elapsedSec > 2100;
      if (runtimeBusy && !runtimeTimedOut) return;
      // A skipped or failed removal keeps the timer for the next tick.
      if (globalThis.window?.TaskCleanupNavigation?.isRemoving?.(cid)) return;

      const historyUrl = typeof _historyRequestUrl === 'function'
        ? _historyRequestUrl(cid)
        : `/api/conversations/${encodeURIComponent(cid)}/history?limit=10`;
      const historyRes = await apiFetch(historyUrl);
      const data = await historyRes.json();
      if (pollTimers.get(cid) !== timer || pendingConvs.get(cid) !== pendingOwner || pendingOwner?.confirmingSend) return;
      if (!historyRes.ok || !data || data.ok === false || !data.history) return;
      // Same visibility filter as loadConversationHistory (drops `dispatch`
      // records AND redundant routing-only commander tails) so the polled
      // count matches what's actually rendered — a mismatch makes polling
      // think a "new" message arrived and reload on a loop.
      const msgs = data.history.filter((m) => (
        typeof _isVisibleGroupHistoryRecord === 'function'
          ? _isVisibleGroupHistoryRecord(m)
          : !(m && m.dispatch)
      ));
      const last = msgs[msgs.length - 1];
      const known = pollMsgCounts.get(cid) || '';
      const lastKey = _polledMessageKey(last);

      if (lastKey && lastKey !== known && _isPolledAssistantMsg(last)) {
        // New visible assistant message arrived. While runtime is still busy
        // the bus observer owns every in-flight DOM update — polling must not
        // render, because a second producer of the same message is what let one
        // reply appear as two bubbles. Leave `pollMsgCounts` untouched so the
        // message is still treated as unseen once runtime goes idle below.
        if (runtimeBusy) return;
        pollMsgCounts.set(cid, lastKey);
        stopPolling(cid);
        await _onPolledResponse(cid, last);
        return;
      }

      // Local busy state can outlive the IPC stream if the renderer missed the
      // terminal state_changed event. Once main says runtime is idle, use the
      // persisted last assistant message to settle any leftover placeholder.
      if (!runtimeBusy && isConvPending(cid) && _isPolledAssistantMsg(last)) {
        pollMsgCounts.set(cid, lastKey);
        stopPolling(cid);
        await _onPolledResponse(cid, last);
        return;
      }

      // A send can be admitted after the runtime read but before this history
      // read. Its primary stream still owns the reply; an idle snapshot must
      // not replace that live bubble with an interruption notice. Reconnected
      // observers have no isBusy method and still use the lost-stream fallback.
      if (_isPolledUserMsg(last) && !runtimeBusy) {
        if (pendingOwner?.controller?.isBusy?.()) return;
        stopPolling(cid);
        await _onPolledResponse(cid, t('chat.reply_interrupted'), true);
        return;
      }

      // Server crashed mid-request: processing=true but stuck longer than the
      // model idle watchdog (30 min) + a small buffer. Shorter thresholds would
      // trip on genuine long agent runs.
      if (_isPolledUserMsg(last) && runtimeTimedOut) {
        stopPolling(cid);
        await _onPolledResponse(cid, t('chat.reply_timeout'), true);
        return;
      }

      // Runtime is idle and the persisted tail has no actionable change.
      // There is nothing left for this fallback timer to observe.
      if (!runtimeBusy) stopPolling(cid);
    } catch (_) {
      // Keep the fallback timer alive across transient IPC failures.
    } finally {
      if (pollInFlight.get(cid) === requestToken) pollInFlight.delete(cid);
    }
  }, 3000);
  pollTimers.set(cid, timer);
}

function stopPolling(cid) {
  if (!pollTimers.has(cid)) return;
  const timer = pollTimers.get(cid);
  clearInterval(timer);
  pollTimers.delete(cid);
}

async function _onPolledResponse(cid, contentOrMessage, isError = false) {
  const polledMessage = contentOrMessage && typeof contentOrMessage === 'object'
    ? contentOrMessage
    : null;
  const content = polledMessage ? (polledMessage.text || '') : contentOrMessage;
  const state = pendingConvs.get(cid);
  if (state?.confirmingSend) return;
  pendingConvs.delete(cid);
  setGroupConversationBusy(cid, false);
  _updateConvSidebarBadge(cid, false);

  {
    const el = state?.loadingEl;
    // Drop the standalone loading bubble (if any) and re-load history. Going
    // through `loadConversationHistory` instead of swapping innerHTML inline
    // matters for messages that carry sidecar fields the poll handler doesn't
    // see — process trail, produced files, form widget, plan announcement,
    // created-agent chip. The historical "patch the bubble's content
    // directly" path lost all of those because polling only had access to
    // `last.content` (a string), so an aborted commander turn that was
    // recovered by polling rendered as bare "(stopped)" without the process
    // info that the user already watched stream in.
    if (el && el.isConnected) {
      const finalEl = el.querySelector('[data-role="final"]');
      const alreadyFinalized = finalEl
        && finalEl.style.display !== 'none'
        && (finalEl.textContent || '').trim().length > 0;
      if (alreadyFinalized) {
        // Stream already finalized this bubble in place. Leave it alone only
        // when polling is reporting the same persisted message. If polling saw a
        // later assistant record (common for plan-generated user forms emitted
        // right after the commander's plan card), reload history so sidecar
        // fields like `form` are mounted instead of silently disappearing.
        const finalizedId = el.dataset.msgId || '';
        const polledId = polledMessage?.id || '';
        const sidecarMissing = !!polledMessage && (
          (polledMessage.form && !el.querySelector('.chat-input-form'))
          || (Array.isArray(polledMessage.produced) && polledMessage.produced.length && !el.querySelector('.chat-msg-produced'))
          || (polledMessage.plan_announcement && !el.querySelector('.chat-plan-announce'))
        );
        if (polledId && (finalizedId !== polledId || sidecarMissing)) {
          if (cid === currentCid) {
            // Polling can finish after the user has already started reading
            // upward. Reconcile the richer persisted message without treating
            // this background refresh like a fresh conversation entry. Await
            // reconciliation so loaded pages remain available to the reader.
            await loadConversationHistory(cid, { preserveScroll: true, refreshDisplay: true });
            _updateConvSendUI(cid);
          }
          return;
        }
        if (cid === currentCid) _updateConvSendUI(cid);
        return;
      }
      if (isError) {
        // Polling reports interrupt / timeout — render the inline error and
        // bail. No persisted message to fetch back, so a full reload would
        // just remove the bubble we just told the user "request lost".
        el.querySelector('.chat-bubble').innerHTML =
          `<span style="color:var(--danger)">${escapeHtml(content)}</span>`;
        const metaTime = el.querySelector('.chat-meta-time');
        if (metaTime) metaTime.textContent = formatTime(new Date().toISOString());
        el.scrollIntoView({ behavior: 'smooth', block: 'end' });
        if (cid === currentCid) _updateConvSendUI(cid);
        return;
      }
      el.remove();
    }
    if (cid === currentCid) {
      // Preserve the user's reading position across the terminal polling
      // reconcile. Users who stayed near the bottom still follow the final
      // message; users who scrolled up are no longer pulled back down.
      await loadConversationHistory(cid, { preserveScroll: true, refreshDisplay: true });
      _updateConvSendUI(cid);
    }
  }
}

// ─── Init ───

document.addEventListener('DOMContentLoaded', () => {
  // Tag the shell for platform-specific CSS (traffic-light inset on macOS).
  if (/Mac|iPhone|iPod|iPad/i.test(navigator.userAgent)) {
    document.documentElement.classList.add('is-mac');
  }
  bindStaticHandlers();
  initAuth();
});

async function _openBuiltinModelSettings(payload) {
  if (payload?.user_id !== currentUserId || !['image','video','tts'].includes(payload?.kind)) return;
  await window.loadRendererFeature('settings');
  if (payload.user_id !== currentUserId) return;
  setView('settings');
  window.activateSettingsTab('credentials');
  _settingsActivateModelTab(payload.kind);
}

function bindStaticHandlers() {
  window.orkas.onPushEvent('settings:open-models-from-app', payload => {
    void _openBuiltinModelSettings(payload).catch(() => {
      createLogger('builtin-model-navigation').warn('model settings navigation failed', {code:'E_UNAVAILABLE'});
      uiToast(t('web_apps.error_E_FAILED'));
    });
  });
  let connectorAppUser = null;
  const connectorAppReturn = document.getElementById('connectors-return-app');
  window.orkas.onPushEvent('connectors:open-from-app', payload => {
    if (payload?.user_id !== currentUserId) return;
    connectorAppUser = currentUserId;
    connectorAppReturn.hidden = false;
    setView('connectors');
  });
  connectorAppReturn.addEventListener('click', async () => {
    if (connectorAppUser !== currentUserId) { connectorAppReturn.hidden = true;return; }
    connectorAppReturn.disabled = true;
    try {
      // The normal app owner refocuses its existing native window without reloading it.
      if (await window.openSavedAppById('builtin-product-listing')) connectorAppReturn.hidden = true;
    } finally { connectorAppReturn.disabled = false; }
  });
  window.orkas.onPushEvent('conversations:open-from-notification', (payload) => {
    _openTaskNotificationConversation(payload);
  });

  // Sidebar nav
  document.getElementById('new-chat-btn').addEventListener('click', () => _setViewFromSidebar('new-chat'));
  document.getElementById('todos-btn')?.addEventListener('click', () => _setViewFromSidebar('todos'));
  document.getElementById('auto-btn')?.addEventListener('click', () => _setViewFromSidebar('auto'));
  document.getElementById('agents-btn').addEventListener('click', () => _setViewFromSidebar('agents'));
  document.getElementById('skills-btn').addEventListener('click', () => _setViewFromSidebar('skills'));
  document.getElementById('connectors-btn')?.addEventListener('click', () => _setViewFromSidebar('connectors'));
  document.getElementById('apps-btn')?.addEventListener('click', () => _setViewFromSidebar('apps'));
  document.getElementById('contexts-btn').addEventListener('click', () => _setViewFromSidebar('contexts'));
  document.getElementById('settings-btn')?.addEventListener('click', () => _setViewFromSidebar('settings'));

  // Global search trigger + Cmd+K
  _bindGlobalSearch();

  // New-chat landing input
  const newInput = document.getElementById('new-chat-input');
  const newBtn = document.getElementById('new-chat-send-btn');
  newBtn.addEventListener('click', handleNewChatSubmit);

  newInput.addEventListener(composerChangeEvent(newInput), () => autoGrow(newInput, 260));
  if (typeof _initNewChatAttachInput === 'function') _initNewChatAttachInput();

  // Conversation detail input
  const chatInput = document.getElementById('chat-input');
  const chatSendBtn = document.getElementById('chat-send-btn');
  chatSendBtn.addEventListener('click', () => {
    if (_isQueueItemEditing(currentCid)) { handleChatSubmit(); return; }
    // While a reply is streaming, the button is a stop icon — click aborts
    // the in-flight reply. Queued board tasks stay put on the backend.
    if (currentCid && isConvPending(currentCid)) {
      abortConvStream(currentCid, { userInitiated: true });
    } else {
      handleChatSubmit();
    }
  });

  chatInput.addEventListener(composerChangeEvent(chatInput), () => {
    autoGrow(chatInput, 200);
    _saveDraft(currentCid);
  });

  // Quick-create-agent button (conversation toolbar). Pushes a canned
  // request through handleChatSubmit so it honors pending / attachments
  // state — we don't bypass the send pipeline.
  // The "Create agent" inline entry is dynamically created inside
  // conversation.js and binds its own click handler.

  // Agents (grid + detail)
  // "Done" button (only visible while editing) — exits edit mode.
  document.getElementById('create-agent-btn')?.addEventListener('click', () => {
    openAgentModal({
      entryPoint: 'agents_create_button',
      sourceView: currentView || '',
    });
  });
  // Skills is a lazy renderer feature. A fast click can land after the panel
  // becomes visible but before skills-bindings.js has attached its handler.
  // Bridge that first click through the shared feature-loader promise; once
  // loaded, the normal binding handles all subsequent clicks.
  document.getElementById('create-skill-btn')?.addEventListener('click', () => {
    if (typeof openSkillModal === 'function' || _pendingSkillCreateOpen) return;
    const load = typeof loadRendererFeature === 'function'
      ? loadRendererFeature
      : window.loadRendererFeature;
    if (typeof load !== 'function') return;
    _pendingSkillCreateOpen = true;
    Promise.resolve(load('skills'))
      .then(() => {
        if (currentView !== 'skills' || typeof openSkillModal !== 'function') return;
        openSkillModal();
      })
      .catch(() => {})
      .finally(() => { _pendingSkillCreateOpen = false; });
  });
  document.getElementById('agents-more-btn')?.addEventListener('click', () => {
    const load = typeof loadRendererFeature === 'function' ? loadRendererFeature : window.loadRendererFeature;
    if (typeof load !== 'function') return;
    load('marketplace').then(() => openMarketplace('agent')).catch(() => {});
  });
  // AI Team header CLI entry. Opens the external-only dialog — no tab bar, just
  // the CLI flow — rather than the tabbed create dialog, so the page matches
  // what the button promises. Its own `entry_point` keeps the funnel separable
  // from the create button's.
  document.getElementById('agents-connect-cli-btn')?.addEventListener('click', () => {
    openAgentModal({
      initialTab: 'external',
      externalOnly: true,
      entryPoint: 'agents_connect_cli_button',
      sourceView: currentView || '',
    });
  });
  document.getElementById('agents-back-btn')?.addEventListener('click', () => _returnFromAgentsDetailView());
  document.getElementById('agent-use-btn')?.addEventListener('click', () => {
    if (_selectedAgent && !_agentsCache?.some((a) => a.agent_id === _selectedAgent.id && a.enabled === false)) {
      useAgent(_selectedAgent.id);
    }
  });
  document.getElementById('agent-edit-btn')?.addEventListener('click', toggleAgentEditMode);
  document.getElementById('agent-delete-btn')?.addEventListener('click', deleteSelectedAgent);
  document.getElementById('agent-upload-marketplace-btn')?.addEventListener('click', () => {
    // Upload is allowed for both custom AND builtin (dev mode) — same
    // marketplace publishing flow per CLAUDE.md §11. The row-menu handler
    // (agents.js) already does this; the detail-page handler had a stale
    // `source === 'custom'` guard that silently swallowed clicks on builtin
    // detail pages.
    if (_selectedAgent && typeof _isAgentProfileMock === 'function' && _isAgentProfileMock(_selectedAgent.id)) return;
    if (_selectedAgent && typeof openMarketplaceUpload === 'function') {
      openMarketplaceUpload('agent', _selectedAgent.id, _selectedAgent.source);
    }
  });
  document.getElementById('agent-chat-clear-btn')?.addEventListener('click', clearAgentChat);
  // Agent inline chat: only bind auto-grow here. Send/abort/plain Enter are
  // wired lazily by createChatController in _ensureAgentChatController.
  const agentChatInput = document.getElementById('agents-chat-input');
  agentChatInput?.addEventListener('input', () => autoGrow(agentChatInput, 120));
  bindAgentPickers();
  // Esc follows the same entry-page return path as the detail Back button.
  document.addEventListener('keydown', (e) => {
    // Let the model picker dismiss its own submenus before leaving details.
    if (e.key !== 'Escape' || e.defaultPrevented || document.getElementById('composer-model-menu')) return;
    const agentsPanel = document.getElementById('panel-agents');
    if (!agentsPanel || !agentsPanel.classList.contains('active')) return;
    const detail = document.getElementById('agents-detail-view');
    if (detail && detail.style.display !== 'none') {
      _returnFromAgentsDetailView();
      e.preventDefault();
    }
  });
  window.addEventListener('i18n-change', () => {
    if (_agentsCache) renderAgentsGrid(_agentsCache);
  });

}

function autoGrow(el, maxPx) {
  if (typeof syncChatRichComposerHeight === 'function' && syncChatRichComposerHeight(el, maxPx)) return;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, maxPx) + 'px';
}
