/** Host-bound backlog operations shared by the in-process runtime and CLI bridge. */
import * as projectTasks from './project_tasks';
import type { ProjectTaskNoteInput, ProjectTaskView, ProjectTasksToolHandler } from '../../core-agent/src/tools/project-tasks-tool';
import { backlogExecutionSnapshot, type BacklogRunIdentity } from './group_chat/task_board';
import { taskSummaryPage } from './task_query';
import { getActiveUserId } from './users';
import { isCommanderTaskOwner } from './project_task_record';
import { getToolCatalogEntry, isLoadableToolGroup } from '../model/core-agent/tool-catalog';

// The scheduler resolves deleted prerequisites and blocks unreadable ones.
function dependencyCheckText(satisfied: boolean): string {
  return satisfied
    ? "Satisfied. All existing prerequisites are done, including any required reviews. This task's own requirements still apply."
    : 'Blocked. At least one prerequisite is unfinished or unavailable.';
}


const PROJECT_SETUP_GROUP = (getToolCatalogEntry('project_setup')?.loadGroups || []).find(isLoadableToolGroup);
const ADD_AGENT_PATH = 'Commander adds an existing Agent to this Project with project_setup action add_agents'
  + (PROJECT_SETUP_GROUP ? ` (if project_setup is not active, call tool_load with group "${PROJECT_SETUP_GROUP}" first)` : '')
  + '.';
const OWNER_NOT_ADDED_HINT = 'This Agent is not added to this Project. ' + ADD_AGENT_PATH;

export function createProjectTasksHandler(
  uid: string, pid: string, cid: string, agentDisplayNameById: ReadonlyMap<string, string>,
  execution: BacklogRunIdentity = {},
  files: { sourceProjectId?: string; workingDir?: string } = {},
  onSaved?: (taskId: string, projectId: string, content: string) => void,
  // A successful delete withdraws any offer staged for that task this turn.
  onDeleted?: (taskId: string, projectId: string) => void,
  // Aborts once the caller stopped waiting; a later write would contradict the
  // failure it already reported and invite a duplicate retry.
  signal?: AbortSignal,
  scopeGuard?: () => void,
): ProjectTasksToolHandler {
  const showDependencies = !!pid && execution.actorId === 'commander';
  const requiresReview = (taskId: string) => execution.automaticTodoTarget?.project_id === pid
    && execution.automaticTodoTarget.task_id === taskId;
  const reviewRequired = {
    ok: false as const,
    error: 'automatic_todo_review_required',
    hint: 'Submit this to-do for review. A user can mark it complete once the automatic run ends.',
  };
  const beforeWrite = () => {
    if (signal?.aborted) throw new Error('E_BRIDGE_CALL_CANCELLED: the caller stopped waiting for this task operation');
    scopeGuard?.();
  };
  // Include the same dependency verdict on the saved task used for closeout.
  const toView = async (task: projectTasks.ProjectTask): Promise<ProjectTaskView> => {
    const view: ProjectTaskView = {
      ...projectTasks.taskView(task),
      ...(backlogExecutionSnapshot(uid, pid, cid, execution).get(task.id)
        || { is_running: null, is_current_run: false }),
    };
    if (showDependencies && task.depends_on?.length) {
      const satisfied = projectTasks.createTaskDependencyCheck(uid, pid, []);
      view.dependency_check = dependencyCheckText(await satisfied(task));
    }
    return view;
  };
  const savedView = (task: projectTasks.ProjectTask) => {
    try { onSaved?.(task.id, pid, task.content); } catch { /* A navigation offer cannot fail a saved operation. */ }
    return toView(task);
  };
  // Same normalization as the group-chat dispatch-target resolver
  // (bus.ts::resolveDispatchTarget): lowercase + strip whitespace, name
  // first, raw bound agent_id as fallback. Populating `owner_agent_id`
  // keeps ownership stable across agent rename.
  const normalizeOwnerKey = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  const isAccountAgentOutsideProject = async (key: string): Promise<boolean> => {
    if (!pid || getActiveUserId() !== uid) return false;
    try {
      const { listAgentSummaries } = await import('./agents');
      const available = (await listAgentSummaries()).filter((agent) => agent.enabled !== false);
      return getActiveUserId() === uid && available.some((agent) =>
        normalizeOwnerKey(agent.agent_id) === key || normalizeOwnerKey(agent.name || '') === key);
    } catch { return false; /* The refusal stands without the hint. */ }
  };
  const resolveTaskOwner = async (
    ownerRaw: string,
  ): Promise<{ fields?: { owner_agent: string; owner_agent_id: string }; error?: string; hint?: string }> => {
    // Commander is a reserved actor, not a roster entry. Use the store's
    // identity rule while retaining the active-account boundary.
    if (isCommanderTaskOwner({ owner_agent: ownerRaw })) {
      return getActiveUserId() === uid
        ? { fields: { owner_agent: 'Commander', owner_agent_id: 'commander' } }
        : { error: 'account_changed' };
    }
    if (!pid) {
      // Global owners come from this account's enabled registry, just as in
      // the backlog store. Project handlers keep their bound-agent scope.
      if (getActiveUserId() !== uid) return { error: 'owner_not_bound' };
      const { listAgentSummaries } = await import('./agents');
      const available = (await listAgentSummaries()).filter((agent) => agent.enabled !== false);
      if (getActiveUserId() !== uid) return { error: 'owner_not_bound' };
      const key = normalizeOwnerKey(ownerRaw);
      const owner = available.find((agent) => agent.agent_id === ownerRaw
        || normalizeOwnerKey(agent.name) === key);
      return owner
        ? { fields: { owner_agent: owner.name, owner_agent_id: owner.agent_id } }
        : { error: `unknown owner "${ownerRaw}" — no matching enabled agent in this account` };
    }
    const { availableProjectAgentIds } = await import('./projects');
    let bound: string[];
    const names = new Map(agentDisplayNameById);
    if (pid) bound = await availableProjectAgentIds(uid, pid);
    else {
      const { getActiveUserId } = await import('./users');
      if (getActiveUserId() !== uid) return { error: 'account_changed' };
      const { listAgentSummaries } = await import('./agents');
      const available = (await listAgentSummaries()).filter(agent => agent.enabled !== false);
      if (getActiveUserId() !== uid) return { error: 'account_changed' };
      bound = available.map(agent => agent.agent_id);
      for (const agent of available) names.set(agent.agent_id, agent.name || agent.agent_id);
    }
    const key = normalizeOwnerKey(ownerRaw);
    const match = bound.find((id) => {
      const name = names.get(id) || '';
      return id === ownerRaw || (!!name && normalizeOwnerKey(name) === key);
    });
    if (!match) {
      const validOwners = bound.map((id) => names.get(id) || id);
      const error = validOwners.length
        ? `unknown owner "${ownerRaw}" — available agent display names in this scope: ${validOwners.join(', ')}`
        : `unknown owner "${ownerRaw}" — this scope has no available agents to own tasks`;
      // Failure path only: one registry read distinguishes "not added here"
      // from a misspelled name, so only a real Agent gets the add path. The
      // fact leads: in a live rerun "unknown owner" plus a long list read as
      // "no such Agent" and the trailing hint was not followed.
      if (await isAccountAgentOutsideProject(key)) {
        return {
          error: `owner "${ownerRaw}" is an existing Agent that is not added to this Project yet. Add it first, then retry: `
            + ADD_AGENT_PATH + (validOwners.length ? ` Agents available here now: ${validOwners.join(', ')}` : ''),
          hint: OWNER_NOT_ADDED_HINT,
        };
      }
      return { error };
    }
    return {
      fields: { owner_agent: names.get(match) || ownerRaw, owner_agent_id: match },
    };
  };
  return {
    delete: async (taskId) => {
      if (getActiveUserId() !== uid) return { ok: false, error: 'account_changed' };
      beforeWrite();
      const task = await projectTasks.getTask(uid, pid, taskId);
      beforeWrite();
      if (!task) return { ok: false, error: 'task_not_found' };
      const result = await projectTasks.deleteTask(uid, pid, taskId, { beforeWrite });
      if (!result.ok) return result;
      try { onDeleted?.(taskId, pid); } catch { /* withdrawing an offer never fails the delete */ }
      return { ok: true, task_id: taskId, deleted: true };
    },
    addAttachment: async (taskId, sourcePath) => {
      const { addTaskAttachmentFromPath } = await import('./project_task_attachment_tool');
      beforeWrite();
      const result = await addTaskAttachmentFromPath(uid, pid, cid, taskId, sourcePath, { ...files, beforeWrite });
      return result.ok ? { ok: true, task: await savedView(result.task) } : result;
    },
    list: async (query = {}) => {
      const tasks = await projectTasks.listTasks(uid, pid);
      const executions = backlogExecutionSnapshot(uid, pid, cid, execution);
      const summaries: ProjectTaskView[] = tasks.filter((task) => query.status === undefined || task.status === query.status).map((task) => {
        const summary = projectTasks.taskView(task);
        return { ...summary, ...(executions.get(task.id) || { is_running: null, is_current_run: false }) };
      });
      const { offset = 0, limit = 20 } = query;
      if (showDependencies) {
        // Check only page candidates, against the unfiltered backlog. Include the
        // extra field before applying the serialized page size limit.
        const satisfied = projectTasks.createTaskDependencyCheck(uid, pid, tasks);
        for (const item of summaries.slice(offset, offset + limit)) {
          if (item.depends_on?.length) item.dependency_check = dependencyCheckText(await satisfied(item));
        }
      }
      return {
        ok: true,
        ...taskSummaryPage(summaries, offset, limit),
        progress: projectTasks.computeProgress(tasks),
      };
    },
    get: async (taskId) => {
      const task = await projectTasks.getTask(uid, pid, taskId);
      return task ? { ok: true, task: await toView(task) } : { ok: false, error: 'task_not_found' };
    },
    create: async (input: projectTasks.TaskContentInput & { owner?: string; status?: projectTasks.TaskStatus; due_at?: string; depends_on?: string[] }) => {
      let ownerFields: { owner_agent?: string; owner_agent_id?: string } = {};
      if (input.owner && input.owner.trim()) {
        const resolved = await resolveTaskOwner(input.owner.trim());
        if (resolved.error) {

          return { ok: false, error: resolved.error, ...(resolved.hint ? { hint: resolved.hint } : {}) };
        }
        ownerFields = resolved.fields;
      }
      let dependsOn: string[] | undefined;
      if (input.depends_on !== undefined) {
        const deps = await projectTasks.validateDependencies(uid, pid, undefined, input.depends_on);
        if (deps.ok === false) {

          return { ok: false, error: deps.error };
        }
        dependsOn = deps.ids;
      }
      beforeWrite();
      const r = await projectTasks.createTask(uid, pid, {
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...ownerFields,
        ...(input.due_at !== undefined ? { due_at: input.due_at } : {}),
        ...(dependsOn !== undefined ? { depends_on: dependsOn } : {}),
        created_by: 'agent',
        ...(cid ? { change_cid: cid } : {}),
      }, { beforeWrite });
      if (!r.ok) {
        const error = (r as { error: string }).error;
        return { ok: false, error, ...(error === 'owner_not_bound' ? { hint: OWNER_NOT_ADDED_HINT } : {}) };
      }
      return { ok: true, task: await savedView(r.task), alreadyExists: r.alreadyExists };
    },
    update: async (taskId: string, patch: projectTasks.TaskContentInput & ProjectTaskNoteInput & { status?: projectTasks.TaskStatus; owner?: string; due_at?: string; depends_on?: string[] }) => {
      if (patch.status === 'done' && requiresReview(taskId)) return reviewRequired;
      const current = await projectTasks.getTask(uid, pid, taskId);
      if (!current) return { ok: false, error: 'task_not_found' };
      let ownerPatch: { owner_agent?: string; owner_agent_id?: string } = {};
      if (patch.owner !== undefined) {
        if (patch.owner.trim()) {
          const resolved = await resolveTaskOwner(patch.owner.trim());
          if (resolved.error) {

            return { ok: false, error: resolved.error, ...(resolved.hint ? { hint: resolved.hint } : {}) };
          }
          ownerPatch = resolved.fields;
        } else {
          // Empty owner clears both fields (store deletes on empty name).
          ownerPatch = { owner_agent: '' };
        }
      }
      const r = await projectTasks.updateTaskFromTool(uid, pid, taskId, {
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...ownerPatch,
        // An empty string clears, like `owner`.
        ...(patch.due_at !== undefined ? { due_at: patch.due_at === '' ? null : patch.due_at } : {}),
        ...(patch.depends_on !== undefined ? { depends_on: patch.depends_on } : {}),
        ...(patch.note !== undefined ? { note: patch.note } : {}),
        ...(patch.note_kind !== undefined ? { note_kind: patch.note_kind } : {}),
        ...(cid ? { change_cid: cid } : {}),
      }, beforeWrite);
      return r.ok === true ? { ok: true, task: await savedView(r.task) } : {
        ok: false,
        error: r.error === 'content_required_for_update'
          ? 'This task uses content; title/detail updates are not supported. The content field requires the complete replacement.'
          : r.error,
        ...(r.error === 'owner_not_bound' ? { hint: OWNER_NOT_ADDED_HINT } : {}),
      };
    },
    complete: async (taskId: string, extras: ProjectTaskNoteInput = {}) => {
      if (requiresReview(taskId)) return reviewRequired;
      beforeWrite();
      const r = await projectTasks.updateTask(uid, pid, taskId, {
        status: 'done',
        ...extras,
        ...(cid ? { change_cid: cid } : {}),
      }, { beforeWrite });
      return r.ok ? { ok: true, task: await savedView(r.task) } : { ok: false, error: (r as { error: string }).error };
    },
  };
}
