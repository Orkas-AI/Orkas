import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Session-store path routing — no LLM calls here, just `sessionFileFor` plumbing. The format
// is now `<kind>-<tail>` (CLAUDE.md §5 — uid no longer in session_id, since the path root
// `<activeUid>/{cloud,local}/sessions/<sid>.jsonl` already scopes by user). The router picks
// cloud vs local based on whether the kind is ephemeral (extract-img / reflect / anon → local;
// gconv / gmember / skill / agent → cloud). Retired or unknown kinds are rejected.
//
// CRITICAL: this file previously called `activateUser(uid)` in `beforeAll` WITHOUT setting
// ORKAS_WORKSPACE_ROOT first, so the real `PC/data/` received a `data/<uid>/` skeleton + a
// rewritten `users.json` every time the test suite ran. Reproduce the fix by keeping the
// workspace pinned to a per-run tmp dir and resetting the module graph so `paths.ts` picks it
// up before anything imports `users`.

let tmpDir: string;
let prevWs: string | undefined;
const uid = '12155733';

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-sstore-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(uid);
});

afterAll(() => {
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// `sessionFileFor` and `WS_ROOT` must be dynamic-imported inside each test so they pick up
// the post-reset module graph (importing at the top would capture the stale default `WS_ROOT`
// before beforeAll runs).
async function loadRouting() {
  const { sessionFileFor, toolResultsDirForSession } = await import('../../../src/main/model/core-agent/session-store');
  const { WS_ROOT } = await import('../../../src/main/paths');
  return {
    sessionFileFor,
    toolResultsDirForSession,
    cloudDir: path.join(WS_ROOT, uid, 'cloud', 'sessions'),
    localDir: path.join(WS_ROOT, uid, 'local', 'sessions'),
    localToolResultsDir: path.join(WS_ROOT, uid, 'local', 'tool-results'),
  };
}

describe('session-store.sessionFileFor', () => {
  it('routes gconv → <uid>/cloud/sessions/', async () => {
    const { sessionFileFor, cloudDir } = await loadRouting();
    const id = 'gconv-abcdef123456';
    expect(sessionFileFor(id)).toBe(path.join(cloudDir, `${id}.jsonl`));
  });

  it('routes gmember → <uid>/cloud/sessions/', async () => {
    const { sessionFileFor, cloudDir } = await loadRouting();
    const id = 'gmember-cid01-agentX';
    expect(sessionFileFor(id)).toBe(path.join(cloudDir, `${id}.jsonl`));
  });

  it.each(['gconv-abcdef123456', 'gmember-cid01-agentX'])('keeps isolated retries of %s device-local', async original => {
    const { sessionFileFor, toolResultsDirForSession, localDir, localToolResultsDir, cloudDir } = await loadRouting();
    const id = `${original}-retry.001122334455`;
    expect(sessionFileFor(id)).toBe(path.join(localDir, `${id}.jsonl`));
    expect(toolResultsDirForSession(uid, id)).toBe(path.join(localToolResultsDir, id));
    expect(sessionFileFor(original)).toBe(path.join(cloudDir, `${original}.jsonl`));
  });

  it('routes resumable tool-results next to the cloud session file', async () => {
    const { toolResultsDirForSession, cloudDir } = await loadRouting();
    const id = 'gmember-cid01-agentX';
    expect(toolResultsDirForSession(uid, id)).toBe(path.join(cloudDir, `${id}.tool-results`));
  });

  it('routes skill-edit → <uid>/cloud/sessions/', async () => {
    const { sessionFileFor, cloudDir } = await loadRouting();
    const id = 'skill-my_skill_id';
    expect(sessionFileFor(id)).toBe(path.join(cloudDir, `${id}.jsonl`));
  });

  it('routes agent-edit → <uid>/cloud/sessions/', async () => {
    const { sessionFileFor, cloudDir } = await loadRouting();
    const id = 'agent-abcdef123456';
    expect(sessionFileFor(id)).toBe(path.join(cloudDir, `${id}.jsonl`));
  });

  it('routes ephemeral kinds (extract-img / reflect / anon) → <uid>/local/sessions/', async () => {
    const { sessionFileFor, toolResultsDirForSession, localDir, localToolResultsDir } = await loadRouting();
    for (const id of [
      'extract-img-077355b2',
      'reflect-abc123',
      'anon-12345678',
    ]) {
      expect(sessionFileFor(id)).toBe(path.join(localDir, `${id}.jsonl`));
      expect(toolResultsDirForSession(uid, id)).toBe(path.join(localToolResultsDir, id));
    }
  });

  it('routes cli (devtools archive only) → <uid>/cloud/sessions/', async () => {
    // CLI dispatch sessions don't write a real jsonl (the CLI brings its own transcript), but
    // the id is used as the archive key and as the spill-dir anchor. Routing is still defined.
    const { sessionFileFor, cloudDir } = await loadRouting();
    const id = 'cli-claude-run42';
    expect(sessionFileFor(id)).toBe(path.join(cloudDir, `${id}.jsonl`));
  });

  it('REJECTS legacy uid-prefixed ids (`<uid>-<kind>-…`)', async () => {
    // Migration `migrateLegacySessionIds` rewrites these on activateUser; if a stale call site
    // still emits one, fail loud — silently routing it to a wrong-shaped filename in the
    // active user's dir would create dangling state.
    const { sessionFileFor } = await loadRouting();
    expect(() => sessionFileFor(`${uid}-gconv-abcdef123456`))
      .toThrow(/invalid session id/);
    expect(() => sessionFileFor('D69594E0-CF31-424C-9318-30231197E3A9-gconv-abc'))
      .toThrow(/invalid session id/);
  });

  it('REJECTS legacy brand-prefixed ids (orkas- / aiteam-)', async () => {
    const { sessionFileFor } = await loadRouting();
    expect(() => sessionFileFor('orkas-agent-abcdef123456'))
      .toThrow(/invalid session id/);
    expect(() => sessionFileFor('aiteam-agent-abcdef123456'))
      .toThrow(/invalid session id/);
  });

  it('REJECTS unrelated strings (no recognised kind keyword)', async () => {
    const { sessionFileFor } = await loadRouting();
    expect(() => sessionFileFor('hello-world'))
      .toThrow(/invalid session id/);
    expect(() => sessionFileFor('garbage'))
      .toThrow(/invalid session id/);
    expect(() => sessionFileFor('memory-extract-retired'))
      .toThrow(/invalid session id/);
  });

  it('REJECTS empty string', async () => {
    const { sessionFileFor } = await loadRouting();
    expect(() => sessionFileFor(''))
      .toThrow(/invalid session id/);
  });

  it('deduplicates concurrent first loads and cannot reuse a late old-account session after a user switch', async () => {
    const sessions = await import('../../../src/main/model/core-agent/session-store');
    const users = await import('../../../src/main/features/users');
    const nextUid = '12155734';
    const sessionId = 'gconv-cache-race';

    sessions._evictAll();
    users.activateUser(uid);

    // Both calls pause on the same first dynamic constructor import. Switching
    // accounts in that window clears the cache before either constructor
    // resumes, which probes both promise deduplication and late cache writes.
    const firstLoad = sessions.getSession(sessionId);
    const duplicateLoad = sessions.getSession(sessionId);
    users.activateUser(nextUid);

    try {
      const [first, duplicate] = await Promise.all([firstLoad, duplicateLoad]);
      const current = await sessions.getSession(sessionId);

      expect(first).toBe(duplicate);
      expect(first.getSessionFile()).toContain(`${path.sep}${uid}${path.sep}`);
      expect(current).not.toBe(first);
      expect(current.getSessionFile()).toContain(`${path.sep}${nextUid}${path.sep}`);
    } finally {
      users.activateUser(uid);
      sessions._evictAll();
    }
  });
});

describe('session-store.evictEphemeralSession (post-run cache eviction)', () => {
  it('drops cached one-shot kinds but keeps conversation-backed kinds', async () => {
    const store = await import('../../../src/main/model/core-agent/session-store');
    // Seed the cache with one ephemeral and one resumable session.
    await store.getSession('anon-evict001');
    await store.getSession('gconv-evict001');
    expect(store._cacheHas('anon-evict001')).toBe(true);
    expect(store._cacheHas('gconv-evict001')).toBe(true);

    // Ephemeral kind → evicted; conversation-backed kind → guarded no-op even
    // when asked, since its cached instance is the cross-turn source of truth.
    store.evictEphemeralSession(uid, 'anon-evict001');
    store.evictEphemeralSession(uid, 'gconv-evict001');
    expect(store._cacheHas('anon-evict001')).toBe(false);
    expect(store._cacheHas('gconv-evict001')).toBe(true);
  });

  it('keeps failed saves through cleanup and account switching, then releases the saved instance', async () => {
    const store = await import('../../../src/main/model/core-agent/session-store');
    const users = await import('../../../src/main/features/users');
    const id = 'anon-unsaved';
    const session = await store.getSession(id);
    const file = session.getSessionFile();
    fs.mkdirSync(file);
    session.addUserMessage('retained pending request');
    store.evictEphemeralSession(uid, id);
    expect(store._cacheHas(id)).toBe(true);
    users.activateUser('different-save-owner');
    expect(await store.getSession(id)).not.toBe(session);
    users.activateUser(uid);
    expect(await store.getSession(id)).toBe(session);
    fs.rmdirSync(file);
    await session.flushPending();
    store.evictEphemeralSession(uid, id);
    expect(store._cacheHas(id)).toBe(false);
    expect((await store.getSession(id)).getMessages()).toEqual(session.getMessages());
  });

  it('covers every ephemeral kind and tolerates non-cached ids', async () => {
    const store = await import('../../../src/main/model/core-agent/session-store');
    for (const id of [
      'anon-e2',
      'gworker-cid-e2',
      'reflect-e2',
      'extract-img-e2',
    ]) {
      await store.getSession(id);
      expect(store._cacheHas(id), id).toBe(true);
      store.evictEphemeralSession(uid, id);
      expect(store._cacheHas(id), id).toBe(false);
      // Second call on an already-evicted id is a no-op, not an error.
      expect(() => store.evictEphemeralSession(uid, id)).not.toThrow();
    }
  });
});

// Per-agent cross-session-memory eligibility (pure helpers — no workspace/IO).
describe('memoryScopeForSession (per-agent memory eligibility)', () => {
  it('parses the session kind anchor', async () => {
    const { sessionKindOf } = await import('../../../src/main/model/core-agent/session-store');
    expect(sessionKindOf('gconv-abc')).toBe('gconv');
    expect(sessionKindOf('gmember-cid-video-studio')).toBe('gmember');
    expect(sessionKindOf('memory-extract-x')).toBeNull();
    expect(sessionKindOf('extract-img-x')).toBe('extract-img');
    expect(sessionKindOf('agent-x')).toBe('agent');
    expect(sessionKindOf('skill-x')).toBe('skill');
    expect(sessionKindOf('cli-x')).toBe('cli');
    expect(sessionKindOf('nope-x')).toBeNull();
  });

  it('commander (gconv) → "commander" scope; agent workers → their agent id', async () => {
    const { memoryScopeForSession } = await import('../../../src/main/model/core-agent/session-store');
    expect(memoryScopeForSession('gconv-abc', '')).toBe('commander');
    expect(memoryScopeForSession('gconv-abc', 'commander')).toBe('commander');
    expect(memoryScopeForSession('gmember-cid-video-studio', 'video-studio')).toBe('video-studio');
    expect(memoryScopeForSession('gworker-x', 'seo-geo')).toBe('seo-geo');
    expect(memoryScopeForSession('cli-x', 'video-studio')).toBe('video-studio');
    // a worker without an agent id is malformed → no memory
    expect(memoryScopeForSession('gmember-cid-x', '')).toBeNull();
  });

  it('authoring + ephemeral sessions are NOT memory-eligible (null = no tool, no injection)', async () => {
    const { memoryScopeForSession } = await import('../../../src/main/model/core-agent/session-store');
    for (const sid of ['agent-edit-1', 'skill-edit-1', 'extract-img-1', 'anon-1', 'reflect-1']) {
      expect(memoryScopeForSession(sid, 'video-studio'), sid).toBeNull();
    }
  });
});

describe('metacognitionAllowedForSession (write eligibility)', () => {
  it('keeps ordinary task sessions read-only even when they receive the metacognition block', async () => {
    const { metacognitionAllowedForSession } = await import('../../../src/main/model/core-agent/session-store');
    expect(metacognitionAllowedForSession('gconv-abc', '')).toBe(false);
    expect(metacognitionAllowedForSession('gmember-cid-video-studio', 'video-studio')).toBe(false);
    expect(metacognitionAllowedForSession('gworker-x', 'seo-geo')).toBe(false);
    expect(metacognitionAllowedForSession('cli-x', 'video-studio')).toBe(false);
  });

  it('allows reflection as the only metacognition write session', async () => {
    const { metacognitionAllowedForSession } = await import('../../../src/main/model/core-agent/session-store');
    // Persisting the assessment is the point of the session; the current
    // content reaches it through the review prompt, not the system block.
    expect(metacognitionAllowedForSession('reflect-abc', 'video-studio')).toBe(true);
    expect(metacognitionAllowedForSession('reflect-abc', '')).toBe(true);
  });

  it('refuses authoring and one-shot sessions, which would write to _default', async () => {
    const { metacognitionAllowedForSession } = await import('../../../src/main/model/core-agent/session-store');
    // These carry no agent id, so a write normalizes to `_default` — the
    // commander's own file, injected into every commander turn. An
    // observation made while editing one agent would land in the commander's
    // self-assessment and stay there.
    for (const sid of ['agent-x', 'skill-x', 'extract-img-1', 'anon-1']) {
      expect(metacognitionAllowedForSession(sid, ''), sid).toBe(false);
    }
    // Even with an agent id in hand, authoring sessions stay out.
    expect(metacognitionAllowedForSession('agent-x', 'video-studio')).toBe(false);
    // A malformed worker without an agent id remains disallowed as well.
    expect(metacognitionAllowedForSession('gmember-cid-x', '')).toBe(false);
  });
});
