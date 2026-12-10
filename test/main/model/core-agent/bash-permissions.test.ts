import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as bp from '../../../../src/main/model/core-agent/bash-permissions';

// Capture the `bash:permission` push so we can answer it the way the renderer
// would, without an Electron IPC bridge.
let pushed: Array<{ channel: string; payload: any }> = [];

beforeEach(() => {
  pushed = [];
  bp._resetForTest();
  bp._setBroadcastForTest((channel, payload) => { pushed.push({ channel, payload }); });
});

afterEach(() => {
  bp._setBroadcastForTest(null);
  bp._resetForTest();
  vi.useRealTimers();
});

function ask(over: Partial<Parameters<typeof bp.requestBashDecision>[0]> = {}) {
  return bp.requestBashDecision({
    uid: 'u1', cid: 'c1', agentId: 'a1', agentName: 'Agent',
    command: 'rm -r /fixture/output', reasons: ['destructive'], taskTarget: '/fixture/output',
    ...over,
  });
}

function permissionPushes() {
  return pushed.filter((item) => item.channel === 'bash:permission');
}

describe('bash-permissions', () => {
  it('requires a fresh one-time decision for unresolved paths even after a task grant', async () => {
    const granted = ask({ reasons: ['sensitive_path'] });
    bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
    expect(await granted).toBe('allow_run');

    const uncertain = ask({ reasons: ['sensitive_path'], unresolvedPaths: true });
    expect(permissionPushes()).toHaveLength(2);
    expect(permissionPushes()[1].payload).toMatchObject({ unresolved_paths: true, can_allow_run: false });
    bp.respond(permissionPushes()[1].payload.request_id, 'allow_run');
    expect(await uncertain).toBe('allow_once');

    const next = ask({ reasons: [], unresolvedPaths: true });
    expect(permissionPushes()).toHaveLength(3);
    bp.respond(permissionPushes()[2].payload.request_id, 'deny');
    expect(await next).toBe('deny');
  });

  it('carries the irreversible finding to the dialog, and omits it otherwise', async () => {
    const withFinding = ask({ irreversible: ['recursive_delete', 'recursive_delete'] });
    expect(permissionPushes()[0].payload.irreversible).toEqual(['recursive_delete']);
    bp.respond(permissionPushes()[0].payload.request_id, 'deny');
    await withFinding;

    pushed = [];
    const plain = ask();
    // An ordinary sensitive prompt must not grow an empty array the dialog
    // would have to special-case.
    expect(permissionPushes()[0].payload).not.toHaveProperty('irreversible');
    bp.respond(permissionPushes()[0].payload.request_id, 'deny');
    await plain;
  });

  it('pushes a request and resolves with the user verdict (allow_once)', async () => {
    const p = ask();
    expect(pushed).toHaveLength(1);
    const id = pushed[0].payload.request_id;
    expect(bp.respond(id, 'allow_once')).toBe(true);
    expect(await p).toBe('allow_once');
  });

  it('deny verdict resolves to deny', async () => {
    const p = ask();
    bp.respond(pushed[0].payload.request_id, 'deny');
    expect(await p).toBe('deny');
  });

  it('fails closed when no renderer broadcast channel is available', async () => {
    let requestId = '';
    bp._setBroadcastForTest((_channel, payload) => {
      requestId = (payload as bp.BashPermissionInfo).request_id;
      return false;
    });
    await expect(ask()).resolves.toBe('deny');
    expect(pushed).toHaveLength(0);
    expect(bp.respond(requestId, 'allow_run')).toBe(false);
  });

  it('fails closed when broadcasting the permission request throws', async () => {
    bp._setBroadcastForTest(() => {
      throw new Error('renderer was destroyed');
    });
    await expect(ask()).resolves.toBe('deny');
    expect(pushed).toHaveLength(0);
  });

  it.each([
    'network_egress',
    'destructive',
    'sensitive_path',
    'system_package_change',
  ] as const)('allows %s for the current task and skips later same-scope prompts', async (reason) => {
    const first = ask({ reasons: [reason] });
    expect(permissionPushes()[0].payload.can_allow_run).toBe(true);
    bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
    expect(await first).toBe('allow_run');

    const second = ask({ reasons: [reason] });
    expect(await second).toBe('allow_run');
    expect(permissionPushes()).toHaveLength(1);
  });

  it('allows the top-level Commander to use a task grant despite its empty wire agent id', async () => {
    const first = ask({ agentId: '', agentName: 'Commander', reasons: ['destructive'] });
    expect(permissionPushes()[0].payload.agent_id).toBe('');
    expect(permissionPushes()[0].payload.can_allow_run).toBe(true);
    bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
    expect(await first).toBe('allow_run');

    const second = ask({ agentId: '', agentName: 'Commander', reasons: ['destructive'] });
    expect(await second).toBe('allow_run');
    expect(permissionPushes()).toHaveLength(1);
  });

  it('does not widen an unidentified anonymous actor into a task grant', async () => {
    const first = ask({ agentId: '', agentName: '', reasons: ['destructive'] });
    expect(permissionPushes()[0].payload.can_allow_run).toBe(false);
    bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
    expect(await first).toBe('allow_once');

    const second = ask({ agentId: '', agentName: '', reasons: ['destructive'] });
    expect(permissionPushes()).toHaveLength(2);
    bp.respond(permissionPushes()[1].payload.request_id, 'deny');
    expect(await second).toBe('deny');
  });

  it.each(['priv_esc', 'external_mutation'] as const)(
    'keeps %s exact-command only and narrows a stale allow_run response',
    async (reason) => {
      const first = ask({ reasons: [reason], taskTarget: undefined });
      expect(permissionPushes()[0].payload.can_allow_run).toBe(false);
      bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
      expect(await first).toBe('allow_once');

      const second = ask({ reasons: [reason], taskTarget: undefined });
      expect(permissionPushes()).toHaveLength(2);
      bp.respond(permissionPushes()[1].payload.request_id, 'deny');
      expect(await second).toBe('deny');
    },
  );

  it('requires a new prompt when a task-granted command adds a stricter category', async () => {
    const first = ask({ reasons: ['network_egress'] });
    bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
    expect(await first).toBe('allow_run');

    const stricter = ask({ reasons: ['network_egress', 'external_mutation'], taskTarget: undefined });
    expect(permissionPushes()).toHaveLength(2);
    expect(permissionPushes()[1].payload.can_allow_run).toBe(false);
    bp.respond(permissionPushes()[1].payload.request_id, 'deny');
    expect(await stricter).toBe('deny');
  });

  it('keeps structured external mutation details while enforcing one-time approval', async () => {
    const first = ask({
      command: 'ssh deploy@app "systemctl restart api"',
      taskTarget: undefined,
      reasons: ['network_egress', 'external_mutation'],
      externalMutations: [{ kind: 'service_change', action: 'restart', target: 'api' }],
    });
    expect(permissionPushes()[0].payload.external_mutations).toEqual([
      { kind: 'service_change', action: 'restart', target: 'api' },
    ]);
    bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
    expect(await first).toBe('allow_once');

  });

  it('sends only display fields of external mutations to the renderer', async () => {
    const pending = ask({
      command: 'python sync.py',
      reasons: ['external_mutation'],
      externalMutations: [
        { kind: 'database_write', action: 'delete', target: 'fixtures', local: 'sqlite_script', resource: { kind: 'sqlite', database: '/data/a.db' } },
        { kind: 'external_launch', action: 'open', local: 'launch' } as any,
      ],
    });
    expect(permissionPushes()[0].payload.external_mutations).toEqual([
      { kind: 'database_write', action: 'delete', target: 'fixtures' },
      { kind: 'external_launch', action: 'open' },
    ]);
    bp.respond(permissionPushes()[0].payload.request_id, 'deny');
    expect(await pending).toBe('deny');
  });

  it('settles queued requests covered by the same actor and task grant', async () => {
    const first = ask({
      command: 'rm first.txt',
      reasons: ['destructive'],
    });
    const second = ask({
      command: 'rm first.txt',
      reasons: ['destructive'],
    });
    const unrelated = ask({ command: 'rm second.txt', taskTarget: '/fixture/second.txt' });
    const requests = permissionPushes();
    let secondSettled = false;
    second.then(() => { secondSettled = true; });

    bp.respond(requests[0].payload.request_id, 'allow_run');
    expect(await first).toBe('allow_run');
    await Promise.resolve();
    expect(secondSettled).toBe(true);
    expect(await second).toBe('allow_run');
    expect(pushed).toContainEqual({ channel: 'bash:permission_cancelled', payload: {
      request_ids: [requests[1].payload.request_id], cid: 'c1', approved: true,
    } });
    expect(bp.respond(requests[1].payload.request_id, 'deny')).toBe(false);
    expect(bp.respond(requests[2].payload.request_id, 'deny')).toBe(true);
    expect(await unrelated).toBe('deny');
  });

  it.each([
    { uid: 'other' }, { cid: 'other' }, { agentId: 'other' },
    { reasons: ['sensitive_path'] }, { reasons: ['external_mutation'] }, { unresolvedPaths: true },
    { taskTarget: '/fixture/other' }, { taskTarget: undefined }, { command: 'rm another-fixture' },
  ] as Array<Parameters<typeof ask>[0]>)('does not settle a queued request outside the exact grant: %j', async other => {
    const first = ask({ reasons: ['network_egress'] });
    const second = ask({ reasons: ['network_egress'], ...other });
    const requests = permissionPushes();
    let settled = false;
    second.then(() => { settled = true; });
    bp.respond(requests[0].payload.request_id, 'allow_run');
    await first; await Promise.resolve();
    expect(settled).toBe(false);
    bp.respond(requests[1].payload.request_id, 'deny');
    expect(await second).toBe('deny');
  });

  it('prioritizes actual risk and unknown targets over a long harmless prefix within bounded evidence', async () => {
    const pending = ask({
      command: 'echo harmless; '.repeat(100) + 'rm -rf "$target"', unresolvedPaths: true,
      keyFacts: [
        ...Array.from({ length: 12 }, (_, i) => ({ kind: 'read' as const, operation: 'cat', target: `input-${i}.txt` })),
        { kind: 'remove', operation: 'rm', target: '$target', unresolved: true },
        { kind: 'risk', operation: 'rm', reason: 'destructive', detail: 'rm -rf "$target"' },
      ],
    });
    const info = permissionPushes()[0].payload;
    expect(info.command.length).toBeLessThanOrEqual(801);
    expect(info.command).not.toContain('rm -rf');
    expect(info.key_facts[0]).toMatchObject({ target: '$target', unresolved: true });
    expect(info.key_facts[1]).toMatchObject({ reason: 'destructive', detail: 'rm -rf "$target"' });
    expect(info.key_facts).toHaveLength(6);
    expect(info.facts_omitted).toBe(8);
    bp.respond(info.request_id, 'deny'); await pending;
  });

  it.each([[9, 11], [109, 100]])('summarizes distinct unknown operands with %s additional facts before clipping the preview', async (additional, count) => {
    const unknown = {
      kind: 'write' as const, operation: 'redirection', target: '$PRIVATE_VAR',
      detail: 'PRIVATE_VAR=$(mktemp /Users/private-hidden)', unresolved: true, analysisGap: 'expansion' as const,
    };
    const pending = ask({ unresolvedPaths: true, reasons: [], keyFacts: [
      unknown, unknown,
      ...Array.from({ length: additional }, (_, index) => ({ ...unknown, target: `\${PRIVATE_VAR}/private-${index}` })),
      { kind: 'read', operation: 'input redirection', target: 'private-input', unresolved: true, analysisGap: 'working_directory' },
      { kind: 'write', operation: 'redirection', target: 'ordinary-path' },
    ] });
    const info = permissionPushes()[0].payload;
    expect(info.path_diagnostics).toEqual({ operation: 'mixed', cause: 'mixed', count });
    expect(info.key_facts).toHaveLength(6);
    expect(info.can_allow_run).toBe(false);
    bp.respond(info.request_id, 'deny');
    expect(await pending).toBe('deny');
  });

  it('ignores stale response ids without settling the live request', async () => {
    const p = ask();
    let settled = false;
    p.then(() => { settled = true; });

    expect(bp.respond('stale-request-id', 'allow_run')).toBe(false);
    await Promise.resolve();
    expect(settled).toBe(false);

    expect(bp.respond(pushed[0].payload.request_id, 'deny')).toBe(true);
    expect(await p).toBe('deny');
  });

  it('cancelForCid denies pending requests and permits a fresh request afterward', async () => {
    const p1 = ask();
    bp.cancelForCid('c1');
    expect(await p1).toBe('deny');
    expect(pushed).toContainEqual(expect.objectContaining({
      channel: 'bash:permission_cancelled',
      payload: expect.objectContaining({ cid: 'c1' }),
    }));

    const p2 = ask();
    bp.cancelForCid('c1');
    expect(await p2).toBe('deny');
    const p3 = ask();
    expect(permissionPushes()).toHaveLength(3);
    bp.respond(permissionPushes()[2].payload.request_id, 'deny');
    await p3;
  });

  describe('folder read grants', () => {
    // 2026-09-21: a user approved 58 Desktop images one by one. A read that is
    // sensitive only for its personal location can be granted per folder.
    const desktop = '/Users/test/Desktop';
    const folderRead = (file: string, folder = file.slice(0, file.lastIndexOf('/'))) => ({
      folder, realFolder: folder, realPath: file,
    });
    const read = (file: string, over: Parameters<typeof ask>[0] = {}) => ask({
      command: '', operation: 'read_file', subject: file, reasons: ['sensitive_path'],
      folderRead: folderRead(file), ...over,
    });

    it('offers the folder, and its grant covers later reads inside it only', async () => {
      const first = read(`${desktop}/ads/a.png`);
      expect(permissionPushes()[0].payload).toMatchObject({ can_allow_run: true, read_folder: `${desktop}/ads` });
      bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
      expect(await first).toBe('allow_run');

      expect(await read(`${desktop}/ads/b.png`)).toBe('allow_run');
      expect(await read(`${desktop}/ads/2025/c.png`)).toBe('allow_run');
      expect(permissionPushes()).toHaveLength(1);

      // A sibling folder, a prefix look-alike, and an intrinsic-secret read
      // (no folderRead) each still ask.
      const sibling = read(`${desktop}/finance/d.png`);
      const lookalike = read(`${desktop}/ads-old/e.png`);
      const secret = ask({ command: '', operation: 'read_file', subject: `${desktop}/ads/.env`, reasons: ['sensitive_path'] });
      expect(permissionPushes()).toHaveLength(4);
      for (const push of permissionPushes().slice(1)) bp.respond(push.payload.request_id, 'deny');
      expect(await sibling).toBe('deny');
      expect(await lookalike).toBe('deny');
      expect(await secret).toBe('deny');
    });

    it('follows the real path, so a link inside the folder cannot carry the grant out', async () => {
      const first = read(`${desktop}/ads/a.png`);
      bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
      await first;
      const link = read(`${desktop}/ads/link.png`, {
        folderRead: { folder: `${desktop}/ads`, realFolder: `${desktop}/ads`, realPath: '/Users/test/Documents/private/x.png' },
      });
      expect(permissionPushes()).toHaveLength(2);
      bp.respond(permissionPushes()[1].payload.request_id, 'deny');
      expect(await link).toBe('deny');
    });

    it('grants nothing for allow_once, and does not widen into the sensitive_path category', async () => {
      const once = read(`${desktop}/ads/a.png`);
      bp.respond(permissionPushes()[0].payload.request_id, 'allow_once');
      expect(await once).toBe('allow_once');
      const again = read(`${desktop}/ads/b.png`);
      expect(permissionPushes()).toHaveLength(2);
      bp.respond(permissionPushes()[1].payload.request_id, 'allow_run');
      await again;

      const keyRead = ask({ command: '', operation: 'read_file', subject: '/Users/test/.ssh/id_ed25519', reasons: ['sensitive_path'] });
      expect(permissionPushes()).toHaveLength(3);
      expect(permissionPushes()[2].payload.read_folder).toBeUndefined();
      bp.respond(permissionPushes()[2].payload.request_id, 'deny');
      expect(await keyRead).toBe('deny');
    });

    it('settles queued reads inside the granted folder and stays within actor, conversation and account', async () => {
      const first = read(`${desktop}/ads/a.png`);
      const queuedInside = read(`${desktop}/ads/b.png`);
      const otherAgent = read(`${desktop}/ads/c.png`, { agentId: 'a2' });
      bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
      expect(await first).toBe('allow_run');
      expect(await queuedInside).toBe('allow_run');
      let otherSettled = false;
      otherAgent.then(() => { otherSettled = true; });
      await Promise.resolve();
      expect(otherSettled).toBe(false);
      bp.respond(permissionPushes()[2].payload.request_id, 'deny');
      expect(await otherAgent).toBe('deny');

      const otherConversation = read(`${desktop}/ads/d.png`, { cid: 'c2' });
      expect(permissionPushes()).toHaveLength(4);
      bp.respond(permissionPushes()[3].payload.request_id, 'deny');
      expect(await otherConversation).toBe('deny');

      bp.cancelForCid('c1');
      const afterCancel = read(`${desktop}/ads/e.png`);
      expect(permissionPushes()).toHaveLength(5);
      bp.respond(permissionPushes()[4].payload.request_id, 'deny');
      expect(await afterCancel).toBe('deny');
    });
  });

  it('cancelForCid clears task grants', async () => {
    const first = ask({ reasons: ['network_egress'] });
    bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
    expect(await first).toBe('allow_run');

    bp.cancelForCid('c1');
    const afterCancel = ask({ reasons: ['network_egress'] });
    expect(permissionPushes()).toHaveLength(2);
    bp.respond(permissionPushes()[1].payload.request_id, 'deny');
    expect(await afterCancel).toBe('deny');
  });

  it('does not share task grants with another agent or conversation', async () => {
    const first = ask({ reasons: ['network_egress'] });
    bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
    expect(await first).toBe('allow_run');

    const otherAgent = ask({ agentId: 'a2', reasons: ['network_egress'] });
    const otherConversation = ask({ cid: 'c2', reasons: ['network_egress'] });
    expect(permissionPushes()).toHaveLength(3);
    bp.respond(permissionPushes()[1].payload.request_id, 'deny');
    bp.respond(permissionPushes()[2].payload.request_id, 'deny');
    expect(await otherAgent).toBe('deny');
    expect(await otherConversation).toBe('deny');
  });

  it('cancelForCid leaves another conversation pending', async () => {
    const p1 = ask({ cid: 'c1' });
    const p2 = ask({ cid: 'c2' });
    let secondSettled = false;
    p2.then(() => { secondSettled = true; });

    bp.cancelForCid('c1');
    expect(await p1).toBe('deny');
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    bp.respond(pushed[1].payload.request_id, 'allow_once');
    expect(await p2).toBe('allow_once');
  });

  it('cancelForUid denies only that account and permits a fresh request afterward', async () => {
    const pendingU1 = ask({ uid: 'u1', cid: 'c-pending' });
    const pendingU2 = ask({ uid: 'u2', cid: 'c-other' });
    let u2Settled = false;
    pendingU2.then(() => { u2Settled = true; });

    bp.cancelForUid('u1');
    expect(await pendingU1).toBe('deny');
    await Promise.resolve();
    expect(u2Settled).toBe(false);
    expect(pushed).toContainEqual(expect.objectContaining({
      channel: 'bash:permission_cancelled',
      payload: expect.objectContaining({ uid: 'u1' }),
    }));

    const afterCancel = ask({ uid: 'u1', cid: 'c-after-cancel' });
    expect(permissionPushes()).toHaveLength(3);
    bp.respond(permissionPushes()[1].payload.request_id, 'allow_once');
    expect(await pendingU2).toBe('allow_once');
    bp.respond(permissionPushes()[2].payload.request_id, 'deny');
    expect(await afterCancel).toBe('deny');
  });

  it('cancelForUid clears task grants for the previous account', async () => {
    const first = ask({ reasons: ['sensitive_path'] });
    bp.respond(permissionPushes()[0].payload.request_id, 'allow_run');
    expect(await first).toBe('allow_run');

    bp.cancelForUid('u1');
    const afterSwitch = ask({ reasons: ['sensitive_path'] });
    expect(permissionPushes()).toHaveLength(2);
    bp.respond(permissionPushes()[1].payload.request_id, 'deny');
    expect(await afterSwitch).toBe('deny');
  });

  it('does not auto-deny while waiting for user action', async () => {
    vi.useFakeTimers();
    const p = ask();
    let settled = false;
    p.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 10);
    await Promise.resolve();
    expect(settled).toBe(false);
    bp.respond(pushed[0].payload.request_id, 'deny');
    expect(await p).toBe('deny');
  });

  it('emits waiting heartbeats while the approval dialog is pending', async () => {
    vi.useFakeTimers();
    const onWaiting = vi.fn();
    const p = ask({ onWaiting });
    expect(onWaiting).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(onWaiting).toHaveBeenCalledTimes(2);
    bp.respond(pushed[0].payload.request_id, 'allow_once');
    expect(await p).toBe('allow_once');
  });

  it('contains waiting callback failures and still requires an explicit verdict', async () => {
    const p = ask({ onWaiting: () => { throw new Error('progress listener failed'); } });
    expect(pushed).toHaveLength(1);
    bp.respond(pushed[0].payload.request_id, 'deny');
    expect(await p).toBe('deny');
  });

  it('truncates an oversized command in the push payload', async () => {
    const big = 'echo ' + 'x'.repeat(2000);
    const p = ask({ command: big, reasons: ['network_egress'] });
    expect(pushed[0].payload.command.length).toBeLessThan(big.length);
    bp.respond(pushed[0].payload.request_id, 'deny');
    await p;
  });
});
