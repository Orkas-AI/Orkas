/** One Commander-bound executor for project creation and conversation filing. */
import { z } from 'zod';
import type { AgentTool } from '../../core-agent/src/tools/base';
import * as filing from './conversation_filing';
import * as projectGoal from './project_goal';
import * as projectTasks from './project_tasks';
import * as projects from './projects';
import { getActiveUserId } from './users';
import { createLogger } from '../logger';
import { logErrorSummary, maskId } from '../util/log-redact';

const log = createLogger('project-setup-tool');

const standaloneProjectCreatedListeners: Array<(event: { userId: string; projectId: string }) => void> = [];
export function onStandaloneProjectCreated(listener: (event: { userId: string; projectId: string }) => void): void {
  standaloneProjectCreatedListeners.push(listener);
}

/** Enough to open a backlog, not a planning surface: `todo_tasks` owns the rest. */
const MAX_INITIAL_TODOS = 10;
/** Matches the `todo_tasks` content bound. */
const MAX_TODO_CHARS = 4000;
const MAX_PROJECT_NAME_CHARS = 80;
const MAX_AGENTS = 20;
/** A goal is a few sentences, not a brief: it enters every project
 *  conversation's stable prefix, so every character is paid on every turn. */
const MAX_GOAL_CHARS = projectGoal.GOAL_MAX_CHARS;
const ACTIONS = ['create', 'rename', 'set_goal', 'move_conversation', 'remove_conversation', 'add_agents'] as const;
/** Fields each action reads; the rest are reported as ignored. */
const ACTION_FIELDS: Readonly<Record<typeof ACTIONS[number], readonly string[]>> = {
  create: ['name', 'todos', 'instructions', 'goal', 'success_criteria', 'archive_current_task'],
  rename: ['name'],
  set_goal: ['goal', 'success_criteria', 'status'],
  move_conversation: ['target_project'],
  remove_conversation: [],
  add_agents: ['agents', 'target_project'],
};

const schema = z.object({
  action: z.enum(ACTIONS),
  archive_current_task: z.boolean().optional(),
  target_project: z.string().trim().min(1).max(128).optional(),
  agents: z.array(z.string().trim().min(1).max(128)).min(1).max(MAX_AGENTS).optional(),
  name: z.string().min(1).max(MAX_PROJECT_NAME_CHARS).optional(),
  todos: z.array(z.string().min(1).max(MAX_TODO_CHARS)).max(MAX_INITIAL_TODOS).optional(),
  instructions: z.string().refine(text => text.length <= projects.PROJECT_INSTRUCTIONS_CHAR_LIMIT,
    `At most ${projects.PROJECT_INSTRUCTIONS_CHAR_LIMIT} UTF-16 code units`).optional(),
  // Empty is allowed: set_goal clears with it, create treats it as no goal.
  goal: z.string().max(MAX_GOAL_CHARS).optional(),
  success_criteria: z.array(z.string().trim().min(1).max(projectGoal.SUCCESS_CRITERION_MAX_CHARS))
    .max(projectGoal.SUCCESS_CRITERIA_MAX).optional(),
  // Pausing waits for auto-advance to follow the goal, so it is not offered.
  status: z.enum(projectGoal.GOAL_STATUSES).optional(),
}).strict();

const SCHEMA_FIELDS = Object.keys(schema.shape);
const MOVES_CONVERSATION: ReadonlySet<string> = new Set(['move_conversation', 'remove_conversation']);

/** Some models fill every optional field with a blank, `null`, `[]` or a
 *  default. Such a value in a field the selected action does not read selects
 *  and changes nothing, so it is removed before validation and reported by
 *  name. Meaningful values keep their action-specific checks. */
function dropUnreadFiller(raw: Record<string, unknown>): { input: Record<string, unknown>; dropped: string[] } {
  const dropped: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { input: raw, dropped };
  const input = { ...raw };
  const action = ACTIONS.find(name => name === input.action);
  if (!action) return { input, dropped };
  for (const field of SCHEMA_FIELDS) {
    if (field === 'action' || ACTION_FIELDS[action].includes(field) || !(field in input)) continue;
    const value = input[field];
    const filler = value === null || (typeof value === 'string' && !value.trim())
      || (Array.isArray(value) && value.length === 0)
      // `false` keeps the task in place: filler unless the action moves it.
      || (field === 'archive_current_task' && value === false && !MOVES_CONVERSATION.has(action));
    if (filler) { delete input[field]; dropped.push(field); }
  }
  return { input, dropped };
}

type AgentAddResult = (
  | { status: 'added' | 'already_present'; agent_id: string }
  | { status: 'failed' | 'unconfirmed'; agent_id?: string; error: string }
) & { agent: string };

type AgentAddCheck = 'disabled' | 'present' | 'binding';

/** Resolve available local Agents consistently for the directory and save. */
function agentAddCheck(
  agents: typeof import('./agents'),
  agent: import('./agents').AgentSummary,
  bound: ReadonlySet<string>,
): AgentAddCheck {
  if (!agent.enabled) return 'disabled';
  if (bound.has(agent.agent_id) || agents.agentPrioritySource(agent) === 'builtin') return 'present';
  return 'binding';
}

type RosterAgent = import('./agents').AgentSummary;
export type AddableProjectAgent = { agent_id: string; name: string; needsId: boolean };

/** Exact IDs take precedence over names, including names of unavailable Agents. */
function agentReferenceLookup(roster: readonly RosterAgent[]) {
  const ids = new Map(roster.map(agent => [agent.agent_id, agent]));
  const names = new Map<string, RosterAgent[]>();
  for (const agent of roster) {
    const matches = names.get(agent.name);
    if (matches) matches.push(agent);
    else names.set(agent.name, [agent]);
  }
  return (ref: string) => {
    const exact = ids.get(ref);
    return exact ? [exact] : names.get(ref) ?? [];
  };
}

/** Account Agents that `add_agents` would add to this project now, in
 * catalog order. Commander's Agent directory names them so a request for one
 * is not mistaken for an unavailable Agent. */
export async function addableProjectAgents(
  userId: string,
  projectId: string,
): Promise<AddableProjectAgent[]> {
  const project = await projects.getProject(userId, projectId);
  if (!project) return [];
  const agents = await import('./agents');
  const [roster, bindings] = await Promise.all([agents.listAgentSummaries(), projects.getBindings(userId, projectId)]);
  const bound = new Set(bindings.agents);
  const lookup = agentReferenceLookup(roster);
  return roster
    .filter(agent => agentAddCheck(agents, agent, bound) === 'binding')
    .map((agent) => {
      const name = agent.name || agent.agent_id;
      const matches = lookup(name.trim());
      return { agent_id: agent.agent_id, name, needsId: matches.length !== 1 || matches[0] !== agent };
    });
}

async function addExistingAgents(
  userId: string,
  project: projects.Project,
  refs: readonly string[],
  signal?: AbortSignal,
): Promise<AgentAddResult[]> {
  const pid = project.project_id;
  const agents = await import('./agents');
  const roster = await agents.listAgentSummaries();
  const lookup = agentReferenceLookup(roster);
  const initial = await projects.getBindings(userId, pid);
  const bound = new Set(initial.agents);
  const results: AgentAddResult[] = [];
  for (const ref of refs) {
    if (signal?.aborted || getActiveUserId() !== userId) {
      results.push({ agent: ref, status: 'failed', error: signal?.aborted ? 'cancelled' : 'account_changed' });
      continue;
    }
    const matches = lookup(ref);
    if (matches.length !== 1) {
      results.push(!matches.length && bound.has(ref)
        ? { agent: ref, agent_id: ref, status: 'already_present' }
        : { agent: ref, status: 'failed', error: matches.length ? 'agent_ambiguous' : 'agent_not_found' });
      continue;
    }
    const agent = matches[0];
    const identity = { agent: ref, agent_id: agent.agent_id };
    const check = agentAddCheck(agents, agent, bound);
    if (check === 'disabled') {
      results.push({ ...identity, status: 'failed', error: 'agent_disabled' });
      continue;
    }
    if (check === 'present') {
      results.push({ ...identity, status: 'already_present' });
      continue;
    }
    try {
      const saved = await projects.addAgentBinding(userId, pid, agent.agent_id);
      if (saved.ok === false) {
        results.push({ ...identity, status: 'failed', error: saved.error });
        continue;
      }
      bound.add(agent.agent_id);
      results.push({ ...identity, status: 'added' });
    } catch {
      if (await projects.isProjectAgentBound(userId, pid, agent.agent_id)) {
        bound.add(agent.agent_id);
        results.push({ ...identity, status: 'added' });
      } else {
        results.push({ ...identity, status: 'unconfirmed', error: 'binding_unconfirmed' });
      }
    }
  }
  return results;
}

export function createProjectSetupTool(opts: {
  userId: string;
  cid: string;
  /** The project this conversation already belongs to, when it has one. */
  projectId?: string | null;
  /** Host presentation only; the saved identity is never inferred from text. */
  onCreated?: (projectId: string) => void;
}): AgentTool {
  return {
    name: 'project_setup',
    description: `Create or rename a project, set its goal, add existing Agents, or move the current conversation into or out of a project. `
      + 'Conversation moves apply at turn end. Use `todo_tasks` for backlog changes.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...ACTIONS],
          description: 'create: keep task unless archive_current_task=true. rename/set_goal: current project or one created with archive_current_task=true. '
            + 'move_conversation: edit goal/to-dos after the move succeeds at turn end. remove_conversation: leave. add_agents: add without moving.',
        },
        archive_current_task: {
          type: 'boolean', default: false,
          description: 'Create only. Default false, keeping the current task in place. True files an unfiled task and its member Agents at turn end; use only when the user requests it.',
        },
        target_project: {
          type: 'string', minLength: 1, maxLength: 128,
          description: 'Existing project ID or exact name. Required for move_conversation. With add_agents, omit to use the current project. Omit for all other actions.',
        },
        agents: {
          type: 'array', items: { type: 'string', minLength: 1, maxLength: 128 }, minItems: 1, maxItems: MAX_AGENTS,
          description: 'add_agents only. Use existing Agent IDs or exact names, including an array for a single Agent.',
        },
        name: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_PROJECT_NAME_CHARS,
          description: 'Required for create and rename: the project name, in the user\'s language. '
            + 'Create suffixes duplicates; rename rejects them.',
        },
        todos: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: MAX_TODO_CHARS },
          maxItems: MAX_INITIAL_TODOS,
          description: 'create only: the work to open the backlog with, one item per entry. '
            + 'They land in the new project, not the account-wide backlog.',
        },
        instructions: {
          type: 'string',
          description: `create only: user-approved project Rules. `
            + `Limit: ${projects.PROJECT_INSTRUCTIONS_CHAR_LIMIT} UTF-16 units. `
            + 'instructions_saved reports the outcome.',
        },
        goal: {
          type: 'string',
          maxLength: MAX_GOAL_CHARS,
          description: 'create/set_goal: what the project is for, in one to three sentences in the user\'s language, '
            + 'from what the user said or agreed to. Every conversation in the project receives it. '
            + 'Omit when they stated none; set_goal keeps it when omitted and clears it when empty.',
        },
        success_criteria: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: projectGoal.SUCCESS_CRITERION_MAX_CHARS },
          maxItems: projectGoal.SUCCESS_CRITERIA_MAX,
          description: 'create/set_goal: how the user will know the goal is reached, one checkable statement each, '
            + 'only as the user stated or agreed to; omit when they gave none. set_goal replaces the list; [] removes it.',
        },
        status: {
          type: 'string',
          enum: [...projectGoal.GOAL_STATUSES],
          description: 'set_goal only: achieved when the user confirms every criterion (including approval of all required results), '
            + 'confirms the whole goal if none are set, or explicitly agrees to mark it achieved. Your own assessment alone is not enough. active reopens it. Omitted keeps it.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(rawInput, ctx) {
      const fail = (error: string, extra: Record<string, unknown> = {}) =>
        ({ content: JSON.stringify({ ok: false, error, ...extra }), isError: true });
      const { input, dropped } = dropUnreadFiller(rawInput);
      // A destination on create that names an existing project may mean a move,
      // so it gets the action-specific correction before any write. One that
      // names no project cannot select a different destination (models that fill
      // every optional field send the new name or a placeholder): the explicit
      // create proceeds and the receipt names the ignored field.
      if (input && typeof input === 'object' && input.action === 'create' && input.target_project !== undefined) {
        const ref = typeof input.target_project === 'string' ? input.target_project.trim() : '';
        const namesExisting = ref ? await projects.listProjectNameRows(opts.userId)
          .then(rows => rows.some(row => row.project_id === ref || row.name === ref), () => true) : false;
        if (namesExisting) {
          return fail(
            'Omit target_project to create a new project. Set archive_current_task to true only to file this conversation in it. '
            + 'To file this conversation in an existing project, use move_conversation with target_project.',
            { code: 'E_PROJECT_SETUP_TARGET_ON_CREATE', action: 'create', field: 'target_project' },
          );
        }
        delete input.target_project;
        dropped.push('target_project');
      }
      const parsed = schema.safeParse(input);
      if (!parsed.success) {
        return fail(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; '));
      }
      const action = parsed.data.action;
      // Never silently discard an explicit destination and execute a different mutation.
      if (!ACTION_FIELDS[action].includes('target_project') && parsed.data.target_project !== undefined) {
        return fail('target_project is only valid for move_conversation and add_agents');
      }
      if (action !== 'create' && parsed.data.archive_current_task !== undefined) {
        return fail('archive_current_task is only valid for create', { field: 'archive_current_task', action });
      }
      if (action !== 'add_agents' && parsed.data.agents !== undefined) {
        return fail('agents is only valid for add_agents', { field: 'agents', action });
      }
      const unread = ['name', 'todos', 'instructions', 'goal', 'success_criteria', 'status']
        .filter((field) => !ACTION_FIELDS[action].includes(field) && (parsed.data as Record<string, unknown>)[field] !== undefined);
      const ignored = [...dropped, ...unread];
      const goalText = parsed.data.goal?.trim() || '';
      if (action === 'create' && parsed.data.success_criteria?.length && !goalText) {
        return fail('success_criteria needs a goal');
      }

      if (action === 'add_agents') {
        if (!parsed.data.agents) return fail('agents is required for add_agents', { field: 'agents', action });
        if (unread.some(field => field !== 'name')) return fail('add_agents accepts only agents and target_project', { ignored_fields: unread, action });
        if (getActiveUserId() !== opts.userId) return fail('account_changed');
        const current = await filing.conversationProjectId(opts.userId, opts.cid);
        if (current.ok === false && current.error === 'not_found') return fail(current.error);
        let pid = current.ok ? current.projectId : undefined;
        if (parsed.data.target_project) {
          const ref = parsed.data.target_project;
          const matches = (await projects.listProjectNameRows(opts.userId))
            .filter(row => row.project_id === ref || row.name === ref);
          if (matches.length !== 1) return fail(matches.length ? 'project_ambiguous' : 'project_not_found');
          pid = matches[0].project_id;
        }
        if (!pid) return fail('target_project is required outside a project', { field: 'target_project', action });
        const project = await projects.getProject(opts.userId, pid);
        if (!project) return fail('project_not_found');
        if (project.owner_uid !== opts.userId) return fail('forbidden');
        if (unread.includes('name') && parsed.data.name?.trim() !== project.name) {
          return fail('add_agents accepts only agents and target_project', { ignored_fields: unread, action });
        }
        try {
          const results = await addExistingAgents(opts.userId, project, parsed.data.agents, ctx?.signal);
          const successes = results.filter(row => row.status === 'added' || row.status === 'already_present').length;
          const ok = successes === results.length;
          return {
            content: JSON.stringify({
              ok, action, project_id: pid, project_name: project.name,
              status: ok ? 'completed' : successes ? 'partial' : 'failed', results,
              ...(ignored.length ? { ignored_fields: ignored } : {}),
            }),
            ...(successes === 0 ? { isError: true } : {}),
          };
        } catch (error) {
          log.warn('project Agent lookup unavailable', logErrorSummary(error));
          return fail('project_agent_lookup_unavailable');
        }
      }

      if (action === 'set_goal') {
        if (parsed.data.goal === undefined && parsed.data.success_criteria === undefined && parsed.data.status === undefined) {
          return fail('set_goal needs goal, success_criteria or status');
        }
        const scope = await filing.conversationProjectId(opts.userId, opts.cid);
        if (!scope.ok) return fail((scope as { error: string }).error);
        const saved = await projectGoal.saveProjectGoal(opts.userId, scope.projectId, {
          ...(parsed.data.goal !== undefined ? { goal: parsed.data.goal } : {}),
          ...(parsed.data.success_criteria !== undefined ? { success_criteria: parsed.data.success_criteria } : {}),
          ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
        }, 'agent');
        if (!saved.ok) return fail((saved as { error: string }).error);
        const goal = (saved as { goal: projectGoal.ProjectGoal | null }).goal;
        return {
          content: JSON.stringify({
            ok: true, action, project_id: scope.projectId, applies: 'now',
            goal_status: goal ? goal.status : 'none',
            success_criteria_count: goal ? goal.success_criteria.length : 0,
            ...(ignored.length ? { ignored_fields: ignored } : {}),
          }),
        };
      }

      if (action === 'move_conversation') {
        if (!parsed.data.target_project) return fail('target_project is required for move_conversation');
        const result = await filing.moveConversationToExistingProject(opts.userId, opts.cid, parsed.data.target_project);
        if (!result.ok) return fail((result as { error: string }).error);
        return { content: JSON.stringify({
          ok: true, action, project_id: result.project.project_id, project_name: result.project.name,
          applies: result.applies, ...(ignored.length ? { ignored_fields: ignored } : {}),
        }) };
      }

      if (action === 'rename') {
        if (!parsed.data.name) return fail('name is required to rename a project');
        const result = await filing.renameConversationProject(opts.userId, opts.cid, parsed.data.name);
        if (!result.ok) return fail((result as { error: string }).error);
        return {
          content: JSON.stringify({
            ok: true, action, project_id: result.project.project_id,
            project_name: result.project.name, applies: 'now',
            ...(ignored.length ? { ignored_fields: ignored } : {}),
          }),
        };
      }

      if (action === 'remove_conversation') {
        // Undoing moves the same bytes, so it waits for the same boundary the
        // filing does.
        const result = await filing.unfileConversation(opts.userId, opts.cid, { moveNow: false });
        if (!result.ok) {
          return fail((result as { error: string }).error, {
            ...(ignored.length ? { ignored_fields: ignored } : {}),
          });
        }
        log.info(`conversation removal queued uid=${maskId(opts.userId)} cid=${maskId(opts.cid)}`);
        return {
          content: JSON.stringify({
            ok: true,
            action,
            left_project_id: opts.projectId || (result as { conversation: { project_id?: string } }).conversation.project_id || '',
            applies: 'when_this_turn_ends',
            ...(ignored.length ? { ignored_fields: ignored } : {}),
          }),
        };
      }

      if (!parsed.data.name) return fail('name is required to create a project');
      const archive = parsed.data.archive_current_task === true;
      let project: projects.Project;
      let bound: string[] = [];
      let unbound: string[] = [];
      if (archive) {
        // The host relocates at the quiescent boundary after this turn.
        const filed = await filing.fileConversationUnderNewProject(
          opts.userId, opts.cid, parsed.data.name,
          { moveNow: false, uniquifyName: true },
        );
        if (filed.ok === false) return fail(filed.error);
        ({ project, bound, unbound } = filed.result);
      } else {
        const created = await filing.createUniquelyNamedProject(opts.userId, parsed.data.name, true);
        if (created.ok === false) return fail(created.error);
        project = created.project;
        for (const listener of standaloneProjectCreatedListeners) {
          try { listener({ userId: opts.userId, projectId: project.project_id }); } catch { /* the project is already saved */ }
        }
      }

      // Append through the existing locked writer: a rule saved during creation
      // must survive. This ID comes only from the project just created above.
      let instructionsSaved: boolean | undefined;
      let instructionsError: string | undefined;
      if (parsed.data.instructions?.trim()) {
        try {
          const saved = await projects.editProjectInstructions(opts.userId, project.project_id, undefined, parsed.data.instructions);
          instructionsSaved = saved.ok;
          if (saved.ok === false) instructionsError = saved.error;
        } catch (error) {
          instructionsSaved = false;
          instructionsError = 'write_failed';
          log.warn('initial project instructions save failed', logErrorSummary(error));
        }
      }

      // The goal is the project's own record, not its rules: the goal tab shows
      // it and every conversation in the project receives it. A failed save is
      // reported, not retried; the user can still set it in the project.
      let goalSaved: boolean | undefined;
      if (goalText) {
        const saved = await projectGoal.saveProjectGoal(opts.userId, project.project_id, {
          goal: goalText, success_criteria: parsed.data.success_criteria ?? [],
        }, 'agent');
        goalSaved = saved.ok;
        if (!saved.ok) {
          log.warn(`project goal save failed uid=${maskId(opts.userId)} pid=${maskId(project.project_id)} error=${(saved as { error: string }).error}`);
        }
      }

      const created: string[] = [];
      const rejected: string[] = [];
      for (const content of parsed.data.todos ?? []) {
        try {
          const task = await projectTasks.createTask(opts.userId, project.project_id, { content, created_by: 'agent', change_cid: opts.cid });
          if (task.ok) created.push((task as { task: { id: string } }).task.id);
          else rejected.push((task as { error: string }).error);
        } catch (err) {
          log.warn(`initial todo failed uid=${maskId(opts.userId)} pid=${maskId(project.project_id)}`, logErrorSummary(err));
          rejected.push('write_failed');
        }
      }

      if (archive) filing.setPendingConversationFilingTodoCount(opts.userId, opts.cid, project.project_id, created.length);

      try {
        opts.onCreated?.(project.project_id);
      } catch {
        log.warn('project shortcut observer failed', { error_code: 'callback_failed' });
      }
      log.info(`project set up uid=${maskId(opts.userId)} cid=${maskId(opts.cid)} pid=${maskId(project.project_id)}`
        + ` todos=${created.length} rejected=${rejected.length} bound=${bound.length}`);
      return {
        content: JSON.stringify({
          ok: true,
          action,
          project_id: project.project_id,
          // The host may have suffixed a duplicate name, so tell the user what
          // the project is actually called.
          project_name: project.name,
          archive_current_task: archive,
          applies: archive ? 'when_this_turn_ends' : 'now',
          todos_created: created.length,
          ...(rejected.length ? { todos_rejected: rejected } : {}),
          ...(instructionsSaved !== undefined ? { instructions_saved: instructionsSaved } : {}),
          ...(instructionsError ? { instructions_error: instructionsError } : {}),
          ...(goalSaved !== undefined ? { goal_saved: goalSaved } : {}),
          agents_carried_over: bound.length,
          ...(unbound.length ? { agents_not_carried_over: unbound.length } : {}),
          ...(ignored.length ? { ignored_fields: ignored } : {}),
        }),
      };
    },
  };
}
