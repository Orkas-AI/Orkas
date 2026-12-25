/**
 * Canonical catalog for every in-process Orkas tool.
 *
 * Tool groups are a stable compatibility API used by agent.json.tool_list,
 * runtime activation, and persisted session state. Runtime availability is
 * still authoritative: catalog membership never grants a tool or permission.
 */

import { createLogger } from '../../logger';

const log = createLogger('tool-catalog');

export type ToolGroupId =
  | 'workspace'
  | 'workspace.read'
  | 'workspace.write'
  | 'workspace.write.output'
  | 'workspace.write.edit'
  | 'workspace.execute'
  | 'workspace.execute.command'
  | 'workspace.execute.session'
  | 'workspace.artifact'
  | 'office'
  | 'office.word'
  | 'office.spreadsheet'
  | 'office.presentation'
  | 'office.pdf'
  | 'library'
  | 'apps'
  | 'web'
  | 'media'
  | 'media.image'
  | 'media.video'
  | 'media.speech'
  | 'connectors'
  | 'context'
  | 'orchestration'
  | 'management'
  | 'management.app'
  | 'management.projects'
  | 'management.todos'
  | 'management.skills'
  | 'management.marketplace'
  | 'management.automation'
  | 'runtime';

export interface ToolGroupEntry {
  id: ToolGroupId;
  title: string;
  summary: string;
  parent?: ToolGroupId;
  /** Whether Commander may activate the group with tool_load. */
  activation: 'loadable' | 'host-managed';
  /** Whether Agent Creator may persist this group in agent.json.tool_list. */
  agentDependency: boolean;
}

export interface ToolCatalogEntry {
  /** Exact AgentTool.name. */
  name: string;
  /** Compact discovery/diagnostic description. */
  summary: string;
  /** Groups that may activate this tool. */
  loadGroups?: ToolGroupId[];
  /** Existing default-deny owner isolation. */
  ownerAgent?: string | string[];
  /** False for Commander-only tools that share a loadable group with tools a
   * named Agent may declare. Defaults to true when the group is eligible. */
  agentAssignable?: boolean;
  /** Exclude from direct model calls; programmatic admission is separate. */
  programmaticOnly?: boolean;
  /** Execution permission; loading never grants it. */
  permission?: 'localExec';
  /** Whether run_program may invoke this tool. Absence is the default-deny
   * state. Conditional policies are evaluated by the Host for every child
   * call and never replace the target tool's own authorization. */
  programmatic?:
    | { mode: 'allow' }
    | {
        mode: 'conditional';
        policy: 'connector-read' | 'network-read' | 'workspace-read' | 'catalog-read';
      };
}

export const DEEP_RESEARCH_AGENT_IDS = [
  '78900d8758bc',
  '5dd962efb425',
  '17c0a2e95df3',
  '7083ff63b398',
] as const;

export const VIDEO_STUDIO_AGENT_ID = '79df9cc89f5f';
export const IMAGE_STUDIO_AGENT_ID = '814b61b027f0';

export const TOOL_GROUPS: readonly ToolGroupEntry[] = [
  { id: 'workspace', title: 'Workspace', summary: 'Read, modify, execute in, or build interactive artifacts in the workspace.', activation: 'loadable', agentDependency: true },
  { id: 'workspace.read', title: 'Workspace read', summary: 'Read, inspect, find, OCR, and search workspace or attachment files.', parent: 'workspace', activation: 'loadable', agentDependency: true },
  { id: 'workspace.write', title: 'Workspace write', summary: 'Create, edit, delete, diff, and publish workspace files.', parent: 'workspace', activation: 'loadable', agentDependency: true },
  { id: 'workspace.write.output', title: 'Workspace output', summary: 'Create, append, and publish output files without editing or deleting existing files.', parent: 'workspace.write', activation: 'loadable', agentDependency: true },
  { id: 'workspace.write.edit', title: 'Workspace edit', summary: 'Patch, edit, delete, and inspect changes to existing workspace files.', parent: 'workspace.write', activation: 'loadable', agentDependency: true },
  { id: 'workspace.execute', title: 'Workspace execute', summary: 'Run shell commands and persistent or interactive local processes.', parent: 'workspace', activation: 'loadable', agentDependency: true },
  { id: 'workspace.execute.command', title: 'Workspace command', summary: 'Run non-interactive shell commands or Python/Node scripts for deterministic local and batch processing.', parent: 'workspace.execute', activation: 'loadable', agentDependency: true },
  { id: 'workspace.execute.session', title: 'Workspace process session', summary: 'Manage persistent processes and interactive command-line sessions.', parent: 'workspace.execute', activation: 'loadable', agentDependency: true },
  { id: 'workspace.artifact', title: 'Workspace artifact', summary: 'Create and visually inspect interactive HTML artifacts.', parent: 'workspace', activation: 'loadable', agentDependency: true },
  { id: 'office', title: 'Office', summary: 'Create, read, edit, render, and review PDF, Word, Excel, and PowerPoint files.', activation: 'loadable', agentDependency: true },
  { id: 'office.word', title: 'Word', summary: 'Create, inspect, edit, and review DOCX files.', parent: 'office', activation: 'loadable', agentDependency: true },
  { id: 'office.spreadsheet', title: 'Spreadsheet', summary: 'Create, inspect, edit, and review XLSX files.', parent: 'office', activation: 'loadable', agentDependency: true },
  { id: 'office.presentation', title: 'Presentation', summary: 'Create, inspect, edit, and review PPTX files.', parent: 'office', activation: 'loadable', agentDependency: true },
  { id: 'office.pdf', title: 'PDF', summary: 'Create, edit, and render PDF files.', parent: 'office', activation: 'loadable', agentDependency: true },
  { id: 'library', title: 'Library', summary: 'List, search, and read the user Library.', activation: 'loadable', agentDependency: true },
  { id: 'apps', title: 'Apps', summary: 'Discover applications and save or update task applications.', activation: 'loadable', agentDependency: false },
  { id: 'web', title: 'Web', summary: 'Search or fetch web evidence, control the visible task browser, and verify citations.', activation: 'loadable', agentDependency: true },
  { id: 'media', title: 'Media', summary: 'Generate images, video, and speech or use an owned Studio runtime.', activation: 'loadable', agentDependency: true },
  { id: 'media.image', title: 'Image media', summary: 'Generate images or use the ImageStudio-owned runtime.', parent: 'media', activation: 'loadable', agentDependency: true },
  { id: 'media.video', title: 'Video media', summary: 'Generate or edit video or use the VideoStudio-owned runtime.', parent: 'media', activation: 'loadable', agentDependency: true },
  { id: 'media.speech', title: 'Speech media', summary: 'Generate speech audio.', parent: 'media', activation: 'loadable', agentDependency: true },
  { id: 'connectors', title: 'Connectors', summary: 'Find, configure, and call third-party connectors.', activation: 'loadable', agentDependency: true },
  { id: 'context', title: 'Context', summary: 'Conversation, plan, memory, and project context managed by the host.', activation: 'host-managed', agentDependency: false },
  { id: 'orchestration', title: 'Orchestration', summary: 'Commander delegation, handoff, and anonymous worker controls.', activation: 'host-managed', agentDependency: false },
  { id: 'management', title: 'Management', summary: 'Project, to-do, automation, app support, Skill, and marketplace management controls.', activation: 'loadable', agentDependency: false },
  { id: 'management.app', title: 'App support', summary: 'Navigate supported Orkas screens and inspect sanitized app health.', parent: 'management', activation: 'loadable', agentDependency: false },
  { id: 'management.projects', title: 'Projects', summary: 'Create or rename a project, set or close its goal; move this conversation into or out of one.', parent: 'management', activation: 'loadable', agentDependency: false },
  { id: 'management.todos', title: 'To-dos', summary: "Read or update global to-dos outside a project, or the current project's backlog.", parent: 'management', activation: 'loadable', agentDependency: true },
  { id: 'management.skills', title: 'Skill management', summary: 'Search available shared Skills or import a user-requested Skill package.', parent: 'management', activation: 'loadable', agentDependency: false },
  { id: 'management.marketplace', title: 'Marketplace management', summary: 'Search the Marketplace and request a confirmed installation.', parent: 'management', activation: 'loadable', agentDependency: false },
  { id: 'management.automation', title: 'Automations', summary: 'Manage scheduled automations.', parent: 'management', activation: 'loadable', agentDependency: true },
  { id: 'runtime', title: 'Runtime', summary: 'Tool-surface, learned-skill, and oversized-result runtime controls.', activation: 'host-managed', agentDependency: false },
] as const;

export const LOADABLE_TOOL_GROUP_IDS: readonly ToolGroupId[] = TOOL_GROUPS
  .filter((group) => group.activation === 'loadable')
  .map((group) => group.id);

export const AGENT_DEPENDENCY_TOOL_GROUP_IDS: readonly ToolGroupId[] = TOOL_GROUPS
  .filter((group) => group.agentDependency)
  .map((group) => group.id);

/** Lowest-privilege groups a named Agent may activate as a turn-local
 * fallback. Persisted Agent dependencies may still use parent groups; the
 * fallback surface intentionally cannot turn one request into a broad parent
 * expansion. */
export const AGENT_FALLBACK_TOOL_GROUP_IDS: readonly ToolGroupId[] = TOOL_GROUPS
  .filter((group) => (
    group.agentDependency
    && !TOOL_GROUPS.some((child) => child.parent === group.id && child.agentDependency)
  ))
  .map((group) => group.id);

export const TOOL_GROUP_ALIASES: Readonly<Record<string, ToolGroupId>> = Object.freeze({
  fs: 'workspace',
  shell: 'workspace.execute',
  pdf: 'office.pdf',
  kb: 'library',
  image: 'media',
  video: 'media',
  connector: 'connectors',
});

export const TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  { name: 'read_files', loadGroups: ['workspace.read'], programmatic: { mode: 'allow' }, summary: 'Read one or more files, ranges, images, or prepared document metadata.' },
  { name: 'list_files', loadGroups: ['workspace.read'], programmatic: { mode: 'allow' }, summary: 'List direct children of a directory.' },
  { name: 'search_files', loadGroups: ['workspace.read'], programmatic: { mode: 'allow' }, summary: 'Find files by name or glob.' },
  { name: 'grep_files', loadGroups: ['workspace.read'], programmatic: { mode: 'allow' }, summary: 'Search text across workspace and attachment files.' },

  // Programmatic eligibility only changes routing. Each target tool still owns
  // path scope, permission, approval, sandbox, and command-safety enforcement.
  { name: 'write_file', loadGroups: ['workspace.write.output'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Write a text file.' },
  { name: 'append_file', loadGroups: ['workspace.write.output'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Append a checked chunk to a text file.' },
  { name: 'publish_outputs', loadGroups: ['workspace.write.output'], programmatic: { mode: 'allow' }, summary: 'Declare final file deliverables for the turn.' },
  { name: 'library_save', loadGroups: ['workspace.write.output'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Save a produced project file into the durable user Library.' },
  { name: 'apply_patch', loadGroups: ['workspace.write.edit'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Apply a transactional patch to one or more files.' },
  { name: 'edit_file', loadGroups: ['workspace.write.edit'], programmaticOnly: true, permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Legacy programmatic text replacement.' },
  { name: 'delete_file', loadGroups: ['workspace.write.edit'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Delete one file, requesting confirmation only outside the active workspace scope.' },
  { name: 'workspace_diff', loadGroups: ['workspace.write.edit'], programmatic: { mode: 'allow' }, summary: 'Read observed workspace changes.' },

  { name: 'bash', loadGroups: ['workspace.execute.command', 'workspace.execute.session'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Run shell commands or Python/Node scripts for deterministic local and batch processing.' },
  { name: 'process_session', loadGroups: ['workspace.execute.command', 'workspace.execute.session'], permission: 'localExec', summary: 'Manage a persistent process session.' },
  { name: 'interactive_cli', loadGroups: ['workspace.execute.session'], permission: 'localExec', summary: 'Manage a live user-input CLI session.' },
  { name: 'create_artifact', loadGroups: ['workspace.artifact'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Build an interactive HTML/CSS/JS artifact.' },
  { name: 'html_preview', loadGroups: ['workspace.artifact'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Preview local HTML or a current-conversation app and report browser observations.' },

  { name: 'create_pdf', loadGroups: ['office.pdf'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Create a PDF from Markdown or HTML.' },
  { name: 'edit_pdf', loadGroups: ['office.pdf'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Reorder or impose original PDF pages, add overlays or watermarks, and fill forms.' },
  { name: 'pdf_render', loadGroups: ['office.pdf'], permission: 'localExec', programmatic: { mode: 'conditional', policy: 'workspace-read' }, summary: 'Render a PDF page for visual review.' },
  { name: 'create_docx', loadGroups: ['office.word'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Create a Word document.' },
  { name: 'create_xlsx', loadGroups: ['office.spreadsheet'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Create an Excel workbook.' },
  { name: 'create_pptx', loadGroups: ['office.presentation'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Create a PowerPoint deck.' },
  { name: 'office_read', loadGroups: ['office.word', 'office.spreadsheet', 'office.presentation'], permission: 'localExec', programmatic: { mode: 'conditional', policy: 'workspace-read' }, summary: 'Inspect an Office document with editable paths.' },
  { name: 'edit_office', loadGroups: ['office.word', 'office.spreadsheet', 'office.presentation'], permission: 'localExec', programmatic: { mode: 'allow' }, summary: 'Edit an existing Word, Excel, or PowerPoint file; optionally returns a first-page PNG with preview:true.' },
  { name: 'office_review', loadGroups: ['office.word', 'office.spreadsheet', 'office.presentation'], permission: 'localExec', programmatic: { mode: 'conditional', policy: 'workspace-read' }, summary: 'Validate or render Office files, count Word pages, or verify Excel append recalculation.' },

  { name: 'library', loadGroups: ['library'], programmatic: { mode: 'allow' }, summary: 'List, search, or read the user Library.' },
  { name: 'research_verify_citations', loadGroups: ['web'], ownerAgent: [...DEEP_RESEARCH_AGENT_IDS], programmatic: { mode: 'conditional', policy: 'network-read' }, summary: 'Verify research claims against fetched source text.' },
  { name: 'web_search', loadGroups: ['web'], programmatic: { mode: 'conditional', policy: 'network-read' }, summary: 'Search the web.' },
  { name: 'web_fetch', loadGroups: ['web'], programmatic: { mode: 'conditional', policy: 'network-read' }, summary: 'Fetch the body of a URL.' },
  { name: 'inner_browser', loadGroups: ['web'], summary: 'Control visible browser tabs shared with the user in the current task.' },

  { name: 'generate_image', loadGroups: ['media.image'], permission: 'localExec', summary: 'Generate an image into the workspace.' },
  { name: 'image_studio', loadGroups: ['media.image'], permission: 'localExec', ownerAgent: IMAGE_STUDIO_AGENT_ID, summary: 'ImageStudio-owned QA and export runtime.' },
  { name: 'generate_video', loadGroups: ['media.video'], permission: 'localExec', summary: 'Generate or edit a video into the workspace.' },
  { name: 'screen_capture', loadGroups: ['media.video'], permission: 'localExec', ownerAgent: VIDEO_STUDIO_AGENT_ID, summary: 'Screenshot or record one user-selected window on the desktop.' },
  { name: 'video_studio', loadGroups: ['media.video'], permission: 'localExec', ownerAgent: VIDEO_STUDIO_AGENT_ID, summary: 'VideoStudio-owned production runtime.' },
  { name: 'generate_speech', loadGroups: ['media.speech'], permission: 'localExec', summary: 'Generate speech audio.' },

  { name: 'list_connector_tools', loadGroups: ['connectors'], programmatic: { mode: 'allow' }, summary: 'List actions exposed by one connector.' },
  { name: 'call_connector_tool', loadGroups: ['connectors'], programmatic: { mode: 'conditional', policy: 'connector-read' }, summary: 'Call an action on an enabled connector.' },
  { name: 'add_custom_connector', loadGroups: ['connectors'], agentAssignable: false, summary: 'Submit complete user-provided non-secret MCP configuration for installation confirmation.' },
  { name: 'connector_setup', loadGroups: ['connectors'], agentAssignable: false, summary: 'Setup/reconnect any built-in.' },

  { name: 'chat_history', loadGroups: ['context'], programmatic: { mode: 'allow' }, summary: 'Search or read prior conversation messages; reads include recorded run timings.' },
  { name: 'manage_execution_plan', loadGroups: ['context'], summary: 'Manage the durable current-task execution plan.' },
  { name: 'cross_session_memory', loadGroups: ['context'], summary: 'Read or update cross-session memory.' },
  { name: 'metacognition', loadGroups: ['context'], summary: 'Read or update agent competence and strategies.' },
  { name: 'project_instructions', loadGroups: ['context'], summary: 'Update project standing instructions.' },
  { name: 'todo_tasks', loadGroups: ['management.todos'], programmatic: { mode: 'allow' }, summary: "Manage global to-dos or this conversation's project backlog; Commander can also use the project it just created here." },
  // Commander-only: it relocates this conversation, which is an orchestration
  // decision, and `run_program` gets no access to that side effect.
  { name: 'project_setup', loadGroups: ['management.projects'], agentAssignable: false,
    summary: 'Create or rename projects, manage goals, add existing Agents, or move this conversation.' },

  { name: 'dispatch_to', loadGroups: ['orchestration'], summary: 'Delegate visible work and continue the commander turn.' },
  { name: 'hand_off_to', loadGroups: ['orchestration'], summary: 'Transfer terminal ownership to another Agent.' },
  { name: 'submit_handoff', loadGroups: ['orchestration'], summary: 'Submit an assigned result to planned successors.' },
  { name: 'manage_dispatched_task', loadGroups: ['orchestration'], summary: 'Change or cancel a task the commander dispatched.' },
  { name: 'run_worker', loadGroups: ['orchestration'], summary: 'Run an anonymous private worker.' },

  { name: 'skill_search', loadGroups: ['management.skills'], programmatic: { mode: 'conditional', policy: 'catalog-read' }, summary: 'Search available non-System, non-private Skills.' },
  { name: 'import_skill_package', loadGroups: ['management.skills'], summary: 'Import a user-requested skill package.' },
  { name: 'skill_manage', loadGroups: ['runtime'], summary: 'Manage an Agent-owned learned skill.' },
  { name: 'marketplace_search', loadGroups: ['management.marketplace'], programmatic: { mode: 'conditional', policy: 'catalog-read' }, summary: 'Search the marketplace.' },
  { name: 'marketplace_request_install', loadGroups: ['management.marketplace'], summary: 'Request a user-confirmed marketplace installation.' },
  { name: 'auto_tasks', loadGroups: ['management.automation'], programmatic: { mode: 'allow' }, summary: 'Manage scheduled automations.' },
  { name: 'open_app_view', loadGroups: ['management.app'], programmatic: { mode: 'allow' }, summary: 'Stage a click-to-open navigation card to an app surface.' },
  { name: 'list_apps', loadGroups: ['apps'], agentAssignable: false, summary: 'Discover built-in and saved applications with exact per-app navigation targets.' },
  { name: 'save_app', loadGroups: ['apps'], agentAssignable: false, summary: 'Inspect a task application destination; save, update, or copy it without publishing.' },
  { name: 'app_health', loadGroups: ['management.app'], programmatic: { mode: 'allow' }, summary: 'Read-only Orkas diagnosis: permission mode, saved model configs, connectors, knowledge base, running conversation status, and external Agent status.' },

  { name: 'tool_load', loadGroups: ['runtime'], summary: 'Activate one or more loadable tool groups.' },
  { name: 'tool_result', loadGroups: ['runtime'], programmatic: { mode: 'allow' }, summary: 'Search, aggregate, page, or materialize a persisted oversized tool result.' },
  { name: 'run_program', loadGroups: ['runtime'], summary: 'Run bounded QuickJS for custom in-memory logic or for combining Host-tool results when direct tools are insufficient.' },
] as const;

const GROUP_BY_ID = new Map(TOOL_GROUPS.map((group) => [group.id, group]));
const CATALOG_BY_NAME = new Map(TOOL_CATALOG.map((entry) => [entry.name, entry]));
const GROUP_ORDER = new Map(TOOL_GROUPS.map((group, index) => [group.id, index]));

export function getToolCatalogEntry(name: string): ToolCatalogEntry | undefined {
  return CATALOG_BY_NAME.get(name);
}

export type ToolExecutionFactKind = 'read' | 'write' | 'command';

/** Read-only tools whose load group is chosen for surface reasons rather
 *  than effect: two inspections that ship with a write family, and the prior-
 *  conversation reader that ships with the context ledgers. Turn facts count
 *  them as reads; the ledger mutators in `context` count only as calls. */
const READ_ONLY_TOOLS_OUTSIDE_READ_GROUPS = new Set(['workspace_diff', 'html_preview', 'chat_history']);

/** Coarse read/write/command class of a catalog tool, derived from its load
 *  groups so host-counted turn facts follow the registry rather than a
 *  hand-written name list. Tools outside these groups (orchestration,
 *  management, context ledgers, media, office, runtime) count only as calls. */
export function toolExecutionFactKind(name: string): ToolExecutionFactKind | undefined {
  if (READ_ONLY_TOOLS_OUTSIDE_READ_GROUPS.has(name)) return 'read';
  const groups = CATALOG_BY_NAME.get(name)?.loadGroups ?? [];
  if (groups.some((id) => id === 'workspace.read' || id === 'library' || id === 'web')) return 'read';
  if (groups.some((id) => id.startsWith('workspace.write') || id === 'workspace.artifact')) return 'write';
  if (groups.some((id) => id.startsWith('workspace.execute'))) return 'command';
  return undefined;
}

export function isToolVisibleToAgent(name: string, agentId: string): boolean {
  // The desktop runner also verifies the session kind and executor identity.
  if (name === 'screen_capture' && agentId === '') return true;
  const entry = CATALOG_BY_NAME.get(name);
  if (agentId && entry?.agentAssignable === false) return false;
  const owner = entry?.ownerAgent;
  if (!owner) return true;
  return Array.isArray(owner) ? owner.includes(agentId) : owner === agentId;
}

export function canonicalToolGroupId(value: unknown): ToolGroupId | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  if (GROUP_BY_ID.has(id as ToolGroupId)) return id as ToolGroupId;
  return TOOL_GROUP_ALIASES[id];
}

/** Before the split, this Agent dependency granted only the backlog executor.
 * Preserve that meaning on reads/explicit writes without rewriting stored specs
 * or turning a legacy dependency into Commander project-mutation authority. */
export function canonicalAgentToolGroupId(value: unknown): ToolGroupId | undefined {
  const id = canonicalToolGroupId(value);
  return id === 'management.projects' ? 'management.todos' : id;
}

export function isLoadableToolGroup(id: ToolGroupId): boolean {
  return GROUP_BY_ID.get(id)?.activation === 'loadable';
}

export function isAgentDependencyToolGroup(id: ToolGroupId): boolean {
  return GROUP_BY_ID.get(id)?.agentDependency === true;
}

export function isAgentFallbackToolGroup(id: ToolGroupId): boolean {
  return AGENT_FALLBACK_TOOL_GROUP_IDS.includes(id);
}

export function expandToolGroups(values: readonly string[]): ToolGroupId[] {
  const requested = new Set<ToolGroupId>();
  for (const value of values) {
    const id = canonicalToolGroupId(value);
    if (id && isLoadableToolGroup(id)) requested.add(id);
  }
  const expanded = new Set<ToolGroupId>();
  const pending = [...requested];
  while (pending.length) {
    const id = pending.shift()!;
    if (expanded.has(id)) continue;
    expanded.add(id);
    for (const group of TOOL_GROUPS) {
      if (group.parent === id && group.activation === 'loadable') pending.push(group.id);
    }
  }
  return [...expanded].sort((a, b) => (GROUP_ORDER.get(a) ?? 999) - (GROUP_ORDER.get(b) ?? 999));
}

/** Stable minimal representation for runtime loading and persisted sidecars. */
export function canonicalizeToolGroups(values: readonly string[]): ToolGroupId[] {
  return canonicalizeGroups(values, isLoadableToolGroup);
}

/** Stable representation accepted by agent.json.tool_list and Agent Creator. */
export function canonicalizeAgentToolGroups(values: readonly string[]): ToolGroupId[] {
  return canonicalizeGroups(values, isAgentDependencyToolGroup, canonicalAgentToolGroupId);
}

function canonicalizeGroups(
  values: readonly string[],
  accepts: (id: ToolGroupId) => boolean,
  resolve: (value: unknown) => ToolGroupId | undefined = canonicalToolGroupId,
): ToolGroupId[] {
  const ids = new Set<ToolGroupId>();
  for (const value of values) {
    const id = resolve(value);
    if (id && accepts(id)) ids.add(id);
  }
  for (const id of [...ids]) {
    let parent = GROUP_BY_ID.get(id)?.parent;
    while (parent) {
      if (ids.has(parent)) {
        ids.delete(id);
        break;
      }
      parent = GROUP_BY_ID.get(parent)?.parent;
    }
  }
  return [...ids].sort((a, b) => (GROUP_ORDER.get(a) ?? 999) - (GROUP_ORDER.get(b) ?? 999));
}

export function invalidToolGroupRefs(values: readonly unknown[]): string[] {
  return invalidGroupRefs(values, isLoadableToolGroup);
}

export function invalidAgentToolGroupRefs(values: readonly unknown[]): string[] {
  return invalidGroupRefs(values, isAgentDependencyToolGroup, canonicalAgentToolGroupId);
}

function invalidGroupRefs(
  values: readonly unknown[],
  accepts: (id: ToolGroupId) => boolean,
  resolve: (value: unknown) => ToolGroupId | undefined = canonicalToolGroupId,
): string[] {
  return values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => {
      const id = resolve(value);
      return !id || !accepts(id);
    });
}

export function toolNamesForGroups(groups: readonly string[]): string[] {
  const expanded = new Set(expandToolGroups(groups));
  return TOOL_CATALOG
    .filter((entry) => !entry.programmaticOnly && entry.loadGroups?.some((group) => expanded.has(group)))
    .map((entry) => entry.name);
}

export function isModelToolName(name: string): boolean {
  return CATALOG_BY_NAME.get(name)?.programmaticOnly !== true;
}

export function toolNamesForAgentGroups(groups: readonly string[]): string[] {
  return toolNamesForGroups(canonicalizeAgentToolGroups(groups))
    .filter((name) => CATALOG_BY_NAME.get(name)?.agentAssignable !== false);
}

export function hostManagedToolNames(): string[] {
  return TOOL_CATALOG
    .filter((entry) => entry.loadGroups?.some((group) => GROUP_BY_ID.get(group)?.activation === 'host-managed'))
    .map((entry) => entry.name);
}

/** Compact deterministic category index; full tool schemas arrive only after activation. */
export function getLoadableToolGroupsSystemPromptBlock(input: {
  availableToolNames: readonly string[];
  /** Commander omits descriptions already present in the initial SDK surface.
   * This snapshot is fixed for the turn, never recomputed after a load. */
  initialActiveToolNames?: readonly string[];
  /** Optional runtime allow-list supplied by ToolSurfaceController. */
  allowedGroupIds?: readonly ToolGroupId[];
  /** Runtime mode advertises `tool_load`.
   * Agent-runtime mode is the lower-privilege fallback directory for a named
   * Agent and contains only Agent-declarable groups/tools.
   * Agent-authoring mode is a schema directory only: it lets Agent Creator
   * write exact dependency ids without changing the current legacy surface. */
  purpose?: 'runtime' | 'agent-runtime' | 'agent-authoring';
}): string {
  const purpose = input.purpose ?? 'runtime';
  const available = new Set(input.availableToolNames.filter(isModelToolName));
  const initiallyActive = new Set(input.initialActiveToolNames ?? []);
  const allowedGroups = input.allowedGroupIds
    ? new Set(input.allowedGroupIds)
    : purpose === 'agent-runtime'
      ? new Set(AGENT_FALLBACK_TOOL_GROUP_IDS)
      : undefined;
  const toolAllowedForPurpose = (entry: ToolCatalogEntry): boolean => purpose === 'runtime'
    || entry.agentAssignable !== false;
  const groupHasAvailableTool = (id: ToolGroupId): boolean => TOOL_CATALOG.some(
    (entry) => toolAllowedForPurpose(entry) && available.has(entry.name)
      // Explicit Agent groups come from the controller and may supply context alone.
      && (purpose === 'agent-authoring' || !initiallyActive.has(entry.name)
        || (purpose === 'agent-runtime' && input.allowedGroupIds?.includes(id)))
      && entry.loadGroups?.includes(id),
  );
  const groupAllowedForPurpose = (group: ToolGroupEntry): boolean => (
    purpose === 'runtime' ? group.activation === 'loadable' : group.agentDependency
  );
  const groupHasAvailableToolInSubtree = (id: ToolGroupId): boolean => {
    if (groupHasAvailableTool(id)) return true;
    return TOOL_GROUPS.some((child) => (
      child.parent === id
      && groupAllowedForPurpose(child)
      && groupHasAvailableToolInSubtree(child.id)
    ));
  };
  const visible = TOOL_GROUPS.filter((group) => {
    if (!groupAllowedForPurpose(group)) return false;
    if (allowedGroups && !allowedGroups.has(group.id)) return false;
    return groupHasAvailableToolInSubtree(group.id);
  });
  if (!visible.length) return '';
  const lines = [
    purpose === 'agent-authoring' ? '## Agent tool dependencies' : '## Loadable tool groups',
    '',
    purpose !== 'agent-authoring'
      ? (purpose === 'agent-runtime'
        ? 'Fallback only: if the current tools cannot complete an in-domain request, load the smallest sufficient groups. Loads last for this user turn only.'
        : 'Load the smallest sufficient groups; a parent includes all child groups.')
      : 'Use these exact group ids when authoring an Agent\'s built-in tool dependencies. This directory does not change the current session\'s tool surface.',
    '',
  ];
  const describedTools = new Set<string>();
  for (const group of visible) {
    const directTools = purpose !== 'runtime'
      ? TOOL_CATALOG
        .filter((entry) => (
          entry.agentAssignable !== false
          && available.has(entry.name)
          && (purpose === 'agent-authoring' || !initiallyActive.has(entry.name))
          && entry.loadGroups?.includes(group.id)
        ))
        .map((entry) => `\`${entry.name}\``)
      : [];
    if (purpose === 'agent-runtime') {
      const detail = directTools.length ? 'Tools: ' + directTools.join(', ') : 'Additional context';
      lines.push(`- \`${group.id}\` — ${group.title}. ${detail}.`);
      continue;
    }
    let depth = 0;
    let parent = group.parent;
    while (parent) {
      depth += 1;
      parent = GROUP_BY_ID.get(parent)?.parent;
    }
    const indent = '  '.repeat(depth);
    if (purpose === 'runtime') {
      const title = group.id.replaceAll('.', ' ') === group.title.toLowerCase() ? '' : ` — ${group.title}.`;
      lines.push(`${indent}- \`${group.id}\`${title}`);
      const alsoLoads: string[] = [];
      for (const entry of TOOL_CATALOG) {
        if (available.has(entry.name)
          && !initiallyActive.has(entry.name)
          && entry.loadGroups?.includes(group.id)) {
          // A tool in several groups is described at its first listing only.
          if (describedTools.has(entry.name)) alsoLoads.push(`\`${entry.name}\``);
          else {
            describedTools.add(entry.name);
            lines.push(`${indent}  - \`${entry.name}\` — ${entry.summary}`);
          }
        }
      }
      if (alsoLoads.length) lines.push(`${indent}  - Also loads ${alsoLoads.join(', ')}.`);
      continue;
    }
    const members = directTools.length ? ` Tools: ${directTools.join(', ')}.` : '';
    lines.push(`${indent}- \`${group.id}\` — ${group.title}${members}`);
  }
  return lines.join('\n');
}
