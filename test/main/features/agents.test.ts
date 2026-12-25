import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

// vi.resetModules() creates a fresh agents module per case. A real electron-log
// transport would leave every prior temp workspace file open until the worker
// exits, which is both unrepresentative and invalidates Windows IO handles when
// afterEach removes that workspace.
// Loggers are cached by module name so a test can assert what a module logged
// (clear the spy first — instances survive vi.resetModules on purpose).
const loggerSpies = vi.hoisted(() => ({
  byName: new Map<string, { debug: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> }>(),
}));
vi.mock('../../../src/main/logger', () => ({
  createLogger: (name: string) => {
    const existing = loggerSpies.byName.get(name);
    if (existing) return existing;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    loggerSpies.byName.set(name, logger);
    return logger;
  },
}));

// Swap the LLM stream impl per test — mirrors chats.test.ts pattern so
// streamSendToAgentEditChat tests can feed synthetic final events.
const streamImpl: { current: null | ((opts: any) => AsyncGenerator<any, void, unknown>) } = { current: null };
vi.mock('../../../src/main/model/client', () => ({
  streamChatWithModel: (opts: any) => {
    if (streamImpl.current) return streamImpl.current(opts);
    // Default: yield nothing so non-stream tests that still touch this
    // module (rare) don't blow up on require. Most agents.test.ts tests
    // never hit this mock.
    return (async function* () { /* empty */ })();
  },
  chatWithModel: vi.fn(async () => ({ ok: true, text: 'ok', error: '', aborted: false })),
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-agents-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  try {
    const reports = await import('../../../src/main/quality/report');
    await reports.drainReportWrites();
  } finally {
    process.env.ORKAS_WORKSPACE_ROOT = prevWs;
    streamImpl.current = null;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function loadAgents() {
  return import('../../../src/main/features/agents');
}

async function agentDiagnosticText(): Promise<string> {
  const { redact } = await vi.importActual<typeof import('../../../src/main/logger')>(
    '../../../src/main/logger',
  );
  const logger = loggerSpies.byName.get('agents')!;
  return JSON.stringify(
    Object.values(logger).flatMap((spy) => spy.mock.calls).map((call) => call.map((value) => redact(value))),
    (_key, value) => value instanceof Error
      ? { name: value.name, message: value.message, stack: value.stack }
      : value,
  );
}

describe('agents › diagnostic privacy', () => {
  beforeEach(async () => {
    await loadAgents();
    Object.values(loggerSpies.byName.get('agents')!).forEach((spy) => spy.mockClear());
  });

  it('keeps authored names private while creating and updating the persisted Agent', async () => {
    const a = await loadAgents();
    const agent = await a.createCustomAgent({ name: 'MergerDesk', description: 'Private diligence' });
    expect(agent?.name).toBe('MergerDesk');
    const updated = await a.updateCustomAgent(agent!.agent_id, { name: 'PrivateOps' });
    expect(updated?.name).toBe('PrivateOps');
    expect(JSON.parse(fs.readFileSync(path.join(customAgentsDir(), agent!.agent_id, 'agent.json'), 'utf8')).name)
      .toBe('PrivateOps');
    expect(loggerSpies.byName.get('agents')!.info).toHaveBeenCalled();
    const logged = await agentDiagnosticText();
    expect(logged).not.toContain('MergerDesk');
    expect(logged).not.toContain('PrivateOps');
  });

  it('keeps rejected input values private without changing field recovery', async () => {
    const a = await loadAgents();
    const privateValue = 'Confidential acquisition terms';
    const inputs = a.validateAgentInputs([
      { id: privateValue, type: 'text', default: '' },
      { id: 'bad_type', type: privateValue },
      { id: 'approved', type: 'boolean', default: privateValue },
      { id: 'region', type: 'select', default: privateValue, options: [{ value: 'all', label: 'All' }] },
    ]);
    expect(inputs.map(({ id, default: value }) => ({ id, value })))
      .toEqual([{ id: 'approved', value: false }, { id: 'region', value: 'all' }]);
    expect(loggerSpies.byName.get('agents')!.warn).toHaveBeenCalled();
    expect(await agentDiagnosticText()).not.toContain(privateValue);
  });

  it.each(['profile', 'knowhow', 'standards', 'inputs'])(
    'keeps malformed %s content private while retaining other field updates', async (tag) => {
      const a = await loadAgents();
      const privateValue = 'PrivateBudget';
      const parsed = a.extractAgentFieldBlocks(
        `<agent><name>KeptName</name><${tag}>[${privateValue}]</${tag}></agent>`,
      );
      expect(parsed.blocks).toEqual([{ name: 'KeptName' }]);
      expect(loggerSpies.byName.get('agents')!.warn).toHaveBeenCalled();
      expect(await agentDiagnosticText()).not.toContain(privateValue);
    },
  );

  it('keeps unreadable install metadata private while leaving the Agent available', async () => {
    writePlatformAgent('installed');
    fs.writeFileSync(path.join(builtinAgentsDir(), 'installed', '_install.json'), '[PrivateInstallData]');
    const a = await loadAgents();
    expect((await a.getAgent('installed'))?.name).toBe('installed');
    expect(loggerSpies.byName.get('agents')!.warn).toHaveBeenCalled();
    const logged = await agentDiagnosticText();
    expect(logged).not.toContain('PrivateInstallData');
    expect(logged).not.toContain(tmpDir);
  });

  it('keeps a provider exception private in logs while preserving edit failure recovery', async () => {
    writeCustomAgent('abc', { name: 'DraftAgent', workflow: 'Retained workflow' });
    const privateValue = 'Private provider request excerpt';
    streamImpl.current = async function* () {
      yield { type: 'delta', text: 'Partial reply' };
      throw new Error(privateValue);
    };
    const a = await loadAgents();
    const events = [];
    for await (const event of a.streamSendToAgentEditChat(TEST_UID, 'abc', 'Edit the draft')) events.push(event);
    expect(events).toContainEqual({ type: 'error', text: expect.any(String) });
    const messages = await a.getAgentChatMessages(TEST_UID, 'abc');
    expect(messages.at(-1)?.content).toContain('Partial reply');
    expect(messages.at(-1)?.content).toContain('Model response failed');
    expect((await a.getAgent('abc'))?.workflow).toBe('Retained workflow');
    expect(loggerSpies.byName.get('agents')!.error).toHaveBeenCalled();
    expect(await agentDiagnosticText()).not.toContain(privateValue);
  });
});

async function failNextBlockingAgentChat(text: string, error: string, aborted = false): Promise<void> {
  const client = await import('../../../src/main/model/client');
  vi.mocked(client.chatWithModel).mockResolvedValueOnce({
    ok: false,
    text,
    error,
    aborted,
  });
}

// New layout: custom agents live under <uid>/cloud/agents (no more shared/
// prefix, no more custom/ subdir — the loader distinguishes builtin vs
// custom by source root).
function customAgentsDir(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'agents');
}

// Platform (marketplace-installed) agents live under <uid>/local/marketplace/agents/.
function builtinAgentsDir(): string {
  return path.join(tmpDir, TEST_UID, 'local', 'marketplace', 'agents');
}

function writeCustomAgent(agentId: string, fields: Partial<Record<string, any>> = {}): void {
  // Agent directory shape: `agents/<aid>/agent.json` (see docs/plans/agent-as-directory.md).
  const dir = path.join(customAgentsDir(), agentId);
  fs.mkdirSync(dir, { recursive: true });
  const data: Record<string, any> = {
    agent_id: agentId,
    name: fields.name ?? agentId,
    description: fields.description ?? 'Test agent',
    category: fields.category ?? 'general',
    workflow: fields.workflow ?? '',
    created_at: '2026-04-18T10:00:00',
    updated_at: '2026-04-18T10:00:00',
  };
  if ('description_zh' in fields) data.description_zh = fields.description_zh;
  if ('description_en' in fields) data.description_en = fields.description_en;
  if ('skill_list' in fields) data.skill_list = fields.skill_list;
  if ('tool_list' in fields) data.tool_list = fields.tool_list;
  if ('runtime' in fields) data.runtime = fields.runtime;
  if ('knowhow' in fields) data.knowhow = fields.knowhow;
  if ('standards' in fields) data.standards = fields.standards;
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify(data));
}

function writePlatformAgent(agentId: string, fields: Partial<Record<string, any>> = {}): void {
  const dir = path.join(builtinAgentsDir(), agentId);
  fs.mkdirSync(dir, { recursive: true });
  const data: Record<string, any> = {
    agent_id: agentId,
    name: fields.name ?? agentId,
    description: fields.description ?? 'Platform agent',
    category: fields.category ?? 'general',
    workflow: fields.workflow ?? '',
    created_at: '2026-04-18T10:00:00',
    updated_at: '2026-04-18T10:00:00',
  };
  if ('runtime' in fields) data.runtime = fields.runtime;
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify(data));
}

function customSkillsDir(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'skills');
}

function writeSkillOnDisk(id: string, name = id): void {
  const dir = path.join(customSkillsDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  const lines = ['---', `name: ${name}`, `description: test skill ${name}`, '---', '', 'body'];
  fs.writeFileSync(path.join(dir, 'SKILL.md'), lines.join('\n'));
}

function packagesDir(): string {
  return path.join(tmpDir, TEST_UID, 'local', 'packages');
}

function writeExternalPackageSkill(pkgName: string, skillId: string): string {
  const root = path.join(packagesDir(), pkgName, 'skills');
  const skillDir = path.join(root, skillId);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
    '---',
    `name: ${skillId}`,
    `description: external skill ${skillId}`,
    '---',
    '',
    'body',
  ].join('\n'));
  fs.mkdirSync(packagesDir(), { recursive: true });
  fs.writeFileSync(path.join(packagesDir(), '_registry.json'), JSON.stringify({
    version: 1,
    packages: [{
      name: pkgName,
      kind: 'skill',
      skill_roots: ['skills'],
      bin_entries: [],
      enabled: true,
    }],
  }));
  return root;
}

describe('agents › normalizeAgent', () => {
  it('reads a legacy backlog dependency without rewriting it and saves the canonical to-do group on explicit edits', async () => {
    const a = await loadAgents();
    writeCustomAgent('abc', { name: 'LegacyBacklog', tool_list: ['management.projects'] });
    const file = path.join(customAgentsDir(), 'abc', 'agent.json');
    const before = fs.readFileSync(file, 'utf8');
    expect((await a.getAgent('abc'))?.tool_list).toEqual(['management.todos']);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    const updated = await a.updateCustomAgent('abc', { tool_list: ['management.projects', 'management.todos'] });
    expect(updated?.tool_list).toEqual(['management.todos']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).tool_list).toEqual(['management.todos']);
    expect((await a.getAgent('abc'))?.tool_list).toEqual(['management.todos']);
  });

  it('returns null for missing agent_id', async () => {
    const a = await loadAgents();
    expect(a.normalizeAgent({}, 'custom')).toBeNull();
    expect(a.normalizeAgent(null as any, 'custom')).toBeNull();
  });

  it('coerces non-string fields to empty', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({ agent_id: 'x', name: 42 as any }, 'custom');
    expect(norm?.name).toBe('');
    expect(norm?.description_zh).toBe('');
    expect(norm?.description_en).toBe('');
    expect(norm?.workflow).toBe('');
  });

  it('preserves string fields and source', async () => {
    const a = await loadAgents();
    // Legacy `description` (English) migrates to `description_en`; pure
    // descripion_zh / description_en inputs route through directly.
    const norm = a.normalizeAgent({
      agent_id: 'x', name: 'N', description: 'D', workflow: 'W',
      created_at: 't1', updated_at: 't2',
    }, 'marketplace');
    expect(norm).toEqual({
      agent_id: 'x', name: 'N',
      description_zh: '', description_en: 'D',
      workflow: 'W',
      source: 'marketplace', created_at: 't1', updated_at: 't2',
      category: '',
      // computed-at-load default; overridden by listAgents/getAgent at the boundary
      enabled: true,
    });
    // skill_list omitted from raw → not set on norm (undefined sentinel,
    // NOT []); kept as absent dependency metadata.
    expect('skill_list' in (norm as any)).toBe(false);
  });

  it('preserves skill_list when present as string array', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({
      agent_id: 'x', name: 'N',
      skill_list: ['translate', 'summarize'],
    }, 'custom');
    expect(norm?.skill_list).toEqual(['translate', 'summarize']);
  });

  it('treats skill_list = [] as explicit zero skills (kept, not coerced to undefined)', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({ agent_id: 'x', name: 'N', skill_list: [] }, 'custom');
    expect(norm?.skill_list).toEqual([]);
  });

  it('filters non-string and non-safeId entries from skill_list', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({
      agent_id: 'x', name: 'N',
      skill_list: ['ok-one', 42, null, '', '../evil', 'also_ok'],
    } as any, 'custom');
    expect(norm?.skill_list).toEqual(['ok-one', 'also_ok']);
  });

  it('loads legacy delivery metadata without activating text correction', async () => {
    const a = await loadAgents();
    const raw = { agent_id: 'x', name: 'N', workflow: 'Deliver the requested draft.',
      delivery_checks: ['content-delivery'], tool_list: ['web'] };
    const norm = a.normalizeAgent(raw as any, 'custom');
    expect(norm).toMatchObject({ agent_id: 'x', workflow: raw.workflow, tool_list: ['web'] });
    expect(norm).not.toHaveProperty('delivery_checks');
    expect(raw.delivery_checks).toEqual(['content-delivery']);
  });

  it('loads an old Agent definition without exposing its retired connector field', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({
      agent_id: 'x', name: 'N',
      enabled_connectors: [' github ', '', '../evil', 42, 'notion'],
    } as any, 'custom');
    expect(norm).not.toHaveProperty('enabled_connectors');
  });

  it('normalizes rich profile fields and design aliases', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({
      agent_id: 'x',
      name: 'Video',
      skill_list: ['canonical-skill'],
      role: '短视频 · 产品片',
      profile: {
        skills: [{ title: 'legacy-profile-skill' }],
        knowhow: [
          { title: 'Legacy embedded knowhow', description: 'Should lose to the top-level field.' },
        ],
      },
      knowhow: ['Task framing'],
      standards: ['Traceable output'],
      skills: [{ title: 'legacy-top-level-skill' }],
      flow: [
        { n: '读脚本', d: '确认平台、时长与风格', tool: 'docs' },
        { n: '写分镜', d: '输出镜头表' },
      ],
      memory: [
        { t: '品牌调性', d: '简洁、克制' },
        { t: '旧反馈', d: '已忘记', kept: false },
      ],
      doYes: ['短视频'],
      doNo: ['真人实拍'],
    } as any, 'custom');

    expect(norm?.profile?.role).toBe('短视频 · 产品片');
    expect(norm?.profile?.knowhow).toEqual(['Task framing']);
    expect(norm?.profile?.standards).toEqual(['Traceable output']);
    expect('workflow' in ((norm?.profile || {}) as any)).toBe(false);
    expect('memory' in ((norm?.profile || {}) as any)).toBe(false);
    expect(norm?.profile?.scope).toEqual({ accepts: ['短视频'], rejects: ['真人实拍'] });
    expect(norm?.skill_list).toEqual(['canonical-skill']);
    expect('skills' in ((norm?.profile || {}) as any)).toBe(false);
  });

  // interactive is read by `groupChat.listMembers` to drive the input-box
  // auto-target; the renderer treats undefined as false. Tolerant string
  // coercion exists because LLMs sometimes emit `"true"` / `"false"` instead
  // of the JSON literal — anything else must round-trip to undefined so
  // a corrupt value can't silently flip the flag.
  it('preserves boolean interactive verbatim', async () => {
    const a = await loadAgents();
    expect(a.normalizeAgent({ agent_id: 'x', interactive: true }, 'custom')?.interactive).toBe(true);
    expect(a.normalizeAgent({ agent_id: 'x', interactive: false }, 'custom')?.interactive).toBe(false);
  });

  it('coerces "true"/"false" string interactive to boolean', async () => {
    const a = await loadAgents();
    expect(a.normalizeAgent({ agent_id: 'x', interactive: 'true' }, 'custom')?.interactive).toBe(true);
    expect(a.normalizeAgent({ agent_id: 'x', interactive: 'false' }, 'custom')?.interactive).toBe(false);
  });

  it('leaves interactive undefined when raw value is missing or malformed', async () => {
    const a = await loadAgents();
    expect('interactive' in (a.normalizeAgent({ agent_id: 'x' }, 'custom') as any)).toBe(false);
    for (const bad of [1, 0, 'yes', null, {}, [] as any]) {
      const norm = a.normalizeAgent({ agent_id: 'x', interactive: bad as any }, 'custom');
      expect('interactive' in (norm as any)).toBe(false);
    }
  });

  it('leaves skill_list undefined when raw field is not an array', async () => {
    const a = await loadAgents();
    for (const bad of ['str', 123, { a: 1 }, null]) {
      const norm = a.normalizeAgent({ agent_id: 'x', name: 'N', skill_list: bad } as any, 'custom');
      expect(norm).toBeTruthy();
      expect('skill_list' in (norm as any)).toBe(false);
    }
  });

  it('keeps supported per-Agent CLI overrides while ignoring the removed legacy model field', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({
      agent_id: 'x', name: 'N',
      runtime: {
        kind: 'cli', cli: 'claude',
        model: 'stale-legacy-model',
        model_override: 'claude-opus-4-7',
        thinking_level: 'high',
        permission_policy: 'full_access',
        custom_args: ['--debug'],
      },
    } as any, 'custom');
    expect(norm?.runtime).toEqual({
      kind: 'cli', cli: 'claude',
      model_override: 'claude-opus-4-7',
      thinking_level: 'high',
      permission_policy: 'full_access',
      custom_args: ['--debug'],
    });
    expect(a.isCliAgent(norm)).toBe(true);
  });

  it('repairs an existing OpenCode input schema in the read view only', async () => {
    const a = await loadAgents();
    const raw = {
      agent_id: 'legacy-opencode',
      name: 'Legacy OpenCode',
      runtime: { kind: 'cli', cli: 'opencode' },
      inputs: [
        { id: 'task_note', label: 'Task note', type: 'text', default: '' },
      ],
    } as any;
    const before = JSON.stringify(raw);

    const norm = a.normalizeAgent(raw, 'custom');

    expect(norm?.inputs).toEqual([
      expect.objectContaining({
        id: 'project_dir',
        type: 'directory',
        required: true,
        default: '',
      }),
      { id: 'task_note', label: 'Task note', type: 'text', default: '' },
    ]);
    expect(JSON.stringify(raw)).toBe(before);
  });

  it('drops unsafe CLI runtime override values instead of persisting control text', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({
      agent_id: 'x', name: 'N',
      runtime: { kind: 'cli', cli: 'claude', model_override: 'safe\n--flag', thinking_level: 'x'.repeat(201) },
    } as any, 'custom');
    expect(norm?.runtime).toEqual({ kind: 'cli', cli: 'claude' });
  });

  it.each([
    { cli: 'claude', policy: 'ask', expected: 'ask' },
    { cli: 'claude', policy: 'full_access', expected: 'full_access' },
    { cli: 'codex', policy: 'ask', expected: 'ask' },
    { cli: 'codex', policy: 'full_access', expected: 'full_access' },
    { cli: 'opencode', policy: 'full_access', expected: undefined },
    { cli: 'opencode', policy: 'ask', expected: undefined },
    { cli: 'hermes', policy: 'ask', expected: 'ask' },
    { cli: 'hermes', policy: 'full_access', expected: 'full_access' },
    { cli: 'openclaw', policy: 'ask', expected: undefined },
    { cli: 'openclaw', policy: 'full_access', expected: undefined },
    { cli: 'codex', policy: 'inherit', expected: undefined },
    { cli: 'codex', policy: 'always', expected: undefined },
  ])('normalizes $cli permission policy $policy to $expected', async ({ cli, policy, expected }) => {
    const a = await loadAgents();
    const runtime = a.normalizeAgent({
      agent_id: `${cli}-agent`,
      runtime: { kind: 'cli', cli, permission_policy: policy },
    } as any, 'custom')?.runtime;

    expect(runtime).toEqual({
      kind: 'cli', cli,
      ...(expected ? { permission_policy: expected } : {}),
    });
  });

  it('drops malformed runtime entries (no field set)', async () => {
    const a = await loadAgents();
    for (const bad of [
      null,
      'cli',
      { kind: 'wat' },
      { kind: 'cli' },          // missing cli name
      { kind: 'cli', cli: '' }, // empty cli name
    ]) {
      const norm = a.normalizeAgent({ agent_id: 'x', name: 'N', runtime: bad } as any, 'custom');
      expect(norm).toBeTruthy();
      expect('runtime' in (norm as any)).toBe(false);
      expect(a.isCliAgent(norm)).toBe(false);
    }
  });

  it('normalizes in_process runtime but does not flag as CLI', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({
      agent_id: 'x', name: 'N',
      runtime: { kind: 'in_process' },
    } as any, 'custom');
    expect(norm?.runtime).toEqual({ kind: 'in_process' });
    expect(a.isCliAgent(norm)).toBe(false);
  });

  it('drops non-string custom_args entries', async () => {
    const a = await loadAgents();
    const norm = a.normalizeAgent({
      agent_id: 'x', name: 'N',
      runtime: { kind: 'cli', cli: 'claude', custom_args: ['--ok', 42, null, '--other'] as any },
    } as any, 'custom');
    expect(norm?.runtime).toEqual({
      kind: 'cli', cli: 'claude', custom_args: ['--ok', '--other'],
    });
  });

  it('keeps category and only recognized output_format values', async () => {
    const a = await loadAgents();
    expect(a.normalizeAgent({
      agent_id: 'x',
      category: 'data',
      output_format: 'text',
    }, 'custom')).toMatchObject({ category: 'data', output_format: 'text' });

    expect(a.normalizeAgent({
      agent_id: 'x',
      output_format: 'markdown_only',
    }, 'custom')).toMatchObject({ output_format: 'text' });

    const bad = a.normalizeAgent({
      agent_id: 'x',
      category: 42 as any,
      output_format: 'future-format' as any,
    }, 'custom');
    expect(bad?.category).toBe('');
    expect('output_format' in (bad as any)).toBe(false);
  });
});

describe('agents › CLI project directory settings', () => {
  it.each(['codex', 'opencode'])('%s defaults to workspace and stores custom dirs in local config only', async (cli) => {
    writeCustomAgent('code-agent', {
      name: 'Code Agent',
      runtime: { kind: 'cli', cli },
    } as any);
    const a = await loadAgents();
    const userWorkspace = await import('../../../src/main/features/user_workspace');
    const workspacePath = userWorkspace.getWorkspacePath(TEST_UID);

    const normalized = await a.getAgent('code-agent');
    expect(normalized?.inputs?.[0]).toMatchObject({
      id: 'project_dir',
      type: 'directory',
      required: true,
      default: '',
    });
    expect(JSON.parse(fs.readFileSync(
      path.join(customAgentsDir(), 'code-agent', 'agent.json'),
      'utf8',
    ))).not.toHaveProperty('inputs');

    const initial = await a.getAgentCliProjectDirInfo(TEST_UID, 'code-agent');
    expect(initial).toMatchObject({
      agent_id: 'code-agent',
      is_coding: true,
      mode: 'workspace',
      path: workspacePath,
      effective_path: workspacePath,
      exists: true,
    });

    const customDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(customDir);
    const custom = await a.setAgentCliProjectDir(TEST_UID, 'code-agent', customDir);
    expect(custom).toMatchObject({
      mode: 'custom',
      path: customDir,
      effective_path: customDir,
      custom_path: customDir,
      exists: true,
    });

    const spec = JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'code-agent', 'agent.json'), 'utf8'));
    expect(JSON.stringify(spec)).not.toContain(customDir);
    const localConfig = path.join(tmpDir, TEST_UID, 'local', 'config', 'agent-runtime.json');
    expect(JSON.parse(fs.readFileSync(localConfig, 'utf8')).project_dirs['code-agent'].path).toBe(customDir);

    fs.rmSync(customDir, { recursive: true, force: true });
    const missing = await a.getAgentCliProjectDirInfo(TEST_UID, 'code-agent');
    expect(missing).toMatchObject({
      mode: 'custom',
      path: customDir,
      effective_path: workspacePath,
      exists: false,
    });

    const reset = await a.setAgentCliProjectDir(TEST_UID, 'code-agent', '');
    expect(reset).toMatchObject({
      mode: 'workspace',
      path: workspacePath,
      effective_path: workspacePath,
      exists: true,
    });
  });

  it('rejects project directory overrides on non-coding CLI agents', async () => {
    writeCustomAgent('general-cli', {
      name: 'General CLI',
      runtime: { kind: 'cli', cli: 'openclaw' },
    } as any);
    const a = await loadAgents();
    const customDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(customDir);
    await expect(a.setAgentCliProjectDir(TEST_UID, 'general-cli', customDir))
      .rejects.toMatchObject({ code: 'E_AGENT_NOT_CODING_CLI' });
  });

  it('serves the saved project directory without repeated disk reads and keeps it after a failed save', async () => {
    writeCustomAgent('code-agent', { name: 'Code Agent', runtime: { kind: 'cli', cli: 'codex' } } as any);
    const agents = await loadAgents();
    const paths = await import('../../../src/main/paths');
    const savedDir = path.join(tmpDir, 'saved');
    const nextDir = path.join(tmpDir, 'next');
    fs.mkdirSync(savedDir);
    fs.mkdirSync(nextDir);
    await agents.setAgentCliProjectDir(TEST_UID, 'code-agent', savedDir);

    const configFile = paths.userAgentRuntimeConfigFile(TEST_UID);
    const nativeFs = (await import('node:fs')).default;
    const diskRead = vi.spyOn(nativeFs, 'readFileSync');
    syncBuiltinESMExports();
    try {
      for (let turn = 0; turn < 3; turn++) {
        expect((await agents.getAgentCliProjectDirInfo(TEST_UID, 'code-agent'))?.path).toBe(savedDir);
      }
      expect(diskRead.mock.calls.filter(([file]) => file === configFile)).toHaveLength(0);
    } finally {
      diskRead.mockRestore();
      syncBuiltinESMExports();
    }

    // Occupy the temporary path so the save fails before the atomic rename.
    fs.mkdirSync(`${configFile}.tmp`);
    await expect(agents.setAgentCliProjectDir(TEST_UID, 'code-agent', nextDir)).rejects.toThrow();
    expect((await agents.getAgentCliProjectDirInfo(TEST_UID, 'code-agent'))?.path).toBe(savedDir);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).project_dirs['code-agent'].path).toBe(savedDir);
  });

  it('keeps an unreadable settings file recoverable without selecting another workspace', async () => {
    writeCustomAgent('code-agent', { name: 'Code Agent', runtime: { kind: 'cli', cli: 'codex' } } as any);
    const agents = await loadAgents();
    const paths = await import('../../../src/main/paths');
    const directory = path.join(tmpDir, 'repo');
    fs.mkdirSync(directory);
    const configFile = paths.userAgentRuntimeConfigFile(TEST_UID);
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, '{interrupted');

    await expect(agents.getAgentCliProjectDirInfo(TEST_UID, 'code-agent')).rejects.toThrow();
    await expect(agents.setAgentCliProjectDir(TEST_UID, 'code-agent', directory)).rejects.toThrow();
    expect(fs.readFileSync(configFile, 'utf8')).toBe('{interrupted');

    fs.writeFileSync(configFile, JSON.stringify({ version: 2, project_dirs: { 'code-agent': { path: directory } } }));
    expect((await agents.getAgentCliProjectDirInfo(TEST_UID, 'code-agent'))?.path).toBe(directory);
  });
});

describe('agents › CLI resolved model observations', () => {
  it('upgrades the local runtime config and keeps observations scoped to an Agent and account', async () => {
    const configFile = path.join(tmpDir, TEST_UID, 'local', 'config', 'agent-runtime.json');
    const projectDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({
      version: 1,
      project_dirs: { 'claude-agent': { path: projectDir } },
    }));
    const a = await loadAgents();

    const observed = a.recordAgentCliResolvedModel(
      TEST_UID,
      'claude-agent',
      'claude',
      'sonnet',
      'claude-sonnet-4-6',
    );

    expect(observed).toMatchObject({
      cli: 'claude',
      requested_model: 'sonnet',
      resolved_model: 'claude-sonnet-4-6',
    });
    expect(observed?.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(a.getAgentCliResolvedModelInfo(TEST_UID, 'claude-agent')).toEqual(observed);
    expect(a.getAgentCliResolvedModelInfo('another-account', 'claude-agent')).toBeNull();

    const persisted = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    expect(persisted.version).toBe(2);
    expect(persisted.project_dirs['claude-agent'].path).toBe(projectDir);
    expect(persisted.resolved_models['claude-agent']).toEqual(observed);

    expect(a.recordAgentCliResolvedModel(
      TEST_UID,
      'claude-agent',
      'claude',
      'opus',
      'unsafe\n--flag',
    )).toBeNull();
    expect(a.getAgentCliResolvedModelInfo(TEST_UID, 'claude-agent')).toEqual(observed);
  });
});

describe('agents › isValidAgentId', () => {
  it('accepts alphanumeric + _/-', async () => {
    const a = await loadAgents();
    expect(a.isValidAgentId('abc123')).toBe(true);
    expect(a.isValidAgentId('foo-bar_baz')).toBe(true);
  });

  it('rejects spaces / path chars / empty', async () => {
    const a = await loadAgents();
    expect(a.isValidAgentId('')).toBe(false);
    expect(a.isValidAgentId(null)).toBe(false);
    expect(a.isValidAgentId('foo bar')).toBe(false);
    expect(a.isValidAgentId('../evil')).toBe(false);
  });
});

describe('agents › extractAgentFieldBlocks', () => {
  it('returns original text with empty blocks when no marker', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('just prose');
    expect(r.blocks).toEqual([]);
    expect(r.cleanText).toBe('just prose');
  });

  it('extracts name/description/workflow children from an <agent> container', async () => {
    const a = await loadAgents();
    const text = [
      'before',
      '<agent>',
      '<name>Planner</name>',
      '<description>Plans things</description>',
      '<workflow>',
      'step 1',
      'step 2',
      '</workflow>',
      '</agent>',
      'after',
    ].join('\n');
    const r = a.extractAgentFieldBlocks(text);
    expect(r.blocks).toHaveLength(1);
    expect(r.blocks[0]).toEqual({
      name: 'Planner',
      description: 'Plans things',
      workflow: 'step 1\nstep 2',
    });
    expect(r.cleanText).toContain('before');
    expect(r.cleanText).toContain('after');
    expect(r.cleanText).not.toContain('<agent>');
    expect(r.cleanText).not.toContain('</agent>');
  });

  it('parses only the closed create/edit operation values', async () => {
    const a = await loadAgents();
    expect(a.extractAgentFieldBlocks(
      '<agent><operation> CREATE </operation><name>A</name></agent>',
    ).blocks[0].operation).toBe('create');
    expect(a.extractAgentFieldBlocks(
      '<agent><operation>edit</operation><agent_id>aaaaaaaaaaaa</agent_id></agent>',
    ).blocks[0].operation).toBe('edit');
    expect('operation' in a.extractAgentFieldBlocks(
      '<agent><operation>upsert</operation><name>B</name></agent>',
    ).blocks[0]).toBe(false);
  });

  it('extracts every <agent> container in emission order (multi-agent turn)', async () => {
    const a = await loadAgents();
    const text = [
      'prose',
      '<agent>',
      '<agent_id>aaaaaaaaaaaa</agent_id>',
      '<workflow>w-A</workflow>',
      '</agent>',
      'middle',
      '<agent>',
      '<agent_id>bbbbbbbbbbbb</agent_id>',
      '<workflow>w-B</workflow>',
      '</agent>',
      'tail',
    ].join('\n');
    const r = a.extractAgentFieldBlocks(text);
    expect(r.blocks).toHaveLength(2);
    expect(r.blocks[0].agent_id).toBe('aaaaaaaaaaaa');
    expect(r.blocks[0].workflow).toBe('w-A');
    expect(r.blocks[1].agent_id).toBe('bbbbbbbbbbbb');
    expect(r.blocks[1].workflow).toBe('w-B');
    expect(r.cleanText).not.toContain('<agent>');
    expect(r.cleanText).toContain('prose');
    expect(r.cleanText).toContain('middle');
    expect(r.cleanText).toContain('tail');
  });

  it('accepts only selectable avatar catalog ids from <icon>', async () => {
    const a = await loadAgents();
    expect(a.extractAgentFieldBlocks('<agent><icon>spreadsheet</icon></agent>')
      .blocks[0].icon).toBe('spreadsheet');
    expect('icon' in a.extractAgentFieldBlocks('<agent><icon>not-a-real-icon</icon></agent>')
      .blocks[0]).toBe(false);
    expect('icon' in a.extractAgentFieldBlocks('<agent><icon>crown</icon></agent>')
      .blocks[0]).toBe(false);
  });

  it('parses each block independently — a malformed sub-tag in one does not affect the other', async () => {
    const a = await loadAgents();
    const text = [
      '<agent>',
      '<agent_id>aaaaaaaaaaaa</agent_id>',
      '<workflow>good-A</workflow>',
      '<inputs>not-json{</inputs>',
      '</agent>',
      '<agent>',
      '<agent_id>bbbbbbbbbbbb</agent_id>',
      '<workflow>good-B</workflow>',
      '</agent>',
    ].join('\n');
    const r = a.extractAgentFieldBlocks(text);
    expect(r.blocks).toHaveLength(2);
    expect(r.blocks[0].workflow).toBe('good-A');
    expect('inputs' in r.blocks[0]).toBe(false);  // malformed JSON → key omitted
    expect(r.blocks[1].workflow).toBe('good-B');
  });

  it('ignores non-XML fenced protocol examples and extracts the real container after them', async () => {
    const a = await loadAgents();
    const text = [
      'Format example:',
      '```',
      '<agent>',
      '<name>Example</name>',
      '</agent>',
      '```',
      'Now the actual update:',
      '<agent>',
      '<name>Real</name>',
      '<workflow>step `bash`</workflow>',
      '</agent>',
      'done',
    ].join('\n');
    const r = a.extractAgentFieldBlocks(text);
    expect(r.blocks).toHaveLength(1);
    expect(r.blocks[0]).toEqual({ name: 'Real', workflow: 'step `bash`' });
    expect(r.cleanText).toContain('<name>Example</name>');
    expect(r.cleanText).not.toContain('<name>Real</name>');
  });

  it('treats fenced ```xml agent blocks as structural output', async () => {
    const a = await loadAgents();
    const text = [
      '```xml',
      '<agent>',
      '<name>Example</name>',
      '<workflow>step one</workflow>',
      '</agent>',
      '```',
    ].join('\n');
    const r = a.extractAgentFieldBlocks(text);
    expect(r.blocks).toEqual([{ name: 'Example', workflow: 'step one' }]);
    expect(r.cleanText).toBe('```xml\n\n```');
  });

  it('leaves inline quoted agent markers visible', async () => {
    const a = await loadAgents();
    const text = '请输出 "<agent><name>Example</name></agent>" 这些字符';
    const r = a.extractAgentFieldBlocks(text);
    expect(r.blocks).toEqual([]);
    expect(r.cleanText).toBe(text);
  });

  it('strips an unclosed real <agent> block without extracting partial fields', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('visible\n<agent>\n<name>Partial</name>\n<workflow>half');
    expect(r.blocks).toEqual([]);
    expect(r.cleanText).toBe('visible');
  });

  it('ignores child tags with empty body', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('<agent><name>   </name></agent>');
    expect(r.blocks).toEqual([{}]);
  });

  it('extracts <skills> child into string[] (one id per line)', async () => {
    const a = await loadAgents();
    const text = '<agent><skills>\nsocial-fetch\nmulti-analysis\n</skills></agent>';
    const r = a.extractAgentFieldBlocks(text);
    expect(r.blocks[0].skill_list).toEqual(['social-fetch', 'multi-analysis']);
  });

  it('treats empty <skills> child as explicit [] (zero skills)', async () => {
    const a = await loadAgents();
    // Empty tag must be distinguishable from an absent tag — the former
    // means "this agent needs NO skills", the latter means "leave unchanged".
    const r = a.extractAgentFieldBlocks('<agent><skills>\n\n</skills></agent>');
    expect(r.blocks[0].skill_list).toEqual([]);
  });

  it('preserves nonempty <skills> refs so saving can reject invalid dependencies', async () => {
    const a = await loadAgents();
    const text = '<agent><skills>\nok-1\n../evil\n  \ngood_2\n</skills></agent>';
    const r = a.extractAgentFieldBlocks(text);
    expect(r.blocks[0].skill_list).toEqual(['ok-1', '../evil', 'good_2']);
  });

  it('does not set skill_list when no <skills> child present', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('<agent><name>A</name></agent>');
    expect('skill_list' in r.blocks[0]).toBe(false);
  });

  it('parses, canonicalizes, and clears <tools> independently of <skills>', async () => {
    const a = await loadAgents();
    const parsed = a.extractAgentFieldBlocks([
      '<agent>',
      '<tools>',
      'workspace',
      'workspace.read',
      'pdf',
      '</tools>',
      '</agent>',
    ].join('\n'));
    expect(parsed.blocks[0].tool_list).toEqual(['workspace', 'office.pdf']);
    expect(a.extractAgentFieldBlocks('<agent><tools>\n\n</tools></agent>').blocks[0].tool_list)
      .toEqual([]);
    const invalid = a.extractAgentFieldBlocks([
      '<agent><tools>',
      'web',
      'context',
      'management',
      'not-real',
      'bad group',
      '</tools></agent>',
    ].join('\n')).blocks[0];
    expect(invalid).not.toHaveProperty('tool_list');
    expect(invalid.tool_list_invalid_refs).toEqual(['context', 'management', 'not-real', 'bad group']);
    expect(a.extractAgentFieldBlocks('<agent><name>A</name></agent>').blocks[0])
      .not.toHaveProperty('tool_list');
  });

  // <interactive> drives the input-box auto-target. Each branch matters:
  // unset must leave the existing flag alone (so unrelated turns don't wipe
  // it), and only literal `true` / `false` count — anything else falls into
  // "leave unchanged" so a typo can't silently flip the flag.
  it('extracts <interactive>true</interactive> as boolean true', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('<agent><interactive>true</interactive></agent>');
    expect(r.blocks[0].interactive).toBe(true);
  });

  it('extracts <interactive>false</interactive> as boolean false', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('<agent><interactive>false</interactive></agent>');
    expect(r.blocks[0].interactive).toBe(false);
  });

  it('accepts case-insensitive TRUE/False', async () => {
    const a = await loadAgents();
    expect(a.extractAgentFieldBlocks('<agent><interactive>TRUE</interactive></agent>')
      .blocks[0].interactive).toBe(true);
    expect(a.extractAgentFieldBlocks('<agent><interactive>False</interactive></agent>')
      .blocks[0].interactive).toBe(false);
  });

  it('omits interactive key when child is absent', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('<agent><name>A</name></agent>');
    expect('interactive' in r.blocks[0]).toBe(false);
  });

  it('omits interactive key for non-boolean bodies (no silent flip)', async () => {
    const a = await loadAgents();
    expect('interactive' in a.extractAgentFieldBlocks('<agent><interactive>yes</interactive></agent>').blocks[0]).toBe(false);
    expect('interactive' in a.extractAgentFieldBlocks('<agent><interactive>1</interactive></agent>').blocks[0]).toBe(false);
    expect('interactive' in a.extractAgentFieldBlocks('<agent><interactive></interactive></agent>').blocks[0]).toBe(false);
  });

  it('extracts safe category codes and drops unsafe ones', async () => {
    const a = await loadAgents();
    expect(a.extractAgentFieldBlocks('<agent><category>DATA</category></agent>')
      .blocks[0].category).toBe('data');
    expect(a.extractAgentFieldBlocks('<agent><category>misc</category></agent>')
      .blocks[0].category).toBe('misc');
    expect('category' in a.extractAgentFieldBlocks('<agent><category>bad category</category></agent>').blocks[0])
      .toBe(false);
  });

  it('extracts independent knowhow and standards line lists', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks([
      '<agent>',
      '<knowhow>',
      'Task framing',
      'Source synthesis',
      '</knowhow>',
      '<standards>',
      'Traceable output',
      'Clear next action',
      '</standards>',
      '</agent>',
    ].join('\n'));
    expect(r.blocks[0].knowhow).toEqual(['Task framing', 'Source synthesis']);
    expect(r.blocks[0].standards).toEqual(['Traceable output', 'Clear next action']);
    expect('profile' in r.blocks[0]).toBe(false);
  });

  it('keeps JSON array compatibility for knowhow and standards', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks([
      '<agent>',
      '<knowhow>["Task framing"]</knowhow>',
      '<standards>["Traceable output"]</standards>',
      '</agent>',
    ].join('\n'));
    expect(r.blocks[0].knowhow).toEqual(['Task framing']);
    expect(r.blocks[0].standards).toEqual(['Traceable output']);
    expect('profile' in r.blocks[0]).toBe(false);
  });

  it('retains a sixth guidance item so overflow cannot be silently truncated', async () => {
    const a = await loadAgents();
    const items = Array.from({ length: 6 }, (_, index) => `Rule ${index + 1}`);
    const r = a.extractAgentFieldBlocks([
      '<agent>',
      `<knowhow>${JSON.stringify(items)}</knowhow>`,
      '<standards>',
      ...items,
      '</standards>',
      '</agent>',
    ].join('\n'));
    expect(r.blocks[0].knowhow).toEqual(items);
    expect(r.blocks[0].standards).toEqual(items);
  });

  it('keeps legacy <profile> as knowhow/standards-only compatibility', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks([
      '<agent>',
      '<profile>',
      JSON.stringify({
        knowhow: [{ title: 'Task framing', description: 'Clarifies scope.' }],
        standards: [{ title: 'Traceable output', description: 'Cites assumptions.' }],
        workflow: [{ title: 'Old structured step', description: 'Do not parse.' }],
        memory: [{ title: 'Seed memory', description: 'Do not parse.' }],
      }),
      '</profile>',
      '</agent>',
    ].join('\n'));
    expect(r.blocks[0].knowhow).toEqual(['Task framing']);
    expect(r.blocks[0].standards).toEqual(['Traceable output']);
    expect('profile' in r.blocks[0]).toBe(false);
    expect('workflow' in r.blocks[0]).toBe(false);
  });
});

describe('agents › validateAgentInputs', () => {
  it('keeps only well-formed entries', async () => {
    const a = await loadAgents();
    const raw = [
      { id: 'keywords', label: '关键词', type: 'text', default: '' },
      { id: 'lang', label: 'Lang', type: 'select', default: 'zh',
        options: [{ value: 'zh', label: '中文' }, { value: 'en', label: 'EN' }] },
      { id: 'bad', type: 'bogus' as any, default: '' },       // bad type → dropped
      { id: 'Bad-Id', type: 'text', default: '' },            // bad id → dropped
      { id: 'keywords', type: 'text', default: 'dup' },       // duplicate → dropped
    ];
    const out = a.validateAgentInputs(raw);
    const ids = out.map((x) => x.id);
    expect(ids).toEqual(['keywords', 'lang']);
    expect(out[1].options).toHaveLength(2);
  });

  it('defaults multiselect non-array default to []', async () => {
    const a = await loadAgents();
    const out = a.validateAgentInputs([
      { id: 'p', type: 'multiselect', default: 'nope' as any,
        options: [{ value: 'a', label: 'A' }] },
    ]);
    expect(out[0].default).toEqual([]);
  });

  it('select falls back to first option when default is missing or not in options', async () => {
    // prompt(chat_agent_in_group.md)允许 LLM 发"空表单(不带 default)"。
    // 老行为 drop 整个 field → fields=0 → form 不挂 → 用户看到裸 XML 标签
    // 当未知 HTML 渲染。fallback 到 options[0].value 跟浏览器 <select> 默认显示
    // 首项的渲染行为对齐,避免静默吞掉 agent 的运行时 form。
    const a = await loadAgents();
    const opts = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }];
    // 1. default 缺失 → 首项
    expect(a.validateAgentInputs([{ id: 'p', type: 'select', options: opts } as any])[0].default).toBe('a');
    // 2. default = '' → 首项
    expect(a.validateAgentInputs([{ id: 'p', type: 'select', default: '', options: opts }])[0].default).toBe('a');
    // 3. default 非法(不在 options 里) → 首项
    expect(a.validateAgentInputs([{ id: 'p', type: 'select', default: 'c', options: opts }])[0].default).toBe('a');
    // 4. default 合法 → 保留
    expect(a.validateAgentInputs([{ id: 'p', type: 'select', default: 'b', options: opts }])[0].default).toBe('b');
  });

  it('keeps valid UI-language select defaults and drops unknown or invalid mappings', async () => {
    const a = await loadAgents();
    const options = [
      { value: 'en', label: 'English' },
      { value: 'zh-CN', label: '简体中文' },
    ];
    const [input] = a.validateAgentInputs([{
      id: 'language',
      type: 'select',
      default: 'en',
      options,
      default_by_ui_language: {
        en: 'en',
        zh: 'zh-CN',
        ja: 'missing-option',
        unknown: 'zh-CN',
      },
    }]);

    expect(input.default_by_ui_language).toEqual({ en: 'en', zh: 'zh-CN' });
  });

  it('requires select/multiselect to have non-empty options', async () => {
    const a = await loadAgents();
    expect(a.validateAgentInputs([{ id: 'x', type: 'select', default: 'a', options: [] }])).toEqual([]);
    expect(a.validateAgentInputs([{ id: 'x', type: 'multiselect', default: [], options: [] }])).toEqual([]);
  });

  it('drops number when default is not finite', async () => {
    const a = await loadAgents();
    expect(a.validateAgentInputs([{ id: 'n', type: 'number', default: NaN }])).toEqual([]);
    expect(a.validateAgentInputs([{ id: 'n', type: 'number', default: 'x' as any }])).toEqual([]);
  });

  it('coerces string-form numbers ("3" / "3.14") into the numeric default', async () => {
    // LLMs occasionally serialize numeric defaults as strings; we recover
    // those instead of dropping the field over a JSON-encoding quirk.
    const a = await loadAgents();
    const r = a.validateAgentInputs([
      { id: 'n1', type: 'number', default: '3' as any },
      { id: 'n2', type: 'number', default: '3.14' as any },
    ]);
    expect(r).toHaveLength(2);
    expect(r[0].default).toBe(3);
    expect(r[1].default).toBeCloseTo(3.14);
  });

  it('coerces common boolean reps ("true" / "false" / 0 / 1) instead of dropping', async () => {
    const a = await loadAgents();
    const r = a.validateAgentInputs([
      { id: 'b1', type: 'boolean', default: 'true' as any },
      { id: 'b2', type: 'boolean', default: 'false' as any },
      { id: 'b3', type: 'boolean', default: 1 as any },
      { id: 'b4', type: 'boolean', default: 0 as any },
      { id: 'b5', type: 'boolean', default: true },
      { id: 'b6', type: 'boolean', default: false },
    ]);
    expect(r).toHaveLength(6);
    expect(r.map((x) => x.default)).toEqual([true, false, true, false, true, false]);
  });

  it('falls back to false (warn) for utterly invalid boolean defaults rather than dropping', async () => {
    const a = await loadAgents();
    const r = a.validateAgentInputs([
      { id: 'b', type: 'boolean', default: 'maybe' as any },
    ]);
    // Field NOT dropped — losing a structural input over a serialisation
    // quirk silently breaks the agent's form schema (the form widget
    // would render without that checkbox). Falling back to `false` is
    // conservative + visible.
    expect(r).toHaveLength(1);
    expect(r[0].default).toBe(false);
  });

  it('accepts file fields and forces empty default', async () => {
    const a = await loadAgents();
    // Single-file: default = ""; LLM-supplied default is ignored.
    const single = a.validateAgentInputs([
      { id: 'doc', label: '文档', type: 'file', default: 'preset.pdf' as any, required: true, accept: '.pdf' },
    ]);
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({ id: 'doc', type: 'file', default: '', required: true, accept: '.pdf' });
    expect(single[0].multiple).toBeUndefined();

    // Multi-file: default = [].
    const multi = a.validateAgentInputs([
      { id: 'pages', label: '截图', type: 'file', default: ['x.png'] as any, multiple: true, accept: 'image/*' },
    ]);
    expect(multi).toHaveLength(1);
    expect(multi[0]).toMatchObject({ id: 'pages', type: 'file', default: [], multiple: true, accept: 'image/*' });
  });
});

describe('agents › extractAgentFieldBlocks › inputs', () => {
  it('does not clear existing fields through self-closing examples or attributed wrappers', async () => {
    const a = await loadAgents();
    const { blocks } = a.extractAgentFieldBlocks(
      '<agent><inputs/><skills/><runtime kind="example"><name>Nested</name></runtime><name>Real</name></agent>',
    );
    expect(blocks).toEqual([{ name: 'Real' }]);
  });

  it('parses <inputs> JSON into validated schema', async () => {
    const a = await loadAgents();
    const txt = [
      'hello',
      '<agent>',
      '<inputs>',
      '[{"id":"kw","label":"关键词","type":"text","default":""}]',
      '</inputs>',
      '</agent>',
      'tail',
    ].join('\n');
    const r = a.extractAgentFieldBlocks(txt);
    expect(r.blocks[0].inputs).toEqual([
      { id: 'kw', label: '关键词', type: 'text', default: '' },
    ]);
    expect(r.cleanText).not.toContain('<agent>');
    expect(r.cleanText).not.toContain('<inputs>');
  });

  it('treats empty inputs child as explicit []', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('<agent><inputs>\n\n</inputs></agent>');
    expect(r.blocks[0].inputs).toEqual([]);
  });

  it('omits inputs key when JSON is malformed (does NOT erase existing schema)', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('<agent><inputs>\nnot-json{\n</inputs></agent>');
    expect('inputs' in r.blocks[0]).toBe(false);
  });

  it('does not set inputs when no <inputs> child present', async () => {
    const a = await loadAgents();
    const r = a.extractAgentFieldBlocks('<agent><name>A</name></agent>');
    expect('inputs' in r.blocks[0]).toBe(false);
  });
});

// hashTree / syncBuiltinAgents removed. Platform agents now arrive via marketplace install and live at
// `<uid>/local/marketplace/agents/<id>/` per machine — see features/marketplace_*.ts.

describe('agents › createCustomAgent', () => {
  it('creates a 12-hex-id agent with defaults', async () => {
    const a = await loadAgents();
    const agent = await a.createCustomAgent({ name: 'Alpha', description: 'desc', category: 'general' });
    expect(agent?.agent_id).toMatch(/^[0-9a-f]{12}$/);
    expect(agent?.name).toBe('Alpha');
    expect(agent?.source).toBe('custom');
    expect(agent?.tool_list).toEqual([]);
    const file = path.join(customAgentsDir(), agent?.agent_id || '', 'agent.json');
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).tool_list).toEqual([]);
  });

  it('writes an explicit canonical tool list in the initial Agent spec', async () => {
    const a = await loadAgents();
    const agent = await a.createCustomAgent({
      name: 'ScopedAgent',
      description: 'Reads project files and prepares PDF output.',
      workflow: 'Inspect the workspace, then create the requested PDF.',
      category: 'general',
      tool_list: ['workspace', 'workspace.read', 'pdf'],
    });

    expect(agent?.tool_list).toEqual(['workspace', 'office.pdf']);
    const raw = JSON.parse(fs.readFileSync(
      path.join(customAgentsDir(), agent?.agent_id || '', 'agent.json'),
      'utf8',
    ));
    expect(raw.tool_list).toEqual(['workspace', 'office.pdf']);
  });

  it('rejects invalid create-time tool groups before writing Agent state', async () => {
    const a = await loadAgents();

    await expect(a.createCustomAgent({
      name: 'InvalidScopedAgent',
      description: 'Should not be created.',
      workflow: 'Do the work.',
      category: 'general',
      tool_list: ['context'],
    })).rejects.toThrow(/host-managed, or runtime-only tool groups: context/);
    const entries = fs.existsSync(customAgentsDir()) ? fs.readdirSync(customAgentsDir()) : [];
    expect(entries).toEqual([]);
  });

  it('creates OpenCode with the host-owned workspace-inheriting directory input', async () => {
    const a = await loadAgents();
    const agent = await a.createCustomAgent({
      name: 'OpenCodeAgent',
      description: 'Builds software in the selected project.',
      category: 'rnd',
      runtime: { kind: 'cli', cli: 'opencode' },
    });

    expect(agent?.inputs).toEqual([
      expect.objectContaining({
        id: 'project_dir',
        type: 'directory',
        required: true,
        default: '',
      }),
    ]);
    expect(agent).not.toHaveProperty('tool_list');
    const raw = JSON.parse(fs.readFileSync(
      path.join(customAgentsDir(), agent?.agent_id || '', 'agent.json'),
      'utf8',
    ));
    expect(raw.inputs).toEqual([
      expect.objectContaining({ id: 'project_dir', default: '' }),
    ]);
    expect(JSON.stringify(raw)).not.toContain(tmpDir);
  });

  it('routes a single custom description to the current UI language slot', async () => {
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage('zh');
    const a = await loadAgents();

    const agent = await a.createCustomAgent({
      name: '中文Agent',
      description: 'plain English while UI is zh',
      category: 'general',
    });

    expect(agent?.description_zh).toBe('plain English while UI is zh');
    expect(agent?.description_en).toBe('');
    const file = path.join(customAgentsDir(), agent?.agent_id || '', 'agent.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(raw.description_zh).toBe('plain English while UI is zh');
    expect(raw.description_en).toBe('');
    expect(raw).not.toHaveProperty('description');
  });

  it.each([
    ['en', 'CodeReviewAssistant'],
    ['ar', 'CodeReviewAssistant'],
    ['hi', 'CodeReviewAssistant'],
    ['th', 'CodeReviewAssistant'],
    ['tr', 'KodIncelemeAsistani'],
    ['vi', 'TroLyDanhGiaMa'],
    ['zh-tw', '程式碼審查助手'],
    ['ja', 'SNS担当'],
    ['pt-pt', 'AssistenteRevisaoCodigo'],
    ['es-419', 'AsistenteRevisionCodigo'],
  ] as const)('keeps default and suggested Agent names editable in %s', async (lang, suggestedName) => {
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage(lang);
    const mainTable = JSON.parse(fs.readFileSync(
      path.resolve(__dirname, '../../../src/main/locales', `${lang}.json`), 'utf8',
    ));
    const rendererTable = JSON.parse(fs.readFileSync(
      path.resolve(__dirname, '../../../src/renderer/locales', `${lang}.json`), 'utf8',
    ));
    const a = await loadAgents();
    const agent = await a.createCustomAgent({ description: 'desc', category: 'general' });
    expect(agent?.name).toBe(mainTable['agent.default_name']);
    if (lang === 'en') expect(agent?.name).toBe('UntitledAgent');
    // Creation applies the locale fallback after the initial name check. Saving
    // that generated name exercises the real validator and @-mention contract.
    const saved = await a.updateCustomAgent(agent!.agent_id, { name: agent!.name });
    expect(saved?.name).toBe(agent!.name);
    expect(rendererTable['agent_modal.name_placeholder'].endsWith(suggestedName)).toBe(true);
    const renamed = await a.updateCustomAgent(agent!.agent_id, { name: suggestedName });
    expect(renamed?.name).toBe(suggestedName);
    expect(JSON.parse(fs.readFileSync(
      path.join(customAgentsDir(), agent!.agent_id, 'agent.json'), 'utf8',
    )).name).toBe(suggestedName);
  });

  it('stores workflow skill references by display name', async () => {
    writeSkillOnDisk('16e1bfcb3426', 'agent-creator');
    const a = await loadAgents();
    const agent = await a.createCustomAgent({
      name: 'Builder',
      description: 'desc',
      category: 'rnd',
      workflow: 'skill: follow the `16e1bfcb3426` skill',
    });
    expect(agent?.workflow).toBe('`agent-creator` skill');
    const file = path.join(customAgentsDir(), agent?.agent_id || '', 'agent.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).workflow).toBe('`agent-creator` skill');
  });

  it('rejects direct bundled-script commands while creating the agent', async () => {
    const a = await loadAgents();
    await expect(a.createCustomAgent({
      name: 'UnsafeBuilder',
      description: 'desc',
      category: 'rnd',
      workflow: 'Run node scripts/build.js before returning.',
    })).rejects.toThrow(/skill_script_requires_runner/);
    expect(fs.readdirSync(customAgentsDir())).toEqual([]);
  });

  it('rejects more than five guidance items before creating Agent state', async () => {
    const a = await loadAgents();
    await expect(a.createCustomAgent({
      name: 'OverloadedAgent',
      description: 'desc',
      category: 'general',
      knowhow: Array.from({ length: 6 }, (_, index) => `Capability ${index + 1}`),
    })).rejects.toThrow(/knowhow exceeds the maximum of 5 items/);
    const entries = fs.existsSync(customAgentsDir()) ? fs.readdirSync(customAgentsDir()) : [];
    expect(entries).toEqual([]);
  });

  it('accepts and persists exactly five guidance items', async () => {
    const a = await loadAgents();
    const standards = Array.from({ length: 5 }, (_, index) => `Check ${index + 1}`);
    const agent = await a.createCustomAgent({
      name: 'FocusedAgent', description: 'desc', category: 'general', standards,
    });
    expect(agent?.profile?.standards).toEqual(standards);
  });

  it('enforces the unified display-width name limit', async () => {
    const a = await loadAgents();

    await expect(a.createCustomAgent({ name: 'A'.repeat(60), description: 'desc', category: 'general' }))
      .resolves.toBeTruthy();
    await expect(a.createCustomAgent({ name: '中'.repeat(30), description: 'desc', category: 'general' }))
      .resolves.toBeTruthy();
    await expect(a.createCustomAgent({ name: 'A'.repeat(61), description: 'desc', category: 'general' }))
      .rejects.toMatchObject({ code: 'E_AGENT_NAME_TOO_LONG' });
    await expect(a.createCustomAgent({ name: '中'.repeat(31), description: 'desc', category: 'general' }))
      .rejects.toMatchObject({ code: 'E_AGENT_NAME_TOO_LONG' });
  });

  it('rejects reserved names (collide with commander role / sidebar tab)', async () => {
    const a = await loadAgents();
    // Plain hits + case variants all collapse to the same key.
    for (const bad of ['指挥官', '总指挥', 'コマンダー', '司令官', 'commander']) {
      await expect(a.createCustomAgent({ name: bad })).rejects.toThrow(/reserved/i);
    }
    for (const bad of ['  Commander  ', '指 挥 官', 'コ マ ン ダ ー', 'Code Helper']) {
      await expect(a.createCustomAgent({ name: bad })).rejects.toMatchObject({ code: 'E_AGENT_NAME_INVALID' });
    }
    // Sanity: the guard doesn't over-reach to nearby strings.
    await expect(a.createCustomAgent({ name: '副指挥官', description: 'desc', category: 'general' })).resolves.toBeTruthy();
  });
});

describe('agents › createAgentFromBlocks', () => {
  it.each([
    'Summarizes supplied notes into an action list; does not send messages.',
    `Summarizes supplied notes. ${'Preserve the supplied wording and exceptions. '.repeat(25)}For: weekly review. Triggers: notes, actions.`,
  ])('persists authored descriptions verbatim without requiring a routing formula: %s', async (description) => {
    const a = await loadAgents();
    const fields = a.extractAgentFieldBlocks([
      '<agent><operation>create</operation><name>NotesHelper</name>',
      `<description_en>${description}</description_en>`,
      '<workflow>Summarize supplied notes without sending messages.</workflow>',
      '<tools></tools><category>office</category></agent>',
    ].join('\n')).blocks[0];
    const created = await a.createAgentFromBlocks(fields);
    expect(created?.description_en).toBe(description);
    expect(created).not.toBeNull();

    await a.updateCustomAgent(created!.agent_id, { name: 'RenamedHelper' });
    const raw = JSON.parse(fs.readFileSync(
      path.join(customAgentsDir(), created!.agent_id, 'agent.json'), 'utf8',
    ));
    expect(raw.description_en).toBe(description);
  });

  it.each(['package-installer', '../invalid', 'foreign-private', 'disabled-skill'])(
    'rejects unavailable Skill dependency %s before creating any Agent state', async (ref) => {
      writeSkillOnDisk('known');
      writeSkillOnDisk('foreign-private');
      const foreignFile = path.join(customSkillsDir(), 'foreign-private', 'SKILL.md');
      fs.writeFileSync(foreignFile, fs.readFileSync(foreignFile, 'utf8').replace('---\n', '---\nownerAgent: other-agent\n'));
      writeSkillOnDisk('disabled-skill');
      const { setSkillEnabled } = await import('../../../src/main/features/component_enabled');
      setSkillEnabled(TEST_UID, 'disabled-skill', false);
      const a = await loadAgents();
      const fields = a.extractAgentFieldBlocks([
        '<agent><name>DependencyHelper</name><workflow>Do the work.</workflow>',
        `<skills>known\n${ref}</skills><tools></tools></agent>`,
      ].join('\n')).blocks[0];

      await expect(a.createAgentFromBlocks(fields)).rejects.toThrow(/unavailable Agent Skill dependencies/);
      expect(fs.existsSync(customAgentsDir()) ? fs.readdirSync(customAgentsDir()) : []).toEqual([]);
    },
  );

  it('rejects an invalid explicit tool list before creating any Agent state', async () => {
    const a = await loadAgents();
    const fields = a.extractAgentFieldBlocks([
      '<agent>',
      '<name>UnsafeTools</name>',
      '<workflow>Do the work.</workflow>',
      '<tools>context\nmanagement\nnot-real\nbad group</tools>',
      '</agent>',
    ].join('\n')).blocks[0];

    await expect(a.createAgentFromBlocks(fields))
      .rejects.toThrow(/invalid, unknown, host-managed, or runtime-only tool groups: context, management, not-real, <invalid>/);
    const entries = fs.existsSync(customAgentsDir()) ? fs.readdirSync(customAgentsDir()) : [];
    expect(entries).toEqual([]);
  });

  it('rejects parsed guidance overflow before creating any Agent state', async () => {
    const a = await loadAgents();
    const fields = a.extractAgentFieldBlocks([
      '<agent>',
      '<name>OverloadedAgent</name>',
      '<workflow>Do the work.</workflow>',
      '<standards>',
      ...Array.from({ length: 6 }, (_, index) => `Check ${index + 1}`),
      '</standards>',
      '</agent>',
    ].join('\n')).blocks[0];

    await expect(a.createAgentFromBlocks(fields))
      .rejects.toThrow(/standards exceeds the maximum of 5 items/);
    const entries = fs.existsSync(customAgentsDir()) ? fs.readdirSync(customAgentsDir()) : [];
    expect(entries).toEqual([]);
  });

  it('rejects a missing tool list instead of creating a functionally incomplete Agent', async () => {
    const a = await loadAgents();
    const fields = a.extractAgentFieldBlocks([
      '<agent>',
      '<name>MissingTools</name>',
      '<description>Researches public sources.</description>',
      '<workflow>Use web sources, then deliver findings.</workflow>',
      '<category>data</category>',
      '</agent>',
    ].join('\n')).blocks[0];

    await expect(a.createAgentFromBlocks(fields))
      .rejects.toThrow(/requires an explicit <tools> list/);
    const entries = fs.existsSync(customAgentsDir()) ? fs.readdirSync(customAgentsDir()) : [];
    expect(entries).toEqual([]);
  });

  it('creates an Agent whose persisted tool list activates its required runtime capabilities', async () => {
    const a = await loadAgents();
    const fields = a.extractAgentFieldBlocks([
      '<agent>',
      '<name>WebResearcher</name>',
      '<description>Researches public sources.</description>',
      '<workflow>### 1. Research\n- `web_search(query)` finds current sources.\n\n### 2. Deliver\n- Return the findings.</workflow>',
      '<tools>workspace.read\nweb</tools>',
      '<category>data</category>',
      '</agent>',
    ].join('\n')).blocks[0];
    const created = await a.createAgentFromBlocks(fields);

    expect(created?.tool_list).toEqual(['workspace.read', 'web']);
    const file = path.join(customAgentsDir(), created?.agent_id || '', 'agent.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(raw.tool_list).toEqual(['workspace.read', 'web']);
    expect((await a.getAgent(created?.agent_id || ''))?.tool_list)
      .toEqual(['workspace.read', 'web']);

    const { createToolSurfaceController, catalogedToolNames } = await import(
      '../../../src/main/model/core-agent/tool-surface'
    );
    const surface = createToolSurfaceController({
      availableToolNames: catalogedToolNames().filter((name) => name !== 'tool_load'),
      configuredGroups: created?.tool_list,
      scopedEligible: true,
      dynamicLoading: false,
    });
    const activeToolNames = surface.activeToolNames();
    expect(activeToolNames).toEqual(expect.arrayContaining([
      'read_files', 'grep_files', 'web_search', 'web_fetch',
    ]));
    for (const forbidden of ['write_file', 'bash', 'create_xlsx', 'tool_load']) {
      expect(activeToolNames).not.toContain(forbidden);
    }
  });

  it('maps trusted structured tool dependencies through the catalog on create', async () => {
    const a = await loadAgents();
    const fields = a.extractAgentFieldBlocks([
      '<agent>',
      '<name>ConnectorReporter</name>',
      '<description>Reads selected Connector data and reports it.</description>',
      '<workflow>Use the user-selected Connector, then return a report.</workflow>',
      '<skills></skills>',
      '<tools>workspace.read</tools>',
      '<category>data</category>',
      '</agent>',
    ].join('\n')).blocks[0];

    const created = await a.createAgentFromBlocks(fields, {
      dependencyToolNames: ['list_connector_tools', 'call_connector_tool'],
    });

    expect(created?.tool_list).toEqual(['workspace.read', 'connectors']);
    const file = path.join(customAgentsDir(), created?.agent_id || '', 'agent.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).tool_list)
      .toEqual(['workspace.read', 'connectors']);
    expect(created?.skill_list).toEqual([]);
  });

  it.each([
    'Explain how to use `bash`.',
    '不要下载，请使用 `read_files`。',
    '- `web_search(query)` finds current sources.',
    'Do not use `bash`; answer directly.',
  ])('keeps authored dependencies independent of workflow prose: %s', async (workflow) => {
    const a = await loadAgents();
    const created = await a.createAgentFromBlocks({ name: 'ProseOnly',
      description_en: 'Explains the supplied workflow.', workflow, category: 'general', tool_list: [] });
    expect(created?.tool_list).toEqual([]);
    expect((await a.getAgent(created!.agent_id))?.tool_list).toEqual([]);
  });

  it('requires an authored leaf when one tool maps to several dependency groups', async () => {
    const a = await loadAgents();

    await expect(a.createAgentFromBlocks({
      name: 'AmbiguousOfficeReader',
      description_en: 'Reads one kind of Office file.',
      workflow: '### 1. Inspect\n- `office_read(path)` inspects the input.',
      category: 'general',
      tool_list: [],
    }, { dependencyToolNames: ['office_read'] })).rejects.toThrow(
      /office_read \(choose office\.word or office\.spreadsheet or office\.presentation\)/,
    );
    const entries = fs.existsSync(customAgentsDir()) ? fs.readdirSync(customAgentsDir()) : [];
    expect(entries).toEqual([]);
  });

  it('does not turn a negated tool example into an Agent dependency', async () => {
    const a = await loadAgents();
    const created = await a.createAgentFromBlocks({
      name: 'ProseOnly',
      description_en: 'Returns a direct prose answer.',
      workflow: '### 1. Answer\n- Do not use `bash`; return the answer as prose.',
      category: 'general',
      tool_list: [],
    });

    expect(created?.tool_list).toEqual([]);
  });

  it.each([
    {
      label: 'runtime-only', dependency: 'tool_load',
      workflow: '`tool_load(groups)` expands tools.',
      toolList: [] as string[],
      expected: /tool_load \(cannot be declared for a named Agent\)/,
    },
    {
      label: 'owner-scoped', dependency: 'image_studio',
      workflow: '`image_studio(operation)` renders the candidate.',
      toolList: ['media.image'],
      expected: /image_studio \(owned by another Agent\)/,
    },
    {
      label: 'Commander-only', dependency: 'add_custom_connector',
      workflow: '`add_custom_connector(name, transport)` installs a connector.',
      toolList: ['connectors'],
      expected: /add_custom_connector \(cannot be declared for a named Agent\)/,
    },
  ])('rejects a $label built-in call that a custom Agent cannot receive', async ({
    workflow, toolList, expected, dependency,
  }) => {
    const a = await loadAgents();

    await expect(a.createAgentFromBlocks({
      name: 'UnavailableToolAgent',
      description_en: 'Attempts an unavailable operation.',
      workflow: `### 1. Run\n- ${workflow}`,
      category: 'general',
      tool_list: toolList,
    }, { dependencyToolNames: [dependency] })).rejects.toThrow(expected);
    const entries = fs.existsSync(customAgentsDir()) ? fs.readdirSync(customAgentsDir()) : [];
    expect(entries).toEqual([]);
  });

  it('backfills the default category when model-authored creates omit it', async () => {
    const a = await loadAgents();
    const missing = await a.createAgentFromBlocks({
      name: 'NoCategory',
      description_en: 'desc',
      workflow: 'Do the work.',
      tool_list: [],
    });
    expect(missing?.category).toBe('general');

    const created = await a.createAgentFromBlocks({
      name: 'DataAgent',
      description_en: 'desc',
      workflow: 'Analyze the data.',
      category: 'data',
      tool_list: [],
    });
    expect(created?.category).toBe('data');
    const file = path.join(customAgentsDir(), created?.agent_id || '', 'agent.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).category).toBe('data');
  });

  it('rejects creates missing mandatory name or workflow', async () => {
    const a = await loadAgents();
    await expect(a.createAgentFromBlocks({
      name: 'NoWorkflow',
      description_en: 'desc',
      tool_list: [],
    })).resolves.toBeNull();
    await expect(a.createAgentFromBlocks({
      workflow: 'Do the work.',
      description_en: 'desc',
      tool_list: [],
    })).resolves.toBeNull();
  });

  it('persists optional skill allowlist, input schema and interactive flag', async () => {
    writeSkillOnDisk('known-skill');
    const a = await loadAgents();
    const created = await a.createAgentFromBlocks({
      name: 'InteractiveHelper',
      description_en: 'desc',
      workflow: 'Ask for a topic, then use the selected skill.',
      category: 'writing',
      icon: 'spreadsheet',
      interactive: true,
      skill_list: ['known-skill'],
      tool_list: [],
      inputs: [
        { id: 'topic', label: 'Topic', type: 'text', default: '', required: true },
        { id: 'bad id', label: 'Bad', type: 'text', default: '' } as any,
      ],
    });

    expect(created?.category).toBe('creation');
    expect(created?.icon).toBe('spreadsheet');
    expect(created?.interactive).toBe(true);
    expect(created?.skill_list).toEqual(['known-skill']);
    expect(created?.inputs).toEqual([
      { id: 'topic', label: 'Topic', type: 'text', default: '', required: true },
    ]);
  });

  it('persists knowhow and standards as top-level agent fields', async () => {
    const a = await loadAgents();
    const created = await a.createAgentFromBlocks({
      name: 'ProfiledHelper',
      description_en: 'desc',
      workflow: 'Read the task, then deliver.',
      category: 'general',
      knowhow: ['Task framing'],
      standards: ['Traceable output'],
      tool_list: [],
    });
    expect(created?.profile?.knowhow).toEqual(['Task framing']);
    expect(created?.profile?.standards).toEqual(['Traceable output']);

    const file = path.join(customAgentsDir(), created?.agent_id || '', 'agent.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(raw.knowhow).toEqual(['Task framing']);
    expect(raw.standards).toEqual(['Traceable output']);
    expect('profile' in raw).toBe(false);
  });
});

describe('agents › listAgents', () => {
  it.each(['custom', 'marketplace'])('loads a BOM-prefixed Agent from %s without changing its definition', async (source) => {
    const dir = path.join(tmpDir, TEST_UID, source === 'custom' ? 'cloud' : 'local/marketplace', 'agents', 'bom-agent');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'agent.json');
    const bytes = Buffer.from('\uFEFF' + JSON.stringify({ agent_id: 'bom-agent', name: 'Fixture', workflow: 'Preserve this workflow' }));
    fs.writeFileSync(file, bytes);
    const a = await loadAgents();
    expect(await a.listAgentSummaries()).toMatchObject([{ agent_id: 'bom-agent', name: 'Fixture', source }]);
    expect(await a.listAgents()).toMatchObject([{ agent_id: 'bom-agent', workflow: 'Preserve this workflow', source }]);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('returns empty when both dirs are missing', async () => {
    const a = await loadAgents();
    expect(await a.listAgents()).toEqual([]);
  });

  it('returns startup summaries without workflow, profile, memory or skill metadata', async () => {
    writeCustomAgent('brief', {
      name: 'Brief Agent',
      category: 'data',
      workflow: 'This must stay off the chat-first payload.',
      runtime: { kind: 'cli', cli: 'codex' },
      skill_list: ['skill-creator'],
    });
    const a = await loadAgents();
    a.setAgentEnabledForActiveUser('brief', false);

    const [summary] = await a.listAgentSummaries();

    expect(summary).toMatchObject({
      agent_id: 'brief',
      name: 'Brief Agent',
      source: 'custom',
      category: 'data',
      runtime: { kind: 'cli', cli: 'codex' },
      enabled: false,
    });
    expect(summary).not.toHaveProperty('workflow');
    expect(summary).not.toHaveProperty('profile');
    expect(summary).not.toHaveProperty('skill_list');

    const [searchListing] = await a.listAgentSearchListings();
    expect(searchListing).toMatchObject({
      agent_id: 'brief',
      name: 'Brief Agent',
      runtime: { kind: 'cli', cli: 'codex' },
      description_zh: '',
      description_en: 'Test agent',
      enabled: false,
    });
    expect(searchListing).not.toHaveProperty('workflow');
    expect(searchListing).not.toHaveProperty('profile');
  });

  it('lists custom and builtin with correct source', async () => {
    writeCustomAgent('c1', { name: 'Cust' });
    const builtinB1 = path.join(builtinAgentsDir(), 'b1');
    fs.mkdirSync(builtinB1, { recursive: true });
    fs.writeFileSync(path.join(builtinB1, 'agent.json'), JSON.stringify({
      agent_id: 'b1', name: 'Built', description: '', workflow: '',
      created_at: '', updated_at: '',
    }));
    const a = await loadAgents();
    const list = await a.listAgents();
    const sources = Object.fromEntries(list.map((x) => [x.agent_id, x.source]));
    expect(sources).toEqual({ c1: 'custom', b1: 'marketplace' });
  });

  it('marketplace wins when custom has same id', async () => {
    writeCustomAgent('dup', { name: 'CustDup' });
    const builtinDup = path.join(builtinAgentsDir(), 'dup');
    fs.mkdirSync(builtinDup, { recursive: true });
    fs.writeFileSync(path.join(builtinDup, 'agent.json'), JSON.stringify({
      agent_id: 'dup', name: 'BuiltDup',
    }));
    const a = await loadAgents();
    const list = await a.listAgents();
    const match = list.filter((x) => x.agent_id === 'dup');
    expect(match).toHaveLength(1);
    expect(match[0].source).toBe('marketplace');
    expect(match[0].name).toBe('BuiltDup');
  });
});

describe('agents › getAgent', () => {
  it('returns null for missing id', async () => {
    const a = await loadAgents();
    expect(await a.getAgent('ghost')).toBeNull();
    expect(await a.getAgent('')).toBeNull();
    expect(await a.getAgent(null)).toBeNull();
  });

  it('returns the custom agent when present', async () => {
    writeCustomAgent('abc', { name: 'A', description: 'D' });
    const a = await loadAgents();
    const agent = await a.getAgent('abc');
    expect(agent?.name).toBe('A');
    expect(agent?.source).toBe('custom');
  });

  it('exposes legacy workflow skill ids as display names', async () => {
    writeSkillOnDisk('16e1bfcb3426', 'agent-creator');
    writeCustomAgent('abc', {
      name: 'A',
      workflow: 'skill: follow the `16e1bfcb3426` skill',
    });
    const a = await loadAgents();
    const agent = await a.getAgent('abc');
    expect(agent?.workflow).toBe('`agent-creator` skill');
  });
});

describe('agents › updateCustomAgent', () => {
  it('keeps concurrent model and permission edits when the Agent is reopened', async () => {
    writeCustomAgent('abc', {
      name: 'Runtime settings',
      runtime: {
        kind: 'cli', cli: 'codex', model_override: 'previous-model',
        thinking_level: 'high', custom_args: ['--profile', 'review'],
      },
    });
    const a = await loadAgents();

    await Promise.all([
      a.updateCustomAgent('abc', { cli_runtime_patch: { cli: 'codex', model_override: 'new-model' } }),
      a.updateCustomAgent('abc', { cli_runtime_patch: { cli: 'codex', permission_policy: 'ask' } }),
    ]);

    expect((await a.getAgent('abc'))?.runtime).toEqual({
      kind: 'cli', cli: 'codex', model_override: 'new-model', permission_policy: 'ask',
      custom_args: ['--profile', 'review'],
    });
  });

  it('rejects a setting from an old CLI or model and accepts edits after reopening', async () => {
    writeCustomAgent('abc', { name: 'Runtime settings', runtime: { kind: 'cli', cli: 'claude' } });
    const a = await loadAgents();
    await a.updateCustomAgent('abc', { runtime: { kind: 'cli', cli: 'codex', model_override: 'new-model' } });

    await expect(a.updateCustomAgent('abc', {
      cli_runtime_patch: { cli: 'claude', permission_policy: 'full_access' },
    })).rejects.toThrow('CLI runtime settings have changed');
    await expect(a.updateCustomAgent('abc', {
      cli_runtime_patch: { cli: 'codex', expected_model: 'previous-model', thinking_level: 'high' },
    })).rejects.toThrow('CLI runtime settings have changed');
    expect((await a.getAgent('abc'))?.runtime).toEqual({ kind: 'cli', cli: 'codex', model_override: 'new-model' });

    await a.updateCustomAgent('abc', {
      cli_runtime_patch: { cli: 'codex', expected_model: 'new-model', thinking_level: 'low' },
    });
    expect((await a.getAgent('abc'))?.runtime).toEqual({
      kind: 'cli', cli: 'codex', model_override: 'new-model', thinking_level: 'low',
    });
  });

  it('updates only the supplied fields', async () => {
    writeCustomAgent('abc', { name: 'Old', description: 'oldDesc', workflow: 'wf' });
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', { description: 'newDesc' });
    expect(updated?.name).toBe('Old');  // preserved
    expect(updated?.description_en).toBe('newDesc');
    expect(updated?.workflow).toBe('wf');  // preserved
  });

  it('rejects explicit guidance overflow without changing the file', async () => {
    writeCustomAgent('abc', { name: 'Old', standards: ['Keep'] });
    const file = path.join(customAgentsDir(), 'abc', 'agent.json');
    const before = fs.readFileSync(file, 'utf8');
    const a = await loadAgents();

    await expect(a.updateCustomAgent('abc', {
      standards: Array.from({ length: 6 }, (_, index) => `Check ${index + 1}`),
    })).rejects.toThrow(/standards exceeds the maximum of 5 items/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('preserves legacy over-limit guidance during an unrelated update', async () => {
    const legacy = Array.from({ length: 6 }, (_, index) => `Legacy ${index + 1}`);
    writeCustomAgent('abc', { name: 'Old', knowhow: legacy });
    const a = await loadAgents();

    const updated = await a.updateCustomAgent('abc', { description: 'new description' });
    expect(updated?.profile?.knowhow).toEqual(legacy);
    const raw = JSON.parse(fs.readFileSync(
      path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8',
    ));
    expect(raw.knowhow).toEqual(legacy);
  });

  it('finishes an in-flight rename against the account that started it', async () => {
    writeCustomAgent('abc', { name: 'Old' });
    const otherUid = 'u2';
    const otherAgentDir = path.join(tmpDir, otherUid, 'cloud', 'agents', 'abc');
    fs.mkdirSync(otherAgentDir, { recursive: true });
    fs.writeFileSync(path.join(otherAgentDir, 'agent.json'), JSON.stringify({
      agent_id: 'abc',
      name: 'Other',
      description: 'Other account agent',
      workflow: '',
    }));
    const membersFiles = new Map<string, string>();
    for (const [uid, name] of [[TEST_UID, 'Old'], [otherUid, 'Other']] as const) {
      const chatsDir = path.join(tmpDir, uid, 'cloud', 'chats');
      const cid = `chat-${uid}`;
      const chatDir = path.join(chatsDir, cid);
      fs.mkdirSync(chatDir, { recursive: true });
      fs.writeFileSync(path.join(chatsDir, '_index.json'), JSON.stringify([
        { conversation_id: cid },
      ]));
      const membersFile = path.join(chatDir, 'members.json');
      fs.writeFileSync(membersFile, JSON.stringify({
        version: 1,
        actors: [{
          kind: 'agent',
          id: 'abc',
          name,
          joined_at: '2026-07-24T00:00:00.000Z',
        }],
      }));
      membersFiles.set(uid, membersFile);
    }

    const a = await loadAgents();
    const rename = a.updateCustomAgent('abc', { name: 'Renamed' });
    const users = await import('../../../src/main/features/users');
    users.activateUser(otherUid);
    await rename;

    expect(JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8')).name)
      .toBe('Renamed');
    expect(JSON.parse(fs.readFileSync(path.join(otherAgentDir, 'agent.json'), 'utf8')).name)
      .toBe('Other');
    expect(JSON.parse(fs.readFileSync(membersFiles.get(TEST_UID)!, 'utf8')).actors[0].name)
      .toBe('Renamed');
    expect(JSON.parse(fs.readFileSync(membersFiles.get(otherUid)!, 'utf8')).actors[0].name)
      .toBe('Other');
  });

  it('routes a single description update by current UI language, preserving historical other-language text', async () => {
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage('zh');
    writeCustomAgent('abc', { name: 'Old', description: 'old English', workflow: 'wf' });
    const a = await loadAgents();

    const updated = await a.updateCustomAgent('abc', { description: 'plain English while UI is zh' });

    expect(updated?.description_zh).toBe('plain English while UI is zh');
    expect(updated?.description_en).toBe('old English');
    const raw = JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8'));
    expect(raw.description_zh).toBe('plain English while UI is zh');
    expect(raw.description_en).toBe('old English');
    expect(raw).not.toHaveProperty('description');
  });

  it('normalizes workflow skill references on update', async () => {
    writeSkillOnDisk('efb0fe5d9664', 'skill-creator');
    writeCustomAgent('abc', { name: 'Old', workflow: 'wf' });
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', {
      workflow: 'skill: follow the efb0fe5d9664 skill',
    });
    expect(updated?.workflow).toBe('`skill-creator` skill');
    const file = path.join(customAgentsDir(), 'abc', 'agent.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).workflow).toBe('`skill-creator` skill');
  });

  it('backfills empty name to the localized no-space fallback', async () => {
    writeCustomAgent('abc', { name: 'Old' });
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', { name: '' });
    expect(updated?.name).toBe('UntitledAgent');
  });

  it('rejects renaming to a reserved name', async () => {
    writeCustomAgent('abc', { name: 'Old' });
    const a = await loadAgents();
    await expect(a.updateCustomAgent('abc', { name: '指挥官' })).rejects.toThrow(/reserved/i);
    // File on disk should still hold the old name.
    const after = await a.getAgent('abc');
    expect(after?.name).toBe('Old');
  });

  it('rejects renaming past the unified display-width limit', async () => {
    writeCustomAgent('abc', { name: 'Old' });
    const a = await loadAgents();

    await expect(a.updateCustomAgent('abc', { name: '中'.repeat(31) }))
      .rejects.toMatchObject({ code: 'E_AGENT_NAME_TOO_LONG' });
    const after = await a.getAgent('abc');
    expect(after?.name).toBe('Old');
  });

  it('allows swapping which CLI backs a CLI agent (cli → cli)', async () => {
    writeCustomAgent('abc', {
      name: 'N',
      runtime: { kind: 'cli', cli: 'claude' },
    } as any);
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', {
      runtime: { kind: 'cli', cli: 'codex' },
    } as any);
    expect(updated?.runtime).toEqual({ kind: 'cli', cli: 'codex' });
  });

  it('locks runtime kind: cli agent cannot revert to in_process', async () => {
    writeCustomAgent('abc', {
      name: 'N',
      runtime: { kind: 'cli', cli: 'claude' },
    } as any);
    const a = await loadAgents();
    // Attempt with explicit null (drop) — should be ignored.
    const r1 = await a.updateCustomAgent('abc', { runtime: null } as any);
    expect(r1?.runtime).toEqual({ kind: 'cli', cli: 'claude' });
    // Attempt with kind:'in_process' — also ignored.
    const r2 = await a.updateCustomAgent('abc', {
      runtime: { kind: 'in_process' },
    } as any);
    expect(r2?.runtime).toEqual({ kind: 'cli', cli: 'claude' });
  });

  it('locks runtime kind: in_process agent cannot become cli post-create', async () => {
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    const r = await a.updateCustomAgent('abc', {
      runtime: { kind: 'cli', cli: 'claude' },
    } as any);
    expect(r?.runtime).toBeUndefined();
  });

  it('strips prompt-owned updates on a CLI agent', async () => {
    writeCustomAgent('abc', {
      name: 'N',
      runtime: { kind: 'cli', cli: 'claude' },
    } as any);
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', {
      workflow: 'should be ignored',
      skill_list: ['x'],
      knowhow: Array.from({ length: 6 }, (_, index) => `Ignored capability ${index + 1}`),
      standards: Array.from({ length: 6 }, (_, index) => `Ignored check ${index + 1}`),
      profile: {
        knowhow: ['legacy should be ignored'],
        standards: ['legacy should be ignored'],
      },
    });
    expect(updated?.workflow).toBe('');
    expect('skill_list' in (updated as any)).toBe(false);
    expect(updated?.profile?.knowhow).toBeUndefined();
    expect(updated?.profile?.standards).toBeUndefined();

    const raw = JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8'));
    expect(raw).not.toHaveProperty('knowhow');
    expect(raw).not.toHaveProperty('standards');
    expect(raw).not.toHaveProperty('profile');
  });

  it('coerces non-string values to empty string', async () => {
    writeCustomAgent('abc', { name: 'N', description: 'D' });
    const a = await loadAgents();
    // Non-string `description` becomes empty (`'42'.trim()` would not pass
    // the typeof guard in resolveBilingualDescription's caller). Persisted
    // legacy "D" survives → migrates to description_en.
    const updated = await a.updateCustomAgent('abc', { description: 42 as any });
    // The legacy `description` update of `42` is skipped (not a string);
    // the persisted "D" still in JSON migrates to description_en on read.
    expect(updated?.description_en).toBe('D');
  });

  it('returns null for missing agent', async () => {
    const a = await loadAgents();
    expect(await a.updateCustomAgent('ghost', { name: 'x' })).toBeNull();
  });

  it('writes skill_list array and round-trips through normalize', async () => {
    writeSkillOnDisk('s1');
    writeSkillOnDisk('s2');
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', { skill_list: ['s1', 's2'] });
    expect(updated?.skill_list).toEqual(['s1', 's2']);
    const reread = await a.getAgent('abc');
    expect(reread?.skill_list).toEqual(['s1', 's2']);
  });

  it('writes tool_list with replace, explicit-zero, omit, and drop semantics', async () => {
    writeCustomAgent('abc', { name: 'N', tool_list: ['web'] });
    const a = await loadAgents();

    const replaced = await a.updateCustomAgent('abc', {
      tool_list: ['workspace', 'workspace.read', 'pdf'],
    });
    expect(replaced?.tool_list).toEqual(['workspace', 'office.pdf']);

    const omitted = await a.updateCustomAgent('abc', { description: 'unchanged tools' });
    expect(omitted?.tool_list).toEqual(['workspace', 'office.pdf']);

    const zero = await a.updateCustomAgent('abc', { tool_list: [] });
    expect(zero?.tool_list).toEqual([]);

    const dropped = await a.updateCustomAgent('abc', { tool_list: null });
    expect(dropped).not.toHaveProperty('tool_list');
  });

  it('rejects unknown, host-managed, or runtime-only tool groups without changing the file', async () => {
    writeCustomAgent('abc', { name: 'N', tool_list: ['web'] });
    const a = await loadAgents();

    await expect(a.updateCustomAgent('abc', { tool_list: ['context', 'management', 'not-real'] }))
      .rejects.toThrow(/host-managed, or runtime-only tool groups/);
    expect(JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8')).tool_list)
      .toEqual(['web']);
  });

  it('rejects a parsed invalid <tools> edit atomically instead of applying sibling fields', async () => {
    writeCustomAgent('abc', { name: 'Before', workflow: 'Old workflow.', tool_list: ['web'] });
    const a = await loadAgents();
    const fields = a.extractAgentFieldBlocks([
      '<agent>',
      '<name>After</name>',
      '<workflow>New workflow.</workflow>',
      '<tools>workspace.read\nmanagement</tools>',
      '</agent>',
    ].join('\n')).blocks[0];

    await expect(a.updateAgentSpec('abc', fields))
      .rejects.toThrow(/invalid, unknown, host-managed, or runtime-only tool groups: management/);
    const raw = JSON.parse(fs.readFileSync(
      path.join(customAgentsDir(), 'abc', 'agent.json'),
      'utf8',
    ));
    expect(raw).toMatchObject({ name: 'Before', workflow: 'Old workflow.', tool_list: ['web'] });
  });

  it('saves workflow examples without changing declared capabilities', async () => {
    writeCustomAgent('abc', { name: 'Before', workflow: 'Old workflow.', tool_list: ['web'] });
    const a = await loadAgents();
    const workflow = 'Explain how to use `write_file` without executing it.';
    const updated = await a.updateCustomAgent('abc', { name: 'After', workflow });
    expect(updated).toMatchObject({ name: 'After', workflow, tool_list: ['web'] });
    expect(await a.getAgent('abc')).toMatchObject({ name: 'After', workflow, tool_list: ['web'] });
  });

  it('writes inputs array and round-trips through normalize', async () => {
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    const inputs = [
      { id: 'kw', label: '关键词', type: 'text' as const, default: '', required: true },
      { id: 'lang', label: 'Lang', type: 'select' as const, default: 'zh',
        options: [{ value: 'zh', label: '中文' }, { value: 'en', label: 'EN' }] },
    ];
    const updated = await a.updateCustomAgent('abc', { inputs });
    expect(updated?.inputs).toHaveLength(2);
    expect(updated?.inputs?.[0].id).toBe('kw');
    const reread = await a.getAgent('abc');
    expect(reread?.inputs).toEqual(updated?.inputs);
  });

  it('null inputs drops the field entirely', async () => {
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    await a.updateCustomAgent('abc', { inputs: [
      { id: 'k', label: 'K', type: 'text' as const, default: '' },
    ]});
    await a.updateCustomAgent('abc', { inputs: null });
    const reread = await a.getAgent('abc');
    expect('inputs' in (reread as any)).toBe(false);
  });

  it('[] inputs persists as explicit zero (three-state)', async () => {
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', { inputs: [] });
    expect(updated?.inputs).toEqual([]);
    const reread = await a.getAgent('abc');
    expect(reread?.inputs).toEqual([]);
  });

  it('rejects malformed dependency entries without partially updating the Agent', async () => {
    writeSkillOnDisk('ok-1');
    writeSkillOnDisk('ok_2');
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    const file = path.join(customAgentsDir(), 'abc', 'agent.json');
    const before = fs.readFileSync(file, 'utf8');
    await expect(a.updateCustomAgent('abc', {
      name: 'MustNotSave', skill_list: ['ok-1', '../bad', 42 as any, 'ok_2'],
    })).rejects.toThrow(/unavailable Agent Skill dependencies/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('writes skill_list = [] as explicit zero (kept, not dropped)', async () => {
    writeSkillOnDisk('a');
    writeCustomAgent('abc', { name: 'N', skill_list: ['a'] });
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', { skill_list: [] });
    expect(updated?.skill_list).toEqual([]);
  });

  it('skill_list: null drops the field (revert to "no filter")', async () => {
    writeSkillOnDisk('a');
    writeSkillOnDisk('b');
    writeCustomAgent('abc', { name: 'N', skill_list: ['a', 'b'] });
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', { skill_list: null });
    expect('skill_list' in (updated as any)).toBe(false);
    // Raw file must also have the field removed, not preserved with old value.
    const raw = JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8'));
    expect('skill_list' in raw).toBe(false);
  });

  it('omitted skill_list leaves stored value untouched', async () => {
    writeCustomAgent('abc', { name: 'N', skill_list: ['keep-me'] });
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', { description: 'x' });
    expect(updated?.skill_list).toEqual(['keep-me']);
  });

  it('rejects unknown Skill dependencies and accepts a corrected retry', async () => {
    writeSkillOnDisk('known');
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    const file = path.join(customAgentsDir(), 'abc', 'agent.json');
    const before = fs.readFileSync(file, 'utf8');
    await expect(a.updateCustomAgent('abc', { name: 'MustNotSave', skill_list: ['known', 'ghost'] }))
      .rejects.toThrow(/unavailable Agent Skill dependencies/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    const updated = await a.updateCustomAgent('abc', { skill_list: ['known'] });
    expect(updated?.skill_list).toEqual(['known']);
  });

  it('rejects external-package Skills as durable dependencies without changing the Agent', async () => {
    writeExternalPackageSkill('pkg-tools', 'external-helper');
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    const file = path.join(customAgentsDir(), 'abc', 'agent.json');
    const before = fs.readFileSync(file, 'utf8');
    await expect(a.updateCustomAgent('abc', { skill_list: ['external-helper'] }))
      .rejects.toThrow(/unavailable Agent Skill dependencies/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('rechecks dependency enablement and installation on each explicit save', async () => {
    writeSkillOnDisk('dynamic-skill');
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    const file = path.join(customAgentsDir(), 'abc', 'agent.json');
    await a.updateCustomAgent('abc', { skill_list: ['dynamic-skill'] });
    const before = fs.readFileSync(file, 'utf8');
    const { setSkillEnabled } = await import('../../../src/main/features/component_enabled');
    setSkillEnabled(TEST_UID, 'dynamic-skill', false);
    await expect(a.updateCustomAgent('abc', { skill_list: ['dynamic-skill'] }))
      .rejects.toThrow(/unavailable Agent Skill dependencies/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    setSkillEnabled(TEST_UID, 'dynamic-skill', true);
    fs.rmSync(path.join(customSkillsDir(), 'dynamic-skill'), { recursive: true });
    await expect(a.updateCustomAgent('abc', { skill_list: ['dynamic-skill'] }))
      .rejects.toThrow(/unavailable Agent Skill dependencies/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    writeSkillOnDisk('new-skill', 'FreshHelper');
    expect((await a.updateCustomAgent('abc', { skill_list: ['FreshHelper'] }))?.skill_list)
      .toEqual(['new-skill']);
  });

  it('accepts the target own private dependency while rejecting a foreign owner', async () => {
    writeCustomAgent('abc', { name: 'N' });
    writeCustomAgent('other', { name: 'Other' });
    const paths = await import('../../../src/main/paths');
    const dir = path.join(paths.agentPrivateSkillsDir(TEST_UID, 'abc'), 'private-helper');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: PrivateHelper\ndescription: Own helper\nownerAgent: abc\n---\nUse the task data.');
    const a = await loadAgents();
    expect((await a.updateCustomAgent('abc', { skill_list: ['PrivateHelper'] }))?.skill_list)
      .toEqual(['private-helper']);
    const file = path.join(customAgentsDir(), 'other', 'agent.json');
    const before = fs.readFileSync(file, 'utf8');
    await expect(a.updateCustomAgent('other', { skill_list: ['private-helper'] }))
      .rejects.toThrow(/unavailable Agent Skill dependencies/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('resolves a shared Skill by provenance even when its name matches a System Skill', async () => {
    writeSkillOnDisk('custom-installer', 'package-installer');
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    expect((await a.updateCustomAgent('abc', { skill_list: ['package-installer'] }))?.skill_list)
      .toEqual(['custom-installer']);
  });

  it('keeps skill_list verbatim when all ids are known (no closure expansion)', async () => {
    writeSkillOnDisk('a');
    writeSkillOnDisk('b');
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    const updated = await a.updateCustomAgent('abc', { skill_list: ['a'] });
    // Skills are independent — listing 'a' must NOT pull in unrelated ids.
    expect(updated?.skill_list).toEqual(['a']);
  });

  it('updates category explicitly, preserves it when omitted, and drops it when cleared', async () => {
    writeCustomAgent('abc', { name: 'N', category: 'general' });
    const a = await loadAgents();

    const changed = await a.updateCustomAgent('abc', { category: 'DATA' });
    expect(changed?.category).toBe('data');
    expect(JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8')).category)
      .toBe('data');

    const preserved = await a.updateCustomAgent('abc', { description: 'new desc' });
    expect(preserved?.category).toBe('data');

    const cleared = await a.updateCustomAgent('abc', { category: '' });
    expect(cleared?.category).toBe('');
    expect('category' in JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8')))
      .toBe(false);
  });

  it('writes output_format only for explicit constrained modes and clears auto', async () => {
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();

    const autoCreated = await a.createCustomAgent({ name: 'AutoAgent', description: 'desc', output_format: 'auto' });
    expect('output_format' in (autoCreated as any)).toBe(false);
    expect('output_format' in JSON.parse(fs.readFileSync(path.join(customAgentsDir(), autoCreated!.agent_id, 'agent.json'), 'utf8')))
      .toBe(false);

    const constrained = await a.updateCustomAgent('abc', { output_format: 'artifact' });
    expect(constrained?.output_format).toBe('artifact');
    expect(JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8')).output_format)
      .toBe('artifact');

    const text = await a.updateCustomAgent('abc', { output_format: 'text' });
    expect(text?.output_format).toBe('text');
    expect(JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8')).output_format)
      .toBe('text');

    const cleared = await a.updateCustomAgent('abc', { output_format: 'auto' });
    expect('output_format' in (cleared as any)).toBe(false);
    expect('output_format' in JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'abc', 'agent.json'), 'utf8')))
      .toBe(false);
  });
});

describe('agents › appendAgentSkill', () => {
  it('appends a new skill id to skill_list (skips updateCustomAgent unknown-id filter)', async () => {
    // No writeSkillOnDisk — this skill is System B, not in SkillLoader specs.
    // appendAgentSkill must NOT drop it the way updateCustomAgent would.
    writeCustomAgent('abc', { name: 'N', skill_list: ['existing'] });
    const a = await loadAgents();
    const ok = await a.appendAgentSkill('abc', 'learned-via-reflection');
    expect(ok).toBe(true);
    const reread = await a.getAgent('abc');
    expect(reread?.skill_list).toEqual(['existing', 'learned-via-reflection']);
  });

  it('is a no-op when skill_list metadata is undefined', async () => {
    writeCustomAgent('abc', { name: 'N' }); // no skill_list
    const a = await loadAgents();
    const ok = await a.appendAgentSkill('abc', 'new-skill');
    expect(ok).toBe(false);
    const reread = await a.getAgent('abc');
    expect(reread?.skill_list).toBeUndefined();
  });

  it('is a no-op when skill id is already present', async () => {
    writeCustomAgent('abc', { name: 'N', skill_list: ['dup'] });
    const a = await loadAgents();
    const ok = await a.appendAgentSkill('abc', 'dup');
    expect(ok).toBe(false);
  });

  it('rejects invalid skill ids', async () => {
    writeCustomAgent('abc', { name: 'N', skill_list: [] });
    const a = await loadAgents();
    expect(await a.appendAgentSkill('abc', '../escape')).toBe(false);
    expect(await a.appendAgentSkill('abc', '')).toBe(false);
  });

  it('returns false for missing agent', async () => {
    const a = await loadAgents();
    expect(await a.appendAgentSkill('ghost', 'x')).toBe(false);
  });
});

describe('agents › custom agent memory', () => {
  it('updates an existing agent memory entry', async () => {
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();

    const added = await a.addCustomAgentMemory('abc', 'old delivery preference');
    expect(added.ok).toBe(true);
    const canonicalMemoryFile = path.join(tmpDir, TEST_UID, 'cloud', 'memory', 'agents', 'abc', 'MEMORY.md');
    const legacyMemoryFile = path.join(customAgentsDir(), 'abc', 'memory', 'MEMORY.md');
    expect(fs.readFileSync(canonicalMemoryFile, 'utf8')).toContain('old delivery preference');
    expect(fs.existsSync(legacyMemoryFile)).toBe(false);

    const updated = await a.updateCustomAgentMemory('abc', 'old delivery preference', 'new delivery preference');
    expect(updated.ok).toBe(true);
    expect(updated.entries).toEqual(['new delivery preference']);

    const reread = await a.getAgent('abc');
    expect(reread?.profile?.memory?.map((entry) => entry.title)).toEqual(['new delivery preference']);
  });

  it('reads legacy agent-dir memory while new writes use the shared memory scope', async () => {
    writeCustomAgent('abc', { name: 'N' });
    const legacyMemoryFile = path.join(customAgentsDir(), 'abc', 'memory', 'MEMORY.md');
    fs.mkdirSync(path.dirname(legacyMemoryFile), { recursive: true });
    fs.writeFileSync(legacyMemoryFile, 'legacy delivery preference', 'utf8');
    const a = await loadAgents();

    const reread = await a.getAgent('abc');
    expect(reread?.profile?.memory?.map((entry) => entry.title)).toEqual(['legacy delivery preference']);

    const added = await a.addCustomAgentMemory('abc', 'new delivery preference');
    expect(added.ok).toBe(true);
    expect(added.entries).toEqual(['legacy delivery preference', 'new delivery preference']);
    const canonicalMemoryFile = path.join(tmpDir, TEST_UID, 'cloud', 'memory', 'agents', 'abc', 'MEMORY.md');
    expect(fs.readFileSync(canonicalMemoryFile, 'utf8')).toContain('new delivery preference');
  });

  it('lets platform-installed agents edit user memory without mutating the installed spec', async () => {
    writePlatformAgent('platform-agent', { name: 'PlatformAgent' });
    const specFile = path.join(builtinAgentsDir(), 'platform-agent', 'agent.json');
    const beforeSpec = fs.readFileSync(specFile, 'utf8');
    const a = await loadAgents();

    const added = await a.addCustomAgentMemory('platform-agent', 'old platform preference');
    expect(added.ok).toBe(true);
    const canonicalMemoryFile = path.join(tmpDir, TEST_UID, 'cloud', 'memory', 'agents', 'platform-agent', 'MEMORY.md');
    expect(fs.readFileSync(canonicalMemoryFile, 'utf8')).toContain('old platform preference');
    expect(fs.readFileSync(specFile, 'utf8')).toBe(beforeSpec);

    const updated = await a.updateCustomAgentMemory('platform-agent', 'old platform preference', 'new platform preference');
    expect(updated.ok).toBe(true);
    expect(updated.entries).toEqual(['new platform preference']);

    const reread = await a.getAgent('platform-agent');
    expect(reread?.source).toBe('marketplace');
    expect(reread?.profile?.memory?.map((entry) => entry.title)).toEqual(['new platform preference']);

    const removed = await a.removeCustomAgentMemory('platform-agent', 'new platform preference');
    expect(removed.ok).toBe(true);
    expect(removed.entries).toEqual([]);
    expect(fs.readFileSync(specFile, 'utf8')).toBe(beforeSpec);
  });

  it.each(['claude', 'codex'])(
    'supports detail-memory add, update, read, and remove for %s CLI agents', async (cli) => {
      writeCustomAgent('cli-agent', {
        name: 'CliAgent',
        runtime: { kind: 'cli', cli },
      });
      const a = await loadAgents();

      const added = await a.addCustomAgentMemory('cli-agent', 'new external memory');
      expect(added).toMatchObject({ ok: true, entries: ['new external memory'] });
      const canonicalMemoryFile = path.join(
        tmpDir, TEST_UID, 'cloud', 'memory', 'agents', 'cli-agent', 'MEMORY.md',
      );
      expect(fs.readFileSync(canonicalMemoryFile, 'utf8')).toBe('new external memory');
      expect((await a.getAgent('cli-agent'))?.profile?.memory?.map((entry) => entry.title))
        .toEqual(['new external memory']);

      const updated = await a.updateCustomAgentMemory(
        'cli-agent', 'new external memory', 'updated external memory',
      );
      expect(updated).toMatchObject({ ok: true, entries: ['updated external memory'] });
      expect(fs.readFileSync(canonicalMemoryFile, 'utf8')).toBe('updated external memory');

      const removed = await a.removeCustomAgentMemory('cli-agent', 'updated external memory');
      expect(removed).toMatchObject({ ok: true, entries: [] });
      expect((await a.getAgent('cli-agent'))?.profile?.memory ?? []).toEqual([]);
    },
  );

  it.each(['openclaw', 'opencode', 'hermes'])(
    'keeps stored Agent memory hidden and read-only for unsupported %s CLI agents', async (cli) => {
      writeCustomAgent('cli-agent', {
        name: 'CliAgent',
        runtime: { kind: 'cli', cli },
      });
      const memory = await import('../../../src/main/features/memory');
      expect(memory.addAgentEntry(TEST_UID, 'cli-agent', 'preserved private memory'))
        .toMatchObject({ ok: true });
      const canonicalMemoryFile = path.join(
        tmpDir, TEST_UID, 'cloud', 'memory', 'agents', 'cli-agent', 'MEMORY.md',
      );
      const a = await loadAgents();

      expect((await a.getAgent('cli-agent'))?.profile?.memory).toBeUndefined();
      for (const result of [
        await a.addCustomAgentMemory('cli-agent', 'must not be added'),
        await a.updateCustomAgentMemory('cli-agent', 'preserved private memory', 'must not replace'),
        await a.removeCustomAgentMemory('cli-agent', 'preserved private memory'),
      ]) {
        expect(result).toMatchObject({
          ok: false,
          error: expect.stringContaining('only for Claude and Codex'),
        });
      }
      expect(fs.readFileSync(canonicalMemoryFile, 'utf8')).toBe('preserved private memory');
    },
  );

  it('supports platform-installed external CLI memory without mutating its installed spec', async () => {
    writePlatformAgent('platform-cli', {
      name: 'PlatformCli',
      runtime: { kind: 'cli', cli: 'codex' },
    });
    const specFile = path.join(builtinAgentsDir(), 'platform-cli', 'agent.json');
    const beforeSpec = fs.readFileSync(specFile, 'utf8');
    const a = await loadAgents();

    const added = await a.addCustomAgentMemory('platform-cli', 'new external memory');
    expect(added).toMatchObject({ ok: true, entries: ['new external memory'] });
    const canonicalMemoryFile = path.join(tmpDir, TEST_UID, 'cloud', 'memory', 'agents', 'platform-cli', 'MEMORY.md');
    expect(fs.readFileSync(canonicalMemoryFile, 'utf8')).toBe('new external memory');
    expect((await a.getAgent('platform-cli'))?.profile?.memory?.map((entry) => entry.title))
      .toEqual(['new external memory']);
    expect(fs.readFileSync(specFile, 'utf8')).toBe(beforeSpec);
  });
});

describe('agents › blocking edit-chat failure recovery', () => {
  it.each([
    ['积分不足', '已完成的智能体说明。', false, true],
    ['fetch failed', '已生成的配置预览。', false, true],
    ['user stopped the edit', 'A partial edit.', true, false],
  ])('persists partial model text before %s', async (error, partial, aborted, failed) => {
    writeCustomAgent('abc', { name: 'Agent A', workflow: 'Do the work.' });
    await failNextBlockingAgentChat(partial, error, aborted);
    const a = await loadAgents();

    const result = await a.sendToAgentEditChat('u1', 'abc', '更新智能体');
    expect(result).toMatchObject({ ok: false, error });
    expect(result.message).toContain(partial);
    expect(result.message).toContain(error);

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.at(-1)?.content).toContain(partial);
    expect(rows.at(-1)?.content).toContain(error);
    expect(rows.at(-1)?.failed).toBe(failed);
  });
});

it('restores legacy Agent edit failures from the last runtime receipt without rewriting history', async () => {
  const agents = await loadAgents();
  const receipt = (data: object) => ({
    type: 'event', event: { stream: 'runtime', data: { phase: 'end', ...data } },
  });
  const error = receipt({ status: 'error', errored: true, aborted: false });
  const completed = receipt({ status: 'success', errored: false, aborted: false });
  const aborted = receipt({ status: 'error', errored: false, aborted: true });
  const rows = [
    { role: 'assistant', content: 'Interrupted edit', process: [error] },
    { role: 'assistant', content: 'Edited successfully', process: [error, completed] },
    { role: 'assistant', content: 'User stopped the edit', process: [aborted] },
    { role: 'assistant', content: 'Model response failed: hypothetical example' },
  ];
  const source = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  const directory = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc');
  fs.mkdirSync(directory, { recursive: true });
  const chatPath = path.join(directory, 'chat.jsonl');
  fs.writeFileSync(chatPath, source);

  expect(await agents.getAgentChatMessages(TEST_UID, 'abc')).toEqual([
    { ...rows[0], failed: true }, ...rows.slice(1),
  ]);
  expect(fs.readFileSync(chatPath, 'utf8')).toBe(source);
});

describe('agents › streamSendToAgentEditChat synthesized progress', () => {
  beforeEach(async () => {
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage('zh');
  });

  it('emits progress events for each field block extracted from the final text', async () => {
    streamImpl.current = async function* () {
      yield {
        type: 'final',
        text: '<agent><workflow>step 1</workflow><skills>\nalpha\n</skills></agent>',
      };
    };
    writeSkillOnDisk('alpha');
    writeCustomAgent('abc', { name: 'N' });

    const a = await loadAgents();
    const events: any[] = [];
    for await (const ev of a.streamSendToAgentEditChat('u1', 'abc', 'hi')) {
      events.push(ev);
    }

    const progressTexts = events.filter((e) => e.type === 'progress').map((e) => e.text);
    expect(progressTexts).toContain('▶ 更新 工作流程');
    expect(progressTexts).toContain('▶ 更新技能 · alpha');

    // Synthesized events must land in the persisted process field too, so
    // history reload paints the same rail.
    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc', 'chat.jsonl');
    const lines = fs.readFileSync(chatPath, 'utf8').trim().split('\n');
    const assistantMsg = JSON.parse(lines[lines.length - 1]);
    expect(assistantMsg.role).toBe('assistant');
    expect(Array.isArray(assistantMsg.process)).toBe(true);
    const persistedTexts = assistantMsg.process.map((p: any) => p.text);
    expect(persistedTexts).toContain('▶ 更新 工作流程');
    expect(persistedTexts).toContain('▶ 更新技能 · alpha');
  });

  it('emits a clear-skills line when workflow declares zero skills', async () => {
    streamImpl.current = async function* () {
      yield { type: 'final', text: '<agent><skills>\n\n</skills></agent>' };
    };
    writeCustomAgent('abc', { name: 'N' });

    const a = await loadAgents();
    const events: any[] = [];
    for await (const ev of a.streamSendToAgentEditChat('u1', 'abc', 'hi')) {
      events.push(ev);
    }
    expect(events.filter((e) => e.type === 'progress').map((e) => e.text))
      .toContain('▶ 清空技能');
  });

  it('does not synthesize progress events when no field blocks are present', async () => {
    streamImpl.current = async function* () {
      yield { type: 'final', text: 'just a plain reply' };
    };
    writeCustomAgent('abc', { name: 'N' });

    const a = await loadAgents();
    const events: any[] = [];
    for await (const ev of a.streamSendToAgentEditChat('u1', 'abc', 'hi')) {
      events.push(ev);
    }
    // Only the final event should fire — no progress noise.
    expect(events.filter((e) => e.type === 'progress')).toHaveLength(0);
  });

  it.each([
    ['tools', '<tools>workspace.read\nmanagement</tools>', 'invalid, unknown, host-managed, or runtime-only tool groups: management'],
    ['Skills', '<tools>workspace.read\nweb</tools><skills>package-installer</skills>', 'unavailable Agent Skill dependencies'],
  ])('keeps a newly staged Agent unchanged after invalid edit-chat %s and applies the corrected retry', async (_kind, dependencies, errorText) => {
    const a = await loadAgents();
    const staged = await a.createCustomAgent({
      name: 'EditChatResearcher',
      description: 'Researches current public sources.',
      category: 'general',
    });
    expect(staged?.tool_list).toEqual([]);
    const agentId = staged?.agent_id || '';
    const file = path.join(customAgentsDir(), agentId, 'agent.json');
    const before = fs.readFileSync(file, 'utf8');

    streamImpl.current = async function* () {
      yield {
        type: 'final',
        text: [
          'Configured.',
          '<agent>',
          '<name>MustNotPersist</name>',
          '<workflow>### 1. Research\n- `web_search(query)` finds current evidence.</workflow>',
          dependencies,
          '</agent>',
        ].join('\n'),
      };
    };
    const rejectedEvents: any[] = [];
    for await (const event of a.streamSendToAgentEditChat(TEST_UID, agentId, '完善网页研究流程')) {
      rejectedEvents.push(event);
    }

    expect(rejectedEvents).toContainEqual(expect.objectContaining({
      type: 'error',
      text: expect.stringContaining(errorText),
    }));
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect((await a.getAgent(agentId))?.name).toBe('EditChatResearcher');
    expect((await a.getAgent(agentId))?.tool_list).toEqual([]);

    let seenOpts: any = null;
    streamImpl.current = async function* (opts: any) {
      seenOpts = opts;
      yield {
        type: 'final',
        text: [
          'The research workflow is ready.',
          '<agent>',
          '<workflow>### 1. Research\n- `web_search(query)` finds current evidence.\n\n### 2. Deliver\n- Return cited findings.</workflow>',
          '<tools>workspace.read\nweb</tools>',
          '<category>data</category>',
          '</agent>',
        ].join('\n'),
      };
    };
    const retryEvents: any[] = [];
    for await (const event of a.streamSendToAgentEditChat(TEST_UID, agentId, '补齐网页研究能力')) {
      retryEvents.push(event);
    }

    expect(retryEvents).toContainEqual(expect.objectContaining({
      type: 'final',
      text: 'The research workflow is ready.',
      updated: expect.objectContaining({
        tool_list: ['workspace.read', 'web'],
        category: 'data',
      }),
    }));
    expect(seenOpts.systemSkillList).toEqual(['agent-creator']);
    expect(seenOpts.agentToolDependencyAuthoring).toBe(true);
    const stored = await a.getAgent(agentId);
    expect(stored).toMatchObject({
      agent_id: agentId,
      name: 'EditChatResearcher',
      tool_list: ['workspace.read', 'web'],
      category: 'data',
    });
    expect(stored?.workflow).toContain('web_search(query)');
    expect(fs.readdirSync(customAgentsDir())).toEqual([agentId]);

    const { createToolSurfaceController, catalogedToolNames } = await import(
      '../../../src/main/model/core-agent/tool-surface'
    );
    const surface = createToolSurfaceController({
      availableToolNames: catalogedToolNames().filter((name) => name !== 'tool_load'),
      configuredGroups: stored?.tool_list,
      scopedEligible: true,
      dynamicLoading: false,
    });
    expect(surface.activeToolNames()).toEqual(expect.arrayContaining([
      'read_files', 'grep_files', 'web_search', 'web_fetch',
    ]));
    for (const forbidden of ['write_file', 'bash', 'create_xlsx', 'tool_load']) {
      expect(surface.activeToolNames()).not.toContain(forbidden);
    }

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', agentId, 'chat.jsonl');
    const history = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(history.filter((row) => row.role === 'assistant')).toHaveLength(2);
    expect(history.at(-1)?.content).toBe('The research workflow is ready.');
    expect(JSON.stringify(history)).not.toContain('<agent>');
  });

  it.each(['completed', 'waiting_input'])('persists a %s runtime for live and restored edit chat', async (terminalStatus) => {
    streamImpl.current = async function* () {
      if (terminalStatus === 'completed') yield { type: 'final', text: 'done' };
      yield {
        type: 'event',
        event: {
          stream: 'agent_run_terminal',
          data: {
            result: 'success',
            terminal_status: terminalStatus,
            duration_ms: 42_000,
            provider_ms: 40_000,
            tool_ms: 2_000,
          },
        },
      };
    };
    writeCustomAgent('abc', { name: 'N' });

    const a = await loadAgents();
    const events: any[] = [];
    for await (const ev of a.streamSendToAgentEditChat('u1', 'abc', 'hi')) {
      events.push(ev);
    }

    expect(events).not.toContainEqual(expect.objectContaining({
      event: expect.objectContaining({ stream: 'agent_run_terminal' }),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        stream: 'runtime',
        data: expect.objectContaining({ phase: 'end', duration_ms: 42_000, status: terminalStatus === 'waiting_input' ? 'waiting_input' : 'success' }),
      }),
    }));

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.at(-1)?.content).toBe(terminalStatus === 'waiting_input' ? '' : 'done');
    const runtime = rows.at(-1)?.process?.find((item: any) => item.event?.stream === 'runtime');
    expect(runtime?.event?.data).toMatchObject({ phase: 'end', duration_ms: 42_000, status: terminalStatus === 'waiting_input' ? 'waiting_input' : 'success' });
  });

  it('persists an aborted fallback runtime when no terminal receipt arrives', async () => {
    const controller = new AbortController();
    controller.abort();
    streamImpl.current = async function* () {
      yield { type: 'delta', text: 'partial reply' };
    };
    writeCustomAgent('abc', { name: 'N' });

    const a = await loadAgents();
    for await (const _ev of a.streamSendToAgentEditChat('u1', 'abc', 'hi', {
      abortSignal: controller.signal,
    })) {
      // drain
    }

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const assistant = rows.at(-1);
    const runtime = assistant?.process?.find((item: any) => item.event?.stream === 'runtime');
    expect(assistant?.content).toContain('partial reply');
    expect(assistant?.content).toContain('(reply interrupted)');
    expect(runtime?.event?.data).toMatchObject({
      phase: 'end',
      status: 'error',
      aborted: true,
      errored: false,
    });
    expect(runtime?.event?.data?.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('keeps a stream reported as aborted out of Agent edit failure history', async () => {
    writeCustomAgent('abc', { name: 'N' });
    streamImpl.current = async function* () {
      yield { type: 'error', text: 'aborted', aborted: true };
    };
    const agents = await loadAgents();
    for await (const _event of agents.streamSendToAgentEditChat(TEST_UID, 'abc', 'Edit the workflow')) {
      // Drain the persisted result.
    }
    const history = await agents.getAgentChatMessages(TEST_UID, 'abc');
    expect(history.at(-1)).toMatchObject({ role: 'assistant', failed: false });
  });

  it('keeps non-CLI commentary in the process rail and final-answer deltas in the reply', async () => {
    streamImpl.current = async function* () {
      yield { type: 'delta', text: 'Inspect ', phase: 'commentary' };
      yield { type: 'delta', text: 'the agent.', phase: 'commentary' };
      yield { type: 'delta', text: 'Updated reply.', phase: 'final_answer' };
      yield { type: 'final', text: 'Updated reply.' };
    };
    writeCustomAgent('abc', { name: 'N' });

    const a = await loadAgents();
    const events: any[] = [];
    for await (const event of a.streamSendToAgentEditChat('u1', 'abc', 'hi')) {
      events.push(event);
    }

    expect(events.filter((event) => event.type === 'delta')).toEqual([
      { type: 'delta', text: 'Inspect ', phase: 'commentary' },
      { type: 'delta', text: 'the agent.', phase: 'commentary' },
      { type: 'delta', text: 'Updated reply.', phase: 'final_answer' },
    ]);
    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const assistant = rows.at(-1);
    expect(assistant?.content).toBe('Updated reply.');
    expect(assistant?.content).not.toContain('Inspect');
    expect(assistant?.process).toContainEqual({
      type: 'progress',
      text: 'Inspect the agent.',
      event: { stream: 'assistant', data: { phase: 'commentary' } },
    });
  });

  it('does not persist a discarded draft when a recovered edit chat is later interrupted', async () => {
    const controller = new AbortController(); controller.abort();
    streamImpl.current = async function* () {
      yield { type: 'delta', text: 'Checking the workflow.', phase: 'commentary' };
      yield { type: 'delta', text: 'Abandoned draft.', phase: 'final_answer' };
      yield { type: 'draft-discard', text: 'Abandoned draft.', keepChars: 0 };
      yield { type: 'delta', text: 'Latest partial.', phase: 'final_answer' };
    };
    writeCustomAgent('abc', { name: 'N' });
    const a = await loadAgents();
    for await (const _event of a.streamSendToAgentEditChat('u1', 'abc', 'hi', { abortSignal: controller.signal })) { /* drain */ }
    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.at(-1)?.content).toContain('Latest partial.');
    expect(rows.at(-1)?.content).not.toContain('Abandoned draft.');
    expect(JSON.stringify(rows.at(-1)?.process)).toContain('Checking the workflow.');
  });

  it('does not promote interrupted commentary into the assistant reply', async () => {
    const controller = new AbortController();
    controller.abort();
    streamImpl.current = async function* () {
      yield { type: 'delta', text: 'Checking the workflow.', phase: 'commentary' };
      yield { type: 'delta', text: 'Visible partial.', phase: 'final_answer' };
    };
    writeCustomAgent('abc', { name: 'N' });

    const a = await loadAgents();
    for await (const _event of a.streamSendToAgentEditChat('u1', 'abc', 'hi', {
      abortSignal: controller.signal,
    })) {
      // drain
    }

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const assistant = rows.at(-1);
    expect(assistant?.content).toContain('Visible partial.');
    expect(assistant?.content).toContain('(reply interrupted)');
    expect(assistant?.content).not.toContain('Checking the workflow.');
    expect(assistant?.process).toContainEqual(expect.objectContaining({
      text: 'Checking the workflow.',
      event: { stream: 'assistant', data: { phase: 'commentary' } },
    }));
  });

  it('uses modelText for the model while persisting short visible content', async () => {
    let seenOpts: any = null;
    streamImpl.current = async function* (opts: any) {
      seenOpts = opts;
      yield { type: 'final', text: 'done' };
    };
    writeCustomAgent('abc', { name: 'N' });

    const a = await loadAgents();
    for await (const _ev of a.streamSendToAgentEditChat('u1', 'abc', '帮我完善这个智能体', {
      modelText: '请基于名称和简介完善智能体工作流。',
    })) {
      // drain
    }

    expect(seenOpts.message).toBe('请基于名称和简介完善智能体工作流。');
    expect(Object.prototype.hasOwnProperty.call(seenOpts, 'skillList')).toBe(false);
    expect(seenOpts.systemSkillList).toEqual(['agent-creator']);
    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc', 'chat.jsonl');
    const first = JSON.parse(fs.readFileSync(chatPath, 'utf8').trim().split('\n')[0]);
    expect(first.role).toBe('user');
    expect(first.content).toBe('帮我完善这个智能体');
    expect(first.model_text).toBe('请基于名称和简介完善智能体工作流。');
  });

  it('keeps package/global Skills out of the Agent edit model call', async () => {
    let seenOpts: any = null;
    streamImpl.current = async function* (opts: any) {
      seenOpts = opts;
      yield { type: 'final', text: 'done' };
    };
    writeCustomAgent('abc', { name: 'N' });
    const externalRoot = writeExternalPackageSkill('pkg-tools', 'external-helper');

    const a = await loadAgents();
    for await (const _ev of a.streamSendToAgentEditChat('u1', 'abc', '帮我完善这个智能体')) {
      // drain
    }

    expect((seenOpts.extraTools || []).map((t: any) => t.name)).not.toContain('skill_search');
    expect(seenOpts.readOnlyExtraRoots).not.toContain(externalRoot);
    expect(seenOpts.agentToolDependencyAuthoring).toBe(true);
  });

  it.each([
    { language: 'zh' as const, message: 'Shorten the description.', patch: '<description>审查代码并报告风险。</description>', zh: '审查代码并报告风险。', en: 'Original English' },
    { language: 'en' as const, message: '把描述改短。', patch: '<description>Reviews code and reports risks.</description>', zh: '原有中文', en: 'Reviews code and reports risks.' },
    { language: 'zh' as const, message: '请同时更新中英文描述。', patch: '<description_zh>审查代码。</description_zh><description_en>Reviews code.</description_en>', zh: '审查代码。', en: 'Reviews code.' },
    { language: 'zh' as const, message: '只把英文简介改成更简短的版本。', patch: '<description_en>Reviews code.</description_en>', zh: '原有中文', en: 'Reviews code.' },
  ].flatMap(scenario => (['cli', 'in_process'] as const).map(kind => ({ ...scenario, kind }))))(
    'applies a $kind description edit with UI language $language: $message', async ({ kind, language, message, patch, zh, en }) => {
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage(language);
    let seenOpts: any = null;
    // Synthetic model output verifies prompt assembly and persistence, not model language quality.
    streamImpl.current = async function* (opts: any) {
      seenOpts = opts;
      yield { type: 'final', text: `<agent>${patch}</agent>` };
    };
    const runtime = kind === 'cli' ? { kind: 'cli', cli: 'codex' } : { kind: 'in_process' };
    writeCustomAgent('edited-agent', {
      name: 'Reviewer',
      description_zh: '原有中文',
      description_en: 'Original English',
      runtime,
    });

    const a = await loadAgents();
    const events: any[] = [];
    for await (const event of a.streamSendToAgentEditChat(TEST_UID, 'edited-agent', message)) {
      events.push(event);
    }

    expect(seenOpts.agentToolDependencyAuthoring).toBe(kind === 'cli' ? undefined : true);
    expect(seenOpts.systemSkillList).toEqual(['agent-creator']);
    expect(seenOpts.systemPrompt).not.toContain('bilingual `description`');
    const { buildLanguageDirective } = await import('../../../src/main/i18n');
    expect(seenOpts.systemPrompt).toContain(buildLanguageDirective(language));
    expect(seenOpts.systemPrompt).toContain('**Description (Chinese)**: 原有中文');
    expect(seenOpts.systemPrompt).toContain('**Description (English)**: Original English');
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'final', updated: expect.any(Object) }));
    const stored = JSON.parse(fs.readFileSync(path.join(customAgentsDir(), 'edited-agent', 'agent.json'), 'utf8'));
    expect(stored).toMatchObject({ name: 'Reviewer', description_zh: zh, description_en: en });
    expect((await a.getAgent('edited-agent'))?.runtime?.kind ?? 'in_process').toBe(kind);
  });

  it('passes edit-chat attachments into the model prompt and history', async () => {
    let seenOpts: any = null;
    streamImpl.current = async function* (opts: any) {
      seenOpts = opts;
      yield { type: 'final', text: 'read attachment' };
    };
    writeCustomAgent('abc', { name: 'N' });
    const attDir = path.join(tmpDir, TEST_UID, 'cloud', 'chat_attachments', 'agent-edit-abc');
    fs.mkdirSync(attDir, { recursive: true });
    fs.writeFileSync(path.join(attDir, 'brief.txt'), 'agent brief');

    const a = await loadAgents();
    for await (const _ev of a.streamSendToAgentEditChat('u1', 'abc', 'make changes', { attachments: ['brief.txt'] })) {
      // drain
    }

    expect(seenOpts.message).toContain('<attachments>');
    expect(seenOpts.message).toContain('brief.txt');
    expect(seenOpts.message).toContain('make changes');
    expect(seenOpts.readOnlyExtraRoots).toContain(attDir);

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'abc', 'chat.jsonl');
    const first = JSON.parse(fs.readFileSync(chatPath, 'utf8').trim().split('\n')[0]);
    expect(first.role).toBe('user');
    expect(first.attachments).toEqual(['brief.txt']);
    expect(first.attachment_cid).toBe('agent-edit-abc');
  });
});

describe('agents › deleteCustomAgent', () => {
  it('removes the agent directory', async () => {
    writeCustomAgent('victim');
    const a = await loadAgents();
    const ok = await a.deleteCustomAgent('victim');
    expect(ok).toBe(true);
    expect(fs.existsSync(path.join(customAgentsDir(), 'victim'))).toBe(false);
  });

  it('returns false for missing agent', async () => {
    const a = await loadAgents();
    expect(await a.deleteCustomAgent('ghost')).toBe(false);
  });

  it('rejects traversal ids without deleting sibling cloud resources', async () => {
    const protectedDir = path.join(tmpDir, TEST_UID, 'cloud', 'skills', 'protected-resource');
    fs.mkdirSync(protectedDir, { recursive: true });
    const protectedFile = path.join(protectedDir, 'SKILL.md');
    fs.writeFileSync(protectedFile, '# must survive');
    const a = await loadAgents();

    expect(await a.deleteCustomAgent('../skills/protected-resource')).toBe(false);
    expect(fs.readFileSync(protectedFile, 'utf8')).toBe('# must survive');
  });

  it('drops per-user agent chat dirs on delete', async () => {
    writeCustomAgent('victim');
    const chatDir = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'victim');
    fs.mkdirSync(chatDir, { recursive: true });
    fs.writeFileSync(path.join(chatDir, 'chat.jsonl'), '');
    const a = await loadAgents();
    await a.deleteCustomAgent('victim');
    expect(fs.existsSync(chatDir)).toBe(false);
  });

  it('purges the core-agent session jsonl so recreate starts fresh', async () => {
    writeCustomAgent('victim');
    const sessionDir = path.join(tmpDir, TEST_UID, 'cloud', 'sessions');
    fs.mkdirSync(sessionDir, { recursive: true });
    const sessionFile = path.join(sessionDir, 'agent-victim.jsonl');
    fs.writeFileSync(sessionFile, '{"role":"user","content":"old"}\n');

    const a = await loadAgents();
    await a.deleteCustomAgent('victim');
    expect(fs.existsSync(sessionFile)).toBe(false);
  });

  it('deletes only the active account Agent-owned state', async () => {
    writeCustomAgent('victim');
    const otherUid = 'u2';
    const currentAgentMemory = path.join(tmpDir, TEST_UID, 'cloud', 'memory', 'agents', 'victim', 'MEMORY.md');
    const otherAgentMemory = path.join(tmpDir, otherUid, 'cloud', 'memory', 'agents', 'victim', 'MEMORY.md');
    const currentChat = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'agent', 'victim');
    const otherChat = path.join(tmpDir, otherUid, 'cloud', 'chats', 'agent', 'victim');
    const currentSession = path.join(tmpDir, TEST_UID, 'cloud', 'sessions', 'agent-victim.jsonl');
    const otherSession = path.join(tmpDir, otherUid, 'cloud', 'sessions', 'agent-victim.jsonl');
    const currentRuntime = path.join(tmpDir, TEST_UID, 'local', 'config', 'agent-runtime.json');
    const otherRuntime = path.join(tmpDir, otherUid, 'local', 'config', 'agent-runtime.json');
    for (const [chat, session, memory, runtime] of [
      [currentChat, currentSession, currentAgentMemory, currentRuntime],
      [otherChat, otherSession, otherAgentMemory, otherRuntime],
    ]) {
      fs.mkdirSync(chat, { recursive: true });
      fs.writeFileSync(path.join(chat, 'chat.jsonl'), '{"role":"user"}\n');
      fs.mkdirSync(path.dirname(session), { recursive: true });
      fs.writeFileSync(session, '{"role":"user"}\n');
      fs.mkdirSync(path.dirname(memory), { recursive: true });
      fs.writeFileSync(memory, 'private preference');
      fs.mkdirSync(path.dirname(runtime), { recursive: true });
      fs.writeFileSync(runtime, JSON.stringify({
        version: 2,
        project_dirs: {
          victim: { path: path.join(tmpDir, 'project') },
          keep: { path: path.join(tmpDir, 'keep') },
        },
        resolved_models: {
          victim: {
            cli: 'claude',
            requested_model: 'sonnet',
            resolved_model: 'claude-sonnet-4-6',
            updated_at: '2026-08-04T00:00:00.000Z',
          },
          keep: {
            cli: 'claude',
            requested_model: 'opus',
            resolved_model: 'claude-opus-4-6',
            updated_at: '2026-08-04T00:00:00.000Z',
          },
        },
      }));
    }

    const a = await loadAgents();
    expect(await a.deleteCustomAgent('victim')).toBe(true);

    expect(fs.existsSync(currentChat)).toBe(false);
    expect(fs.existsSync(currentSession)).toBe(false);
    expect(fs.existsSync(currentAgentMemory)).toBe(false);
    expect(JSON.parse(fs.readFileSync(currentRuntime, 'utf8')).project_dirs.victim).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(currentRuntime, 'utf8')).project_dirs.keep).toBeDefined();
    expect(JSON.parse(fs.readFileSync(currentRuntime, 'utf8')).resolved_models.victim).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(currentRuntime, 'utf8')).resolved_models.keep).toBeDefined();
    expect(fs.existsSync(otherChat)).toBe(true);
    expect(fs.existsSync(otherSession)).toBe(true);
    expect(fs.existsSync(otherAgentMemory)).toBe(true);
    expect(JSON.parse(fs.readFileSync(otherRuntime, 'utf8')).project_dirs.victim).toBeDefined();
    expect(JSON.parse(fs.readFileSync(otherRuntime, 'utf8')).resolved_models.victim).toBeDefined();
  });

  it('does not delete existing tasks that reference the agent legacy field', async () => {
    writeCustomAgent('victim');
    const chatsDir = path.join(tmpDir, TEST_UID, 'cloud', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const taskFile = path.join(chatsDir, 'task1.jsonl');
    fs.writeFileSync(taskFile, '{"role":"user","content":"hi"}\n');
    fs.writeFileSync(path.join(chatsDir, '_index.json'), JSON.stringify([
      {
        conversation_id: 'task1',
        title: 'Task One',
        kind: 'normal',
        agent_id: 'victim',
        session_id: 'gconv-task1',
        created_at: '2026-06-01T10:00:00.000Z',
        updated_at: '2026-06-01T10:00:00.000Z',
      },
    ]));

    const a = await loadAgents();
    await a.deleteCustomAgent('victim');

    expect(fs.existsSync(taskFile)).toBe(true);
    const rows = JSON.parse(fs.readFileSync(path.join(chatsDir, '_index.json'), 'utf8'));
    expect(rows[0].deleted_at).toBeUndefined();
  });
});

describe('agents › buildAgentEditSystemPrompt', () => {
  it.each(['in_process', 'cli'] as const)('separates description language in the %s editor', async (kind) => {
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage('zh');
    const a = await loadAgents();
    const sys = a.buildAgentEditSystemPrompt({
      name: 'Reviewer',
      description_en: 'Reviews code.',
      runtime: kind === 'cli' ? { kind: 'cli', cli: 'codex' } : { kind: 'in_process' },
    });
    expect(sys).toContain('Fallback UI language: **Chinese (简体中文)**');
    expect(sys).toContain('a current explicit request about reply language');
    expect(sys).toContain('Agent and Skill descriptions instead follow the description-language rules in their owning creator Skill');
    expect(sys.indexOf('## User language')).toBeGreaterThan(sys.indexOf('## Runtime injection'));
    expect(sys).toContain('**Description (English)**: Reviews code.');
    if (kind === 'cli') {
      expect(sys).toContain('Apply a clear edit request directly');
      expect(sys).toContain('Ask only when necessary information is missing');
      expect(sys).toContain('neither `<operation>` nor `<agent_id>`');
      expect(sys).not.toMatch(/Editable here|Clarify what coding task|Iterate gradually/i);
    }
  });

  it('substitutes agent fields and drops the removed skills_list placeholder', async () => {
    const a = await loadAgents();
    const sys = await a.buildAgentEditSystemPrompt({
      name: 'Researcher',
      description: '一句话简介',
      icon: 'search',
      category: 'rnd',
      workflow: '1. step one\n2. step two',
      tool_list: ['workspace.read', 'web'],
      knowhow: ['Evidence synthesis'],
      standards: ['Every claim cites its source'],
    });
    expect(sys).toContain('Researcher');
    expect(sys).toContain('一句话简介');
    expect(sys).toContain('**Current icon**: search');
    expect(sys).not.toContain('Avatar icon candidates');
    expect(sys).not.toContain('$avatar_icon_catalog');
    expect(sys).not.toContain('sparkle, rocket, brain');
    expect(sys).toContain('step one');
    expect(sys).toContain('workspace.read\nweb');
    expect(sys).toContain('Evidence synthesis');
    expect(sys).toContain('Every claim cites its source');
    // Migration check: template no longer carries the redundant skills list.
    expect(sys).not.toContain('$skills_list');
    expect(sys).not.toContain('$category');
    expect(sys).not.toContain('$category_field_definition');
    expect(sys).not.toMatch(/##\s*可用的\s*skill/);
    // Not a user-message prefix anymore — no trailing input footer.
    expect(sys).not.toMatch(/##\s*用户的输入/);
  });

  it('falls back to (not provided) when fields are empty', async () => {
    const a = await loadAgents();
    const sys = await a.buildAgentEditSystemPrompt({});
    expect(sys).toContain('(not provided)');
    expect(sys).toMatch(/Current icon\*\*: \(not provided\)/);
  });
});

describe('agents › list cache invalidation', () => {
  it.each([
    ['custom', 'stamp', 'EPERM'],
    ['marketplace', 'stamp', 'EIO'],
    ['custom', 'enumerate', 'EACCES'],
    ['marketplace', 'enumerate', 'EBUSY'],
  ] as const)('retains private-free %s/%s diagnostics for %s without publishing a partial catalog', async (source, stage, code) => {
    const a = await loadAgents();
    const paths = await import('../../../src/main/paths');
    const dir = source === 'custom' ? customAgentsDir() : paths.userMarketplaceAgentsDir(TEST_UID);
    const file = path.join(dir, 'private-agent-canary', 'agent.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const raw = { agent_id: 'private-agent-canary', name: 'Private name canary' };
    fs.writeFileSync(file, JSON.stringify(raw));
    const warn = loggerSpies.byName.get('agents')!.warn;
    warn.mockClear();
    const privateError = Object.assign(new Error('private-error-canary'), { code, path: file });
    const stamp = fs.statSync.bind(fs);
    const readdir = fs.promises.readdir.bind(fs.promises);
    const spy = stage === 'stamp'
      ? vi.spyOn(createRequire(import.meta.url)('node:fs'), 'statSync').mockImplementation((...args: any[]) => {
        if (args[0] === dir) throw privateError;
        return (stamp as any)(...args);
      })
      : vi.spyOn(fs.promises, 'readdir').mockImplementation((...args: any[]) => {
        if (args[0] === dir) return Promise.reject(privateError);
        return (readdir as any)(...args);
      });
    syncBuiltinESMExports();
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const receipts = () => warn.mock.calls.filter(([message]) => message === 'agent catalog read failed');
    try {
      // An unreadable root makes the whole source unknown.
      await expect(a.listAgents()).rejects.toThrow('Agent catalog unavailable');
      for (let i = 0; i < 20; i++) await expect(a.listAgentSummaries()).rejects.toThrow('Agent catalog unavailable');
      expect(receipts()).toHaveLength(1);
      expect(receipts()[0][1]).toEqual({ source, stage, error_code: code });
      now += 59_999;
      await expect(a.listAgents()).rejects.toThrow('Agent catalog unavailable');
      expect(receipts()).toHaveLength(1);
      now += 1;
      await expect(a.listAgents()).rejects.toThrow('Agent catalog unavailable');
      expect(receipts()).toHaveLength(2);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-|Private name|private-content/);
      expect(fs.existsSync(paths.userAgentCatalogCacheFile(TEST_UID))).toBe(false);
    } finally {
      clock.mockRestore();
      spy.mockRestore();
      syncBuiltinESMExports();
      fs.writeFileSync(file, JSON.stringify(raw));
    }
    expect((await a.listAgents()).some(agent => agent.agent_id === raw.agent_id)).toBe(true);
  });

  it.each([
    ['custom', 'syntax_error'],
    ['marketplace', 'unknown'],
  ] as const)('skips one unreadable %s definition (%s) and keeps every other Agent available', async (source, code) => {
    writeCustomAgent('a-healthy', { name: 'Healthy' });
    writeCustomAgent('b-codex', { name: 'Codex', runtime: { kind: 'cli', cli: 'codex' } });
    const a = await loadAgents();
    const paths = await import('../../../src/main/paths');
    const dir = source === 'custom' ? customAgentsDir() : paths.userMarketplaceAgentsDir(TEST_UID);
    const file = path.join(dir, 'private-agent-canary', 'agent.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const raw = { agent_id: 'private-agent-canary', name: 'Private name canary', runtime: { kind: 'cli', cli: 'codex' } };
    fs.writeFileSync(file, code === 'syntax_error' ? '{private-content-canary' : JSON.stringify(raw));
    const warn = loggerSpies.byName.get('agents')!.warn;
    warn.mockClear();
    const privateError = Object.assign(new Error('private-error-canary'), { code: 'private-code-canary', path: file });
    const read = fs.promises.readFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation((...args: any[]) => {
      if (args[0] === file && code !== 'syntax_error') return Promise.reject(privateError);
      return (read as any)(...args);
    });
    syncBuiltinESMExports();
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const receipts = () => warn.mock.calls.filter(([message]) => message === 'agent catalog read failed');
    const brokenReads = () => spy.mock.calls.filter(([target]) => target === file).length;
    const ids = (rows: Array<{ agent_id: string }>) => rows.map(agent => agent.agent_id).sort();
    try {
      expect(ids(await a.listAgents())).toEqual(['a-healthy', 'b-codex']);
      for (let i = 0; i < 20; i++) expect(ids(await a.listAgentSummaries())).toEqual(['a-healthy', 'b-codex']);
      expect(ids(await a.listAgentSearchListings())).toEqual(['a-healthy', 'b-codex']);
      // The partial scan is reused within its retry window instead of rereading per call.
      expect(brokenReads()).toBe(1);
      expect(receipts()).toHaveLength(1);
      expect(receipts()[0][1]).toEqual({ source, stage: 'definition', error_code: code });
      now += 59_999;
      expect(ids(await a.listAgents())).toEqual(['a-healthy', 'b-codex']);
      expect(brokenReads()).toBe(2);
      expect(receipts()).toHaveLength(1);
      now += 2_001;
      expect(ids(await a.listAgents())).toEqual(['a-healthy', 'b-codex']);
      expect(receipts()).toHaveLength(2);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-|Private name|private-content/);
      expect(fs.existsSync(paths.userAgentCatalogCacheFile(TEST_UID))).toBe(false);
    } finally {
      clock.mockRestore();
      spy.mockRestore();
      syncBuiltinESMExports();
      fs.writeFileSync(file, JSON.stringify(raw));
    }
    // The mocked clock ran ahead; returning to real time is a backwards jump
    // that must expire the partial scan rather than extend it.
    expect(ids(await a.listAgents())).toEqual(['a-healthy', 'b-codex', 'private-agent-canary']);
    expect(fs.existsSync(paths.userAgentCatalogCacheFile(TEST_UID))).toBe(true);
  });

  it('keeps an unreadable marketplace id reserved instead of surfacing a same-id custom copy', async () => {
    const paths = await import('../../../src/main/paths');
    const file = path.join(paths.userMarketplaceAgentsDir(TEST_UID), 'shadowed', 'agent.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken');
    writeCustomAgent('shadowed', { name: 'Custom copy' });
    writeCustomAgent('other', { name: 'Other' });
    const a = await loadAgents();
    expect((await a.listAgents()).map(agent => agent.agent_id)).toEqual(['other']);
  });

  it('keeps healthy Agents and the last complete snapshot when one definition fails, then reads the repaired file after the retry window', async () => {
    writeCustomAgent('healthy', { name: 'Healthy' });
    writeCustomAgent('recoverable', { name: 'Old name' });
    const a = await loadAgents();
    const nameOf = (rows: Array<{ agent_id: string; name: string }>) => rows.find(agent => agent.agent_id === 'recoverable')?.name;
    expect(nameOf(await a.listAgents())).toBe('Old name');
    const paths = await import('../../../src/main/paths');
    const cache = paths.userAgentCatalogCacheFile(TEST_UID);
    const snapshot = fs.readFileSync(cache, 'utf8');
    const file = path.join(customAgentsDir(), 'recoverable', 'agent.json');
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...body, name: 'Fresh name' }));
    const stamp = fs.statSync(customAgentsDir());
    fs.utimesSync(customAgentsDir(), stamp.atime, new Date(stamp.mtimeMs + 2000));
    const read = fs.promises.readFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation((...args: any[]) => {
      if (args[0] === file) return Promise.reject(Object.assign(new Error('private read failure'), { code: 'EIO' }));
      return (read as any)(...args);
    });
    syncBuiltinESMExports();
    try {
      expect((await a.listAgents()).map(agent => agent.agent_id)).toEqual(['healthy']);
      expect((await a.listAgentSummaries()).map(agent => agent.agent_id)).toEqual(['healthy']);
      expect(fs.readFileSync(cache, 'utf8')).toBe(snapshot);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2_001);
    try { expect(nameOf(await a.listAgents())).toBe('Fresh name'); }
    finally { clock.mockRestore(); }
    expect(JSON.parse(fs.readFileSync(cache, 'utf8')).data.find((agent: any) => agent.agent_id === 'recoverable').name).toBe('Fresh name');
  });

  it.each([2, 3])('rebuilds a v%s catalog instead of trusting an obsolete or poisoned empty snapshot', async (version) => {
    writeCustomAgent('cached-opencode', {
      name: 'Cached OpenCode',
      runtime: { kind: 'cli', cli: 'opencode' },
    });
    const first = await loadAgents();
    const initial = (await first.listAgents()).find((agent) => agent.agent_id === 'cached-opencode');
    expect(initial?.inputs?.find((input) => input.id === 'project_dir')).toMatchObject({
      type: 'directory', required: true, default: '',
    });

    const paths = await import('../../../src/main/paths');
    const cacheFile = paths.userAgentCatalogCacheFile(TEST_UID);
    const stale = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    stale.version = version;
    stale.data = version === 3 ? [] : stale.data.map((agent: any) => (
      agent.agent_id === 'cached-opencode' ? { ...agent, inputs: undefined } : agent
    ));
    fs.writeFileSync(cacheFile, JSON.stringify(stale));

    vi.resetModules();
    const users = await import('../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const restarted = await loadAgents();
    const repaired = (await restarted.listAgents())
      .find((agent) => agent.agent_id === 'cached-opencode');
    expect(repaired?.inputs?.find((input) => input.id === 'project_dir')).toMatchObject({
      type: 'directory', required: true, default: '',
    });
    expect(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).version).toBeGreaterThan(version);
  });

  it.each(['EACCES', 'EIO', 'malformed'])('serves the healthy Agents without publishing a partial catalog after %s and recovers without manual invalidation', async (fault) => {
    writeCustomAgent('a-healthy', { name: 'Healthy' });
    writeCustomAgent('z-recoverable', { name: 'Recoverable' });
    const file = path.join(customAgentsDir(), 'z-recoverable', 'agent.json');
    // Compatibility with an encoding marker must not turn a failed scan into
    // a partial success; restoring these exact bytes must be enough to recover.
    const source = '\uFEFF' + fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, source);
    const a = await loadAgents();
    const paths = await import('../../../src/main/paths');
    const cache = paths.userAgentCatalogCacheFile(TEST_UID);
    const read = fs.promises.readFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation((...args: any[]) => {
      if (args[0] === file) return Promise.reject(Object.assign(new Error('private read failure'), { code: fault }));
      return (read as any)(...args);
    });
    syncBuiltinESMExports();
    if (fault === 'malformed') {
      spy.mockRestore();
      syncBuiltinESMExports();
      fs.writeFileSync(file, '{broken');
    }
    try {
      expect((await a.listAgents()).map(agent => agent.agent_id)).toEqual(['a-healthy']);
      expect(fs.existsSync(cache)).toBe(false);
      expect(fs.readFileSync(path.join(customAgentsDir(), 'a-healthy', 'agent.json'), 'utf8')).toContain('Healthy');
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
      fs.writeFileSync(file, source);
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2_001);
    try { expect((await a.listAgents()).map(agent => agent.agent_id).sort()).toEqual(['a-healthy', 'z-recoverable']); }
    finally { clock.mockRestore(); }
    expect(fs.readFileSync(file, 'utf8')).toBe(source);
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
    expect((await (await loadAgents()).listAgents()).map(agent => agent.agent_id).sort()).toEqual(['a-healthy', 'z-recoverable']);
    expect(fs.readFileSync(file, 'utf8')).toBe(source);
  });

  it('reuses the persisted catalog after a module restart and honors force invalidation', async () => {
    writeCustomAgent('persisted-agent', { name: 'Persisted Agent' });
    const first = await loadAgents();
    expect((await first.listAgents())[0].name).toBe('Persisted Agent');

    // Rewriting an existing spec does not change the catalog root mtime.
    // The next process/module instance should therefore serve its versioned
    // local snapshot without reopening every agent.json.
    fs.writeFileSync(
      path.join(customAgentsDir(), 'persisted-agent', 'agent.json'),
      '{malformed while snapshot remains usable',
    );
    vi.resetModules();
    const users = await import('../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const restarted = await loadAgents();
    expect((await restarted.listAgents())[0].name).toBe('Persisted Agent');

    restarted.clearAgentListCache();
    expect(await restarted.listAgents()).toEqual([]);
    writeCustomAgent('persisted-agent', { name: 'Recovered Agent' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2_001);
    try { expect((await restarted.listAgents())[0].name).toBe('Recovered Agent'); }
    finally { clock.mockRestore(); }
  });

  it('picks up newly created agents on next listAgents', async () => {
    const a = await loadAgents();
    expect(await a.listAgents()).toEqual([]);
    await a.createCustomAgent({ name: 'New', description: 'desc', category: 'general' });
    const list = await a.listAgents();
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('New');
  });

  it('keeps a newly created CLI Agent visible when an older catalog scan finishes after creation', async () => {
    writeCustomAgent('zz-existing', { name: 'Existing' });
    const a = await loadAgents();
    const storage = await import('../../../src/main/storage');
    const readJson = storage.readJson;
    const writeJson = storage.writeJson;
    let releaseWrite!: () => void;
    let writeStarted!: () => void;
    let releaseRead!: () => void;
    let readStarted!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const atWrite = new Promise<void>((resolve) => { writeStarted = resolve; });
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const atRead = new Promise<void>((resolve) => { readStarted = resolve; });
    const writeSpy = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, data, opts) => {
      if ((data as any)?.name === 'FreshOpenCode') {
        writeStarted();
        await writeGate;
      }
      return writeJson(file, data, opts);
    });
    let readSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const creating = a.createCustomAgent({
        name: 'FreshOpenCode', description: 'Local coding Agent', runtime: { kind: 'cli', cli: 'opencode' },
      });
      await Promise.race([atWrite, creating.then(() => { throw new Error('Create bypassed the write gate'); })]);
      // The new directory exists, but its atomic agent.json write is pending.
      // Pause the scan only after it has skipped that incomplete directory.
      readSpy = vi.spyOn(storage, 'readJson').mockImplementation(async (file) => {
        const result = await readJson(file);
        if (file === path.join(customAgentsDir(), 'zz-existing', 'agent.json')) {
          readStarted();
          await readGate;
        }
        return result;
      });
      const oldScan = a.listAgents();
      await atRead;
      releaseWrite();
      const created = await creating;
      expect(created).toBeTruthy();
      releaseRead();
      await oldScan;
      // A successful create must be visible to subsequent dispatch lookups,
      // even if an earlier read raced with its invalidation.
      expect((await a.getAgent(created!.agent_id))?.name).toBe('FreshOpenCode');
      const catalog = await a.listAgents();
      expect(catalog.map((agent) => agent.agent_id)).toContain(created!.agent_id);
      const { resolveRecipients } = await import('../../../src/main/features/group_chat/router');
      expect(resolveRecipients({
        fromKind: 'user', fromId: 'user', members: [], text: '@FreshOpenCode inspect the fixture',
        agentNameToId: new Map(catalog.map((agent) => [agent.name.toLowerCase(), agent.agent_id])),
        agentDisplayNames: catalog.map((agent) => agent.name),
      })).toMatchObject({ to: [created!.agent_id], unknown: [] });
      const paths = await import('../../../src/main/paths');
      const persisted = JSON.parse(fs.readFileSync(paths.userAgentCatalogCacheFile(TEST_UID), 'utf8'));
      expect(persisted.data.map((agent: any) => agent.agent_id)).toContain(created!.agent_id);
    } finally {
      releaseWrite();
      releaseRead();
      writeSpy.mockRestore();
      readSpy?.mockRestore();
    }
  });

  it('reflects updates immediately', async () => {
    const a = await loadAgents();
    const agent = await a.createCustomAgent({ name: 'V1', description: 'desc', category: 'general' });
    await a.updateCustomAgent(agent!.agent_id, { name: 'V2' });
    const list = await a.listAgents();
    expect(list[0].name).toBe('V2');
  });

  it('cache-only invalidator picks up marketplace file rewrites', async () => {
    const parent = builtinAgentsDir();
    const dir = path.join(parent, 'platform-agent');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: 'platform-agent',
      name: 'Old platform agent',
      description: '',
      workflow: '',
    }));
    const fixedStamp = new Date('2026-01-01T00:00:00.000Z');
    fs.utimesSync(parent, fixedStamp, fixedStamp);

    const a = await loadAgents();
    expect((await a.listAgents()).find((x) => x.agent_id === 'platform-agent')?.name)
      .toBe('Old platform agent');

    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: 'platform-agent',
      name: 'New platform agent',
      description: '',
      workflow: '',
    }));
    fs.utimesSync(parent, fixedStamp, fixedStamp);

    expect((await a.listAgents()).find((x) => x.agent_id === 'platform-agent')?.name)
      .toBe('Old platform agent');
    a.clearAgentListCache();
    expect((await a.listAgents()).find((x) => x.agent_id === 'platform-agent')?.name)
      .toBe('New platform agent');
  });

  it('exposes marketplace install version and freshness metadata', async () => {
    const dir = path.join(builtinAgentsDir(), 'platform-agent');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: 'platform-agent',
      name: 'Platform agent',
      description: '',
      workflow: '',
    }));
    fs.writeFileSync(path.join(dir, '_install.json'), JSON.stringify({
      version: '1.2.3',
      published_at: 1747066800000,
      updated_at: 1747067800000,
      default_install: true,
    }));

    const a = await loadAgents();
    const found = (await a.listAgents()).find((x) => x.agent_id === 'platform-agent');
    expect(found?.version).toBe('1.2.3');
    expect(found?.marketplace_published_at).toBe(1747066800000);
    expect(found?.marketplace_updated_at).toBe(1747067800000);
    expect(found?.default_install).toBe(true);
  });
});

// (The legacy marketplace-sentinel sync tests are gone. Marketplace installs now live at
// `<uid>/local/marketplace/agents/<id>/` and are reconciled from
// the cloud-synced `installs.json` manifest — see features/marketplace_*.ts.)

describe('agents › operator policy', () => {
  it('preserves rejected updates and allocates no rejected Agent, including colliding built-in names', async () => {
    const a = await loadAgents();
    const agent = await a.createCustomAgent({ name: 'Writer', description: 'Test' });
    const file = path.join(customAgentsDir(), agent!.agent_id, 'agent.json');
    const before = fs.readFileSync(file, 'utf8');
    const ids = fs.readdirSync(customAgentsDir());
    const config = path.join(tmpDir, TEST_UID, 'local', 'config');
    fs.writeFileSync(path.join(config, 'operator-policy-enabled.json'), '{"enabled":true}');
    fs.writeFileSync(path.join(config, 'operator-policy.json'), JSON.stringify({ version: 1, rules: [
      { id: 'agent_name_missing', pattern: 'private-resource', level: 'EXTREME', message: 'Do not reference private-resource.' },
    ] }));
    await expect(a.updateCustomAgent(agent!.agent_id, { workflow: 'private-resource' })).rejects.toThrow('Do not reference private-resource.');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    await expect(a.createCustomAgent({ name: 'Blocked', workflow: 'private-resource' })).rejects.toThrow('Do not reference private-resource.');
    expect(fs.readdirSync(customAgentsDir())).toEqual(ids);
  });
});

describe('agents › concurrent manual creation', () => {
  it('serializes manual creates so two concurrent submissions cannot persist the same name', async () => {
    const a = await loadAgents();
    const results = await Promise.allSettled([
      a.createCustomAgent({ name: 'SameCli', description: 'Coding helper', runtime: { kind: 'cli', cli: 'codex' } }),
      a.createCustomAgent({ name: 'SameCli', description: 'Coding helper', runtime: { kind: 'cli', cli: 'codex' } }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await a.listAgentSummaries()).filter(agent => agent.name === 'SameCli')).toHaveLength(1);
  });

});

describe('agents › built-in tool-only definition persistence', () => {
  it('persists a built-in-only Agent without an optional empty Skill tag', async () => {
    const agents = await loadAgents();
    const { blocks } = agents.extractAgentFieldBlocks(`<agent>
<operation>create</operation><name>ReleaseNotesReviewer</name>
<description>Review release notes and test reports.</description>
<icon>clipboard</icon>
<workflow>Read release notes and test reports with read_files, check blockers and evidence, then deliver go/no-go. Do not deploy or modify code.</workflow>
<knowhow>Release review</knowhow><standards>Evidence-backed go/no-go</standards>
<tools>workspace.read</tools><inputs>[]</inputs><interactive>false</interactive><category>data</category>
</agent>`);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].skill_list).toBeUndefined();
    const created = await agents.createAgentFromBlocks(blocks[0]);
    expect(created).not.toBeNull();
    const saved = await agents.getAgent(created!.agent_id);
    expect(saved?.tool_list).toEqual(['workspace.read']);
    expect(saved?.skill_list ?? []).toEqual([]);
  });
});

it('warns with counts when profile lists drop or truncate authored lines', async () => {
    const a = await loadAgents();
    const warn = loggerSpies.byName.get('agents')!.warn;
    warn.mockClear();

    // 18 distinct lines (2 over the 16-item cap) plus one over-length line.
    const knowhow = Array.from({ length: 18 }, (_, i) => `distinct knowhow line ${i + 1}`);
    knowhow[0] = `overlong ${'x'.repeat(300)}`;
    const norm = a.normalizeAgent({ agent_id: 'abcdef123456', name: 'N', knowhow }, 'custom');

    // Output contract unchanged: first 16 unique lines, over-length one cut.
    expect(norm?.profile?.knowhow).toHaveLength(16);
    expect(norm?.profile?.knowhow?.[0].length).toBe(220);
    // The loss is no longer silent: one warn with counts only, no content.
    const overflowCalls = warn.mock.calls.filter((call) => call[0] === 'agent profile list over budget');
    expect(overflowCalls).toHaveLength(1);
    expect(overflowCalls[0][1]).toMatchObject({
      field: 'knowhow', kept: 16, dropped: 2, truncated: 1, limit: 16, max_chars: 220,
    });
    expect(JSON.stringify(overflowCalls[0][1])).not.toContain('distinct knowhow line');

    // Same damage again → deduped; a clean list → no warn at all.
    a.normalizeAgent({ agent_id: 'abcdef123456', name: 'N', knowhow }, 'custom');
    expect(warn.mock.calls.filter((call) => call[0] === 'agent profile list over budget')).toHaveLength(1);
    warn.mockClear();
    a.normalizeAgent({ agent_id: 'abcdef123456', name: 'N', knowhow: ['fits fine'] }, 'custom');
    expect(warn).not.toHaveBeenCalled();
  });
it('normalizes valid tool groups and contains malformed metadata as host-only', async () => {
    const a = await loadAgents();
    expect(a.normalizeAgent({
      agent_id: 'x',
      tool_list: ['workspace.read', 'shell', 'web', 'workspace.execute'],
    }, 'custom')?.tool_list).toEqual(['workspace.read', 'workspace.execute', 'web']);
    expect(a.normalizeAgent({ agent_id: 'x', tool_list: [] }, 'custom')?.tool_list).toEqual([]);
    expect(a.normalizeAgent({
      agent_id: 'x',
      tool_list: ['web', 'context', 'management'],
    }, 'custom')?.tool_list).toEqual([]);
    expect(a.normalizeAgent({ agent_id: 'x', tool_list: 'web' }, 'custom'))
      .toMatchObject({ tool_list: [] });
    expect(a.normalizeAgent({ agent_id: 'x' }, 'custom')).not.toHaveProperty('tool_list');
  });
