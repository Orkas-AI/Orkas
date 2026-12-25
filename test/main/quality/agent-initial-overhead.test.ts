import { BUILTIN_AGENT_TOOL_SURFACE_CASES } from '../model/core-agent/builtin-agent-tool-surface-fixture';
import { it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';
import { captureMainLogWorkers } from '../../helpers/capture-main-log-workers';

// These fixtures assemble requests without executing Agents. Electron's Node
// test host has no powerMonitor; use an awake clock here. OS suspend tracking
// and the unavailable-monitor fallback retain their system-activity tests.
vi.mock('../../../src/main/util/system-activity', async original => ({
  ...await original<typeof import('../../../src/main/util/system-activity')>(),
  getSystemActivityClock: async () => () => Date.now(),
  getAgentIdleClock: async () => () => Date.now(),
}));


const INITIAL_OVERHEAD_TOKENS = 20_000;

it('measures every shipped Agent in global and project turns and warns on high global initial overhead', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-sync-overhead-'));
  const previous = { workspace: process.env.ORKAS_WORKSPACE_ROOT, skills: process.env.ORKAS_TEST_GLOBAL_SKILLS_ROOT, mode: process.env.ORKAS_TOOL_LOADING_MODE };
  process.env.ORKAS_WORKSPACE_ROOT = root;
  process.env.ORKAS_TEST_GLOBAL_SKILLS_ROOT = path.join(root, 'global-skills');
  process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
  vi.resetModules();
  const closeLogs = await captureMainLogWorkers();
  const rows: any[] = [];
  let selected: any;
  const skillBindings: Array<{ agentId: string; refs: string[] }> = [];
  vi.doMock('../../../src/main/model/core-agent/runner', async () => {
    const actual = await vi.importActual<any>('../../../src/main/model/core-agent/runner');
    return { ...actual, buildRunner: async (...args: any[]) => {
      const built = await actual.buildRunner(...args);
      skillBindings.push({ agentId: selected.agentId,
        refs: [...built.skillMetadataByReadRef.values()].flatMap((skill: any) => [skill.id, skill.name]) });
      return built;
    } };
  });
  vi.doMock('#core-agent', async () => {
    const actual = await vi.importActual<any>('#core-agent');
    return { ...actual, createPiProvider: () => ({
      id: 'custom', name: 'No-network request observation',
      validateAuth: async () => true,
      complete: async () => { throw new Error('Probe must not make secondary model calls'); },
      async *stream(params: any) {
        const initial = { ...params, messages: [] };
        if (selected.agentId === 'commander') {
          const names = params.tools.map((tool: any) => tool.name);
          expect(names).toEqual(expect.arrayContaining(['bash', 'chat_history', 'cross_session_memory', 'dispatch_to',
            'grep_files', 'hand_off_to', 'list_files', 'process_session', 'read_files', 'run_program', 'run_worker',
            'search_files', 'tool_load', 'tool_result', 'web_fetch', 'web_search', 'write_file']));
          const mode = params.tools.find((tool: any) => tool.name === 'dispatch_to').inputSchema.properties.mode;
          expect(mode).toMatchObject({ default: 'sync', enum: ['sync', 'async'] });
          expect(mode.description).toMatch(/sync.*parallel.*one response.*async.*queued task ID/i);
          expect(mode.description).not.toContain('while the task runs');
          const statusRule = params.systemPrompt.indexOf('Report only confirmed progress');
          expect(statusRule).toBeGreaterThan(0);
          expect(statusRule).toBeLessThan(params.systemPrompt.indexOf('## Runtime injection'));
          expect(params.systemPrompt.indexOf('## User language')).toBeGreaterThan(statusRule);
        }
        rows.push({ ...selected, F: actual.estimateCompletionRequestInputTokens(initial), systemChars: params.systemPrompt.length,
          systemSha256: createHash('sha256').update(params.systemPrompt).digest('hex'),
          toolsSha256: createHash('sha256').update(JSON.stringify(params.tools)).digest('hex'),
          toolNames: params.tools.map((tool: any) => tool.name), toolCount: params.tools.length,
          fixture: { locale: 'en', model: 'budget-fixture', contextWindow: 262144, maxTokens: 8192,
            messagesMeasured: 0, userMemory: [], projectMemory: [], explicitLoads: [] } });
        yield { type: 'text_delta', text: 'Fixture complete.' };
        yield { type: 'message_end', model: 'budget-fixture', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
      },
    }) };
  });
  const conversations: string[] = [];
  try {
    const users = await import('../../../src/main/features/users');
    users.activateUser('initial-overhead-fixture');
    const config = await import('../../../src/main/features/config');
    expect(config.setLanguage('en')).toBe('en');
    const auth = await import('../../../src/main/features/auth');
    await auth.addCustomModelEntry({ model: 'budget-fixture', protocol: 'openai', baseUrl: 'https://model.example.test/v1', apiKey: 'synthetic-probe-key', contextWindow: 262144, maxTokens: 8192 });
    const bundled = await import('../../../src/main/features/bundled_content_startup');
    const seeded = await bundled.syncBundledContentForUser('initial-overhead-fixture', { reason: 'first-window' });
    expect(seeded.failed).toEqual([]);
    const agents = await import('../../../src/main/features/agents');
    const entries = (await agents.listAgents()).filter(agent => agent.runtime?.kind !== 'cli');
    const inventory = createRequire(import.meta.url)('../../../bin/builtin-resource-gate.cjs').REQUIRED_BUILTIN_INVENTORY;
    expect(entries.map(agent => agent.agent_id).sort()).toEqual([...inventory.marketplace_agents].sort());
    const chats = await import('../../../src/main/features/chats');
    const state = await import('../../../src/main/features/group_chat/state');
    const bus = await import('../../../src/main/features/group_chat/bus');
    const projects = await import('../../../src/main/features/projects');
    const created = await projects.createProject('initial-overhead-fixture', 'Budget fixture');
    if (!created.ok) throw new Error('Budget fixture project was not created');
    for (const agent of entries) {
      const bound = await projects.addAgentBinding('initial-overhead-fixture', created.project.project_id, agent.agent_id);
      expect(bound.ok).toBe(true);
    }
    for (const scope of ['non-project', 'project'] as const) {
      const projectId = scope === 'project' ? created.project.project_id : undefined;
      for (const agent of [{ agent_id: 'commander', name: 'Commander', tool_list: undefined }, ...entries]) {
        selected = { agentId: agent.agent_id, name: agent.name, configuredGroups: agent.tool_list, scope };
        const cid = `overhead-${scope}-${agent.agent_id}`;
        await chats.createConversation('initial-overhead-fixture', { conversationId: cid, title: 'Initial overhead measurement', ...(projectId ? { projectId } : {}) });
        conversations.push(cid);
        if (agent.agent_id !== 'commander') await state.ensureAgentMember('initial-overhead-fixture', cid, agent.agent_id, agent.name);
        const before = rows.length;
        const bindingsBefore = skillBindings.length;
        await bus.enqueue({ uid: 'initial-overhead-fixture', cid, fromActorId: 'user', text: 'Return the fixture reply.', forceTo: [agent.agent_id] });
        await vi.waitFor(() => expect(bus.isQuiescent('initial-overhead-fixture', cid)).toBe(true), { timeout: 20000 });
        expect(rows.length, agent.agent_id).toBe(before + 1);
        expect(rows.at(-1).toolNames).toContain('tool_result');
        if (agent.agent_id !== 'commander') {
          const scenario = BUILTIN_AGENT_TOOL_SURFACE_CASES.find(entry => entry.agentId === agent.agent_id);
          expect(scenario, agent.name).toBeDefined();
          expect(agent.tool_list, agent.name).toEqual(scenario!.configuredGroups);
          for (const name of scenario!.forbiddenTools) expect(rows.at(-1).toolNames, agent.name).not.toContain(name);
        }
        if (projectId && agent.agent_id === 'commander') expect(rows.at(-1).toolNames).toContain('todo_tasks');
        const bindings = skillBindings.slice(bindingsBefore).filter(row => row.agentId === agent.agent_id);
        expect(bindings.length, `${agent.name} must assemble a real initial runner`).toBeGreaterThan(0);
        for (const ref of ('skill_list' in agent ? agent.skill_list : []) ?? []) {
          expect(bindings[0].refs, `${agent.name} initial request must include its declared Skill ${ref}`).toContain(ref);
        }
      }
    }
    const reportPath = process.env.ORKAS_INITIAL_OVERHEAD_REPORT;
    if (reportPath) fs.writeFileSync(reportPath, JSON.stringify({ sourceRevision: process.env.ORKAS_INITIAL_OVERHEAD_SOURCE_REVISION || null,
      targetRevision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      estimatorSha256: createHash('sha256').update(fs.readFileSync('src/core-agent/src/agent/runner.ts')).digest('hex'),
      resourceManifestSha256: createHash('sha256').update(fs.readFileSync('resources/builtin/_manifest.json')).digest('hex'),
      fixture: 'Clean isolated workspace, shipped resources, no connections, no explicit loading, real bus/client/runner/estimator; provider transport alone observed without network.', rows }, null, 2));
    console.log('[initial-overhead]', rows.map(row => `${row.name}/${row.scope}=${row.F}`).join(' '));
    for (const row of rows) {
      if (row.scope === 'non-project' && row.F > INITIAL_OVERHEAD_TOKENS) {
        console.warn('[agent-initial-overhead] advisory', { agent: row.name, total_tokens: row.F, limit_tokens: INITIAL_OVERHEAD_TOKENS });
      }
    }
  } finally {
    const bus = await import('../../../src/main/features/group_chat/bus');
    for (const cid of conversations) await bus.dropConv('initial-overhead-fixture', cid);
    await drainMainRuntimeForTest();
    await closeLogs();
    vi.doUnmock('#core-agent');
    vi.doUnmock('../../../src/main/model/core-agent/runner');
    for (const [key, value] of Object.entries({ ORKAS_WORKSPACE_ROOT: previous.workspace, ORKAS_TEST_GLOBAL_SKILLS_ROOT: previous.skills, ORKAS_TOOL_LOADING_MODE: previous.mode })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120000);
