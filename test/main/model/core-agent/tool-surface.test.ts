import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createToolLoadTool,
  createToolSurfaceController,
} from '../../../../src/main/model/core-agent/tool-surface';
import {
  getLoadableToolGroupsSystemPromptBlock,
  LOADABLE_TOOL_GROUP_IDS,
  TOOL_CATALOG,
  TOOL_GROUPS,
} from '../../../../src/main/model/core-agent/tool-catalog';
import { TOOL_CATALOG_REVISION } from '../../../../src/main/model/core-agent/tool-catalog-revision';
import { toToolDefinition } from '../../../../src/core-agent/src/tools/base';
const namedAgentGroups = ['workspace.read', 'library'] as const;

describe('tool-surface', () => {
  it('advertises only incremental named Agent fallback while preserving partial groups and atomic loads', () => {
    const availableToolNames = ['read_files', 'library', 'write_file', 'append_file', 'web_search', 'tool_load'];
    const surface = createToolSurfaceController({
      availableToolNames, configuredGroups: ['workspace.read', 'library'], hostRequiredToolNames: ['write_file'],
      scopedEligible: true, dynamicLoadPolicy: 'agent-dependency', allowLegacyAll: false,
    });
    const offered = surface.loadableGroups();
    expect(offered).toEqual(['workspace.write.output', 'web']);
    expect((createToolLoadTool(surface).inputSchema as any).properties.groups.items.enum).toEqual(offered);
    const directory = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames, initialActiveToolNames: surface.activeToolNames(), allowedGroupIds: offered, purpose: 'agent-runtime',
    });
    expect([...directory.matchAll(/^- `([^`]+)`/gm)].map(match => match[1])).toEqual(offered);
    expect(directory).toContain('`append_file`');
    expect(directory).not.toContain('`write_file`');
    expect(surface.loadableGroupsForTool('write_file')).toEqual([]);
    expect(surface.loadableGroupsForTool('append_file')).toEqual(['workspace.write.output']);
    expect(surface.load(['web', 'library']).isError).toBe(true);
    expect(surface.isActive('web_search')).toBe(false);
    expect(surface.isActive('library')).toBe(true);
    expect(JSON.parse(surface.load(['web']).content).newly_activated_tools).toEqual(['web_search']);
    expect(surface.loadableGroupsForTool('web_search')).toEqual([]);
    expect(JSON.parse(surface.load(['web']).content).already_loaded).toEqual(['web']);
    expect(surface.loadableGroups()).toEqual(offered);
  });

  it('keeps active connectors loadable only for missing host context, never for dormant executors', async () => {
    const availableToolNames = ['list_connector_tools', 'call_connector_tool', 'tool_load'];
    const input = {
      availableToolNames, configuredGroups: ['connectors'], scopedEligible: true,
      dynamicLoadPolicy: 'agent-dependency' as const, allowLegacyAll: false,
    };
    const contextByGroup = { connectors: 'Connected service directory' };
    const surface = createToolSurfaceController({ ...input, contextByGroup });
    expect(surface.loadableGroups()).toEqual(['connectors']);
    const directory = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames, initialActiveToolNames: surface.activeToolNames(),
      allowedGroupIds: surface.loadableGroups(), purpose: 'agent-runtime',
    });
    expect(directory).toContain('`connectors`');
    expect(directory).not.toContain('`list_connector_tools`');
    const receipt = await createToolLoadTool(surface).execute({ groups: ['connectors'] }, { state: {} });
    expect(JSON.parse(receipt.content)).toMatchObject({
      loaded_group_context: contextByGroup, already_loaded: ['connectors'], newly_activated_tools: [],
    });
    const full = createToolSurfaceController({ ...input, contextByGroup: { connectors: '  ' } });
    expect(full.dynamicLoading).toBe(false);
    expect(full.isActive('tool_load')).toBe(false);
    expect(createToolSurfaceController({ ...input, contextByGroup, dynamicLoadableToolNames: [] }).loadableGroups()).toEqual([]);
  });

  it('offers only incremental Commander groups and keeps partially active parents usable', () => {
    const availableToolNames = ['read_files', 'bash', 'process_session', 'interactive_cli', 'write_file', 'append_file', 'web_search'];
    const surface = createToolSurfaceController({
      availableToolNames, hostPreloadGroups: ['workspace.read', 'workspace.execute.command', 'web'],
      hostRequiredToolNames: ['write_file'], scopedEligible: true, allowLegacyAll: false,
    });
    const offered = surface.loadableGroups();
    const directory = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames, initialActiveToolNames: surface.activeToolNames(), allowedGroupIds: offered,
    });
    expect(offered).toEqual(['workspace', 'workspace.write', 'workspace.write.output', 'workspace.execute', 'workspace.execute.session']);
    expect((createToolLoadTool(surface).inputSchema as any).properties.groups.items.enum).toEqual(offered);
    for (const id of offered) expect(directory).toContain('`' + id + '`');
    for (const id of ['workspace.read', 'workspace.execute.command', 'web']) {
      expect(directory).not.toContain('`' + id + '`');
    }
    expect(directory).toContain('`interactive_cli`');
    expect(directory).toContain('`append_file`');
    expect(surface.loadableGroupsForTool('bash')).toEqual([]);
    expect(surface.loadableGroupsForTool('interactive_cli')).toEqual(['workspace.execute.session']);
    expect(surface.load(['workspace.execute', 'web']).isError).toBe(true);
    expect(surface.isActive('interactive_cli')).toBe(false);
    expect(surface.isActive('bash')).toBe(true);
    expect(JSON.parse(surface.load(['workspace.execute']).content)).toMatchObject({ newly_activated_tools: ['interactive_cli'] });
    expect(surface.isActive('append_file')).toBe(false);
    expect(surface.loadableGroups()).toEqual(offered);
    expect(JSON.parse(surface.load(['workspace.execute']).content).already_loaded).toEqual(['workspace.execute']);
  });

  it.each(['scoped', 'legacy'] as const)('exposes only apply_patch for text editing in %s mode', (mode) => {
    process.env.ORKAS_TOOL_LOADING_MODE = mode;
    const surface = createToolSurfaceController({
      availableToolNames: ['apply_patch', 'edit_file', 'tool_load'],
      scopedEligible: true,
    });
    if (mode === 'scoped') {
      const loaded = JSON.parse(surface.load(['workspace.write.edit']).content);
      expect(loaded.newly_activated_tools).toEqual(['apply_patch']);
    }
    expect(surface.isActive('apply_patch')).toBe(true);
    expect(surface.isActive('edit_file')).toBe(false);
    expect(surface.loadableGroupsForTool('edit_file')).toEqual([]);
  });

  it('loads application operations separately from Orkas navigation and keeps them unavailable to named Agents', () => {
    const available = ['list_apps', 'save_app', 'open_app_view', 'app_health', 'tool_load'];
    const surface = createToolSurfaceController({ availableToolNames: available, scopedEligible: true });
    expect(surface.isActive('save_app')).toBe(false);
    surface.load(['management.app']);
    expect(surface.isActive('open_app_view')).toBe(true);
    expect(surface.isActive('app_health')).toBe(true);
    expect(surface.isActive('list_apps')).toBe(false);
    expect(surface.isActive('save_app')).toBe(false);
    expect(JSON.parse(surface.load(['apps']).content)).toMatchObject({ newly_activated_tools: ['list_apps', 'save_app'] });
    const agent = createToolSurfaceController({ availableToolNames: ['tool_load'], scopedEligible: true,
      dynamicLoadPolicy: 'agent-dependency', allowLegacyAll: false });
    expect(agent.load(['apps']).isError).toBe(true);
    expect(agent.loadableGroups()).not.toContain('apps');
  });

  it.each([
    ['management.projects', 'project_setup'],
    ['management.todos', 'todo_tasks'],
    ['management.automation', 'auto_tasks'],
  ])('loads only the requested management capability: %s', (group, expected) => {
    const mutations = ['todo_tasks', 'project_setup', 'auto_tasks'];
    const surface = createToolSurfaceController({
      availableToolNames: [...mutations, 'tool_load'], scopedEligible: true,
    });
    expect(surface.load([group]).isError).toBeFalsy();
    expect(surface.activeToolNames().filter(name => mutations.includes(name))).toEqual([expected]);
  });

  it.each(['management.projects', 'management.todos'])('preserves saved Agent backlog access from %s without project mutation authority', group => {
    const surface = createToolSurfaceController({
      availableToolNames: ['todo_tasks', 'project_setup', 'tool_load'],
      configuredGroups: [group], scopedEligible: true,
      dynamicLoadPolicy: 'agent-dependency', allowLegacyAll: false,
    });
    expect(surface.isActive('todo_tasks')).toBe(true);
    expect(surface.isActive('project_setup')).toBe(false);
    expect(surface.loadedGroups()).toEqual(['management.todos']);
    expect(surface.loadableGroups()).toEqual([]);
    expect(surface.loadableGroupsForTool('todo_tasks')).toEqual([]);
    expect(surface.load(['management.todos']).isError).toBe(true);
  });

  it('rejects retired Agent load aliases atomically while accepting the current dependency id', () => {
    const make = () => createToolSurfaceController({
      availableToolNames: ['todo_tasks', 'tool_load'], scopedEligible: true,
      dynamicLoadPolicy: 'agent-dependency', allowLegacyAll: false,
    });
    const surface = make();
    expect(surface.load(['management.projects']).isError).toBe(true);
    expect(surface.isActive('todo_tasks')).toBe(false);
    expect(JSON.parse(surface.load(['management.todos']).content)).toMatchObject({
      ok: true, newly_loaded: ['management.todos'], newly_activated_tools: ['todo_tasks'],
    });
    const mixed = make();
    expect(mixed.load(['management.projects', 'management.todos']).isError).toBe(true);
    expect(mixed.isActive('todo_tasks')).toBe(false);
  });

  it.each(['fs', 'shell', 'pdf', 'kb', 'image', 'video', 'connector'])('rejects retired tool-load shorthand without activating any capability: %s', alias => {
    const surface = createToolSurfaceController({ availableToolNames: TOOL_CATALOG.map(entry => entry.name), scopedEligible: true });
    const before = surface.activeToolNames();
    expect(surface.load([alias]).isError).toBe(true);
    expect(surface.activeToolNames()).toEqual(before);
  });

  it.each(LOADABLE_TOOL_GROUP_IDS)('activates exactly the available descendants of %s, then resets next turn', (groupId) => {
    const available = TOOL_CATALOG.filter((entry) => !entry.ownerAgent).map((entry) => entry.name);
    const surface = createToolSurfaceController({ availableToolNames: available, scopedEligible: true });
    const baseline = surface.activeToolNames();
    const directory = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: available,
      initialActiveToolNames: baseline,
      allowedGroupIds: surface.loadableGroups(),
    });
    // Independent graph walk: do not derive expected membership with the
    // production expandToolGroups/toolNamesForGroups implementation under test.
    const descendants = new Set<string>([groupId]);
    for (let depth = 0; depth < TOOL_GROUPS.length; depth++) {
      for (const group of TOOL_GROUPS) if (group.parent && descendants.has(group.parent)) descendants.add(group.id);
    }
    const expected = TOOL_CATALOG.filter((entry) => entry.name !== 'edit_file' && available.includes(entry.name)
      && entry.loadGroups?.some((group) => descendants.has(group))).map((entry) => entry.name);
    expect(expected.length).toBeGreaterThan(0);
    expect(directory).toContain(`\`${groupId}\``);
    for (const name of expected.filter((name) => !baseline.includes(name))) expect(directory).toContain(`\`${name}\``);
    const loaded = JSON.parse(surface.load([groupId]).content);
    expect(loaded.ok).toBe(true);
    expect(new Set(surface.activeToolNames())).toEqual(new Set([...baseline, ...expected]));
    expect(new Set(loaded.newly_activated_tools)).toEqual(new Set(expected.filter((name) => !baseline.includes(name))));
    expect(JSON.parse(surface.load([groupId]).content).newly_activated_tools).toEqual([]);
    const next = createToolSurfaceController({ availableToolNames: available, scopedEligible: true });
    expect(next.activeToolNames()).toEqual(baseline);
  });

  let previousMode: string | undefined;

  beforeEach(() => {
    previousMode = process.env.ORKAS_TOOL_LOADING_MODE;
  });

  afterEach(() => {
    if (previousMode === undefined) delete process.env.ORKAS_TOOL_LOADING_MODE;
    else process.env.ORKAS_TOOL_LOADING_MODE = previousMode;
  });

  it('uses scoped mode by default for an eligible new session', () => {
    delete process.env.ORKAS_TOOL_LOADING_MODE;
    const surface = createToolSurfaceController({
      availableToolNames: ['read_files', 'write_file', 'web_search', 'tool_load'],
      configuredGroups: ['workspace.read'],
      scopedEligible: true,
    });

    expect(surface.mode).toBe('scoped');
    expect(surface.dynamicLoading).toBe(true);
    expect(surface.activeToolNames()).toEqual(expect.arrayContaining(['read_files', 'tool_load']));
    expect(surface.activeToolNames()).toHaveLength(2);
  });

  it('makes an explicitly configured named Agent Library available on the first request and every new turn', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const make = (configuredGroups: readonly string[]) => createToolSurfaceController({
      availableToolNames: TOOL_CATALOG.map(entry => entry.name),
      configuredGroups,
      scopedEligible: true,
      dynamicLoadPolicy: 'agent-dependency',
      allowLegacyAll: false,
    });
    for (const surface of [make(namedAgentGroups), make(namedAgentGroups)]) {
      // A durable Library request must not depend on a speculative workspace
      // search or successful fallback activation before the first source read.
      expect(surface.isActive('library')).toBe(true);
      expect(surface.isActive('read_files')).toBe(true);
      expect(surface.isActive('project_setup')).toBe(false);
    }
    const negativeControl = make(namedAgentGroups.filter(group => group !== 'library'));
    expect(negativeControl.isActive('library')).toBe(false);
  });

  it('keeps the full available surface when legacy rollback is explicit', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'legacy';
    const surface = createToolSurfaceController({
      availableToolNames: ['read_files', 'write_file', 'web_search'],
      configuredGroups: [],
      scopedEligible: true,
    });

    expect(surface.mode).toBe('legacy_all');
    expect(surface.activeToolNames()).toEqual(['read_files', 'write_file', 'web_search']);
  });

  it('keeps fixed actors scoped, drops restored dynamic groups, and rejects loading', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'legacy';
    const states: Array<{ loadedGroups: string[] }> = [];
    const surface = createToolSurfaceController({
      availableToolNames: ['read_files', 'write_file', 'web_search'],
      configuredGroups: ['workspace.write'],
      restoredState: {
        version: 2,
        mode: 'legacy_all',
        loadedGroups: ['web'],
        catalogRevision: '4',
      },
      preserveLegacySession: true,
      scopedEligible: true,
      dynamicLoading: false,
      persist: (state) => states.push(state),
    });

    expect(surface.mode).toBe('scoped');
    expect(surface.dynamicLoading).toBe(false);
    expect(surface.activeToolNames()).toEqual(['write_file']);
    expect(surface.isActive('web_search')).toBe(false);
    expect(surface.load(['web'])).toMatchObject({ isError: true });
    expect(JSON.parse(surface.load(['web']).content)).toEqual({
      ok: false,
      error: 'E_TOOL_LOADING_DISABLED',
    });
    expect(states.at(-1)?.loadedGroups).toEqual([]);
  });

  it('observes host-owned current-turn grants independently of dynamic loading', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const runtimeGrantedGroups: string[] = [];
    const surface = createToolSurfaceController({
      availableToolNames: ['read_files', 'web_search', 'list_connector_tools', 'call_connector_tool'],
      configuredGroups: ['web'],
      runtimeGrantedGroups,
      scopedEligible: true,
      dynamicLoading: false,
    });

    expect(surface.isActive('web_search')).toBe(true);
    expect(surface.isActive('list_connector_tools')).toBe(false);
    expect(surface.load(['connectors'])).toMatchObject({ isError: true });

    runtimeGrantedGroups.push('connectors');

    expect(surface.isActive('list_connector_tools')).toBe(true);
    expect(surface.isActive('call_connector_tool')).toBe(true);
    expect(surface.loadedGroups()).toEqual(['web', 'connectors']);
    expect(surface.dynamicLoading).toBe(false);
    expect(surface.runtimeStats()).toEqual({
      loadCalls: 1,
      newlyLoadedGroups: [],
      newlyActivatedToolNames: [],
    });
  });

  it('gives a named Agent a current-turn fallback limited to Agent dependency groups', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'legacy';
    const surface = createToolSurfaceController({
      availableToolNames: [
        'read_files', 'write_file', 'web_search', 'open_app_view', 'app_health',
        'skill_search', 'marketplace_search', 'auto_tasks', 'tool_load',
      ],
      configuredGroups: ['workspace.read'],
      scopedEligible: true,
      dynamicLoading: true,
      dynamicLoadPolicy: 'agent-dependency',
      allowLegacyAll: false,
    });
    const loadTool = createToolLoadTool(surface);
    const groupEnum = ((loadTool.inputSchema as any).properties.groups.items.enum) as string[];

    expect(loadTool.description).toContain('in-domain request');
    expect(loadTool.description).toContain('does not expand the Agent domain');
    expect(surface.mode).toBe('scoped');
    expect(surface.activeToolNames()).toEqual(expect.arrayContaining(['read_files', 'tool_load']));
    expect(surface.isActive('write_file')).toBe(false);
    for (const group of [
      'management',
      'management.app',
      'management.skills',
      'management.marketplace',
    ]) {
      expect(surface.load([group as any])).toMatchObject({ isError: true });
      expect(groupEnum).not.toContain(group);
    }
    expect(surface.load(['management.automation']).isError).toBeFalsy();
    expect(surface.isActive('auto_tasks')).toBe(true);
    expect(surface.isActive('open_app_view')).toBe(false);
    expect(surface.isActive('app_health')).toBe(false);
    expect(surface.isActive('skill_search')).toBe(false);
    expect(surface.isActive('marketplace_search')).toBe(false);
    expect(groupEnum).toContain('workspace.write.output');
    expect(groupEnum).not.toContain('workspace');
    expect(groupEnum).not.toContain('workspace.write');
    expect(groupEnum).not.toContain('runtime');

    expect(surface.load(['workspace.write'])).toMatchObject({ isError: true });
    expect(JSON.parse(surface.load(['workspace.write.output']).content)).toMatchObject({
      ok: true,
      newly_loaded: ['workspace.write.output'],
    });
    expect(surface.isActive('write_file')).toBe(true);
  });

  it('keeps the tool_load enum aligned with runtime availability and validates its bounds', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const surface = createToolSurfaceController({
      availableToolNames: ['read_files', 'web_search', 'tool_load'],
      scopedEligible: true,
      dynamicLoadPolicy: 'agent-dependency',
      allowLegacyAll: false,
    });
    const loadTool = createToolLoadTool(surface);
    const groupEnum = ((loadTool.inputSchema as any).properties.groups.items.enum) as string[];
    const promptBlock = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: ['read_files', 'web_search', 'tool_load'],
      allowedGroupIds: surface.loadableGroups(),
      purpose: 'agent-runtime',
    });
    const promptGroups = [...promptBlock.matchAll(/^- `([^`]+)`/gm)]
      .map((match) => match[1]);

    expect(surface.loadableGroups()).toEqual(['workspace.read', 'web']);
    expect(groupEnum).toEqual(['workspace.read', 'web']);
    expect(promptGroups).toEqual(surface.loadableGroups());
    expect(promptBlock).not.toContain('`office.pdf`');
    expect(surface.load(['office.pdf'])).toMatchObject({ isError: true });
    expect(JSON.parse(surface.load(['web', 'web']).content)).toEqual({
      ok: false,
      error: 'E_TOOL_GROUP_DUPLICATE',
      duplicates: ['web'],
    });
    expect(JSON.parse(surface.load([
      'web', 'workspace.read', 'web', 'workspace.read', 'web',
      'workspace.read', 'web', 'workspace.read', 'web',
    ]).content)).toEqual({
      ok: false,
      error: 'E_TOOL_GROUP_LIMIT',
      max_groups: 8,
    });
    expect(surface.isActive('web_search')).toBe(false);
    expect(JSON.parse(surface.load(['web']).content)).toMatchObject({
      ok: true,
      newly_loaded: ['web'],
    });
    expect(surface.isActive('web_search')).toBe(true);
  });

  it('separates dormant host-grantable tools from model-loadable fallback groups', () => {
    const runtimeGrantedGroups: string[] = [];
    const surface = createToolSurfaceController({
      availableToolNames: [
        'web_search', 'list_connector_tools', 'call_connector_tool', 'tool_load',
      ],
      dynamicLoadableToolNames: ['web_search', 'tool_load'],
      runtimeGrantedGroups,
      scopedEligible: true,
      dynamicLoading: true,
      dynamicLoadPolicy: 'agent-dependency',
      allowLegacyAll: false,
    });

    expect(surface.loadableGroups()).toContain('web');
    expect(surface.loadableGroups()).not.toContain('connectors');
    expect(surface.load(['connectors'])).toMatchObject({ isError: true });
    expect(surface.isActive('list_connector_tools')).toBe(false);

    runtimeGrantedGroups.push('connectors');
    expect(surface.isActive('list_connector_tools')).toBe(true);
    expect(surface.isActive('call_connector_tool')).toBe(true);
  });

  it('keeps Commander Connector setup tools non-resident and loadable without configured actions', () => {
    const surface = createToolSurfaceController({
      availableToolNames: [
        'list_connector_tools', 'call_connector_tool', 'add_custom_connector', 'connector_setup', 'tool_load',
      ],
      dynamicLoadableToolNames: ['add_custom_connector', 'connector_setup', 'tool_load'],
      scopedEligible: true,
      dynamicLoading: true,
      dynamicLoadPolicy: 'loadable',
    });

    expect(surface.loadableGroups()).toContain('connectors');
    expect(surface.isActive('connector_setup')).toBe(false);
    expect(surface.isActive('add_custom_connector')).toBe(false);
    expect(surface.load(['connectors'])).not.toMatchObject({ isError: true });
    expect(surface.isActive('add_custom_connector')).toBe(true);
    expect(surface.isActive('connector_setup')).toBe(true);
    expect(surface.isActive('list_connector_tools')).toBe(false);
    expect(surface.isActive('call_connector_tool')).toBe(false);

    const directory = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: ['add_custom_connector', 'connector_setup', 'tool_load'],
      allowedGroupIds: surface.loadableGroups(),
    });
    expect(directory).toContain('`add_custom_connector` — '
      + TOOL_CATALOG.find(entry => entry.name === 'add_custom_connector')!.summary);
    expect(directory).toMatch(/`connector_setup`[^\n]*Setup\/reconnect any built-in/);
    expect(directory).not.toContain('`list_connector_tools`');
    expect(directory).not.toContain('`call_connector_tool`');
    expect(directory).toContain('- `connectors`\n');
  });

  it('activates configured leaves plus host-managed and required tools', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const surface = createToolSurfaceController({
      availableToolNames: [
        'read_files', 'write_file', 'bash', 'web_search',
        'chat_history', 'manage_execution_plan', 'tool_load',
      ],
      configuredGroups: ['workspace.write'],
      hostRequiredToolNames: ['read_files'],
      scopedEligible: true,
    });

    expect(surface.mode).toBe('scoped');
    expect(surface.isActive('write_file')).toBe(true);
    expect(surface.isActive('read_files')).toBe(true);
    expect(surface.isActive('chat_history')).toBe(true);
    expect(surface.isActive('manage_execution_plan')).toBe(true);
    expect(surface.isActive('tool_load')).toBe(true);
    expect(surface.isActive('bash')).toBe(false);
    expect(surface.isActive('web_search')).toBe(false);
  });

  it('keeps configured and host-preloaded groups out of durable dynamic state', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const states: Array<{ loadedGroups: string[] }> = [];
    const surface = createToolSurfaceController({
      availableToolNames: ['read_files', 'web_search', 'tool_load'],
      configuredGroups: ['web'],
      hostPreloadGroups: ['workspace.read'],
      scopedEligible: true,
      persist: (state) => states.push(state),
    });

    expect(surface.loadedGroups()).toEqual(['workspace.read', 'web']);
    expect(surface.isActive('read_files')).toBe(true);
    expect(surface.isActive('web_search')).toBe(true);
    expect(states.at(-1)?.loadedGroups).toEqual([]);

    expect(surface.loadableGroups()).toEqual([]);
    expect(surface.dynamicLoading).toBe(false);
    expect(surface.load(['web', 'workspace.read']).isError).toBe(true);
    expect(surface.loadedGroups()).toEqual(['workspace.read', 'web']);
    expect(states.at(-1)?.loadedGroups).toEqual([]);
  });

  it('batch-loads groups for the current turn without persisting them', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const states: unknown[] = [];
    const surface = createToolSurfaceController({
      availableToolNames: [
        'read_files', 'write_file', 'bash', 'create_artifact', 'library', 'tool_load',
      ],
      scopedEligible: true,
      persist: (state) => states.push(state),
    });
    const load = createToolLoadTool(surface);
    expect(load.description).toContain('current user turn');

    const first = JSON.parse((await load.execute(
      { groups: ['workspace', 'library'] },
      { state: {} },
    )).content);
    expect(first).toMatchObject({
      ok: true,
      newly_loaded: ['workspace', 'library'],
      unavailable: [],
    });
    expect(surface.loadedGroups()).toEqual(['workspace', 'library']);
    expect(['read_files', 'write_file', 'bash', 'create_artifact'].every((name) => surface.isActive(name)))
      .toBe(true);
    expect(surface.isActive('library')).toBe(true);

    const second = JSON.parse((await load.execute({ groups: ['workspace.read'] }, { state: {} })).content);
    expect(second).toMatchObject({ ok: true, already_loaded: ['workspace.read'] });
    expect(states).toEqual([expect.objectContaining({
      version: 3,
      mode: 'scoped',
      loadedGroups: [],
      catalogRevision: TOOL_CATALOG_REVISION,
    })]);
    expect(surface.runtimeStats()).toEqual({
      loadCalls: 2,
      newlyLoadedGroups: ['workspace', 'library'],
      newlyActivatedToolNames: [
        'read_files',
        'write_file',
        'bash',
        'create_artifact',
        'library',
      ],
    });
  });

  it('returns configured group context only after that group loads successfully', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const surface = createToolSurfaceController({
      availableToolNames: [
        'web_search', 'list_connector_tools', 'call_connector_tool', 'tool_load',
      ],
      scopedEligible: true,
      dynamicLoadPolicy: 'agent-dependency',
      allowLegacyAll: false,
      contextByGroup: { connectors: '## Connectors\n\n- **notion** — Notion' },
    });
    const load = createToolLoadTool(surface);

    const unrelated = JSON.parse((await load.execute(
      { groups: ['web'] },
      { state: {} },
    )).content);
    expect(unrelated).not.toHaveProperty('loaded_group_context');

    const loaded = JSON.parse((await load.execute(
      { groups: ['connectors'] },
      { state: {} },
    )).content);
    expect(loaded).toMatchObject({
      ok: true,
      newly_loaded: ['connectors'],
      loaded_group_context: {
        connectors: '## Connectors\n\n- **notion** — Notion',
      },
    });

    const rejected = await load.execute({ groups: ['management'] }, { state: {} });
    expect(rejected.isError).toBe(true);
    expect(JSON.parse(rejected.content)).not.toHaveProperty('loaded_group_context');
  });

  it('keeps Management out of Agent dependencies and isolates focused runtime children', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const states: Array<{ loadedGroups: string[] }> = [];
    const surface = createToolSurfaceController({
      availableToolNames: [
        'open_app_view', 'app_health', 'skill_search', 'marketplace_search',
        'auto_tasks', 'skill_manage', 'tool_load',
      ],
      // A stale or bypassed Agent config must not preload a runtime-only group.
      configuredGroups: ['management'],
      scopedEligible: true,
      persist: (state) => states.push(state),
    });

    expect(surface.isActive('skill_manage')).toBe(true);
    expect(surface.isActive('tool_load')).toBe(true);
    expect(surface.isActive('open_app_view')).toBe(false);
    expect(surface.isActive('app_health')).toBe(false);
    expect(surface.isActive('skill_search')).toBe(false);
    expect(surface.isActive('marketplace_search')).toBe(false);
    expect(surface.isActive('auto_tasks')).toBe(false);
    expect(states.at(-1)?.loadedGroups).toEqual([]);

    expect(JSON.parse(surface.load(['management.skills']).content)).toMatchObject({
      ok: true,
      newly_loaded: ['management.skills'],
      unavailable: [],
    });
    expect(surface.isActive('skill_search')).toBe(true);
    expect(surface.isActive('app_health')).toBe(false);
    expect(surface.isActive('marketplace_search')).toBe(false);
    expect(surface.isActive('auto_tasks')).toBe(false);
    expect(states.at(-1)?.loadedGroups).toEqual([]);

    expect(JSON.parse(surface.load(['management.app']).content)).toMatchObject({
      ok: true,
      newly_loaded: ['management.app'],
      unavailable: [],
    });
    expect(surface.isActive('open_app_view')).toBe(true);
    expect(surface.isActive('app_health')).toBe(true);
    expect(surface.isActive('skill_search')).toBe(true);
    expect(surface.isActive('marketplace_search')).toBe(false);
    expect(surface.isActive('auto_tasks')).toBe(false);

    expect(JSON.parse(surface.load(['management.automation']).content)).toMatchObject({
      ok: true,
      newly_loaded: ['management.automation'],
      unavailable: [],
    });
    expect(surface.isActive('auto_tasks')).toBe(true);
    expect(surface.isActive('marketplace_search')).toBe(false);
    expect(surface.runtimeStats()).toEqual({
      loadCalls: 3,
      newlyLoadedGroups: ['management.app', 'management.skills', 'management.automation'],
      newlyActivatedToolNames: [
        'skill_search', 'open_app_view', 'app_health', 'auto_tasks',
      ],
    });
  });

  it('rejects host-managed, unknown, and unavailable groups without leaking tools', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const surface = createToolSurfaceController({
      availableToolNames: ['read_files', 'tool_load'],
      scopedEligible: true,
    });

    const result = surface.load(['context', 'not-real', 'office']);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toEqual({
      ok: false,
      error: 'E_TOOL_GROUP_INVALID',
      unavailable: ['context', 'not-real', 'office'],
      available_groups: ['workspace', 'workspace.read'],
    });
    expect(surface.isActive('read_files')).toBe(false);
  });

  it('drops persisted dynamic groups between turns and preserves pre-feature sessions', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const migratedV2States: Array<{ version: number; loadedGroups: string[] }> = [];
    const restored = createToolSurfaceController({
      availableToolNames: ['read_files', 'web_search', 'tool_load'],
      restoredState: {
        version: 2,
        mode: 'scoped',
        loadedGroups: ['web'],
        catalogRevision: '5',
      },
      scopedEligible: true,
      persist: (state) => migratedV2States.push(state),
    });
    expect(restored.mode).toBe('scoped');
    expect(restored.isActive('web_search')).toBe(false);
    expect(migratedV2States).toEqual([expect.objectContaining({
      version: 3,
      loadedGroups: [],
    })]);

    const migratedStates: Array<{ version: number; loadedGroups: string[] }> = [];
    const ambiguousV1 = createToolSurfaceController({
      availableToolNames: ['read_files', 'web_search', 'tool_load'],
      restoredState: {
        version: 1,
        mode: 'scoped',
        loadedGroups: ['workspace.read', 'web'],
        catalogRevision: '1',
      },
      scopedEligible: true,
      persist: (state) => migratedStates.push(state),
    });
    expect(ambiguousV1.mode).toBe('scoped');
    expect(ambiguousV1.isActive('web_search')).toBe(false);
    expect(migratedStates.at(-1)).toMatchObject({ version: 3, loadedGroups: [] });

    const oldSession = createToolSurfaceController({
      availableToolNames: ['read_files', 'web_search'],
      preserveLegacySession: true,
      scopedEligible: true,
    });
    expect(oldSession.mode).toBe('legacy_all');
    expect(oldSession.activeToolNames()).toEqual(['read_files', 'web_search']);
  });

  it('does not rewrite an unchanged v3 marker and clears older alias caches once', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const states: Array<{ version: number; loadedGroups: string[]; catalogRevision?: string }> = [];
    const restored = createToolSurfaceController({
      availableToolNames: ['library', 'tool_load'],
      restoredState: {
        version: 2,
        mode: 'scoped',
        loadedGroups: ['kb'],
        catalogRevision: '0',
      },
      scopedEligible: true,
      persist: (state) => states.push(state),
    });

    expect(restored.isActive('library')).toBe(false);
    expect(restored.loadedGroups()).toEqual([]);
    expect(states).toEqual([expect.objectContaining({
      version: 3,
      loadedGroups: [],
      catalogRevision: TOOL_CATALOG_REVISION,
    })]);

    const priorRevisionWrites: unknown[] = [];
    createToolSurfaceController({
      availableToolNames: ['library', 'tool_load'],
      restoredState: {
        version: 3,
        mode: 'scoped',
        loadedGroups: [],
        catalogRevision: '12',
      },
      scopedEligible: true,
      persist: (state) => priorRevisionWrites.push(state),
    });
    expect(priorRevisionWrites).toEqual([expect.objectContaining({
      version: 3,
      loadedGroups: [],
      catalogRevision: TOOL_CATALOG_REVISION,
    })]);

    const unchangedWrites: unknown[] = [];
    createToolSurfaceController({
      availableToolNames: ['library', 'tool_load'],
      restoredState: {
        version: 3,
        mode: 'scoped',
        loadedGroups: [],
        catalogRevision: TOOL_CATALOG_REVISION,
      },
      scopedEligible: true,
      persist: (state) => unchangedWrites.push(state),
    });
    expect(unchangedWrites).toEqual([]);
  });

  it('does not revive a revision-10 library load after citation verification moves to web', () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const states: Array<{
      version: number;
      loadedGroups: string[];
      catalogRevision?: string;
    }> = [];
    const surface = createToolSurfaceController({
      availableToolNames: [
        'library',
        'web_fetch',
        'research_verify_citations',
        'tool_load',
      ],
      restoredState: {
        version: 3,
        mode: 'scoped',
        // v3 normally persists no dynamic groups. Keep this adversarial value
        // to prove stale/corrupt sidecars fail closed across the group move.
        loadedGroups: ['library'],
        catalogRevision: '10',
      },
      scopedEligible: true,
      persist: (state) => states.push(state),
    });

    expect(surface.isActive('library')).toBe(false);
    expect(surface.isActive('web_fetch')).toBe(false);
    expect(surface.isActive('research_verify_citations')).toBe(false);
    expect(states).toEqual([expect.objectContaining({
      version: 3,
      loadedGroups: [],
      catalogRevision: TOOL_CATALOG_REVISION,
    })]);

    expect(JSON.parse(surface.load(['library']).content)).toMatchObject({
      ok: true,
      newly_loaded: ['library'],
    });
    expect(surface.isActive('library')).toBe(true);
    expect(surface.isActive('research_verify_citations')).toBe(false);

    expect(JSON.parse(surface.load(['web']).content)).toMatchObject({
      ok: true,
      newly_loaded: ['web'],
    });
    expect(surface.isActive('web_fetch')).toBe(true);
    expect(surface.isActive('research_verify_citations')).toBe(true);
    expect(states).toHaveLength(1);
  });

  it('maps deferred names and purposes to loadable groups without repeating active tool descriptions', () => {
    const options = {
      availableToolNames: [
        'read_files', 'write_file', 'publish_outputs', 'create_pdf', 'web_search', 'marketplace_search',
      ],
      hostPreloadGroups: ['workspace.read', 'web'],
      hostRequiredToolNames: ['publish_outputs'],
      scopedEligible: true,
      allowLegacyAll: false,
    };
    const surface = createToolSurfaceController(options);
    const block = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: options.availableToolNames,
      initialActiveToolNames: surface.activeToolNames(),
      allowedGroupIds: surface.loadableGroups(),
    });

    expect(block).not.toContain('`workspace.read`');
    expect(block).toContain('`workspace.write`');
    expect(block).toContain('`office`');
    expect(block).not.toContain('`web`');
    expect(block).toContain('- `management`\n');
    expect(block).toContain('smallest sufficient groups');
    expect(block).toContain('a parent includes all child groups');
    // The directory owns hierarchy/discovery; the active tool definition
    // already owns invocation timing, batching and permission semantics.
    const loadTool = createToolLoadTool(surface);
    expect(loadTool.description).toContain('not currently exposed');
    expect(loadTool.description).toContain('next model round');
    expect(loadTool.description).toContain('current user turn only');
    expect(loadTool.description).toContain('Loading never grants execution permissions');
    expect(block).not.toContain('current user turn only');
    expect(block).not.toContain('not currently exposed');
    expect(block).not.toMatch(/runtime.only|Agent dependency/i);
    expect(block).not.toContain('Fallback only');
    expect(block).toContain('`workspace.write.output` — Workspace output.\n      - `write_file` — Write a text file.');
    expect(block).toContain('`office.pdf` — PDF.\n    - `create_pdf` — Create a PDF from Markdown or HTML.');
    expect(block).toContain('`management.marketplace` — Marketplace management.\n    - `marketplace_search` — Search the marketplace.');
    expect(block).not.toContain('`read_files`');
    expect(block).not.toContain('`publish_outputs`');
    expect(block).not.toContain('`web_search`');
    expect(block).not.toContain('`edit_pdf`');
    expect(block).not.toContain('`media`');
    expect(block).not.toContain('(loaded)');
  });

  it.each(['loadable', 'agent-dependency'] as const)(
    'advertises the per-call limit and permits loading additional groups under the %s policy',
    async (policy) => {
      process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
      const availableToolNames = TOOL_CATALOG.map(({ name }) => name);
      const surface = createToolSurfaceController({
        availableToolNames,
        scopedEligible: true,
        allowLegacyAll: false,
        dynamicLoadPolicy: policy,
      });
      const loadTool = createToolLoadTool(surface);
      const definition = toToolDefinition(loadTool);
      const directory = getLoadableToolGroupsSystemPromptBlock({
        availableToolNames,
        allowedGroupIds: surface.loadableGroups(),
        purpose: policy === 'agent-dependency' ? 'agent-runtime' : 'runtime',
      });

      expect(definition.inputSchema).toMatchObject({ properties: { groups: { maxItems: 8 } } });
      expect(definition.description).toMatch(/8 groups per call/i);
      expect(definition.description).not.toMatch(/in one call/i);
      expect(directory).not.toMatch(/in one call/i);

      const groups = surface.loadableGroups()
        .filter((id) => !TOOL_GROUPS.some(({ parent }) => parent === id))
        .slice(0, 9);
      expect(groups).toHaveLength(9);
      const initialTools = surface.activeToolNames();
      const oversized = await loadTool.execute({ groups }, {} as any);
      expect(oversized.isError).toBe(true);
      expect(JSON.parse(oversized.content as string)).toEqual({
        ok: false,
        error: 'E_TOOL_GROUP_LIMIT',
        max_groups: 8,
      });
      expect(surface.activeToolNames()).toEqual(initialTools);

      const firstBatch = await loadTool.execute({ groups: groups.slice(0, 8) }, {} as any);
      expect(JSON.parse(firstBatch.content as string)).toMatchObject({ ok: true });
      expect(surface.activeToolNames().length).toBeGreaterThan(initialTools.length);
      const followUp = await loadTool.execute({ groups: groups.slice(8) }, {} as any);
      expect(JSON.parse(followUp.content as string)).toMatchObject({
        ok: true,
        newly_loaded: [groups[8]],
      });
    },
  );

  it('rejects a mixed-validity batch atomically, then permits a corrected retry', () => {
    const surface = createToolSurfaceController({
      availableToolNames: ['library', 'web_search', 'tool_load'],
      scopedEligible: true,
      allowLegacyAll: false,
    });
    const before = surface.activeToolNames();
    const rejected = surface.load(['library', 'missing']);
    expect(rejected.isError).toBe(true);
    expect(JSON.parse(rejected.content)).toMatchObject({
      error: 'E_TOOL_GROUP_INVALID', unavailable: ['missing'], available_groups: ['library', 'web'],
    });
    expect(surface.activeToolNames()).toEqual(before);
    expect(surface.runtimeStats().newlyActivatedToolNames).toEqual([]);
    expect(JSON.parse(surface.load(['library']).content)).toMatchObject({
      ok: true, newly_activated_tools: ['library'],
    });
    expect(surface.isActive('library')).toBe(true);
    expect(surface.isActive('web_search')).toBe(false);
  });

  it('reports exact activation deltas without treating repeat loads or host grants as additions', () => {
    const grants: string[] = [];
    const surface = createToolSurfaceController({
      availableToolNames: ['read_files', 'write_file', 'library', 'web_search', 'tool_load'],
      hostPreloadGroups: ['workspace.read'],
      runtimeGrantedGroups: grants,
      scopedEligible: true,
      allowLegacyAll: false,
    });
    const first = JSON.parse(surface.load(['workspace', 'library']).content);
    expect(first.newly_activated_tools).toEqual(['write_file', 'library']);
    expect(first.activated_tools).toBe(surface.activeToolNames().length);
    grants.push('web');
    const repeated = JSON.parse(surface.load(['workspace', 'library']).content);
    expect(repeated.newly_activated_tools).toEqual([]);
    expect(repeated.already_loaded).toEqual(['workspace', 'library']);
    expect(surface.runtimeStats().newlyActivatedToolNames).not.toContain('web_search');
  });

  it('returns recovery groups only for tools this actor can actually load', () => {
    const surface = createToolSurfaceController({
      availableToolNames: ['write_file', 'call_connector_tool', 'add_custom_connector', 'todo_tasks', 'tool_load'],
      dynamicLoadableToolNames: ['write_file', 'add_custom_connector', 'todo_tasks', 'tool_load'],
      scopedEligible: true,
      dynamicLoadPolicy: 'agent-dependency',
      allowLegacyAll: false,
    });
    expect(surface.loadableGroupsForTool('write_file')).toEqual(['workspace.write.output']);
    expect(surface.loadableGroupsForTool('call_connector_tool')).toEqual([]);
    expect(surface.loadableGroupsForTool('todo_tasks')).toEqual(['management.todos']);
    expect(surface.loadableGroupsForTool('missing')).toEqual([]);
  });

  it('keeps every ancestor visible when only a grandchild group has an available tool', () => {
    const block = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: ['write_file', 'generate_speech'],
      purpose: 'agent-authoring',
    });

    expect(block).toContain('- `workspace`');
    expect(block).toContain('  - `workspace.write`');
    expect(block).toContain('    - `workspace.write.output`');
    expect(block).not.toContain('`workspace.write.edit`');
    expect(block).not.toContain('`workspace.execute`');
    expect(block).toContain('- `media`');
    expect(block).toContain('  - `media.speech`');
    expect(block).not.toContain('`media.image`');
  });

  it('renders an authoring-only directory without claiming runtime activation', () => {
    const block = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: [
        'read_files', 'write_file', 'create_pdf', 'web_search', 'marketplace_search',
      ],
      purpose: 'agent-authoring',
    });

    expect(block).toContain('## Agent tool dependencies');
    expect(block).toContain('exact group ids');
    expect(block).toContain('does not change the current session');
    expect(block).toContain('Tools: `read_files`.');
    expect(block).toContain('Tools: `write_file`.');
    expect(block).toContain('Tools: `create_pdf`.');
    expect(block).toContain('Tools: `web_search`.');
    expect(block).not.toContain('marketplace_search');
    expect(block).not.toContain('tool_load');
    expect(block).not.toContain('(loaded)');
    expect(block).not.toContain('`management`');
  });

  it('renders a named-Agent fallback directory with exact tools and no management groups', () => {
    const block = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: [
        'read_files', 'write_file', 'create_pdf', 'web_search', 'marketplace_search',
      ],
      purpose: 'agent-runtime',
    });

    expect(block).toContain('## Loadable tool groups');
    expect(block).toContain('Fallback only');
    expect(block).toContain('- `workspace.read` — Workspace read. Tools: `read_files`.');
    expect(block).toContain('- `workspace.write.output` — Workspace output. Tools: `write_file`.');
    expect(block).toContain('- `office.pdf` — PDF. Tools: `create_pdf`.');
    expect(block).not.toContain('- `workspace`');
    expect(block).not.toContain('- `workspace.write` —');
    expect(block).not.toContain('- `office` —');
    expect(block).not.toContain('marketplace_search');
    expect(block).not.toContain('`management`');
  });
});


describe('command lifecycle exposure', () => {
  it.each(['workspace.execute.command', 'workspace.execute.session'])(
    'pairs startup and continuation for %s without granting user-interactive CLI through command alone', (group) => {
      const surface = createToolSurfaceController({
        availableToolNames: ['bash', 'process_session', 'interactive_cli'],
        configuredGroups: [group], scopedEligible: true, allowLegacyAll: false,
      });
      expect(surface.isActive('bash')).toBe(true);
      expect(surface.isActive('process_session')).toBe(true);
      expect(surface.isActive('interactive_cli')).toBe(group === 'workspace.execute.session');
    });
  it('does not activate missing continuation executors or broaden read-only actors', () => {
    const commandOnly = createToolSurfaceController({ availableToolNames: ['bash'],
      configuredGroups: ['workspace.execute.command'], scopedEligible: true });
    expect(commandOnly.activeToolNames()).toEqual(['bash']);
    const reader = createToolSurfaceController({ availableToolNames: ['bash', 'process_session', 'read_files'],
      configuredGroups: ['workspace.read'], scopedEligible: true, dynamicLoading: false });
    expect(reader.activeToolNames()).toEqual(['read_files']);
  });
});
