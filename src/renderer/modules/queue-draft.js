// ─── Composer drafts + interrupted-message restore (per-conversation) ───
//
// The renderer-local message queue that used to live here is retired: while a
// conversation is busy, sends go straight to the backend, where the scheduler
// queues them as visible, cancellable task-board rows (`bus.ts` admission).
// What remains renderer-local is composer state only — typed-but-unsent
// drafts and the Stop hand-back snapshot.

const _draftSaveTimers = new Map();
// cid → composer state of the message that started the running turn, as the
// user authored it (raw text with inline use tokens, recipient, references,
// attachments). Pressing Stop hands it back to the composer so the user can
// edit and resend. In-memory only: a snapshot surviving a restart would be
// restored onto an unrelated later turn.
const _sentComposerSnapshots = new Map();
const _composerSnapshotsBySource = new Map();

// Drop all locally-cached state for a conversation (called on delete).
function _forgetConvLocal(cid) {
  if (!cid) return;
  _sentComposerSnapshots.delete(cid);
  for (const [key, entry] of _composerSnapshotsBySource) {
    if (entry.cid === cid) _composerSnapshotsBySource.delete(key);
  }
  _draftSaveStamps.delete(cid);
  try { _storeQueueComposerEdit(cid, null); } catch (_) {}
  _cancelDraftSave(cid);
  try {
    // `queue_<cid>` is the retired pre-board local queue's storage key —
    // removed here so deleted conversations leave no stale rows behind.
    localStorage.removeItem(`queue_${cid}`);
    if (typeof _chatAttachOrderKey === 'function') localStorage.removeItem(_chatAttachOrderKey(cid));
    localStorage.removeItem(_DRAFT_KEY(cid));
  } catch (_) {}
  if (typeof _forgetCidRecipient === 'function') _forgetCidRecipient(cid);
}

function _composerSafeAttachmentItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .filter(item => item && typeof item === 'object' && String(item.name || '').trim())
    .slice(0, 20)
    .map((item) => ({
      name: String(item.name),
      ...(item.displayName ? { displayName: String(item.displayName) } : {}),
      ...(item.kind ? { kind: String(item.kind) } : {}),
      ...(Number.isFinite(Number(item.bytes)) ? { bytes: Number(item.bytes) } : {}),
      ...(item.dataUrl ? { dataUrl: String(item.dataUrl) } : {}),
      ...(item.sha256 ? { sha256: String(item.sha256) } : {}),
      ...(item.tempId ? { tempId: String(item.tempId) } : {}),
      ...(item.status ? { status: String(item.status) } : {}),
      ...(item.reused === true ? { reused: true } : {}),
    }));
}

function _composerStoredAttachmentItems(cid, items, opts = {}) {
  return _composerSafeAttachmentItems(items).map((snapshot) => {
    const kind = snapshot.kind || (
      typeof _chatAttachKindFromExt === 'function' && typeof _chatAttachExtOf === 'function'
        ? _chatAttachKindFromExt(_chatAttachExtOf(snapshot.name))
        : ''
    );
    const media = kind === 'image' || kind === 'video' || kind === 'audio';
    const staleLocalPreview = snapshot.dataUrl && snapshot.dataUrl.startsWith('blob:');
    return {
      ...snapshot,
      displayName: snapshot.displayName || snapshot.name,
      kind,
      bytes: Number(snapshot.bytes) || 0,
      dataUrl: media
        && typeof _chatMediaUrl === 'function'
        && (!snapshot.dataUrl || staleLocalPreview)
        ? _chatMediaUrl(cid, snapshot.name)
        : (snapshot.dataUrl || null),
      status: snapshot.status || 'ready',
      ...(opts.forceReused === true ? { reused: true } : {}),
    };
  });
}

function _composerQuoteFromReference(ref) {
  if (!ref || typeof ref !== 'object') return null;
  // Forwarded to-dos keep their own quote kind through stop-restore and edits.
  if (ref.kind === 'todo') {
    return ref.todo && typeof ref.todo.task_id === 'string' && ref.todo.task_id
      ? { kind: 'todo', todo: { ...ref.todo } } : null;
  }
  const sourceCid = String(ref.sourceCid || ref.source_cid || '');
  const msgId = String(ref.msgId || ref.source_msg_id || '');
  if (!sourceCid || !msgId) return null;
  return {
    sourceCid,
    sourceTitle: String(ref.sourceTitle || ref.source_title || ''),
    msgId,
    fromActor: String(ref.fromActor || ref.from_actor || ''),
    ...(ref.fromName || ref.from_name
      ? { fromName: String(ref.fromName || ref.from_name) }
      : {}),
    ts: String(ref.ts || ref.source_ts || ''),
    text: String(ref.text || ''),
    attachments: Array.isArray(ref.attachments) ? ref.attachments.slice() : [],
    produced: Array.isArray(ref.produced) ? ref.produced.slice() : [],
    references: Array.isArray(ref.references) ? ref.references.slice(0, 20) : [],
    referenceCount: Math.max(
      0,
      Number(ref.referenceCount || ref.reference_count) || ref.references?.length || 0,
    ),
  };
}

// ─── Input draft persistence (per-conversation) ───
//
// Typed-but-unsent text is bound to the conversation id and survives tab
// switches, panel navigation, and reloads. Inline skill / connector chips live
// inside the text itself; old saved `use` fields are restored as inline tokens.

const _draftSaveCallbacks = new Map();
// Keep only an identity after flush; a visited task must not retain its document.
const _draftSaveStamps = new Map();
function _flushDraftSave(cid) {
  const flush = _draftSaveCallbacks.get(cid);
  if (flush) flush();
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('beforeunload', () => {
    for (const cid of Array.from(_draftSaveCallbacks.keys())) _flushDraftSave(cid);
  });
}
function _cancelDraftSave(cid) {
  _draftSaveCallbacks.delete(cid);
  const timer = _draftSaveTimers.get(cid);
  if (timer == null) return;
  clearTimeout(timer);
  _draftSaveTimers.delete(cid);
}

function _scheduleDraftSave(cid, save) {
  _cancelDraftSave(cid);
  const flush = () => {
    if (_draftSaveCallbacks.get(cid) !== flush) return;
    _cancelDraftSave(cid);
    save();
  };
  _draftSaveCallbacks.set(cid, flush);
  _draftSaveTimers.set(cid, setTimeout(flush, 180));
}

function _readDraftData(cid) {
  try {
    const raw = cid ? localStorage.getItem(_DRAFT_KEY(cid)) : null;
    const data = raw ? JSON.parse(raw) : null;
    return data && typeof data === 'object' ? data : {};
  } catch (_) { return {}; }
}

function _writeDraftData(cid, text, references, templatePlaceholders) {
  if (!cid) return;
  const safeText = typeof text === 'string' ? text : '';
  const safeReferences = Array.isArray(references) ? references.slice(0, 20) : [];
  try {
    if (safeText || safeReferences.length) {
      localStorage.setItem(_DRAFT_KEY(cid), JSON.stringify({
        text: safeText,
        ...(safeReferences.length ? { references: safeReferences } : {}),
        ...(templatePlaceholders ? { templatePlaceholders } : {}),
      }));
    } else {
      localStorage.removeItem(_DRAFT_KEY(cid));
    }
  } catch (_) {}
}

// New-task editors share the account-scoped storage key used by their text.
// Never read legacy unscoped home/project chips into a signed-in account.
function _quoteDraftStorageId(cid) {
  const home = typeof DRAFT_CID !== 'undefined' && cid === DRAFT_CID;
  if (!home && !cid.startsWith('projchat-')) return cid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  return _newTaskDraftStorageId(home ? 'new-chat-input' : 'project-chat-input',
    account, home ? 'new-chat' : cid.slice('projchat-'.length));
}

function _loadDraftQuotes(cid, data) {
  // Preserve object identity across navigation so a send receipt consumes
  // only the submitted chips, even if the same source was removed and re-added.
  if (_quotesByCid.has(cid)) return;
  if (!data) {
    const id = _quoteDraftStorageId(cid);
    data = (id === cid && _queueComposerEditFor(cid)?.draft) || _readDraftData(id);
  }
  const references = Array.isArray(data.references) ? data.references.slice(0, 20) : [];
  if (references.length) _quotesByCid.set(cid, references);
}

function _persistQuoteDraft(cid) {
  if (!cid) return;
  const id = _quoteDraftStorageId(cid);
  if (!id) return;
  _flushDraftSave(id);
  const previous = _readDraftData(id);
  const input = id === cid && cid === currentCid ? document.getElementById('chat-input') : null;
  const text = input ? composerText(input) : (typeof previous.text === 'string' ? previous.text : '');
  const references = typeof _getQuotes === 'function' ? _getQuotes(cid) : [];
  if (id === cid) _persistQueueComposerEditState(cid, { references });
  _writeDraftData(id, text, references, previous.templatePlaceholders);
}

function _saveDraft(cid) {
  if (!cid) return;
  const input = document.getElementById('chat-input');
  // Immutable documents are cheap snapshots. Materialize text once at the
  // persistence boundary, including navigation/reload before debounce fires.
  const snapshot = composerSnapshot(input);
  const editing = _queueComposerEditFor(cid)?.taskId;
  _draftSaveStamps.set(cid, snapshot.stamp);
  _scheduleDraftSave(cid, () => {
    const text = snapshot.text();
    const references = typeof _getQuotes === 'function' ? _getQuotes(cid) : [];
    _writeDraftData(cid, text, references);
    if (editing && _queueComposerEditFor(cid)?.taskId === editing) {
      _persistQueueComposerEditState(cid, { text, references });
    }
  });
}
function _discardSubmittedDraft(cid, snapshot) {
  if (_draftSaveStamps.get(cid) === snapshot.stamp) _clearDraft(cid);
}

function _clearDraft(cid) {
  if (!cid) return;
  _draftSaveStamps.delete(cid);
  _cancelDraftSave(cid);
  try { localStorage.removeItem(_DRAFT_KEY(cid)); } catch (_) {}
}

function _restoreDraft(cid) {
  composerBindOwner('chat-input', cid);
  const input = document.getElementById('chat-input');
  if (!input) return;
  if (_restoreQueueItemEdit(cid)) return;
  const data = _readDraftData(cid);
  const text = (data && typeof data.text === 'string') ? data.text : '';
  const use = data && data.use
    ? data.use
    : ((data && typeof data.skill === 'string' && data.skill)
      ? { kind: 'skill', id: data.skill, name: data.skill }
      : null);
  composerSetText(input, text);
  autoGrow(input, 200);
  if (typeof _quotesByCid !== 'undefined') {
    _loadDraftQuotes(cid, data);
    if (cid === currentCid && typeof _renderQuotePreview === 'function') _renderQuotePreview();
  }
  if (use && typeof _chatUseSelectionsFromText === 'function' && !_chatUseSelectionsFromText(text).length) {
    try { composerSetSelection(input, 0, 0); } catch (_) {}
    setChatUseSelection('conversation', use, { focus: false });
    try { composerSetSelection(input, composerText(input).length, composerText(input).length); } catch (_) {}
  } else if (!text) {
    setChatUseSelection('conversation', null, { focus: false });
  } else {
    try { composerSetSelection(input, composerText(input).length, composerText(input).length); } catch (_) {}
  }
  // Navigation changes the editor epoch but does not author a new draft.
  const api = typeof _composerApi === 'function' ? _composerApi(input) : null;
  if (api && _draftSaveStamps.has(cid)) api.stamp = _draftSaveStamps.get(cid);
  _draftSaveStamps.set(cid, composerSnapshot(input).stamp);
}

// ─── Interrupted-message composer restore (per-conversation) ───
//
// Sending clears the composer, so stopping the turn it started would otherwise
// force the user to retype a message they only wanted to adjust. Each send
// records the composer as it was authored — raw text with inline use tokens,
// recipient, references, attachments — and Stop hands that state back. The sent
// message itself stays in the transcript; this is a copy to edit, not an
// un-send.

function _sentComposerSnapshotPayload(source) {
  const text = String((source && source.text) || '');
  if (!text) return null;
  const rawReferences = Array.isArray(source.references) ? source.references : [];
  return {
    text,
    recipient: (source.recipient && typeof _normaliseRecipientSnapshot === 'function')
      ? _normaliseRecipientSnapshot(source.recipient)
      : null,
    references: rawReferences.map(_composerQuoteFromReference).filter(Boolean).slice(0, 30),
    attachments: _composerSafeAttachmentItems(source.attachments),
    // Quotes past the send's reference budget that it left in the composer.
    ...(source.unsent?.length ? { unsent: new Set(source.unsent) } : {}),
  };
}

function _rememberSentComposerSnapshot(cid, source) {
  if (!cid) return false;
  const snapshot = _sentComposerSnapshotPayload(source);
  // A send with no restorable text still supersedes the previous turn's
  // snapshot — otherwise Stop would hand back an older message.
  if (!snapshot) {
    _sentComposerSnapshots.delete(cid);
    return false;
  }
  _sentComposerSnapshots.set(cid, snapshot);
  return true;
}

function _clearSentComposerSnapshot(cid) {
  if (cid) _sentComposerSnapshots.delete(cid);
}

function _composerStopSourceKeys(cid, source) {
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  return [
    source?.message_id && JSON.stringify([account, cid, 'message', source.message_id]),
    source?.client_msg_id && JSON.stringify([account, cid, 'submission', source.client_msg_id]),
  ].filter(Boolean);
}

function _rememberComposerStopSource(cid, source, authored) {
  const snapshot = authored ? _sentComposerSnapshotPayload(authored) : _sentComposerSnapshots.get(cid);
  const [key] = _composerStopSourceKeys(cid, source);
  if (!key || !snapshot) return;
  _composerSnapshotsBySource.delete(key);
  _composerSnapshotsBySource.set(key, { cid, snapshot });
  // Terminal receipts can arrive after transport cleanup; retain a bounded
  // set of exact identities in memory and never restore by recency.
  if (_composerSnapshotsBySource.size > 128) {
    _composerSnapshotsBySource.delete(_composerSnapshotsBySource.keys().next().value);
  }
}

function _forgetComposerStopSource(cid, source) {
  for (const key of _composerStopSourceKeys(cid, source)) _composerSnapshotsBySource.delete(key);
}

/** True when the composer already carries input the user has not sent. Restore
 *  must never overwrite it — losing what the user just typed is worse than not
 *  restoring the interrupted message. */
function _composerHoldsUnsentInput(cid, ownQuotes = []) {
  if (!cid || _isQueueItemEditing(cid)) return true;
  // Attachment state is owned by the conversation even when its editor is hidden.
  if (typeof _chatAttachList === 'function' && _chatAttachList(cid).length) return true;
  if (typeof _chatAttachHasPendingWork === 'function' && _chatAttachHasPendingWork(cid)) return true;
  if (cid !== currentCid) {
    const draft = _readDraftData(cid);
    // Stored references mirror the in-memory list, which then holds only ownQuotes.
    return !!(String(draft.text || '').trim()
      || (!ownQuotes.length && Array.isArray(draft.references) && draft.references.length));
  }
  const input = document.getElementById('chat-input');
  if (input && String(composerText(input) || '').trim()) return true;
  if (typeof _getQuotes === 'function' && _getQuotes(cid).some(quote => !ownQuotes.includes(quote))) return true;
  return false;
}

function _restoreSentComposerSnapshot(cid, source) {
  const snapshot = source
    ? _composerStopSourceKeys(cid, source).map(key => _composerSnapshotsBySource.get(key)?.snapshot).find(Boolean)
    : _sentComposerSnapshots.get(cid);
  if (!snapshot) return false;
  if (source) _forgetComposerStopSource(cid, source);
  if (_sentComposerSnapshots.get(cid) === snapshot) _sentComposerSnapshots.delete(cid);
  // Quotes the send left in the composer rejoin the message they came with.
  const kept = typeof _getQuotes === 'function' ? _getQuotes(cid) : [];
  const leftovers = snapshot.unsent && kept.length && kept.every(quote => snapshot.unsent.has(quote)) ? kept : [];
  if (_composerHoldsUnsentInput(cid, leftovers)) return false;
  const references = snapshot.references.concat(leftovers);
  // The transcript still owns these files. Restore only the stopped
  // conversation's selection, even when its receipt arrives after navigation.
  if (snapshot.attachments.length && typeof _chatAttachSet === 'function') {
    _chatAttachSet(cid, _composerStoredAttachmentItems(cid, snapshot.attachments, { forceReused: true }));
  }
  if (cid !== currentCid) {
    _cancelDraftSave(cid);
    _draftSaveStamps.delete(cid);
    if (leftovers.length) _quotesByCid.set(cid, references);
    _writeDraftData(cid, snapshot.text, references);
    return true;
  }
  const input = document.getElementById('chat-input');
  if (!input) return false;
  composerSetText(input, snapshot.text);
  autoGrow(input, 200);
  if (typeof _quotesByCid !== 'undefined') {
    if (references.length) _quotesByCid.set(cid, references);
    else _quotesByCid.delete(cid);
  }
  if (typeof _renderQuotePreview === 'function') _renderQuotePreview(cid);
  if (snapshot.recipient && typeof setChatRecipient === 'function') {
    setChatRecipient('conversation', snapshot.recipient.defaultRecipient || snapshot.recipient);
  }
  if (typeof refreshChatComposer === 'function') {
    refreshChatComposer(input);
  }
  _cancelDraftSave(cid);
  _writeDraftData(cid, snapshot.text, references);
  _draftSaveStamps.set(cid, composerSnapshot(input).stamp);
  if (typeof focusChatRichComposer !== 'function' || !focusChatRichComposer(input)) input.focus();
  try { composerSetSelection(input, composerText(input).length, composerText(input).length); } catch (_) {}
  return true;
}

// Queued-message edits use the ordinary composer. The backend retains its
// queue slot and holds admission; this marker owns only the displaced draft.
const _queueComposerRestoring = new Set();
const _queueComposerSaving = new Set();
const _queueComposerStarting = new Set();
const _queueComposerEditKey = (cid) => `${_DRAFT_KEY(cid)}:queue-edit`;
let _queueComposerEditCache = null;
function _queueComposerEditFor(cid) {
  if (_queueComposerEditCache?.cid === cid) return _queueComposerEditCache.edit;
  let edit = null;
  try { edit = JSON.parse(localStorage.getItem(_queueComposerEditKey(cid)) || 'null'); }
  catch (_) {}
  _queueComposerEditCache = { cid, edit };
  return edit;
}
function _storeQueueComposerEdit(cid, edit) {
  if (edit) localStorage.setItem(_queueComposerEditKey(cid), JSON.stringify(edit));
  else localStorage.removeItem(_queueComposerEditKey(cid));
  _queueComposerEditCache = { cid, edit };
}

function _isQueueItemEditing(cid) { return !!_queueComposerEditFor(cid); }
// After process restart the board identifies recoverable messages by their
// source id. Rebind only on an authoritative match; recovery requires Send.
function _reconcileQueueItemEdit(cid, recovered) {
  if (!recovered?.length || _queueComposerSaving.has(cid)) return;
  const edit = _queueComposerEditFor(cid);
  if (!edit?.sourceId || edit.recovered || !recovered.some(row =>
    row.status === 'recovered' && row.created_by === 'user' && !row.planned_recovery
    && row.task_id === edit.sourceId)) return;
  _flushDraftSave(cid);
  _storeQueueComposerEdit(cid, { ...edit, taskId: edit.sourceId, recovered: true });
  if (cid === currentCid) _updateConvSendUI(cid);
}

function _queueComposerContext(cid) {
  return {
    text: composerText(document.getElementById('chat-input')) || '',
    references: typeof _getQuotes === 'function' ? _getQuotes(cid).slice() : [],
    attachments: typeof _chatAttachList === 'function' ? _composerSafeAttachmentItems(_chatAttachList(cid)) : [],
    recipient: typeof getChatRecipient === 'function' ? getChatRecipient('conversation') : null,
  };
}
function _persistQueueComposerEditState(cid, changes) {
  if (!cid || _queueComposerRestoring.has(cid)) return;
  const edit = _queueComposerEditFor(cid);
  if (!edit) return;
  // A background import owns only its attachments, never another task's input.
  if (changes?.attachments) edit.draft = { ...edit.draft, attachments: _composerSafeAttachmentItems(changes.attachments) };
  else if (changes) edit.draft = { ...edit.draft, ...changes };
  else if (cid === currentCid) edit.draft = _queueComposerContext(cid);
  else return;
  _storeQueueComposerEdit(cid, edit);
}
function _applyQueueComposerContext(cid, draft) {
  _queueComposerRestoring.add(cid);
  try {
    _cancelDraftSave(cid);
    _writeDraftData(cid, draft.text, draft.references);
    if (typeof _chatAttachSet === 'function') {
      _chatAttachSet(cid, _composerStoredAttachmentItems(cid, draft.attachments || []));
    }
    if (typeof _quotesByCid !== 'undefined') {
      if (draft.references?.length) _quotesByCid.set(cid, draft.references);
      else _quotesByCid.delete(cid);
    }
    if (cid !== currentCid) return;
    const input = document.getElementById('chat-input');
    if (!input) return;
    if (!_isQueueItemEditing(cid) && draft.recipient && typeof setChatRecipient === 'function') {
      setChatRecipient('conversation', draft.recipient);
    }
    composerSetText(input, draft.text || '');
    if (typeof _renderQuotePreview === 'function') _renderQuotePreview(cid);
    autoGrow(input, 200);
    if (typeof refreshChatComposer === 'function') refreshChatComposer(input);
    if (typeof _renderRecipientChip === 'function') _renderRecipientChip('conversation');
    _draftSaveStamps.set(cid, composerSnapshot(input).stamp);
  } finally { _queueComposerRestoring.delete(cid); }
}
function _restoreQueueItemEdit(cid) {
  const edit = _queueComposerEditFor(cid);
  if (!edit) return false;
  // A process restart loses outstanding operations. Their placeholder names
  // cannot authorize sending or deleting files, but the user can remove them.
  if (typeof _chatAttachmentOperations !== 'undefined' && !_chatAttachmentOperations.has(cid)) {
    for (const item of edit.draft.attachments || []) {
      if (item.status === 'uploading' || item.status === 'deleting') {
        item.status = 'error';
        item.reused = true;
      }
    }
  }
  _applyQueueComposerContext(cid, edit.draft);
  return true;
}
async function _queueEditRequest(cid, action, body) {
  const response = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/tasks/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return response.json();
}
function _queueEditError(error) {
  if (error === 'attachment_unavailable') return t('auto.run_attachments_unavailable');
  return t(error === 'edit_conflict' ? 'chat.queue_edit_conflict'
    : error === 'not_queued' || error === 'not_editable' ? 'chat.queue_edit_unavailable' : 'chat.queue_edit_failed');
}
function _observeQueuedMessageResend(cid, data) {
  if (data.msg?.persisted) _renderOrClaimPersistedUserMessage(cid, data.msg);
  _observeConversationRunFromPlanAction(cid, { attachExisting: true });
}
async function _startQueueItemEdit(cid, taskId) {
  if (cid !== currentCid || _isQueueItemEditing(cid) || _queueComposerStarting.has(cid)) return;
  const releaseAttachments = _chatAttachTryBeginSend(cid);
  if (!releaseAttachments) { await uiAlert(t('chat.attach_still_uploading')); return; }
  // Stop may cancel a send preflight, but must not unlock a composer swap.
  releaseAttachments.dispatched = true;
  _queueComposerStarting.add(cid);
  try {
    const data = await _queueEditRequest(cid, 'begin-edit', { task_id: taskId });
    if (!data?.ok) { await uiAlert(_queueEditError(data?.error)); return; }
    if (cid !== currentCid) {
      await _queueEditRequest(cid, 'cancel-edit', { task_id: taskId });
      return;
    }
    const message = data.message;
    // The delivery text already contains expanded labels. Only restore chips
    // from the original parts, never prepend labels to the delivery text.
    const authored = typeof chatUseTextFromMessageParts === 'function'
      ? chatUseTextFromMessageParts(data.queue_parts) : '';
    const text = authored || message.text || '';
    const edit = { taskId, sourceId: message.id, original: message.text || '', recipient: data.recipient,
      ...(data.recovered === true ? { recovered: true } : {}),
      ...(!authored && message.use_selections?.length ? { legacySelections: message.use_selections } : {}),
      previous: _queueComposerContext(cid),
      draft: { text, references: [
        ...(message.references || []).map(_composerQuoteFromReference),
        ...(message.todo_cards || []).map((todo) => _composerQuoteFromReference({ kind: 'todo', todo })),
      ].filter(Boolean),
        attachments: (message.attachments || []).map((name) => ({ name, reused: true, status: 'ready' })) } };
    _storeQueueComposerEdit(cid, edit);
    _applyQueueComposerContext(cid, edit.draft);
    _updateConvSendUI(cid);
    const input = document.getElementById('chat-input');
    if (typeof focusChatRichComposer !== 'function' || !focusChatRichComposer(input)) input?.focus();
  } catch (_) {
    // Failure to persist the local edit marker must not strand the backend
    // queue in a hold that no composer can subsequently release.
    if (!_isQueueItemEditing(cid)) {
      try { await _queueEditRequest(cid, 'cancel-edit', { task_id: taskId }); } catch (_) {}
    }
    await uiAlert(t('chat.queue_edit_failed'));
  }
  finally { releaseAttachments(); _queueComposerStarting.delete(cid); }
}
async function _finishQueueItemEdit(cid, action = 'edit') {
  const edit = _queueComposerEditFor(cid);
  if (!edit || _queueComposerSaving.has(cid)) return false;
  _persistQueueComposerEditState(cid);
  const draft = _queueComposerEditFor(cid).draft;
  const selections = typeof getChatUseSelections === 'function' ? getChatUseSelections('conversation') : [];
  if (action === 'edit' && !draft.text.trim()) { await uiAlert(t('chat.queue_edit_empty')); return false; }
  _queueComposerSaving.add(cid);
  _updateConvSendUI(cid);
  let releaseAttachments;
  try {
    let resources;
    let instruction;
    let quoteSelection = { sent: draft.references, unsent: [] };
    releaseAttachments = _chatAttachTryBeginSend(cid);
    if (!releaseAttachments) { await uiAlert(t('chat.attach_still_uploading')); return false; }
    if (action === 'edit') {
      // An upload whose reply was lost can still carry its original name.
      // Never resolve it to the displaced draft's file during preflight.
      const displaced = new Set(edit.previous.attachments?.map(item => item.name));
      if (draft.attachments.some(item => item.reused ? item.status === 'error' : displaced.has(item.name))) {
        await uiAlert(t('chat.attach_sync_failed'));
        return false;
      }
      const snapshot = await _chatAttachSnapshotForSend(cid, { onlySelected: true });
      if (!snapshot.ok) { await uiAlert(t('chat.attach_sync_failed')); return false; }
      instruction = transformWithChatUse(draft.text);
      const parts = selections.length && typeof chatUseMessagePartsFromText === 'function'
        ? chatUseMessagePartsFromText(draft.text) : null;
      if (typeof _quoteSendSelection === 'function') quoteSelection = _quoteSendSelection(draft.references);
      resources = { attachments: snapshot.names,
        ...(parts ? { queue_parts: parts } : {}),
        references: _referenceSnapshotsForQuotes(draft.references),
        todo_cards: typeof _todoCardsForQuotes === 'function' ? _todoCardsForQuotes(draft.references) : [],
        use_selections: edit.legacySelections && !selections.length && instruction === edit.original
          ? edit.legacySelections : selections,
        ...(typeof _appEditSendContext === 'function'
          ? _appEditSendContext(cid, instruction, snapshot.names) : {}),
      };
    }
    // Only uploads made in this editor are discarded on Escape/Delete. In
    // particular, a duplicate upload can point to the displaced draft.
    const discarded = action === 'edit' ? [] : draft.attachments
      .filter(item => !item.reused && !edit.previous.attachments?.some(previous => previous.name === item.name))
      .map(item => item.name);
    const data = await _queueEditRequest(cid, action, { task_id: edit.taskId,
      ...(discarded.length ? { discarded_attachments: discarded } : {}),
      ...(action === 'edit' ? { instruction, expected_instruction: edit.original, resources } : {}) });
    if (!data?.ok) { await uiAlert(_queueEditError(data?.error)); return false; }
    if (action === 'edit') {
      const messageId = data.task?.source_msg_id || data.msg?.id;
      _rememberComposerStopSource(cid, { message_id: messageId },
        { ...draft, references: quoteSelection.sent, recipient: edit.recipient });
    }
    if (edit.recovered && action === 'edit') _observeQueuedMessageResend(cid, data);
    _storeQueueComposerEdit(cid, null);
    _applyQueueComposerContext(cid, edit.previous);
    // Quotes past the reference budget were not saved with the message.
    if (quoteSelection.unsent.length && typeof _addQuote === 'function') {
      for (const quote of quoteSelection.unsent) _addQuote(cid, quote);
      if (typeof _showUnsentQuotesNotice === 'function') _showUnsentQuotesNotice(quoteSelection);
    }
    if (window.TaskBoard) window.TaskBoard.resync(cid);
    return true;
  } catch (_) { await uiAlert(t('chat.queue_edit_failed')); return false; }
  finally {
    releaseAttachments?.();
    _queueComposerSaving.delete(cid);
    _updateConvSendUI(cid);
  }
}
function _cancelQueueItemEdit(cid) { return _finishQueueItemEdit(cid, 'cancel-edit'); }
function _deleteQueueItemEdit(cid) { return _finishQueueItemEdit(cid, 'cancel'); }
