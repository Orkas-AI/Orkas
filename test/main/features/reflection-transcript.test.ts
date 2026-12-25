import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-transcript-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(() => {
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadModule() {
  return import('../../../src/main/features/reflection-transcript');
}

// ── Test helpers ────────────────────────────────────────────────────────

interface ConvSpec {
  cid: string;
  agentId: string;
  title?: string;
  createdAt?: string;
  projectId?: string;
}

function writeConv(uid: string, spec: ConvSpec): { sessionId: string; gmemberSessionId: string } {
  const idxPath = path.join(tmpDir, uid, 'cloud', 'chats', '_index.json');
  fs.mkdirSync(path.dirname(idxPath), { recursive: true });
  let list: any[] = [];
  if (fs.existsSync(idxPath)) list = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  const sessionId = `gconv-${spec.cid}`;
  list.unshift({
    conversation_id: spec.cid,
    title: spec.title || `t-${spec.cid}`,
    kind: spec.agentId ? 'agent_run' : 'normal',
    agent_id: spec.agentId,
    skill_id: '',
    session_id: sessionId,
    ...(spec.projectId ? { project_id: spec.projectId } : {}),
    created_at: spec.createdAt || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  fs.writeFileSync(idxPath, JSON.stringify(list));
  return {
    sessionId,
    gmemberSessionId: `gmember-${spec.cid}-${spec.agentId}`,
  };
}

function writeSessionJsonl(uid: string, sessionId: string, lines: any[]): void {
  const file = path.join(tmpDir, uid, 'cloud', 'sessions', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function userMsg(text: string, ts: number, from = 'user', to = 'commander'): any {
  return {
    role: 'user',
    content: [{ type: 'text', text: `<msg from="${from}" to="${to}">\n${text}\n</msg>` }],
    ts,
  };
}

function agentMsg(text: string, ts: number): any {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    ts,
  };
}

function writeSignalsJsonl(uid: string, signals: any[], date?: Date): void {
  // Match source: signalsDailyFile() uses local YMD, not UTC.
  const d = date || new Date();
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const file = path.join(tmpDir, uid, 'local', 'signals', `${ymd}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, signals.map((s) => JSON.stringify(s)).join('\n') + '\n');
}

function sig(overrides: any): any {
  return {
    id: `sig_${Math.random().toString(36).slice(2)}`,
    ts: new Date().toISOString(),
    source: 'event',
    cid: 'c1',
    aid: 'agent-x',
    turn_id: 't1',
    context_ref: { msg_ids: [] },
    extractor_version: 'event@1.0',
    ...overrides,
  };
}

// ── estimateTokens ──────────────────────────────────────────────────────

describe('reflection-transcript › estimateTokens', () => {
  it('uses ~4 chars/token for English text', async () => {
    const mod = await loadModule();
    // "hello world" = 11 chars / 4 ≈ 3 tokens
    expect(mod.estimateTokens('hello world')).toBe(3);
  });

  it('uses the conservative 1.5 token/char capacity unit', async () => {
    const mod = await loadModule();
    // Four CJK characters consume six estimated capacity tokens.
    expect(mod.estimateTokens('你好世界')).toBe(6);
  });

  it('handles mixed Chinese / English correctly', async () => {
    const mod = await loadModule();
    // Six ASCII characters / 4 + two CJK characters * 1.5 = 4.5 → 5.
    expect(mod.estimateTokens('hello 世界')).toBe(5);
  });

  it('returns 0 for empty string', async () => {
    const mod = await loadModule();
    expect(mod.estimateTokens('')).toBe(0);
  });

  it('charges CJK punctuation at the CJK rate, not the Latin one', async () => {
    const mod = await loadModule();
    // 。、「」 are as common as the ideographs around them in real Chinese
    // text; the previous local classifier missed that range and billed them
    // at 4-chars-per-token, under-counting every Chinese transcript.
    expect(mod.estimateTokens('。、「」')).toBe(mod.estimateTokens('你好世界'));
  });

  it('uses the same unit as the context budget', async () => {
    const mod = await loadModule();
    const { estimateToolResultTokens } = await import('../../../src/main/util/tool-result-cap');
    const chinese = '这是一段用于反思的中文记录。';
    expect(mod.estimateTokens(chinese)).toBe(estimateToolResultTokens(chinese));
  });
});

// ── parseMsgWrapper / extractors (pure) ─────────────────────────────────

describe('reflection-transcript › parseMsgWrapper', () => {
  it('extracts from + inner text from a well-formed wrapper', async () => {
    const { _internals } = await loadModule();
    const r = _internals.parseMsgWrapper('<msg from="user" to="commander">\nhello\n</msg>');
    expect(r).toEqual({ from: 'user', to: ['commander'], inner: 'hello' });
  });

  it('treats unwrapped text as user (defensive default)', async () => {
    const { _internals } = await loadModule();
    const r = _internals.parseMsgWrapper('raw legacy text');
    expect(r.from).toBe('user');
    expect(r.inner).toBe('raw legacy text');
  });

  it('extracts non-user from (e.g. commander dispatch)', async () => {
    const { _internals } = await loadModule();
    const r = _internals.parseMsgWrapper('<msg from="commander" to="agent-x">dispatch payload</msg>');
    expect(r.from).toBe('commander');
  });
});

describe('reflection-transcript › extractUserEntries', () => {
  it('keeps role=user text messages where from=user', async () => {
    const { _internals } = await loadModule();
    const entries = _internals.extractUserEntries([
      userMsg('hello', 100, 'user', 'commander'),
      userMsg('dispatched payload', 200, 'commander', 'agent-x'),  // not user
    ]);
    expect(entries.length).toBe(1);
    expect(entries[0].text).toBe('hello');
    expect(entries[0].kind).toBe('user');
  });

  it('skips messages without ts', async () => {
    const { _internals } = await loadModule();
    const entries = _internals.extractUserEntries([
      { role: 'user', content: [{ type: 'text', text: '<msg from="user" to="commander">x</msg>' }] },
    ]);
    expect(entries.length).toBe(0);
  });

  it('drops tool_result content blocks (no false positives)', async () => {
    const { _internals } = await loadModule();
    const entries = _internals.extractUserEntries([
      {
        role: 'user',
        content: [{ type: 'tool_result', toolUseId: 'a', content: 'output', isError: false }],
        ts: 100,
      },
    ]);
    expect(entries.length).toBe(0);
  });
});

describe('reflection-transcript › extractAgentEntries', () => {
  it('keeps role=assistant text only, skipping thinking/tool_use', async () => {
    const { _internals } = await loadModule();
    const entries = _internals.extractAgentEntries([
      {
        role: 'assistant',
        ts: 100,
        content: [
          { type: 'thinking', thinking: 'noise' },
          { type: 'tool_use', name: 'bash', input: {} },
          { type: 'text', text: 'the actual reply' },
        ],
      },
    ]);
    expect(entries.length).toBe(1);
    expect(entries[0].text).toBe('the actual reply');
  });

  it('preserves complete agent replies beyond 800 characters', async () => {
    const mod = await loadModule();
    const long = 'X'.repeat(2000);
    const entries = mod._internals.extractAgentEntries([
      { role: 'assistant', ts: 100, content: [{ type: 'text', text: long }] },
    ]);
    expect(entries.length).toBe(1);
    expect(entries[0].text).toBe(long);
  });

  it('skips messages with only tool_use / thinking (no text)', async () => {
    const { _internals } = await loadModule();
    const entries = _internals.extractAgentEntries([
      { role: 'assistant', ts: 100, content: [{ type: 'tool_use', name: 'bash' }] },
    ]);
    expect(entries.length).toBe(0);
  });
});

// ── renderSignalEntry ───────────────────────────────────────────────────

describe('reflection-transcript › renderSignalEntry', () => {
  it('renders silence as a system entry', async () => {
    const { _internals } = await loadModule();
    const e = _internals.renderSignalEntry(sig({ type: 'silence' }));
    expect(e?.kind).toBe('system');
    expect(e?.text).toContain('no user response');
  });

  it('distinguishes a submitted default from a blank field in the reflection transcript', async () => {
    const { _internals } = await loadModule();
    const { buildFormLeftBlankSignals } = await import('../../../src/main/features/expert_signals/extractors/event');
    const signals = buildFormLeftBlankSignals({
      cid: 'c1', aid: 'a1', turn_id: 't1', msg_id: 'm1',
      fields: [{ id: 'budget', default: 'confirm', required: true }, { id: 'note' }],
      values: { budget: 'confirm', note: '' },
    });
    const text = signals.map(event => _internals.renderSignalEntry(sig(event))?.text);
    expect(text[0]).toMatch(/budget.*default|default.*budget/i);
    expect(text[0]).not.toMatch(/blank/i);
    expect(text[1]).toContain('blank');
  });

  it('renders form_left_blank distinguishing required field', async () => {
    const { _internals } = await loadModule();
    const required = _internals.renderSignalEntry(sig({
      type: 'form_left_blank',
      metadata: { input_id: 'budget', was_required: true },
    }));
    expect(required?.text).toContain('required field');
    expect(required?.text).toContain('budget');

    const optional = _internals.renderSignalEntry(sig({
      type: 'form_left_blank',
      metadata: { input_id: 'note', was_required: false },
    }));
    expect(optional?.text).not.toContain('required');
  });

  it('returns null for non-system signal types', async () => {
    const { _internals } = await loadModule();
    expect(_internals.renderSignalEntry(sig({ type: 'correction' as any }))).toBeNull();
    expect(_internals.renderSignalEntry(sig({ type: 'tool_failure' as any }))).toBeNull();
  });
});

// ── buildTranscript (I/O) ───────────────────────────────────────────────

describe('reflection-transcript › buildTranscript', () => {
  it('labels the projects the caller chooses and reports them for the batch', async () => {
    for (const [cid, projectId] of [['c1', 'p_private'], ['c2', 'p_shared'], ['c3', undefined]] as const) {
      const { sessionId } = writeConv(TEST_UID, { cid, agentId: '', title: `Task ${cid}`, createdAt: '2026-11-20T08:00:00.000Z', projectId });
      writeSessionJsonl(TEST_UID, sessionId, [userMsg(`question ${cid}`, 100), agentMsg(`answer ${cid}`, 200)]);
    }
    const mod = await loadModule();
    const labelled = await mod.buildTranscript(TEST_UID, '_default', 0, undefined,
      { projectLabel: (pid) => pid === 'p_shared' ? undefined : pid });
    expect(labelled.stats.convsIncluded).toBe(3);
    expect(labelled.text).toContain('### c1 — Task c1 (2026-11-20) · project p_private');
    expect(labelled.text).toContain('### c2 — Task c2 (2026-11-20)\n');
    expect(labelled.text).toContain('### c3 — Task c3 (2026-11-20)\n');
    expect(labelled.text).not.toContain('p_shared');
    expect(labelled.projectIds).toEqual(['p_private']);

    const plain = await mod.buildTranscript(TEST_UID, '_default', 0);
    expect(plain.text).not.toContain('· project');
    expect(plain.projectIds).toEqual([]);
  });

  it('returns empty when no matching conversations exist', async () => {
    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, '_default', Date.now() - 86400000);
    expect(r.text).toBe('');
    expect(r.stats.convsIncluded).toBe(0);
  });

  it('flags an unreadable source instead of reporting an empty window', async () => {
    // An empty transcript drives a terminal decision upstream (the window is
    // consumed and the baseline advances), so a failed read must be
    // distinguishable from a genuinely quiet window — otherwise one bad read
    // silently discards whatever activity it was hiding.
    vi.doMock('../../../src/main/features/chats', () => ({
      listConversations: async () => { throw new Error('index unreadable'); },
    }));
    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, '_default', 0);

    expect(r.text).toBe('');
    expect(r.unavailable).toBe(true);
    vi.doUnmock('../../../src/main/features/chats');
  });

  it('reports a genuinely quiet window as available and empty', async () => {
    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, '_default', Date.now() - 86400000);

    expect(r.text).toBe('');
    expect(r.unavailable).toBeUndefined();
  });

  it('joins gconv user msgs with gmember agent replies in time order', async () => {
    const { sessionId, gmemberSessionId } = writeConv(TEST_UID, { cid: 'c1', agentId: 'agent-x' });
    writeSessionJsonl(TEST_UID, sessionId, [
      userMsg('first question', 100, 'user', 'commander'),
      userMsg('follow up', 300, 'user', 'commander'),
    ]);
    writeSessionJsonl(TEST_UID, gmemberSessionId, [
      agentMsg('first answer', 200),
      agentMsg('second answer', 400),
    ]);

    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, 'agent-x', 0);

    expect(r.stats.convsIncluded).toBe(1);
    // Order: 100 user, 200 agent, 300 user, 400 agent
    const i1 = r.text.indexOf('first question');
    const i2 = r.text.indexOf('first answer');
    const i3 = r.text.indexOf('follow up');
    const i4 = r.text.indexOf('second answer');
    expect(i1).toBeGreaterThan(0);
    expect(i1).toBeLessThan(i2);
    expect(i2).toBeLessThan(i3);
    expect(i3).toBeLessThan(i4);
  });

  it('withdraws legacy evidence when a contributing member session changes', async () => {
    const { sessionId, gmemberSessionId } = writeConv(TEST_UID, { cid: 'legacy', agentId: 'agent-x' });
    writeSessionJsonl(TEST_UID, sessionId, [userMsg('question', 100)]);
    writeSessionJsonl(TEST_UID, gmemberSessionId, [agentMsg('first answer', 200)]);
    const { buildTranscript, reflectionWindowsCurrent } = await loadModule();
    const selected = await buildTranscript(TEST_UID, 'agent-x', 0, 5000, { progress: {} });
    expect(selected.text).toContain('first answer');
    expect(await reflectionWindowsCurrent(TEST_UID, 'agent-x', selected.windows!)).toBe(true);
    writeSessionJsonl(TEST_UID, gmemberSessionId, [agentMsg('revised answer', 200)]);
    expect(await reflectionWindowsCurrent(TEST_UID, 'agent-x', selected.windows!)).toBe(false);
  });

  it('uses gconv assistant for _default agent (no gmember)', async () => {
    const { sessionId } = writeConv(TEST_UID, { cid: 'c-default', agentId: '' });
    writeSessionJsonl(TEST_UID, sessionId, [
      userMsg('q', 100, 'user', 'commander'),
      agentMsg('commander reply (no gmember)', 200),
    ]);
    // Deliberately do NOT write a gmember file.

    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, '_default', 0);

    expect(r.stats.convsIncluded).toBe(1);
    expect(r.text).toContain('commander reply');
  });

  it('drops conversations whose newest msg predates sinceMs', async () => {
    const { sessionId, gmemberSessionId } = writeConv(TEST_UID, { cid: 'c-old', agentId: 'agent-x' });
    writeSessionJsonl(TEST_UID, sessionId, [
      userMsg('old', 100, 'user', 'commander'),
    ]);
    writeSessionJsonl(TEST_UID, gmemberSessionId, [
      agentMsg('old reply', 200),
    ]);

    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, 'agent-x', 10_000); // sinceMs > all msg ts

    expect(r.stats.convsIncluded).toBe(0);
  });

  it('reads the oldest settled conversations first and leaves the rest for a later batch', async () => {
    const mod = await loadModule();
    for (let i = 0; i < 7; i++) {
      const cid = `c${i}`;
      const { sessionId, gmemberSessionId } = writeConv(TEST_UID, { cid, agentId: 'agent-x' });
      const baseTs = 1_000 + i * 1_000;  // ascending by index
      writeSessionJsonl(TEST_UID, sessionId, [userMsg(`q${i} ` + 'x'.repeat(4000), baseTs, 'user', 'commander')]);
      writeSessionJsonl(TEST_UID, gmemberSessionId, [agentMsg(`a${i}`, baseTs + 100)]);
    }

    // Room for about three of these conversations.
    const r = await mod.buildTranscript(TEST_UID, 'agent-x', 0, 3_500);
    expect(r.stats.convsConsidered).toBe(7);
    expect(r.stats.convsIncluded).toBe(3);
    expect(r.text).toContain('q0');
    expect(r.text).toContain('q2');
    expect(r.text).not.toContain('q3');
    // Later conversations are not cropped into this batch; they wait.
    expect(r.text).not.toContain('omitted');
    expect(r.through).toEqual({ ms: 3_100, cid: 'c2' });
    expect(r.remaining).toBe(4);

    // The next batch starts exactly where this one ended.
    const next = await mod.buildTranscript(TEST_UID, 'agent-x', r.through!.ms, 3_500, { afterCid: r.through!.cid });
    expect(next.text).toContain('q3');
    expect(next.text).not.toContain('q2');
    expect(next.through).toEqual({ ms: 6_100, cid: 'c5' });
    expect(next.remaining).toBe(1);
  });

  it('crops only a first conversation larger than the whole budget, keeping its newest messages', async () => {
    const { sessionId } = writeConv(TEST_UID, { cid: 'big', agentId: '' });
    writeSessionJsonl(TEST_UID, sessionId, [
      userMsg('OLDEST ' + 'x'.repeat(8000), 100), agentMsg('newest reply', 200),
    ]);
    const { sessionId: s2 } = writeConv(TEST_UID, { cid: 'small', agentId: '' });
    writeSessionJsonl(TEST_UID, s2, [userMsg('later small', 300)]);
    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, '_default', 0, 500);
    expect(r.text).toContain('newest reply');
    expect(r.text).not.toContain('OLDEST');
    expect(r.text).not.toContain('later small');
    expect(r.through).toEqual({ ms: 200, cid: 'big' });
    expect(r.remaining).toBe(1);
  });

  it('skips conversations that have not been quiet for the idle window', async () => {
    const { sessionId } = writeConv(TEST_UID, { cid: 'busy', agentId: '' });
    writeSessionJsonl(TEST_UID, sessionId, [userMsg('still going', 5_000)]);
    const { sessionId: s2 } = writeConv(TEST_UID, { cid: 'settled', agentId: '' });
    writeSessionJsonl(TEST_UID, s2, [userMsg('done earlier', 1_000)]);
    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, '_default', 0, mod.MAX_TOKENS, { idleBeforeMs: 2_000 });
    expect(r.text).toContain('done earlier');
    expect(r.text).not.toContain('still going');
    expect(r.remaining).toBe(0);
  });

  it('treats a conversation at the cursor time as read only up to the cursor id', async () => {
    for (const cid of ['t-a', 't-b']) {
      const { sessionId } = writeConv(TEST_UID, { cid, agentId: '' });
      writeSessionJsonl(TEST_UID, sessionId, [userMsg(`same moment ${cid}`, 1_000)]);
    }
    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, '_default', 1_000, mod.MAX_TOKENS, { afterCid: 't-a' });
    expect(r.text).toContain('same moment t-b');
    expect(r.text).not.toContain('same moment t-a');
    const legacy = await mod.buildTranscript(TEST_UID, '_default', 1_000);
    expect(legacy.stats.convsIncluded).toBe(0);
  });

  it('injects whitelisted system events at the right cid + ts', async () => {
    const { sessionId, gmemberSessionId } = writeConv(TEST_UID, { cid: 'c1', agentId: 'agent-x' });
    writeSessionJsonl(TEST_UID, sessionId, [userMsg('q', 100, 'user', 'commander')]);
    writeSessionJsonl(TEST_UID, gmemberSessionId, [agentMsg('a', 200)]);

    const blankTs = new Date(150).toISOString();
    const silenceTs = new Date(250).toISOString();
    writeSignalsJsonl(TEST_UID, [
      sig({ type: 'form_left_blank', cid: 'c1', aid: 'agent-x', ts: blankTs, metadata: { input_id: 'budget', was_required: true } }),
      sig({ type: 'silence', cid: 'c1', aid: 'agent-x', ts: silenceTs }),
      sig({ type: 'correction', cid: 'c1', aid: 'agent-x', ts: blankTs }), // NOT inlined
    ]);

    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, 'agent-x', 0);

    expect(r.text).toContain('required field "budget" blank');
    expect(r.text).toContain('no user response');
    // Correction signal must NOT be inlined (deferred to future critic / weekly review).
    expect(r.text).not.toMatch(/system event.*correction/);
    // Time order: q(100) → form_left_blank(150) → a(200) → silence(250)
    const iQ = r.text.indexOf('q\n') >= 0 ? r.text.indexOf('q\n') : r.text.indexOf('q');
    const iBlank = r.text.indexOf('blank');
    const iA = r.text.indexOf('a\n') >= 0 ? r.text.indexOf('a\n') : r.text.indexOf(']\na');
    const iSilence = r.text.indexOf('no user response');
    expect(iQ).toBeLessThan(iBlank);
    expect(iBlank).toBeLessThan(iA);
    expect(iA).toBeLessThan(iSilence);
  });

  it('filters convs by agent_id (different agent gets nothing)', async () => {
    const a = writeConv(TEST_UID, { cid: 'c1', agentId: 'agent-x' });
    const b = writeConv(TEST_UID, { cid: 'c2', agentId: 'agent-y' });
    writeSessionJsonl(TEST_UID, a.sessionId, [userMsg('for x', 100, 'user', 'commander')]);
    writeSessionJsonl(TEST_UID, a.gmemberSessionId, [agentMsg('x reply', 200)]);
    writeSessionJsonl(TEST_UID, b.sessionId, [userMsg('for y', 300, 'user', 'commander')]);
    writeSessionJsonl(TEST_UID, b.gmemberSessionId, [agentMsg('y reply', 400)]);

    const mod = await loadModule();
    const rx = await mod.buildTranscript(TEST_UID, 'agent-x', 0);
    expect(rx.text).toContain('for x');
    expect(rx.text).not.toContain('for y');

    const ry = await mod.buildTranscript(TEST_UID, 'agent-y', 0);
    expect(ry.text).toContain('for y');
    expect(ry.text).not.toContain('for x');
  });

  it('counts a legacy conversation started with the agent before it replied', async () => {
    const { sessionId } = writeConv(TEST_UID, { cid: 'c1', agentId: 'agent-x' });
    writeSessionJsonl(TEST_UID, sessionId, [userMsg('lone q', 100, 'user', 'commander')]);
    // No gmember file written — agent never responded yet.

    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, 'agent-x', 0);
    expect(r.stats.convsIncluded).toBe(1);
    expect(r.text).toContain('lone q');
    // Another agent still gets nothing from it.
    expect((await mod.buildTranscript(TEST_UID, 'agent-y', 0)).stats.convsIncluded).toBe(0);
  });

  it('finds a conversation a named agent joined through the synced roster, without a local member session', async () => {
    writeConv(TEST_UID, { cid: 'roster', agentId: '' });
    const idxPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', '_index.json');
    const list = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    Object.assign(list[0], { agent_ids: ['target'], commander_in_chat: true, participant_summary_updated_at: list[0].updated_at });
    fs.writeFileSync(idxPath, JSON.stringify(list));
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageReadFile(TEST_UID, 'roster');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      { id: 'a', ts: new Date(100).toISOString(), from: 'user', to: ['commander'], text: 'please analyse' },
      { id: 'b', ts: new Date(200).toISOString(), from: 'target', to: ['user'], text: 'analysis done on another device' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, 'target', 0);
    expect(r.stats.convsIncluded).toBe(1);
    expect(r.text).toContain('analysis done on another device');
  });

  it('includes convs where agent was dispatched into another agent\'s conv', async () => {
    // c1 was started by "other-agent" but commander dispatched "target"
    // via plan_set, so gmember-c1-target.jsonl exists even though
    // conv.agent_id === "other-agent".
    const a = writeConv(TEST_UID, { cid: 'c1', agentId: 'other-agent' });
    writeSessionJsonl(TEST_UID, a.sessionId, [
      userMsg('find me a target agent for analysis', 100, 'user', 'commander'),
    ]);
    // Write target's gmember file directly (mimics plan_set dispatch).
    writeSessionJsonl(TEST_UID, 'gmember-c1-target', [
      agentMsg('here is the analysis from target', 200),
    ]);

    const mod = await loadModule();
    const r = await mod.buildTranscript(TEST_UID, 'target', 0);

    expect(r.stats.convsIncluded).toBe(1);
    expect(r.text).toContain('here is the analysis from target');
    // gconv user voice is included regardless of which agent the msg addressed.
    expect(r.text).toContain('find me a target agent');
  });
});

// ── listAgentGmemberFiles (filesystem-driven discovery) ─────────────────

describe('reflection-transcript › listAgentGmemberFiles', () => {
  it('returns empty when sessions directory does not exist', async () => {
    const mod = await loadModule();
    // No conv / session files written → sessions dir may not exist yet.
    expect(mod.listAgentGmemberFiles(TEST_UID, 'whatever')).toEqual([]);
  });

  it('matches gmember-<cid>-<aid>.jsonl by suffix (cid may contain dashes)', async () => {
    writeSessionJsonl(TEST_UID, 'gmember-abc-def-agent-x', [agentMsg('hi', 100)]);
    writeSessionJsonl(TEST_UID, 'gmember-uuid-with-many-dashes-agent-x', [agentMsg('hi', 100)]);
    writeSessionJsonl(TEST_UID, 'gmember-other-agent-y', [agentMsg('hi', 100)]);

    const mod = await loadModule();
    const found = mod.listAgentGmemberFiles(TEST_UID, 'agent-x');
    const cids = found.map((x) => x.cid).sort();
    expect(cids).toEqual(['abc-def', 'uuid-with-many-dashes']);
  });

  it('ignores non-matching files (gconv, ephemeral, etc.)', async () => {
    writeSessionJsonl(TEST_UID, 'gconv-c1', [userMsg('q', 100)]);
    writeSessionJsonl(TEST_UID, 'reflect-abc', [agentMsg('r', 100)]);
    writeSessionJsonl(TEST_UID, 'gmember-c1-target', [agentMsg('a', 100)]);

    const mod = await loadModule();
    const found = mod.listAgentGmemberFiles(TEST_UID, 'target');
    expect(found.length).toBe(1);
    expect(found[0].cid).toBe('c1');
  });

  it('returns empty for empty agentId (defensive)', async () => {
    const mod = await loadModule();
    expect(mod.listAgentGmemberFiles(TEST_UID, '')).toEqual([]);
  });
});


describe('reflection evidence budget and complete conversation', () => {
  const section = (id: string, created: number, messages: Array<[number, string]>) => ({
    conv: { conversation_id: id, title: id, created_at: new Date(created).toISOString() } as any,
    entries: messages.map(([ts, text]) => ({ ts, text, kind: 'user' as const })),
  });

  it('removes oldest messages from the oldest task, even if its last activity is newest', async () => {
    const { _internals, estimateTokens } = await loadModule();
    const result = _internals.fitTranscript([
      section('new-task', 200, [[210, 'new task message']]),
      section('old-task', 100, [[110, 'FIRST ' + 'x'.repeat(1000)], [900, 'old task latest message']]),
    ], 2, 'agent-x', 0, 180);
    expect(result.text).not.toContain('FIRST');
    expect(result.text).toContain('old task latest message');
    expect(result.text).toContain('new task message');
    expect(result.text.indexOf('old task latest')).toBeLessThan(result.text.indexOf('new task message'));
    expect(result.text).toContain('Earlier messages omitted');
    expect(estimateTokens(result.text)).toBeLessThanOrEqual(180);
    expect(result.stats.convsIncluded).toBe(2);
  });

  it('continues to the next task only after exhausting messages in the oldest task', async () => {
    const { _internals } = await loadModule();
    const result = _internals.fitTranscript([
      section('old', 100, [[101, 'old ' + 'x'.repeat(1000)], [102, 'old tail ' + 'x'.repeat(1000)]]),
      section('new', 200, [[201, 'new first ' + 'x'.repeat(1000)], [202, 'new tail']]),
    ], 2, '_default', 0, 150);
    expect(result.text).not.toContain('old tail');
    expect(result.text).not.toContain('new first');
    expect(result.text).toContain('new tail');
    expect(result.stats.convsIncluded).toBe(1);
  });

  it('preserves a whole answer even when its question was removed; no protected first interaction', async () => {
    const { _internals } = await loadModule();
    const task = section('task', 100, [[101, 'question ' + 'x'.repeat(2000)], [102, 'answer']]);
    task.entries[1].kind = 'agent' as any;
    const result = _internals.fitTranscript([task], 1, '_default', 0, 160);
    expect(result.text).not.toContain('question');
    expect(result.text).toContain('answer');
  });

  it.each([0, 100, Number.NaN])('does not emit an oversized last message with budget %s', async (budget) => {
    const { _internals } = await loadModule();
    const result = _internals.fitTranscript([section('task', 100, [[101, 'x'.repeat(10000)]])], 1, '_default', 0, budget);
    expect(result.text).toBe('');
    expect(result.capacityExceeded).toBe(true);
    expect(result.stats.convsConsidered).toBe(1);
  });

  it('enforces the fixed 150K ceiling across all tasks, including CJK and annotation costs', async () => {
    const { _internals, estimateTokens } = await loadModule();
    const sections = Array.from({ length: 5 }, (_, i) => section(`task-${i}`, 100 + i,
      [[200 + i * 2, `FIRST-${i} ` + '中'.repeat(21000)], [201 + i * 2, `LAST-${i} ` + 'x'.repeat(12000)]]));
    const result = _internals.fitTranscript(sections, 5, '_default', 0, 999999);
    expect(result.text).not.toContain('FIRST-0');
    expect(result.text).toContain('LAST-0');
    expect(result.text).toContain('FIRST-1');
    expect(result.text).toContain('LAST-4');
    expect(estimateTokens(result.text)).toBeLessThanOrEqual(150000);
    expect(result.stats.convsIncluded).toBe(5);
  });

  it('keeps every complete message and omits no content when exactly within budget', async () => {
    const { _internals, estimateTokens } = await loadModule();
    const make = () => [section('task', 100, [[101, 'full answer ' + 'x'.repeat(4000)]])];
    const first = _internals.fitTranscript(make(), 1, '_default', 0, 10000);
    const exact = _internals.fitTranscript(make(), 1, '_default', 0, estimateTokens(first.text));
    expect(exact.text).toBe(first.text);
    expect(exact.text).not.toContain('omitted');
  });

  it('includes all legacy actors and pre-window messages without truncating their replies', async () => {
    const { sessionId, gmemberSessionId } = writeConv(TEST_UID, { cid: 'legacy-all', agentId: 'agent-x' });
    writeSessionJsonl(TEST_UID, sessionId, [userMsg('initial requirement', 100), agentMsg('commander reply', 200)]);
    writeSessionJsonl(TEST_UID, gmemberSessionId, [agentMsg('agent x reply', 400)]);
    writeSessionJsonl(TEST_UID, 'gmember-legacy-all-agent-y', [agentMsg('Y'.repeat(2000), 300)]);
    const result = await (await loadModule()).buildTranscript(TEST_UID, 'agent-x', 350);
    expect(result.text).toContain('initial requirement');
    expect(result.text).toContain('commander reply');
    expect(result.text).toContain('agent-y]');
    expect(result.text).toContain('Y'.repeat(2000));
    expect(result.text).toContain('agent x reply');
  });

  it('resumes tied activity in the same ID order used to select a batch', async () => {
    const mod = await loadModule();
    const ids = ['Z', ...Array.from({ length: mod.MAX_CONVS }, (_, i) => 'a' + String(i).padStart(2, '0'))];
    for (const cid of ids) {
      const { gmemberSessionId } = writeConv(TEST_UID, { cid, agentId: 'agent-x' });
      writeSessionJsonl(TEST_UID, gmemberSessionId, [agentMsg('message for ' + cid, 300)]);
    }
    const first = await mod.buildTranscript(TEST_UID, 'agent-x', 200);
    expect(first.remaining).toBe(1);
    const next = await mod.buildTranscript(TEST_UID, 'agent-x', first.through!.ms, mod.MAX_TOKENS,
      { afterCid: first.through!.cid });
    expect(next.stats.convsIncluded).toBe(1);
    expect(next.remaining).toBe(0);
    expect(first.stats.convsIncluded + next.stats.convsIncluded).toBe(ids.length);
  });

  it.each(['conversations', 'signals'])('keeps private %s read errors out of transcript diagnostics', async boundary => {
    const logger = await import('../../../src/main/logger');
    const warn = vi.fn();
    const scoped = vi.spyOn(logger, 'createLogger').mockReturnValue({ warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() });
    const mod = await loadModule();
    const chats = await import('../../../src/main/features/chats');
    const signals = await import('../../../src/main/features/expert_signals');
    const marker = 'private-transcript-fixture';
    writeConv(TEST_UID, { cid: 'task', agentId: 'agent-x' });
    const error = Object.assign(new Error(marker), { name: marker, code: marker });
    const failure = boundary === 'conversations' ? vi.spyOn(chats, 'listConversations').mockRejectedValue(error)
      : vi.spyOn(signals, 'querySignalsForUser').mockRejectedValue(error);
    try {
      const result = await mod.buildTranscript(TEST_UID, 'agent-x', 200);
      expect(Boolean(result.unavailable)).toBe(boundary === 'conversations');
      expect(warn).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('uid=' + TEST_UID);
    } finally { failure.mockRestore(); scoped.mockRestore(); }
  });

  it('keeps the cursor pending when an older legacy message file cannot be read', async () => {
    const older = writeConv(TEST_UID, { cid: 'older', agentId: 'agent-x' });
    const newer = writeConv(TEST_UID, { cid: 'newer', agentId: 'agent-x' });
    writeSessionJsonl(TEST_UID, newer.gmemberSessionId, [agentMsg('newer dialogue', 400)]);
    const file = path.join(tmpDir, TEST_UID, 'cloud', 'sessions', older.gmemberSessionId + '.jsonl');
    fs.mkdirSync(file);
    const mod = await loadModule();
    const blocked = await mod.buildTranscript(TEST_UID, 'agent-x', 200);
    expect(blocked.unavailable).toBe(true);
    expect(blocked.through).toBeUndefined();
    fs.rmdirSync(file);
    writeSessionJsonl(TEST_UID, older.gmemberSessionId, [agentMsg('older dialogue', 300)]);
    const recovered = await mod.buildTranscript(TEST_UID, 'agent-x', 200);
    expect(recovered.stats.convsIncluded).toBe(2);
    expect(recovered.text).toContain('older dialogue');
  });

  it('retains the reading position while the legacy membership directory is unreadable', async () => {
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    for (const [cid, agentId, ms] of [['older', '', 300], ['newer', 'agent-x', 400]] as const) {
      writeConv(TEST_UID, { cid, agentId });
      const file = conversationMessageReadFile(TEST_UID, cid);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ id: cid, ts: new Date(ms).toISOString(),
        from: 'user', to: ['agent-x'], text: cid }) + '\n');
    }
    const sessions = path.join(tmpDir, TEST_UID, 'cloud', 'sessions');
    writeSessionJsonl(TEST_UID, 'gmember-older-agent-x', []);
    fs.renameSync(sessions, sessions + '-saved');
    fs.writeFileSync(sessions, '');
    const mod = await loadModule();
    const blocked = await mod.buildTranscript(TEST_UID, 'agent-x', 200);
    expect(blocked.unavailable).toBe(true);
    expect(blocked.through).toBeUndefined();

    fs.unlinkSync(sessions);
    fs.renameSync(sessions + '-saved', sessions);
    const recovered = await mod.buildTranscript(TEST_UID, 'agent-x', 200);
    expect(recovered.stats.convsIncluded).toBe(2);
    expect(recovered.through).toEqual({ ms: 400, cid: 'newer' });
  });

  it('does not revive deleted canonical dialogue from an old member session', async () => {
    const { gmemberSessionId } = writeConv(TEST_UID, { cid: 'deleted', agentId: 'agent-x' });
    writeSessionJsonl(TEST_UID, gmemberSessionId, [agentMsg('MUST STAY DELETED', 300)]);
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageReadFile(TEST_UID, 'deleted');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ id: 'gone', ts: new Date(300).toISOString(), from: 'agent-x', to: ['user'],
      text: '', deleted_at: new Date(400).toISOString() }) + '\n');
    const result = await (await loadModule()).buildTranscript(TEST_UID, 'agent-x', 200);
    expect(result.text).toBe('');
    expect(result.capacityExceeded).toBeUndefined();
  });

  it('reads full canonical dialogue before the activity window, including every actor, without private process', async () => {
    const { gmemberSessionId } = writeConv(TEST_UID, { cid: 'full', agentId: 'agent-x' });
    writeSessionJsonl(TEST_UID, gmemberSessionId, [agentMsg('STALE PRIVATE COPY', 300)]);
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageReadFile(TEST_UID, 'full');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const records = [
      { id: 'a', ts: new Date(100).toISOString(), from: 'user', to: ['commander'], text: 'original request',
        todo_cards: [{ project_id: '', task_id: 't_123456abcdef', status: 'todo', content: 'PRIVATE forwarded snapshot' }] },
      { id: 'b', ts: new Date(200).toISOString(), from: 'agent-y', to: ['user'], text: 'other agent ' + 'Y'.repeat(2000),
        process: [{ type: 'event', event: { stream: 'thinking', data: { text: 'PRIVATE THOUGHT' } } }] },
      { id: 'c', ts: new Date(300).toISOString(), from: 'agent-x', to: ['user'], text: 'current reply' },
      { id: 'd', ts: new Date(400).toISOString(), from: 'user', to: ['commander'], text: 'DELETED', deleted_at: new Date().toISOString() },
    ];
    fs.writeFileSync(file, records.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const mod = await loadModule();
    const result = await mod.buildTranscript(TEST_UID, 'agent-x', 250);
    expect(result.text).toContain('original request');
    expect(result.text).toContain('agent-y]');
    expect(result.text).toContain('Y'.repeat(2000));
    expect(result.text).toContain('agent-x]');
    expect(result.text).not.toMatch(/PRIVATE|DELETED/);
    expect(fs.readFileSync(file, 'utf8')).toContain('DELETED');
    const trimmed = await mod.buildTranscript(TEST_UID, 'agent-x', 250, 180);
    expect(trimmed.text).not.toContain('original request');
    expect(trimmed.text).not.toContain('other agent');
    expect(trimmed.text).toContain('current reply');
  });
});

describe('reflection-transcript › selection rule', () => {
  it('reads only unread, settled, idle conversations, breaking time ties by id', async () => {
    const { isUnreadSettledConversation: rule } = await loadModule();
    const conv = (id: string, processing = false) => ({ conversation_id: id, processing });
    expect(rule(conv('b'), 2_000, { ms: 1_000 })).toBe(true);
    expect(rule(conv('b'), 1_000, { ms: 1_000 })).toBe(false);
    expect(rule(conv('b'), 1_000, { ms: 1_000, cid: 'a' })).toBe(true);
    expect(rule(conv('a'), 1_000, { ms: 1_000, cid: 'a' })).toBe(false);
    expect(rule(conv('b'), 2_000, { ms: 1_000 }, 1_500)).toBe(false);
    expect(rule(conv('b', true), 2_000, { ms: 1_000 })).toBe(false);
    expect(rule(conv('b'), Number.NaN, { ms: 1_000 })).toBe(false);
  });

  it('treats the roster as a preliminary scope and excludes legacy bindings from Commander', async () => {
    const { conversationBelongsToAgent: owns } = await loadModule();
    const none = new Set<string>();
    const c = (extra: Record<string, unknown>) => ({ conversation_id: 'c', agent_id: '', ...extra }) as any;
    expect(owns(c({}), '_default', none)).toBe(true);
    expect(owns(c({ agent_id: 'legacy' }), '_default', none)).toBe(false);
    expect(owns(c({ agent_ids: ['x'] }), 'x', none)).toBe(true);
    expect(owns(c({ agent_ids: ['x'] }), 'y', none)).toBe(false);
    expect(owns(c({}), 'y', new Set(['c']))).toBe(true);
  });

  it('includes old session requests to a specialist in the global review', async () => {
    const { sessionId } = writeConv(TEST_UID, { cid: 'legacy-routing', agentId: '' });
    const messages = [agentMsg('old response', 100), userMsg('writer only', 200, 'user', 'writer')];
    writeSessionJsonl(TEST_UID, sessionId, messages);
    const { buildTranscript } = await loadModule();
    expect((await buildTranscript(TEST_UID, '_default', 100)).text).toContain('writer only');
    writeSessionJsonl(TEST_UID, sessionId, [...messages, userMsg('both actors', 300, 'user', 'writer,commander')]);
    expect((await buildTranscript(TEST_UID, '_default', 100)).text).toContain('both actors');
  });
});

describe('reflection-transcript › participant scope', () => {
  async function task(cid: string, rows: any[], agentIds: string[] = []) {
    writeConv(TEST_UID, { cid, agentId: '', title: `Task ${cid}` });
    if (agentIds.length) {
      const idxPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', '_index.json');
      const list = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      Object.assign(list[0], { agent_ids: agentIds, commander_in_chat: true, participant_summary_updated_at: list[0].updated_at });
      fs.writeFileSync(idxPath, JSON.stringify(list));
    }
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageReadFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  }
  const row = (id: string, ms: number, from: string, text: string, extra: Record<string, unknown> = {}) =>
    ({ id, ts: new Date(ms).toISOString(), from, to: from === 'user' ? ['commander'] : ['user'], text, ...extra });

  it('keeps global review incremental and limits specialist review to active participants', async () => {
    const { buildTranscript } = await loadModule();
    const cid = 'handoff';
    const actors = ['_default', 'writer', 'editor'];
    await task(cid, [
      row('a', 100, 'commander', 'coordinate', { to: ['writer', 'editor'] }),
      row('b', 101, 'editor', 'first draft'),
    ], actors.slice(1));
    const review = (actor: string, since: number, progress = {}) =>
      buildTranscript(TEST_UID, actor, since, undefined, { progress });
    const previous = await Promise.all(actors.map(actor => review(actor, 0)));
    for (const result of previous) expect(result.text).toContain('first draft');
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    fs.appendFileSync(conversationMessageReadFile(TEST_UID, cid), [
      row('c', 102, 'user', 'ask writer about commander', { to: ['writer'] }),
      row('d', 103, 'commander', 'removed', { deleted_at: 'gone' }),
      row('e', 104, 'writer', 'revised'),
    ].map(record => JSON.stringify(record) + '\n').join(''));
    const skipped = await review('editor', 101, previous[2].progress);
    expect(skipped.text).toBe('');
    expect(skipped.windows ?? []).toHaveLength(0);
    expect(skipped.remaining).toBe(0);
    for (const i of [0, 1]) {
      const result = await review(actors[i], 101, previous[i].progress);
      expect(result.text).toContain('ask writer');
      expect(result.text).toContain('revised');
      expect(result.text).not.toMatch(/first draft|removed/);
      expect(result.windows?.[0].before).toBe(2);
      expect((await review(actors[i], 104, result.progress)).text).toBe('');
    }
    expect((await review('editor', 101)).text).toBe('');
  });

  it('binds history to the reviewing actor and batch even when another live chat has the same search term', async () => {
    const { buildTranscript } = await loadModule();
    const { createChatHistoryTool } = await import('../../../src/main/model/core-agent/chat-history-tools');
    await task('shared', [row('a', 100, 'writer', 'decision from writer')], ['writer']);
    await task('private', [row('b', 150, 'user', 'decision from commander')]);
    const lookup = async (agentId: string) => {
      const { windows } = await buildTranscript(TEST_UID, agentId, 0, 5000, { progress: {} });
      const tool = createChatHistoryTool({ userId: TEST_UID, reflection: { agentId, windows: windows! } });
      return (cid: string) => tool.execute({ action: 'search', query: 'decision', cid }, { state: {} } as any);
    };
    const commander = await lookup('_default');
    const writer = await lookup('writer');
    expect((await commander('private')).content).toContain('decision from commander');
    expect((await commander('shared')).content).toContain('decision from writer');
    expect((await writer('shared')).content).toContain('decision from writer');
    expect((await writer('private')).isError).toBe(true);
    await task('later', [row('c', 200, 'user', 'decision outside this batch')]);
    expect((await commander('later')).isError).toBe(true);
  });

  it('includes a private task addressed only to a specialist in global review', async () => {
    await task('solo', [row('a', 100, 'user', 'question', { to: ['writer'] }),
      row('b', 110, 'writer', 'reply')], ['writer']);
    const { buildTranscript } = await loadModule();
    expect((await buildTranscript(TEST_UID, '_default', 0)).text).toContain('question');
    expect((await buildTranscript(TEST_UID, 'writer', 0)).text).toContain('question');
  });

});

describe('incremental reflection and on-demand evidence', () => {
  async function fixture() {
    writeConv(TEST_UID, { cid: 'increment', agentId: '' });
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageReadFile(TEST_UID, 'increment');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const save = (texts: string[]) => fs.writeFileSync(file, texts.map((text, i) => JSON.stringify({
      id: 'row' + i, from: 'user', to: ['commander'], ts: new Date(100 + i).toISOString(), text,
      ...(i === 1 ? { deleted_at: 'gone' } : {}),
      process: [{ type: 'progress', text: 'hidden-process' }],
    })).join('\n') + '\n');
    const before = ['first option', 'deleted', 'second option'];
    save(before);
    const { buildTranscript } = await loadModule();
    const first = await buildTranscript(TEST_UID, '_default', 0, 5000, { progress: {} });
    save([...before, 'choose second']);
    const second = await buildTranscript(TEST_UID, '_default', 102, 5000, { progress: first.progress });
    return { first, second, save, before, buildTranscript };
  }

  it('fits earlier evidence only after fresh work, retaining its exact scope and progress', async () => {
    const { first, second, buildTranscript } = await fixture();
    const row = { cid: 'increment', before: 0, end: first.progress!.increment };
    const read = (budget: number, item: typeof row & { projectId?: string } = row) => buildTranscript(TEST_UID, '_default', 102, budget,
      { progress: first.progress, deferred: [item] });
    const combined = await read(5000);
    expect(combined.text).toContain('first option');
    expect(combined.text.match(/choose second/g)).toHaveLength(1);
    expect(combined.text).not.toMatch(/deleted|hidden-process/);
    expect(combined.progress).toEqual(second.progress);
    expect(combined.through).toEqual(second.through);
    expect(combined.includedDeferred).toEqual([row]);
    const tight = await read(second.stats.estimatedTokens + 22);
    expect(tight.text).toBe(second.text);
    expect(tight.includedDeferred?.length ?? 0).toBe(0);
    expect((await read(5000, { ...row, end: { ...row.end, digest: 'a'.repeat(64) } })).text).toBe(second.text);
    expect((await read(5000, { ...row, projectId: 'another' })).text).toBe(second.text);
    const idle = await buildTranscript(TEST_UID, '_default', 103, 5000, { progress: second.progress, deferred: [row] });
    expect(idle.text).toBe('');
  });

  it('sends only the append and rechecks changed prefixes, even same-length edits', async () => {
    const { first, second, save, buildTranscript } = await fixture();
    expect(second.text).toContain('choose second');
    expect(second.text).not.toContain('option');
    expect(second.stats.estimatedTokens).toBeLessThan(first.stats.estimatedTokens);
    save(['third option', 'deleted', 'second option', 'choose second', 'confirm']);
    const edited = await buildTranscript(TEST_UID, '_default', 103, 5000, { progress: second.progress });
    expect(edited.text).toContain('third option');
    expect(edited.text).toContain('confirm');
  });

  it('reads live dialogue with authorship and rejects broader task selectors and hidden records', async () => {
    const { second, save } = await fixture();
    const { createChatHistoryTool } = await import('../../../src/main/model/core-agent/chat-history-tools');
    const tool = createChatHistoryTool({ userId: TEST_UID, reflection: { agentId: '_default', windows: second.windows! } });
    const call = (params: object) => tool.execute({ action: 'read', cid: 'increment', ...params }, { state: {} } as any);
    const read = await call({});
    expect(read.content).toContain('first option');
    expect(read.content).toContain('second option');
    expect(read.content).toContain('choose second');
    expect(read.content).not.toMatch(/hidden-process|deleted/);
    expect(JSON.parse((await call({ action: 'search', query: 'hidden-process' })).content).messages).toEqual([]);
    expect((await call({ action: 'search', query: 'second' })).content).toContain('second option');
    expect((await call({ action: 'search', query: 'missing' })).isError).toBeFalsy();
    for (const bad of [{ scope: 'all' }, { scope: 'project' }, { cid: 'elsewhere' }, { action: 'list' },
      { action: 'read_process' }, { action: 'read_output' }, { include_process: true }, { before: 5 }]) {
      expect((await call(bad)).isError).toBe(true);
    }
    save(['updated decision']);
    const latest = await call({});
    expect(latest.content).toContain('updated decision');
    expect(latest.content).not.toContain('first option');
  });

  it('continues a bounded search from the live end even when the first page has no hit', async () => {
    const { first, save } = await fixture();
    const { createChatHistoryTool } = await import('../../../src/main/model/core-agent/chat-history-tools');
    const tool = createChatHistoryTool({ userId: TEST_UID, reflection: { agentId: '_default', windows: first.windows! } });
    save(['old decision', 'deleted', ...Array(128).fill('unrelated')]);
    const find = async (page = {}) => JSON.parse((await tool.execute({
      action: 'search', cid: 'increment', query: 'decision', ...page,
    }, { state: {} } as any)).content);
    const newest = await find();
    expect(newest.messages).toEqual([]);
    expect(newest.before).toBeGreaterThan(0);
    const prior = await find({ before: newest.before });
    expect(prior.messages).toHaveLength(1);
    expect(prior.messages[0]).toContain('old decision');
    expect(prior.before).toBeUndefined();
  });

  it('revokes a project lookup after removing the Agent even when the conversation still names it', async () => {
    const projects = await import('../../../src/main/features/projects');
    const project = await projects.createProject(TEST_UID, 'Review project');
    if (!project.ok) throw new Error('project fixture failed');
    const projectId = project.project.project_id;
    await projects.addAgentBinding(TEST_UID, projectId, 'writer');
    writeConv(TEST_UID, { cid: 'owned', agentId: 'writer', projectId });
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageReadFile(TEST_UID, 'owned');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      { id: 'a', from: 'writer', text: 'Authorized project note' },
      { id: 'b', from: 'commander', dispatch: true, text: 'Internal dispatch' },
    ].map(message => JSON.stringify({ ...message, ts: new Date(100).toISOString() })).join('\n') + '\n');
    const { createChatHistoryTool } = await import('../../../src/main/model/core-agent/chat-history-tools');
    const { historyMessageIndex } = await import('../../../src/main/features/chat-history-records');
    const window = { cid: 'owned', projectId, stamp: (await historyMessageIndex(TEST_UID, 'owned')).stamp, before: 0 };
    const tool = createChatHistoryTool({ userId: TEST_UID, reflection: { agentId: 'writer', windows: [window] } });
    const read = () => tool.execute({ action: 'read', cid: 'owned' }, { state: {} } as any);
    const { reflectionWindowVisible } = await loadModule();
    expect(await reflectionWindowVisible(TEST_UID, 'writer', window)).toBe(true);
    const authorized = await read();
    expect(authorized.content).toContain('Authorized project note');
    expect(authorized.content).not.toContain('Internal dispatch');
    await projects.removeAgentBinding(TEST_UID, projectId, 'writer');
    expect(await reflectionWindowVisible(TEST_UID, 'writer', window)).toBe(false);
    expect((await read()).isError).toBe(true);
  });

  it('refuses a deleted conversation and a different account even with an intact history file', async () => {
    const { second } = await fixture();
    const { reflectionWindowVisible } = await loadModule();
    const window = second.windows![0];
    const users = await import('../../../src/main/features/users');
    users.activateUser('switched');
    expect(await reflectionWindowVisible(TEST_UID, '_default', window)).toBe(false);
    users.activateUser(TEST_UID);
    fs.writeFileSync(path.join(tmpDir, TEST_UID, 'cloud', 'chats', '_index.json'), '[]');
    expect(await reflectionWindowVisible(TEST_UID, '_default', window)).toBe(false);
  });

  it('keeps later messages available after one oversized record exhausts its retry budget', async () => {
    const { first, before, save, buildTranscript } = await fixture();
    save([...before, 'x'.repeat(10000), 'later lesson']);
    const failed = await buildTranscript(TEST_UID, '_default', 102, 300, { progress: first.progress });
    expect(failed.capacityExceeded).toBe(true);
    expect(failed.through?.ms).toBe(102);
    expect(failed.progress?.increment.count).toBe(4);
    const next = await buildTranscript(TEST_UID, '_default', 102, 300, { progress: failed.progress });
    expect(next.text).toContain('later lesson');
    expect(next.through?.ms).toBe(104);
  });

  it('can resume after a previously oversized last row when new messages arrive later', async () => {
    const { first, before, save, buildTranscript } = await fixture();
    const oversized = 'x'.repeat(10000);
    save([...before, oversized]);
    const cap = await buildTranscript(TEST_UID, '_default', 102, 300, { progress: first.progress });
    expect(cap.capacityExceeded).toBe(true);
    save([...before, oversized, 'later lesson']);
    const next = await buildTranscript(TEST_UID, '_default', 103, 300, { progress: cap.progress ?? first.progress });
    expect(next.text).toContain('later lesson');
    expect(next.text).not.toContain(oversized);
    expect(next.through?.ms).toBe(104);
  });

  it('resumes large conversations without skipping the oldest unread messages', async () => {
    const { first, before, save, buildTranscript } = await fixture();
    const more = Array.from({ length: 6 }, (_, i) => 'segment-' + i + ' ' + 'x'.repeat(350));
    save([...before, ...more]);
    let progress = first.progress;
    const seen: string[] = [];
    for (let page = 0; page < 6; page++) {
      const result = await buildTranscript(TEST_UID, '_default', 102, 300, { progress });
      seen.push(...(result.text.match(/segment-\d/g) ?? []));
      progress = result.progress;
      if (!result.remaining) break;
      expect(result.through?.ms ?? 102).toBe(102);
    }
    expect(seen).toEqual(more.map((_, i) => 'segment-' + i));
  });
});
