import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const loggerMocks = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: loggerMocks.info,
    warn: loggerMocks.warn,
    error: vi.fn(),
  }),
}));

// Cycle logic is tested independently of the real activity clock: by default
// the user counts as away and no task runs. Gate tests override this.
const idleMocks = vi.hoisted(() => ({ isBootAdmissionIdle: vi.fn((_recentActivityMs?: number) => true) }));
vi.mock('../../../src/main/util/boot_init', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/main/util/boot_init')>()),
  isBootAdmissionIdle: idleMocks.isBootAdmissionIdle,
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

beforeEach(async () => {
  loggerMocks.warn.mockReset();
  loggerMocks.info.mockReset();
  idleMocks.isBootAdmissionIdle.mockReset();
  idleMocks.isBootAdmissionIdle.mockImplementation(() => true);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-orchestrator-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(() => {
  vi.useRealTimers();
  // `loadModuleWithAgents` installs a catalog stub; without this it survives
  // into later tests and silently changes how many agents a cycle sees.
  vi.doUnmock('../../../src/main/features/agents');
  vi.doUnmock('../../../src/main/features/reflection-transcript');
  vi.doUnmock('../../../src/main/model/core-agent/runner');
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadModule() {
  return import('../../../src/main/features/reflection-orchestrator');
}

/**
 * Load with the model and transcript stubbed so the *real* reflect path runs.
 * Every other cycle test injects `reflect`, which leaves the write-count →
 * outcome mapping — where the "any reply is a success" defect lived —
 * uncovered.
 */
async function loadModuleWithRunner(opts: {
  writes: number;
  responseText?: string;
  transcriptText?: string;
  /** Reported through `runReflection`'s failure observer before returning. */
  failure?: { kind: string; error?: unknown };
  /** Make `buildRunner` itself throw (no usable model, expired OAuth …). */
  buildRunnerError?: Error;
  inputBudget?: number;
  observeBudget?: (budget: number) => void;
  capacityExceeded?: boolean;
  duringReflection?: () => Promise<void>;
  /** Projects the mocked batch labels, and its estimated size. */
  projectIds?: string[];
  estimatedTokens?: number;
  /** Agents in the catalog besides Commander's `_default`. */
  agents?: string[];
  /** Display names the catalog reports for those agents. */
  agentNames?: Record<string, string>;
  calls?: {
    transcripts: Array<{ agentId: string; budget: number; opts: any }>;
    builds: Array<Record<string, unknown>>;
    prompts: string[];
  };
}) {
  vi.resetModules();
  if (opts.agents) {
    vi.doMock('../../../src/main/features/agents', () => ({
      listAgents: async () => opts.agents!.map((id) => ({ agent_id: id, enabled: true,
        ...(opts.agentNames?.[id] ? { name: opts.agentNames[id] } : {}) })),
    }));
  }
  vi.doMock('../../../src/main/features/reflection-transcript', () => ({
    buildTranscript: async (_uid: string, agentId: string, _since: number, budget: number, transcriptOpts: any) => {
      opts.observeBudget?.(budget);
      opts.calls?.transcripts.push({ agentId, budget, opts: transcriptOpts });
      const projectIds = opts.projectIds ?? [];
      return {
        capacityExceeded: opts.capacityExceeded,
        text: (opts.transcriptText ?? 'user did something') + projectIds.map((pid) => `\n### c — t (2026-11-20) · project ${pid}`).join(''),
        // The real builder reports the last conversation the batch covered.
        through: MOCK_TRANSCRIPT_THROUGH,
        remaining: 0,
        projectIds,
        stats: { convsIncluded: 1, convsConsidered: 2, estimatedTokens: Math.min(budget, opts.estimatedTokens ?? 42) },
      };
    },
    listAgentGmemberFiles: async () => [],
  }));
  vi.doMock('../../../src/main/model/core-agent/runner', () => ({
    buildRunner: async (params: Record<string, unknown>) => {
      opts.calls?.builds.push(params);
      if (opts.buildRunnerError) throw opts.buildRunnerError;
      return {
        runner: {
          getReflectionInputBudget: (_fixed: string) => opts.inputBudget ?? 150000,
          runReflection: async (
            prompt: string,
            _signal?: AbortSignal,
            _sandboxEnv?: Record<string, string>,
            _onModelCall?: unknown,
            onDurableWrite?: () => void,
            onFailure?: (failure: { kind: string; error?: unknown }) => void,
          ) => {
            opts.calls?.prompts.push(prompt);
            await opts.duringReflection?.();
            for (let i = 0; i < opts.writes; i++) onDurableWrite?.();
            if (opts.failure) onFailure?.(opts.failure);
            return opts.responseText ?? 'nothing to save';
          },
        },
      };
    },
  }));
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
  return import('../../../src/main/features/reflection-orchestrator');
}

/** Load with a stubbed agent catalog. The tmp workspace has no agents on
 *  disk, so cycle-ordering behaviour needs more than the `_default` bucket. */
async function loadModuleWithAgents(agentIds: string[]) {
  vi.resetModules();
  vi.doMock('../../../src/main/features/agents', () => ({
    listAgents: async () => agentIds.map((id) => ({ agent_id: id, enabled: true })),
  }));
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
  const mod = await import('../../../src/main/features/reflection-orchestrator');
  return mod;
}

function writeReflectionState(uid: string, lastReflectedAt: Record<string, string>): void {
  const dir = path.join(tmpDir, uid, 'local', 'config');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'reflection-state.json'), JSON.stringify({ lastReflectedAt }));
}

const HOUR = 3600 * 1000;
/** Where the mocked transcript says its batch ended. */
const MOCK_TRANSCRIPT_THROUGH = { ms: Date.parse('2026-05-21T10:30:00Z'), cid: 'mock-conv' };

// ── pickAgentsForCycle ──────────────────────────────────────────────────

describe('reflection-orchestrator › pickAgentsForCycle', () => {
  const NOW = Date.parse('2026-05-21T12:00:00Z');

  it('skips agents within cooldown (< 4h since lastReflectedAt)', async () => {
    const mod = await loadModule();
    const state = { lastReflectedAt: { 'agent-x': new Date(NOW - 2 * 3600 * 1000).toISOString() } };
    const picked = await mod.pickAgentsForCycle(TEST_UID, ['agent-x'], state, NOW, async () => true);
    expect(picked.length).toBe(0);
  });

  it('picks dirty agents past cooldown', async () => {
    const mod = await loadModule();
    const state = { lastReflectedAt: { 'agent-x': new Date(NOW - 6 * 3600 * 1000).toISOString() } };
    const picked = await mod.pickAgentsForCycle(TEST_UID, ['agent-x'], state, NOW, async () => true);
    expect(picked.length).toBe(1);
    expect(picked[0].reason).toBe('dirty');
  });

  it('leaves a long-idle agent alone — activity is the only reason to reflect', async () => {
    const mod = await loadModule();
    // Formerly the 7-day max-gap fallback forced this agent in regardless of
    // activity. Its transcript is empty by construction, so it failed every
    // cycle and, because failures never advanced the timestamp, held a cap
    // slot forever against agents that did have activity.
    const stale = new Date(NOW - 30 * 24 * 3600 * 1000).toISOString();
    const state = { lastReflectedAt: { 'agent-x': stale } };
    const picked = await mod.pickAgentsForCycle(TEST_UID, ['agent-x'], state, NOW, async () => false);
    expect(picked.length).toBe(0);
  });

  it('treats never-reflected agents as eligible when dirty (default lookback)', async () => {
    const mod = await loadModule();
    const state = { lastReflectedAt: {} };
    const picked = await mod.pickAgentsForCycle(TEST_UID, ['agent-x'], state, NOW, async () => true);
    expect(picked.length).toBe(1);
    expect(picked[0].reason).toBe('never_reflected');
    // sinceMs should be ~48h before now (DEFAULT_LOOKBACK_MS)
    expect(NOW - picked[0].sinceMs).toBeCloseTo(48 * 3600 * 1000, -5);
  });

  it('skips never-reflected agents when not dirty', async () => {
    const mod = await loadModule();
    const state = { lastReflectedAt: {} };
    const picked = await mod.pickAgentsForCycle(TEST_UID, ['agent-x'], state, NOW, async () => false);
    expect(picked.length).toBe(0);
  });

  it('caps at MAX_AGENTS_PER_CYCLE, picking earliest lastReflectedAt first', async () => {
    const mod = await loadModule();
    const lastReflectedAt: Record<string, string> = {};
    for (let i = 0; i < 8; i++) {
      // agent-0 oldest (NOW - 8h), agent-7 newest just past cooldown (NOW - 4.1h)
      lastReflectedAt[`agent-${i}`] = new Date(NOW - (8 - i * 0.5) * 3600 * 1000).toISOString();
    }
    const ids = Object.keys(lastReflectedAt);
    const picked = await mod.pickAgentsForCycle(TEST_UID, ids, { lastReflectedAt }, NOW, async () => true);
    expect(picked.length).toBe(mod.MAX_AGENTS_PER_CYCLE);
    // First in result should be the oldest (agent-0)
    expect(picked[0].agentId).toBe('agent-0');
  });

  it('a recently failed agent sorts behind never-touched agents and honors its longer cooldown', async () => {
    const mod = await loadModule();
    const state = {
      lastReflectedAt: {},
      lastAttemptAt: { bad: new Date(NOW - 10 * 3600 * 1000).toISOString() },
      failureStreak: { bad: 1 },
    };
    const picked = await mod.pickAgentsForCycle(TEST_UID, ['bad', 'fresh'], state, NOW, async () => true);
    // 10h since the failed attempt clears the 8h cooldown, but a touched
    // agent no longer jumps ahead of one that has never had a turn.
    expect(picked.map((p) => p.agentId)).toEqual(['fresh', 'bad']);

    const recent = { ...state, lastAttemptAt: { bad: new Date(NOW - 5 * 3600 * 1000).toISOString() } };
    const pickedRecent = await mod.pickAgentsForCycle(TEST_UID, ['bad', 'fresh'], recent, NOW, async () => true);
    expect(pickedRecent.map((p) => p.agentId)).toEqual(['fresh']);
  });

  it('processes a mix: only past-cooldown dirty agents are picked', async () => {
    const mod = await loadModule();
    const state = {
      lastReflectedAt: {
        'cool':    new Date(NOW - 1 * 3600 * 1000).toISOString(),        // within cooldown
        'dirty':   new Date(NOW - 6 * 3600 * 1000).toISOString(),        // past cooldown, dirty
        'stale':   new Date(NOW - 30 * 24 * 3600 * 1000).toISOString(),  // very old, but idle
        'idle':    new Date(NOW - 6 * 3600 * 1000).toISOString(),        // past cooldown, not dirty
      },
    };
    const isDirty = async (_u: string, id: string) => id === 'dirty';
    const picked = await mod.pickAgentsForCycle(TEST_UID, ['cool', 'dirty', 'stale', 'idle'], state, NOW, isDirty);
    expect(picked.map((p) => p.agentId)).toEqual(['dirty']);
  });

  it('stops catalog checks at a cooperative cancellation point', async () => {
    const mod = await loadModule();
    const controller = new AbortController();
    const checked: string[] = [];
    const picked = await mod.pickAgentsForCycle(
      TEST_UID,
      ['a', 'b', 'c'],
      { lastReflectedAt: {} },
      NOW,
      async (_uid, id) => {
        checked.push(id);
        controller.abort();
        return true;
      },
      controller.signal,
    );

    expect(checked).toEqual(['a']);
    expect(picked.map((row) => row.agentId)).toEqual(['a']);
  });
});

// ── runOneCycle ──────────────────────────────────────────────────────────

describe('reflection-orchestrator › runOneCycle', () => {
  const NOW = Date.parse('2026-05-21T12:00:00Z');

  it('returns 0 when no agents are eligible', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async () => 'reflected' as const);
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => false,
    });
    expect(completed).toBe(0);
    expect(reflect).not.toHaveBeenCalled();
  });

  it('failed reflection does not stamp lastReflectedAt (retry next cycle)', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async () => { throw new Error('provider down'); });
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
    });
    expect(reflect).toHaveBeenCalled();
    expect(completed).toBe(0);
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastReflectedAt).toEqual({});  // no stamp on failure
  });

  it('successful reflection stamps lastReflectedAt with `now`', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async () => 'reflected' as const);
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
    });
    expect(completed).toBeGreaterThanOrEqual(1);
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBe(new Date(NOW).toISOString());
  });

  it('advances the baseline when the window held no reflectable activity', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async () => 'nothing_to_reflect' as const);
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
    });

    // Not a reflection, so it is not counted as one …
    expect(completed).toBe(0);
    // … but the window was read and held nothing, so re-reading the same span
    // can only fail the same way. Leaving the baseline was what let idle
    // agents hold every cap slot for 21 consecutive cycles.
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt[mod.DEFAULT_AGENT_ID])
      .toBe(new Date(NOW).toISOString());
  });

  it('an examined-empty agent stops crowding out agents with real activity', async () => {
    const mod = await loadModule();
    const seen: string[] = [];
    const reflect = vi.fn(async (_uid: string, agentId: string) => {
      seen.push(agentId);
      return 'nothing_to_reflect' as const;
    });
    const first = await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true });
    expect(first).toBe(0);
    expect(seen).toContain(mod.DEFAULT_AGENT_ID);

    // Next cycle within the cooldown: the examined agent is no longer eligible,
    // so its cap slot is free.
    seen.length = 0;
    await mod.runOneCycle(TEST_UID, {
      now: () => NOW + 60_000,
      reflect,
      isDirty: async () => true,
    });
    expect(seen).not.toContain(mod.DEFAULT_AGENT_ID);
  });

  it('a deliberate "nothing to save" consumes the window without counting as a reflection', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async () => 'nothing_to_save' as const);
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
    });

    // The review prompt asks for this reply when a window holds no new lesson,
    // so it is a healthy outcome — but it wrote nothing, and counting it as a
    // reflection is what made an idle loop look productive.
    expect(completed).toBe(0);
    // The window was read; re-reading it can only reach the same conclusion.
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt[mod.DEFAULT_AGENT_ID])
      .toBe(new Date(NOW).toISOString());
  });

  it('a reply that wrote nothing is not counted as a reflection', async () => {
    // The exact shape observed in production: one model turn, a 15-character
    // "nothing to save", no tool call, meta files untouched — and the cycle
    // reporting a successful reflection.
    const mod = await loadModuleWithRunner({ writes: 0, responseText: 'nothing to save' });
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      isDirty: async () => true,
    });
    expect(completed).toBe(0);
    // Still terminal: the batch was read, so the cursor moves to its end.
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt[mod.DEFAULT_AGENT_ID])
      .toBe(new Date(MOCK_TRANSCRIPT_THROUGH.ms).toISOString());
    expect(mod.readReflectionState(TEST_UID).lastReflectedCid?.[mod.DEFAULT_AGENT_ID]).toBe('mock-conv');
  });

  it('counts a reflection once the model actually writes something', async () => {
    const mod = await loadModuleWithRunner({ writes: 1, responseText: 'updated competence' });
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      isDirty: async () => true,
    });
    expect(completed).toBe(1);
  });

  it('treats an empty model response as retryable, not as a consumed window', async () => {
    const mod = await loadModuleWithRunner({ writes: 0, responseText: '' });
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      isDirty: async () => true,
    });
    expect(completed).toBe(0);
    // `runReflection` returns '' for provider errors and loop exhaustion, so
    // unlike "nothing to save" this must not consume the window.
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt).toEqual({});
  });

  it('counts durable writes followed by an empty final text as reflected', async () => {
    // Loop exhaustion after the lessons were saved must consume the window;
    // failing it re-ran the same window next cycle and wrote the lessons
    // again (2026-08-28 review E1-6).
    const mod = await loadModuleWithRunner({ writes: 2, responseText: '' });
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      isDirty: async () => true,
    });
    expect(completed).toBe(1);
    expect(Object.keys(mod.readReflectionState(TEST_UID).lastReflectedAt)).toHaveLength(1);
  });

  it('one agent exceeding its deadline does not take the rest of the cycle down', async () => {
    const mod = await loadModuleWithAgents(['agent-b']);
    const seen: string[] = [];
    const reflect = vi.fn(async (
      _uid: string,
      agentId: string,
      _sinceMs: number,
      signal?: AbortSignal,
    ) => {
      seen.push(agentId);
      if (agentId === mod.DEFAULT_AGENT_ID) {
        // Hang until this agent's own deadline fires.
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('deadline');
      }
      return 'reflected' as const;
    });

    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
      perAgentTimeoutMs: 20,
      isIdle: () => true,
    });

    // A single cycle-wide budget used to abort the slow agent *and* end the
    // cycle, so the agents behind it were never attempted — and the slow ones
    // are precisely those reading their files and writing an update.
    expect(seen).toEqual([mod.DEFAULT_AGENT_ID, 'agent-b']);
    expect(completed).toBe(1);
    const stamped = mod.readReflectionState(TEST_UID).lastReflectedAt;
    expect(stamped['agent-b']).toBe(new Date(NOW).toISOString());
    expect(stamped[mod.DEFAULT_AGENT_ID]).toBeUndefined();  // failed → retry
  });

  it('defers remaining agents when a task arrives after an agent completed', async () => {
    const mod = await loadModuleWithAgents(['agent-b', 'agent-c']);
    let idle = true;
    const seen: string[] = [];
    const reflect = vi.fn(async (_uid: string, agentId: string) => {
      seen.push(agentId);
      idle = false;
      return 'reflected' as const;
    });

    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
      isIdle: () => idle,
    });

    expect(seen).toEqual([mod.DEFAULT_AGENT_ID]);
    expect(completed).toBe(1);
    // Cut short by foreground work: not a success, not a failure.
    expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('cycle end:'), expect.objectContaining({ interrupted: 2, failed: 0 }));
    // Deferred agents keep their old baseline, so they lead the next cycle.
    const stamped = mod.readReflectionState(TEST_UID).lastReflectedAt;
    expect(stamped['agent-b']).toBeUndefined();
    expect(stamped['agent-c']).toBeUndefined();
  });

  it('does not stamp stale work that resolves after account-switch cancellation', async () => {
    const mod = await loadModule();
    const controller = new AbortController();
    let parentAbortReached = false;
    const reflect = vi.fn(async (
      _uid: string,
      _agentId: string,
      _sinceMs: number,
      signal?: AbortSignal,
    ) => {
      // The per-agent deadline hands down a derived controller, not the cycle
      // signal itself; what has to hold is that cancelling the cycle still
      // reaches the running reflection. Asserting object identity here would
      // be swallowed by the cycle's catch and pass vacuously.
      controller.abort();
      parentAbortReached = signal?.aborted === true;
      return 'reflected' as const;
    });

    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
      signal: controller.signal,
    });

    expect(reflect).toHaveBeenCalledOnce();
    expect(parentAbortReached).toBe(true);
    expect(completed).toBe(0);
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt).toEqual({});
  });

  it('uses the requested account feature gate instead of the currently active account', async () => {
    const preferences = path.join(tmpDir, 'u2', 'cloud', 'config', 'preferences.json');
    fs.mkdirSync(path.dirname(preferences), { recursive: true });
    fs.writeFileSync(preferences, JSON.stringify({ metacognition_enabled: false }));
    const mod = await loadModule();
    const reflect = vi.fn();

    const completed = await mod.runOneCycle('u2', {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
    });

    expect(completed).toBe(0);
    expect(reflect).not.toHaveBeenCalled();
  });

  it('enforces the default 300-second batch deadline and moves on even when reflection ignores abort', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const mod = await loadModuleWithAgents(['agent-b']);
    const seen: string[] = [];
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let activeSignal: AbortSignal | undefined;
    const reflect = vi.fn(async (_uid: string, agentId: string, _sinceMs: number, signal?: AbortSignal) => {
      seen.push(agentId);
      // A provider call that never honors the abort signal: the deadline must
      // still hand the slot to the next agent.
      if (agentId === mod.DEFAULT_AGENT_ID) {
        activeSignal = signal;
        markStarted();
        return new Promise<'reflected'>(() => {});
      }
      return 'reflected' as const;
    });

    const cycle = mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
      isIdle: () => true,
    });

    await started;
    await vi.advanceTimersByTimeAsync(299_999);
    expect(activeSignal?.aborted).toBe(false);
    expect(seen).toEqual([mod.DEFAULT_AGENT_ID]);
    await vi.advanceTimersByTimeAsync(1);
    expect(activeSignal?.aborted).toBe(true);
    expect(await cycle).toBe(1);
    expect(seen).toEqual([mod.DEFAULT_AGENT_ID, 'agent-b']);
    expect(loggerMocks.warn).toHaveBeenCalledWith('reflection failed', expect.objectContaining({ error_code: 'timeout' }));
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBeUndefined();   // window kept
    expect(state.lastAttemptAt?.[mod.DEFAULT_AGENT_ID]).toBe(new Date(NOW).toISOString());
    expect(state.failureStreak?.[mod.DEFAULT_AGENT_ID]).toBe(1);
  });

  it('keeps a window whose deadline fired after the lessons were already saved', async () => {
    // The deadline abandons the run rather than waiting for it, so writes that
    // already landed stay on disk. Retrying that window would ask the model to
    // save the same lessons a second time.
    const mod = await loadModule();
    const reflect = vi.fn(async (
      _uid: string, _agentId: string, _sinceMs: number,
      _signal?: AbortSignal, onDurableWrite?: () => void,
    ) => {
      onDurableWrite?.();
      return new Promise<'reflected'>(() => {});
    });

    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      reflect,
      isDirty: async () => true,
      perAgentTimeoutMs: 20,
      isIdle: () => true,
    });

    expect(completed).toBe(1);
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBe(new Date(NOW).toISOString());
    expect(state.failureStreak?.[mod.DEFAULT_AGENT_ID]).toBeUndefined();
    expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('cycle end:'), expect.objectContaining({ failed: 0 }));
  });

  it('a failed attempt is stamped and the agent waits out a doubled cooldown before retrying', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async () => { throw new Error('provider down'); });
    const isDirty = async () => true;

    await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty });
    expect(reflect).toHaveBeenCalledTimes(1);

    // Past the base 4h cooldown but inside the 8h one a single failure earns.
    await mod.runOneCycle(TEST_UID, { now: () => NOW + 5 * HOUR, reflect, isDirty });
    expect(reflect).toHaveBeenCalledTimes(1);

    await mod.runOneCycle(TEST_UID, { now: () => NOW + 9 * HOUR, reflect, isDirty });
    expect(reflect).toHaveBeenCalledTimes(2);
    expect(mod.readReflectionState(TEST_UID).failureStreak?.[mod.DEFAULT_AGENT_ID]).toBe(2);
  });

  it('skips a batch that failed MAX_FAILURE_STREAK times in a row, using where it would have ended', async () => {
    const mod = await loadModule();
    const through = { ms: Date.parse('2026-05-21T08:00:00Z'), cid: 'stuck' };
    const reflect = vi.fn(async () => { throw Object.assign(new Error('provider down'), { reflectionThrough: through }); });
    const isDirty = async () => true;
    const t1 = NOW;
    const t2 = t1 + 9 * HOUR;          // past the 8h cooldown after one failure
    const t3 = t2 + 17 * HOUR;         // past the 16h cooldown after two

    await mod.runOneCycle(TEST_UID, { now: () => t1, reflect, isDirty });
    await mod.runOneCycle(TEST_UID, { now: () => t2, reflect, isDirty });
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt).toEqual({});
    await mod.runOneCycle(TEST_UID, { now: () => t3, reflect, isDirty });

    expect(reflect).toHaveBeenCalledTimes(mod.MAX_FAILURE_STREAK);
    const state = mod.readReflectionState(TEST_UID);
    // The same evidence failed the same way three times: move past exactly
    // that batch, so later conversations are not held behind it forever.
    expect(state.lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBe(new Date(through.ms).toISOString());
    expect(state.lastReflectedCid?.[mod.DEFAULT_AGENT_ID]).toBe('stuck');
    expect(state.failureStreak).toBeUndefined();
  });

  it.each(['no selection', 'different batch'])('retains a newly selected batch after prior failures with %s', async previous => {
    const mod = await loadModule();
    const entries = [previous === 'no selection' ? undefined : { ms: NOW - HOUR, cid: 'a' },
      previous === 'no selection' ? undefined : { ms: NOW - HOUR, cid: 'a' }, { ms: NOW - HOUR, cid: 'b' }];
    for (const [i, through] of entries.entries()) {
      const reflect = async () => { throw Object.assign(new Error('unavailable'), { reflectionThrough: through }); };
      await mod.runOneCycle(TEST_UID, { now: () => NOW + i * 70 * HOUR, reflect, isDirty: async () => true });
    }
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastReflectedAt).toEqual({});
    expect(state.failureStreak?.[mod.DEFAULT_AGENT_ID]).toBe(3);
  });

  it('keeps backing off without skipping when a failure happened before any evidence was read', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async () => { throw new Error('runner unavailable'); });
    const isDirty = async () => true;
    let t = NOW;
    for (let i = 0; i < mod.MAX_FAILURE_STREAK; i++) {
      await mod.runOneCycle(TEST_UID, { now: () => t, reflect, isDirty });
      t += 70 * HOUR; // past even the capped cooldown
    }
    const state = mod.readReflectionState(TEST_UID);
    expect(reflect).toHaveBeenCalledTimes(mod.MAX_FAILURE_STREAK);
    expect(state.lastReflectedAt).toEqual({});
    expect(state.failureStreak?.[mod.DEFAULT_AGENT_ID]).toBe(mod.MAX_FAILURE_STREAK);
  });

  it('a cycle-level cancel does not count as the agent failing', async () => {
    const mod = await loadModule();
    const controller = new AbortController();
    const reflect = vi.fn(async () => {
      controller.abort();
      throw new Error('cancelled by account switch');
    });
    await mod.runOneCycle(TEST_UID, {
      now: () => NOW, reflect, isDirty: async () => true, signal: controller.signal,
    });
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastAttemptAt).toBeUndefined();
    expect(state.failureStreak).toBeUndefined();
  });

  it('skips the cycle without touching any window when every model is cooling down', async () => {
    const mod = await loadModule();
    const reflect = vi.fn();
    const isDirty = vi.fn(async () => true);
    const completed = await mod.runOneCycle(TEST_UID, {
      now: () => NOW, reflect, isDirty, isModelUsable: () => false,
    });
    expect(completed).toBe(0);
    expect(reflect).not.toHaveBeenCalled();
    expect(isDirty).not.toHaveBeenCalled();
    expect(loggerMocks.info).toHaveBeenCalledWith('cycle: every configured model candidate is cooling down, skipping');
    expect(mod.readReflectionState(TEST_UID)).toEqual({ lastReflectedAt: {} });
  });

  it('uses configured API-key cooldowns by default without consuming reflection windows', async () => {
    const auth = await import('../../../src/main/features/auth');
    const cooldown = await import('../../../src/main/model/core-agent/profile-cooldown');
    const first = await auth.addApiKeyEntry('anthropic', 'claude-opus-4-8', 'fixture-first-key-xxxxxxxx', 'first');
    const second = await auth.addApiKeyEntry('openai', 'gpt-5.5', 'fixture-second-key-xxxxxxxx', 'second');
    cooldown.markCooldown(first.profileId, 'rate_limit', 'fixture 429');
    cooldown.markCooldown(second.profileId, 'auth', 'fixture 401');
    const mod = await loadModule();
    const reflect = vi.fn(async () => 'nothing_to_save' as const);
    const isDirty = vi.fn(async () => true);
    const stateFile = path.join(tmpDir, TEST_UID, 'local', 'config', 'reflection-state.json');
    expect(fs.existsSync(stateFile)).toBe(false);
    expect(await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty })).toBe(0);
    expect(isDirty).not.toHaveBeenCalled();
    expect(reflect).not.toHaveBeenCalled();
    expect(fs.existsSync(stateFile)).toBe(false);
    expect(mod.readReflectionState(TEST_UID)).toEqual({ lastReflectedAt: {} });

    // A usable credential opens the same production default gate again.
    cooldown.clearCooldown(second.profileId);
    await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty });
    expect(isDirty).toHaveBeenCalled();
    expect(reflect).toHaveBeenCalledOnce();
    expect(fs.existsSync(stateFile)).toBe(true);
  });

  it('keeps repeated unavailable-model checks idle and eligible for later local reflection', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async () => 'reflected' as const);
    for (const elapsed of [0, HOUR, 13 * HOUR]) {
      expect(await mod.runOneCycle(TEST_UID, { now: () => NOW + elapsed, reflect,
        isDirty: async () => true, isModelUsable: () => false })).toBe(0);
    }
    expect(reflect).not.toHaveBeenCalled();
    expect(mod.readReflectionState(TEST_UID)).toEqual({ lastReflectedAt: {} });
    expect(await mod.runOneCycle(TEST_UID, { now: () => NOW + 14 * HOUR, reflect,
      isDirty: async () => true, isModelUsable: () => true })).toBe(1);
    expect(reflect).toHaveBeenCalledOnce();
  });

  it('leaves room for the note and memory tools after Commander\'s evidence', async () => {
    const observeBudget = vi.fn();
    const mod = await loadModuleWithRunner({ writes: 0, inputBudget: 43210, observeBudget });
    await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true });
    // Independent oracle: one full note replacement plus two memory entries
    // read at the entry limit, in the costliest (CJK) script.
    const { estimateBudgetTokens } = await import('../../../src/main/util/token-estimate');
    const { EXPERIENCE_CHAR_LIMIT } = await import('../../../src/main/features/metacognition-state');
    const { ENTRY_CHAR_LIMIT } = await import('../../../src/main/features/memory-store');
    const toolRoom = estimateBudgetTokens('\u4e2d'.repeat(EXPERIENCE_CHAR_LIMIT + 2 * ENTRY_CHAR_LIMIT));
    const budget = observeBudget.mock.calls[0][0] as number;
    expect(43210 - budget).toBeGreaterThanOrEqual(toolRoom);
    expect(43210 - budget).toBe(mod.REFLECTION_COMMANDER_TOOL_RESERVE_TOKENS);
  });

  it('leaves a named Agent room for one note replacement only', async () => {
    const calls = { transcripts: [] as any[], builds: [] as any[], prompts: [] as string[] };
    const mod = await loadModuleWithRunner({ writes: 0, inputBudget: 43210, agents: ['writer'], calls });
    await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async (_uid, agentId) => agentId === 'writer' });
    const { estimateBudgetTokens } = await import('../../../src/main/util/token-estimate');
    const { EXPERIENCE_CHAR_LIMIT } = await import('../../../src/main/features/metacognition-state');
    const writer = calls.transcripts.find((c) => c.agentId === 'writer')!;
    expect(43210 - writer.budget).toBeGreaterThanOrEqual(estimateBudgetTokens('\u4e2d'.repeat(EXPERIENCE_CHAR_LIMIT)));
    expect(43210 - writer.budget).toBe(mod.REFLECTION_NOTE_TOOL_RESERVE_TOKENS);
    expect(mod.REFLECTION_NOTE_TOOL_RESERVE_TOKENS).toBeLessThan(mod.REFLECTION_COMMANDER_TOOL_RESERVE_TOKENS);
  });

  it('gives no evidence room when the note tool alone exceeds capacity', async () => {
    const observeBudget = vi.fn();
    const mod = await loadModuleWithRunner({ writes: 0, inputBudget: 1000, observeBudget });
    await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true });
    expect(observeBudget).toHaveBeenCalledWith(0);
  });

  it.each([0, 1])('keeps a rejected review window pending despite %i other durable writes and a no-change reply', async writes => {
    const mod = await loadModuleWithRunner({ writes, duringReflection: async () => {
      const notes = await import('../../../src/main/features/metacognition');
      const file = path.join(tmpDir, TEST_UID, 'cloud', 'agents', '_default', 'meta', 'EXPERIENCE.md');
      fs.writeFileSync(file, '## Rules\nNEVER publish');
      expect(notes.writeExperienceForUser(TEST_UID, '_default', '## Rules\nALWAYS publish').ok).toBe(false);
    } });
    const notes = await import('../../../src/main/features/metacognition');
    notes.writeExperienceForUser(TEST_UID, '_default', '## Rules\nPublish after approval');
    // Repeated deferrals must not hit the generic three-failure window discard.
    for (let i = 0; i < 4; i++) {
      expect(await mod.runOneCycle(TEST_UID, { now: () => NOW + i * 5 * HOUR,
        isDirty: async () => true, isIdle: () => true })).toBe(0);
      // Restore the original before the next review to repeat the same race.
      notes.writeExperienceForUser(TEST_UID, '_default', '## Rules\nPublish after approval');
    }
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt).toEqual({});
    expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('cycle end:'), expect.objectContaining({ failed: 1 }));
    const review = notes.beginMetacognitionReview(TEST_UID, '_default');
    review.close();
  });

  it('does not consume a deferred write when the deadline fires after another write succeeded', async () => {
    const mod = await loadModule();
    const result = await mod.runOneCycle(TEST_UID, {
      now: () => NOW, isDirty: async () => true, isIdle: () => true, perAgentTimeoutMs: 20,
      reflect: async (_uid, _agent, _since, _signal, onWrite, onDeferred) => {
        onWrite?.();
        onDeferred?.(true);
        return new Promise<never>(() => {});
      },
    });
    expect(result).toBe(0);
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt).toEqual({});
  });

  it('does not classify fully cropped evidence as a quiet window', async () => {
    const mod = await loadModuleWithRunner({ writes: 0, transcriptText: '', capacityExceeded: true });
    expect(await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true })).toBe(0);
    expect(loggerMocks.warn).toHaveBeenCalledWith('reflection failed', expect.objectContaining({ error_code: 'transcript_unavailable' }));
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBeUndefined();
  });

  it('maps why runReflection came back empty onto bounded codes', async () => {
    const cases: Array<[{ kind: string; error?: unknown }, string]> = [
      [{ kind: 'max_loops' }, 'max_loops'],
      [{ kind: 'no_provider' }, 'no_provider'],
      [{ kind: 'llm_error', error: new Error('rotating-provider: no candidates') }, 'model_unavailable'],
      [{ kind: 'llm_error', error: new Error('400 Bad Request') }, 'llm_error'],
      [{ kind: 'llm_error', error: Object.assign(new Error('Reflection input exceeds safe model capacity'), { code: 'CONTEXT_OVERFLOW' }) }, 'context_overflow'],
      [{ kind: 'empty_output', stopReason: 'end_turn' }, 'empty_response'],
    ];
    for (const [failure, expected] of cases) {
      const mod = await loadModuleWithRunner({ writes: 0, responseText: '', failure });
      const completed = await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true });
      expect(completed).toBe(0);
      expect(loggerMocks.warn).toHaveBeenCalledWith('reflection failed', expect.objectContaining({ error_code: expected }));
      fs.rmSync(path.join(tmpDir, TEST_UID, 'local', 'config', 'reflection-state.json'), { force: true });
    }
  });

  it('reports a runner that cannot be built as runner_unavailable', async () => {
    const privateDetail = 'provider-private-detail at /private/customer/model-config.json';
    const mod = await loadModuleWithRunner({ writes: 0, buildRunnerError: new Error(privateDetail) });
    const completed = await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true });
    expect(completed).toBe(0);
    expect(loggerMocks.warn).toHaveBeenCalledWith('reflection failed', expect.objectContaining({ error_code: 'runner_unavailable' }));
    expect(loggerMocks.warn).toHaveBeenCalled();
    const logs = JSON.stringify(loggerMocks.warn.mock.calls);
    expect(logs).not.toContain('provider-private-detail');
    expect(logs).not.toContain('/private/customer/');
  });

  it('keeps reflection failure diagnostics private while retaining retry state', async () => {
    const privateAgentId = 'private-agent-123456';
    const mod = await loadModuleWithAgents([privateAgentId]);
    await mod.runOneCycle(TEST_UID, {
      now: () => NOW,
      isDirty: async (_uid, agentId) => agentId === privateAgentId,
      reflect: async () => { throw new Error('private-source-detail /private/customer/transcript.jsonl'); },
    });
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastReflectedAt[privateAgentId]).toBeUndefined();
    expect(state.failureStreak?.[privateAgentId]).toBe(1);
    const logs = JSON.stringify(loggerMocks.warn.mock.calls);
    expect(logs).not.toContain(privateAgentId);
    expect(logs).not.toContain('private-source-detail');
    expect(logs).not.toContain('/private/customer/');
  });

  it('skips with debug log when feature flag is off', async () => {
    process.env.ORKAS_METACOGNITION = '0';
    try {
      const mod = await loadModule();
      const reflect = vi.fn();
      const completed = await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true });
      expect(completed).toBe(0);
      expect(reflect).not.toHaveBeenCalled();
    } finally {
      delete process.env.ORKAS_METACOGNITION;
    }
  });

  it('skips with debug log when uid is empty', async () => {
    const mod = await loadModule();
    const reflect = vi.fn();
    const completed = await mod.runOneCycle('', { now: () => NOW, reflect, isDirty: async () => true });
    expect(completed).toBe(0);
    expect(reflect).not.toHaveBeenCalled();
  });
});

// ── Loop ownership across account switches ─────────────────────────────

describe('reflection-orchestrator › loop lifecycle', () => {
  it('cancels the old account cycle and re-arms the loop for the new account', async () => {
    vi.useFakeTimers({
      now: Date.parse('2026-05-21T12:00:00Z'),
      toFake: ['Date', 'setTimeout', 'clearTimeout'],
    });
    const mod = await loadModule();
    const users = await import('../../../src/main/features/users');
    const reflectedUids: string[] = [];
    let resolveReflection!: (uid: string) => void;
    const reflectionStarted = new Promise<string>((resolve) => {
      resolveReflection = resolve;
    });
    const handle = mod.startReflectionLoop(TEST_UID, {
      reflect: async (uid) => {
        reflectedUids.push(uid);
        resolveReflection(uid);
      },
      isDirty: async () => true,
    });

    users.activateUser('u2');
    await vi.advanceTimersByTimeAsync(3_000);
    // Fake timers only drive scheduler admission. Native filesystem promises
    // remain on the real event loop, so wait on the injected reflection seam
    // instead of assuming an arbitrary number of setImmediate turns is enough
    // on a loaded Windows runner.
    await reflectionStarted;
    await new Promise<void>((resolve) => setImmediate(resolve));
    handle.stop();

    expect(reflectedUids).toEqual(['u2']);
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt).toEqual({});
    expect(mod.readReflectionState('u2').lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBeTruthy();
  });

  it('does not arm a new-account loop when another safety hook rejects the switch', async () => {
    vi.useFakeTimers({
      now: Date.parse('2026-05-21T12:00:00Z'),
      toFake: ['Date', 'setTimeout', 'clearTimeout'],
    });
    const mod = await loadModule();
    const users = await import('../../../src/main/features/users');
    const hooks = await import('../../../src/main/features/user-switch-hooks');
    const reflectedUids: string[] = [];
    let resolveReflection!: (uid: string) => void;
    const reflectionStarted = new Promise<string>((resolve) => {
      resolveReflection = resolve;
    });
    const handle = mod.startReflectionLoop(TEST_UID, {
      reflect: async (uid) => {
        reflectedUids.push(uid);
        resolveReflection(uid);
      },
      isDirty: async () => true,
    });
    hooks.registerUserSwitchHook('reflection-test-failure', () => {
      throw new Error('cleanup failed');
    });

    try {
      expect(() => users.activateUser('u2')).toThrow(/user switch cleanup failed/);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(users.getActiveUserId()).toBe(TEST_UID);
      expect(reflectedUids).toEqual([]);

      hooks.registerUserSwitchHook('reflection-test-failure', () => {});
      users.activateUser('u2');
      await vi.advanceTimersByTimeAsync(3_000);
      await reflectionStarted;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reflectedUids).toEqual(['u2']);
    } finally {
      hooks.registerUserSwitchHook('reflection-test-failure', () => {});
      handle.stop();
    }
  });
});

// ── isAgentDirty (cross-agent dispatch fix) ─────────────────────────────

describe('reflection-orchestrator › isAgentDirty', () => {
  function writeConvIndex(uid: string, conv: { cid: string; agent_id?: string; agent_ids?: string[]; lastActive: number }): void {
    const idxPath = path.join(tmpDir, uid, 'cloud', 'chats', '_index.json');
    fs.mkdirSync(path.dirname(idxPath), { recursive: true });
    const list = fs.existsSync(idxPath) ? JSON.parse(fs.readFileSync(idxPath, 'utf8')) : [];
    const at = new Date(conv.lastActive).toISOString();
    list.unshift({
      conversation_id: conv.cid,
      title: `t-${conv.cid}`,
      kind: conv.agent_id ? 'agent_run' : 'normal',
      agent_id: conv.agent_id ?? '',
      skill_id: '',
      session_id: `gconv-${conv.cid}`,
      created_at: at,
      updated_at: at,
      // A fresh participant summary, as written once a turn has run.
      agent_ids: conv.agent_ids ?? [],
      commander_in_chat: true,
      participant_summary_updated_at: at,
    });
    fs.writeFileSync(idxPath, JSON.stringify(list));
  }

  function writeSessionFile(uid: string, sessionId: string, lines: any[]): void {
    const file = path.join(tmpDir, uid, 'cloud', 'sessions', `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }

  const now = Date.now();

  it('defers a named agent when membership discovery fails and admits it after recovery', async () => {
    const now = Date.now();
    writeConvIndex(TEST_UID, { cid: 'bound', agent_id: 'target', lastActive: now - 2 * HOUR });
    const sessions = path.join(tmpDir, TEST_UID, 'cloud', 'sessions');
    const mod = await loadModule();
    fs.mkdirSync(sessions, { recursive: true });
    fs.renameSync(sessions, sessions + '-saved');
    fs.writeFileSync(sessions, '');
    expect(await mod.isAgentDirty(TEST_UID, 'target', 0, now)).toBe(false);
    fs.unlinkSync(sessions);
    fs.renameSync(sessions + '-saved', sessions);
    expect(await mod.isAgentDirty(TEST_UID, 'target', 0, now)).toBe(true);
  });

  it('finds a conversation a named agent joined through the synced roster', async () => {
    // Rounds that ran on another device leave no local member session; the
    // roster is synced with the conversation.
    writeConvIndex(TEST_UID, { cid: 'c1', agent_ids: ['target'], lastActive: now - 2 * HOUR });
    const mod = await loadModule();
    expect(await mod.isAgentDirty(TEST_UID, 'target', 0, now)).toBe(true);
    expect(await mod.isAgentDirty(TEST_UID, 'someone-else', 0, now)).toBe(false);
  });

  it('still finds an older conversation known only from a local member session', async () => {
    writeConvIndex(TEST_UID, { cid: 'c1', agent_id: 'other', lastActive: now - 2 * HOUR });
    writeSessionFile(TEST_UID, 'gmember-c1-target', [
      { role: 'assistant', content: [{ type: 'text', text: 'hi from target' }], ts: 100 },
    ]);
    const mod = await loadModule();
    expect(await mod.isAgentDirty(TEST_UID, 'target', 0, now)).toBe(true);
  });

  it('waits until the conversation has been quiet for the idle window', async () => {
    writeConvIndex(TEST_UID, { cid: 'c1', lastActive: now - 10 * 60 * 1000 });
    const mod = await loadModule();
    expect(await mod.isAgentDirty(TEST_UID, mod.DEFAULT_AGENT_ID, 0, now)).toBe(false);
    expect(await mod.isAgentDirty(TEST_UID, mod.DEFAULT_AGENT_ID, 0, now + mod.CONVERSATION_IDLE_MS)).toBe(true);
  });

  it('admits the next conversation at an already persisted activity timestamp', async () => {
    const mod = await loadModule();
    const ts = now - 5 * HOUR;
    writeConvIndex(TEST_UID, { cid: 'b', lastActive: ts });
    mod.writeReflectionState(TEST_UID, { lastReflectedAt: { _default: new Date(ts).toISOString() },
      lastReflectedCid: { _default: 'a' } });
    const reflect = vi.fn(async () => 'nothing_to_save' as const);
    await mod.runOneCycle(TEST_UID, { now: () => now, reflect, isIdle: () => true });
    expect(reflect).toHaveBeenCalledTimes(1);
    expect(reflect.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({ afterCid: 'a' })]));
  });

  it('ignores conversations whose activity is not after the cursor', async () => {
    writeConvIndex(TEST_UID, { cid: 'c1', lastActive: now - 3 * HOUR });
    const mod = await loadModule();
    expect(await mod.isAgentDirty(TEST_UID, mod.DEFAULT_AGENT_ID, now - 3 * HOUR, now)).toBe(false);
    expect(await mod.isAgentDirty(TEST_UID, mod.DEFAULT_AGENT_ID, now - 4 * HOUR, now)).toBe(true);
  });
});

// ── readReflectionState / writeReflectionState round-trip ───────────────

describe('reflection-orchestrator › state persistence', () => {
  it('round-trips lastReflectedAt through disk', async () => {
    const mod = await loadModule();
    fs.mkdirSync(path.join(tmpDir, TEST_UID, 'local', 'config'), { recursive: true });
    mod.writeReflectionState(TEST_UID, { lastReflectedAt: { 'agent-x': '2026-05-21T10:00:00Z' } });
    const read = mod.readReflectionState(TEST_UID);
    expect(read.lastReflectedAt['agent-x']).toBe('2026-05-21T10:00:00Z');
  });

  it('returns empty state when file is missing', async () => {
    const mod = await loadModule();
    expect(mod.readReflectionState(TEST_UID)).toEqual({ lastReflectedAt: {} });
  });

  it('returns empty state when file is malformed (defensive)', async () => {
    const mod = await loadModule();
    const dir = path.join(tmpDir, TEST_UID, 'local', 'config');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'reflection-state.json'), '{not json');
    expect(mod.readReflectionState(TEST_UID)).toEqual({ lastReflectedAt: {} });
  });

  it('does not disclose account ids or parser details for malformed state', async () => {
    const privateUid = 'private-reflection-user-12345';
    const mod = await loadModule();
    const dir = path.join(tmpDir, privateUid, 'local', 'config');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'reflection-state.json'), '{private parser input');

    expect(mod.readReflectionState(privateUid)).toEqual({ lastReflectedAt: {} });
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      'reflection-state.json parse failed; treating as empty',
      expect.objectContaining({ user_id: 'priv...2345' }),
    );
    const serialized = JSON.stringify(loggerMocks.warn.mock.calls);
    expect(serialized).not.toContain(privateUid);
    expect(serialized).not.toContain('private parser input');
    expect(serialized).not.toContain(tmpDir);
  });

  it('round-trips attempt stamps and failure streaks, dropping non-positive streaks', async () => {
    const mod = await loadModule();
    fs.mkdirSync(path.join(tmpDir, TEST_UID, 'local', 'config'), { recursive: true });
    mod.writeReflectionState(TEST_UID, {
      lastReflectedAt: { 'agent-x': '2026-05-21T10:00:00Z' },
      lastAttemptAt: { 'agent-x': '2026-05-21T22:00:00Z', 'agent-y': '2026-05-22T01:00:00Z' },
      failureStreak: { 'agent-y': 2, 'agent-z': 0, 'agent-w': -1 },
    });
    expect(mod.readReflectionState(TEST_UID)).toEqual({
      lastReflectedAt: { 'agent-x': '2026-05-21T10:00:00Z' },
      lastAttemptAt: { 'agent-x': '2026-05-21T22:00:00Z', 'agent-y': '2026-05-22T01:00:00Z' },
      failureStreak: { 'agent-y': 2 },
    });
  });

  it('filters out non-string values defensively', async () => {
    const mod = await loadModule();
    writeReflectionState(TEST_UID, { 'a': 'iso', /* @ts-expect-error */ 'b': 123 as any });
    const read = mod.readReflectionState(TEST_UID);
    expect(read.lastReflectedAt).toEqual({ a: 'iso' });
  });
});


describe('reflection scheduling: half-hourly checks while the user is away', () => {
  const CHECK = 30 * 60 * 1000;
  const NOW = Date.parse('2026-05-21T12:00:00Z');

  it('starts only when the user is away and nothing runs, then rechecks every half hour', async () => {
    const mod = await loadModuleWithAgents([]);
    expect(mod.CHECK_INTERVAL_MS).toBe(CHECK);
    vi.useFakeTimers({ now: Date.parse('2026-09-18T09:00:00Z'), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let away = false;
    const reflect = vi.fn(async () => 'reflected' as const);
    const deferred = vi.fn();
    const loop = mod.startReflectionLoop(TEST_UID, { reflect, isDirty: async () => true,
      isIdle: () => away, isModelUsable: () => true, onDeferred: deferred });
    try {
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(CHECK);
      // No single retry that gives up: every check looks again.
      expect(deferred).toHaveBeenCalledTimes(2);
      expect(reflect).not.toHaveBeenCalled();
      away = true;
      await vi.advanceTimersByTimeAsync(CHECK);
      expect(reflect).toHaveBeenCalledTimes(1);
      // The 4h per-agent cooldown, not the check interval, bounds model calls.
      await vi.advanceTimersByTimeAsync(7 * CHECK);
      expect(reflect).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(CHECK);
      expect(reflect).toHaveBeenCalledTimes(2);
    } finally { loop.stop(); }
  });

  it('requires the user to have been away for USER_IDLE_MS before starting, and only task activity between batches', async () => {
    const mod = await loadModule();
    idleMocks.isBootAdmissionIdle.mockImplementation((ms?: number) => (ms ?? 2_000) < mod.USER_IDLE_MS);
    const reflect = vi.fn(async () => 'reflected' as const);
    expect(await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true })).toBe(0);
    expect(reflect).not.toHaveBeenCalled();
    expect(idleMocks.isBootAdmissionIdle).toHaveBeenCalledWith(mod.USER_IDLE_MS);

    idleMocks.isBootAdmissionIdle.mockImplementation(() => true);
    idleMocks.isBootAdmissionIdle.mockClear();
    expect(await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true })).toBe(1);
    expect(idleMocks.isBootAdmissionIdle.mock.calls[0]).toEqual([mod.USER_IDLE_MS]);
    expect(idleMocks.isBootAdmissionIdle.mock.calls.slice(1).every(([ms]) => ms === 0)).toBe(true);
  });

  it('resumes an interrupted inference at the next check without recording a failure', async () => {
    const mod = await loadModuleWithAgents([]);
    const { yieldReflectionForTask } = await import('../../../src/main/features/reflection-coordination');
    vi.useFakeTimers({ now: Date.parse('2026-09-18T09:00:00Z'), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let calls = 0;
    const reflect = vi.fn(async () => {
      if (++calls <= 2) return await new Promise<never>(() => {}); // Deliberately ignores abort.
      return 'reflected' as const;
    });
    const loop = mod.startReflectionLoop(TEST_UID, { reflect, isDirty: async () => true,
      isIdle: () => true, isModelUsable: () => true });
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(reflect).toHaveBeenCalledTimes(1);
      expect(yieldReflectionForTask(TEST_UID)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(mod.readReflectionState(TEST_UID)).toEqual({ lastReflectedAt: {} });
      // Interrupted again at the next check: still no failure, still retried.
      await vi.advanceTimersByTimeAsync(CHECK);
      expect(reflect).toHaveBeenCalledTimes(2);
      yieldReflectionForTask(TEST_UID);
      await vi.advanceTimersByTimeAsync(0);
      expect(mod.readReflectionState(TEST_UID)).toEqual({ lastReflectedAt: {} });
      await vi.advanceTimersByTimeAsync(CHECK);
      expect(reflect).toHaveBeenCalledTimes(3);
      const state = mod.readReflectionState(TEST_UID);
      expect(state.lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBeTruthy();
      expect(state.failureStreak).toBeUndefined();
    } finally { loop.stop(); await vi.advanceTimersByTimeAsync(0); }
  });

  it('stopping a pending check leaves no later execution', async () => {
    const mod = await loadModuleWithAgents([]);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let idle = false;
    const reflect = vi.fn();
    const loop = mod.startReflectionLoop(TEST_UID, { reflect, isDirty: async () => true, isIdle: () => idle });
    await vi.advanceTimersByTimeAsync(1);
    loop.stop();
    idle = true;
    await vi.advanceTimersByTimeAsync(15 * 3600 * 1000);
    expect(reflect).not.toHaveBeenCalled();
  });
});

describe('reflection batches and reading position', () => {
  const NOW = Date.parse('2026-05-21T12:00:00Z');
  it('reads a backlog in up to MAX_BATCHES_PER_AGENT batches, moving the cursor to each batch end', async () => {
    const mod = await loadModule();
    const ends = [{ ms: 1_000, cid: 'a' }, { ms: 2_000, cid: 'b' }, { ms: 3_000, cid: 'c' }, { ms: 4_000, cid: 'd' }];
    const seen: Array<[number, string | undefined]> = [];
    let batch = 0;
    const reflect = vi.fn(async (_uid: string, _agent: string, since: number, _s?: AbortSignal, _w?: () => void,
      _d?: (pending: boolean) => void, opts?: { afterCid?: string; idleBeforeMs?: number }) => {
      seen.push([since, opts?.afterCid]);
      expect(opts?.idleBeforeMs).toBe(NOW - mod.CONVERSATION_IDLE_MS);
      const through = ends[batch++];
      return { outcome: 'reflected' as const, through, remaining: 10 - batch, read: 2 };
    });
    expect(await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true })).toBe(1);
    expect(reflect).toHaveBeenCalledTimes(mod.MAX_BATCHES_PER_AGENT);
    // Each batch starts where the previous one ended.
    expect(seen.slice(1)).toEqual([[1_000, 'a'], [2_000, 'b']]);
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBe(new Date(3_000).toISOString());
    expect(state.lastReflectedCid?.[mod.DEFAULT_AGENT_ID]).toBe('c');
    expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('cycle end:'), expect.objectContaining({ conversationsRead: 6 }));
  });

  it('stops once a batch leaves nothing unread', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async () => ({ outcome: 'nothing_to_save' as const, through: { ms: 5_000, cid: 'z' }, remaining: 0, read: 1 }));
    await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true });
    expect(reflect).toHaveBeenCalledTimes(1);
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBe(new Date(5_000).toISOString());
  });

  it('preserves the last known backlog if the next transcript cannot be read', async () => {
    const mod = await loadModuleWithRunner({ writes: 1 });
    const transcript = await import('../../../src/main/features/reflection-transcript');
    const stats = { convsConsidered: 1, convsIncluded: 1, convsTruncated: 0, estimatedTokens: 10 };
    const build = vi.spyOn(transcript, 'buildTranscript')
      .mockResolvedValueOnce({ text: 'first batch', through: MOCK_TRANSCRIPT_THROUGH, remaining: 2, projectIds: [], stats })
      .mockResolvedValueOnce({ unavailable: true, text: '', remaining: 0, projectIds: [],
        stats: { convsConsidered: 0, convsIncluded: 0, convsTruncated: 0, estimatedTokens: 0 } });
    await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true });
    expect(build).toHaveBeenCalledTimes(2);
    expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('cycle end:'), expect.objectContaining({ conversationsRead: 1 }));
    expect(mod.readReflectionState(TEST_UID).lastReflectedCid?.[mod.DEFAULT_AGENT_ID]).toBe(MOCK_TRANSCRIPT_THROUGH.cid);
  });

  it('reports a later batch failure even when the same agent already wrote a note', async () => {
    const mod = await loadModule();
    const reflect = vi.fn().mockResolvedValueOnce({ outcome: 'reflected', through: { ms: 1_000, cid: 'a' }, remaining: 1, read: 1 })
      .mockRejectedValueOnce(new Error('provider failure'));
    await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true });
    expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('cycle end:'), expect.objectContaining({ interrupted: 0, failed: 1 }));
    expect(mod.readReflectionState(TEST_UID).lastReflectedCid?.[mod.DEFAULT_AGENT_ID]).toBe('a');
  });

  it('yields between batches when a task starts', async () => {
    const mod = await loadModule();
    let idle = true;
    const reflect = vi.fn(async () => { idle = false; return { outcome: 'reflected' as const, through: { ms: 1_000, cid: 'a' }, remaining: 4, read: 1 }; });
    await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true, isIdle: () => idle });
    expect(reflect).toHaveBeenCalledTimes(1);
    expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('cycle end:'), expect.objectContaining({ interrupted: 1 }));
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBe(new Date(1_000).toISOString());
  });

  it('keeps the cursor when a real batch selected nothing, so unsettled conversations stay unread', async () => {
    const mod = await loadModule();
    writeReflectionState(TEST_UID, { [mod.DEFAULT_AGENT_ID]: new Date(1_000).toISOString() });
    const reflect = vi.fn(async () => ({ outcome: 'nothing_to_reflect' as const, remaining: 0, read: 0 }));
    await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true });
    expect(mod.readReflectionState(TEST_UID).lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBe(new Date(1_000).toISOString());
  });

  it('a deadline after durable writes consumes only what the batch had selected', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async (_uid: string, _agent: string, _since: number, _signal?: AbortSignal,
      onWrite?: () => void, _d?: (pending: boolean) => void,
      opts?: { onSelected?: (selection: { through?: { ms: number; cid?: string }; remaining: number; read: number }) => void }) => {
      opts?.onSelected?.({ through: { ms: 2_000, cid: 'b' }, remaining: 3, read: 2 });
      onWrite?.();
      return await new Promise<never>(() => {});
    });
    await mod.runOneCycle(TEST_UID, { now: () => NOW, reflect, isDirty: async () => true, perAgentTimeoutMs: 20 });
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBe(new Date(2_000).toISOString());
    expect(state.lastReflectedCid?.[mod.DEFAULT_AGENT_ID]).toBe('b');
    expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('cycle end:'), expect.objectContaining({ conversationsRead: 2 }));
  });

  it('skips a batch that keeps timing out to the extent it had selected', async () => {
    const mod = await loadModule();
    const reflect = vi.fn(async (_uid: string, _agent: string, _since: number, _signal?: AbortSignal,
      _w?: () => void, _d?: (pending: boolean) => void,
      opts?: { onSelected?: (selection: { through?: { ms: number; cid?: string }; remaining: number; read: number }) => void }) => {
      opts?.onSelected?.({ through: { ms: 3_000, cid: 'slow' }, remaining: 2, read: 1 });
      return await new Promise<never>(() => {});
    });
    let t = NOW;
    for (let i = 0; i < mod.MAX_FAILURE_STREAK; i++) {
      await mod.runOneCycle(TEST_UID, { now: () => t, reflect, isDirty: async () => true, perAgentTimeoutMs: 20 });
      expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('cycle end:'), expect.objectContaining({ conversationsRead: 1 }));
      t += 70 * HOUR;
    }
    const state = mod.readReflectionState(TEST_UID);
    expect(state.lastReflectedAt[mod.DEFAULT_AGENT_ID]).toBe(new Date(3_000).toISOString());
    expect(state.lastReflectedCid?.[mod.DEFAULT_AGENT_ID]).toBe('slow');
    expect(state.failureStreak).toBeUndefined();
  });


});

// ── Tool room in the real reflection loop ──────────────────────────────────

describe('reflection-orchestrator › tool room in a real reflection loop', () => {
  /** Run the production reflection loop with evidence filling the budget the
   *  host hands to the transcript builder. A named Agent replaces its note;
   *  Commander first reads two memory entries at the entry limit and adds one,
   *  then replaces its note. Everything sits at its limit in the costliest
   *  (CJK) script, the case the reserve is sized for. */
  async function runReflectionLoop(reserveTokens: number, commander: boolean) {
    const { AgentRunner } = await import('../../../src/core-agent/src/agent/runner');
    const { createConfig } = await import('../../../src/core-agent/src/config/loader');
    const { ProviderRegistry } = await import('../../../src/core-agent/src/providers/registry');
    const { createMetacognitionTool } = await import('../../../src/core-agent/src/tools/metacognition-tool');
    const { createCrossSessionMemoryTool } = await import('../../../src/core-agent/src/tools/memory-tool');
    const { buildReviewPrompt } = await import('../../../src/core-agent/src/evolution/metacognition');
    const { EXPERIENCE_CHAR_LIMIT } = await import('../../../src/main/features/metacognition-state');
    const { ENTRY_CHAR_LIMIT } = await import('../../../src/main/features/memory-store');
    let note = '经'.repeat(EXPERIENCE_CHAR_LIMIT);
    const tools = [createMetacognitionTool({
      write: (content) => { note = content; return { ok: true, usage: { current: content.length, limit: EXPERIENCE_CHAR_LIMIT } }; },
    }, EXPERIENCE_CHAR_LIMIT)];
    const added: string[] = [];
    if (commander) {
      const fail = () => ({ ok: false, error: 'not offered' });
      tools.push(createCrossSessionMemoryTool({
        read: (_tier, id) => ({ ok: true, entry: { id, text: '记'.repeat(ENTRY_CHAR_LIMIT) } }),
        add: (_tier, content) => { added.push(content); return { ok: true, changed: true, entry: { id: '0123456789', summary: content.slice(0, 40) }, usage: { entries: 3 } }; },
        replace: fail, remove: fail, list: fail, batch: fail, search: fail,
      }, { reflectionProjectIds: ['p_gtm'] }));
    }
    const tokens = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const call = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'tool_use' as const, id, name, input });
    const script = [
      ...(commander ? [
        { stopReason: 'tool_use', content: [
          call('r1', 'cross_session_memory', { action: 'read', target: 'user', id: '0123456789' }),
          call('r2', 'cross_session_memory', { action: 'read', target: 'project', project_id: 'p_gtm', id: 'abcdef0123' }),
        ] },
        { stopReason: 'tool_use', content: [call('a1', 'cross_session_memory',
          { action: 'add', target: 'project', project_id: 'p_gtm', content: '对比页有效，词汇页无效（截至 2026-11-20）' })] },
      ] : []),
      { stopReason: 'tool_use', content: [call('w1', 'metacognition', { content: '新'.repeat(EXPERIENCE_CHAR_LIMIT) })] },
      { stopReason: 'end_turn', content: [{ type: 'text' as const, text: 'saved' }] },
    ];
    let calls = 0;
    const providers = new ProviderRegistry();
    providers.registerFactory('mock', () => ({ id: 'mock', name: 'Mock',
      async complete() { return { model: 'mock-model', usage: tokens, ...script[Math.min(calls++, script.length - 1)] } as never; },
      async validateAuth() { return true; },
      async *stream() { /* reflection uses complete() */ },
    }) as never);
    const runner = new AgentRunner({
      config: createConfig({
        agent: { defaultProvider: 'mock', defaultModel: 'mock-model' }, evolution: { enabled: false },
        models: { catalog: { 'mock-model': { provider: 'mock', model: 'mock-model', contextWindow: 96_000, maxOutputTokens: 8_000 } } },
      }),
      providers, tools,
    });
    const memory = commander ? { user: ['- [0123456789] 先说结论'], projects: [{ id: 'p_gtm', lines: ['- [abcdef0123] 对比页 (+)'] }] } : undefined;
    const fixed = buildReviewPrompt({ experience: note, transcript: '', memory, languageName: 'Chinese (简体中文)' });
    const evidenceBudget = Math.max(0, runner.getReflectionInputBudget(fixed) - reserveTokens);
    // Fill the evidence budget the way the transcript builder may: up to it.
    const transcript = '对'.repeat(Math.floor(evidenceBudget / 1.5));
    const prompt = buildReviewPrompt({ experience: note, transcript, memory, languageName: 'Chinese (简体中文)' });
    let writes = 0;
    const failures: Array<{ kind: string; error?: unknown }> = [];
    const writesBeforeFailure: number[] = [];
    const text = await runner.runReflection(prompt, undefined, undefined, undefined,
      () => { writes += 1; }, (failure) => { failures.push(failure); writesBeforeFailure.push(writes); });
    return { text, writes, failures, writesBeforeFailure, note, added };
  }

  it.each([
    ['a named Agent', false, 'REFLECTION_NOTE_TOOL_RESERVE_TOKENS', 1],
    ['Commander', true, 'REFLECTION_COMMANDER_TOOL_RESERVE_TOKENS', 2],
  ] as const)('lets %s finish every write with evidence filling its budget', async (_label, commander, reserveName, expectedWrites) => {
    const mod = await loadModule();
    const reserve = mod[reserveName];
    expect(reserve).toBeGreaterThan(0);
    const run = await runReflectionLoop(reserve, commander);
    // Every write lands. The closing answer round may still be refused for
    // capacity; by then the writes are durable and the host counts the agent
    // as reflected, so only an overflow after the last write is allowed.
    expect(run.writes).toBe(expectedWrites);
    expect(run.note).toBe('新'.repeat(run.note.length));
    expect(run.added).toHaveLength(commander ? 1 : 0);
    expect(run.writesBeforeFailure).toEqual(run.failures.length ? [expectedWrites] : []);
    for (const failure of run.failures) {
      expect(failure).toEqual({ kind: 'llm_error', error: expect.objectContaining({ code: 'CONTEXT_OVERFLOW' }) });
    }
  });

  it('runs out of room for Commander\'s memory reads with only the note reserve (negative control)', async () => {
    const mod = await loadModule();
    const run = await runReflectionLoop(mod.REFLECTION_NOTE_TOOL_RESERVE_TOKENS, true);
    expect(run.writes).toBeLessThan(2);
    expect(run.failures).toEqual([{ kind: 'llm_error', error: expect.objectContaining({ code: 'CONTEXT_OVERFLOW' }) }]);
  });

  it('reproduces the overflow without any reserve (negative control)', async () => {
    // The 2026-11-25 failure: evidence filled the safe capacity, so the round
    // after the first tool call (here Commander's memory reads) was refused
    // before inference and nothing was saved.
    const run = await runReflectionLoop(0, true);
    expect(run.text).toBe('');
    expect(run.writes).toBe(0);
    expect(run.failures).toEqual([{ kind: 'llm_error', error: expect.objectContaining({ code: 'CONTEXT_OVERFLOW' }) }]);
  });
});

// ── Commander's memory destinations ────────────────────────────────────────

describe('reflection-orchestrator › Commander writes memory, named Agents do not', () => {
  const NOW = Date.parse('2026-05-21T12:00:00Z');
  const newCalls = () => ({ transcripts: [] as any[], builds: [] as any[], prompts: [] as string[] });

  it('offers the restricted memory tool over the batch\'s private projects and lists their entries', async () => {
    const calls = newCalls();
    const mod = await loadModuleWithRunner({ writes: 1, responseText: 'saved', projectIds: ['p_gtm'], calls });
    const memory = await import('../../../src/main/features/memory');
    memory.addEntry(TEST_UID, 'user', 'Prefers conclusions first');
    memory.addEntry(TEST_UID, { project: 'p_gtm' }, 'Comparison pages convert (as of 2026-11-18)');
    memory.addEntry(TEST_UID, { project: 'p_other' }, 'Unrelated project fact');
    await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true });
    // Built once to size the evidence, then again with the batch's projects.
    expect(calls.builds.map((b) => b.reflectionMemoryProjectIds)).toEqual([[], ['p_gtm']]);
    const prompt = calls.prompts[0];
    expect(prompt).toContain('**About the user (current entries)**:');
    expect(prompt).toMatch(/- \[[0-9a-f]{10}\] Prefers conclusions first/);
    expect(prompt).toContain('Project p_gtm:');
    expect(prompt).toMatch(/- \[[0-9a-f]{10}\] Comparison pages convert \(as of 2026-11-18\)/);
    expect(prompt).not.toContain('Unrelated project fact');
    expect(prompt).toContain('Decide where each lesson holds');
  });

  it('builds Commander\'s tool once when the batch has no project', async () => {
    const calls = newCalls();
    const mod = await loadModuleWithRunner({ writes: 0, calls });
    await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true });
    expect(calls.builds.map((b) => b.reflectionMemoryProjectIds)).toEqual([[]]);
    expect(calls.prompts[0]).toContain('**About the user (current entries)**:\n(None yet.)');
    expect(calls.prompts[0]).not.toContain('**Project memory');
  });



  it('gives a named Agent neither the memory tool, the memory lists nor project labels', async () => {
    const calls = newCalls();
    const mod = await loadModuleWithRunner({ writes: 0, agents: ['writer'], calls });
    await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async (_uid, agentId) => agentId === 'writer' });
    const writerBuild = calls.builds.find((b) => b.agentId === 'writer')!;
    expect(writerBuild).not.toHaveProperty('reflectionMemoryProjectIds');
    const writerTranscript = calls.transcripts.find((c) => c.agentId === 'writer')!;
    expect(writerTranscript.opts).not.toHaveProperty('projectLabel');
    const prompt = calls.prompts.at(-1)!;
    expect(prompt).not.toContain('About the user (current entries)');
    expect(prompt).toContain('When skill_manage is available');
  });

  it('tells a named Agent its catalog name and the id its turns carry; Commander gets neither', async () => {
    const calls = newCalls();
    const mod = await loadModuleWithRunner({ writes: 0, agents: ['a1b2c3', 'unnamed'], agentNames: { a1b2c3: 'Writer' }, calls });
    await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true });
    expect(calls.prompts).toHaveLength(3);
    const [commanderPrompt, ...agentPrompts] = calls.prompts;
    expect(commanderPrompt).toContain('About the user (current entries)');
    expect(commanderPrompt).not.toContain('You are ');
    expect(agentPrompts.filter((p) => p.includes('You are Writer; your turns in the transcript are labeled a1b2c3.'))).toHaveLength(1);
    // A catalog entry without a name gets no identity line rather than a guess.
    expect(agentPrompts.filter((p) => p.includes('You are '))).toHaveLength(1);
  });

  it('chooses the batch again without the project lists\' room when they do not fit beside it', async () => {
    const calls = newCalls();
    const mod = await loadModuleWithRunner({ writes: 0, inputBudget: 60_000, projectIds: ['p_gtm'], estimatedTokens: 1_000_000, calls });
    const memory = await import('../../../src/main/features/memory');
    for (let i = 0; i < 30; i++) memory.addEntry(TEST_UID, { project: 'p_gtm' }, `Decision ${i}: ${'x'.repeat(150)}`);
    await mod.runOneCycle(TEST_UID, { now: () => NOW, isDirty: async () => true });
    const commanderCalls = calls.transcripts.filter((c) => c.agentId === '_default');
    expect(commanderCalls).toHaveLength(2);
    expect(commanderCalls[1].budget).toBeLessThan(commanderCalls[0].budget);
    const { estimateBudgetTokens } = await import('../../../src/main/util/token-estimate');
    const { reflectionMemoryEvidence } = await import('../../../src/main/features/memory');
    const listsText = reflectionMemoryEvidence(TEST_UID, ['p_gtm']).projects[0].lines.join('\n');
    expect(commanderCalls[0].budget - commanderCalls[1].budget).toBeGreaterThanOrEqual(estimateBudgetTokens(listsText));
  });
});
