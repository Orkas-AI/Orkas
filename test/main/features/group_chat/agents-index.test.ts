// Pin the `agents_index` block format used by `buildCommanderSystemPrompt`.
//
// Format (one entry per agent, ordered by insertion):
//   `\`read_files({"paths":[{"path":"<ROOT>/<id>/agent.json"}]})\` — ROOT by Source:`
//   `- builtin: <abs path>`
//   `- platform: <abs path>`
//   `- custom:  <abs path>`
//   `Use these ROOT values verbatim. \`id:\` is tool-call input only — prose mentions agents as @<name>.`
//   ``
//   `- @<name>`
//   `  Source: builtin|platform|custom|shared`
//   `  id: <agent_id>`
//   `  — <description>`
//   `  interactive: true`                         ← optional, only when interactive=true
//
// Why these fixtures matter (added 2026-05): the prior format hid agent_id
// (to discourage hex-id leak in user prose) and put paths in a separate
// `## Resource locations` section, forcing commander to do a 2-step
// search_files + read_file dance to load any existing agent's spec. The
// new format inlines `id:` per entry + ROOT values right next to the
// entries, so commander goes 1 round-trip. Shipping this regression once
// would mean either (a) ROOT values gone → LLM falls back on training-prior
// `/data/custom/agents/<id>/` paths and trips E_PATH_OUT_OF_SCOPE, or
// (b) `id:` gone → commander can't find agent.json without the dance.
// The "@<name> in prose" hint relies on the existing `@<id>→@<name>`
// rewrite chain in router.ts; both layers together keep hex IDs out of
// user-visible bubbles.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { expectTestLog } from '../../../helpers/test-log-analysis';
import * as fs from 'node:fs';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

// Module resets create a workspace per case. Console diagnostics keep this
// roster suite observable without file-log workers racing workspace deletion.
vi.mock('../../../../src/main/logger', () => ({
  createLogger: (scope: string) => ({
    debug: (...args: unknown[]) => console.debug(`[${scope}]`, ...args),
    info: (...args: unknown[]) => console.info(`[${scope}]`, ...args),
    warn: (...args: unknown[]) => console.warn(`[${scope}]`, ...args),
    error: (...args: unknown[]) => console.error(`[${scope}]`, ...args),
  }),
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u-agents-idx';

function customAgentsDir(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'agents');
}
function builtinAgentsDir(): string {
  return path.join(tmpDir, TEST_UID, 'local', 'marketplace', 'agents');
}

function writeAgent(root: string, agent_id: string, body: Record<string, unknown>, installMeta?: Record<string, unknown>) {
  const dir = path.join(root, agent_id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'agent.json'),
    JSON.stringify({ agent_id, created_at: '2026-01-01', updated_at: '2026-01-01', ...body }),
  );
  if (installMeta) {
    fs.writeFileSync(path.join(dir, '_install.json'), JSON.stringify(installMeta));
  }
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-agentsidx-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  // Force fresh module loads so per-uid roots (resolved at paths.ts import time
  // for module-level constants) align with the test ORKAS_WORKSPACE_ROOT.
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(() => {
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function buildBlock(uid: string): Promise<string> {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  return bus._buildAgentsIndexBlockForTest(uid);
}

describe('agents_index block — header + per-entry shape', () => {
  it('rejects an inaccessible catalog stamp rather than treating the root as absent', async () => {
    expectTestLog({ level: 'warn', source: 'console', message: /^\[agents\] agent catalog read failed \{ source: 'custom', stage: 'stamp', error_code: 'EACCES' \}$/ });
    writeAgent(customAgentsDir(), 'kept', { name: 'Kept' });
    const stat = nativeFs.statSync.bind(nativeFs);
    const spy = vi.spyOn(nativeFs, 'statSync').mockImplementation(((...args: any[]) => {
      if (args[0] === customAgentsDir()) throw Object.assign(new Error('private stamp failure'), { code: 'EACCES' });
      return (stat as any)(...args);
    }) as typeof fs.statSync);
    syncBuiltinESMExports();
    try { await expect(buildBlock(TEST_UID)).rejects.toThrow('Agent catalog unavailable'); }
    finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(await buildBlock(TEST_UID)).toContain('@Kept');
  });

  it('keeps a disabled Agent out of a genuinely empty enabled roster', async () => {
    writeAgent(customAgentsDir(), 'disabled', { name: 'Disabled' });
    const enabled = await import('../../../../src/main/features/component_enabled');
    enabled.setAgentEnabled(TEST_UID, 'disabled', false);
    const block = await buildBlock(TEST_UID);
    expect(block).toContain('(no agents)');
    expect(block).not.toContain('@Disabled');
  });

  it('rejects a catalog directory failure instead of advertising no agents, then recovers', async () => {
    expectTestLog({ level: 'warn', source: 'console', message: /^\[agents\] agent catalog read failed \{ source: 'custom', stage: 'enumerate', error_code: 'EACCES' \}$/ });
    writeAgent(customAgentsDir(), 'healthy', { name: 'Healthy' });
    writeAgent(builtinAgentsDir(), 'other', { name: 'Other' });
    const read = fs.promises.readdir.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readdir').mockImplementation((...args: any[]) => {
      if (args[0] === customAgentsDir()) return Promise.reject(Object.assign(new Error('private directory failure'), { code: 'EACCES' }));
      return (read as any)(...args);
    });
    syncBuiltinESMExports();
    try { await expect(buildBlock(TEST_UID)).rejects.toThrow('Agent catalog unavailable'); }
    finally { spy.mockRestore(); syncBuiltinESMExports(); }
    const block = await buildBlock(TEST_UID);
    expect(block).toContain('@Healthy');
    expect(block).toContain('@Other');
    expect(block).not.toContain('(no agents)');
  });

  it('exposes the complete built-in corpus with each authored description once and no workflows', async () => {
    const root = path.join(__dirname, '../../../../resources/builtin/marketplace/agents');
    const agents = fs.readdirSync(root).flatMap((id) => {
      const file = path.join(root, id, 'agent.json');
      return fs.existsSync(file) ? [JSON.parse(fs.readFileSync(file, 'utf8'))] : [];
    });
    const manifest = JSON.parse(fs.readFileSync(path.join(root, '../../_manifest.json'), 'utf8'));
    const shippedIds = manifest.files.flatMap((entry: { path: string }) => {
      const match = /^marketplace\/agents\/([^/]+)\/agent\.json$/.exec(entry.path);
      return match ? [match[1]] : [];
    });
    expect(shippedIds.length).toBeGreaterThan(0);
    expect(agents.map(agent => agent.agent_id).sort()).toEqual(shippedIds.sort());
    for (const agent of agents) {
      writeAgent(builtinAgentsDir(), agent.agent_id, agent, { seed_source: 'builtin' });
    }
    const block = await buildBlock(TEST_UID);
    expect(block.match(/^- @/gm)).toHaveLength(agents.length);
    for (const agent of agents) {
      expect(block.split(agent.description_en)).toHaveLength(2);
      expect(block).toContain(`@${agent.name}\n  Source: builtin\n  id: ${agent.agent_id}`);
      expect(block).not.toContain(agent.workflow);
      expect(block).not.toContain(agent.description_zh);
    }
  });

  it('header carries Read pattern, resolved ROOT values, and anti-prior warning', async () => {
    writeAgent(customAgentsDir(), 'a1b2c3d4', { name: 'Alpha', description_zh: 'A', description_en: 'A' });
    writeAgent(builtinAgentsDir(), 'e5f6a7b8', { name: 'Beta', description_zh: 'B', description_en: 'B' });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('`read_files({"paths":[{"path":"<ROOT>/<id>/agent.json"}]})`');
    expect(text).toContain(`- builtin: ${path.resolve(builtinAgentsDir())}`);
    expect(text).toContain(`- platform: ${path.resolve(builtinAgentsDir())}`);
    expect(text).toContain(`- custom:  ${path.resolve(customAgentsDir())}`);
    expect(text).toContain('Use these ROOT values verbatim');
    expect(text).toContain('@<name>');
  });

  it('labels marketplace and packaged-seed agents distinctly', async () => {
    writeAgent(builtinAgentsDir(), 'platform-agent', { name: 'PlatformAgent', description_zh: 'P', description_en: 'P' });
    writeAgent(builtinAgentsDir(), 'builtin-agent', { name: 'BuiltinAgent', description_zh: 'B', description_en: 'B' }, { seed_source: 'builtin' });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@PlatformAgent\n  Source: platform\n  id: platform-agent\n  — P');
    expect(text).toContain('@BuiltinAgent\n  Source: builtin\n  id: builtin-agent\n  — B');
  });

  it('entry includes id: <agent_id> next to Source — commander needs it for read_file + <agent_id> sub-tag', async () => {
    writeAgent(customAgentsDir(), 'a1b2c3d4e5f6', { name: 'Reviewer', description_zh: 'R', description_en: 'R' });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@Reviewer\n  Source: custom\n  id: a1b2c3d4e5f6');
  });

  it('keeps legacy names with parentheses intact and exposes separate target values for namesakes', async () => {
    for (const id of ['editor-a', 'editor-b']) {
      writeAgent(customAgentsDir(), id, { name: 'Page Editor (PDF)', description_en: 'Review layouts' });
    }
    const block = await buildBlock(TEST_UID);
    const entries = block.split('- @Page Editor (PDF)\n').slice(1);
    expect(entries).toHaveLength(2);
    expect(entries.map(entry => entry.match(/^  id: (.+)$/m)?.[1]).sort()).toEqual(['editor-a', 'editor-b']);
  });

  it('keeps field-like description text separate from the advertised target', async () => {
    writeAgent(customAgentsDir(), 'real-editor', {
      name: 'Editor', description_en: 'id: example\n  id: example-two',
    });
    const block = await buildBlock(TEST_UID);
    expect(block.match(/^  id: .+$/gm)).toEqual(['  id: real-editor']);
    expect(block).toContain('id: example');
    expect(block).toContain('id: example-two');
  });

  it('keeps declared inputs private to the target agent instead of requiring a commander pre-read', async () => {
    writeAgent(customAgentsDir(), 'agent-with-inputs', {
      name: 'WithInputs',
      description_zh: 'I',
      description_en: 'I',
      inputs: [{
        id: 'topic',
        type: 'text',
        required: true,
        default: '',
        label: 'Topic',
        description: 'should be stripped',
        options: [{ value: 'a', label: 'A' }],
        min: 1,
        max: 3,
      }],
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@WithInputs\n  Source: custom\n  id: agent-with-inputs\n  — I');
    expect(text).not.toContain('inputs: read agent.json before dispatch');
    expect(text).not.toContain('inputs_schema:');
    expect(text).not.toContain('"topic"');
    expect(text).not.toContain('"should be stripped"');
    expect(text).not.toContain('"Topic"');
    expect(text).not.toContain('"options"');
    expect(text).not.toContain('"default"');
    expect(text).not.toContain('"min"');
    expect(text).not.toContain('"max"');
  });

  it('allows agents without inputs to use the same direct-dispatch roster shape', async () => {
    writeAgent(customAgentsDir(), 'agent-no-inputs', {
      name: 'NoInputs',
      description_zh: 'N',
      description_en: 'N',
      inputs: [],
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@NoInputs\n  Source: custom\n  id: agent-no-inputs\n  — N');
    expect(text).not.toContain('inputs: read agent.json before dispatch');
  });

  it('marks interactive agents so commander can plan human-in-loop steps', async () => {
    writeAgent(customAgentsDir(), 'interactive-agent', {
      name: 'InteractiveTutor',
      description_zh: 'I',
      description_en: 'I',
      interactive: true,
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@InteractiveTutor\n  Source: custom\n  id: interactive-agent\n  — I');
    expect(text).toContain('interactive: true');
  });

  it('renders no marker lines for a plain agent (no inputs, non-interactive)', async () => {
    writeAgent(customAgentsDir(), 'plain-agent', {
      name: 'PlainAgent',
      description_zh: 'P',
      description_en: 'P',
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@PlainAgent\n  Source: custom\n  id: plain-agent\n  — P');
    expect(text).not.toContain('interactive:');
    expect(text).not.toContain('inputs: read agent.json');
  });

  it('preserves Chinese routing clauses that fit the roster budget', async () => {
    writeAgent(customAgentsDir(), 'long-desc', {
      name: 'LongDesc',
      description_zh: '整理市场资料并输出摘要；适合竞品分析；触发词：市场、竞品',
      description_en: '',
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain(
      '@LongDesc\n  Source: custom\n  id: long-desc\n  — 整理市场资料并输出摘要；适合竞品分析；触发词：市场、竞品',
    );
  });

  it('preserves English routing clauses that fit the roster budget', async () => {
    writeAgent(customAgentsDir(), 'english-desc', {
      name: 'EnglishDesc',
      description_zh: '',
      description_en: 'Review pull requests. Suitable for static analysis and regression checks. Triggers: PR, review.',
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain(
      '@EnglishDesc\n  Source: custom\n  id: english-desc\n  — Review pull requests. Suitable for static analysis and regression checks. Triggers: PR, review.',
    );
  });

  it('keeps a full authored routing description that exceeds the Skill roster ceiling', async () => {
    // Built-in agent descriptions carry phrasings plus a trailing trigger list
    // and run past 512 characters; the Skill ceiling used to cut exactly the
    // trigger terms the Commander routes on.
    const triggers = 'Triggers: deep research, evidence analysis, literature review, trend report, industry research, source verification, citation check, research plan.';
    const description = `${'Run multi-source research and deliver a cited report. '.repeat(10)}${triggers}`;
    expect(description.length).toBeGreaterThan(512);
    expect(description.length).toBeLessThanOrEqual(800);
    writeAgent(customAgentsDir(), 'long-routing', {
      name: 'LongRouting',
      description_zh: '',
      description_en: description,
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain(`@LongRouting\n  Source: custom\n  id: long-routing\n  — ${description}`);
    expect(text).not.toContain('…');
  });

  it('still bounds a runaway description at the agent roster ceiling', async () => {
    const description = `${'Do everything for every request. '.repeat(30)}Triggers: tail-marker`;
    expect(description.length).toBeGreaterThan(800);
    writeAgent(customAgentsDir(), 'runaway', {
      name: 'Runaway',
      description_zh: '',
      description_en: description,
    });
    const text = await buildBlock(TEST_UID);
    const line = text.split('\n').find((row) => row.startsWith('  — Do everything')) ?? '';
    expect(text).toContain('- @Runaway\n  Source: custom\n  id: runaway\n  — Do everything');
    expect(line.endsWith('…')).toBe(true);
    expect(line).not.toContain('tail-marker');
    expect(line.length).toBeLessThan(description.length);
  });

  it('uses English for the internal roster under a Chinese UI and falls back to Chinese', async () => {
    writeAgent(customAgentsDir(), 'bilingual-desc', {
      name: 'BilingualDesc',
      description_zh: '中文路由说明不应进入内部索引',
      description_en: 'English routing description.',
    });
    writeAgent(customAgentsDir(), 'zh-fallback', {
      name: 'ZhFallback',
      description_zh: '只有中文时保留此说明',
      description_en: '',
    });
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const text = await bus._buildAgentsIndexBlockForTest(TEST_UID, 'zh');

    expect(text).toContain('@BilingualDesc\n  Source: custom\n  id: bilingual-desc\n  — English routing description.');
    expect(text).not.toContain('中文路由说明不应进入内部索引');
    expect(text).toContain('@ZhFallback\n  Source: custom\n  id: zh-fallback\n  — 只有中文时保留此说明');
  });

  it('returns header + (no agents) when no agents are present', async () => {
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('`read_files({"paths":[{"path":"<ROOT>/<id>/agent.json"}]})`');
    expect(text).toContain('(no agents)');
  });
});

describe('Commander project-task prompt gating', () => {
  it('keeps project rules static and omits them entirely outside a project', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const chats = await import('../../../../src/main/features/chats');
    const projects = await import('../../../../src/main/features/projects');
    const createdProject = await projects.createProject(TEST_UID, 'Prompt contract');
    if (!createdProject.ok) throw new Error('Project fixture creation failed');
    const projectId = createdProject.project.project_id;
    await chats.createConversation(TEST_UID, { conversationId: 'non-project-conversation', title: 'Direct work' });
    await chats.createConversation(TEST_UID, { conversationId: 'project-conversation', projectId, title: 'Project work' });
    const nonProject = await bus._buildCommanderSystemPromptForTest(
      TEST_UID,
      'non-project-conversation',
      undefined,
      'en',
    );
    const project = await bus._buildCommanderSystemPromptForTest(
      TEST_UID,
      'project-conversation',
      projectId,
      'en',
    );

    expect(nonProject).not.toContain('### Project tasks (the work backlog)');
    expect(nonProject).not.toContain('$project_tasks_rules');
    expect(project).toContain('### Project tasks (the work backlog)');
    expect(project).not.toContain('$project_tasks_rules');
    const taskContract = "preserve the selected task's requirements unless the current request explicitly changes them";
    const pauseContract = 'A review or pause applies to the work it names; a hold on dependent work does not suspend its authorized prerequisites';
    const deliveryContract = 'Reconcile both direct and delegated delivery';
    // Recall guidance (requester-confirmed text, 2026-11-26; delegation and
    // project scope added 2026-11-27): project Commander only, in the stable prefix.
    const recallContract = "Before starting or delegating work that continues or repeats earlier project work, check project memory, including its search, for what was tried and how it turned out. If it does not cover it, look through this project's earlier conversations with `chat_history`. Save only reusable lessons admitted by the memory tool, and include relevant findings when you delegate.";
    for (const contract of [taskContract, pauseContract, deliveryContract, recallContract]) {
      expect(project.split(contract)).toHaveLength(2);
      expect(project.indexOf(contract)).toBeLessThan(project.indexOf('## Runtime injection'));
      expect(nonProject).not.toContain(contract);
    }
    expect(project.indexOf('### Project tasks (the work backlog)'))
      .toBeLessThan(project.indexOf('## Runtime injection'));
    expect(nonProject).not.toContain('## Orchestration continuity');
    expect(project).not.toContain('## Orchestration continuity');
    for (const prompt of [nonProject, project]) {
      // Both real Commander entry points retain the ordered decision kernel
      // before runtime facts, including explicit choice and blocking recovery.
      const routing = prompt.split('## Routing-first algorithm')[1].split('## Creating or editing an agent / skill')[0];
      const stages = ['### Choose the owner', '### Delegate', '### Sequence and recover'];
      const positions = stages.map((stage) => routing.indexOf(stage));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      for (const stage of stages) expect(prompt.split(stage)).toHaveLength(2);
      expect(routing).toContain('Honor an explicit agent / skill / connector pick');
      const direct = routing.slice(positions[0], positions[1]);
      expect(direct).toContain('call its tool in the same response');
      expect(direct).toContain('retest the failure and check for regressions');
      expect(routing).toContain('never silently replace a user-selected Agent');
      expect(routing).toContain('stop dependent work and wait for orchestration resume');
      expect(prompt.indexOf(stages[2])).toBeLessThan(prompt.indexOf('## Runtime injection'));
      // Both Commander variants must support useful execution-time prose;
      // neither requires a preamble before the first tool.
      expect(prompt).toContain('one or two sentences when appropriate');
      expect(prompt.match(/These updates are not final replies/g)).toHaveLength(1);
      expect(prompt.indexOf('These updates are not final replies')).toBeLessThan(prompt.indexOf('## Runtime injection'));
      expect(prompt).toMatch(/tool calls are already known and independent[\s\S]{0,80}together in one response/i);
      expect(prompt).toMatch(/keep calls sequential[\s\S]{0,100}depends on an earlier result/i);
      expect(prompt.match(/tool calls are already known and independent/g)).toHaveLength(1);
      expect(prompt.indexOf('tool calls are already known and independent'))
        .toBeLessThan(prompt.indexOf('## Runtime injection'));
      expect(prompt.includes('before the first tool call')).toBe(false);
    }
  });
});

it('gives Commander and named Agents one shared rule for handing unfinished work to the user', async () => {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const chats = await import('../../../../src/main/features/chats');
  await chats.createConversation(TEST_UID, { conversationId: 'user-handoff', title: 'User handoff' });
  const prompts = [
    await bus._buildCommanderSystemPromptForTest(TEST_UID, 'user-handoff', undefined, 'zh'),
    await bus._buildAgentInGroupSystemPromptForTest({ agent_id: 'reader', output_format: 'text' }, tmpDir, 'zh'),
  ];

  for (const prompt of prompts) {
    const rules = prompt.split('\n').filter(line => line.includes('hands the turn back to the user'));
    expect(rules).toHaveLength(1);
    const [handoff] = rules;
    expect(handoff).toMatch(/user must act[^.]+unfinished[^.]+what they can do with their access[^.]+resume[^.]+verify/);
    expect(handoff).toMatch(/Skip[^.]+completed work[^.]+questions alone/);
    expect(handoff).toMatch(/`todo_tasks` only after the user agrees/);
    expect(prompt.indexOf(handoff)).toBeLessThan(prompt.indexOf('## Runtime injection'));
  }
});

describe('Commander shell context', () => {
  it.each([
    { platform: 'win32', override: undefined, interpreter: 'Windows PowerShell 5.1' },
    { platform: 'win32', override: 'cmd.exe', interpreter: 'Windows Command Prompt (`cmd.exe`)' },
    { platform: 'win32', override: 'C:\\Program Files\\Git\\bin\\bash.exe', interpreter: 'Bash' },
    { platform: 'win32', override: 'pwsh.exe', interpreter: 'PowerShell (`pwsh`)' },
    { platform: 'win32', override: 'C:\\Private\\custom-shell.exe', interpreter: 'the configured Windows shell' },
    { platform: 'darwin', override: 'cmd.exe', interpreter: null },
    { platform: 'linux', override: 'cmd.exe', interpreter: null },
  ] as const)('matches the command tool on $platform with override $override', async ({ platform, override, interpreter }) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const chats = await import('../../../../src/main/features/chats');
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    await chats.createConversation(TEST_UID, { conversationId: 'shell-context', title: 'Run a local command' });

    const host = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    vi.stubEnv('ORKAS_WINDOWS_SHELL', override);
    try {
      const prompt = await bus._buildCommanderSystemPromptForTest(TEST_UID, 'shell-context', undefined, 'en');
      if (interpreter) {
        const bash = createLocalTools({ hostPlatform: platform }).find(tool => tool.name === 'bash');
        expect(bash?.description).toContain(interpreter);
        const osContext = /^### OS\r?\n([\s\S]*?)(?=^### Environment\b)/m.exec(prompt)?.[1];
        expect(osContext, 'the Commander prompt includes the OS section').toBeDefined();
        expect(osContext).toContain(interpreter);
        expect(osContext).not.toContain('do not use POSIX `&&`');
        if (override?.includes('\\')) expect(prompt).not.toContain(override);
      } else {
        expect(prompt).not.toContain('Host command shell');
      }
    } finally {
      host.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

// Requester-confirmed 2026-11-30 (workspace scope, option 1): a conversation
// works in its own child folder of the selected workspace, so the in-process
// prompts name that workspace root; the user's files are there, not in the
// child folder that starts empty.
describe('workspace scope fact in in-process prompts', () => {
  const SCOPE = "This working directory is this conversation's own folder inside the selected workspace";
  const CHECK = "check the target file's directory";

  function expectDirectFileReads(prompt: string) {
    const files = prompt.slice(prompt.indexOf('### Attachments and files'), prompt.indexOf('## Response presentation'));
    expect(files).toMatch(/host-generated `<attachments>` and `<referenced-files>`/);
    expect(files).toMatch(/read supplied filenames and paths unchanged.*read_files.*batch.*before any lookup/i);
    expect(files).toMatch(/keep successes.*search only for relative misses/i);
    expect(files).toMatch(/discovery.*listing.*duplicate checks.*unknown paths.*search or list first/i);
    expect(files).toMatch(/authorized workspace and conversation attachments.*stop when resolved/i);
    expect(files).toMatch(/ask if absent or ambiguous/i);
    expect(files).toMatch(/never substitute.*missing absolute paths.*denied reads/i);
    expect(files).not.toContain('`tool_load`');
    expect(prompt).toMatch(/tool calls.*independent.*together.*sequential.*depends/i);
    expect(prompt).not.toContain('Each entry shows');
    expect(prompt).toContain('<ROOT>/<id>/agent.json');
    expect(prompt).toMatch(/field names.*order.*delimiters.*line breaks.*user-designated task materials/i);
    expect(files).toMatch(/`run_program`.*eligible deterministic.*write.*verify/i);
    expect(files).toMatch(/split.*judgment.*approval/i);
    expect(prompt.indexOf('`run_program`')).toBeLessThan(prompt.indexOf('## Runtime injection'));
    expect(prompt).not.toMatch(/for unlisted files, search/i);
  }

  it('names the root only when the working directory is a direct child of it', async () => {
    const { workspaceRootAboveConversationDir } = await import('../../../../src/main/features/group_chat/conv_workspace');
    const root = path.join(tmpDir, 'picked');
    expect(workspaceRootAboveConversationDir(root, path.join(root, 'chat-2026-11-30-1'))).toBe(path.resolve(root));
    expect(workspaceRootAboveConversationDir(root, root)).toBe('');
    expect(workspaceRootAboveConversationDir(root, path.join(root, 'a', 'b'))).toBe('');
    expect(workspaceRootAboveConversationDir(root, path.join(tmpDir, 'elsewhere'))).toBe('');
    expect(workspaceRootAboveConversationDir('', path.join(root, 'x'))).toBe('');
  });

  it.each(['project', 'default'] as const)('tells Commander where the user-selected %s workspace is', async (scope) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const chats = await import('../../../../src/main/features/chats');
    const projects = await import('../../../../src/main/features/projects');
    const workspace = await import('../../../../src/main/features/user_workspace');
    const picked = path.join(tmpDir, `picked-${scope}`);
    fs.mkdirSync(picked, { recursive: true });
    let projectId: string | undefined;
    if (scope === 'project') {
      const created = await projects.createProject(TEST_UID, 'Folder scope');
      if (!created.ok) throw new Error('Project fixture creation failed');
      projectId = created.project.project_id;
      expect(workspace.setWorkspacePath(TEST_UID, picked, projectId).ok).toBe(true);
    } else {
      expect(workspace.setWorkspacePath(TEST_UID, picked).ok).toBe(true);
    }
    await chats.createConversation(TEST_UID, {
      conversationId: `scope-${scope}`, title: 'Edit reader', ...(projectId ? { projectId } : {}),
    });
    if (scope === 'project') {
      const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
      const dir = await getConversationWorkspacePath(TEST_UID, `scope-${scope}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'private-format.txt'), 'PRIVATE_FORMAT_RULE');
    }
    const prompt = await bus._buildCommanderSystemPromptForTest(TEST_UID, `scope-${scope}`, projectId, 'en');
    expectDirectFileReads(prompt);
    const osContext = /^### OS\r?\n([\s\S]*?)(?=^### Environment\b)/m.exec(prompt)?.[1] ?? '';
    expect(osContext).toContain(`${SCOPE} \`${path.resolve(picked)}\``);
    expect(osContext).toContain('may be empty or already contain task materials');
    expect(osContext).toMatch(/working directory may be empty.*user files and other conversations' outputs may still be elsewhere in the workspace/i);
    expect(osContext).toContain(CHECK);
    expect(prompt).not.toMatch(/private-format\.txt|PRIVATE_FORMAT_RULE/);
    expect(osContext).not.toMatch(/bare filenames|missing relative input|list or search/i);
    expect(osContext).toMatch(/after reading.*unclear.*scope permits/i);
    expect(osContext).toContain(path.join(path.resolve(picked), 'edit-reader'));
    expect(prompt).not.toContain('$workspace_scope');
    expect(prompt).not.toContain('$workspace_root');
  });

  it('adds nothing when the actor already works at the workspace root', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    // No conversation record: the working directory falls back to the root.
    const prompt = await bus._buildCommanderSystemPromptForTest(TEST_UID, 'no-record-conversation', undefined, 'en');
    expectDirectFileReads(prompt);
    expect(prompt).not.toContain(SCOPE);
    expect(prompt).not.toContain(CHECK);
    expect(prompt).not.toContain('$workspace_scope');
  });

  it('gives a named Agent the same fact, and nothing without a root', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const root = path.join(tmpDir, 'agent-picked');
    const agent = { agent_id: 'scope-agent', name: 'Scope', workflow: 'Edit files.' };
    const withRoot = await bus._buildAgentInGroupSystemPromptForTest(agent, path.join(root, 'edit-reader'), 'en', root);
    expect(withRoot).not.toMatch(/batch reads.*`tool_load`/i);
    const section = /^### Working directory\r?\n([\s\S]*?)(?=^#{2,3} |\s*$(?![\s\S]))/m.exec(withRoot)?.[1] ?? withRoot;
    expect(section).toContain(`${SCOPE} \`${path.resolve(root)}\``);
    expect(section).toMatch(/bare filenames and relative paths.*without listing or searching first/i);
    expect(section).toMatch(/missing relative input.*only that input/i);
    expect(section).toMatch(/without a specific path.*list or search the selected workspace/i);
    expect(withRoot).toMatch(/field names.*line breaks.*user-designated task materials/i);
    expect(section).toContain('may be empty or already contain task materials');
    expect(section).toContain(CHECK);
    expect(section).toContain("the user's scope permits");
    const withoutRoot = await bus._buildAgentInGroupSystemPromptForTest(agent, path.join(root, 'edit-reader'), 'en');
    expect(withoutRoot).not.toContain(SCOPE);
    expect(withoutRoot).not.toContain(CHECK);
    expect(withoutRoot).not.toContain('$workspace_scope');
  });
});

// 2026-11-10 trace and 2026-12-01 regression runs: a project-scoped directory
// listed only the Agents already in the project, so a request naming the
// user's other Agent read as "not available" and the user was told to add it.
describe("Commander project directory names the user's Agents not in the project", () => {
  const NOTE = 'When the user wants one of them to work here, add it with `project_setup` action `add_agents` first.';

  async function projectPrompt(options: { bind?: string[] } = {}) {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const chats = await import('../../../../src/main/features/chats');
    const projects = await import('../../../../src/main/features/projects');
    const created = await projects.createProject(TEST_UID, 'Mod');
    if (!created.ok) throw new Error('Project fixture creation failed');
    const projectId = created.project.project_id;
    for (const id of options.bind ?? []) expect((await projects.addAgentBinding(TEST_UID, projectId, id)).ok).toBe(true);
    await chats.createConversation(TEST_UID, { conversationId: 'mod-chat', projectId, title: 'Mod work' });
    const scope = await projects.resolveProjectScope(TEST_UID, projectId);
    const prompt = await bus._buildCommanderSystemPromptForTest(TEST_UID, 'mod-chat', projectId, 'en', scope!.agents);
    return { prompt, projectId };
  }
  const notAddedLine = (prompt: string) => prompt.split('\n').find((line) => line.startsWith('Not in this project yet')) ?? '';

  it('lists the Agents add_agents would add, after the available ones, with the one way to add them', async () => {
    writeAgent(customAgentsDir(), 'bound-agent', { name: 'Writer' });
    writeAgent(customAgentsDir(), 'gd-agent', { name: 'GameDesigner' });
    writeAgent(customAgentsDir(), 'qa-agent', { name: 'QATester' });
    writeAgent(customAgentsDir(), 'off-agent', { name: 'Retired' });
    writeAgent(builtinAgentsDir(), 'platform-agent', { name: 'Marketer' });
    writeAgent(builtinAgentsDir(), 'builtin-agent', { name: 'Researcher' }, { seed_source: 'builtin' });
    (await import('../../../../src/main/features/component_enabled')).setAgentEnabled(TEST_UID, 'off-agent', false);
    const { prompt } = await projectPrompt({ bind: ['bound-agent'] });
    const agents = prompt.split('### Agents list')[1];
    expect(agents).toContain('@Writer\n  Source: custom\n  id: bound-agent');
    expect(agents).toContain('@Researcher\n  Source: builtin\n  id: builtin-agent');
    expect(agents).not.toContain('  id: gd-agent');
    const line = notAddedLine(prompt);
    expect(line.split(': ')[1].split(', ').sort()).toEqual(['@GameDesigner', '@Marketer', '@QATester']);
    expect(prompt.split(NOTE)).toHaveLength(2);
    expect(agents.indexOf('- @Writer\n')).toBeLessThan(agents.indexOf(line));
    expect(agents.indexOf(line)).toBeLessThan(agents.indexOf(NOTE));
  });

  it('adds nothing when every Agent is already here or outside a project', async () => {
    writeAgent(customAgentsDir(), 'bound-agent', { name: 'Writer' });
    const { prompt } = await projectPrompt({ bind: ['bound-agent'] });
    expect(notAddedLine(prompt)).toBe('');
    expect(prompt).not.toContain(NOTE);
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const chats = await import('../../../../src/main/features/chats');
    writeAgent(customAgentsDir(), 'gd-agent', { name: 'GameDesigner' });
    await chats.createConversation(TEST_UID, { conversationId: 'direct', title: 'Direct' });
    const direct = await bus._buildCommanderSystemPromptForTest(TEST_UID, 'direct', undefined, 'en');
    expect(direct).toContain('@GameDesigner\n  Source: custom\n  id: gd-agent');
    expect(direct).not.toContain('Not in this project yet');
  });

  it('gives a repeated name its id, which add_agents accepts', async () => {
    writeAgent(customAgentsDir(), 'twin-a', { name: 'Twin' });
    writeAgent(customAgentsDir(), 'twin-b', { name: 'Twin' });
    writeAgent(customAgentsDir(), 'solo', { name: 'Solo' });
    const line = notAddedLine((await projectPrompt()).prompt);
    expect(line).toContain('@Twin (id: twin-a)');
    expect(line).toContain('@Twin (id: twin-b)');
    expect(line).toContain('@Solo');
    expect(line).not.toContain('@Solo (id:');
  });

  it('shows the actionable id when a bound name or an account id shadows an addable name', async () => {
    writeAgent(customAgentsDir(), 'present', { name: 'Twin' });
    writeAgent(customAgentsDir(), 'new-twin', { name: 'Twin' });
    writeAgent(customAgentsDir(), 'new-present', { name: 'present' });
    const line = notAddedLine((await projectPrompt({ bind: ['present'] })).prompt);
    expect(line).toContain('@Twin (id: new-twin)');
    expect(line).toContain('@present (id: new-present)');
  });

  it('bounds the names and counts the rest', async () => {
    for (let i = 0; i < 23; i += 1) writeAgent(customAgentsDir(), `agent-${String(i).padStart(2, '0')}`, { name: `Helper${i}` });
    const line = notAddedLine((await projectPrompt()).prompt);
    expect(line.match(/@Helper\d+/g)).toHaveLength(20);
    expect(line.endsWith(' and 3 more')).toBe(true);
  });
});
