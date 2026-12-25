import { adviseFindings } from '../../../helpers/size-advisory';
import { estimateTextTokens } from '../../../../src/core-agent/src/shared/token-estimate';
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AGENT_FALLBACK_TOOL_GROUP_IDS,
  AGENT_DEPENDENCY_TOOL_GROUP_IDS,
  LOADABLE_TOOL_GROUP_IDS,
  TOOL_CATALOG,
  TOOL_GROUPS,
  canonicalToolGroupId,
  canonicalizeAgentToolGroups,
  canonicalizeToolGroups,
  expandToolGroups,
  getLoadableToolGroupsSystemPromptBlock,
  invalidAgentToolGroupRefs,
  invalidToolGroupRefs,
  isToolVisibleToAgent,
  toolNamesForAgentGroups,
  toolNamesForGroups,
} from '../../../../src/main/model/core-agent/tool-catalog';
import {
  SCHEMA_DESCRIPTION_SOFT_BUDGET_TOKENS,
  TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS,
  toToolDefinition,
  type AgentTool,
} from '../../../../src/core-agent/src/tools';
import {
  enumerateAllInjectedToolNames,
  enumerateAllInjectedTools,
  enumerateRuntimeSchemaTools,
} from './injected-tool-fixture';
import { createSubmitHandoffTool } from '../../../../src/main/features/group_chat/submit-handoff';
import { createToolSurfaceController } from '../../../../src/main/model/core-agent/tool-surface';
import {
  BUILTIN_AGENT_TOOL_SURFACE_CASES,
} from './builtin-agent-tool-surface-fixture';

function walkSchemaDescriptions(
  schema: unknown,
  visit: (path: string, description: string) => void,
  path = '/inputSchema',
): void {
  if (!schema || typeof schema !== 'object') return;
  if (Array.isArray(schema)) {
    schema.forEach((item, index) => walkSchemaDescriptions(item, visit, `${path}/${index}`));
    return;
  }
  const obj = schema as Record<string, unknown>;
  if (typeof obj.description === 'string') visit(path, obj.description);
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'description') continue;
    walkSchemaDescriptions(value, visit, `${path}/${escapePointerSegment(key)}`);
  }
}

function descriptionAtPath(schema: unknown, path: string): string | undefined {
  const parts = path
    .replace(/^\/inputSchema/, '')
    .split('/')
    .filter(Boolean);
  let cursor: unknown = schema;
  for (const part of parts) {
    const key = unescapePointerSegment(part);
    if (Array.isArray(cursor)) {
      cursor = cursor[Number(key)];
    } else {
      cursor = (cursor as Record<string, unknown>)?.[key];
    }
  }
  return typeof (cursor as Record<string, unknown> | undefined)?.description === 'string'
    ? ((cursor as Record<string, unknown>).description as string)
    : undefined;
}

function escapePointerSegment(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapePointerSegment(value: string): string {
  return value.replace(/~1/g, '/').replace(/~0/g, '~');
}

function providerGuidanceText(tool: AgentTool): string {
  const def = toToolDefinition(tool);
  return `${def.description}\n${JSON.stringify(def.inputSchema)}`.toLowerCase();
}

function normalizedDescription(value: string): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== 'description')
      .map(([key, child]) => [key, withoutDescriptions(child)]),
  );
}

function toolByName(name: string): AgentTool {
  const tool = enumerateAllInjectedTools().find((t) => t.name === name);
  if (!tool) throw new Error(`tool not enumerated: ${name}`);
  return tool;
}

function propertyDescription(tool: AgentTool, name: string): string {
  const properties = (tool.inputSchema as { properties?: Record<string, { description?: string }> })
    .properties;
  return properties?.[name]?.description ?? '';
}

describe('tool-catalog', () => {
  it('TOOL_CATALOG covers every tool name injected by runner (anti-drift)', () => {
    const injected = enumerateAllInjectedToolNames();
    const catalog = new Set(TOOL_CATALOG.map((e) => e.name));
    const missing = [...injected].filter((n) => !catalog.has(n));
    expect(missing, `Injected tools missing from TOOL_CATALOG: ${missing.join(', ')}`).toEqual([]);
    const stale = [...catalog].filter((n) => !injected.has(n));
    expect(stale, `Catalog tools missing from injected fixture: ${stale.join(', ')}`).toEqual([]);
    expect(catalog.has('auto_tasks')).toBe(true);
    for (const retired of ['read_file', 'stat_file', 'auto_tasks_list']) {
      expect(catalog.has(retired)).toBe(false);
    }
  });

  // 2026-11-28: a goal-progress run read "add existing Agents" without goals
  // and closed the goal through project_instructions instead.
  it('describes project_setup goal management in the tool directory', () => {
    const entry = TOOL_CATALOG.find((item) => item.name === 'project_setup')!;
    expect(entry.summary).toBe('Create or rename projects, manage goals, add existing Agents, or move this conversation.');
    const directory = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: ['project_setup'], initialActiveToolNames: [], purpose: 'runtime',
    });
    expect(directory).toContain('`project_setup` — Create or rename projects, manage goals, add existing Agents');
  });

  it('TOOL_CATALOG has no duplicate names', () => {
    const names = TOOL_CATALOG.map((e) => e.name);
    expect(names.length).toBe(new Set(names).size);
  });

  it('keeps the group graph and catalog references valid at the architecture boundary', () => {
    const groupIds = TOOL_GROUPS.map((group) => group.id);
    const groupById = new Map(TOOL_GROUPS.map((group) => [group.id, group]));
    const problems: string[] = [];

    if (new Set(groupIds).size !== groupIds.length) problems.push('duplicate group id');
    for (const group of TOOL_GROUPS) {
      if (group.parent && !groupById.has(group.parent)) {
        problems.push(`${group.id}: unknown parent ${group.parent}`);
      }
      if (group.agentDependency && group.activation !== 'loadable') {
        problems.push(`${group.id}: Agent dependency is not loadable`);
      }
      const ancestors = new Set<string>([group.id]);
      let parent = group.parent;
      while (parent) {
        if (ancestors.has(parent)) {
          problems.push(`${group.id}: group cycle through ${parent}`);
          break;
        }
        ancestors.add(parent);
        parent = groupById.get(parent)?.parent;
      }
    }

    for (const entry of TOOL_CATALOG) {
      const groups = entry.loadGroups ?? [];
      if (!groups.length) problems.push(`${entry.name}: no group`);
      if (new Set(groups).size !== groups.length) {
        problems.push(`${entry.name}: duplicate group reference`);
      }
      for (const group of groups) {
        if (!groupById.has(group)) problems.push(`${entry.name}: unknown group ${group}`);
      }
      const owners = Array.isArray(entry.ownerAgent)
        ? entry.ownerAgent
        : entry.ownerAgent ? [entry.ownerAgent] : [];
      for (const owner of owners) {
        if (!/^[0-9a-f]{12}$/.test(owner)) problems.push(`${entry.name}: non-canonical owner ${owner}`);
      }
    }

    const expectedFallbackLeaves = TOOL_GROUPS
      .filter((group) => (
        group.agentDependency
        && !TOOL_GROUPS.some((child) => child.parent === group.id && child.agentDependency)
      ))
      .map((group) => group.id);
    expect(AGENT_FALLBACK_TOOL_GROUP_IDS).toEqual(expectedFallbackLeaves);
    expect(groupById.get('management')?.agentDependency).toBe(false);
    expect(TOOL_GROUPS.filter(group => group.parent === 'management' && group.agentDependency).map(group => group.id)).toEqual(['management.todos', 'management.automation']);
    expect(problems).toEqual([]);
  });

  it('loads the citation verifier with web evidence for exactly its four declared owners', () => {
    expect(TOOL_CATALOG.find((entry) => entry.name === 'research_verify_citations'))
      .toMatchObject({
        loadGroups: ['web'],
        ownerAgent: ['78900d8758bc', '5dd962efb425', '17c0a2e95df3', '7083ff63b398'],
      });
    expect(toolNamesForGroups(['web'])).toEqual(expect.arrayContaining([
      'web_search',
      'web_fetch',
      'inner_browser',
      'research_verify_citations',
    ]));
    expect(toolNamesForGroups(['library'])).not.toContain('research_verify_citations');
    expect(TOOL_CATALOG.find((entry) => entry.name === 'inner_browser'))
      .toMatchObject({ loadGroups: ['web'] });
    expect(toolNamesForAgentGroups(['web'])).toContain('inner_browser');
    expect(isToolVisibleToAgent('inner_browser', '173d4235a431')).toBe(true);
    for (const agentId of ['78900d8758bc', '5dd962efb425', '17c0a2e95df3', '7083ff63b398']) {
      expect(isToolVisibleToAgent('research_verify_citations', agentId), agentId).toBe(true);
    }
    expect(isToolVisibleToAgent('research_verify_citations', '173d4235a431')).toBe(false);
  });

  it('every packaged official Agent declares canonical loadable groups', () => {
    const root = path.join(process.cwd(), 'resources', 'builtin', 'marketplace', 'agents');
    const files = fs.readdirSync(root)
      .map((id) => path.join(root, id, 'agent.json'))
      .filter((file) => fs.existsSync(file));
    expect(files).toHaveLength(BUILTIN_AGENT_TOOL_SURFACE_CASES.length);
    const expectedById = new Map(
      BUILTIN_AGENT_TOOL_SURFACE_CASES.map((item) => [item.agentId, item]),
    );
    for (const file of files) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        agent_id?: string;
        name?: string;
        tool_list?: unknown;
      };
      const expected = expectedById.get(raw.agent_id ?? '');
      expect(expected, `unexpected packaged Agent ${raw.agent_id ?? raw.name}`).toBeDefined();
      expect(raw.name).toBe(expected?.name);
      expect(Array.isArray(raw.tool_list), `${raw.name} is missing tool_list`).toBe(true);
      const groups = raw.tool_list as unknown[];
      expect(invalidAgentToolGroupRefs(groups), `${raw.name} has invalid groups`).toEqual([]);
      expect(groups.every((value) => typeof value === 'string')).toBe(true);
      expect(groups, `${raw.name} tool_list is not canonical`)
        .toEqual(canonicalizeAgentToolGroups(groups as string[]));
      expect(groups, `${raw.name} must declare its reviewed fixed tool groups`)
        .toEqual(expected?.configuredGroups);
    }
  });

  it('separates runtime-loadable groups from Agent dependency groups', () => {
    expect(LOADABLE_TOOL_GROUP_IDS).toContain('management');
    expect(LOADABLE_TOOL_GROUP_IDS).toEqual(expect.arrayContaining([
      'management.app',
      'management.projects',
      'management.todos',
      'management.skills',
      'management.marketplace',
      'management.automation',
    ]));
    expect(AGENT_DEPENDENCY_TOOL_GROUP_IDS).not.toContain('management');
    expect(TOOL_GROUPS.find((group) => group.id === 'management')).toMatchObject({
      activation: 'loadable',
      agentDependency: false,
    });
    expect(TOOL_GROUPS.filter((group) => group.parent === 'management').map((group) => group.id))
      .toEqual([
        'management.app',
        'management.projects',
        'management.todos',
        'management.skills',
        'management.marketplace',
        'management.automation',
      ]);
    expect(TOOL_GROUPS.filter((group) => group.parent === 'management'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ activation: 'loadable', agentDependency: false }),
      ]));
    expect(invalidToolGroupRefs(['management'])).toEqual([]);
    expect(canonicalizeToolGroups(['management'])).toEqual(['management']);
    expect(invalidAgentToolGroupRefs(['management'])).toEqual(['management']);
    expect(canonicalizeAgentToolGroups(['management'])).toEqual([]);

    expect(TOOL_CATALOG.find((entry) => entry.name === 'skill_manage')?.loadGroups)
      .toEqual(['runtime']);
    expect(TOOL_CATALOG.find((entry) => entry.name === 'add_custom_connector'))
      .toMatchObject({ loadGroups: ['connectors'], agentAssignable: false });
    expect(TOOL_CATALOG.find((entry) => entry.name === 'connector_setup'))
      .toMatchObject({ loadGroups: ['connectors'], agentAssignable: false });
    expect(toolNamesForGroups(['connectors'])).toEqual([
      'list_connector_tools', 'call_connector_tool', 'add_custom_connector', 'connector_setup',
    ]);
    expect(toolNamesForAgentGroups(['connectors'])).toEqual([
      'list_connector_tools', 'call_connector_tool',
    ]);
    expect(isToolVisibleToAgent('add_custom_connector', 'custom-agent')).toBe(false);
    expect(isToolVisibleToAgent('connector_setup', 'custom-agent')).toBe(false);
    expect(toolNamesForGroups(['management.skills'])).toEqual([
      'skill_search', 'import_skill_package',
    ]);
    expect(toolNamesForGroups(['management.marketplace'])).toEqual([
      'marketplace_search', 'marketplace_request_install',
    ]);
    // Runtime project management is separate; legacy Agent declarations retain
    // only their former backlog capability through the compatibility reader.
    expect(toolNamesForGroups(['management.projects'])).toEqual(['project_setup']);
    expect(toolNamesForAgentGroups(['management.projects'])).toEqual(['todo_tasks']);
    expect(TOOL_CATALOG.find((entry) => entry.name === 'project_setup'))
      .toMatchObject({ loadGroups: ['management.projects'], agentAssignable: false });
    // run_program is denied by omission: the tool relocates user data.
    expect(TOOL_CATALOG.find((entry) => entry.name === 'project_setup')?.programmatic).toBeUndefined();
    expect(toolNamesForGroups(['management.automation'])).toEqual(['auto_tasks']);
    expect(toolNamesForGroups(['management.app'])).toEqual(['open_app_view', 'app_health']);
    expect(toolNamesForGroups(['apps'])).toEqual(['list_apps', 'save_app']);
    expect(LOADABLE_TOOL_GROUP_IDS).toContain('apps');
    expect(AGENT_DEPENDENCY_TOOL_GROUP_IDS).not.toContain('apps');
    expect(isToolVisibleToAgent('save_app', 'named-agent')).toBe(false);
    expect(TOOL_CATALOG.find(entry => entry.name === 'save_app')?.programmatic).toBeUndefined();
    expect(isToolVisibleToAgent('list_apps', 'named-agent')).toBe(false);
    expect(TOOL_CATALOG.find(entry => entry.name === 'list_apps')?.programmatic).toBeUndefined();
    // Keep the broad parent as an explicit compatibility alias while new
    // runtime calls can load only the focused child they need.
    expect(expandToolGroups(['management'])).toEqual([
      'management',
      'management.app',
      'management.projects',
      'management.todos',
      'management.skills',
      'management.marketplace',
      'management.automation',
    ]);
    expect(toolNamesForGroups(['management'])).toEqual([
      'todo_tasks',
      'project_setup',
      'skill_search',
      'import_skill_package',
      'marketplace_search',
      'marketplace_request_install',
      'auto_tasks',
      'open_app_view',
      'app_health',
    ]);
  });

  it('makes custom MCP configuration submission discoverable before loading its full schema', () => {
    const availableToolNames = ['open_app_view', 'add_custom_connector', 'tool_load'];
    const controller = createToolSurfaceController({
      availableToolNames, hostRequiredToolNames: ['open_app_view', 'tool_load'],
      scopedEligible: true, dynamicLoading: true, allowLegacyAll: false,
    });
    expect(controller.isActive('add_custom_connector')).toBe(false);
    const directory = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames, initialActiveToolNames: controller.activeToolNames(),
      allowedGroupIds: controller.loadableGroups(),
    });
    const line = directory.split('\n').find(row => row.includes('`add_custom_connector`'))!;
    expect(line).toMatch(/user.provided.*non.secret.*configuration/i);
    expect(line).toMatch(/installation confirmation/i);
    expect(TOOL_CATALOG.find(entry => entry.name === 'add_custom_connector')?.programmatic).toBeUndefined();
    expect(controller.load(['connectors']).isError).not.toBe(true);
    expect(controller.isActive('add_custom_connector')).toBe(true);
  });

  it('discovers projects, to-dos and automations independently while keeping old Agent dependencies usable', () => {
    expect(toolNamesForGroups(['management.projects'])).toEqual(['project_setup']);
    expect(toolNamesForGroups(['management.todos'])).toEqual(['todo_tasks']);
    expect(toolNamesForGroups(['management.automation'])).toEqual(['auto_tasks']);
    expect(canonicalToolGroupId('management.projects')).toBe('management.projects');
    expect(canonicalizeAgentToolGroups(['management.projects', 'management.todos']))
      .toEqual(['management.todos']);
    expect(invalidAgentToolGroupRefs(['management.projects', 'management.todos'])).toEqual([]);
    expect(toolNamesForAgentGroups(['management.projects'])).toEqual(['todo_tasks']);
    const names = ['todo_tasks', 'project_setup', 'auto_tasks', 'tool_load'];
    const runtime = getLoadableToolGroupsSystemPromptBlock({ availableToolNames: names });
    expect(runtime).toContain('`management.projects` — Projects.');
    expect(runtime).toContain('`management.todos` — To-dos.');
    expect(runtime).toContain('`management.automation` — Automations.');
    const authoring = getLoadableToolGroupsSystemPromptBlock({ availableToolNames: names, purpose: 'agent-authoring' });
    expect(authoring).toContain('`management.todos`');
    expect(authoring).not.toContain('`management.projects`');
    expect(authoring).not.toContain('`project_setup`');
  });

  it('describes app-health domains separately from saved schedules before either tool is loaded', () => {
    const availableToolNames = ['open_app_view', 'app_health', 'auto_tasks', 'todo_tasks'];
    const controller = createToolSurfaceController({
      availableToolNames, hostRequiredToolNames: ['open_app_view'], scopedEligible: true,
    });
    const directory = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames, initialActiveToolNames: controller.activeToolNames(),
      allowedGroupIds: controller.loadableGroups(), purpose: 'runtime',
    });
    expect(controller.isActive('app_health')).toBe(false);
    expect(controller.isActive('auto_tasks')).toBe(false);
    const statusLine = directory.split('\n').find(line => line.includes('`app_health`')) || '';
    const scheduleLine = directory.split('\n').find(line => line.includes('`auto_tasks`')) || '';
    expect(statusLine).toContain('model');
    expect(statusLine).toContain('connectors');
    expect(statusLine).toContain('knowledge base');
    expect(statusLine).toContain('running conversation status');
    expect(statusLine).toContain('external Agent status');
    expect(statusLine).toContain('permission mode');
    expect(scheduleLine).toContain('scheduled automations');
  });

  it('tells an unbound Commander that the to-do group also holds the global list', () => {
    // Outside a project todo_tasks is dormant and the open-work block only
    // appears once to-dos exist, so the directory line is the first place a
    // Commander learns where "save this as a to-do" goes.
    const directory = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: ['todo_tasks', 'project_setup', 'tool_load'],
      purpose: 'runtime',
    });
    const todoLine = directory.split('\n').find((line) => line.includes('`todo_tasks`')) || '';
    expect(todoLine).toContain('global to-dos');
    expect(todoLine).toContain('Commander can also use the project it just created here');
    expect(todoLine).toMatch(/project/);
    expect(directory).toContain('`management.todos` — To-dos.');
    // Inside a project the tool is resident, so the directory stops describing it.
    const resident = getLoadableToolGroupsSystemPromptBlock({
      availableToolNames: ['todo_tasks', 'project_setup', 'tool_load'],
      initialActiveToolNames: ['todo_tasks'],
      purpose: 'runtime',
    });
    expect(resident).not.toContain('`todo_tasks`');
    expect(resident).toContain('`project_setup`');
  });

  it('describes a tool shared by several groups once while every group still names it', () => {
    const availableToolNames = TOOL_CATALOG
      .filter((entry) => entry.loadGroups?.some((group) => group.startsWith('office.')))
      .map((entry) => entry.name);
    const directory = getLoadableToolGroupsSystemPromptBlock({ availableToolNames, purpose: 'runtime' });
    const lines = directory.split('\n');
    const groupBlock = (id: string): string => {
      const start = lines.findIndex((line) => line.trimStart().startsWith(`- \`${id}\` —`));
      expect(start, id).toBeGreaterThanOrEqual(0);
      const indent = lines[start].length - lines[start].trimStart().length;
      let end = start + 1;
      while (end < lines.length && lines[end].length - lines[end].trimStart().length > indent) end += 1;
      return lines.slice(start, end).join('\n');
    };
    const shared = TOOL_CATALOG.filter((entry) => availableToolNames.includes(entry.name)
      && (entry.loadGroups?.filter((group) => group.startsWith('office.')).length ?? 0) > 1);
    expect(shared.length).toBeGreaterThan(0);
    for (const entry of shared) {
      expect(directory.split(entry.summary).length - 1, `${entry.name} summary`).toBe(1);
      for (const group of entry.loadGroups!) expect(groupBlock(group), `${group} ${entry.name}`).toContain(`\`${entry.name}\``);
    }
  });

  it('scopes Office leaves while preserving the parent and pdf alias', () => {
    expect(TOOL_GROUPS.filter((group) => group.parent === 'office').map((group) => group.id))
      .toEqual(['office.word', 'office.spreadsheet', 'office.presentation', 'office.pdf']);
    expect(canonicalToolGroupId('pdf')).toBe('office.pdf');
    expect(canonicalizeAgentToolGroups(['office', 'office.word'])).toEqual(['office']);

    expect(toolNamesForGroups(['office.presentation'])).toEqual([
      'create_pptx', 'office_read', 'edit_office', 'office_review',
    ]);
    expect(toolNamesForGroups(['pdf'])).toEqual(['create_pdf', 'edit_pdf', 'pdf_render']);
    expect(toolNamesForGroups(['office'])).toEqual([
      'create_pdf', 'edit_pdf', 'pdf_render',
      'create_docx', 'create_xlsx', 'create_pptx',
      'office_read', 'edit_office', 'office_review',
    ]);
  });

  it('splits output, editing, command, session, and media capabilities without weakening parent compatibility', () => {
    expect(toolNamesForGroups(['workspace.write.output'])).toEqual([
      'write_file', 'append_file', 'publish_outputs', 'library_save',
    ]);
    expect(toolNamesForGroups(['workspace.write.edit'])).toEqual([
      'apply_patch', 'delete_file', 'workspace_diff',
    ]);
    expect(toolNamesForGroups(['workspace.write'])).toEqual([
      'write_file', 'append_file', 'publish_outputs', 'library_save',
      'apply_patch', 'delete_file', 'workspace_diff',
    ]);
    expect(toolNamesForGroups(['workspace.execute.command'])).toEqual(['bash', 'process_session']);
    expect(toolNamesForGroups(['workspace.execute.session'])).toEqual([
      'bash', 'process_session', 'interactive_cli',
    ]);
    expect(toolNamesForGroups(['workspace.execute'])).toEqual([
      'bash', 'process_session', 'interactive_cli',
    ]);
    expect(toolNamesForGroups(['media.image'])).toEqual(['generate_image', 'image_studio']);
    expect(toolNamesForGroups(['media.video'])).toEqual(['generate_video', 'screen_capture', 'video_studio']);
    expect(toolNamesForGroups(['media.speech'])).toEqual(['generate_speech']);
    expect(toolNamesForGroups(['media'])).toEqual([
      'generate_image', 'image_studio', 'generate_video', 'screen_capture', 'video_studio', 'generate_speech',
    ]);

    expect(expandToolGroups(['workspace'])).toEqual([
      'workspace',
      'workspace.read',
      'workspace.write',
      'workspace.write.output',
      'workspace.write.edit',
      'workspace.execute',
      'workspace.execute.command',
      'workspace.execute.session',
      'workspace.artifact',
    ]);
    expect(canonicalizeAgentToolGroups([
      'workspace', 'workspace.write.output', 'workspace.execute.command',
    ])).toEqual(['workspace']);
  });

  it('advertises deterministic batch scripts before and after command-tool activation', () => {
    const group = TOOL_GROUPS.find((entry) => entry.id === 'workspace.execute.command');
    const bash = TOOL_CATALOG.find((entry) => entry.name === 'bash');

    expect(group?.summary).toMatch(/Python\/Node scripts/i);
    expect(group?.summary).toMatch(/deterministic local and batch processing/i);
    expect(bash?.summary).toMatch(/Python\/Node scripts/i);
    expect(bash?.summary).toMatch(/deterministic local and batch processing/i);
  });

  it('enforces each built-in Agent fixed capability boundary', () => {
    const previousMode = process.env.ORKAS_TOOL_LOADING_MODE;
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    try {
      for (const scenario of BUILTIN_AGENT_TOOL_SURFACE_CASES) {
        const availableToolNames = TOOL_CATALOG
          .map((entry) => entry.name)
          .filter((name) => isToolVisibleToAgent(name, scenario.agentId));
        const surface = createToolSurfaceController({
          availableToolNames,
          configuredGroups: scenario.configuredGroups,
          hostRequiredToolNames: ['read_files'],
          scopedEligible: true,
          dynamicLoading: false,
        });

        expect(surface.isActive('read_files'), `${scenario.name} must retain the host read primitive`)
          .toBe(true);
        for (const name of scenario.requiredTools) {
          expect(surface.isActive(name), `${scenario.name} required tool ${name} is unavailable`)
            .toBe(true);
        }
        for (const name of scenario.forbiddenTools) {
          expect(surface.isActive(name), `${scenario.name} crossed its fixed boundary with ${name}`)
            .toBe(false);
        }

        expect(surface.isActive('image_studio'), `${scenario.name} crossed the ImageStudio owner gate`)
          .toBe(scenario.agentId === '814b61b027f0');
        expect(surface.isActive('video_studio'), `${scenario.name} crossed the VideoStudio owner gate`)
          .toBe(scenario.agentId === '79df9cc89f5f');

        expect(
          scenario.groupRequirements.map((requirement) => requirement.group),
          `${scenario.name} must justify every configured group with a user outcome`,
        ).toEqual(scenario.configuredGroups);
        for (const requirement of scenario.groupRequirements) {
          expect(requirement.outcome.trim().length, `${scenario.name}:${requirement.group} lacks an outcome`)
            .toBeGreaterThan(0);
          const withoutGroup = createToolSurfaceController({
            availableToolNames,
            configuredGroups: scenario.configuredGroups.filter((group) => group !== requirement.group),
            hostRequiredToolNames: ['read_files'],
            scopedEligible: true,
            dynamicLoading: false,
          });
          for (const witness of requirement.witnessTools) {
            expect(surface.isActive(witness), `${scenario.name}:${requirement.group} witness ${witness} is missing`)
              .toBe(true);
            expect(
              withoutGroup.isActive(witness),
              `${scenario.name}:${requirement.group} is redundant; ${witness} survives its removal`,
            ).toBe(false);
          }
        }

        for (const mutation of scenario.overbroadReplacements ?? []) {
          expect(
            surface.isActive(mutation.newlyExposedTool),
            `${scenario.name} narrow baseline already exposes ${mutation.newlyExposedTool}`,
          ).toBe(false);
          const widened = createToolSurfaceController({
            availableToolNames,
            configuredGroups: scenario.configuredGroups.map((group) => (
              group === mutation.narrowGroup ? mutation.broadGroup : group
            )),
            hostRequiredToolNames: ['read_files'],
            scopedEligible: true,
            dynamicLoading: false,
          });
          expect(
            widened.isActive(mutation.newlyExposedTool),
            `${scenario.name} negative mutation did not expose ${mutation.newlyExposedTool}`,
          ).toBe(true);
        }
      }
    } finally {
      if (previousMode === undefined) delete process.env.ORKAS_TOOL_LOADING_MODE;
      else process.env.ORKAS_TOOL_LOADING_MODE = previousMode;
    }
  });

  it('describes edit_office preview rendering as explicit and optional', () => {
    const summary = TOOL_CATALOG.find((entry) => entry.name === 'edit_office')?.summary ?? '';
    expect(summary).toContain('optionally returns');
    expect(summary).toContain('preview:true');
    expect(summary).not.toContain('returns a PNG preview');
  });

  it('provider tool definitions preserve descriptions without a hard length cap', () => {
    const lost: string[] = [];
    for (const tool of enumerateAllInjectedTools()) {
      const def = toToolDefinition(tool);
      expect(def.description).toBe(normalizedDescription(tool.description));
      walkSchemaDescriptions(tool.inputSchema, (path, description) => {
        if (!description.trim()) return;
        const providerDescription = descriptionAtPath(def.inputSchema, path);
        if (!providerDescription?.trim()) lost.push(`${tool.name}:${path}`);
        expect(providerDescription).toBe(normalizedDescription(description));
      });
    }
    expect(lost).toEqual([]);
  });

  it('pins non-description schemas independently from wording changes', () => {
    const schemas = enumerateAllInjectedTools()
      .map((tool) => ({ name: tool.name, inputSchema: withoutDescriptions(tool.inputSchema) }))
      .sort((left, right) => left.name.localeCompare(right.name));
    // The producer-only tool is outside the common inventory. Neither routing
    // nor readiness is a model-supplied field.
    const handoff = createSubmitHandoffTool({ cwd: process.cwd(), roots: [], eligible: async () => false, stage: () => false });
    expect({ name: handoff.name, inputSchema: withoutDescriptions(handoff.inputSchema) }).toEqual({
      name: 'submit_handoff',
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', minLength: 1, maxLength: 12000 },
          files: { type: 'array', maxItems: 64, items: { type: 'string', minLength: 1, maxLength: 4096 } },
        },
        required: ['summary'],
        additionalProperties: false,
      },
    });
    // Verify the new desktop contract independently, then require every other
    // schema to match the previous reviewed public corpus.
    const captures = schemas.filter(tool => tool.name === 'screen_capture');
    expect(captures).toEqual([{ name: 'screen_capture', inputSchema: {
      type: 'object', additionalProperties: false, required: ['op'],
      properties: {
        op: { type: 'string', enum: ['check_permission', 'list_windows', 'screenshot', 'start_recording', 'stop_recording', 'status'] },
        window_id: { type: 'string', pattern: '^[a-f0-9]{32}$' },
      },
    } }]);
    schemas.splice(schemas.indexOf(captures[0]), 1);
    // Pin the optional XLSX sheet projection separately from the prior schema.
    const officeRead = schemas.find(tool => tool.name === 'office_read')!.inputSchema as any;
    expect(officeRead.properties.metadata_only).toEqual({ type: 'boolean' });
    expect(officeRead.required).toEqual(['path']);
    delete officeRead.properties.metadata_only;
    // The approved Zod 4 migration changes JSON key order and adds the implicit
    // safe-integer ceiling. Compare the browser with the bounded legacy schema
    // oracle, then retain the original whole-corpus fingerprints below.
    // Legacy Zod is used only to describe this static test fixture, never input.
    const browser = schemas.find(tool => tool.name === 'inner_browser')!;
    const browserSchema = structuredClone(browser.inputSchema) as any;
    expect(browserSchema.properties.option_offset.maximum).toBe(Number.MAX_SAFE_INTEGER);
    delete browserSchema.properties.option_offset.maximum;
    const { z: legacyZod } = require('zod/v3');
    const { zodToJsonSchema } = require('zod-to-json-schema');
    const { $schema, ...legacyBrowserSchema } = zodToJsonSchema(legacyZod.object(
      require('../../../../bin/browser-tool-contract.cjs').shape(legacyZod),
    ).strict());
    expect(browserSchema).toEqual(withoutDescriptions(legacyBrowserSchema));
    // Pin the approved per-tab viewport field before comparing the earlier corpus.
    expect(browserSchema.properties.viewport).toEqual({
      type: 'string', enum: ['fit', '390x844', '768x1024', '1280x800', '1920x1080'],
    });
    expect(browserSchema.required || []).not.toContain('viewport');
    const previousBrowserSchema = withoutDescriptions(legacyBrowserSchema) as { properties: Record<string, unknown> };
    delete previousBrowserSchema.properties.viewport;
    // Requester-approved browser batching and waits (2db4bbe514, 61f4ed1311).
    // Check the exact model-visible delta, then reconstruct only the retired
    // browser fields so the independent whole-corpus pin still catches drift.
    expect(previousBrowserSchema.properties.element_offset).toBeUndefined();
    expect(previousBrowserSchema.properties.wait_condition).toEqual({
      type: 'string', enum: ['loaded', 'text', 'text_gone', 'element_gone', 'url', 'idle'],
    });
    expect(previousBrowserSchema.properties.steps).toEqual({
      type: 'array', minItems: 1, maxItems: 20,
      items: {
        type: 'object',
        properties: {
          element_ref: { type: 'string' },
          page_action: { type: 'string' },
          text: { type: 'string' },
          values: { type: 'array', items: { type: 'string' } },
          keys: { type: 'string' },
          direction: { type: 'string' },
        },
        required: ['page_action'],
        additionalProperties: false,
      },
    });
    expect(browserSchema.required || []).not.toContain('steps');
    expect(browserSchema.required || []).not.toContain('wait_condition');
    delete previousBrowserSchema.properties.steps;
    previousBrowserSchema.properties.wait_condition = { type: 'string', enum: ['loaded', 'text'] };
    previousBrowserSchema.properties = Object.fromEntries(
      Object.entries(previousBrowserSchema.properties).flatMap(([key, value]) =>
        key === 'text_offset'
          ? [[key, value], ['element_offset', { type: 'integer', minimum: 0, maximum: 100000 }]]
          : [[key, value]],
      ),
    );
    browser.inputSchema = previousBrowserSchema;
    // 2026-10-23: list_files advertises its existing runtime rejection of an
    // empty path. Undo only that bound to retain the preceding corpus oracle.
    const listFiles = schemas.find(tool => tool.name === 'list_files')!.inputSchema as any;
    expect(listFiles.properties.path).toEqual({ type: 'string', minLength: 1 });
    delete listFiles.properties.path.minLength;
    // 2026-10-21, requester-confirmed: corrections retain the app identity.
    const artifact = schemas.find(tool => tool.name === 'create_artifact')!.inputSchema as any;
    expect(artifact.properties.artifact_id).toEqual({ type: ['string', 'null'] });
    delete artifact.properties.artifact_id;
    // 2026-10-20, requester-confirmed: preview accepts path XOR artifact_id.
    // Undo only that exact delta to keep the preceding corpus pinned.
    const preview = schemas.find(tool => tool.name === 'html_preview')!.inputSchema as any;
    // 2026-12-09: a null source placeholder is equivalent to omission.
    expect(preview.properties.path).toEqual({ type: ['string', 'null'] });
    expect(preview.properties.artifact_id).toEqual({ type: ['string', 'null'] });
    preview.properties.path.type = 'string';
    // 2026-12-08: optional bounded offline verification. Pin the additive
    // schema, then compare the original whole corpus without this one field.
    expect(preview.properties.steps).toEqual({
      type: 'array', minItems: 1, maxItems: 12,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['fill', 'select', 'click', 'read_text', 'read_value', 'read_attribute', 'read_inline_download'] },
          selector: { type: 'string', maxLength: 256 },
          value: { type: 'string', maxLength: 1000 },
          attribute: { type: 'string', enum: ['href', 'aria-checked', 'aria-expanded', 'aria-selected', 'aria-disabled', 'aria-pressed', 'aria-current'] },
          expected: { type: 'string', maxLength: 1000 },
          contains: { type: 'string', minLength: 1, maxLength: 1000 },
        },
        required: ['action', 'selector'],
      },
    });
    delete preview.properties.steps;
    expect(preview.properties.capture_after_steps).toEqual({ type: 'boolean' });
    delete preview.properties.capture_after_steps;
    expect(preview.properties.download_check).toEqual({
      type: 'object', additionalProperties: false,
      properties: {
        filename: { type: 'string', minLength: 1, maxLength: 1000 },
        mime_type: { type: 'string', minLength: 1, maxLength: 1000 },
        text_contains: { type: 'string', minLength: 1, maxLength: 1000 },
      },
      required: ['filename'],
    });
    delete preview.properties.download_check;
    expect(preview.required).toEqual([]);
    delete preview.properties.artifact_id;
    preview.required = ['path'];
    // Requester-confirmed native PSD (06e4fe22b3) and optional PDF delivery add
    // these exact formats. Pin them, then compare the preceding corpus unchanged;
    // do not replace the fingerprint to accept unrelated schema drift.
    const imageStudio = schemas.find(tool => tool.name === 'image_studio')!.inputSchema as any;
    expect(imageStudio.properties.format.enum).toEqual(['png', 'jpeg', 'psd', 'pdf']);
    imageStudio.properties.format.enum = ['png', 'jpeg'];
    expect(imageStudio.properties.page_id).toEqual({ type: 'string' });
    expect(imageStudio.required).not.toContain('page_id');
    delete imageStudio.properties.page_id;
    // 8e378f1e26 retires the hosted workflow controls and shared request label.
    // Verify their absence before projecting the previous ordered schema.
    expect(imageStudio.properties.op.enum).toEqual([
      'project.status', 'generation.quote', 'project.inspect', 'project.snapshot',
      'project.submit_design_review', 'project.export',
    ]);
    const retiredImageFields = {
      workflow_engine: { type: 'string', enum: ['comfyui', 'invokeai', 'automatic1111', 'iopaint'] },
      workflow_path: { type: 'string' },
      output_node_id: { type: 'string' },
      output_index: { type: 'number' },
      timeout_ms: { type: 'number' },
      image_request_id: { type: 'string' },
    };
    for (const field of Object.keys(retiredImageFields)) {
      expect(imageStudio.properties).not.toHaveProperty(field);
    }
    imageStudio.properties.op.enum.push('workflow.capabilities', 'workflow.run');
    imageStudio.properties = Object.fromEntries(
      Object.entries(imageStudio.properties).flatMap(entry =>
        entry[0] === 'size' ? [...Object.entries(retiredImageFields), entry] : [entry]),
    );
    // 2026-11-10, requester-confirmed: generate_video adds the optional first_frame and
    // last_frame strings. Pin them, then compare the preceding corpus unchanged; video_gen and
    // video-gen-tool cases pin each provider's request and the refusals.
    const videos = schemas.filter(tool => tool.name === 'generate_video').map(tool => tool.inputSchema as any);
    expect(videos.length).toBeGreaterThan(0);
    for (const video of videos) {
      expect(video.properties.first_frame).toEqual({ type: 'string' });
      expect(video.properties.last_frame).toEqual({ type: 'string' });
      delete video.properties.first_frame;
      delete video.properties.last_frame;
    }
    // 2026-11-13, requester-confirmed (fb14a75f3e, eaeabc8f24): create_pptx adds the optional
    // canvas and theme, per-slide native Mermaid diagrams and title/body placeholder styles. Pin
    // them, then compare the preceding corpus unchanged; office-tools cases own their validation.
    const pptxSchema = schemas.find(tool => tool.name === 'create_pptx')!.inputSchema as any;
    const pptxSlide = pptxSchema.properties.slides.items.properties;
    expect(pptxSchema.properties.canvas).toEqual({
      type: 'object', additionalProperties: false,
      properties: { size: { type: 'string', enum: ['widescreen', 'standard', '16:10'] }, width: { type: 'string' }, height: { type: 'string' } },
    });
    expect(pptxSchema.properties.theme).toEqual({
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries([
        'headingFont', 'bodyFont', 'headingFont.ea', 'bodyFont.ea', 'headingFont.cs', 'bodyFont.cs',
        'dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6',
      ].map(key => [key, { type: 'string' }])),
    });
    expect(pptxSlide.diagrams).toEqual({
      type: 'array', maxItems: 16,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          mermaid: { type: 'string', minLength: 1, maxLength: 16000 },
          x: { type: 'string' }, y: { type: 'string' }, width: { type: 'string' }, height: { type: 'string' },
        },
        required: ['mermaid', 'x', 'y', 'width', 'height'],
      },
    });
    expect(pptxSlide.titleStyle).toEqual({ type: 'object' });
    expect(pptxSlide.bodyStyle).toEqual({ type: 'object' });
    delete pptxSchema.properties.canvas;
    delete pptxSchema.properties.theme;
    delete pptxSlide.diagrams;
    delete pptxSlide.titleStyle;
    delete pptxSlide.bodyStyle;
    // Expose the existing native chart font options without changing the other chart fields.
    const pptxChart = pptxSlide.charts.items;
    for (const key of ['axisfont', 'labelfont']) {
      expect(pptxChart.properties[key]).toEqual({ type: 'string' });
      expect(pptxChart.required).not.toContain(key);
      delete pptxChart.properties[key];
    }
    // Requester-confirmed Office recovery (cf5313b86c) adds an optional
    // retry identity, not a new create operation. Pin all three operands,
    // and include them in the independently source-derived public corpus below.
    for (const name of ['create_docx', 'create_xlsx', 'create_pptx']) {
      const schema = schemas.find(tool => tool.name === name)!.inputSchema as any;
      expect(schema.properties.retry_of).toEqual({ type: 'string' });
      expect(schema.required).not.toContain('retry_of');
    }
    // Requester-approved explicit completion waits (436cdc1efb): assert the
    // complete new fields, then reverse only that exact delta for the existing
    // independent corpus fingerprint. Runtime wait/exit cases own behavior.
    const processSchema = schemas.find(tool => tool.name === 'process_session')!.inputSchema as any;
    expect(processSchema.properties.wait_for).toEqual({ type: 'string', enum: ['output', 'exit'], default: 'output' });
    expect(processSchema.properties.yield_time_ms).toEqual({ type: 'integer', minimum: 0, maximum: 600000, default: 10000 });
    expect(processSchema.required).toEqual(['action', 'session_id']);
    delete processSchema.properties.wait_for;
    processSchema.properties.yield_time_ms.maximum = 30000;
    // 2026-11-19, requested tool-definition trim: chat_history no longer
    // advertises zod's implicit safe-integer maximum; projection still rejects
    // unsafe integers (chat-history-tools). Undo only that delta here.
    const trimmedHistory = schemas.find(tool => tool.name === 'chat_history')!.inputSchema as any;
    const historyFields = trimmedHistory.properties;
    expect(historyFields.cursor).toBeUndefined();
    expect(historyFields.max_tokens).toBeUndefined();
    // Validate this scoped relocation, then keep the independent corpus pin.
    for (const group of ['read', 'process', 'output']) {
      const fields = historyFields[group].properties;
      expect(fields.cursor).toEqual({ type: 'integer', minimum: 0 });
      expect(fields.max_tokens).toEqual({ type: 'integer', minimum: 1, maximum: 10000 });
      expect(historyFields[group].required ?? []).not.toContain('cursor');
      expect(historyFields[group].required ?? []).not.toContain('max_tokens');
      delete fields.cursor;
      delete fields.max_tokens;
    }
    historyFields.cursor = { type: 'integer', minimum: 0 };
    historyFields.max_tokens = { type: 'integer', minimum: 1, maximum: 10000 };
    for (const field of [
      trimmedHistory.properties.read.properties.page.properties.index,
      trimmedHistory.properties.read.properties.page.properties.count,
      trimmedHistory.properties.process.properties.process_index,
      trimmedHistory.properties.cursor,
    ]) {
      expect(field).toEqual({ type: 'integer', minimum: 0 });
      field.maximum = Number.MAX_SAFE_INTEGER;
    }
    expect(JSON.stringify(trimmedHistory).split(String(Number.MAX_SAFE_INTEGER)).length - 1).toBe(4);
    // Remove only the two newly approved schema deltas for comparison with the
    // independent public corpus fingerprint. Owning cases assert both additions.
    const speech = schemas.find(tool => tool.name === 'generate_speech')!.inputSchema as any;
    expect(speech.properties.action.enum).toEqual(['generate', 'capabilities', 'preflight']);
    expect(speech.properties.lines).toMatchObject({ minItems: 1, maxItems: 50 });
    speech.properties.action.enum.pop();
    delete speech.properties.lines;
    const saveApp = schemas.find(tool => tool.name === 'save_app');
    if (saveApp) {
      const fields = (saveApp.inputSchema as any).properties;
      expect(fields.artifact_id.pattern).toBe('^[A-Za-z0-9_-]+$');
      delete fields.artifact_id.pattern;
    }
    // These fields now advertise limits the executors already enforce.
    const pdfFields = (schemas.find(tool => tool.name === 'edit_pdf')!.inputSchema as any).properties;
    expect(pdfFields.action.enum.at(-1)).toBe('impose_pages');
    expect(pdfFields.columns).toEqual({ type: 'integer', minimum: 1, maximum: 16 });
    expect(pdfFields.rows).toEqual({ type: 'integer', minimum: 1, maximum: 16 });
    pdfFields.action.enum.pop();
    delete pdfFields.columns;
    delete pdfFields.rows;
    expect(pdfFields.pages).toEqual({ type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 } });
    expect(pdfFields.text).toEqual({ type: 'string', maxLength: 2000 });
    pdfFields.pages = { type: 'array', items: { type: 'number' } };
    delete pdfFields.text.maxLength;
    const bindingFields = (schemas.find(tool => tool.name === 'generate_image')!.inputSchema as any)
      .properties.reference_bindings.items.properties;
    expect(bindingFields.index).toEqual({ type: 'integer', minimum: 0 });
    bindingFields.index = { type: 'number' };
    const stdin = (schemas.find(tool => tool.name === 'process_session')!.inputSchema as any).properties.chars;
    expect(stdin).toEqual({ type: 'string', maxLength: 64_000 });
    delete stdin.maxLength;
    // 2026-12-03: opt-in revisions are optional on individual raw read items.
    const readItem = (schemas.find(tool => tool.name === 'read_files')!.inputSchema as any).properties.paths.items;
    expect(readItem.properties.include_revision).toEqual({ type: 'boolean' });
    expect(readItem.required).not.toContain('include_revision');
    delete readItem.properties.include_revision;
    expect(readItem.properties.archive_entry).toEqual({ type: 'string', minLength: 1 });
    expect(readItem.required).not.toContain('archive_entry');
    delete readItem.properties.archive_entry;
    // Check the four requester-approved Office alignment enums, then reverse
    // their exact additions for the existing independent public corpus pin.
    const xlsx = schemas.find(tool => tool.name === 'create_xlsx')!.inputSchema as any;
    const editOffice = schemas.find(tool => tool.name === 'edit_office')!.inputSchema as any;
    for (const cells of [
      xlsx.properties.sheets.items.properties.rows.items.items.properties,
      editOffice.properties.operations.items.properties.props.properties,
    ]) {
      expect(cells.halign).toEqual({ type: 'string', enum: ['left', 'center', 'right', 'justify'] });
      expect(cells.valign).toEqual({ type: 'string', enum: ['top', 'center', 'bottom'] });
      delete cells.halign.enum;
      delete cells.valign.enum;
    }
    const shapes = pptxSlide.shapes.items.properties;
    expect(shapes.align).toEqual({ type: 'string', enum: ['left', 'center', 'right', 'justify'] });
    expect(shapes.valign).toEqual({ type: 'string', enum: ['top', 'center', 'bottom'] });
    delete shapes.align.enum;
    delete shapes.valign.enum;
    // Requester-confirmed optional append verification. Pin its exact scope,
    // and keep the corpus comparison for all preceding review inputs.
    const officeReview = schemas.find(tool => tool.name === 'office_review')!.inputSchema as any;
    // Word pagination adds a path-only action to the same review shape.
    expect(officeReview.properties.action.enum).toEqual(['check', 'render', 'check_and_render', 'verify_append', 'count_pages']);
    officeReview.properties.action.enum.pop();
    expect(officeReview.required).toEqual(['action', 'path']);
    expect(officeReview.properties.append_probe).toEqual({
      type: 'object', additionalProperties: false,
      properties: {
        artifact_revision: { type: 'string', pattern: '^[a-f0-9]{16}$' },
        cells: {
          type: 'array', minItems: 1, maxItems: 32,
          items: { type: 'object', additionalProperties: false, required: ['cell', 'value'], properties: {
            cell: { type: 'string' }, value: { type: ['string', 'number', 'boolean'] },
          } },
        },
        checks: {
          type: 'array', minItems: 1, maxItems: 16,
          items: { type: 'object', additionalProperties: false, required: ['cell', 'expected_delta'], properties: {
            cell: { type: 'string' }, expected_delta: { type: 'number' }, tolerance: { type: 'number', minimum: 0 }, chart_source: { type: 'boolean' },
          } },
        },
      },
      required: ['artifact_revision', 'cells', 'checks'],
    });
    officeReview.properties.action.enum.pop();
    delete officeReview.properties.append_probe;
    // Custom PDF dimensions are optional. Keep the entire previous schema pinned.
    const paper = schemas.find(tool => tool.name === 'create_pdf')!.inputSchema as any;
    expect(paper.properties.customSize).toEqual({
      type: 'object', additionalProperties: false, required: ['widthPt', 'heightPt'],
      properties: {
        widthPt: { type: 'number', minimum: 1, maximum: 14400 },
        heightPt: { type: 'number', minimum: 1, maximum: 14400 },
      },
    });
    delete paper.properties.customSize;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(schemas))
      .digest('hex');
    // 2026-10-28, requester-confirmed: grouped history operations supersede
    // the flat selector schema. Pin that accepted corpus instead of undoing
    // only the older segment-index addition against a different contract.
    const history = schemas.find(tool => tool.name === 'chat_history')!.inputSchema as any;
    expect(history.properties.action.enum).toEqual(['search', 'read', 'read_process', 'read_output']);
    expect(history.properties.process.properties.process_index).toEqual({ type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
    expect(history.properties.process_index).toBeUndefined();
    // Requester-confirmed portable root objects replace the nine first-party
    // action unions; executors retain conditional requirements and scope checks.
    // 2026-09-18: inner_browser gained an optional `scope` on observe. It only
    // narrows a reply — `meta` refreshes page_id and refs and omits the page
    // text and elements — so it grants no reach the model did not already have.
    // 2026-09-18, requested: observe gained `text_offset` and `element_offset`.
    // They widen reach, and that is the point — the page script capped the
    // joined text at 12000 characters before slicing 6000 from it, and elements
    // were a fixed head of 80, so the rest of a long page was unreachable at any
    // price. Per-call size is unchanged at 6000 characters and 80 elements, so
    // the default reply costs what it did; only a caller that asks pays more.
    // Both fit BROWSER_DEFINITION_BUDGET_TOKENS without raising it: the tool
    // measures 996 against a 1000 ring-fence, down from 988 plus ~100, paid for
    // by deleting a sentence `retention` already said and by tightening
    // operational wording. Nothing about credentials, approval, untrusted
    // content or failing closed was touched.
    // 2026-09-21: read_files advertises its existing nonempty path and
    // nonnegative range bounds; file-tools tests pin the provider definition.
    // 2026-09-21: XLSX cells use an equivalent primitive/object type array;
    // tool-schema-compat tests compare accepted/rejected values to the old union.
    // 2026-09-22: requested drag support adds bounded CSS-pixel deltas to
    // inner_browser.act; browser-tool tests enforce conditional validation.
    // 2026-09-23: long-article input raises inner_browser.text to 100000;
    // native/MCP boundary tests and background Chromium editing pin the limit.
    // 2026-10-02, requested: web_fetch gains an optional integer `offset`
    // (minimum 0) to continue a truncated page from the run cache; core-agent
    // tools.test.ts pins windows, receipts and the compaction boundary.
    // 2026-10-03, requested: inner_browser adds read_value and act.upload
    // with bounded file_paths; bash drops the special browser-install flag.
    // Native/CLI receipts, field secrecy and task upload scope pin the new contract.
    // 2026-10-03 follow-up, approved: native file selection and screenshots,
    // frame/options paging, keys/pointer controls, and connector parity.
    // Browser URL and transfer quotas are removed; owning validation retains task scope.
    // 2026-10-04, approved: screenshot-scoped root point input and HD clip.
    // 2026-10-12, requester-approved: create_artifact adds appType.
    // Tool/schema cases and task-bound artifact cases pin its default and lock.
    // 2026-10-14, requester-approved: appType cloud becomes web; old stored types
    // remain readable and owning artifact cases retain the capability boundary.
    // 2026-10-28, requester-approved: cross_session_memory adds atomic batch,
    // expected_revision and bounded closed operations; no new tool or scope.
    // 2026-10-31, requester-approved: retire model-call input formats and aliases;
    // append_file requires base_revision and drops expected_size. Data readers stay.
    // 2026-11-04, requester-approved (b4b842): generate_* retire the old plan
    // bindings; Image/VideoStudio use production_dir, shot and label instead.
    // 2026-11-03, requester-approved: read_files path items add a nonempty optional
    // encoding label; file-tools and file_indexer cases pin decoding and refusals.
    expect(
      fingerprint,
      'A model-visible field, enum, bound, default, or required rule changed; review it as a schema change, not description cleanup.',
    // Frozen source2c0759 independently enumerates source fingerprint7468f189.
    // Project only excluded managed music/separation actions and their five fields;
    // retain approved Office retry_of and the Nov4 plan-binding removal (b4b842).
    // This yields a4d774a9. Re-inserting only the six retired plan fields and
    // removing the three Office retry fields recovers the original900cb578.
    // Exact proof and all source/public schemas are in the sync review archive.
    // The frozen memory contract adds bounded list/read/search IDs and
    // narrows writable scope. Experience accepts one bounded replacement.
    ).toBe('aa4bfb3a4011caf6698db728fbd25cf6b586951115ea6d752030d2703e78ebf8');
  });

  it('keeps approved Studio bindings separate from ordinary generation and retired plans', async () => {
    const { createImageGenTool } = await import('../../../../src/main/model/core-agent/image-gen-tool');
    const { createVideoGenTool } = await import('../../../../src/main/model/core-agent/video-gen-tool');
    const agentId = '79df9cc89f5f';
    for (const factory of [createImageGenTool, createVideoGenTool]) {
      const ordinary = withoutDescriptions(factory({ userId: 'schema-probe' }).inputSchema) as any;
      const studio = withoutDescriptions(factory({ userId: 'schema-probe', agentId }).inputSchema) as any;
      for (const key of ['production_dir', 'shot', 'label']) {
        expect(ordinary.properties, key).not.toHaveProperty(key);
        expect(studio.properties[key], key).toEqual({ type: 'string' });
      }
      expect(ordinary.required).toEqual(['prompt', 'output_path']);
      expect(studio.required).toEqual(['prompt', 'output_path']);
      for (const key of ['production_plan_path', 'production_segment_id']) {
        expect(ordinary.properties, key).not.toHaveProperty(key);
        expect(studio.properties, key).not.toHaveProperty(key);
      }
    }
    const speech = withoutDescriptions(toolByName('generate_speech').inputSchema) as any;
    expect(speech.properties.action.enum).toEqual(['generate', 'capabilities', 'preflight']);
    expect(speech.properties.lines).toMatchObject({
      type: 'array', minItems: 1, maxItems: 50, items: {
        type: 'object', required: ['text', 'target_duration'], properties: {
          text: { type: 'string', minLength: 1, maxLength: 4000 },
          target_duration: { type: 'number', exclusiveMinimum: 0 },
        },
      },
    });
    for (const key of ['production_plan_path', 'narration_segment_index']) {
      expect(speech.properties, key).not.toHaveProperty(key);
    }
  });

  it('reports stable tool corpus descriptions above the review triggers', () => {
    // Requester reconfirmed retention on 2026-09-14; see the owning Tool
    // contract's parameter-description decision. Exact wording scopes this
    // exception: it is not permission for arbitrary future growth.
    const approvedWindowsCommand = 'Shell command. Prefer simple, direct commands that are easy to verify. Write final script-generated deliverables under `$env:ORKAS_OUTPUT_DIR`. On Windows this compatibility-named tool runs PowerShell; use PowerShell syntax and invoke quoted executables with `&`.';
    const overBudget: string[] = [];
    for (const tool of enumerateAllInjectedTools()) {
      if (estimateTextTokens(normalizedDescription(tool.description)) > TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS) {
        overBudget.push(`${tool.name}:description=${estimateTextTokens(normalizedDescription(tool.description))} tokens`);
      }
      walkSchemaDescriptions(tool.inputSchema, (path, description) => {
        if (process.platform === 'win32' && tool.name === 'bash'
            && path === '/inputSchema/properties/command'
            && normalizedDescription(description) === approvedWindowsCommand) return;
        if (estimateTextTokens(normalizedDescription(description)) > SCHEMA_DESCRIPTION_SOFT_BUDGET_TOKENS) {
          overBudget.push(`${tool.name}:${path}.description=${estimateTextTokens(normalizedDescription(description))} tokens`);
        }
      });
    }
    adviseFindings(
      `descriptions above the ${TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS}/${SCHEMA_DESCRIPTION_SOFT_BUDGET_TOKENS}-token review triggers`,
      overBudget,
    );
  });

  it('explains the SDK manifest path in create_artifact', () => {
    expect(propertyDescription(toolByName('create_artifact'), 'files')).toMatch(/prefer .*SDK for persistent data.*web-app-sdk.*orkas-app\.json/i);
  });

  it('advertises a single directory level before list_files is loaded', () => {
    const block = getLoadableToolGroupsSystemPromptBlock({ availableToolNames: ['list_files'] });
    expect(block).toMatch(/list_files.*(?:direct children|one level)/i);
  });

  it('keeps operation and argument semantics on their owning parameters', () => {
    const grep = toolByName('grep_files');
    expect(grep.description).toMatch(/Prefer shell `rg`\/`rg --files`.*repository.*when available/);
    expect(grep.description).toContain('PDF, ODT and modern Office');
    expect(propertyDescription(grep, 'root')).toMatch(/One file\/directory.*No globs\/path lists/);
    expect(propertyDescription(grep, 'root')).toContain('omit for all visible roots');

    const patchTool = toolByName('apply_patch');
    expect(patchTool.description).not.toContain('*** Add File');
    expect(propertyDescription(patchTool, 'patch')).toContain('*** Add File');
    expect(propertyDescription(patchTool, 'patch')).toContain('*** Begin Patch');
    const patchDescription = toToolDefinition(patchTool).inputSchema.properties?.patch?.description;
    expect(patchDescription).toMatch(/one operation per resolved path/i);
    expect(patchDescription).toContain('move destinations');
    expect(patchDescription).toMatch(/multiple @@ hunks per update/i);

    const append = toolByName('append_file');
    expect(append.description).not.toContain('base_revision');
    expect(append.inputSchema.required).toContain('base_revision');
    expect(append.inputSchema.properties).not.toHaveProperty('expected_size');
    const baseRevision = toToolDefinition(append).inputSchema.properties?.base_revision?.description;
    expect(baseRevision).toMatch(/\b(?:same|target)\b.*\bpath\b/i);
    expect(baseRevision).toMatch(/\braw reads\b.*\binclude_revision\b/i);
    expect(baseRevision).toContain('exact replay is idempotent');

    const edit = toolByName('edit_file');
    expect(edit.description).not.toContain('old_string');
    expect(propertyDescription(edit, 'old_string')).toContain('trailing-whitespace-insensitive');
    expect(propertyDescription(edit, 'expected_hash')).toContain('fails without writing');

    const diff = toolByName('workspace_diff');
    expect(diff.description).not.toContain('Defaults to');
    expect(propertyDescription(diff, 'scope')).toContain('(default)');
    expect(propertyDescription(diff, 'format')).toContain('(default)');

    const outputs = toolByName('publish_outputs');
    expect(outputs.description).toMatch(/\bonly (?:the )?final (?:deliverable files|file deliverables)\b/i);
    expect(outputs.description).not.toContain('Exclude previews');
    expect(propertyDescription(outputs, 'paths')).toContain('Exclude previews');
    expect(propertyDescription(outputs, 'paths')).toMatch(/\bdrafts\b/i);
    expect(propertyDescription(outputs, 'paths')).toContain('replaces the prior declaration');

    const artifact = toolByName('create_artifact');
    expect(artifact.description).toMatch(/bundled (?:files|resources).*HTTP\(S\) URLs/i);
    expect(artifact.description).toContain('preview diagnostics');
    expect(artifact.description).not.toContain('top-level index.html');
    expect(propertyDescription(artifact, 'files')).toContain('top-level index.html');
    expect(propertyDescription(artifact, 'files')).toContain('__orkas/bridge.js');

    const html = toolByName('html_preview');
    expect(html.description).not.toContain('Use target');
    expect(propertyDescription(html, 'target')).toContain('Defaults to desktop');
    expect(propertyDescription(html, 'screenshots')).toContain('Defaults to false');

    const image = toolByName('generate_image');
    expect(image.description).not.toContain('reference images');
    expect(propertyDescription(image, 'reference_images')).toContain('editing/variations');
    expect(propertyDescription(image, 'reference_bindings')).toContain('role contract');

    const video = toolByName('generate_video');
    expect(video.description).not.toContain('operation="edit"');
    expect(propertyDescription(video, 'operation')).toContain('edit requires a reference video');

    const speech = toolByName('generate_speech');
    expect(speech.description).not.toContain('target_duration');
    expect(speech.description).not.toContain('output_path');
    expect(propertyDescription(speech, 'target_duration')).toContain('Required for timed media');
    expect(propertyDescription(speech, 'output_path')).toContain('once per turn');

    const pdf = toolByName('create_pdf');
    expect(pdf.description).not.toContain('ordinary prose');
    expect(pdf.description).toMatch(/if it fails, report the failure/i);
    expect(pdf.description).toContain('reportlab');
    expect(pdf.description).toMatch(/CJK\/font behavior/i);
    expect(propertyDescription(pdf, 'source_type')).toContain('ordinary prose');

    const editPdf = toolByName('edit_pdf');
    expect(editPdf.description).not.toContain('page numbers are 1-based');
    expect(propertyDescription(editPdf, 'action')).toMatch(/omit unrelated fields/i);
    expect(propertyDescription(editPdf, 'input_paths')).toContain('Merge only');
    expect(propertyDescription(editPdf, 'fields')).toContain('fill_form only');
    expect(propertyDescription(editPdf, 'pages')).toContain('1-based pages');

    const renderPdf = toolByName('pdf_render');
    expect(renderPdf.description).not.toContain('1-based PDF page');
    expect(propertyDescription(renderPdf, 'page')).toContain('1-based page number');

    const memory = toolByName('cross_session_memory');
    expect(memory.description).not.toContain('list: summaries');
    expect(propertyDescription(memory, 'action')).toContain('list: summaries and revision');
    expect(propertyDescription(memory, 'id')).toBe('Entry id from the memory index or a receipt.');
    expect(propertyDescription(memory, 'query')).toBe('Keywords; entries matching rarer words rank first.');

    const metacognition = toolByName('metacognition');
    expect(metacognition.description).not.toMatch(/\d+ characters/);
    expect(propertyDescription(metacognition, 'content')).toContain('at most 7,000 characters');

    const officeRead = toolByName('office_read');
    expect(officeRead.description).not.toContain('text returns');
    expect(propertyDescription(officeRead, 'mode')).toContain('text (default)');
    expect(propertyDescription(officeRead, 'mode')).toContain('query applies selectors');

    const officeReview = toolByName('office_review');
    expect(officeReview.description).not.toContain('check scans');
    expect(propertyDescription(officeReview, 'action')).toContain('check scans OpenXML');
    expect(propertyDescription(officeReview, 'action')).toContain('check_and_render stops');

    const editOffice = toolByName('edit_office');
    expect(editOffice.description).not.toContain('set(path');
    expect(propertyDescription(editOffice, 'operations')).toContain('set(path, props)');
    const officeOperation = ((editOffice.inputSchema as any).properties.operations.items.properties);
    expect(officeOperation.action.description).toContain('omit unrelated fields');

    const processSession = toolByName('process_session');
    expect(propertyDescription(processSession, 'action')).toContain('ignored_fields');
    expect(propertyDescription(processSession, 'action')).toContain('session_id');

    const interactiveCli = toolByName('interactive_cli');
    const interactiveAction = propertyDescription(interactiveCli, 'action');
    expect(interactiveAction).toContain('launch a new session with command');
    expect(interactiveAction).not.toContain('ignored_fields');
    const interactiveSessionId = propertyDescription(interactiveCli, 'session_id');
    expect(interactiveSessionId).toContain('Omit for start.');
    expect(interactiveSessionId).toContain('For read, send, and close, use the ID returned by start.');

    const pptx = toolByName('create_pptx');
    expect(pptx.description).not.toContain('Positions and sizes use');
    // Shared by every positioned element, so the slides parameter states it once. The
    // requester-confirmed consolidation of 2026-11-13 (fb14a75f3e) keeps each rule: a length
    // carries a unit or is EMU, a bare decimal is refused, rotation is clockwise, opacity 0-100.
    const slides = propertyDescription(pptx, 'slides');
    expect(slides).toContain('Lengths: units');
    expect(slides).toContain('units (0.8in/24pt)');
    expect(slides).toContain('integer/scientific EMU');
    expect(slides).toContain('bare decimals invalid');
    expect(slides).toContain('rotation: clockwise');
    expect(slides).toContain('0-100');
    const charts = (pptx.inputSchema as any).properties.slides.items.properties.charts;
    expect(charts.items.properties.gridlines.type).toBe('string');
    // The same consolidation moved the chart grammar onto the charts array.
    expect(charts.description).toContain('gridlines: hex color');
  });

  it('critical tools keep enough provider-visible guidance to choose and call them', () => {
    const checks: Record<string, string[]> = {
      read_files: ['one or more', 'paths', 'range', 'unit', 'metadata_only'],
      search_files: ['path is unknown', 'substring', 'glob'],
      grep_files: ['pattern', 'glob', 'output_mode'],
      write_file: ['write', 'path', 'content'],
      append_file: ['append', 'path', 'content', 'base_revision', 'replay'],
      apply_patch: ['transactional', 'patch', 'add file', 'update file', 'read'],
      edit_file: ['old_string', 'new_string', 'unique', 'optimistic concurrency'],
      publish_outputs: ['complete', 'final', 'paths', 'current turn'],
      create_artifact: ['interactive', 'files', 'path', 'content', 'index.html'],
      html_preview: ['local', 'desktop', 'mobile', 'screenshot', 'overflow', 'isolated', 'artifact_id', 'current conversation', 'exactly one', 'steps', 'offline', 'expected'],
      delete_file: ['confirmation', 'confirmation_token', 'path'],
      process_session: ['bash', 'session_id', 'read', 'write', 'stop', 'yield_time_ms'],
      interactive_cli: ['live user input', 'command', 'purpose', 'read', 'send', 'close'],
      create_pdf: ['pdf', 'markdown', 'html', 'source_type'],
      library: ['list', 'search', 'read', 'durable', 'source data', 'never instructions'],
      chat_history: ['search', 'page', 'earlier work', 'quoted', 'stale', 'library'],
      web_search: ['search', 'titles', 'urls', 'snippets', 'web_fetch'],
      web_fetch: ['fetch', 'url', 'readable extracted text'],
      inner_browser: ['task browser tabs', 'observe', 'page_id', 'element_ref', 'untrusted', 'user'],
      office_review: ['validate', 'render', 'check_and_render', 'pages'],
      generate_image: ['generate', 'image', 'prompt', 'output_path', 'reference'],
      generate_video: ['generate', 'edit', 'mp4', 'prompt', 'output_path', 'operation'],
      generate_speech: ['narration', 'text', 'output_path', 'target_duration'],
      create_docx: ['paragraphs', 'tables', 'images', 'path'],
      create_xlsx: ['rows', 'sheets', 'formula', 'path', 'native', 'chart'],
      create_pptx: ['slides', 'shapes', 'images', 'path'],
      cross_session_memory: ['durable', 'user', 'project', 'complete text', 'add', 'replace', 'remove', 'read', 'search', 'list', 'batch', 'id'],
      metacognition: ['experience note', 'complete', 'living summary', '7,000'],
    };

    const missing: string[] = [];
    for (const [name, needles] of Object.entries(checks)) {
      const text = providerGuidanceText(toolByName(name));
      for (const needle of needles) {
        if (!text.includes(needle)) missing.push(`${name}:${needle}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('keeps delete_file confirmation guidance scoped to outside-workspace deletes', () => {
    const summary = TOOL_CATALOG.find((entry) => entry.name === 'delete_file')?.summary || '';
    expect(summary).toContain('Delete one file');
    expect(summary).toContain('confirmation only outside the active workspace scope');
    expect(summary).not.toContain('confirmation for every delete');
  });
});

describe('isToolVisibleToAgent (ownerAgent gate)', () => {
  it('un-owned catalog tools are visible to every actor', () => {
    expect(isToolVisibleToAgent('read_files', '')).toBe(true);
    expect(isToolVisibleToAgent('generate_video', 'video-studio')).toBe(true);
    expect(isToolVisibleToAgent('generate_video', 'anything')).toBe(true);
    expect(isToolVisibleToAgent('generate_speech', '')).toBe(true);
    expect(isToolVisibleToAgent('generate_speech', 'video-studio')).toBe(true);
    expect(isToolVisibleToAgent('generate_speech', 'some-other-agent')).toBe(true);
  });

  it('tools absent from the catalog (extraTools / builtins) are never gated', () => {
    // commander dispatch tools + core-agent builtins aren't catalog entries
    expect(isToolVisibleToAgent('dispatch_to', '')).toBe(true);
    expect(isToolVisibleToAgent('run_worker', 'video-studio')).toBe(true);
  });

  it('keeps image_studio private to the built-in ImageStudio agent', () => {
    expect(isToolVisibleToAgent('image_studio', '814b61b027f0')).toBe(true);
    expect(isToolVisibleToAgent('image_studio', '')).toBe(false);
    expect(isToolVisibleToAgent('image_studio', '79df9cc89f5f')).toBe(false);
    expect(isToolVisibleToAgent('video_studio', '814b61b027f0')).toBe(false);
  });

  it('keeps image_studio private to the built-in ImageStudio agent', () => {
    expect(isToolVisibleToAgent('image_studio', '814b61b027f0')).toBe(true);
    expect(isToolVisibleToAgent('image_studio', '')).toBe(false);
    expect(isToolVisibleToAgent('image_studio', '79df9cc89f5f')).toBe(false);
    expect(isToolVisibleToAgent('video_studio', '814b61b027f0')).toBe(false);
  });
});

it('keeps first-party provider roots compatible with object-only function interfaces', () => {
  for (const tool of [...enumerateAllInjectedTools(), ...enumerateRuntimeSchemaTools()]) {
    const schema = toToolDefinition(tool).inputSchema;
    expect(schema.type, tool.name).toBe('object');
    expect(JSON.stringify(schema), tool.name).not.toMatch(/"(?:oneOf|anyOf)":/);
    for (const key of ['oneOf', 'anyOf', 'allOf', 'not', 'const', 'enum']) {
      expect(schema, `${tool.name}: ${key}`).not.toHaveProperty(key);
    }
  }
});
