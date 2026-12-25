/** One host-bound automation executor shared by Commander, named Agents, and CLI. */
import { z } from 'zod';
import type { AgentTool } from '../../core-agent/src/tools/base';
import * as autoTasks from './auto_tasks';
import { projectExists } from './projects';
import { taskSummaryPage } from './task_query';
import { createLogger } from '../logger';
import { logErrorSummary } from '../util/log-redact';
import { limitNameDisplayText, NAME_DISPLAY_MAX_UNITS } from '../util/name-limit';

const log = createLogger('auto-tasks-tool');

const READ_ONLY = { ok: false, error: 'project_read_only',
  message: "Another project's automations are read-only here; changing them requires a conversation in that project." };

const contract = require('../../../bin/auto-tasks-contract.cjs');
const EDIT_FIELDS = ['title', 'content', 'schedule', 'enabled', 'end_condition', 'recipient', 'skill', 'connector', 'attachments', 'project_id'];

function taskView(task: autoTasks.AutoTask) {
  const { device_id: _deviceId, conversation_id: _conversationId, catch_up_since: _catchUpSince, ...view } = task;
  return view;
}

function taskSummary(task: autoTasks.AutoTask) {
  return {
    id: task.id, title: task.title, content_preview: task.content.slice(0, 200), enabled: task.enabled, schedule: task.schedule,
    ...(task.project_id ? { project_id: task.project_id } : {}),
    recipient: task.recipient,
    ...(task.end_condition ? { end_condition: task.end_condition } : {}),
    ...(task.end_condition?.type === 'count' ? { scheduled_run_count: task.scheduled_run_count || 0 } : {}),
    created_at: task.created_at, updated_at: task.updated_at,
    ...(task.last_run_at ? { last_run_at: task.last_run_at } : {}),
    ...(task.run_count ? { run_count: task.run_count } : {}),
    ...(task.last_run ? { last_run_status: task.last_run.status } : {}),
  };
}

export function createAutoTasksTool(opts: {
  userId: string;
  cid?: string;
  projectId?: string | null;
  /** Saved automation id, for the host's click-through offer. Not called for a
   *  delete: there is nothing left to open. */
  onSaved?: (taskId: string, title: string) => void;
  /** Deleted automation id, so the host withdraws an offer staged earlier in
   *  the same turn (a create followed by a delete must not leave a dead link). */
  onDeleted?: (taskId: string) => void;
}): AgentTool {
  const schema = z.object(contract.shape(z, opts.projectId !== undefined)).strict();
  return {
    name: 'auto_tasks',
    description: contract.description,
    inputSchema: contract.inputSchema(z, opts.projectId !== undefined),
    compatibilityInputFields: Object.keys(contract.shape(z, false)),
    async execute(input) {
      const fail = (error: string) => ({ content: JSON.stringify({ ok: false, error }), isError: true });
      const parsed = schema.safeParse(input);
      if (!parsed.success) return fail(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; '));
      const data = parsed.data as Record<string, any>;
      const { action, task_id: taskId } = data;
      const fields = action === 'list' ? ['action', 'project_id', 'offset', 'limit', 'enabled']
        : action === 'create' ? ['action', ...EDIT_FIELDS]
          : action === 'update' ? ['action', 'task_id', ...EDIT_FIELDS] : ['action', 'task_id'];
      const unrelated = Object.keys(data).filter((key) => !fields.includes(key));
      if (unrelated.length) {
        const allowed = fields.filter((key) => key in schema.shape);
        return fail(`Unrelated fields: ${unrelated.join(', ')}. Allowed for ${action}: ${allowed.join(', ')}`);
      }
      if (action !== 'list' && action !== 'create' && !taskId) return fail('task_id is required; list automations to find it');
      if (action === 'create' && (!data.content?.trim() || !data.schedule)) return fail('create requires content and schedule');
      if (action === 'update' && !EDIT_FIELDS.some((key) => data[key] !== undefined)) return fail('update requires at least one changed field');
      const title = data.title?.trim();
      if (title && limitNameDisplayText(title) !== title) {
        return fail(`Shorten the title to at most ${NAME_DISPLAY_MAX_UNITS} display units.`);
      }
      try {
        if (opts.projectId && !await projectExists(opts.userId, opts.projectId)) return fail('project_not_found');
        if (action === 'list') {
          const selected = opts.projectId !== undefined ? opts.projectId : data.project_id;
          const tasks = await autoTasks.listTasks(opts.userId, selected !== undefined ? { projectId: selected } : undefined);
          const summaries = tasks.filter((task) => data.enabled === undefined || task.enabled === data.enabled)
            .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)).map(taskSummary);
          return { content: JSON.stringify({ ok: true, ...taskSummaryPage(summaries, data.offset, data.limit) }) };
        }
        if (action === 'get') {
          const task = await autoTasks.getTask(opts.userId, taskId);
          if (!task || (opts.projectId !== undefined && (task.project_id ?? null) !== opts.projectId)) return fail('task_not_found');
          return { content: JSON.stringify({ ok: true, task: taskView(task) }) };
        }
        const updates = Object.fromEntries(EDIT_FIELDS.filter((key) => data[key] !== undefined).map((key) => [key, data[key]]));
        // Commander outside a project (no bound scope) reads every project's
        // automations but changes only global ones and a project it created
        // for this conversation this turn (plan §6, second phase R3).
        const current = action === 'create' || opts.projectId !== undefined
          ? null : await autoTasks.getTask(opts.userId, taskId);
        if (opts.projectId === undefined) {
          const { pendingCreatedProjectId } = await import('./conversation_filing');
          const createdHere = opts.cid ? pendingCreatedProjectId(opts.userId, opts.cid) : undefined;
          const writable = (project: string | null | undefined) => !project || project === createdHere;
          // A target project that does not exist keeps storage's own not-found answer.
          const target = updates.project_id as string | null | undefined;
          const targetReadOnly = !writable(target) && await projectExists(opts.userId, target!);
          if (!writable(current?.project_id) || targetReadOnly) {
            return { content: JSON.stringify(READ_ONLY), isError: true };
          }
        }
        const result = await autoTasks.applyAutoTaskMutation(opts.userId, {
          action, taskId, updates,
        }, {
          sourceAttachmentCid: opts.cid, projectId: opts.projectId,
          ...(opts.projectId === undefined && action !== 'create'
            ? { expectedSourceProjectId: current?.project_id ?? null } : {}),
          // A task created here runs here.
          ...(opts.cid ? { conversationId: opts.cid } : {}),
        });
        if (!result.ok && result.error && !/^[a-z][a-z0-9_]*$/.test(result.error)) return fail('automation operation failed');
        if (result.ok && result.taskId && result.kind !== 'deleted') {
          try { opts.onSaved?.(result.taskId, result.task?.title || result.title || ''); } catch { /* navigation is an offer, never a failure */ }
        }
        if (result.ok && result.taskId && result.kind === 'deleted') {
          try { opts.onDeleted?.(result.taskId); } catch { /* withdrawing an offer never fails the delete */ }
        }
        return { content: JSON.stringify({ ...result, ...(result.task ? { task: taskView(result.task) } : {}) }), isError: !result.ok };
      } catch (err) {
        log.warn('automation tool operation failed', { error: logErrorSummary(err) });
        return fail('automation operation failed');
      }
    },
  };
}
