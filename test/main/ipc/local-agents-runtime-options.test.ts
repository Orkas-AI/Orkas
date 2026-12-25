import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  agent: null as any,
  entries: [] as any[],
  projectDir: null as any,
  detectAll: vi.fn(),
  resolveCli: vi.fn(),
  additional: vi.fn(),
  getAgent: vi.fn(),
  getProjectDir: vi.fn(),
  getRuntimeOptions: vi.fn(),
  getResolvedModel: vi.fn(),
  getAccountUsage: vi.fn(),
}));

vi.mock('../../../src/main/features/agents', () => ({
  isValidAgentId: (id: unknown) => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id),
  getAgent: (...args: unknown[]) => mocks.getAgent(...args),
  getAgentCliProjectDirInfo: (...args: unknown[]) => mocks.getProjectDir(...args),
  getAgentCliResolvedModelInfo: (...args: unknown[]) => mocks.getResolvedModel(...args),
}));

vi.mock('../../../src/main/features/local_agents/registry', () => ({
  LOCAL_CLI_TYPES: ['claude', 'codex', 'openclaw', 'opencode', 'hermes'],
  detectAll: (...args: unknown[]) => mocks.detectAll(...args),
  resolveCli: (...args: unknown[]) => mocks.resolveCli(...args),
  findAdditionalInstalled: (...args: unknown[]) => mocks.additional(...args),
  detectOne: vi.fn(),
  findAllInstalled: vi.fn(),
  invalidateCache: vi.fn(),
  localCliSupportsPermissionPolicy: (_cli: unknown, policy: unknown) => (
    policy === 'inherit' || policy === 'ask' || policy === 'full_access'
  ),
}));

vi.mock('../../../src/main/features/local_agents/runtime_options', () => ({
  getLocalCliRuntimeOptions: (...args: unknown[]) => mocks.getRuntimeOptions(...args),
}));
vi.mock('../../../src/main/features/local_agents/account_usage', () => ({
  getLocalCliAccountUsage: (...args: unknown[]) => mocks.getAccountUsage(...args),
}));

import { invokeHandlers } from '../../../src/main/ipc/local_agents';

type RuntimeOptionsHandler = (
  payload: Record<string, unknown>,
  ctx: { userId: string },
) => Promise<any>;

const handler = invokeHandlers['localAgents.runtimeOptions'] as RuntimeOptionsHandler;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.agent = null;
  mocks.entries = [];
  mocks.projectDir = null;
  mocks.detectAll.mockImplementation(async () => mocks.entries);
  mocks.resolveCli.mockImplementation(async type => mocks.entries.find(entry => entry.type === type));
  mocks.getAgent.mockImplementation(async () => mocks.agent);
  mocks.getProjectDir.mockImplementation(async () => mocks.projectDir);
  mocks.getResolvedModel.mockReturnValue(null);
  mocks.getRuntimeOptions.mockResolvedValue({
    cli: 'codex',
    status: 'ready',
    default_model: 'gpt-default',
  });
});

describe('ipc/localAgents.runtimeOptions', () => {
  it('deduplicates requested CLI types and rejects arbitrary search paths', async () => {
    const list = invokeHandlers['localAgents.list'];
    mocks.additional.mockResolvedValue([]);
    await expect(list({ validate: false, additional: ['codex', 'codex'] })).resolves.toEqual({ entries: [] });
    expect(mocks.additional).toHaveBeenCalledWith(['codex']);
    await expect(list({ validate: false, additional: ['/tmp/bin'] })).rejects.toThrow('invalid additional');
    expect(mocks.additional).toHaveBeenCalledTimes(1);
  });
  it('scopes allowance queries to the selected Agent and caller account', async () => {
    const usageHandler = invokeHandlers['localAgents.accountUsage'] as RuntimeOptionsHandler;
    await expect(usageHandler({ agent_id: '../bad' }, { userId: 'u1' })).rejects.toThrow('invalid agent_id');
    mocks.agent = { agent_id: 'agent_1', runtime: { kind: 'cli', cli: 'codex' } };
    mocks.entries = [{ type: 'codex', path: '/trusted/codex', available: true }];
    mocks.projectDir = { effective_path: '/trusted/project' };
    mocks.getAccountUsage.mockResolvedValue({ status: 'unavailable', windows: [] });
    await usageHandler({ agent_id: 'agent_1', path: '/untrusted', cwd: '/untrusted', force: true }, { userId: 'u1' });
    expect(mocks.resolveCli).toHaveBeenCalledWith('codex');
    expect(mocks.detectAll).not.toHaveBeenCalled();
    expect(mocks.getAccountUsage).toHaveBeenCalledWith('u1', mocks.entries[0], '/trusted/project', { force: true, customArgs: [] });
  });
  it('rejects malformed ids before discovery or Agent lookup', async () => {
    await expect(handler({ agent_id: '../agent' }, { userId: 'u1' }))
      .rejects.toThrow('invalid agent_id');
    await expect(handler({ agent_id: 42 }, { userId: 'u1' }))
      .rejects.toThrow('invalid agent_id');
    expect(mocks.getAgent).not.toHaveBeenCalled();
    expect(mocks.detectAll).not.toHaveBeenCalled();
  });

  it('rejects missing and non-CLI Agents without probing local executables', async () => {
    mocks.agent = null;
    await expect(handler({ agent_id: 'missing' }, { userId: 'u1' }))
      .rejects.toThrow('agent not found');

    mocks.agent = { agent_id: 'ordinary', runtime: { kind: 'in_process' } };
    await expect(handler({ agent_id: 'ordinary' }, { userId: 'u1' }))
      .rejects.toThrow('not backed by a supported CLI');

    mocks.agent = { agent_id: 'unknown_cli', runtime: { kind: 'cli', cli: 'unknown' } };
    await expect(handler({ agent_id: 'unknown_cli' }, { userId: 'u1' }))
      .rejects.toThrow('not backed by a supported CLI');
    expect(mocks.detectAll).not.toHaveBeenCalled();
    expect(mocks.getRuntimeOptions).not.toHaveBeenCalled();
  });

  it('derives the CLI and cwd from the Agent instead of renderer-supplied values', async () => {
    const trustedEntry = {
      type: 'codex',
      path: '/trusted/bin/codex',
      version: '99.0.0',
      available: true,
    };
    const customArgs = ['-c', 'model="gpt-configured"'];
    mocks.agent = { agent_id: 'agent_1', runtime: { kind: 'cli', cli: 'codex', custom_args: customArgs } };
    mocks.entries = [trustedEntry];
    mocks.projectDir = { effective_path: '/trusted/project' };
    mocks.getResolvedModel.mockReturnValue({
      cli: 'codex',
      requested_model: 'gpt-default',
      resolved_model: 'gpt-default',
      updated_at: '2026-08-04T00:00:00.000Z',
    });

    await expect(handler({
      agent_id: 'agent_1',
      force: true,
      cli: 'hermes',
      cwd: '/attacker/project',
      path: '/attacker/bin',
      custom_args: ['-c', 'model="attacker-model"'],
    }, { userId: 'u1' })).resolves.toEqual({
      options: {
        cli: 'codex',
        status: 'ready',
        default_model: 'gpt-default',
        last_resolved_model: {
          cli: 'codex',
          requested_model: 'gpt-default',
          resolved_model: 'gpt-default',
          updated_at: '2026-08-04T00:00:00.000Z',
        },
      },
    });

    expect(mocks.getAgent).toHaveBeenCalledWith('agent_1');
    expect(mocks.getProjectDir).toHaveBeenCalledWith('u1', 'agent_1');
    expect(mocks.getResolvedModel).toHaveBeenCalledWith('u1', 'agent_1');
    expect(mocks.resolveCli).toHaveBeenCalledWith('codex');
    expect(mocks.detectAll).not.toHaveBeenCalled();
    expect(mocks.getRuntimeOptions).toHaveBeenCalledWith(
      trustedEntry,
      '/trusted/project',
      { force: true, customArgs },
    );
  });

  it('does not expose an observation recorded for another CLI', async () => {
    mocks.agent = { agent_id: 'agent_1', runtime: { kind: 'cli', cli: 'codex' } };
    mocks.entries = [{ type: 'codex', path: '/trusted/codex', available: true }];
    mocks.getResolvedModel.mockReturnValue({
      cli: 'claude',
      requested_model: 'sonnet',
      resolved_model: 'claude-sonnet-4-6',
      updated_at: '2026-08-04T00:00:00.000Z',
    });

    const result = await handler({ agent_id: 'agent_1' }, { userId: 'u1' });
    expect(result.options).not.toHaveProperty('last_resolved_model');
  });

  it('fails closed when the bound CLI is absent from the canonical registry result', async () => {
    mocks.agent = { agent_id: 'agent_2', runtime: { kind: 'cli', cli: 'codex' } };
    mocks.entries = [{ type: 'claude', path: '/trusted/claude', available: true }];
    mocks.projectDir = { effective_path: '/trusted/project' };

    await expect(handler({ agent_id: 'agent_2' }, { userId: 'u1' }))
      .rejects.toThrow('CLI entry not found');
    expect(mocks.getRuntimeOptions).not.toHaveBeenCalled();
  });
});
