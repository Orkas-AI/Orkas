import { describe, it, expect } from 'vitest';
import { retryProcessToolEvidence } from '../../../src/main/features/group_chat/recovery-evidence';
import {
  mapCoreAgentEvents,
  friendlyRetryReason,
  extractPersistedOutputPath,
  skillReadMetadataForToolStart,
  agentReadMetadataForToolStart,
  sanitizePublicReasoningSummary,
} from '../../../src/main/model/core-agent/event-mapper';
import {
  userMarketplaceAgentSkillsDir,
  userMarketplaceAgentsDir,
  userMarketplaceSkillsDir,
  userSystemSkillsDir,
} from '../../../src/main/paths';
import { setCurrentLang, t } from '../../../src/main/i18n';
import { providerModelLabel } from '../../../src/main/model/core-agent/user-visible-errors';
import {
  ALL_CONFIGURED_RATE_LIMITED_MESSAGE,
} from '../../../src/main/model/core-agent/rotating-provider';

type AgentRunEvent =
  | { type: 'text_delta'; text: string; phase?: 'commentary' | 'final_answer' }
  | { type: 'text_phase'; phase: 'commentary' | 'final_answer' }
  | { type: 'thinking'; phase: 'start' | 'progress' | 'end'; chars: number; text?: string }
  | { type: 'tool_delta'; name?: string; id: string; inputDelta: string; inputBytes?: number }
  | { type: 'tool_start'; name: string; id: string; input: unknown; skipped?: boolean }
  | { type: 'tool_progress'; name: string; id: string; phase?: string; message: string; data?: Record<string, unknown> }
  | {
      type: 'tool_end';
      name: string;
      id: string;
      result: string;
      skipped?: boolean;
      displayName?: string;
      persistedOutput?: { path: string; size: number; ref: string };
      isError?: boolean;
      errorCode?: string;
      errorSeverity?: 'recoverable' | 'error';
      durationMs?: number;
    }
  | {
      type: 'compaction';
      tokensBefore: number;
      tokensAfter: number;
      summary?: string;
      usage?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        totalTokens: number;
      };
    }
  | { type: 'retry'; attempt: number; reason: string; resetDraft?: boolean }
  | {
      type: 'provider_fallback';
      reason: 'auth' | 'balance' | 'permission' | 'rate_limit' | 'unavailable' | 'server_model_fallback';
      providerId: string;
      toProviderId?: string;
      skipped?: boolean;
      candidateIndex?: number;
      candidateCount?: number;
      fromModel?: string;
      toModel?: string;
      serverFallbackReason?: 'transport_error';
    }
  | {
      type: 'context_status';
      phase:
        | 'history_summary_start'
        | 'history_summary_done'
        | 'history_summary_failed'
        | 'active_process_compaction_start'
        | 'active_process_compaction_done'
        | 'active_process_compaction_failed'
        | 'overflow_recovery';
      data?: Record<string, unknown>;
    }
  | {
      type: 'provider_call';
      durationMs: number;
      outcome: 'completed' | 'failed';
      model: string;
      stopReason?: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence';
    }
  | {
      type: 'done';
      result: {
        text: string;
        content?: import('#core-agent').AgentRunResult['content'];
        meta: {
          provider?: string;
          error: null | {
            kind?: 'auth' | 'rate_limit' | 'context_overflow' | 'timeout' | 'provider_error';
            message: string;
            code?: string;
            statusCode?: number;
          };
          convergenceSignals?: string[];
          termination?: import('#core-agent').AgentRunTermination;
        };
      };
    };

async function* toAsync<T>(items: T[]): AsyncIterable<T> {
  for (const it of items) yield it;
}

it('clears unstarted proposals from retry evidence while retaining an interrupted tool', async () => {
  const out = await collect([
    { type: 'tool_delta', id: 'running', name: 'save_record', inputDelta: '{}' },
    { type: 'tool_delta', id: 'waiting', name: 'publish_record', inputDelta: '{}' },
    { type: 'tool_start', id: 'running', name: 'save_record', input: {} },
    { type: 'done', result: { text: '', meta: { error: { kind: 'timeout', message: 'timeout' } } } },
  ]);
  const ends = out.filter(e => e.event?.stream === 'tool' && e.event.data.phase === 'end');
  expect(ends.map(e => e.event.data)).toEqual([
    { phase: 'end', execution_state: 'skipped', id: 'waiting', name: 'publish_record' },
  ]);
  expect(out.at(-1)?.type).toBe('error');
  expect(retryProcessToolEvidence([{
    id: 'failed-reply', from: 'commander', to: ['user'], text: '', ts: '2026-12-24T00:00:00Z',
    process: out.filter(e => e.event?.stream === 'tool').map(({ event }) => ({ event })),
  }])).toMatchObject({ uncertainOperations: ['save_record'], completedOperations: [] });
});

async function collect(
  events: AgentRunEvent[],
  opts: Partial<Parameters<typeof mapCoreAgentEvents>[1]> = {},
) {
  const out: any[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const gen = mapCoreAgentEvents(toAsync(events) as any, {
    failureTrackingScope: opts.failureTrackingScope ?? {},
    ...opts,
  });
  for await (const ev of gen) out.push(ev);
  return out;
}

function reconstructReasoningSummaries(events: any[]): string[] {
  let summary = '';
  const snapshots: string[] = [];
  for (const event of events) {
    const data = event?.event?.data;
    if (event?.type !== 'event' || event?.event?.stream !== 'reasoning' || !data) continue;
    if (typeof data.summary === 'string') {
      summary = data.summary;
    } else if (Number.isInteger(data.summary_from) && typeof data.summary_delta === 'string') {
      summary = summary.slice(0, data.summary_from) + data.summary_delta;
    } else {
      continue;
    }
    snapshots.push(summary);
  }
  return snapshots;
}

it('keeps provider-call diagnostics internal', async () => {
  const out = await collect([
    { type: 'provider_call', durationMs: 70_000, outcome: 'completed', model: 'private-model-id' },
    { type: 'text_delta', text: 'visible' },
    { type: 'done', result: { text: 'visible', meta: { error: null } } },
  ]);

  expect(out).toEqual([
    { type: 'delta', text: 'visible', phase: 'final_answer' },
    { type: 'final', text: 'visible' },
  ]);
});

describe('context-overflow failure attribution', () => {
  it.each([
    { recovered: false, visible: false, phase: 'provider_wait' },
    { recovered: false, visible: true, phase: 'model_text' },
    { recovered: true, visible: false, phase: 'provider_wait' },
    { recovered: true, visible: true, phase: 'model_text' },
  ])('reports the main-call stage after overflow (recovered=$recovered, visible=$visible)', async ({ recovered, visible, phase }) => {
    const events: AgentRunEvent[] = [];
    if (recovered) {
      events.push({ type: 'context_status', phase: 'overflow_recovery', data: { result: 'retried', foldedGroups: 1 } });
      events.push({ type: 'compaction', tokensBefore: 20000, tokensAfter: 15000 });
    }
    if (visible) events.push({ type: 'text_delta', text: 'Partial answer' });
    events.push({ type: 'done', result: { text: '', meta: {
      error: { kind: 'context_overflow', code: 'CONTEXT_OVERFLOW', message: 'Context window exceeded' },
    } } });

    const out = await collect(events);
    const errors = out.filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ failureKind: 'model', failureCode: 'context_overflow', failurePhase: phase });
    expect(errors[0]).not.toHaveProperty('retryExhausted');
    expect(out.some(event => event.type === 'final')).toBe(false);
    expect(out.filter(event => event.type === 'delta').map(event => event.text).join(''))
      .toBe(visible ? 'Partial answer' : '');
    expect(out.filter(event => event.event?.stream === 'compaction')).toHaveLength(recovered ? 1 : 0);
    expect(out.filter(event => event.event?.stream === 'context').map(event => event.event.data))
      .toEqual(recovered ? [{ phase: 'overflow_recovery', result: 'retried', foldedGroups: 1 }] : []);
  });

  it('presents local recovery guidance for a structured HTTP context rejection without a provider body', async () => {
    const out = await collect([{ type: 'done', result: { text: '', meta: {
      provider: 'custom', error: {
        kind: 'context_overflow', code: 'CONTEXT_OVERFLOW', statusCode: 400,
        providerCode: 'exceed_context_size_error', message: 'fixture-provider-detail',
      },
    } } }]);
    const failure = out.find(event => event.type === 'error');
    expect(failure).toMatchObject({ failureCode: 'context_overflow', text: expect.stringContaining("model's context window") });
    expect(failure).not.toHaveProperty('detail');
    expect(failure).not.toHaveProperty('providerResponse');
    expect(JSON.stringify(out)).not.toContain('fixture-provider-detail');
  });

  it('keeps a summary failure separate from the later main-call overflow', async () => {
    const out = await collect([
      { type: 'context_status', phase: 'active_process_compaction_start', data: { groups: 2 } },
      { type: 'context_status', phase: 'active_process_compaction_failed', data: { failureKind: 'total_timeout' } },
      { type: 'done', result: { text: '', meta: {
        error: { kind: 'context_overflow', message: 'Context window exceeded' },
      } } },
    ]);
    expect(out.filter(event => event.type === 'error')).toEqual([expect.objectContaining({
      failureCode: 'context_overflow', failurePhase: 'provider_wait',
    })]);
    expect(out.filter(event => event.event?.stream === 'context').map(event => event.event.data)).toEqual([
      { phase: 'active_process_compaction_start', groups: 2 },
      { phase: 'active_process_compaction_failed', failureKind: 'total_timeout' },
    ]);
  });

  it('preserves the distinct local capacity preflight rejection', async () => {
    const out = await collect([{ type: 'done', result: { text: '', meta: {
      error: { kind: 'context_overflow', code: 'CONTEXT_CAPACITY_INSUFFICIENT', message: 'Insufficient input capacity' },
    } } }]);
    expect(out).toEqual([expect.objectContaining({
      type: 'error', failureCode: 'context_capacity_insufficient', failurePhase: 'preflight',
    })]);
  });
});

it.each(['', '\n \t'])('keeps an earlier tool-round preamble as commentary with terminal text %j', async terminalText => {
  const out = await collect([
    { type: 'text_delta', text: "I'll check the source first." },
    { type: 'tool_start', name: 'web_search', id: 'search-1', input: { query: 'docs' } },
    { type: 'tool_end', name: 'web_search', id: 'search-1', result: 'source found' },
    { type: 'thinking', phase: 'start', chars: 0 },
    { type: 'thinking', phase: 'progress', chars: 42, text: 'Preparing the answer' },
    { type: 'thinking', phase: 'end', chars: 42 },
    { type: 'done', result: { text: terminalText, meta: { error: null } } },
  ], { nowMs: () => 0 });

  expect(out).toContainEqual({
    type: 'delta',
    text: "I'll check the source first.",
    phase: 'commentary',
  });
  expect(out.some((event) => event.type === 'final')).toBe(false);
  expect(out.at(-1)).toEqual({
    type: 'error',
    text: 'empty response',
    failureKind: 'model',
    failureCode: 'empty_response',
    failurePhase: 'provider_wait',
  });
});

it.each(['', '\n'])('preserves a user-input boundary with terminal text %j', async (text) => {
  const out = await collect([{
    type: 'done', result: { text, meta: {
      error: null,
      termination: { status: 'waiting_input', reason: 'user_action_required' },
    } },
  }]);
  expect(out).toEqual([]);
});

it('does not let a user-input marker hide an explicit model failure', async () => {
  const out = await collect([{
    type: 'done', result: { text: '', meta: {
      error: { kind: 'provider_error', message: 'provider failed' },
      termination: { status: 'waiting_input', reason: 'user_action_required' },
    } },
  }]);
  expect(out).toContainEqual(expect.objectContaining({ type: 'error', failureKind: 'model' }));
});

it.each([{ language: 'en', text: '' }, { language: 'zh', text: '\n' }] as const)(
  'accepts a successful textless handoff in $language without inventing a final answer', async ({ language, text }) => {
  setCurrentLang(language);
  try {
    const out = await collect([{
      type: 'done', result: { text, meta: {
        error: null,
        termination: { status: 'handed_off', reason: 'tool_handoff' },
      } },
    }]);
    expect(out).toEqual([]);
  } finally {
    setCurrentLang('en');
  }
});

it('preserves final answer formatting around non-whitespace text', async () => {
  const text = '\n  indented example\n';
  const out = await collect([{ type: 'done', result: { text, meta: { error: null } } }]);
  expect(out).toEqual([{ type: 'final', text }]);
});

it('does not let a handoff marker hide an explicit model failure', async () => {
  const out = await collect([{
    type: 'done', result: { text: '', meta: {
      error: { kind: 'provider_error', message: 'provider failed' },
      termination: { status: 'handed_off', reason: 'tool_handoff' },
    } },
  }]);
  expect(out).toContainEqual(expect.objectContaining({ type: 'error', failureKind: 'model' }));
});

it('classifies phase-less text from structured model-round boundaries without inspecting prose', async () => {
  const out = await collect([
    { type: 'text_delta', text: 'This arbitrary sentence contains no status keywords.' },
    {
      type: 'provider_call',
      durationMs: 10,
      outcome: 'completed',
      model: 'chat-model',
      stopReason: 'tool_use',
    },
    { type: 'tool_start', name: 'lookup', id: 'lookup-1', input: {} },
    { type: 'tool_end', name: 'lookup', id: 'lookup-1', result: 'ok' },
    { type: 'text_delta', text: 'Running tools is mentioned here, but this is the final answer.' },
    {
      type: 'provider_call',
      durationMs: 10,
      outcome: 'completed',
      model: 'chat-model',
      stopReason: 'end_turn',
    },
    {
      type: 'done',
      result: {
        text: 'Running tools is mentioned here, but this is the final answer.',
        meta: { error: null },
      },
    },
  ]);

  expect(out).toContainEqual({
    type: 'delta',
    text: 'This arbitrary sentence contains no status keywords.',
    phase: 'commentary',
  });
  expect(out).toContainEqual({
    type: 'delta',
    text: 'Running tools is mentioned here, but this is the final answer.',
    phase: 'final_answer',
  });
});

it.each([true, false])('keeps a native Commander dispatch announcement in the process (tagged final answer: %s)', async (taggedAnswer) => {
  const commentary = '我交给 @ProductDeveloper 核对 Orkas 的模型选择和请求链路。';
  const answer = '能加。入口可以放在普通对话的模型选择器旁。';
  const out = await collect([
    { type: 'text_delta', text: commentary },
    { type: 'text_phase', phase: 'commentary' },
    { type: 'text_delta', text: answer },
    ...(taggedAnswer ? [{ type: 'text_phase', phase: 'final_answer' } as const] : []),
    {
      type: 'done',
      result: {
        text: commentary + answer,
        content: [
          { type: 'text', text: commentary, textSignature: '{"v":1,"phase":"commentary"}' },
          { type: 'text', text: answer, ...(taggedAnswer ? { textSignature: '{"v":1,"phase":"final_answer"}' } : {}) },
        ],
        meta: { error: null },
      },
    },
  ]);

  expect(out).toEqual([
    { type: 'delta', text: commentary, phase: 'commentary' },
    { type: 'delta', text: answer, phase: 'final_answer' },
    { type: 'final', text: answer },
  ]);
});

it('does not deliver a commentary-only terminal response as an answer or a handoff', async () => {
  const commentary = 'I will ask @ProductDeveloper to look into this.';
  const out = await collect([
    { type: 'text_delta', text: commentary },
    { type: 'text_phase', phase: 'commentary' },
    {
      type: 'done',
      result: {
        text: commentary,
        content: [{ type: 'text', text: commentary, textSignature: '{"v":1,"phase":"commentary"}' }],
        meta: { error: null },
      },
    },
  ]);

  expect(out).toContainEqual({ type: 'delta', text: commentary, phase: 'commentary' });
  expect(out.some((event) => event.type === 'final')).toBe(false);
  expect(out.at(-1)).toMatchObject({ type: 'error', failureCode: 'empty_response' });
});

it('delivers task draft text before a stalled provider reaches a phase boundary', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const source = (async function* () {
    yield { type: 'text_delta', text: 'First chunk' };
    await gate;
    yield { type: 'provider_call', outcome: 'completed', stopReason: 'end_turn' };
    yield { type: 'done', result: { text: 'First chunk', meta: { error: null } } };
  })();
  const output = mapCoreAgentEvents(source as any, { failureTrackingScope: {}, streamUnphasedText: true });
  // The first next() must settle while the provider is still blocked. A
  // bounded race makes the old buffering implementation fail without hanging.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first: any;
  try {
    first = await Promise.race([output.next(), new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 100);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
    release();
  }
  const rest: any[] = [];
  for await (const event of output) rest.push(event);
  expect(first?.value).toEqual({ type: 'delta', text: 'First chunk', phase: 'pending' });
  expect(rest).toEqual([{ type: 'final', text: 'First chunk' }]);
});

it('moves successive task drafts into commentary once and never replays final deltas', async () => {
  const out = await collect([
    { type: 'text_delta', text: 'Inspect ' },
    { type: 'text_delta', text: 'sources.' },
    { type: 'tool_delta', id: 'read-1', name: 'read_files', inputDelta: '{}' },
    { type: 'provider_call', durationMs: 1, outcome: 'completed', stopReason: 'tool_use', model: 'test' },
    { type: 'text_delta', text: 'Check results.' },
    { type: 'provider_call', durationMs: 1, outcome: 'completed', stopReason: 'tool_use', model: 'test' },
    { type: 'text_delta', text: 'Delivered.' },
    { type: 'text_phase', phase: 'final_answer' },
    { type: 'done', result: { text: 'Delivered.', meta: { error: null } } },
  ], { streamUnphasedText: true });
  expect(out.filter(e => e.type === 'delta').map(e => e.text).join(''))
    .toBe('Inspect sources.Check results.Delivered.');
  expect(out.filter(e => e.type === 'commentary-finalized')).toEqual([
    { type: 'commentary-finalized', text: 'Inspect sources.' },
    { type: 'commentary-finalized', text: 'Check results.' },
  ]);
  expect(out.filter(e => e.type === 'final')).toEqual([{ type: 'final', text: 'Delivered.' }]);
});

it.each(['error', 'incomplete'] as const)('retains visible task draft on %s without inventing success', async ending => {
  const out = await collect([
    { type: 'text_delta', text: 'Partial work' },
    ...(ending === 'error' ? [{ type: 'done' as const, result: {
      text: '', meta: { error: { kind: 'timeout' as const, message: 'timed out' } },
    } }] : []),
  ], { streamUnphasedText: true });
  expect(out[0]).toEqual({ type: 'delta', text: 'Partial work', phase: 'pending' });
  expect(out.filter(e => e.type === 'commentary-finalized')).toEqual([
    { type: 'commentary-finalized', text: 'Partial work' },
  ]);
  expect(out.some(e => e.type === 'final')).toBe(false);
  expect(out.some(e => e.type === 'error')).toBe(true);
});

it('does not fabricate process prose when a tool round contains no assistant text', async () => {
  const out = await collect([
    { type: 'tool_start', name: 'lookup', id: 'lookup-1', input: {} },
    { type: 'tool_end', name: 'lookup', id: 'lookup-1', result: 'ok' },
    { type: 'text_delta', text: 'Only the final answer was emitted.' },
    {
      type: 'provider_call',
      durationMs: 10,
      outcome: 'completed',
      model: 'chat-model',
      stopReason: 'end_turn',
    },
    {
      type: 'done',
      result: {
        text: 'Only the final answer was emitted.',
        meta: { error: null },
      },
    },
  ]);

  expect(out.filter((event) => event.type === 'delta')).toEqual([
    {
      type: 'delta',
      text: 'Only the final answer was emitted.',
      phase: 'final_answer',
    },
  ]);
});

it('coalesces reasoning deltas that arrive within the live update interval', async () => {
  const out = await collect([
    { type: 'thinking', phase: 'start', chars: 0 },
    { type: 'thinking', phase: 'progress', chars: 10, text: 'Reviewing ' },
    { type: 'thinking', phase: 'progress', chars: 11, text: 'constraints' },
    { type: 'thinking', phase: 'end', chars: 21 },
    { type: 'text_delta', text: 'answer' },
    { type: 'done', result: { text: 'answer', meta: { error: null } } },
  ], { nowMs: () => 0 });

  const reasoning = out.filter((event) => event.type === 'event'
    && event.event?.stream === 'reasoning');
  expect(reasoning).toEqual([
    {
      type: 'event',
      event: { stream: 'reasoning', data: { phase: 'start', id: 'reasoning-1', chars: 0 } },
    },
    {
      type: 'event',
      event: {
        stream: 'reasoning',
        data: {
          phase: 'progress',
          id: 'reasoning-1',
          chars: 10,
          heartbeat: true,
          summary_from: 0,
          summary_delta: 'Reviewing',
        },
      },
    },
    {
      type: 'event',
      event: {
        stream: 'reasoning',
        data: {
          phase: 'end',
          id: 'reasoning-1',
          chars: 21,
          summary: 'Reviewing constraints',
        },
      },
    },
  ]);
});

it('flushes coalesced reasoning after 250ms even while the provider is silent', async () => {
  let resumeProvider: (() => void) | null = null;
  async function* pausedReasoning(): AsyncIterable<AgentRunEvent> {
    yield { type: 'thinking', phase: 'start', chars: 0 };
    yield { type: 'thinking', phase: 'progress', chars: 6, text: 'first ' };
    yield { type: 'thinking', phase: 'progress', chars: 4, text: 'last' };
    await new Promise<void>((resolve) => { resumeProvider = resolve; });
    yield { type: 'thinking', phase: 'end', chars: 10 };
  }

  const gen = mapCoreAgentEvents(pausedReasoning() as AsyncIterable<any>, {
    failureTrackingScope: {},
  });
  expect((await gen.next()).value.event.data.phase).toBe('start');
  expect((await gen.next()).value.event.data).toMatchObject({
    phase: 'progress',
    chars: 6,
    summary_delta: 'first',
  });
  await expect(gen.next()).resolves.toMatchObject({
    done: false,
    value: {
      event: {
        data: {
          phase: 'progress',
          chars: 10,
          summary_delta: ' last',
        },
      },
    },
  });
  resumeProvider?.();
  await expect(gen.next()).resolves.toMatchObject({
    done: false,
    value: { event: { data: { phase: 'end', summary: 'first last' } } },
  });
  await gen.return({ finalText: '', error: null });
});

it('emits short reasoning progress before completion', async () => {
  const out = await collect([
    { type: 'thinking', phase: 'start', chars: 0 },
    { type: 'thinking', phase: 'progress', chars: 12, text: 'Quick review' },
    { type: 'thinking', phase: 'end', chars: 12 },
    { type: 'text_delta', text: 'answer' },
    { type: 'done', result: { text: 'answer', meta: { error: null } } },
  ]);

  const reasoning = out.filter((event) => event.type === 'event'
    && event.event?.stream === 'reasoning');
  expect(reasoning).toEqual([
    {
      type: 'event',
      event: { stream: 'reasoning', data: { phase: 'start', id: 'reasoning-1', chars: 0 } },
    },
    {
      type: 'event',
      event: {
        stream: 'reasoning',
        data: {
          phase: 'progress',
          id: 'reasoning-1',
          chars: 12,
          heartbeat: true,
          summary_from: 0,
          summary_delta: 'Quick review',
        },
      },
    },
    {
      type: 'event',
      event: {
        stream: 'reasoning',
        data: { phase: 'end', id: 'reasoning-1', chars: 12, summary: 'Quick review' },
      },
    },
  ]);
});

it('redacts and single-lines reasoning detail without truncating it', () => {
  const sensitive = sanitizePublicReasoningSummary(
    'Inspect /Users/test/Secret/plan.md then api_key=private-token\nContinue safely',
  );
  expect(sensitive).not.toContain('/Users/test');
  expect(sensitive).not.toContain('private-token');
  expect(sensitive).not.toContain('\n');

  const complete = `BEGIN_${'x'.repeat(10_000)}_END`;
  expect(sanitizePublicReasoningSummary(complete)).toBe(complete);
});

it('bounds the live preview and completes the full sanitized reasoning detail', async () => {
  const first = `BEGIN_${'a'.repeat(5_000)}`;
  const second = `${'b'.repeat(5_000)}_END`;
  const complete = first + second;
  const out = await collect([
    { type: 'thinking', phase: 'start', chars: 0 },
    { type: 'thinking', phase: 'progress', chars: first.length, text: first },
    { type: 'thinking', phase: 'progress', chars: second.length, text: second },
    { type: 'thinking', phase: 'end', chars: complete.length },
  ], { nowMs: () => 0 });

  const reasoning = out.filter((event) => event.type === 'event'
    && event.event?.stream === 'reasoning');
  expect(reasoning).toHaveLength(3);
  const summaries = reconstructReasoningSummaries(reasoning);
  expect(summaries).toHaveLength(2);
  expect(summaries[0]).toHaveLength(2_048);
  expect(summaries[0]?.startsWith('…')).toBe(true);
  expect(summaries[0]?.endsWith('a'.repeat(64))).toBe(true);
  expect(summaries[1]).toBe(complete);
  expect(reasoning.at(-1)?.event?.data?.summary).toBe(complete);
});

it('sanitizes sensitive reasoning assembled across provider-delta boundaries', async () => {
  const first = 'Inspect /Users/test/Secret/plan.md then api_key=private-';
  const second = 'token\nContinue safely';
  const out = await collect([
    { type: 'thinking', phase: 'start', chars: 0 },
    { type: 'thinking', phase: 'progress', chars: first.length, text: first },
    { type: 'thinking', phase: 'progress', chars: second.length, text: second },
    { type: 'thinking', phase: 'end', chars: first.length + second.length },
  ]);

  const summaries = reconstructReasoningSummaries(out);

  expect(summaries).toHaveLength(2);
  for (const summary of summaries) {
    expect(summary).not.toContain('/Users/test');
    expect(summary).not.toContain('private-token');
    expect(summary).not.toContain('\n');
  }
  expect(summaries.at(-1)).toContain('Continue safely');
});

it('bounds progress events and live payload for a high-frequency reasoning stream', async () => {
  const progress = Array.from({ length: 10_000 }, (_, index) => ({
    type: 'thinking' as const,
    phase: 'progress' as const,
    chars: 1,
    // A non-constant sequence catches dropped, duplicated, and reordered
    // deltas; checking only the final length would miss all three failures.
    text: String(index % 10),
  }));
  const complete = progress.map(event => event.text).join('');
  const out = await collect([
    { type: 'thinking', phase: 'start', chars: 0 },
    ...progress,
    { type: 'thinking', phase: 'end', chars: progress.length },
  ], { nowMs: () => 0 });

  const reasoning = out.filter((event) => event.type === 'event'
    && event.event?.stream === 'reasoning');
  const progressEvents = reasoning.filter((event) => event.event?.data?.phase === 'progress');
  expect(progressEvents).toHaveLength(1);
  expect(reasoning).toHaveLength(3);
  expect(String(progressEvents[0]?.event?.data?.summary_delta || '').length)
    .toBeLessThanOrEqual(2_048);
  expect(reconstructReasoningSummaries(reasoning).at(-1)).toBe(complete);
  expect(reasoning.at(-1)?.event?.data?.summary).toBe(complete);
});

it('flushes complete reasoning before a terminal done event without an explicit thinking end', async () => {
  const out = await collect([
    { type: 'thinking', phase: 'start', chars: 0 },
    { type: 'thinking', phase: 'progress', chars: 6, text: 'first ' },
    { type: 'thinking', phase: 'progress', chars: 4, text: 'last' },
    { type: 'done', result: { text: '', meta: { error: { kind: 'timeout', message: 'stopped' } } } },
  ], { nowMs: () => 0 });

  const reasoning = out.filter((event) => event.type === 'event'
    && event.event?.stream === 'reasoning');
  expect(reasoning.at(-1)?.event?.data).toEqual({
    phase: 'end',
    id: 'reasoning-1',
    chars: 10,
    summary: 'first last',
  });
  expect(out.at(-1)?.type).toBe('error');
});

it('isolates consecutive reasoning lifecycles in the same model run', async () => {
  const out = await collect([
    { type: 'thinking', phase: 'start', chars: 0 },
    { type: 'thinking', phase: 'progress', chars: 13, text: 'First segment' },
    { type: 'thinking', phase: 'end', chars: 13 },
    { type: 'thinking', phase: 'start', chars: 0 },
    { type: 'thinking', phase: 'progress', chars: 14, text: 'Second segment' },
    { type: 'thinking', phase: 'end', chars: 14 },
  ]);

  const completed = out.filter((event) => event.type === 'event'
    && event.event?.stream === 'reasoning'
    && event.event?.data?.phase === 'end');
  expect(completed.map((event) => event.event?.data)).toEqual([
    { phase: 'end', id: 'reasoning-1', chars: 13, summary: 'First segment' },
    { phase: 'end', id: 'reasoning-2', chars: 14, summary: 'Second segment' },
  ]);
});

it('keeps count-only reasoning providers compatible without fabricating detail', async () => {
  const out = await collect([
    { type: 'thinking', phase: 'start', chars: 0 },
    { type: 'thinking', phase: 'progress', chars: 12 },
    { type: 'thinking', phase: 'end', chars: 12 },
    { type: 'text_delta', text: 'answer' },
    { type: 'done', result: { text: 'answer', meta: { error: null } } },
  ]);

  const reasoning = out.filter((event) => event.type === 'event'
    && event.event?.stream === 'reasoning');
  expect(reasoning).toEqual([
    {
      type: 'event',
      event: { stream: 'reasoning', data: { phase: 'start', id: 'reasoning-1', chars: 0 } },
    },
    {
      type: 'event',
      event: {
        stream: 'reasoning',
        data: { phase: 'progress', id: 'reasoning-1', chars: 12, heartbeat: true },
      },
    },
    {
      type: 'event',
      event: { stream: 'reasoning', data: { phase: 'end', id: 'reasoning-1', chars: 12 } },
    },
  ]);
  expect(out.at(-1)).toEqual({ type: 'final', text: 'answer' });
});

describe('event-mapper › tool_start / tool_end emit a single structured event', () => {
  // The mapper used to yield both a `progress` text (▶ name · arg / ✓ name ·
  // preview) AND a structured `event` with the same info; the renderer
  // formatted both, producing duplicate rows in the process pane (one ■ from
  // the event branch, one ▶ or ✓ from the progress branch). The contract is
  // now: `tool_start` / `tool_end` yield ONE `event` only — formatting is the
  // renderer's job (`_formatEventLine`'s `tool` branch).

  it('bash tool → single event carries the full input + result preview', async () => {
    const out = await collect([
      { type: 'tool_start', name: 'bash', id: 'c1', input: { command: 'curl -sSL https://example.com/article' } },
      { type: 'tool_end', name: 'bash', id: 'c1', result: 'HTTP/1.1 200 OK\n\n<html>…</html>' },
      {
        type: 'done',
        result: { text: '', meta: { error: null } },
      },
    ]);

    const startEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    expect(startEvent.event.stream).toBe('tool');
    expect(startEvent.event.data.name).toBe('bash');
    expect(startEvent.event.data.arguments).toEqual({ command: 'curl -sSL https://example.com/article' });

    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.result_preview).toContain('HTTP/1.1 200 OK');
    expect(endEvent.event.data.isError).toBe(false);

    // No parallel `progress` rows for tool_start / tool_end. (Other yields
    // like `retry` still produce progress text — they're tested below.)
    const toolProgress = out.filter(
      (e) => e.type === 'progress' && typeof e.text === 'string'
        && (e.text.startsWith('▶ bash') || e.text.startsWith('✓ bash') || e.text.startsWith('✗ bash')),
    );
    expect(toolProgress).toEqual([]);
  });

  it('run_program end retains source identity without retaining a source path', async () => {
    const sourceSha256 = `sha256:${'d'.repeat(64)}`;
    const childCalls = {
      attempted: 3,
      succeeded: 2,
      failed: 1,
      failedTools: [{ name: 'read_files', count: 1 }],
    };
    const out = await collect([
      { type: 'tool_start', name: 'run_program', id: 'rp1', input: { path: 'private-script.js' } },
      {
        type: 'tool_end',
        name: 'run_program',
        id: 'rp1',
        result: 'Program completed.',
        programExecution: { sourceKind: 'file', sourceSha256, childCalls },
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);

    const endEvent = out.find((event) => (
      event.type === 'event' && event.event?.data?.phase === 'end'
    ));
    expect(endEvent.event.data).toMatchObject({
      programSourceKind: 'file',
      programSourceSha256: sourceSha256,
      programChildCalls: childCalls,
    });
    expect(endEvent.event.data).not.toHaveProperty('programSourcePath');
  });

  it('read_files end retains bounded batch failures without adding paths', async () => {
    const fileReadBatch = {
      attempted: 3,
      succeeded: 2,
      failed: 1,
      failures: [{ index: 2, code: 'E_NOT_FOUND' }],
    };
    const out = await collect([
      {
        type: 'tool_end',
        name: 'read_files',
        id: 'read-batch-1',
        result: '<read-files count="3" errors="1" />',
        fileReadBatch,
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);

    const endEvent = out.find((event) => (
      event.type === 'event' && event.event?.data?.phase === 'end'
    ));
    expect(endEvent.event.data.fileReadBatch).toEqual(fileReadBatch);
    expect(JSON.stringify(endEvent.event.data.fileReadBatch)).not.toContain('/Users/');
  });

  it('read_file tool → start event carries the path on `arguments`', async () => {
    const out = await collect([
      { type: 'tool_start', name: 'read_file', id: 'c2', input: { path: '/tmp/foo.md' } },
      { type: 'tool_end', name: 'read_file', id: 'c2', result: 'hello' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const startEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    expect(startEvent.event.data.name).toBe('read_file');
    expect(startEvent.event.data.arguments).toEqual({ path: '/tmp/foo.md' });
  });

  it('marks only a list of the run root as the current task workspace', async () => {
    const workingDir = '/tmp/workspace/chat-2026-08-08-1';
    const out = await collect([
      { type: 'tool_start', name: 'list_files', id: 'c-root', input: { path: workingDir } },
      {
        type: 'tool_start', name: 'list_files', id: 'c-child',
        input: { path: `${workingDir}/evidence` },
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { workingDir });

    const starts = out.filter((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    expect(starts[0].event.data).toMatchObject({
      name: 'list_files',
      arguments: { path: workingDir },
      resource_scope: 'current_workspace',
    });
    expect(starts[1].event.data).toMatchObject({
      name: 'list_files',
      arguments: { path: `${workingDir}/evidence` },
    });
    expect(starts[1].event.data.resource_scope).toBeUndefined();
  });

  it('tool_end forwards a provider display name for process rendering', async () => {
    const out = await collect([
      {
        type: 'tool_end',
        name: 'web_search',
        id: 'c-search',
        result: 'Search results for: "query"',
        displayName: 'External Search',
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);

    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.name).toBe('web_search');
    expect(endEvent.event.data.display_name).toBe('External Search');
  });

  it('tool_progress → single structured progress event with message', async () => {
    const out = await collect([
      { type: 'tool_start', name: 'generate_video', id: 'c-video', input: { output_path: 'out.mp4' } },
      { type: 'tool_progress', name: 'generate_video', id: 'c-video', phase: 'poll', message: 'Waiting for video task (30s)', data: { elapsedMs: 30000 } },
      { type: 'tool_end', name: 'generate_video', id: 'c-video', result: 'Video written to out.mp4' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);

    const progressEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'progress');
    expect(progressEvent.event.stream).toBe('tool');
    expect(progressEvent.event.data.name).toBe('generate_video');
    expect(progressEvent.event.data.message).toBe('Waiting for video task (30s)');
    expect(progressEvent.event.data.progress_phase).toBe('poll');
    expect(progressEvent.event.data.progress_data).toEqual({ elapsedMs: 30000 });
  });

  it('compaction progress carries summary usage for archive diagnostics', async () => {
    const out = await collect([
      {
        type: 'compaction',
        tokensBefore: 20000,
        tokensAfter: 3000,
        summary: 'checkpoint summary',
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, totalTokens: 120 },
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);

    const compaction = out.find((e) => e.type === 'progress' && e.event?.stream === 'compaction');
    expect(compaction.text).toBe('compacted 20000→3000 tokens');
    expect(compaction.event.data).toMatchObject({
      tokensBefore: 20000,
      tokensAfter: 3000,
      summary: 'checkpoint summary',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, totalTokens: 120 },
    });
  });

  it('marks a preserved max_tokens draft as incomplete in the selected UI language', async () => {
    setCurrentLang('zh');
    try {
      const out = await collect([{
        type: 'done',
        result: {
          text: '已生成的报告内容',
          meta: {
            error: null,
            convergenceSignals: ['output_limit_continuation', 'output_limit_unrecovered'],
          },
        },
      }]);

      expect(out).toEqual([{
        type: 'final',
        text: '已生成的报告内容\n\n内容达到模型单次输出上限，以上结果可能不完整。你可以继续生成剩余内容。',
      }]);
    } finally {
      setCurrentLang('en');
    }
  });

  it('surfaces a named tool call immediately and enriches it at execution without another start', async () => {
    const content = 'x'.repeat(5200);
    const out = await collect([
      { type: 'tool_delta', name: 'write_file', id: 'c-write', inputDelta: '', inputBytes: 0 },
      { type: 'tool_delta', name: 'write_file', id: 'c-write', inputDelta: '{"path":"notes/report.md","content":"', inputBytes: 36 },
      { type: 'tool_delta', name: 'write_file', id: 'c-write', inputDelta: content.slice(0, 600), inputBytes: 636 },
      { type: 'tool_delta', name: 'write_file', id: 'c-write', inputDelta: content.slice(600), inputBytes: 5236 },
      { type: 'tool_start', name: 'write_file', id: 'c-write', input: { path: 'notes/report.md', content } },
      { type: 'tool_end', name: 'write_file', id: 'c-write', result: 'wrote notes/report.md' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);

    const starts = out.filter((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    expect(starts).toHaveLength(1);
    expect(starts[0].event.stream).toBe('tool');
    expect(starts[0].event.data.name).toBe('write_file');
    expect(starts[0].event.data.arguments).toBeUndefined();
    expect(starts[0].event.data.execution_state).toBe('proposed');
    const executionUpdate = out.find((e) => (
      e.type === 'event'
      && e.event?.stream === 'tool'
      && e.event?.data?.phase === 'progress'
      && e.event?.data?.id === 'c-write'
    ));
    expect(executionUpdate?.event.data.arguments).toEqual({ path: 'notes/report.md', content });
    expect(executionUpdate?.event.data.execution_state).toBe('running');
    const endIdx = out.findIndex((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    const startIdx = out.findIndex((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeGreaterThan(startIdx);
  });

  it('uses the same early lifecycle contract for non-file tools', async () => {
    const out = await collect([
      { type: 'tool_delta', name: 'web_fetch', id: 'c-web', inputDelta: '', inputBytes: 0 },
      { type: 'tool_start', name: 'web_fetch', id: 'c-web', input: { url: 'https://example.com/docs' } },
      { type: 'tool_end', name: 'web_fetch', id: 'c-web', result: 'ok' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);

    const lifecycle = out
      .filter((e) => e.type === 'event' && e.event?.stream === 'tool')
      .map((e) => ({ phase: e.event.data.phase, id: e.event.data.id }));
    expect(lifecycle).toEqual([
      { phase: 'start', id: 'c-web' },
      { phase: 'progress', id: 'c-web' },
      { phase: 'end', id: 'c-web' },
    ]);
  });

  it('closes an announced but unexecuted call with an authoritative skipped state', async () => {
    const out = await collect([
      { type: 'tool_delta', name: 'cross_session_memory', id: 'not-run', inputDelta: '' },
      { type: 'tool_start', name: 'cross_session_memory', id: 'not-run', input: {}, skipped: true },
      { type: 'tool_end', name: 'cross_session_memory', id: 'not-run', result: 'Not executed: turn budget reached.', skipped: true, isError: true, durationMs: 0 },
      { type: 'done', result: { text: 'Stopped', meta: { error: null, termination: { status: 'stopped', reason: 'tool_loop_limit' } } } },
    ]);
    const lifecycle = out.filter(e => e.type === 'event' && e.event?.stream === 'tool').map(e => e.event.data);
    expect(lifecycle.map(data => data.execution_state)).toEqual(['proposed', 'skipped', 'skipped']);
    expect(lifecycle.filter(data => data.phase === 'start')).toHaveLength(1);
    expect(lifecycle.at(-1)).toMatchObject({ phase: 'end', id: 'not-run', duration_ms: 0 });
  });

  it('does not surface an uncorrelatable early call when its id is absent', async () => {
    const out = await collect([
      { type: 'tool_delta', name: 'write_file', id: '', inputDelta: '', inputBytes: 0 },
      { type: 'tool_start', name: 'write_file', id: 'c-late-id', input: { path: 'report.md', content: 'body' } },
      { type: 'tool_end', name: 'write_file', id: 'c-late-id', result: 'written' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);

    const starts = out.filter((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    expect(starts).toHaveLength(1);
    expect(starts[0].event.data.id).toBe('c-late-id');
    expect(starts[0].event.data.arguments).toEqual({ path: 'report.md', content: 'body' });
  });

  it('persists tool end-to-end duration from the first streamed call event', async () => {
    const ticks = [1_000, 1_640];
    const out = await collect([
      { type: 'tool_delta', name: 'write_file', id: 'c-e2e', inputDelta: '', inputBytes: 0 },
      { type: 'tool_delta', name: 'write_file', id: 'c-e2e', inputDelta: '{"path":"report.html"', inputBytes: 21 },
      { type: 'tool_start', name: 'write_file', id: 'c-e2e', input: { path: 'report.html', content: 'body' } },
      { type: 'tool_end', name: 'write_file', id: 'c-e2e', result: 'written', durationMs: 9 },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { nowMs: () => ticks.shift() ?? 1_640 });

    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.duration_ms).toBe(9);
    expect(endEvent.event.data.end_to_end_duration_ms).toBe(640);
  });

  it('falls back to the execution boundary when the provider emits no tool deltas', async () => {
    const ticks = [5_000, 5_025];
    const out = await collect([
      { type: 'tool_start', name: 'read_file', id: 'c-exec-only', input: { path: 'notes.md' } },
      { type: 'tool_end', name: 'read_file', id: 'c-exec-only', result: 'notes', durationMs: 31 },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { nowMs: () => ticks.shift() ?? 5_025 });

    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.duration_ms).toBe(31);
    expect(endEvent.event.data.end_to_end_duration_ms).toBe(31);
  });

  it('does not wait for a fragmented path before surfacing a write_file start event', async () => {
    const content = 'body';
    const out = await collect([
      { type: 'tool_delta', name: 'write_file', id: 'c-fragmented-path', inputDelta: '{"path":"sn', inputBytes: 11 },
      { type: 'tool_delta', name: 'write_file', id: 'c-fragmented-path', inputDelta: 'ake-game.html', inputBytes: 24 },
      { type: 'tool_delta', name: 'write_file', id: 'c-fragmented-path', inputDelta: '","content":"body"}', inputBytes: 42 },
      { type: 'tool_start', name: 'write_file', id: 'c-fragmented-path', input: { path: 'snake-game.html', content } },
      { type: 'tool_end', name: 'write_file', id: 'c-fragmented-path', result: 'wrote snake-game.html' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);

    const starts = out.filter((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    expect(starts).toHaveLength(1);
    expect(starts[0].event.data.arguments).toBeUndefined();
    const executionUpdate = out.find((e) => (
      e.type === 'event' && e.event?.data?.phase === 'progress'
    ));
    expect(executionUpdate?.event.data.arguments).toEqual({ path: 'snake-game.html', content });
  });

  it('read_files with one paths item carries the Skill display name without another scan', async () => {
    const uid = 'u-skill-event';
    const skillId = '16e1bfcb3426';
    const skillPath = `${userMarketplaceSkillsDir(uid)}/${skillId}/SKILL.md`;
    const skillDisplayNameById = new Map([[skillId, 'agent-creator']]);
    const meta = skillReadMetadataForToolStart(
      'read_files',
      { paths: [{ path: skillPath }] },
      { userId: uid, skillDisplayNameById },
    );
    expect(meta).toEqual({
      skill_id: skillId,
      skill_name: 'agent-creator',
      skill_system: 'A.platform',
      skill_file: 'SKILL.md',
    });

    const out = await collect([
      { type: 'tool_start', name: 'read_files', id: 'c-skill', input: { paths: [{ path: skillPath }] } },
      { type: 'tool_end', name: 'read_files', id: 'c-skill', result: '<file>body</file>' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { userId: uid, skillDisplayNameById });
    const startEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(startEvent.event.data.skill_name).toBe('agent-creator');
    expect(startEvent.event.data.skill_id).toBe(skillId);
    expect(endEvent.event.data.skill_name).toBe('agent-creator');
    expect(endEvent.event.data.skill_file).toBe('SKILL.md');
  });

  it('read_file of a hidden system SKILL.md carries a friendly label through tool_end', async () => {
    const uid = 'u-system-skill-event';
    const skillPath = `${userSystemSkillsDir(uid)}/agent-creator/SKILL.md`;
    const meta = skillReadMetadataForToolStart(
      'read_file',
      { path: skillPath },
      { userId: uid },
    );
    expect(meta).toEqual({
      skill_id: 'agent-creator',
      skill_name: 'agent-creator',
      skill_system: 'system',
      skill_file: 'SKILL.md',
    });

    const out = await collect([
      { type: 'tool_start', name: 'read_file', id: 'c-system-skill', input: { path: skillPath } },
      {
        type: 'tool_end',
        name: 'read_file',
        id: 'c-system-skill',
        result: '<persisted-output ref="read_file.deadbeef" tool="read_file" size="41420">preview</persisted-output>',
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { userId: uid });
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.skill_name).toBe('agent-creator');
    expect(endEvent.event.data.skill_system).toBe('system');
    expect(endEvent.event.data.skill_file).toBe('SKILL.md');
  });

  it('read_file of a platform agent-private SKILL.md carries its resource label', () => {
    const uid = 'u-private-skill-event';
    const skillPath = `${userMarketplaceAgentSkillsDir(uid, '79df9cc89f5f')}/stage-plan/SKILL.md`;
    expect(skillReadMetadataForToolStart(
      'read_file',
      { path: skillPath },
      { userId: uid },
    )).toEqual({
      skill_id: 'stage-plan',
      skill_name: 'stage-plan',
      skill_system: 'B',
      skill_file: 'SKILL.md',
    });
  });

  it('labels run-scoped Skill entry and reference reads without exposing the read ref', async () => {
    const skillMetadataByReadRef = new Map([
      ['5aa5286f3aee', {
        id: 'release-decision',
        name: 'Release Decision',
        source: 'custom',
      }],
    ]);

    expect(skillReadMetadataForToolStart(
      'read_file',
      { path: '@skill/5aa5286f3aee' },
      { userId: 'u-runtime-skill', skillMetadataByReadRef },
    )).toEqual({
      skill_id: 'release-decision',
      skill_name: 'Release Decision',
      skill_system: 'A.custom',
      skill_file: 'SKILL.md',
    });

    const out = await collect([
      {
        type: 'tool_start',
        name: 'read_file',
        id: 'c-skill-reference',
        input: { path: '@skill/5aa5286f3aee/references/release-decision.md' },
      },
      {
        type: 'tool_end',
        name: 'read_file',
        id: 'c-skill-reference',
        result: '<file>reference body</file>',
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { userId: 'u-runtime-skill', skillMetadataByReadRef });
    const startEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');

    expect(startEvent.event.data).toMatchObject({
      skill_id: 'release-decision',
      skill_name: 'Release Decision',
      skill_file: 'references/release-decision.md',
    });
    expect(endEvent.event.data).toMatchObject({
      skill_id: 'release-decision',
      skill_name: 'Release Decision',
      skill_file: 'references/release-decision.md',
    });
    expect(JSON.stringify([startEvent, endEvent])).not.toContain('skill_name":"5aa5286f3aee');
  });

  it.each([
    ['system', 'system'],
    ['builtin', 'A.platform'],
    ['platform', 'A.platform'],
    ['external', 'B'],
    ['global', 'B'],
    ['unknown', 'B'],
  ] as const)('maps run-scoped %s Skill reads to the %s event system', (source, skillSystem) => {
    const skillMetadataByReadRef = new Map([
      ['runtime-ref', { id: `${source}-skill`, name: `${source} Skill`, source }],
    ]);

    expect(skillReadMetadataForToolStart(
      'read_file',
      { path: '@skill/runtime-ref/references/guide.md' },
      { skillMetadataByReadRef },
    )).toEqual({
      skill_id: `${source}-skill`,
      skill_name: `${source} Skill`,
      skill_system: skillSystem,
      skill_file: 'references/guide.md',
    });
  });

  it.each([
    ['unknown ref', '@skill/not-listed/references/guide.md'],
    ['parent traversal', '@skill/runtime-ref/../secret.md'],
    ['dot segment', '@skill/runtime-ref/./guide.md'],
    ['empty segment', '@skill/runtime-ref/references//guide.md'],
    ['backslash separator', '@skill/runtime-ref\\references\\guide.md'],
    ['lookalike prefix', 'notes/@skill/runtime-ref'],
  ])('does not attribute a %s as a trusted run-scoped Skill read', (_scenario, requestedPath) => {
    const skillMetadataByReadRef = new Map([
      ['runtime-ref', { id: 'trusted-skill', name: 'Trusted Skill', source: 'custom' }],
    ]);

    expect(skillReadMetadataForToolStart(
      'read_file',
      { path: requestedPath },
      { skillMetadataByReadRef },
    )).toBeNull();
  });

  it('read_file of marketplace agent.json carries the agent display name', async () => {
    const uid = 'u-agent-event';
    const agentId = '4430ca181349';
    const agentPath = `${userMarketplaceAgentsDir(uid)}/${agentId}/agent.json`;
    const agentDisplayNameById = new Map([[agentId, '学习路径设计师']]);
    const meta = agentReadMetadataForToolStart(
      'read_file',
      { path: agentPath },
      { userId: uid, agentDisplayNameById },
    );
    expect(meta).toEqual({
      agent_id: agentId,
      agent_name: '学习路径设计师',
      agent_system: 'marketplace',
    });

    const out = await collect([
      { type: 'tool_start', name: 'read_file', id: 'c-agent', input: { path: agentPath } },
      { type: 'tool_end', name: 'read_file', id: 'c-agent', result: '{"name":"学习路径设计师"}' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { userId: uid, agentDisplayNameById });
    const startEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(startEvent.event.data.agent_name).toBe('学习路径设计师');
    expect(startEvent.event.data.agent_id).toBe(agentId);
    expect(endEvent.event.data.agent_name).toBe('学习路径设计师');
    expect(endEvent.event.data.agent_file).toBe('agent.json');
  });

  it.each(['dispatch_to', 'hand_off_to'])(
    '%s persists the delegated Agent identity after an early tool announcement', async (name) => {
      const agentId = 'd76b91de8c7b';
      const out = await collect([
        { type: 'tool_delta', id: 'delegate-1', name, inputDelta: '' } as AgentRunEvent,
        { type: 'tool_start', id: 'delegate-1', name, input: { to: agentId, message: 'Build a game' } },
        { type: 'tool_progress', id: 'delegate-1', name, message: 'Agent running' },
        { type: 'tool_end', id: 'delegate-1', name, result: 'done' },
      ], { agentDisplayNameById: new Map([[agentId, 'ProductDemoBuilder']]) });
      const events = out.filter((event) => event.type === 'event').map((event) => event.event.data);
      expect(events.map((event) => event.phase)).toEqual(['start', 'progress', 'progress', 'end']);
      for (const event of events.slice(1)) {
        expect(event).toMatchObject({ agent_id: agentId, agent_name: 'ProductDemoBuilder' });
        expect(event).not.toHaveProperty('agent_file');
      }
    },
  );

  it.each([
    ['list_connector_tools', { connector_id: 'connector-instance-91f0' }],
    ['call_connector_tool', {
      connector_id: 'connector-instance-91f0',
      tool_name: 'search',
      args: { query: 'release plan' },
    }],
  ])('%s carries the visible Connector name through tool_end', async (name, input) => {
    const connectorDisplayNameById = new Map([
      ['connector-instance-91f0', 'Notion Workspace'],
    ]);
    const out = await collect([
      { type: 'tool_start', name, id: 'c-connector', input },
      { type: 'tool_end', name, id: 'c-connector', result: 'ok' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { connectorDisplayNameById });
    const startEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'start');
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');

    expect(startEvent.event.data).toMatchObject({
      connector_id: 'connector-instance-91f0',
      connector_name: 'Notion Workspace',
    });
    expect(endEvent.event.data).toMatchObject({
      connector_id: 'connector-instance-91f0',
      connector_name: 'Notion Workspace',
    });
  });

  it('does not invent Connector metadata outside the visible snapshot', async () => {
    const out = await collect([
      {
        type: 'tool_start',
        name: 'call_connector_tool',
        id: 'c-hidden-connector',
        input: { connector_id: 'hidden-instance', tool_name: 'search', args: {} },
      },
      { type: 'tool_end', name: 'call_connector_tool', id: 'c-hidden-connector', result: 'denied' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { connectorDisplayNameById: new Map() });
    const toolEvents = out.filter((e) => e.type === 'event' && e.event?.stream === 'tool');

    expect(toolEvents.every((e) => e.event.data.connector_name === undefined)).toBe(true);
  });

  it('retry event → friendly Chinese progress, raw reason not leaked', async () => {
    const out = await collect([
      { type: 'retry', attempt: 1, reason: 'terminated' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const retryProgress = out.find(
      (e) => e.type === 'progress' && typeof e.text === 'string' && e.text.startsWith('Retrying'),
    );
    expect(retryProgress).toBeDefined();
    expect(retryProgress.text).toBe('Retrying·Connection dropped');
    expect(retryProgress.event).toEqual({
      stream: 'runtime',
      data: { phase: 'retrying', attempt: 1 },
    });
    // Raw English error sentinel must not survive into user-visible text.
    expect(retryProgress.text).not.toContain('terminated');
    expect(retryProgress.text).not.toContain('retry #');
  });

  it('context_status event → semantic context event without language-specific text', async () => {
    const out = await collect([
      {
        type: 'context_status',
        phase: 'history_summary_start',
        data: { turns: 13 },
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const row = out.find((e) => e.type === 'event' && e.event?.stream === 'context');
    expect(row).toBeDefined();
    expect(row.event.data.phase).toBe('history_summary_start');
    expect(row.event.data.turns).toBe(13);
    expect(JSON.stringify(row)).not.toContain('上下文');
  });

  it('retry event with attempt>=2 → shows the attempt number', async () => {
    const out = await collect([
      { type: 'retry', attempt: 2, reason: 'fetch failed' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const retryProgress = out.find(
      (e) => e.type === 'progress' && typeof e.text === 'string' && e.text.includes('Retry attempt'),
    );
    expect(retryProgress.text).toBe('Retry attempt 2·Connection dropped');
  });

  it('retry event maps missing finish_reason to a connection drop', async () => {
    const out = await collect([
      { type: 'retry', attempt: 1, reason: 'Stream ended without finish_reason' },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const retryProgress = out.find(
      (e) => e.type === 'progress' && typeof e.text === 'string' && e.text.startsWith('Retrying'),
    );
    expect(retryProgress.text).toBe('Retrying·Connection dropped');
    expect(retryProgress.text).not.toContain('finish_reason');
  });

  it('user-configured provider auth fallback stays visible in production and does not look like a network retry', async () => {
    setCurrentLang('zh');
    try {
      const out = await collect([
        {
          type: 'provider_fallback',
          reason: 'auth',
          providerId: 'openai-codex',
          candidateIndex: 1,
          candidateCount: 3,
        },
        { type: 'done', result: { text: '', meta: { error: null } } },
      ], { isDev: false });
      const progress = out.find((e) => e.type === 'progress');
      expect(progress.text).toContain('OpenAI Codex 模型凭证已失效');
      expect(progress.text).toContain('备用模型继续执行');
      expect(progress.text).not.toContain('网络异常');
      expect(progress.event).toEqual({
        stream: 'provider',
        data: {
          phase: 'fallback',
          reason: 'auth',
          provider_id: 'openai-codex',
          candidate_index: 1,
          candidate_count: 3,
        },
      });
    } finally {
      setCurrentLang('en');
    }
  });

  it('tool_end with isError → end event flags isError + carries preview', async () => {
    const out = await collect([
      { type: 'tool_start', name: 'bash', id: 'c3', input: { command: 'false' } },
      { type: 'tool_end', name: 'bash', id: 'c3', result: 'exit 1: command failed', isError: true },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.isError).toBe(true);
    expect(endEvent.event.data.result_preview).toContain('exit 1');
  });

  it('recoverable tool-guard metadata survives mapping for the renderer', async () => {
    const out = await collect([
      { type: 'tool_start', name: 'bash', id: 'c4', input: { command: 'old compacted preview' } },
      {
        type: 'tool_end',
        name: 'bash',
        id: 'c4',
        result: 'Recoverable input problem detected for bash. The bash tool is still available; this is not a tool limitation.',
        isError: true,
        errorCode: 'E_RECOVERABLE_TOOL_GUARD',
        errorSeverity: 'recoverable',
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.isError).toBe(true);
    expect(endEvent.event.data.errorCode).toBe('E_RECOVERABLE_TOOL_GUARD');
    expect(endEvent.event.data.errorSeverity).toBe('recoverable');
    expect(endEvent.event.data.result_preview).toContain('tool is still available');
  });

  it('tool_end with small raw result → end event carries `output` (in-memory expand path)', async () => {
    const body = 'line A\nline B\nline C';
    const out = await collect([
      { type: 'tool_start', name: 'read_file', id: 'c1', input: { path: 'x.md' } },
      { type: 'tool_end', name: 'read_file', id: 'c1', result: body },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.output).toBe(body);
    expect(endEvent.event.data.result_path).toBeUndefined();
  });

  it('tool_end uses model-hidden persisted-output metadata for the UI path', async () => {
    const marker = '<persisted-output ref="bash.0123456789abcdef" tool="bash" size="71234">bounded preview</persisted-output>';
    const out = await collect([
      { type: 'tool_start', name: 'bash', id: 'c2-new', input: { command: 'curl big' } },
      {
        type: 'tool_end',
        name: 'bash',
        id: 'c2-new',
        result: marker,
        persistedOutput: {
          path: '/Users/x/.orkas/data/u1/local/tool-results/u1-conv-cid/bash.0123456789abcdef.txt',
          size: 71234,
          ref: 'bash.0123456789abcdef',
        },
      },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.result_path)
      .toBe('/Users/x/.orkas/data/u1/local/tool-results/u1-conv-cid/bash.0123456789abcdef.txt');
    expect(endEvent.event.data.result_size).toBe(71234);
    expect(endEvent.event.data.output).toBeUndefined();
  });

  it('legacy path-bearing <persisted-output> markers remain expandable', async () => {
    // tool-result-cap.ts rewrites oversized tool results into this
    // marker shape; the model + the event mapper both consume it. The
    // renderer's click-to-expand uses `result_path` to IPC-read the
    // full body off disk.
    const marker =
      `<persisted-output tool="bash" size="71234" path="/Users/x/.orkas/data/u1/local/tool-results/u1-conv-cid/bash.abc123.txt">\n` +
      `first 2000 chars …\n\n... [69234 chars omitted] ...\n\nlast 500 chars\n` +
      `[Full content saved to: /Users/x/.orkas/data/u1/local/tool-results/u1-conv-cid/bash.abc123.txt. Use read_file(path) to retrieve verbatim.]\n` +
      `</persisted-output>`;
    const out = await collect([
      { type: 'tool_start', name: 'bash', id: 'c2', input: { command: 'curl big' } },
      { type: 'tool_end', name: 'bash', id: 'c2', result: marker },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ]);
    const endEvent = out.find((e) => e.type === 'event' && e.event?.data?.phase === 'end');
    expect(endEvent.event.data.result_path)
      .toBe('/Users/x/.orkas/data/u1/local/tool-results/u1-conv-cid/bash.abc123.txt');
    expect(endEvent.event.data.result_size).toBe(71234);
    // When spilled, we do NOT also stuff `output` — the renderer's
    // click handler exclusively goes through the IPC path. Avoids
    // duplicating the (potentially large) marker text on the wire.
    expect(endEvent.event.data.output).toBeUndefined();
  });

  it('localizes known runner fallback text', async () => {
    setCurrentLang('zh');
    try {
      const out = await collect([
        { type: 'done', result: { text: '(Tool loop limit reached)', meta: { error: null } } },
      ]);
      expect(out).toEqual([{ type: 'final', text: '（工具循环轮次已达上限）' }]);
    } finally {
      setCurrentLang('en');
    }
  });

  it('reports a save failure to the user without suggesting a provider retry', async () => {
    setCurrentLang('zh');
    try {
      const out = await collect([{ type: 'done', result: { text: '', meta: {
        error: { kind: 'storage', code: 'SESSION_PERSISTENCE_FAILED', message: 'private storage detail' },
      } } }]);
      expect(out).toEqual([{
        type: 'error',
        text: '任务进度未能保存，后续操作已暂停。请检查磁盘空间和写入权限后重试。请保持 Orkas 开启，以保留尚未保存的进度。',
        failureKind: 'model', failureCode: 'session_persistence_failed', retryExhausted: true,
      }]);
    } finally { setCurrentLang('en'); }
  });

  it('reports exhausted result storage as terminal without leaking storage diagnostics', async () => {
    setCurrentLang('zh');
    try {
      const out = await collect([{ type: 'done', result: { text: '', meta: {
        error: { kind: 'storage', code: 'TOOL_RESULT_PERSISTENCE_FAILED', message: '/private/path ENOSPC' },
      } } }]);
      expect(out).toEqual([{
        type: 'error',
        text: '工具已执行，但多次重试后仍无法保存完整结果，当前任务已停止。请检查磁盘空间和写入权限；再次执行前，请先核实已完成的操作。',
        failureKind: 'model', failureCode: 'tool_result_persistence_failed', retryExhausted: true,
      }]);
    } finally { setCurrentLang('en'); }
  });

  it('localizes storage exhaustion and emits a stable failure code', async () => {
    setCurrentLang('zh');
    try {
      const out = await collect([
        {
          type: 'done',
          result: {
            text: '',
            meta: {
              error: {
                kind: 'provider_error',
                message: 'ENOSPC: no space left on device, write',
                // Legacy/provider adapters may preserve only the generic code;
                // the exact ENOSPC message must still map to storage_full.
                code: 'PROVIDER_ERROR',
              },
            },
          },
        },
      ]);
      expect(out).toEqual([{
        type: 'error',
        text: '存储空间不足，请释放空间后重试。',
        failureKind: 'model',
        failureCode: 'storage_full',
        failurePhase: 'provider_wait',
      }]);
    } finally {
      setCurrentLang('en');
    }
  });

  it('treats an Orkas-looking quota code from a BYO provider as provider balance', async () => {
    setCurrentLang('zh');
    try {
      const out = await collect([
        {
          type: 'done',
          result: {
            text: '',
            meta: {
              provider: 'deepseek',
              error: {
                kind: 'provider_error',
                message: 'payment required',
                code: 'orkas_llm_quota_exceeded',
              },
            },
          },
        },
      ]);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({
        type: 'error',
        failureCode: 'provider_balance',
        failurePhase: 'provider_wait',
      });
      expect(String(out[0].text || '')).toContain('DeepSeek');
      expect(String(out[0].text || '')).toContain('余额不足');
      expect(String(out[0].text || '')).not.toContain('积分不足');
    } finally {
      setCurrentLang('en');
    }
  });

  it.each([
    ['PROVIDER_EMPTY_NORMAL', 'empty_response_normal'],
    ['PROVIDER_EMPTY_SAFETY', 'empty_response_safety'],
    ['PROVIDER_EMPTY_UNKNOWN', 'empty_response_unknown'],
    ['PROVIDER_EMPTY_RESPONSE', 'empty_response_unknown'],
    ['PROVIDER_EMPTY_TRANSPORT', 'provider_network'],
  ] as const)('maps %s to a bounded empty-response failure code', async (code, failureCode) => {
    setCurrentLang('zh');
    try {
      const out = await collect([
        {
          type: 'done',
          result: {
            text: '',
            meta: {
              error: {
                kind: 'provider_error',
                message: 'empty response',
                code,
              },
            },
          },
        },
      ]);
      expect(out).toEqual([{
        type: 'error',
        text: '模型未返回内容',
        failureKind: 'model',
        failureCode,
        failurePhase: 'provider_wait',
      }]);
    } finally {
      setCurrentLang('en');
    }
  });

  it('names the user-configured provider on a third-party balance failure, never Orkas credits', async () => {
    // W4-3: BYOK balance exhaustion used the same "credits" wording as Orkas
    // billing, sending users to the wrong top-up page. The two must stay
    // visually distinct: third-party balance names the provider account,
    // Orkas billing keeps the credits wording (previous case).
    setCurrentLang('zh');
    try {
      const out = await collect([
        {
          type: 'done',
          result: {
            text: '',
            meta: {
              provider: 'deepseek',
              error: {
                kind: 'provider_error',
                message: 'insufficient_balance: your account balance is not enough',
                code: 'INSUFFICIENT_BALANCE',
              },
            },
          },
        },
      ]);
      expect(out).toHaveLength(1);
      const text = String(out[0].text || '');
      expect(text).toContain('DeepSeek');
      expect(text).toContain('余额不足');
      expect(text).not.toContain('积分不足');
      expect(out[0]).toMatchObject({ type: 'error', failureCode: 'provider_balance' });
    } finally {
      setCurrentLang('en');
    }
  });

  it('keeps a 403 permission cause consistent between terminal metadata and display', async () => {
    const out = await collect([{ type: 'done', result: { text: '', meta: {
      provider: 'custom', error: { kind: 'provider_error', code: 'PROVIDER_ERROR', statusCode: 403,
        message: 'Not authorized to operate on this resource' },
    } } }]);
    expect(out).toEqual([expect.objectContaining({ type: 'error', failureCode: 'provider_permission' })]);
    expect(out[0]).toMatchObject({ text: expect.stringContaining('HTTP 403'),
      detail: expect.stringContaining('Not authorized to operate on this resource') });
  });

  it('preserves an unclassified provider diagnostic through terminal display', async () => {
    const message = 'There is no rate limit; the supplied operation is invalid';
    const out = await collect([{ type: 'done', result: { text: '', meta: {
      provider: 'custom', error: { kind: 'provider_error', code: 'unrecognized_gateway_code', message },
    } } }]);
    expect(out).toEqual([expect.objectContaining({
      type: 'error', text: message, failureCode: 'provider_error', failureRawCode: 'unrecognized_gateway_code',
    })]);
  });

  it('localizes a mid-stream cutoff and classifies it as provider_network', async () => {
    setCurrentLang('zh');
    try {
      const out = await collect([
        { type: 'text_delta', text: '已完成一部分' },
        {
          type: 'done',
          result: {
            text: '',
            meta: {
              error: {
                kind: 'provider_error',
                message: 'terminated',
                code: 'PROVIDER_ERROR',
              },
            },
          },
        },
      ]);
      expect(out).toEqual([
        { type: 'delta', text: '已完成一部分', phase: 'commentary' },
        {
          type: 'error',
          text: '模型连接不稳定，请稍后再试。',
          failureKind: 'model',
          failureCode: 'provider_network',
          failurePhase: 'model_text',
        },
      ]);
    } finally {
      setCurrentLang('en');
    }
  });

  it('keeps an explicit request timeout in the provider_timeout category', async () => {
    for (const error of [
      {
        kind: 'timeout' as const,
        message: 'Request timed out',
        code: 'PROVIDER_ERROR',
      },
      {
        kind: 'provider_error' as const,
        message: 'socket request failed',
        code: 'ETIMEDOUT',
      },
    ]) {
      const out = await collect([
        {
          type: 'done',
          result: {
            text: '',
            meta: {
              error,
            },
          },
        },
      ]);
      expect(out).toEqual([{
        type: 'error',
        text: 'The model connection is unstable. Try again later.',
        failureKind: 'model',
        failureCode: 'provider_timeout',
        failurePhase: 'provider_wait',
      }]);
    }
  });

  // W0 remediation: the provider_error fallback once absorbed max_tokens
  // truncation, endpoint-level HTTP rejections, and exhausted retries — a
  // third of hard failures were unclassifiable in weekly conversation
  // sampling. Each named class must map to its own stable code.
  it('classifies a max_tokens truncation as provider_max_tokens', async () => {
    const out = await collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            error: {
              kind: 'provider_error',
              message: 'Model output reached max_tokens (16384) before completing the turn; the partial response was discarded because it contained non-recoverable content and could include an incomplete tool call.',
              code: 'OUTPUT_LIMIT',
            },
          },
        },
      },
    ]);
    expect(out).toEqual([expect.objectContaining({
      type: 'error',
      failureKind: 'model',
      failureCode: 'provider_max_tokens',
      failurePhase: 'provider_wait',
    })]);
  });

  it('classifies exhausted runner retries as provider_retries_exhausted', async () => {
    const out = await collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            error: {
              kind: 'provider_error',
              message: 'Max retries exceeded',
              code: 'PROVIDER_RETRIES_EXHAUSTED',
            },
          },
        },
      },
    ]);
    expect(out).toEqual([expect.objectContaining({
      type: 'error',
      failureKind: 'model',
      failureCode: 'provider_retries_exhausted',
      retryExhausted: true,
      failurePhase: 'provider_wait',
    })]);
  });

  // The wrapper only says the candidate chain ended. A 4xx below it is still an
  // endpoint rejection, and dashboards must not read that as spent retries.
  it.each([
    [400, 'provider_http_400'],
    [410, 'provider_http_410'],
    [422, 'provider_http_422'],
    [499, 'provider_http_499'],
    [399, 'provider_retries_exhausted'],
    [500, 'provider_http_500'],
    [undefined, 'provider_retries_exhausted'],
  ])('keeps an HTTP %s visible through an exhausted candidate chain', async (statusCode, failureCode) => {
    const out = await collect([{
      type: 'done',
      result: { text: '', meta: { error: {
        kind: 'provider_error', message: 'Rejected', code: 'PROVIDER_RETRIES_EXHAUSTED', statusCode,
      } } },
    }]);
    expect(out).toEqual([expect.objectContaining({
      type: 'error', failureKind: 'model', failureCode, retryExhausted: true, failurePhase: 'provider_wait',
    })]);
  });

  it.each([
    ['PROVIDER_NETWORK_EXHAUSTED', true],
    ['RETRY_EXHAUSTED', true],
    ['ECONNRESET', false],
    ['PROVIDER_EMPTY_TRANSPORT', false],
    ['PROVIDER_NO_FIRST_EVENT_TIMEOUT', false],
    ['PROVIDER_NETWORK_EXHAUSTED_LOOKALIKE', false],
  ])('preserves explicit exhaustion for %s without inferring it from retry progress or prose', async (code, exhausted) => {
    const out = await collect([
      { type: 'retry', attempt: 1, reason: 'fetch failed' },
      { type: 'done', result: { text: '', meta: { error: {
        kind: 'provider_error', code: String(code),
        message: 'fetch failed; PROVIDER_NETWORK_EXHAUSTED mentioned in diagnostic text',
      } } } },
    ]);
    const failure = out.find((event) => event.type === 'error');
    expect(failure).toBeDefined();
    expect(failure.retryExhausted === true).toBe(exhausted);
    if (code === 'PROVIDER_NETWORK_EXHAUSTED') expect(failure.failureCode).toBe('provider_network');
    expect(out.some((event) => event.type === 'final')).toBe(false);
  });

  it('does not carry exhaustion into a later run sharing failure diagnostics', async () => {
    const failureTrackingScope = {};
    const fail = (code: string) => collect([{ type: 'done', result: { text: '', meta: {
      error: { kind: 'provider_error', code, message: 'fetch failed' },
    } } }], { failureTrackingScope });
    expect((await fail('PROVIDER_NETWORK_EXHAUSTED'))[0].retryExhausted).toBe(true);
    const later = await fail('ECONNRESET');
    expect(later[0].failureCode).toBe('provider_network');
    expect(later[0].retryExhausted).toBeUndefined();
  });

  it('classifies an endpoint-level HTTP 4xx by status without leaking a raw code', async () => {
    const out = await collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            error: {
              kind: 'provider_error',
              message: '410 status code (no body)',
              code: 'PROVIDER_ERROR',
              statusCode: 410,
            },
          },
        },
      },
    ]);
    expect(out).toEqual([expect.objectContaining({
      type: 'error',
      failureKind: 'model',
      failureCode: 'provider_http_410',
    })]);
    expect(out[0].failureRawCode).toBeUndefined();
  });

  it.each([400, 404, 502])('keeps a structured %s provider body out of the user-visible terminal error', async (status) => {
    setCurrentLang('en');
    try {
      const out = await collect([
        {
          type: 'done',
          result: {
            text: '',
            meta: {
              provider: 'openai-compatible',
              error: {
                kind: 'provider_error',
                message: `${status}: {"message":"No active credentials for provider: internal-route-fixture","request_id":"req_fixture_private"}`,
                code: 'PROVIDER_ERROR',
                statusCode: status,
              },
            },
          },
        },
      ]);
      expect(out).toEqual([expect.objectContaining({
        type: 'error',
        failureKind: 'model',
        failureCode: `provider_http_${status}`,
      })]);
      expect(String(out[0].text || '')).toContain(`HTTP ${status}`);
      expect(String(out[0].text || '')).not.toContain('internal-route-fixture');
      expect(String(out[0].text || '')).not.toContain('No active credentials');
      expect(String(out[0].text || '')).not.toContain('req_fixture_private');
      expect(out[0].detail).not.toContain('req_fixture_private');
    } finally {
      setCurrentLang('en');
    }
  });

  it('maps exhausted in-run candidates to actionable unavailable-model guidance', async () => {
    setCurrentLang('zh');
    try {
      const out = await collect([
        {
          type: 'done',
          result: {
            text: '',
            meta: {
              error: {
                kind: 'provider_error',
                message: 'rotating-provider: no candidates',
                code: 'PROVIDER_CANDIDATES_UNAVAILABLE',
              },
            },
          },
        },
      ]);
      expect(out).toEqual([expect.objectContaining({
        type: 'error',
        failureKind: 'model',
        failureCode: 'provider_unavailable',
      })]);
      expect(String(out[0].text || '')).toContain('暂时不可用');
      expect(String(out[0].text || '')).not.toContain('rotating-provider');
      expect(String(out[0].text || '')).not.toContain('no candidates');
    } finally {
      setCurrentLang('en');
    }
  });

  it('diagnoses a repeatedly failing custom endpoint on the second consecutive 4xx', async () => {
    // W4-1 replay: a custom provider answered `410 (no body)` three runs in a
    // row; the user only ever saw "模型调用失败：410" and left with nothing.
    // From the second consecutive endpoint-level failure the visible error
    // must say the endpoint itself is suspect and point at Settings; a
    // successful run clears the suspicion again.
    const mapper = await import('../../../src/main/model/core-agent/event-mapper');
    mapper.resetCustomEndpointFailureTracking();
    const failureTrackingScope = {};
    const failedRun = () => collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            provider: 'custom',
            error: {
              kind: 'provider_error' as const,
              message: '410 status code (no body)',
              code: 'PROVIDER_ERROR',
              statusCode: 410,
            },
          },
        },
      },
    ], { failureTrackingScope });

    const first = await failedRun();
    expect(String(first[0].text || '')).not.toContain('endpoint');

    const second = await failedRun();
    expect(String(second[0].text || '')).toContain('endpoint');
    expect(String(second[0].text || '')).toContain('410');
    expect(second[0]).toMatchObject({ type: 'error', failureCode: 'provider_http_410' });

    // A successful run resets the streak: the next single failure is quiet.
    await collect([
      { type: 'text_delta', text: 'recovered output' },
      {
        type: 'done',
        result: { text: 'recovered output', meta: { provider: 'custom', error: null } },
      },
    ], { failureTrackingScope });
    const afterRecovery = await failedRun();
    expect(String(afterRecovery[0].text || '')).not.toContain('endpoint');

    // An unrelated terminal failure also breaks the endpoint-specific streak.
    await collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            provider: 'custom',
            error: {
              kind: 'rate_limit' as const,
              message: 'Too many requests',
              code: 'RATE_LIMIT',
            },
          },
        },
      },
    ], { failureTrackingScope });
    const afterUnrelatedFailure = await failedRun();
    expect(String(afterUnrelatedFailure[0].text || '')).not.toContain('endpoint');
    mapper.resetCustomEndpointFailureTracking();
  });

  it('suggests a stronger model from the second consecutive unanswered custom-model run', async () => {
    // 2026-11-18..20 sample: one account's self-hosted custom models ended 19
    // runs with only reasoning ("empty response") and the user left after two
    // days of retries without being told the model was the problem.
    const mapper = await import('../../../src/main/model/core-agent/event-mapper');
    mapper.resetCustomEndpointFailureTracking();
    const failureTrackingScope = {};
    const textlessRun = (provider = 'custom', termination?: import('#core-agent').AgentRunTermination) => collect([{
      type: 'done',
      result: { text: '', meta: { provider, error: null, ...(termination ? { termination } : {}) } },
    }], { failureTrackingScope });
    const failedRun = (code: string, provider = 'custom') => collect([{
      type: 'done',
      result: { text: '', meta: { provider, error: { kind: 'provider_error' as const, message: 'empty response', code } } },
    }], { failureTrackingScope });
    const answeredRun = () => collect([
      { type: 'text_delta', text: 'Here is the answer.' },
      { type: 'done', result: { text: 'Here is the answer.', meta: { provider: 'custom', error: null } } },
    ], { failureTrackingScope });
    const errorOf = (events: any[]) => events.find(e => e.type === 'error');
    const advised = (events: any[]) => String(errorOf(events)?.text || '').includes('stronger model');

    const first = await textlessRun();
    expect(errorOf(first)).toMatchObject({ failureCode: 'empty_response' });
    expect(advised(first)).toBe(false);
    const second = await failedRun('PROVIDER_EMPTY_NORMAL');
    expect(errorOf(second)).toMatchObject({ failureCode: 'empty_response_normal' });
    expect(advised(second)).toBe(true);
    expect(String(errorOf(second).text)).toContain('Settings → Models');

    // An answer, an accepted handoff, a safety-filtered empty reply or another
    // failure each break the streak; the next single empty run stays quiet.
    for (const breakStreak of [
      () => answeredRun(),
      () => textlessRun('custom', { status: 'handed_off', reason: 'tool_handoff' } as import('#core-agent').AgentRunTermination),
      () => failedRun('PROVIDER_EMPTY_SAFETY'),
      () => failedRun('RATE_LIMIT'),
    ]) {
      await textlessRun();
      await breakStreak();
      expect(advised(await textlessRun())).toBe(false);
      mapper.resetCustomEndpointFailureTracking();
    }

    // A configured non-custom model is never blamed this way.
    mapper.resetCustomEndpointFailureTracking();
    await textlessRun('openai');
    expect(advised(await textlessRun('openai'))).toBe(false);
    mapper.resetCustomEndpointFailureTracking();
  });

  it.each([
    ['400 with a status', 400, true],
    ['400 from the SDK message only', 400, false],
    ['413', 413, true],
    ['422', 422, true],
  ] as const)('never calls the endpoint dead or moved after repeated HTTP %s rejections', async (_label, status, structured) => {
    // 2026-09-20: two `400 (no body)` runs from a qwen service told the user
    // her endpoint was "dead or moved"; it answered again seven minutes
    // later. A rejected request says nothing about the configured URL.
    const failureTrackingScope = {};
    const failedRun = () => collect([{
      type: 'done',
      result: { text: '', meta: { provider: 'custom', error: {
        kind: 'provider_error', message: `${status} status code (no body)`,
        code: 'PROVIDER_ERROR', ...(structured ? { statusCode: status } : {}),
      } } },
    }], { failureTrackingScope });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(String((await failedRun())[0].text || '')).not.toContain('endpoint');
    }
  });

  it.each([404, 405])('still names the configured endpoint after repeated HTTP %s', async (status) => {
    const failureTrackingScope = {};
    const failedRun = () => collect([{
      type: 'done',
      result: { text: '', meta: { provider: 'custom', error: {
        kind: 'provider_error', message: `${status} status code (no body)`,
        code: 'PROVIDER_ERROR', statusCode: status,
      } } },
    }], { failureTrackingScope });

    expect(String((await failedRun())[0].text || '')).not.toContain('endpoint');
    const second = String((await failedRun())[0].text || '');
    expect(second).toContain('endpoint');
    expect(second).toContain(String(status));
  });

  it.each([
    [401, 'provider_auth'],
    [402, 'provider_balance'],
    [403, 'provider_permission'],
    [429, 'provider_rate_limit'],
  ] as const)('preserves the classified HTTP %s error across repeated custom-provider failures', async (statusCode, failureCode) => {
    const failureTrackingScope = {};
    const failedRun = (status: number) => collect([{
      type: 'done',
      result: { text: '', meta: { provider: 'custom', error: {
        kind: 'provider_error', message: `${status} status code (no body)`,
        code: 'PROVIDER_ERROR', statusCode: status,
      } } },
    }], { failureTrackingScope });

    // An account error must also break an existing endpoint-failure streak.
    await failedRun(410);
    const first = await failedRun(statusCode);
    const second = await failedRun(statusCode);
    for (const out of [first, second]) {
      expect(out).toEqual([expect.objectContaining({ type: 'error', failureCode })]);
      expect(String(out[0].text)).not.toContain('endpoint');
    }
    expect(second[0].text).toBe(first[0].text);
    expect(String((await failedRun(410))[0].text)).not.toContain('endpoint');
    expect(String((await failedRun(410))[0].text)).toContain('endpoint');
  });

  it('keeps repeated custom-endpoint guidance isolated between model sessions', async () => {
    // A user opening another conversation must not inherit endpoint suspicion
    // from the first one, and recovery elsewhere must not erase the first
    // conversation's own streak. The visible guidance is the independent
    // oracle: each session must reach the threshold using only its own runs.
    const mapper = await import('../../../src/main/model/core-agent/event-mapper');
    mapper.resetCustomEndpointFailureTracking();
    const sessionA = {};
    const sessionB = {};
    const freshSession = {};
    const failedRun = (failureTrackingScope: object) => collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            provider: 'custom',
            error: {
              kind: 'provider_error' as const,
              message: '410 status code (no body)',
              code: 'PROVIDER_ERROR',
              statusCode: 410,
            },
          },
        },
      },
    ], { failureTrackingScope });
    const successfulRun = (failureTrackingScope: object) => collect([
      { type: 'text_delta', text: 'recovered output' },
      {
        type: 'done',
        result: { text: 'recovered output', meta: { provider: 'custom', error: null } },
      },
    ], { failureTrackingScope });

    const firstA = await failedRun(sessionA);
    const firstB = await failedRun(sessionB);
    expect(String(firstA[0].text || '')).not.toContain('endpoint');
    expect(String(firstB[0].text || '')).not.toContain('endpoint');

    await successfulRun(sessionB);
    const secondA = await failedRun(sessionA);
    expect(String(secondA[0].text || '')).toContain('endpoint');

    const firstFresh = await failedRun(freshSession);
    expect(String(firstFresh[0].text || '')).not.toContain('endpoint');

    const afterRecoveryB = await failedRun(sessionB);
    expect(String(afterRecoveryB[0].text || '')).not.toContain('endpoint');
    mapper.resetCustomEndpointFailureTracking();
  });

  it('tells the user when a text-only model dropped their image attachments', async () => {
    // W4-2: without this row the only symptom is the model itself claiming
    // it cannot see the attachment, which sampled users debugged as their
    // own mistake for whole conversations.
    const out = await collect([
      { type: 'images_omitted', count: 2, providerId: 'custom' },
      { type: 'text_delta', text: 'answering without the screenshots' },
      { type: 'done', result: { text: 'answering without the screenshots', meta: { error: null } } },
    ] as never);
    expect(out[0]).toMatchObject({
      type: 'progress',
      event: { stream: 'provider', data: { phase: 'images_omitted', count: 2 } },
    });
    expect(String(out[0].text || '')).toContain('2');
    expect(String(out[0].text || '')).toContain('vision-capable');
  });

  it('advises switching models after the second consecutive output-cap overrun', async () => {
    // W4-2: an 8B model with an 8192 cap truncated six replies in a row and
    // nothing ever said the model was the problem. One overrun stays quiet
    // (long answers legitimately overrun once); the second names the cap.
    const mapper = await import('../../../src/main/model/core-agent/event-mapper');
    mapper.resetCustomEndpointFailureTracking();
    const failureTrackingScope = {};
    const overrun = () => collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            error: {
              kind: 'provider_error' as const,
              message: 'Model output reached max_tokens (8192) before completing the turn; the partial response was discarded because it contained non-recoverable content and could include an incomplete tool call.',
              code: 'OUTPUT_LIMIT',
            },
          },
        },
      },
    ], { failureTrackingScope });
    const first = await overrun();
    expect(String(first[0].text || '')).not.toContain('output limit');
    const second = await overrun();
    expect(String(second[0].text || '')).toContain('larger output limit');
    expect(second[0]).toMatchObject({ type: 'error', failureCode: 'provider_max_tokens' });

    // A different terminal error interrupts the output-cap streak.
    await collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            error: {
              kind: 'timeout' as const,
              message: 'Request timed out',
              code: 'ETIMEDOUT',
            },
          },
        },
      },
    ], { failureTrackingScope });
    const afterUnrelatedFailure = await overrun();
    expect(String(afterUnrelatedFailure[0].text || '')).not.toContain('larger output limit');
    mapper.resetCustomEndpointFailureTracking();
  });

  it('keeps repeated output-cap guidance isolated between model sessions', async () => {
    // Two conversations can hit the same small-model limit concurrently.
    // Neither user's first failure should be mislabeled as a repeated failure
    // because the other conversation failed or recovered.
    const mapper = await import('../../../src/main/model/core-agent/event-mapper');
    mapper.resetCustomEndpointFailureTracking();
    const sessionA = {};
    const sessionB = {};
    const freshSession = {};
    const overrun = (failureTrackingScope: object) => collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            error: {
              kind: 'provider_error' as const,
              message: 'Model output reached max_tokens before completing the turn.',
              code: 'OUTPUT_LIMIT',
            },
          },
        },
      },
    ], { failureTrackingScope });
    const successfulRun = (failureTrackingScope: object) => collect([
      { type: 'text_delta', text: 'completed' },
      { type: 'done', result: { text: 'completed', meta: { error: null } } },
    ], { failureTrackingScope });

    const firstA = await overrun(sessionA);
    const firstB = await overrun(sessionB);
    expect(String(firstA[0].text || '')).not.toContain('larger output limit');
    expect(String(firstB[0].text || '')).not.toContain('larger output limit');

    await successfulRun(sessionB);
    const secondA = await overrun(sessionA);
    expect(String(secondA[0].text || '')).toContain('larger output limit');

    const firstFresh = await overrun(freshSession);
    expect(String(firstFresh[0].text || '')).not.toContain('larger output limit');

    const afterRecoveryB = await overrun(sessionB);
    expect(String(afterRecoveryB[0].text || '')).not.toContain('larger output limit');
    mapper.resetCustomEndpointFailureTracking();
  });

  it('keeps the residual provider_error fallback but carries the original code', async () => {
    const out = await collect([
      {
        type: 'done',
        result: {
          text: '',
          meta: {
            error: {
              kind: 'provider_error',
              message: 'upstream rejected the request',
              code: 'SOME_VENDOR_SPECIFIC_CODE',
            },
          },
        },
      },
    ]);
    expect(out).toEqual([expect.objectContaining({
      type: 'error',
      failureKind: 'model',
      failureCode: 'provider_error',
      failureRawCode: 'SOME_VENDOR_SPECIFIC_CODE',
    })]);
  });
});

describe('event-mapper › extractPersistedOutputPath', () => {
  it('pulls path + size from a tool-result-cap marker', () => {
    const r = extractPersistedOutputPath(
      '<persisted-output tool="bash" size="123" path="/a/b/c.txt">\npreview\n</persisted-output>'
    );
    expect(r).toEqual({ path: '/a/b/c.txt', size: 123 });
  });

  it('returns null when the result is not a marker (small tool output)', () => {
    expect(extractPersistedOutputPath('plain bash output')).toBeNull();
    expect(extractPersistedOutputPath('')).toBeNull();
    expect(extractPersistedOutputPath(null as unknown as string)).toBeNull();
  });

  it('returns null for malformed markers (defensive parse)', () => {
    // Missing size attr — we require BOTH to parse, otherwise the
    // renderer's expand IPC would have no `size` to report.
    expect(extractPersistedOutputPath('<persisted-output path="/a/b.txt">x</persisted-output>')).toBeNull();
  });
});

describe('event-mapper › friendlyRetryReason', () => {
  it('maps undici mid-stream cutoff to "Connection dropped"', () => {
    expect(friendlyRetryReason('terminated')).toBe('Connection dropped');
    expect(friendlyRetryReason('socket hang up')).toBe('Connection dropped');
    expect(friendlyRetryReason('fetch failed')).toBe('Connection dropped');
    expect(friendlyRetryReason('WebSocket error')).toBe('Connection dropped');
    expect(friendlyRetryReason('Connection closed')).toBe('Connection dropped');
    expect(friendlyRetryReason('stream disconnected before completion')).toBe('Connection dropped');
    expect(friendlyRetryReason('ERR_STREAM_PREMATURE_CLOSE')).toBe('Connection dropped');
    expect(friendlyRetryReason('ECONNRESET')).toBe('Connection dropped');
  });

  it('maps timeouts to "Response timed out"', () => {
    expect(friendlyRetryReason('Request timeout')).toBe('Response timed out');
    expect(friendlyRetryReason('ETIMEDOUT')).toBe('Response timed out');
    expect(friendlyRetryReason('UND_ERR_HEADERS_TIMEOUT')).toBe('Response timed out');
    expect(friendlyRetryReason('Codex SSE response headers timed out after 10000ms')).toBe('Response timed out');
  });

  it('maps only structured rate-limit evidence to Service rate-limited', () => {
    expect(friendlyRetryReason('{"error":{"code":"rate_limit_exceeded"}}')).toBe('Service rate-limited');
    expect(friendlyRetryReason('429 Too Many Requests')).toBe('429 Too Many Requests');
    expect(friendlyRetryReason('Rate limit exceeded')).toBe('Rate limit exceeded');
  });

  it('maps 5xx gateway errors to "Service temporarily unavailable"', () => {
    expect(friendlyRetryReason('502 Bad Gateway')).toBe('Service temporarily unavailable');
    expect(friendlyRetryReason('503 Service Unavailable')).toBe('Service temporarily unavailable');
    expect(friendlyRetryReason('504 Gateway Timeout')).toBe('Service temporarily unavailable');
  });

  it('preserves an unknown retry diagnostic without inventing a network cause', () => {
    expect(friendlyRetryReason('')).toBe('');
    expect(friendlyRetryReason('some brand-new SDK error we have not seen')).toBe('some brand-new SDK error we have not seen');
    expect(friendlyRetryReason('There is no rate limit')).toBe('There is no rate limit');
  });
});

describe('stopped summary display', () => {
  it.each([
    ['zh', 'tool_loop_limit', '', '本轮已达到 500 轮工具执行上限，任务已停止。收尾总结未能完整生成。'],
    ['en', 'tool_loop_limit', 'Saved the draft.', 'This run stopped at the limit of 500 tool rounds. The final summary could not be completed.'],
    ['zh', 'repetitive_tool_calls', '文件已保存。', '本轮因重复操作未产生新进展而停止。收尾总结未能完整生成。'],
    ['ja', 'repetitive_tool_calls', '', '操作を繰り返しても新たな進展がなかったため、今回の実行は停止しました。最終要約を完成できませんでした。'],
  ] as const)('renders factual status in %s for %s and preserves summary text', async (lang, reason, text, notice) => {
    setCurrentLang(lang);
    try {
      const out = await collect([
        { type: 'tool_end', name: 'private_internal_tool', id: 'call', result: 'INTERNAL_RESULT_PREVIEW' },
        { type: 'done', result: { text, meta: { error: null, termination: {
          status: 'stopped', reason, summaryIncomplete: true,
          ...(reason === 'tool_loop_limit' ? { toolRoundLimit: 500 } : {}),
        } } } },
      ]);
      const finals = out.filter(e => e.type === 'final');
      expect(finals).toEqual([{ type: 'final', text: [text, notice].filter(Boolean).join('\n\n') }]);
      expect(out.filter(e => e.type === 'error')).toEqual([]);
      expect(finals[0].text).not.toContain('501/500');
      expect(finals[0].text).not.toContain('private_internal_tool');
      expect(finals[0].text).not.toContain('INTERNAL_RESULT_PREVIEW');
      // Diagnostics remain available in the execution record, not the reply.
      expect(JSON.stringify(out.filter(e => e.type === 'event'))).toContain('INTERNAL_RESULT_PREVIEW');
    } finally { setCurrentLang('en'); }
  });

  it.each([undefined, 0, -1, 1.5, NaN])('does not invent a round count when a structured stop lacks a valid limit (%s)', async limit => {
    setCurrentLang('en');
    const out = await collect([{ type: 'done', result: { text: '', meta: { error: null, termination: {
      status: 'stopped', reason: 'tool_loop_limit', summaryIncomplete: true, toolRoundLimit: limit,
    } } } }]);
    expect(out).toContainEqual({ type: 'final', text: 'This run stopped. The final summary could not be completed.' });
    expect(out.some(e => e.type === 'error')).toBe(false);
  });

  it('keeps complete, legacy and ordinary model answers unchanged, including diagnostic-looking prose', async () => {
    for (const termination of [undefined, { status: 'stopped', reason: 'tool_loop_limit' },
      { status: 'stopped', reason: 'repetitive_tool_calls', summaryIncomplete: false }] as const) {
      const text = 'Recent errors: a heading the user asked to quote. Next step: a model-authored sentence.';
      const out = await collect([{ type: 'done', result: { text, meta: { error: null, termination } } }]);
      expect(out).toContainEqual({ type: 'final', text });
    }
  });
});

describe('live reasoning preview sanitizing cost', () => {
  // The previous algorithm sanitized the whole text before taking the tail.
  const MAX = 2_048;
  async function reference(value: string): Promise<string> {
    const { sanitizePublicReasoningSummary } = await import('../../../src/main/model/core-agent/event-mapper');
    const sanitized = sanitizePublicReasoningSummary(value);
    return sanitized.length <= MAX ? sanitized : `…${sanitized.slice(-(MAX - 1))}`;
  }

  it('shows exactly the same preview as sanitizing the whole text', async () => {
    const { boundedLiveReasoningSummary } = await import('../../../src/main/model/core-agent/event-mapper');
    const secretPath = '/Users/test/Projects/secret-plan/notes.md';
    const token = 'sk-' + 'A1b2C3d4'.repeat(6);
    const filler = (n: number) => 'Reasoning about the task step by step. '.repeat(Math.ceil(n / 40)).slice(0, n);
    const cases: string[] = [
      '',
      'short thought',
      filler(2_000),
      filler(2_048) + ' tail',
      filler(30_000),
      filler(300_000),
      // Whitespace collapses under sanitizing; the tail must still fill the preview.
      'word' + ' '.repeat(50_000) + filler(1_000) + '\n\n\n'.repeat(20_000) + 'end',
    ];
    // Sensitive values straddling every point around the sanitize window edge.
    for (const shift of [6_200, 6_160, 6_144, 6_140, 6_100, 2_100, 2_048, 2_000, 40]) {
      for (const secret of [secretPath, token]) {
        const tail = filler(shift);
        cases.push(filler(20_000) + secret + tail);
        cases.push(filler(20_000) + secret.slice(0, 8) + tail);
      }
    }
    for (const value of cases) expect(boundedLiveReasoningSummary(value)).toBe(await reference(value));
  });

  it('preserves redaction when one sensitive value exceeds the preview window', async () => {
    const { boundedLiveReasoningSummary } = await import('../../../src/main/model/core-agent/event-mapper');
    const value = 'privateCanary'.repeat(1_000);
    for (const prefix of ['token=', 'Bearer ', 'sk-', '/Users/test/', '"token":"']) {
      const raw = 'Earlier public reasoning.\n' + prefix + value + (prefix.startsWith('"') ? '"' : '');
      expect(boundedLiveReasoningSummary(raw)).toBe(await reference(raw));
      expect(boundedLiveReasoningSummary(raw)).not.toContain('privateCanary');
    }
    // A redaction prefix may be separated from its value by line breaks.
    for (const prefix of ['Bearer \n', 'token\n=\n', '"token"\n:\n"']) {
      const raw = 'Earlier reasoning.\n' + prefix + value + '"\n' + 'safe tail '.repeat(220);
      expect(boundedLiveReasoningSummary(raw)).toBe(await reference(raw));
    }
  });

  it('keeps per-flush cost bounded for very long reasoning with complete lines', async () => {
    const { boundedLiveReasoningSummary, sanitizePublicReasoningSummary } = await import('../../../src/main/model/core-agent/event-mapper');
    const chunk = 'Comparing the two options and checking the constraints again before deciding. '.repeat(25);
    const long = Array.from({ length: 600 }, (_, i) => chunk + (i % 50 === 0 ? ' see /Users/test/Projects/plan.md ' : '')).join('\n'); // ~1.2M chars
    expect(boundedLiveReasoningSummary(long)).toBe(await reference(long));
    let started = performance.now();
    for (let i = 0; i < 40; i++) boundedLiveReasoningSummary(long);
    const bounded = (performance.now() - started) / 40;
    started = performance.now();
    for (let i = 0; i < 5; i++) sanitizePublicReasoningSummary(long);
    const whole = (performance.now() - started) / 5;
    expect(bounded).toBeLessThan(1);
    expect(bounded).toBeLessThan(whole / 5);
  });

  it('never costs more than sanitizing the whole text when sanitizing shrinks the tail', async () => {
    const { boundedLiveReasoningSummary } = await import('../../../src/main/model/core-agent/event-mapper');
    // Adjacent paths redact into a few characters, so the window widens to the whole text.
    const pathHeavy = 'Reasoning about /Users/test/Projects/plan step by step. '.repeat(5_000);
    expect(boundedLiveReasoningSummary(pathHeavy)).toBe(await reference(pathHeavy));
  });
});

// Every model the user configured was throttled: tell them to wait a minute or
// two before retrying.
describe('all configured models rate limited', () => {
  const failed = (message: string, provider = 'custom') => collect([{ type: 'done', result: { text: '', meta: {
    provider, error: { kind: 'provider_error', message, code: 'PROVIDER_RATE_LIMIT_EXHAUSTED' },
  } } } as any]);

  it.each([
    [ALL_CONFIGURED_RATE_LIMITED_MESSAGE, '你配置的模型都被限流了，通常一两分钟后恢复，到时再点重试。'],
  ])('tells the user to wait before retrying: %s', async (message, visible) => {
    setCurrentLang('zh');
    try {
      const out = await failed(message);
      expect(out).toEqual([expect.objectContaining({ type: 'error', failureCode: 'provider_rate_limit', text: visible })]);
    } finally {
      setCurrentLang('en');
    }
  });

  it('keeps the existing rate-limit copy for any other throttled ending', async () => {
    setCurrentLang('zh');
    try {
      const out = await failed('Too Many Requests');
      expect(out).toEqual([expect.objectContaining({ type: 'error', failureCode: 'provider_rate_limit',
        text: '当前模型请求过于频繁，请稍后再试，或在「设置」中切换可用模型。' })]);
    } finally {
      setCurrentLang('en');
    }
  });
});

// A rejected request (HTTP 400) repeats until something changes. Show a
// user-configured provider's own explanation so the user can act on it, and
// after a second rejection in a row tell them that retrying as is will not help.
describe('rejected requests', () => {
  const rejected = (message: string, provider = 'custom', failureTrackingScope: object = {}) => collect([{
    type: 'done', result: { text: '', meta: { provider, error: {
      kind: 'provider_error', message, code: 'PROVIDER_ERROR', statusCode: 400,
    } } },
  } as any], { failureTrackingScope });

  it.each([
    ['400 The model does not support image input.', 'The model does not support image input.'],
    ['400 [gateway] Invalid model', '[gateway] Invalid model'],
    ['400 {"detail":[{"msg":"Field required"}]}', '{"detail":[{"msg":"Field required"}]}'],
    ['400 {"error":{"message":"unknown variant `image_url`, expected `text`","type":"invalid_request_error"}}',
      'unknown variant `image_url`, expected `text`'],
  ])('shows the provider explanation for %s', async (message, detail) => {
    setCurrentLang('en');
    const [out] = await rejected(message);
    expect(out).toMatchObject({ type: 'error', failureCode: 'provider_http_400',
      providerResponse: true, text: expect.stringContaining('HTTP 400'), detail: `Provider said: ${detail}` });
  });

  it('adds nothing when the configured provider gave no explanation', async () => {
    setCurrentLang('en');
    expect((await rejected('400 status code (no body)'))[0]).not.toHaveProperty('detail');
  });

  it('shows the two actual upstream rejections without turning a 402 into Orkas billing guidance', async () => {
    const [fallback, failure] = await collect([
      { type: 'provider_fallback', providerId: 'custom', toProviderId: 'custom', fromModel: 'EdgeOne', reason: 'balance', httpStatus: 402 },
      { type: 'done', result: { text: '', meta: { provider: 'custom', error: {
        kind: 'provider_error', message: '403 {"error":{"message":"Model access was denied"}}', statusCode: 403,
      } } } },
    ], { outcomeModelLabel: () => 'TokenHarbor' });
    expect(fallback.text).toContain('EdgeOne · HTTP 402');
    expect(failure).toMatchObject({ text: expect.stringContaining('EdgeOne · HTTP 402 / TokenHarbor · HTTP 403'),
      failureCode: 'provider_permission', detail: expect.stringContaining('Model access was denied') });
  });

  it('uses private recovery guidance for an explicit upstream model activation error', async () => {
    setCurrentLang('en');
    const [out] = await collect([{
      type: 'done', result: { text: '', meta: { provider: 'custom', error: {
        kind: 'provider_error', statusCode: 404, code: 'PROVIDER_RETRIES_EXHAUSTED',
        providerCode: 'ModelNotOpen', message: 'Private account test-account, request id test-request',
      } } },
    }]);
    expect(out).toMatchObject({
      type: 'error', failureCode: 'provider_permission',
      text: 'This account cannot use the selected model. Check account access or switch models in Settings.',
    });
    expect(out).not.toHaveProperty('providerResponse');
    expect(out).not.toHaveProperty('detail');
  });

  it('bounds a long upstream explanation', async () => {
    setCurrentLang('en');
    const [out] = await rejected(`400 cannot read /Users/test/private/plan.md with api_key=sk-proj-local-agent-secret-123456789 ${'x'.repeat(600)}`);
    expect(out.detail).not.toContain('/Users/test');
    expect(out.detail).not.toContain('sk-proj-local-agent-secret-123456789');
    expect(out.detail.length).toBeLessThanOrEqual('Provider said: '.length + 241);
  });

  it('shows the upstream explanation and error code while masking local paths and credentials', async () => {
    setCurrentLang('en');
    const model = 'accounts/example/models/custom-v3';
    const localFile = `/srv/private/${model}`;
    const localRoute = '/srv/private/v1/chat/completions';
    const secret = 'sk-synthetic-provider-credential-12345';
    const [out] = await collect([{
      type: 'done', result: { text: '', meta: { provider: 'custom', model, error: {
        kind: 'provider_error', statusCode: 404, code: 'PROVIDER_ERROR', providerCode: 'model_not_found',
        message: `Model ${model} not found on POST /v1/chat/completions. Files ${localFile}; ${localRoute}; api_key=${secret}`,
      } } },
    }], { outcomeModelLabel: () => providerModelLabel('custom', model, 'custom:Gateway') });
    expect(out.text).toContain(`Gateway (${model}) · HTTP 404`);
    expect(out.detail).toContain('model_not_found');
    expect(out.detail).not.toContain(localFile);
    expect(out.detail).not.toContain(secret);
  });

  it('suggests adjusting the request or switching models from the second rejection in a row', async () => {
    setCurrentLang('en');
    const advice = 'The model service rejected several requests in a row. Check any error details, then try adjusting the request or choosing another model in Settings.';
    const scope = {};
    const first = (await rejected('400 bad request', 'custom', scope))[0];
    const second = (await rejected('400 bad request', 'custom', scope))[0];
    expect(first.text).not.toContain(advice);
    expect(second.text).toContain(advice);
    expect(second.detail).toBe('Provider said: bad request');

    // A completed run starts the count over.
    await collect([{ type: 'done', result: { text: 'ok', meta: { provider: 'custom' } } } as any], { failureTrackingScope: scope });
    expect((await rejected('400 bad request', 'custom', scope))[0].text).not.toContain(advice);
  });
});


it.each(['en', 'zh'] as const)('describes public provider balance fallback using its actual cause (%s)', async language => {
  setCurrentLang(language);
  try {
    const out = await collect([
      { type: 'provider_fallback', reason: 'balance', providerId: 'openai', candidateIndex: 1, candidateCount: 2 },
      { type: 'done', result: { text: '', meta: { error: null } } },
    ], { isDev: false });
    const progress = out.filter(event => event.type === 'progress');
    expect(progress.map(event => event.text)).toEqual([t('model.balance_fallback', { provider: 'OpenAI' })]);
    expect(progress[0].event).toEqual({ stream: 'provider', data: {
      phase: 'fallback', reason: 'balance', provider_id: 'openai', candidate_index: 1, candidate_count: 2,
    } });
  } finally { setCurrentLang('en'); }
});

it.each(['permission', 'rate_limit', 'unavailable'] as const)(
  'gives a configured-provider %s fallback its actual unavailable guidance and keeps route identity', async reason => {
    for (const language of ['en', 'zh'] as const) {
      setCurrentLang(language);
      try {
        const out = await collect([
          { type: 'provider_fallback', reason, providerId: 'openai', toProviderId: 'deepseek',
            fromModel: 'configured-source', toModel: 'configured-fallback', skipped: true },
          { type: 'done', result: { text: 'Completed.', meta: { error: null } } },
        ], { isDev: false });
        const progress = out.find(event => event.type === 'progress');
        expect(progress?.text).toBe(t('model.provider_unavailable_fallback', {provider: 'OpenAI'}));
        expect(progress?.event).toEqual({stream: 'provider', data: {phase: 'fallback', reason,
          provider_id: 'openai', to_provider_id: 'deepseek', from_model: 'configured-source',
          to_model: 'configured-fallback', skipped: true}});
        expect(out.at(-1)).toMatchObject({type: 'final', text: 'Completed.'});
      } finally { setCurrentLang('en'); }
    }
  },
);

it.each([451, 413] as const)('includes the configured provider and structured HTTP %s status', async statusCode => {
  setCurrentLang('en');
  const out = await collect([{type: 'done', result: {text: '', meta: {provider: 'custom',
    error: {kind: 'provider_error', message: statusCode === 413 ? '413 Payload Too Large' : 'unavailable', statusCode}}}}]);
  expect(out.find(event => event.type === 'error')).toMatchObject({
    text: `Custom · HTTP ${statusCode}`, providerResponse: true,
  });
});


it('attributes a terminal balance error to the configured candidate that actually failed', async () => {
  setCurrentLang('zh');
  try {
    const out = await collect([{type: 'done', result: {text: '', meta: {provider: 'openai',
      error: {kind: 'provider_error', message: 'payment required', code: 'PROVIDER_BALANCE_EXHAUSTED', statusCode: 402}}}}],
      {outcomeProviderId: () => 'deepseek'});
    expect(out).toEqual([expect.objectContaining({type: 'error', failureCode: 'provider_balance'})]);
    expect(out[0].text).toContain('DeepSeek');
    expect(out[0].text).not.toContain('OpenAI');
  } finally { setCurrentLang('en'); }
});


it.each([undefined, 'final_answer'] as const)('silently replaces only the failed call draft (%s)', async phase => {
  const out = await collect([
    { type: 'text_delta', text: 'Earlier answer.', phase: 'final_answer' },
    { type: 'provider_call', durationMs: 1, outcome: 'completed', stopReason: 'end_turn', model: 'test' },
    { type: 'text_delta', text: 'Broken draft', phase },
    { type: 'provider_call', durationMs: 1, outcome: 'failed', model: 'test' },
    { type: 'retry', attempt: 1, reason: 'fetch failed', resetDraft: true },
    { type: 'text_delta', text: 'Recovered.', phase: 'final_answer' },
    { type: 'done', result: { text: 'Earlier answer.Recovered.', meta: { error: null } } },
  ], { streamUnphasedText: true });
  expect(out.filter(e => e.type === 'draft-discard')).toEqual([{ type: 'draft-discard', text: 'Broken draft', keepChars: 'Earlier answer.'.length }]);
  expect(out.filter(e => e.type === 'progress')).toEqual([]);
  expect(out.filter(e => e.type === 'commentary-finalized')).toEqual([]);
  expect(out.filter(e => e.type === 'final')).toEqual([{ type: 'final', text: 'Earlier answer.Recovered.' }]);
});

it('preserves explicit process text and separates the next attempt by a newline', async () => {
  const out = await collect([
    { type: 'text_delta', text: 'Checking sources.', phase: 'commentary' },
    { type: 'provider_call', durationMs: 1, outcome: 'failed', model: 'test' },
    { type: 'retry', attempt: 1, reason: 'fetch failed', resetDraft: true },
    { type: 'text_delta', text: 'Checking results.', phase: 'commentary' },
    { type: 'text_delta', text: 'Done.', phase: 'final_answer' },
    { type: 'done', result: { text: 'Done.', meta: { error: null } } },
  ]);
  expect(out.filter(e => e.type === 'delta' && e.phase === 'commentary').map(e => e.text).join(''))
    .toBe('Checking sources.\nChecking results.');
  expect(out.some(e => e.type === 'progress' || e.type === 'draft-discard')).toBe(false);
});


it.each([500, 503, 504])('keeps HTTP %s separate from a dropped connection after visible output', async statusCode => {
  setCurrentLang('en');
  const events = await collect([
    { type: 'text_delta', text: 'Working' },
    { type: 'done', result: { text: 'Working', meta: { provider: 'custom', error: {
      kind: 'provider_error', code: 'PROVIDER_NETWORK_EXHAUSTED', statusCode,
      message: 'transient network wrapper with private diagnostics',
    } } } },
  ], { outcomeProviderId: () => 'custom', outcomeModelLabel: () => 'My model' });
  const failure = events.find(event => event.type === 'error');
  expect(failure).toMatchObject({
    type: 'error', providerResponse: true, failurePhase: 'model_text', retryExhausted: true,
    failureCode: `provider_http_${statusCode}`,
    text: `My model · HTTP ${statusCode} The service is temporarily unavailable. Try again later or switch models.`,
  });
});

it('ends only abandoned tool preparation rows without fabricating execution receipts', async () => {
  const out = await collect([
    { type: 'tool_start', id: 'saved', name: 'save_record', input: {} },
    { type: 'tool_end', id: 'saved', name: 'save_record', result: 'saved-once' },
    { type: 'provider_call', outcome: 'completed', durationMs: 1, model: 'test', stopReason: 'tool_use' },
    { type: 'tool_delta', id: 'running', name: 'save_record', inputDelta: '{' },
    { type: 'tool_start', id: 'running', name: 'save_record', input: {} },
    { type: 'tool_delta', id: 'unfinished', name: 'save_record', inputDelta: '{' },
    { type: 'provider_call', outcome: 'failed', durationMs: 1, model: 'test' },
    { type: 'retry', attempt: 1, reason: 'fetch failed', resetDraft: true },
    { type: 'text_delta', text: 'Recovered.', phase: 'final_answer' },
    { type: 'done', result: { text: 'Recovered.', meta: { error: null } } },
  ]);
  const tools = out.filter(e => e.type === 'event' && e.event?.stream === 'tool').map(e => e.event.data);
  expect(tools.filter(e => e.id === 'saved' && e.phase === 'end')).toMatchObject([
    { execution_state: 'completed', result_preview: 'saved-once' },
  ]);
  expect(tools.filter(e => e.id === 'unfinished' && e.phase === 'end')).toEqual([
    { phase: 'end', execution_state: 'skipped', id: 'unfinished', name: 'save_record' },
  ]);
  expect(tools.filter(e => e.id === 'running' && e.phase === 'end')).toEqual([]);
});
