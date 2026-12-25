import { composerAccessorSource, composerDraftSource } from './composer-test-source';
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

// Regression coverage for three renderer fixes from the 2026-07-25 infra review:
// 1. _chatAttachClear revokes blob preview URLs even WITHOUT deleteFiles (the
//    normal after-send path) — before the fix each sent image/audio attachment
//    pinned its bytes in the Blob registry for the renderer's lifetime.
// 2. handleNewChatSubmit is re-entrancy-gated — before the fix a held Enter
//    (key auto-repeat) during the create round trip made TWO conversations and
//    TWO paid model runs from one composer text.
// 3. skills.js selectSkillFile drops a stale body response after the user has
//    switched skill/file (header showed B while the body showed A).

function escapeHtml(s: unknown) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
  }[c] || c));
}

const rendererRoot = path.join(__dirname, '../../src/renderer');
const conversationSource = fs.readFileSync(path.join(rendererRoot, 'modules/conversation.js'), 'utf8');
const skillsSource = fs.readFileSync(path.join(rendererRoot, 'modules/skills.js'), 'utf8');

// Wrap a vm context in a Proxy so any global identifier the module references
// but the test didn't stub resolves to a benign no-op function instead of
// throwing ReferenceError. These are 2-4K-line classic-script modules with a
// wide flat-global surface; the tests only exercise one narrow path each.
function withNoopFallback(target: any) {
  const noop = () => undefined;
  return new Proxy(target, {
    has: () => true, // shadows vm intrinsics too — get() restores them below
    get(t, key) {
      if (typeof key === 'symbol') return undefined;
      if (key in t) return t[key];
      // Real JS intrinsics (Object, Math, Reflect…) from the host realm, so
      // the blanket `has` doesn't break ordinary language-level code.
      if (key in globalThis) return (globalThis as any)[key];
      return noop;
    },
  });
}

function stubEl(extra: Record<string, any> = {}) {
  return {
    value: '', textContent: '', innerHTML: '', title: '', hidden: false, disabled: false,
    dataset: {} as Record<string, string>, style: {} as Record<string, string>,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {},
    appendChild() {}, prepend() {}, querySelector: () => null, querySelectorAll: () => [] as any[],
    focus() {}, ...extra,
  };
}

function loadConversation(overrides: Record<string, any> = {}, surface = 'PC') {
  const revoked: string[] = [];
  const elements: Record<string, any> = {};
  const context: any = {
    console, setTimeout, clearTimeout, encodeURIComponent, URLSearchParams,
    Date, JSON, Map, Set, Array, String, Number, RegExp, Promise,
    performance: { now: () => 0 },
    requestAnimationFrame: (fn: Function) => { setTimeout(fn, 0); return 1; },
    CSS: { escape: (s: string) => String(s) },
    URL: { revokeObjectURL: (u: string) => { revoked.push(u); }, createObjectURL: () => 'blob:new' },
    createLogger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
    escapeHtml,
    t: (key: string) => key,
    currentCid: '',
    _isProjectSelected: () => true,
    conversations: [],
    pendingConvs: new Map(),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      readyState: 'loading',
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [] as any[],
      getElementById: (id: string) => elements[id] || null,
      createElement: () => stubEl(),
    },
    window: { addEventListener() {}, uiIconHtml: () => '', ConversationRuntime: {} },
    ...overrides,
  };
  context.window.window = context.window;
  const proxied = withNoopFallback(context);
  vm.createContext(proxied);
  vm.runInContext(composerAccessorSource, proxied);
  vm.runInContext(fs.readFileSync(path.join(rendererRoot, 'modules/strip-structural-blocks.js'), 'utf8'), proxied);
  vm.runInContext(conversationSource, proxied);
  return { context: proxied, revoked, elements };
}

describe('local project recipient scope', () => {
  function localRoster() {
    const personal = { agent_id: 'personal', name: 'Writer', enabled: true };
    const bound = { agent_id: 'bound', name: 'Reviewer', enabled: true };
    const invoke = vi.fn(async (_channel: string, _payload: object): Promise<any> => ({
      ok: true, availableAgents: [bound],
    }));
    const { context } = loadConversation({
      currentUserId: 'owner',
      currentCid: 'local-task',
      conversations: [{ conversation_id: 'local-task', project_id: 'project-a' }],
      _agentsCache: [personal, bound],
    });
    context.window.orkas = { invoke };
    return { context, invoke, bound, personal };
  }

  it('uses the task project before the sidebar catches up and hides Agent names on account change', async () => {
    const { context, invoke } = localRoster();
    context._projectsCache = [];
    await context.validateRecipientAgainstProject('conversation', 'project-a');
    expect(invoke).toHaveBeenCalledWith('projects.bindings.list', { projectId: 'project-a' });
    expect(context._explicitMentionRecipients('@Reviewer')).toMatchObject([{ id: 'bound' }]);
    expect(context._explicitMentionRecipients('@Writer')).toEqual([]);
    context.currentUserId = 'other';
    expect(context._explicitMentionRecipients('@Reviewer')).toEqual([]);
  });

  it('never exposes personal Agents on a failed project lookup or accepts late source rows', async () => {
    const { context, invoke, bound, personal } = localRoster();
    let settle!: (answer: object) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    const pending = context.validateRecipientAgainstProject('conversation', 'project-a');
    context.conversations[0].project_id = 'project-b';
    invoke.mockResolvedValueOnce({ ok: true, availableAgents: [bound] });
    await context.validateRecipientAgainstProject('conversation', 'project-b');
    settle({ ok: true, availableAgents: [personal] });
    await pending;
    expect(context._explicitMentionRecipients('@Writer')).toEqual([]);
    expect(context._explicitMentionRecipients('@Reviewer')).toMatchObject([{ id: 'bound' }]);
    invoke.mockResolvedValueOnce({ ok: false });
    await context.validateRecipientAgainstProject('conversation', 'project-b');
    expect(context._explicitMentionRecipients('@Writer @Reviewer')).toEqual([]);
  });
});

describe('empty addressed composer requests', () => {
  it.each(['new-chat', 'conversation', 'project'].flatMap((entry) =>
    ['@commander', '@Orkas Codex', '@Orkas Codex @QuoteReviewer'].map((text) => ({ entry, text }))))(
    'keeps $text in the $entry draft without starting a send', async ({ entry, text }) => {
    let modelChecks = 0;
    let requests = 0;
    const { context, elements } = loadConversation({
      ensureModelConfigured: () => { modelChecks += 1; return false; },
      apiFetch: async () => { requests += 1; throw new Error('An empty request must not reach transport'); },
    });
    if (entry === 'project') {
      vm.runInContext(fs.readFileSync(path.join(rendererRoot, 'modules/project-detail.js'), 'utf8'), context);
      vm.runInContext("_projectDetailPid = 'p_empty'", context);
    }
    vm.runInContext("currentCid = 'c_empty'", context);
    context._agentsCache = [{ agent_id: 'codex', name: 'Orkas Codex' }, { agent_id: 'reviewer', name: 'QuoteReviewer' }];
    if (entry === 'project') {
      vm.runInContext("_composerAgentScopes.set('project', { pid: 'p_empty', account: '', ids: new Set(['codex', 'reviewer']) })", context);
    }
    const id = entry === 'conversation' ? 'chat-input' : `${entry}-chat-input`;
    const inputId = entry === 'new-chat' ? 'new-chat-input' : id;
    elements[inputId] = stubEl({ value: text });
    Object.assign(context, { _getQuotes: () => [], _chatAttachList: () => [], getChatUseSelections: () => [] });
    await (entry === 'project' ? context._submitProjectChat()
      : entry === 'conversation' ? context.handleChatSubmit() : context.handleNewChatSubmit());
    expect(modelChecks).toBe(0);
    expect(requests).toBe(0);
    expect(elements[inputId].value).toBe(text);
  });
});

it('does not send a project draft through the previous project while navigation is still loading', async () => {
  const modelCheck = vi.fn(() => false);
  const { context, elements } = loadConversation({
    _isProjectSelected: (pid: string) => pid === 'p_next',
    ensureModelConfigured: modelCheck,
  });
  vm.runInContext(fs.readFileSync(path.join(rendererRoot, 'modules/project-detail.js'), 'utf8'), context);
  vm.runInContext("_projectDetailPid = 'p_previous'", context);
  elements['project-chat-input'] = stubEl({ value: 'Use the current project brief.' });

  await context._submitProjectChat();

  expect(modelCheck).not.toHaveBeenCalled();
  expect(elements['project-chat-input'].value).toBe('Use the current project brief.');
});

describe('attachment order continuity across input surfaces', () => {
  it('retains the first selection position when duplicate uploads complete in reverse order', () => {
    const { context } = loadConversation();
    context._chatAttachSet('task-a', [
      { tempId: 'first', name: 'z-first.txt', status: 'uploading' },
      { tempId: 'middle', name: 'a-middle.txt', status: 'ready' },
      { tempId: 'last', name: 'duplicate.txt', status: 'uploading' },
    ]);
    context._chatAttachReplaceByTempId('task-a', 'last', { name: 'z-first.txt', status: 'ready' });
    context._chatAttachReplaceByTempId('task-a', 'first', { name: 'z-first.txt', status: 'ready' });
    expect(context._chatAttachList('task-a').map((item: any) => item.name)).toEqual(['z-first.txt', 'a-middle.txt']);
  });

  it.each([
    ['PC', 'main_chat'], ['PC', 'task-a'], ['PC', 'projchat-p'], ['PC', 'agent-edit-a'], ['PC', 'skill-edit-s'],
  ])('%s %s keeps selection order after reopening and a renderer reload', async (surface, cid) => {
    const saved = new Map<string, string>();
    const names = ['z-first.png', 'a-second.png', 'm-third.txt'];
    const infos = names.map((name) => ({ name, kind: 'text', bytes: 1, status: 'ready' }));
    const overrides = { currentUserId: 'owner', localStorage: {
      getItem: (key: string) => saved.get(key) || null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    }, apiFetch: async () => ({ json: async () => ({ ok: true, items: [...infos].reverse() }) }) };
    const first = loadConversation(overrides, surface).context;
    first._chatAttachSet(cid, infos);
    await first._chatAttachRefreshFromServer(cid);
    expect(first._chatAttachList(cid).map((item: any) => item.name)).toEqual(names);
    const reopened = loadConversation(overrides, surface).context;
    await reopened._chatAttachRefreshFromServer(cid);
    expect(reopened._chatAttachList(cid).map((item: any) => item.name)).toEqual(names);
    await reopened._chatAttachClear(cid);
    expect(saved.size).toBe(0);
  });

  it.each(['Agent', 'Skill'])('%s editing sends the same attachment order after refreshing the composer', async (kind) => {
    const cid = `${kind.toLowerCase()}-edit-abc`;
    const names = ['z-first.png', 'a-second.png'];
    const infos = names.map((name) => ({ name, kind: 'image', bytes: 1, status: 'ready' }));
    const { context } = loadConversation({ apiFetch: async () => ({ json: async () => ({ ok: true, items: [...infos].reverse() }) }) });
    const source = fs.readFileSync(path.join(rendererRoot, `modules/${kind.toLowerCase()}s.js`), 'utf8');
    const start = source.indexOf(`async function _build${kind}EditChatExtraBody(`);
    const end = source.indexOf(`\nfunction _ensure${kind}ChatController`, start);
    context[`_${kind.toLowerCase()}EditAttachmentCid`] = () => cid;
    vm.runInContext(source.slice(start, end), context);
    context._chatAttachSet(cid, infos);
    await context._chatAttachRefreshFromServer(cid);
    expect(await context[`_build${kind}EditChatExtraBody`]('Compare', 'abc', {})).toEqual({ attachments: names, attachment_cid: cid });
  });
});

describe('chat attachment blob URL lifecycle', () => {
  it('revokes blob preview URLs on the plain after-send clear (no deleteFiles)', async () => {
    const { context, revoked } = loadConversation();
    context._chatAttachSet('c1', [
      { name: 'a.png', kind: 'image', status: 'ready', dataUrl: 'blob:one' },
      { name: 'b.txt', kind: 'text', status: 'ready' },
      { name: 'c.png', kind: 'image', status: 'ready', dataUrl: 'chat-media://kept' },
    ]);

    await context._chatAttachClear('c1');

    // Only the blob: preview is revoked; persistent chat-media:// URLs untouched.
    expect(revoked).toEqual(['blob:one']);
    expect(context._chatAttachList('c1')).toEqual([]);
  });
});

describe('new-chat submit re-entrancy gate', () => {
  it.each(['new-chat', 'project'])('keeps one %s task when a list refresh runs during attachment adoption', async (entry) => {
    let releaseAdoption!: (value: any) => void;
    let reachedAdoption!: () => void;
    const adoptionStarted = new Promise<void>((resolve) => { reachedAdoption = resolve; });
    const original = { conversation_id: 'c_adopt_race', title: 'Initial title',
      created_at: '2026-05-15T09:00:00Z', updated_at: '2026-05-15T09:00:00Z',
      ...(entry === 'project' ? { project_id: 'p_race' } : {}) };
    const current = { ...original, title: 'Title changed while waiting', title_manually_set: true,
      updated_at: '2026-05-15T09:01:00Z', last_active_at: '2026-05-15T09:01:00Z', processing: true };
    const sends: any[] = [];
    let creates = 0;
    const { context, elements } = loadConversation({
      ensureModelConfigured: () => true,
      apiFetch: async (url: string) => {
        if (url.endsWith('/create')) {
          creates += 1;
          return { json: async () => ({ ok: true, conversation: { ...original } }) };
        }
        if (url.endsWith('/adopt')) {
          reachedAdoption();
          return new Promise((resolve) => { releaseAdoption = resolve; });
        }
        if (url.startsWith('/api/conversations/list')) return { json: async () => ({
          ok: true, conversations: [current], unprojected_pagination: { total: 1, next_offset: null },
          total: 1, next_offset: null,
        }) };
        throw new Error(`Unexpected fixture request: ${url}`);
      },
    });
    if (entry === 'project') {
      vm.runInContext(fs.readFileSync(path.join(rendererRoot, 'modules/project-detail.js'), 'utf8'), context);
      vm.runInContext("_projectDetailPid = 'p_race'", context);
    }
    Object.assign(context, {
      currentView: entry === 'project' ? 'project' : 'new-chat',
      _chatAttachTryBeginSend: () => () => {},
      _chatAttachSnapshotForSend: async () => ({ ok: true, items: [{ name: 'brief.pdf', status: 'ready' }] }),
      _recipientSnapshotForSend: () => ({ kind: 'commander' }),
      _getQuotes: () => [],
      transformWithChatUse: (text: string) => text, transformChatUseTokens: (text: string) => text,
      applyRecipientPrefix: (text: string) => text,
      _titleSeedWithoutRoutingMentions: (text: string) => text,
      _commanderMentionDisplayForSend: () => ({}),
      _autoTitle: (text: string) => text,
      getChatUseSelections: () => [], consumeChatUseSelections: () => [],
      renderConversationList() {}, loadProjects() {}, setView() {}, setChatRecipient() {},
      _renderRecipientChip() {}, _saveRecipientMap() {},
      unresolvedOssTemplatePlaceholder: () => false,
      sendInConversation: async (...args: any[]) => { sends.push(args); },
    });
    elements[entry === 'project' ? 'project-chat-input' : 'new-chat-input'] = stubEl({ value: 'Review the brief' });
    const submit = entry === 'project' ? context._submitProjectChat() : context.handleNewChatSubmit();
    await adoptionStarted;
    await context.loadConversations();
    releaseAdoption({ json: async () => ({ ok: true,
      items: [{ sourceName: 'brief.pdf', targetName: 'brief (1).pdf' }],
    }) });
    await submit;
    expect(creates).toBe(1);
    expect(context.conversations).toEqual([current]);
    expect(sends).toHaveLength(1);
    expect(sends[0].slice(0, 3)).toEqual(['c_adopt_race', 'Review the brief', {
      title_text: 'Review the brief', attachments: ['brief (1).pdf'],
    }]);
  });

  it('a second submit during the create round trip does not create a second conversation', async () => {
    const createCalls: string[] = [];
    let resolveCreate: (v: any) => void = () => {};
    const { context, elements } = loadConversation({
      ensureModelConfigured: () => true,
      _getQuotes: () => [],
      _clearQuotes: () => {},
      transformWithChatUse: (x: string) => x,
      getChatUseSelections: () => [],
      consumeChatUseSelections: () => [],
      unresolvedOssTemplatePlaceholder: () => false,
      apiFetch: (url: string) => {
        createCalls.push(url);
        return new Promise((resolve) => {
          resolveCreate = resolve;
        });
      },
      setView: () => {},
      autoGrow: () => {},
    });
    context._chatAttachTryBeginSend = () => () => {};
    context._chatAttachSnapshotForSend = async () => ({ ok: true, items: [] });
    elements['new-chat-input'] = stubEl({ value: 'hello world' });
    elements['new-chat-send-btn'] = stubEl();

    // First submit: parks on the (unresolved) create fetch with text intact.
    const first = context.handleNewChatSubmit();
    await new Promise((r) => setTimeout(r, 0));
    expect(createCalls.filter((u) => u.includes('/conversations/create'))).toHaveLength(1);

    // Key auto-repeat fires again while the first create is still in flight.
    await context.handleNewChatSubmit();
    expect(createCalls.filter((u) => u.includes('/conversations/create'))).toHaveLength(1);

    // Fail the first create: gate must release so the user can retry.
    resolveCreate({ json: async () => ({ ok: false, error: 'boom' }) });
    await first;
    // Retry submit re-enters (don't await — its create stays pending by design).
    void context.handleNewChatSubmit();
    await new Promise((r) => setTimeout(r, 0));
    expect(createCalls.filter((u) => u.includes('/conversations/create'))).toHaveLength(2);
  });
});

describe('conversation send ownership across navigation', () => {
  it.each(['attachments', 'floor', 'busy-response', 'unchanged', 'new-draft'])('keeps submission and draft ownership during %s', async (phase) => {
    const sends: any[] = [];
    const clearedDrafts: string[] = [];
    let resume!: (value?: any) => void;
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const held = new Promise<any>((resolve) => { resume = resolve; });
    const { context, elements } = loadConversation({ currentCid: 'task-a' });
    context._DRAFT_KEY = (cid: string) => `draft:${cid}`;
    vm.runInContext(composerDraftSource, context);
    const input = stubEl({ value: 'Review A' });
    elements['chat-input'] = input;
    context.ensureModelConfigured = () => true;
    context._isQueueItemEditing = () => false;
    context._getQuotes = () => [];
    context.getChatUseSelections = () => [];
    context._chatModelTelemetryContext = () => ({});
    context._readConversationTemplateAttribution = () => ({});
    context._unresolvedQuickStartPlaceholder = () => '';
    context._chatAttachSnapshotForSend = async () => {
      if (['attachments', 'unchanged', 'new-draft'].includes(phase)) { reached(); await held; }
      return { ok: true, items: [{ name: 'a.txt', status: 'ready' }], names: ['a.txt'] };
    };
    context._recipientSnapshotForSend = () => ({ kind: 'agent', id: context.currentCid, name: context.currentCid });
    context._commanderMentionDisplayForSend = () => ({});
    context._applyRecipientPrefixWithSnapshot = (text: string, recipient: any) => `@${recipient.id} ${text}`;
    context.transformWithChatUse = (text: string) => text;
    context.isConvPending = () => phase === 'busy-response';
    context._clearDraft = (cid: string) => { clearedDrafts.push(cid); };
    context._clearQuotes = () => {};
    context.autoGrow = () => {};
    context._rememberSentComposerSnapshot = () => {};
    context.sendInConversation = async (cid: string, content: string, extra: any) => {
      sends.push({ cid, content, extra });
      return { started: true };
    };
    context.apiFetch = async (url: string, options: any) => {
      sends.push({ cid: url.split('/')[3], ...JSON.parse(options.body) });
      reached();
      await held;
      return { json: async () => ({ ok: true }) };
    };
    if (phase === 'floor') {
      context.floorWait = held.then(() => ({}));
      vm.runInContext("_floorSyncByCid.set('task-a', floorWait)", context);
      context._chatAttachSnapshotForSend = async () => {
        reached();
        return { ok: true, items: [], names: [] };
      };
    }
    context._saveDraft('task-a');
    const sending = context.handleChatSubmit();
    await Promise.race([waiting, sending.then(() => {
      throw new Error('Send finished before reaching the navigation checkpoint');
    })]);
    // Let the attachment continuation reach the held floor write.
    await Promise.resolve();
    const navigates = !['unchanged', 'new-draft'].includes(phase);
    if (navigates) {
      context.currentCid = 'task-b';
      input.value = 'Unsent B draft';
    } else if (phase === 'new-draft') {
      input.value = 'Updated A draft';
      context._saveDraft('task-a'); // real composer-change listener records this edit
    }
    resume();
    await sending;
    expect(sends).toHaveLength(1);
    expect(sends[0].cid).toBe('task-a');
    expect(sends[0].content).toBe('@task-a Review A');
    expect(input.value).toBe(navigates ? 'Unsent B draft' : phase === 'new-draft' ? 'Updated A draft' : '');
    expect(clearedDrafts).toEqual(phase === 'new-draft' ? [] : ['task-a']);
    expect(vm.runInContext("_chatAttachmentSendLocks.has('task-a')", context)).toBe(false);
  });
});

describe('composer attachment send lifecycle', () => {
  function setup(entry: string, { realRecipient = false } = {}) {
    const sends: any[] = [];
    const alerts: string[] = [];
    const requests: string[] = [];
    const { context, elements } = loadConversation({ currentCid: 'task-a' });
    const recipientHandlers = {
      _recipientSnapshotForSend: context._recipientSnapshotForSend,
      _applyRecipientPrefixWithSnapshot: context._applyRecipientPrefixWithSnapshot,
    };
    if (entry === 'project') {
      vm.runInContext(fs.readFileSync(path.join(rendererRoot, 'modules/project-detail.js'), 'utf8'), context);
      vm.runInContext("_projectDetailPid = 'p_send'", context);
    }
    Object.assign(context, {
      currentView: entry,
      ensureModelConfigured: () => true,
      _isQueueItemEditing: () => false,
      _getQuotes: () => [],
      getChatUseSelections: () => [],
      _recipientSnapshotForSend: () => ({ kind: 'commander' }),
      _commanderMentionDisplayForSend: () => ({}),
      transformWithChatUse: (text: string) => text,
      transformChatUseTokens: (text: string) => text,
      applyRecipientPrefix: (text: string) => text,
      _applyRecipientPrefixWithSnapshot: (text: string) => text,
      _titleSeedWithoutRoutingMentions: (text: string) => text,
      _autoTitle: (text: string) => text,
      unresolvedOssTemplatePlaceholder: () => false,
      isConvPending: () => false,
      _rememberSentComposerSnapshot() {},
      renderConversationList() {}, loadProjects() {}, setView() {},
      _renderRecipientChip() {}, _saveRecipientMap() {},
      uiAlert: async (message: string) => { alerts.push(message); },
      sendInConversation: async (...args: any[]) => { sends.push(args); },
      apiFetch: async (url: string) => {
        requests.push(url);
        if (url.endsWith('/attachments') || url.endsWith('/adopt')) {
          return { json: async () => ({ ok: true, items: [] }) };
        }
        if (url.endsWith('/create')) return { json: async () => ({ ok: true,
          conversation: { conversation_id: 'created', created_at: '2026-10-20T00:00:00Z' },
        }) };
        throw new Error('Unexpected send request');
      },
    });
    if (realRecipient) Object.assign(context, recipientHandlers);
    const inputId = entry === 'conversation' ? 'chat-input'
      : entry === 'project' ? 'project-chat-input' : 'new-chat-input';
    elements[inputId] = stubEl({ value: 'Send this text' });
    elements[entry === 'project' ? 'project-chat-send-btn' : 'new-chat-send-btn'] = stubEl();
    const cid = entry === 'conversation' ? 'task-a' : entry === 'project' ? 'projchat-p_send' : 'main_chat';
    const submit = () => entry === 'conversation' ? context.handleChatSubmit()
      : entry === 'project' ? context._submitProjectChat() : context.handleNewChatSubmit();
    return { context, elements, inputId, cid, submit, sends, alerts, requests };
  }

  it('uses the edit hint only before the first source send and then restores the normal placeholder rules', () => {
    const h = setup('conversation');
    h.context.conversations = [{ conversation_id: h.cid, assistance: { kind: 'app_editing', title: 'Budget', sourceFileName: 'app-source.md' } }];
    let attachments: any[] = [{ name: 'app-source.md', status: 'ready' }];
    h.context._chatAttachList = () => attachments;
    h.context._updateConvInputPlaceholder(h.cid);
    expect(h.elements[h.inputId].placeholder).toBe('skills.chat_input_placeholder');
    attachments = [];
    h.context._updateConvInputPlaceholder(h.cid);
    expect(h.elements[h.inputId].placeholder).toBe('chat.input_placeholder');
    attachments = [{ name: 'app-source.md', status: 'ready', reused: true }];
    h.context._updateConvInputPlaceholder(h.cid);
    expect(h.elements[h.inputId].placeholder).toBe('chat.input_placeholder');
    h.context.isConvPending = () => true;
    h.context._activeRecipient = () => ({ kind: 'commander' });
    vm.runInContext(`_latestInFlight.set('${h.cid}', ['commander'])`, h.context);
    h.context._updateConvInputPlaceholder(h.cid);
    expect(h.elements[h.inputId].placeholder).toBe('chat.input_placeholder_queue');
  });

  it.each([false, true].flatMap(busy => ['zh', 'en'].map(lang => ({ busy, lang }))))(
    'uses English hidden app framing in $lang while preserving source and visible requirements (busy: $busy)', async ({ busy, lang }) => {
    const h = setup('conversation');
    h.context.conversations = [{ conversation_id: h.cid, assistance: {
      kind: 'app_editing', title: 'Budget', sourceFileName: 'app-source.md',
    } }];
    const table = JSON.parse(fs.readFileSync(path.join(rendererRoot, 'locales', `${lang}.json`), 'utf8'));
    h.context.t = (key: string, vars: any = {}) => String(table[key] || key)
      .replace(/\{(\w+)\}/g, (_match, name) => String(vars[name] ?? ''));
    h.context._chatAttachSet(h.cid, [{ name: 'app-source.md', status: 'ready', kind: 'text' }]);
    h.context.isConvPending = () => busy;
    const requests: any[] = [];
    h.context.apiFetch = async (url: string, options: any) => {
      if (url.endsWith('/send')) { requests.push(JSON.parse(options.body)); return { json: async () => ({ ok: true }) }; }
      return { json: async () => ({ ok: true, items: [{ name: 'app-source.md', status: 'ready', kind: 'text' }] }) };
    };
    await h.submit();
    const sent = busy ? requests[0] : { content: h.sends[0][1], ...h.sends[0][2] };
    expect(sent.content).toBe('Send this text');
    expect(sent.attachments).toEqual(['app-source.md']);
    expect(sent.model_text).toContain('Modify the interactive app "Budget". Source: attached "app-source.md":');
    expect(sent.model_text.endsWith('\nSend this text')).toBe(true);
    expect(sent.model_text).not.toContain('Prepare the app for web publication');
    expect(h.elements[h.inputId].value).toBe('');
    expect(h.context._appEditSendContext(h.cid, 'Follow-up', [])).toEqual({});
    expect(h.context._appEditSendContext('other-task', 'Normal text', ['app-source.md'])).toEqual({});
  });

  it.each(['new-chat', 'conversation', 'project'])('preserves authored attachment order through refresh and %s send', async (entry) => {
    const { context, elements, cid, submit, sends, alerts } = setup(entry);
    const names = ['image.png', 'image-20261021-122943.png', 'alpha.txt'];
    const infos = names.map((name) => ({ name, kind: name.endsWith('.png') ? 'image' : 'text', bytes: 1 }));
    const fetch = context.apiFetch;
    context.apiFetch = async (url: string) => {
      if (url.endsWith('/attachments')) return { json: async () => ({ ok: true, items: [...infos].reverse() }) };
      if (url.endsWith('/adopt')) return { json: async () => ({ ok: true,
        items: [...names].reverse().map((name) => ({ sourceName: name, targetName: `saved-${name}` })),
      }) };
      return fetch(url);
    };
    const host = entry === 'conversation' ? 'chat-attachments' : entry === 'project' ? 'project-chat-attachments' : 'new-chat-attachments';
    elements[host] = stubEl();
    context._chatAttachSet(cid, infos.map((info) => ({ ...info, status: 'ready' })));
    await context._chatAttachRefreshFromServer(cid);
    expect(context._chatAttachList(cid).map((item: any) => item.name)).toEqual(names);
    expect([...elements[host].innerHTML.matchAll(/class="chat-attach-label">([^<]+)/g)].map((m: any) => m[1])).toEqual(names);
    await submit();
    expect(alerts).toEqual([]);
    expect(sends).toHaveLength(1);
    const expected = entry === 'conversation' ? names : names.map((name) => `saved-${name}`);
    expect(sends[0][2].attachments).toEqual(expected);
    const bubble = context._renderMessageAttachmentsHtml(sends[0][2].attachments, sends[0][0]);
    expect([...bubble.matchAll(/data-attach-name="([^"]+)"/g)].map((m: any) => m[1])).toEqual(expected);
  });

  it('does not silently send just the text when a stopped attachment is missing after restart', async () => {
    const saved = new Map<string, string>();
    const cid = 'task';
    const reload = () => loadConversation({ currentUserId: 'owner', localStorage: {
      getItem: (key: string) => saved.get(key) || null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    }, apiFetch: async () => ({ json: async () => ({ ok: true, items: [] }) }) }).context;
    reload()._chatAttachSet(cid, [{ name: 'old.txt', status: 'ready', reused: true }]);
    const restored = reload();
    const reading = restored._chatAttachRefreshFromServer(cid);
    expect((await restored._chatAttachSnapshotForSend(cid)).ok).toBe(false);
    await reading;
    expect((await restored._chatAttachSnapshotForSend(cid)).ok).toBe(false);
    expect(restored._chatAttachList(cid)[0].name).toBe('old.txt');
    await restored._chatAttachRemove(cid, 0);
    expect(await restored._chatAttachSnapshotForSend(cid)).toMatchObject({ ok: true, names: [] });
  });

  it('restores only explicitly reused files for the same account and forgets them on removal', async () => {
    const saved = new Map<string, string>();
    const cid = 'task';
    const old = { name: 'old.txt', status: 'ready', reused: true };
    const fresh = { name: 'new.txt', status: 'ready' };
    const unrelated = { name: 'other.txt', status: 'ready' };
    const reload = (currentUserId = 'owner') => loadConversation({ currentUserId, localStorage: {
      getItem: (key: string) => saved.get(key) || null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    }, apiFetch: async (url: string) => ({ json: async () => ({ ok: true,
      items: url.includes('scope=all') ? [unrelated, fresh, { name: old.name }] : [fresh],
    }) }) }).context;
    reload()._chatAttachSet(cid, [old, fresh]);
    const other = reload('other');
    await other._chatAttachRefreshFromServer(cid);
    expect(other._chatAttachList(cid).map((item: any) => item.name)).toEqual(['new.txt']);
    const restored = reload();
    await restored._chatAttachRefreshFromServer(cid);
    expect((await restored._chatAttachSnapshotForSend(cid)).names).toEqual(['old.txt', 'new.txt']);
    expect(restored._chatAttachList(cid)[0].reused).toBe(true);
    await restored._chatAttachRemove(cid, 0);
    const retry = reload();
    await retry._chatAttachRefreshFromServer(cid);
    expect((await retry._chatAttachSnapshotForSend(cid)).names).toEqual(['new.txt']);
  });

  it('refreshes only the stopped selection, preserving order without restoring removed or unrelated files', async () => {
    const { context, cid } = setup('conversation');
    const old = { name: 'sent.txt', status: 'ready', kind: 'text', bytes: 1, reused: true };
    const fresh = { name: 'new.txt', status: 'ready', kind: 'text', bytes: 1 };
    context._chatAttachSet(cid, [old, fresh]);
    context.apiFetch = async (url: string) => ({ json: async () => ({ ok: true,
      items: url.includes('scope=all') ? [fresh, old, { ...old, name: 'unrelated.txt' }]
        : context._chatAttachList(cid).some((item: any) => item.reused) ? [fresh, { ...fresh, name: 'other.txt' }] : [fresh],
    }) });
    await context._chatAttachRefreshFromServer(cid);
    expect((await context._chatAttachSnapshotForSend(cid)).names).toEqual(['sent.txt', 'new.txt']);
    expect(context._chatAttachList(cid)[0].reused).toBe(true);
    context._chatAttachSet(cid, [fresh]);
    await context._chatAttachRefreshFromServer(cid);
    expect((await context._chatAttachSnapshotForSend(cid)).names).toEqual(['new.txt']);
  });

  it('keeps reused and pending files interleaved on retry and queued-message edits', async () => {
    const { context, cid } = setup('conversation');
    const names = ['z-old.png', 'b-new.png', 'a-old.png', 'c-new.png'];
    const infos = names.map((name, i) => ({ name, kind: 'image', bytes: 1, status: 'ready', reused: i % 2 === 0 }));
    context._chatAttachSet(cid, infos);
    let fail = true;
    context.apiFetch = async (url: string) => ({ json: async () => fail ? { ok: false } : {
      ok: true, items: url.includes('scope=all') ? [...infos].reverse() : [infos[3], infos[1], { name: 'recovered.txt', kind: 'text', bytes: 1 }],
    } });
    expect((await context._chatAttachSnapshotForSend(cid)).ok).toBe(false);
    expect(context._chatAttachList(cid).map((item: any) => item.name)).toEqual(names);
    fail = false;
    expect((await context._chatAttachSnapshotForSend(cid, { onlySelected: true })).names).toEqual(names);
    expect((await context._chatAttachSnapshotForSend(cid)).names).toEqual(names);
  });

  it.each(['new-chat', 'conversation', 'project'])('never adds undisplayed server files during %s send', async entry => {
    const { context, cid, submit, sends, alerts } = setup(entry);
    context.apiFetch = async (url: string) => {
      if (url.endsWith('/attachments')) return { json: async () => ({ ok: true,
        items: [{ name: 'download.csv', kind: 'text', bytes: 12 }],
      }) };
      if (url.endsWith('/create')) return { json: async () => ({ ok: true,
        conversation: { conversation_id: 'created', created_at: '2026-10-20T00:00:00Z' },
      }) };
      if (url.endsWith('/adopt')) return { json: async () => ({ ok: true, items: [] }) };
      throw new Error('Unexpected send request');
    };
    expect(context._chatAttachList(cid)).toEqual([]);
    await submit();
    expect(alerts).toEqual([]);
    expect(sends).toHaveLength(1);
    expect(sends[0][2]?.attachments || []).toEqual([]);
  });

  it.each(['new-chat', 'conversation', 'project'])('sends %s text even if attachment storage is unavailable', async (entry) => {
    const { context, submit, alerts, sends } = setup(entry);
    const fetch = context.apiFetch;
    context.apiFetch = async (url: string) => {
      if (url.endsWith('/attachments') || url.endsWith('/adopt')) throw new Error('Attachment storage unavailable');
      return fetch(url);
    };
    await submit();
    expect(alerts).toEqual([]);
    expect(sends).toHaveLength(1);
    expect(sends[0][2]?.attachments ?? []).toEqual([]);
  });

  it('keeps a selected message retryable when its file disappears during send preflight', async () => {
    const { context, cid, submit, sends, alerts } = setup('conversation');
    context._chatAttachSet(cid, [{ name: 'chosen.txt', kind: 'text', bytes: 1, status: 'ready' }]);
    await submit();
    expect(sends).toEqual([]);
    expect(alerts).toEqual(['chat.attach_sync_failed']);
    expect(context._chatAttachList(cid).map((item: any) => item.name)).toEqual(['chosen.txt']);
  });

  it.each(['attachments', 'recipient'])('keeps the draft when Stop crosses the %s check', async (phase) => {
    const { context, elements, inputId, cid, submit, sends, alerts } = setup('conversation');
    context.pendingConvs = new Map();
    context._beginTaskSurfaceAbortRefresh = () => ({ settled: false });
    context._refreshTaskSurfacesAfterAbort = () => {};
    const selected = { name: 'brief.txt', kind: 'text', bytes: 1, status: 'ready' };
    context._chatAttachSet(cid, [selected]);
    context._updateConvSidebarBadge = () => {};
    context._updateConvSendUI = () => {};
    let resume!: () => void;
    const held = new Promise<void>((resolve) => { resume = resolve; });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const fetch = context.apiFetch;
    const abortRequests: unknown[] = [];
    context.apiFetch = async (url: string, options: any) => {
      if (url.endsWith('/abort')) {
        abortRequests.push(JSON.parse(options.body || '{}'));
        return { json: async () => ({ ok: true }) };
      }
      if (url.endsWith('/attachments')) {
        reached();
        if (phase === 'attachments') await held;
        return { json: async () => ({ ok: true, items: [selected] }) };
      }
      return fetch(url, options);
    };
    if (phase === 'recipient') {
      context.floorWait = held;
      vm.runInContext("_floorSyncByCid.set('task-a', floorWait)", context);
    }
    const sending = submit();
    await waiting;
    // Let the recipient variant pass the attachment check and reach its own wait.
    if (phase === 'recipient') await new Promise((resolve) => setImmediate(resolve));
    context.abortConvStream(cid, { userInitiated: true });
    resume();
    await sending;

    expect(sends).toHaveLength(0);
    expect(alerts).toEqual([]);
    expect(elements[inputId].value).toBe('Send this text');
    expect(abortRequests).toEqual([{ keep_queue: true }]);
    await submit();
    expect(sends).toHaveLength(1);
  });

  it.each(['new-chat', 'conversation', 'project'])('ignores repeated %s submit during a selected attachment preflight', async (entry) => {
    const fixture = setup(entry);
    const { context, cid, submit, sends, alerts, requests } = fixture;
    const selected = { name: 'brief.txt', kind: 'text', bytes: 1, status: 'ready' };
    context._chatAttachSet(cid, [selected]);
    const fetch = context.apiFetch;
    let resume!: () => void;
    const held = new Promise<void>((resolve) => { resume = resolve; });
    context.apiFetch = async (url: string) => {
      if (url.endsWith('/attachments')) {
        await held;
        requests.push(url);
        return { json: async () => ({ ok: true, items: [selected] }) };
      }
      if (url.endsWith('/adopt')) return { json: async () => ({
        ok: true, items: [{ sourceName: selected.name, targetName: selected.name }],
      }) };
      return fetch(url);
    };
    const first = submit();
    await submit();
    resume();
    await first;
    expect(alerts).toEqual([]);
    expect(sends).toHaveLength(1);
    expect(requests.filter((url) => url.endsWith('/attachments'))).toHaveLength(1);
    expect(sends[0][1]).toBe('Send this text');
  });

  it.each(['new-chat', 'conversation', 'project'])('allows a %s retry after preparation throws with no attachments', async (entry) => {
    const { context, elements, inputId, cid, submit, sends, alerts, requests } = setup(entry);
    const references = context._quoteSendSelection;
    context._quoteSendSelection = () => { throw new Error('Preparation interrupted'); };
    await expect(submit()).rejects.toThrow('Preparation interrupted');
    expect(elements[inputId].value).toBe('Send this text');
    expect(sends).toEqual([]);
    expect(requests.some((url) => url.endsWith('/create'))).toBe(false);
    expect(vm.runInContext(`_chatAttachmentSendLocks.has('${cid}')`, context)).toBe(false);
    context._quoteSendSelection = references;
    await submit();
    expect(alerts).toEqual([]);
    expect(sends).toHaveLength(1);
  });

  it.each(['new-chat', 'conversation', 'project'])('keeps the %s draft blocked until an actual attachment operation completes', async (entry) => {
    const { context, elements, inputId, cid, submit, sends, alerts, requests } = setup(entry);
    // File reads and native picking begin before there is an attachment chip.
    const finish = context._chatAttachBeginOperation(cid);
    await submit();
    expect(alerts).toEqual(['chat.attach_still_uploading']);
    expect(requests).toEqual([]);
    expect(sends).toEqual([]);
    expect(elements[inputId].value).toBe('Send this text');
    finish();
    await submit();
    expect(sends).toHaveLength(1);
    expect(alerts).toHaveLength(1);
  });

  it('does not submit a busy conversation twice while its send response is pending', async () => {
    const { context, elements, inputId, submit, sends, alerts, requests } = setup('conversation');
    context.isConvPending = () => true;
    const fetch = context.apiFetch;
    let resume!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const held = new Promise<void>((resolve) => { resume = resolve; });
    context.apiFetch = async (url: string) => {
      if (!url.endsWith('/send')) return fetch(url);
      requests.push(url);
      reached();
      await held;
      return { json: async () => ({ ok: true }) };
    };
    const first = submit();
    await Promise.race([waiting, first.then(() => {
      throw new Error('Send finished before reaching the held response');
    })]);
    await submit();
    resume();
    await first;
    expect(alerts).toEqual([]);
    expect(requests.filter((url) => url.endsWith('/send'))).toHaveLength(1);
    expect(sends).toEqual([]);
    expect(elements[inputId].value).toBe('');
  });

  it.each([false, true])('reuses the original submission after settlement (automatic recipient change: %s)', async (automaticChange) => {
    const { context, cid, elements, inputId, submit, sends, requests } = setup('conversation', { realRecipient: true });
    const fetch = context.apiFetch;
    const bodies: Array<Record<string, unknown>> = [];
    const notices: string[] = [];
    let busy = true;
    context.isConvPending = () => busy;
    context.uiToast = (notice: string) => notices.push(notice);
    context._confirmConversationSend = vi.fn(async () => ({ status: 'unconfirmed' }));
    context.apiFetch = async (url: string, options: { body: string }) => {
      if (!url.endsWith('/send')) return fetch(url);
      requests.push(url);
      bodies.push(JSON.parse(options.body));
      if (bodies.length === 1) throw new Error('Controlled interruption before admission');
      return { json: async () => ({ ok: true }) };
    };

    await submit();
    expect(elements[inputId].value).toBe('Send this text');
    expect(notices).toEqual(['chat.send_unconfirmed']);
    if (automaticChange) {
      context._rememberServerFloor(cid, { active_recipient: 'next-agent', active_recipient_revision: 1 });
      await context._evaluateAutoRecipient(cid);
      expect(context.getChatRecipient('conversation').id).toBe('next-agent');
    }
    busy = false;
    await submit();
    expect(bodies[1]).toEqual({ ...bodies[0], retry_submission_started_at: expect.any(Number) });
    expect(context._confirmConversationSend).toHaveBeenCalledTimes(2);
    expect(sends).toEqual([]);
    expect(elements[inputId].value).toBe('');

    busy = true;
    elements[inputId].value = 'Send this text';
    await submit();
    expect(bodies[2].client_msg_id).not.toBe(bodies[0].client_msg_id);
    expect(bodies[2]).not.toHaveProperty('retry_submission_started_at');
  });

  it.each([
    { oldReceipt: 'accepted', chooseWhileSending: false },
    { oldReceipt: 'unconfirmed', chooseWhileSending: false },
    { oldReceipt: 'accepted', chooseWhileSending: true },
  ])('sends unchanged text to the newly selected recipient (old receipt: $oldReceipt, changed while sending: $chooseWhileSending)', async ({ oldReceipt, chooseWhileSending }) => {
    const { context, elements, inputId, cid, submit } = setup('conversation', { realRecipient: true });
    const agent = { kind: 'agent', id: 'review-agent', name: 'QuoteAnalyst' };
    elements[inputId].dispatchEvent = () => true;
    context._rememberServerFloor(cid, { active_recipient: agent.id, active_recipient_revision: 1 });
    await context._evaluateAutoRecipient(cid);
    expect(context.getChatRecipient('conversation').id).toBe(agent.id);
    context.isConvPending = () => true;
    context.uiToast = () => {};
    context._confirmConversationSend = vi.fn(async () => ({ status: oldReceipt }));
    const fetch = context.apiFetch;
    const posts: Array<Record<string, unknown>> = [];
    let posted!: () => void;
    let settle!: () => void;
    const firstPost = new Promise<void>(resolve => { posted = resolve; });
    const firstResponse = new Promise<void>(resolve => { settle = resolve; });
    context.apiFetch = async (url: string, options: { body: string }) => {
      if (url.endsWith('/floor')) return { json: async () => ({ ok: true }) };
      if (!url.endsWith('/send')) return fetch(url, options);
      posts.push(JSON.parse(options.body));
      if (posts.length !== 1) return { json: async () => ({ ok: true }) };
      posted();
      if (chooseWhileSending) await firstResponse;
      return { json: async () => ({ ok: false, send_receipt: 'unconfirmed' }) };
    };

    const sending = submit();
    try {
      await (chooseWhileSending ? Promise.race([firstPost, sending]) : sending);
      expect(posts[0]).toMatchObject({ content: 'Send this text' });
      context._toggleComposerRecipient('conversation', agent);
      expect(context.getChatRecipient('conversation').kind).toBe('commander');
      expect(elements[inputId].value).toBe('Send this text');
    } finally {
      settle();
      await sending;
    }
    await submit();

    expect(posts).toHaveLength(2);
    expect(posts[1]).toMatchObject({ content: '@commander Send this text' });
    expect(posts[1].client_msg_id).not.toBe(posts[0].client_msg_id);
    expect(posts[1]).not.toHaveProperty('retry_submission_started_at');
    expect(context._confirmConversationSend).not.toHaveBeenCalled();
    expect(elements[inputId].value).toBe('');
  });
});

describe('skill file body staleness guard', () => {
  function loadSkills() {
    const bodies: Record<string, any> = {};
    const pending: Record<string, (v: any) => void> = {};
    const elements: Record<string, any> = {
      'skills-detail-body': stubEl(),
      'skills-detail-name': stubEl(),
      'skills-detail-source': stubEl(),
      'skills-detail-content': stubEl(),
      'skills-chat-col': stubEl(),
    };
    const context: any = {
      console, setTimeout, clearTimeout, encodeURIComponent, URLSearchParams,
      Date, JSON, Map, Set, Array, String, Number, RegExp, Promise,
      createLogger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
      escapeHtml,
      t: (key: string) => key,
      getLang: () => 'en',
      pickDesc: () => '',
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      apiFetch: (url: string) => new Promise((resolve) => {
        const m = /file=([^&]+)/.exec(url);
        const file = m ? decodeURIComponent(m[1]) : url;
        pending[file] = resolve;
      }),
      document: {
        readyState: 'loading',
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [] as any[],
        getElementById: (id: string) => elements[id] || null,
        createElement: () => stubEl(),
      },
      window: { addEventListener() {} },
      _renderSourceMetaHtml: () => '',
      _mountDetailCategorySelect: () => {},
    };
    context.window.window = context.window;
    const proxied = withNoopFallback(context);
    vm.createContext(proxied);
  vm.runInContext(composerAccessorSource, proxied);
    vm.runInContext(skillsSource, proxied);
    return { context: proxied, elements, pending, bodies };
  }

  it('a slower earlier file response never overwrites the newer selection body', async () => {
    const { context, elements, pending } = loadSkills();
    context._skillsCache = [{ id: 's1', source: 'custom', name: 'S1' }];

    const selA = context.selectSkillFile('custom', 's1', 'a.md', null);
    const selB = context.selectSkillFile('custom', 's1', 'b.md', null);
    await new Promise((r) => setTimeout(r, 0));

    // b.md resolves first (fast), then a.md's stale response arrives late.
    pending['b.md']({ json: async () => ({ ok: true, content: 'BODY-B', ext: 'md' }) });
    await new Promise((r) => setTimeout(r, 0));
    const afterB = String(elements['skills-detail-body'].innerHTML || elements['skills-detail-body'].textContent || '');

    pending['a.md']({ json: async () => ({ ok: true, content: 'BODY-A', ext: 'md' }) });
    await Promise.allSettled([selA, selB]);

    const finalBody = String(elements['skills-detail-body'].innerHTML || elements['skills-detail-body'].textContent || '');
    expect(afterB).toBe(finalBody); // A's late reply changed nothing
    expect(finalBody).not.toContain('BODY-A');
  });
});

describe('submitted composer ownership across asynchronous sends', () => {
  function loadSender(busy: boolean, delayed: 'attachments' | 'send') {
    const stored = new Map<string, string>();
    const sent: any[] = [];
    const alerts: string[] = [];
    let release!: (response: any) => void;
    const blocked = new Promise((resolve) => { release = resolve; });
    let entered!: () => void;
    const reachedBoundary = new Promise<void>((resolve) => { entered = resolve; });
    const { context, elements } = loadConversation({
      currentCid: 'c1',
      ensureModelConfigured: () => true,
      _DRAFT_KEY: (cid: string) => `draft_${cid}`,
      localStorage: {
        getItem: (key: string) => stored.get(key) || null,
        setItem: (key: string, value: string) => { stored.set(key, value); },
        removeItem: (key: string) => { stored.delete(key); },
      },
      uiAlert: async (message: string) => { alerts.push(message); },
    });
    vm.runInContext(fs.readFileSync(path.join(rendererRoot, 'modules/queue-draft.js'), 'utf8'), context);
    elements['chat-input'] = stubEl({ value: 'First message' });
    const input = elements['chat-input'];
    const firstQuote = { sourceCid: 'source', msgId: 'first', text: 'First reference' };
    const laterQuote = { sourceCid: 'source', msgId: 'later', text: 'Later reference' };
    context._addQuote('c1', firstQuote);
    context._chatAttachSet('c1', [{ name: 'brief.pdf', status: 'ready' }]);
    context.isConvPending = () => busy;
    context._recipientSnapshotForSend = () => ({ kind: 'agent', id: context.currentCid === 'c1' ? 'author' : 'designer' });
    context._commanderMentionDisplayForSend = () => ({});
    context._composerEffectiveDispatchMode = () => null;
    context._applyRecipientPrefixWithSnapshot = (text: string, recipient: any) => `${recipient.id}: ${text}`;
    context.transformWithChatUse = (text: string) => text;
    context.getChatUseSelections = () => [];
    context.sendInConversation = async (cid: string, content: string, extra: any) => {
      sent.push({ cid, content, ...extra });
    };
    context.apiFetch = async (url: string, options: any) => {
      if (url.endsWith('/attachments')) {
        if (delayed === 'attachments') { entered(); await blocked; }
        return { json: async () => ({ ok: true, items: [{ name: 'brief.pdf', kind: 'pdf', bytes: 10 }] }) };
      }
      sent.push({ cid: decodeURIComponent(url.split('/')[3]), ...JSON.parse(options.body) });
      if (delayed === 'send' && sent.length === 1) { entered(); return { json: () => blocked }; }
      return { json: async () => ({ ok: true }) };
    };
    return { context, input, stored, sent, alerts, laterQuote, release, reachedBoundary };
  }

  it.each([
    { busy: true, delayed: 'send' as const },
    { busy: true, delayed: 'attachments' as const },
    { busy: false, delayed: 'attachments' as const },
  ])('preserves the next draft during $delayed while busy=$busy', async ({ busy, delayed }) => {
    const s = loadSender(busy, delayed);
    const first = s.context.handleChatSubmit();
    await s.reachedBoundary;
    s.input.value = 'Next message';
    s.context._addQuote('c1', s.laterQuote);
    s.context._saveDraft('c1');
    s.release({ ok: true });
    await first;

    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ cid: 'c1', content: 'author: First message', attachments: ['brief.pdf'] });
    expect(s.sent[0].references.map((q: any) => q.source_msg_id)).toEqual(['first']);
    expect(s.input.value).toBe('Next message');
    expect(s.context._getQuotes('c1').map((q: any) => q.msgId)).toEqual(['later']);
    expect(s.context._chatAttachList('c1')).toEqual([]);
    expect(s.context._readDraftData('c1')).toMatchObject({ text: 'Next message', references: [{ msgId: 'later' }] });
    expect(s.alerts).toEqual([]);
  });

  it.each([true, false])('keeps the destination and other conversation draft after navigation while busy=%s', async (busy) => {
    const s = loadSender(busy, 'attachments');
    const first = s.context.handleChatSubmit();
    await s.reachedBoundary;
    s.context.currentCid = 'c2';
    s.input.value = 'Other conversation draft';
    s.context._addQuote('c2', s.laterQuote);
    // Navigation preserves the submitted quote objects from this draft.
    s.context.currentCid = 'c1';
    s.context._restoreDraft('c1');
    s.context.currentCid = 'c2';
    s.context._restoreDraft('c2');
    s.release({ ok: true });
    await first;

    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ cid: 'c1', content: 'author: First message' });
    expect(s.input.value).toBe('Other conversation draft');
    expect(s.context._readDraftData('c2')).toMatchObject({ text: 'Other conversation draft' });
    expect(s.context._readDraftData('c1')).toEqual({});
    expect(s.context._getQuotes('c2').map((q: any) => q.msgId)).toEqual(['later']);
  });

  it('keeps a quote removed and added again while the original send waits', async () => {
    const s = loadSender(false, 'attachments');
    const first = s.context.handleChatSubmit();
    await s.reachedBoundary;
    s.context._removeQuoteAt('c1', 0);
    s.context._addQuote('c1', { sourceCid: 'source', msgId: 'first', text: 'Quoted again' });
    s.release({ ok: true });
    await first;

    expect(s.sent[0].references[0]).toMatchObject({ source_msg_id: 'first', text: 'First reference' });
    expect(s.context._getQuotes('c1')).toEqual([expect.objectContaining({ msgId: 'first', text: 'Quoted again' })]);
    expect(s.context._readDraftData('c1').references).toEqual([expect.objectContaining({ msgId: 'first', text: 'Quoted again' })]);
  });

  it('retains the submitted draft and attachments when the busy send is rejected, then allows retry', async () => {
    const s = loadSender(true, 'send');
    const first = s.context.handleChatSubmit();
    await s.reachedBoundary;
    s.release({ ok: false, admission_rejected: true, error: 'injected rejection' });
    await first;
    expect(s.input.value).toBe('First message');
    expect(s.context._getQuotes('c1').map((q: any) => q.msgId)).toEqual(['first']);
    expect(s.context._chatAttachList('c1').map((a: any) => a.name)).toEqual(['brief.pdf']);
    expect(s.alerts).toEqual(['chat.send_failed']);
    await s.context.handleChatSubmit();
    expect(s.sent).toHaveLength(2);
    expect(s.input.value).toBe('');
    expect(s.context._getQuotes('c1')).toEqual([]);
    expect(s.context._chatAttachList('c1')).toEqual([]);
    expect(s.context._readDraftData('c1')).toEqual({});
    expect(s.alerts).toHaveLength(1);
  });
});

describe('draft references and queued edits across navigation', () => {
  const quote = (msgId: string) => ({ sourceCid: 'source', sourceTitle: 'Source', msgId, text: msgId });
  function open(stored = new Map<string, string>()) {
    const { context: w, elements } = loadConversation({
      currentCid: 'A', currentUserId: 'user', _DRAFT_KEY: (cid: string) => 'draft:' + cid,
      localStorage: { getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) },
    });
    vm.runInContext(composerDraftSource, w);
    const input = elements['chat-input'] = stubEl();
    const requests: any[] = [];
    Object.assign(w, {
      _renderQuotePreview: vi.fn(), _exitMessageSelection: vi.fn(), _updateConvSendUI: vi.fn(),
      getChatRecipient: () => ({ kind: 'commander' }), getChatUseSelections: () => [],
      setChatUseSelection: vi.fn(), setChatRecipient: vi.fn(), transformWithChatUse: (text: string) => text,
      setView: (_view: string, cid: string) => {
        w._flushDraftSave(w.currentCid);
        w.currentCid = cid;
        w._restoreDraft(cid);
      },
      apiFetch: async (url: string, options: any) => {
        if (url.endsWith('/attachments')) return { json: async () => ({ ok: true, items: [{ name: 'copy.pdf' }] }) };
        requests.push({ url, ...JSON.parse(options.body) });
        return { json: async () => ({ ok: true, message: { id: 'm', text: 'queued' } }) };
      },
    });
    return { w, input, stored, requests };
  }

  it('does not restore a removed message or to-do when the last keystroke flushes', () => {
    const { w, input } = open();
    w._addQuote('A', quote('private'));
    w._addQuote('A', { kind: 'todo', todo: { project_id: 'p', task_id: 't' } });
    input.value = 'send only this';
    w._saveDraft('A');
    w._removeQuoteAt('A', 1);
    w._removeQuoteAt('A', 0);
    w.setView('conversation', 'B');
    w.setView('conversation', 'A');
    expect(input.value).toBe('send only this');
    expect(w._getQuotes('A')).toEqual([]);
  });

  it('keeps a deliberately re-added source but consumes other sent quotes after navigation', () => {
    const { w, stored } = open();
    w._addQuote('A', quote('once'));
    w._addQuote('A', quote('again'));
    const submitted = w._getQuotes('A').slice();
    w.setView('conversation', 'B');
    w.setView('conversation', 'A');
    w._removeQuoteAt('A', 1);
    w._addQuote('A', quote('again'));
    w._consumeSubmittedQuotes('A', submitted);
    const fresh = open(stored);
    fresh.w._restoreDraft('A');
    expect(fresh.w._getQuotes('A').map((r: any) => r.msgId)).toEqual(['again']);
  });

  it.each([false, true])('appends to the unopened destination after relaunch (queue edit %s)', async editing => {
    const { w, input, stored } = open();
    if (editing) await w._startQueueItemEdit('A', 'job');
    w._addQuote('A', quote('old'));
    input.value = 'keep me';
    w._saveDraft('A');
    w.setView('conversation', 'B');
    const fresh = open(stored);
    fresh.w.currentCid = 'B';
    await fresh.w._transferSelectedReferences('A', [quote('new'), quote('new')]);
    expect(fresh.input.value).toBe('keep me');
    expect(fresh.w._getQuotes('A').map((r: any) => r.msgId)).toEqual(['old', 'new']);
    if (editing) {
      expect(await fresh.w._finishQueueItemEdit('A')).toBe(true);
      expect(fresh.requests[0].resources.references.map((r: any) => r.source_msg_id)).toEqual(['old', 'new']);
    }
  });

  it.each(['background', 'typing', 'return early'])('saves the confirmed file after %s during a queued upload', async mode => {
    const { w, input, requests } = open();
    await w._startQueueItemEdit('A', 'job');
    let finish!: () => void;
    w.window.orkas = { importLocalFiles: (_kind: string, _files: any[], opts: any) => {
      opts.onResolved([0]);
      return new Promise(resolve => { finish = () => resolve({ ok: true,
        files: [{ index: 0, ok: true, info: { name: 'copy.pdf', kind: 'pdf', bytes: 10 } }] }); });
    } };
    const upload = w._chatAttachUpload('A', [{ name: 'source.pdf', size: 10 }]);
    input.value = 'amended';
    w._saveDraft('A');
    if (mode !== 'typing') w.setView('conversation', 'B');
    if (mode === 'return early') {
      w.setView('conversation', 'A');
      expect(await w._finishQueueItemEdit('A')).toBe(false);
    }
    finish();
    await upload;
    w.setView('conversation', 'B');
    w.setView('conversation', 'A');
    expect(w._chatAttachHasPendingWork('A')).toBe(false);
    expect(await w._finishQueueItemEdit('A')).toBe(true);
    expect(requests[1]).toMatchObject({ instruction: 'amended', resources: { attachments: ['copy.pdf'] } });
  });

  it.each(['uploading', 'deleting'])('can abandon an interrupted %s edit after restart without deleting an uncertain file', async status => {
    const { w, stored } = open();
    await w._startQueueItemEdit('A', 'job');
    w._chatAttachSet('A', [{ name: 'uncertain.pdf', status }]);
    const fresh = open(stored);
    fresh.w._restoreDraft('A');
    expect(await fresh.w._finishQueueItemEdit('A')).toBe(false);
    expect(await fresh.w._cancelQueueItemEdit('A')).toBe(true);
    expect(fresh.requests).toEqual([{ url: '/api/conversations/A/tasks/cancel-edit', task_id: 'job' }]);
  });
});
