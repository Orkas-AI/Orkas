import { describe, expect, it, vi } from 'vitest';

// The probes must stay read-only and sanitized: bounded kinds, counts, and
// ids only. The fixtures deliberately plant secret-shaped values (raw 401
// reason with an api key, profile label, encrypted connector secrets) that
// must never surface in the snapshot.
const authMock = vi.hoisted(() => ({
  hasConfiguredModel: vi.fn(() => ({ configured: true })),
  getModelDiagnosticInventory: vi.fn(async () => ({ default_provider: 'deepseek', default_model: 'deepseek-chat', entry_count: 1, entries_truncated: false, entries: [{ priority: 1, provider: 'deepseek', model: 'deepseek-chat', availability: 'available', credentials_configured: true }] })),
  getConfiguredModelCooldown: vi.fn(() => ({
    profileId: 'secret-profile-label',
    cooledUntil: Date.now() + 90_000,
    kind: 'auth',
    reason: '401 invalid api key sk-live-1234567890',
  })),
  getConfiguredModelOAuthExpiredMessage: vi.fn((): string | null => null),
}));
vi.mock('../../../../src/main/features/auth', () => authMock);
const activeUserMock = vi.hoisted(() => ({
  hasActiveUser: vi.fn(() => true),
  getActiveUserId: vi.fn(() => 'u1'),
}));
vi.mock('../../../../src/main/features/users', () => activeUserMock);


const connectorsMock = vi.hoisted(() => ({
  listInstances: vi.fn(() => [
    {
      id: 'notion',
      display_name: 'Notion',
      status: { kind: 'connected', message: 'Authorization: Bearer planted-secret-token' },
      secrets_enc: 'ORKLSEC1:must-never-leak',
    },
    { id: 'custom-x', display_name: 'Internal MCP', status: { kind: 'degraded' } },
    { id: 'broken-x', display_name: 'Broken MCP', status: { kind: 'error' } },
  ]),
}));
vi.mock('../../../../src/main/features/connectors/manager', () => connectorsMock);
vi.mock('../../../../src/main/features/connectors/availability', () => ({
  isConnectorRuntimeEnabled: vi.fn((id: string) => id !== 'broken-x'),
}));
vi.mock('../../../../src/main/features/connectors/types', () => ({
  isConnectorUsable: vi.fn((status: { kind?: string } | undefined) => (
    status?.kind === 'connected' || status?.kind === 'degraded'
  )),
}));
vi.mock('../../../../src/main/features/component_enabled', () => ({
  readEnabledMap: vi.fn(() => ({ connectors: { 'custom-x': false } })),
  isConnectorEnabledFromSnapshot: vi.fn((snapshot: { connectors: Record<string, boolean> }, id: string) => (
    snapshot.connectors[id] ?? true
  )),
}));

const kbMock = vi.hoisted(() => ({
  statusSummary: vi.fn(() => ({ total: 3, ready: 2, processing: 1, pending: 0, failed: 0 })),
}));
vi.mock('../../../../src/main/features/kb_vector', () => kbMock);

const inspectMode = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/main/features/permissions', () => ({ inspectLocalExecMode: inspectMode }));

const cliMock = vi.hoisted(() => ({
  detectAll: vi.fn(async () => [
    { type: 'codex', path: '/private/bin/codex', version: '1.2.3', available: true },
    { type: 'claude', path: '/private/bin/claude', version: '0.1.0', available: false, error: 'version_too_old', errorDetail: 'private binary path' },
    { type: 'opencode', path: null, version: null, available: false, error: 'not_found' },
    { type: 'openclaw', path: '/private/bin/openclaw', version: null, available: false, error: 'version_timeout' },
    { type: 'cursor', path: '/private/bin/cursor', version: null, available: false, error: 'version_unknown' },
    { type: 'hermes', path: '/private/bin/hermes', version: null, available: true, validation: 'pending' },
  ]),
}));
vi.mock('../../../../src/main/features/local_agents/registry', () => cliMock);
const agentMock = vi.hoisted(() => ({
  listLocalCliAgentsForUser: vi.fn(async (_uid: string) => ({
    codex: { agent_id: 'private-agent-id', runtime: { custom_args: ['private-auth-argument'] } },
    opencode: { agent_id: 'private-other-agent-id' },
  })),
}));
vi.mock('../../../../src/main/features/agents', () => agentMock);

import { APP_HEALTH_DOMAINS, collectAppHealth } from '../../../../src/main/features/group_chat/app_health';

const tasksProbe = () => ({
  active_work: true,
  active_conversation_count: 3,
  other_active_conversation_count: 2,
  other_active_conversation_phases: { running: 1, waiting_approval: 1, waiting_input: 0, unknown: 0 },
  current_conversation: { processing: true, in_flight_actor_count: 1, active_turn_count: 1 },
});

describe('group_chat app_health probes', () => {
  it('isolates permission probe failures and returns only the current Orkas mode on explicit requests', async () => {
    const tasks = vi.fn(tasksProbe);
    inspectMode.mockImplementationOnce(() => { throw new Error('private details'); });
    const failed = await collectAppHealth('u1', ['permissions'], tasks);
    expect(failed.permissions).toMatchObject({ diagnostic_status: 'failed', state: 'unknown' });
    expect(JSON.stringify(failed)).not.toContain('private details');
    for (const [stored, mode] of [['workspace_approval', 'cautious'], ['all_files_approval', 'standard'], ['all_files_auto', 'trusted']]) {
      inspectMode.mockReturnValueOnce(stored);
      expect(await collectAppHealth('u1', ['permissions'], tasks)).toEqual({
        permissions: { diagnostic_status: 'succeeded', mode },
      });
    }
    expect(inspectMode).toHaveBeenCalledWith('u1');
    expect(tasks).not.toHaveBeenCalled();
  });

  it('collects a full sanitized snapshot across every domain', async () => {
    const snapshot = await collectAppHealth('u1', APP_HEALTH_DOMAINS, tasksProbe);
    expect(Object.keys(snapshot).sort()).toEqual(['connectors', 'kb', 'model', 'tasks']);

    expect(snapshot.model).toMatchObject({
      diagnostic_status: 'succeeded',
      configured: true,
      default_provider: 'deepseek',
      default_model: 'deepseek-chat',
      entry_count: 1, entries_truncated: false,
      entries: [{ priority: 1, provider: 'deepseek', model: 'deepseek-chat', availability: 'available', credentials_configured: true }],
      credential_cooldown: { kind: 'auth' },
      oauth_expired: null,
    });
    const cooldown = (snapshot.model as { credential_cooldown: { seconds_remaining: number } }).credential_cooldown;
    expect(cooldown.seconds_remaining).toBeGreaterThan(0);
    expect(cooldown.seconds_remaining).toBeLessThanOrEqual(90);

    expect(snapshot.connectors).toEqual({
      diagnostic_status: 'succeeded',
      configured_count: 3,
      connected_count: 1,
      usable_count: 1,
      items: [
        { id: 'notion', name: 'Notion', status: 'connected', enabled: true, usable: true },
        { id: 'custom-x', name: 'Internal MCP', status: 'degraded', enabled: false, usable: false },
        { id: 'broken-x', name: 'Broken MCP', status: 'error', enabled: false, usable: false },
      ],
    });
    expect(snapshot.kb).toEqual({ diagnostic_status: 'succeeded', total: 3, ready: 2, processing: 1, pending: 0, failed: 0 });
    expect(snapshot.tasks).toEqual({ diagnostic_status: 'succeeded', ...tasksProbe() });

    // Sanitization oracle: none of the planted secret material may appear.
    const text = JSON.stringify(snapshot);
    expect(text).not.toContain('sk-live-1234567890');
    expect(text).not.toContain('secret-profile-label');
    expect(text).not.toContain('ORKLSEC1');
    expect(text).not.toContain('401 invalid');
    expect(text).not.toContain('planted-secret-token');
  });

  it('discards inventory if the active account changes before the remaining model status is read', async () => {
    activeUserMock.getActiveUserId.mockReturnValueOnce('u2');
    const snapshot = await collectAppHealth('u1', ['model'], tasksProbe);
    expect(snapshot.model).toMatchObject({ diagnostic_status: 'failed', state: 'unknown' });
    expect(snapshot.model).not.toHaveProperty('entries');
  });

  it('returns only the requested domain', async () => {
    const snapshot = await collectAppHealth('u1', ['kb'], tasksProbe);
    expect(Object.keys(snapshot)).toEqual(['kb']);
  });

  it('returns only safe external Agent detection and configuration facts when explicitly requested', async () => {
    cliMock.detectAll.mockClear();
    agentMock.listLocalCliAgentsForUser.mockClear();
    await collectAppHealth('u1', APP_HEALTH_DOMAINS, tasksProbe);
    expect(cliMock.detectAll).not.toHaveBeenCalled();
    expect(agentMock.listLocalCliAgentsForUser).not.toHaveBeenCalled();

    const snapshot = await collectAppHealth('u1', ['local_agents'], tasksProbe);
    expect(Object.keys(snapshot)).toEqual(['local_agents']);
    expect(snapshot.local_agents).toEqual({ diagnostic_status: 'succeeded', items: [
      { type: 'codex', status: 'compatible', version: '1.2.3', configured: true },
      { type: 'claude', status: 'version_too_old', version: '0.1.0', configured: false },
      { type: 'opencode', status: 'not_found', version: null, configured: true },
      { type: 'openclaw', status: 'version_timeout', version: null, configured: false },
      { type: 'cursor', status: 'version_unknown', version: null, configured: false },
      { type: 'hermes', status: 'pending', version: null, configured: false },
    ] });
    expect(cliMock.detectAll).toHaveBeenCalledTimes(1);
    expect(cliMock.detectAll).toHaveBeenCalledWith({ force: true });
    expect(agentMock.listLocalCliAgentsForUser).toHaveBeenCalledWith('u1');
    expect(JSON.stringify(snapshot)).not.toContain('private');
  });

  it('keeps failed or cross-account external Agent checks unknown and allows later recovery', async () => {
    cliMock.detectAll.mockRejectedValueOnce(new Error('private executable path'));
    const failed = await collectAppHealth('u1', ['local_agents'], tasksProbe);
    expect(failed.local_agents).toMatchObject({ diagnostic_status: 'failed', state: 'unknown' });
    expect(JSON.stringify(failed)).not.toContain('private');
    agentMock.listLocalCliAgentsForUser.mockRejectedValueOnce(new Error('private Agent definition'));
    const configFailed = await collectAppHealth('u1', ['local_agents'], tasksProbe);
    expect(configFailed.local_agents).toMatchObject({ diagnostic_status: 'failed', state: 'unknown' });
    expect(configFailed.local_agents).not.toHaveProperty('items');
    activeUserMock.getActiveUserId.mockReturnValueOnce('u1').mockReturnValueOnce('u2');
    const switched = await collectAppHealth('u1', ['local_agents'], tasksProbe);
    expect(switched.local_agents).toMatchObject({ diagnostic_status: 'failed', state: 'unknown' });
    expect(switched.local_agents).not.toHaveProperty('items');
    const recovered = await collectAppHealth('u1', ['local_agents'], tasksProbe);
    expect(recovered.local_agents).toMatchObject({ diagnostic_status: 'succeeded' });
  });

  it('caps the connector item list while keeping the true connected count', async () => {
    connectorsMock.listInstances.mockReturnValueOnce(
      Array.from({ length: 25 }, (_, i) => ({
        id: `c${i}`, display_name: `C${i}`, status: { kind: 'connected' },
      })) as never,
    );
    const snapshot = await collectAppHealth('u1', ['connectors'], tasksProbe);
    const connectors = snapshot.connectors as {
      configured_count: number; connected_count: number; usable_count: number; items: unknown[];
    };
    expect(connectors.configured_count).toBe(25);
    expect(connectors.connected_count).toBe(25);
    expect(connectors.usable_count).toBe(25);
    expect(connectors.items).toHaveLength(20);
  });

  it.each([
    ['model', () => authMock.getModelDiagnosticInventory.mockRejectedValueOnce(
      new Error('model probe leaked sk-private-model'),
    )],
    ['connectors', () => connectorsMock.listInstances.mockImplementationOnce(() => {
      throw new Error('connector probe leaked ORKLSEC1:private');
    })],
    ['kb', () => kbMock.statusSummary.mockImplementationOnce(() => {
      throw new Error('/private/library/index.sqlite');
    })],
  ] as const)(
    'degrades a failing %s probe without dropping or contaminating other domains',
    async (failedDomain, armFailure) => {
      armFailure();
      const snapshot = await collectAppHealth('u1', APP_HEALTH_DOMAINS, tasksProbe);
      expect(snapshot[failedDomain]).toEqual({
        diagnostic_status: 'failed',
        state: 'unknown',
        error_code: 'diagnostic_probe_failed',
        message: 'The diagnostic check failed. The actual state of this domain and the cause of any problem are unknown.',
      });
      for (const domain of APP_HEALTH_DOMAINS) {
        if (domain !== failedDomain) expect(snapshot[domain]).toMatchObject({ diagnostic_status: 'succeeded' });
      }
      expect(snapshot.tasks).toEqual({ diagnostic_status: 'succeeded', ...tasksProbe() });
      expect(JSON.stringify(snapshot)).not.toMatch(/sk-private|ORKLSEC1|index\.sqlite/i);
      // The next independent check can recover; failure is not cached as a
      // confirmed outage, an empty collection, or a missing configuration.
      const recovered = await collectAppHealth('u1', [failedDomain], tasksProbe);
      expect(recovered[failedDomain]).toMatchObject({ diagnostic_status: 'succeeded' });
      expect(recovered[failedDomain]).not.toHaveProperty('state', 'unknown');
    },
  );

  it('isolates a failing injected task probe from model, connector, and Library status', async () => {
    const snapshot = await collectAppHealth('u1', APP_HEALTH_DOMAINS, () => {
      throw new Error('conversation content must never escape');
    });
    expect(snapshot.tasks).toMatchObject({ diagnostic_status: 'failed', state: 'unknown', error_code: 'diagnostic_probe_failed' });
    expect(snapshot.tasks).not.toHaveProperty('active_conversation_count');
    expect(snapshot.model).toMatchObject({ diagnostic_status: 'succeeded' });
    expect(snapshot.connectors).toMatchObject({ diagnostic_status: 'succeeded' });
    expect(snapshot.kb).toMatchObject({ diagnostic_status: 'succeeded' });
    expect(JSON.stringify(snapshot)).not.toContain('conversation content');
  });

  it('distinguishes a completed diagnostic from an unhealthy or empty domain', async () => {
    authMock.hasConfiguredModel.mockReturnValueOnce({ configured: false });
    connectorsMock.listInstances.mockReturnValueOnce([]);
    const snapshot = await collectAppHealth('u1', APP_HEALTH_DOMAINS, () => ({
      active_work: false,
      active_conversation_count: 0,
      other_active_conversation_count: 0,
      other_active_conversation_phases: { running: 0, waiting_approval: 0, waiting_input: 0, unknown: 0 },
      current_conversation: { processing: false, in_flight_actor_count: 0, active_turn_count: 0 },
    }));
    expect(snapshot.model).toMatchObject({ diagnostic_status: 'succeeded', configured: false, credential_cooldown: { kind: 'auth' } });
    expect(snapshot.connectors).toMatchObject({ diagnostic_status: 'succeeded', configured_count: 0, items: [] });
    expect(snapshot.tasks).toMatchObject({ diagnostic_status: 'succeeded', active_conversation_count: 0 });
  });

  it('reports every failed domain as unknown without inventing healthy or empty facts', async () => {
    authMock.getModelDiagnosticInventory.mockRejectedValueOnce(new Error('private model failure'));
    connectorsMock.listInstances.mockImplementationOnce(() => { throw new Error('private connector failure'); });
    kbMock.statusSummary.mockImplementationOnce(() => { throw new Error('private Library failure'); });
    const snapshot = await collectAppHealth('u1', APP_HEALTH_DOMAINS, () => { throw new Error('private task failure'); });
    for (const domain of APP_HEALTH_DOMAINS) {
      expect(snapshot[domain]).toMatchObject({ diagnostic_status: 'failed', state: 'unknown' });
      expect(snapshot[domain]).not.toHaveProperty('unavailable');
    }
    expect(JSON.stringify(snapshot)).not.toMatch(/private|configured_count|configured"|active_conversation_count|"total"/);
  });
});
