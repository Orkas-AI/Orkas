/**
 * Project driver loop — live runner (Phase-3 slice 2).
 *
 * The decision + storage layer is `project_driver.ts` (pure, unit-tested). This
 * module is the side-effecting half: it fires an advance (create a scoped
 * conversation + send the seed, reusing the single group-chat dispatch path like
 * auto_tasks) and runs the periodic tick that gates the global backlog and every
 * project through the pure `decideAdvance` guardrails.
 *
 * Safety: nothing advances unless its backlog has opted in (driver config
 * enabled), which defaults off. The tick reads each tiny config first and exits
 * early when disabled, so a poll over many projects stays cheap. The
 * advance itself is bounded by decideAdvance (skip-if-running, cooldown, daily
 * cap, actionable-only). One advance = one conversation working ONE task, so the
 * loop's cadence and cost stay under the guardrails, not the model's discretion.
 */

import { buildHostTurnLanguageDirective, t as translate } from '../i18n';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { resolveLanguageForUser } from './config';
import { createLogger } from '../logger';
import { logErrorSummary, logPathRef, maskId } from '../util/log-redact';
import { projectTaskAttachmentsDir, userTaskAttachmentsDir, userCloudRoot } from '../paths';
import { chatAttachmentDirForConversation } from '../util/project-layout';
import { copyConversationAttachment, copyConversationAttachments } from '../util/copy-conversation-attachment';
import { isPathAllowed } from '../util/path-sandbox';
import { getActiveUserId, hasActiveUser } from './users';
import * as chats from './chats';
import * as groupChat from './group_chat';
import { readState } from './group_chat/state';
import { busIsQuiescent } from './group_chat';
import * as projects from './projects';
import * as agents from './agents';
import * as projectTasks from './project_tasks';
import type { ProjectTask } from './project_tasks';
import { isCommanderTaskOwner, sanitiseTaskAttachmentName, type TaskRunExpectation } from './project_task_record';
import * as driver from './project_driver';

const log = createLogger('project-driver-runner');

// Poll cadence. Advances are further gated by decideAdvance (cooldown, daily
// cap, skip-if-running), so this only sets how often we CHECK, not how often we
// advance.
const DRIVER_TICK_MS = 60 * 1000;

// Status alone cannot claim an progress retry: its before/after state is
// identical. Share a dispatch guard across manual starts and auto-advance until
// enqueue/rollback finishes; a later explicit retry remains allowed.
const _dispatchingTasks = new Set<string>();
// Two manual starts can share an original conversation. Reserve its floor
// through enqueue so a second start cannot change the first one's recipient.
const _preparingTodoConversations = new Set<string>();

type TaskOwner = { agentId: string | null; fallback: boolean };

async function _resolveTaskOwner(uid: string, pid: string, task: ProjectTask, reused = false,
  automatic = false): Promise<TaskOwner | false> {
  const ownerName = String(task.owner_agent || '').trim();
  try {
    if (!task.owner_agent_id && !ownerName) {
      // A new conversation defaults to Commander. An existing conversation
      // may still target the Agent that executed the to-do before it was edited.
      if (!reused) return { agentId: null, fallback: false };
      if (getActiveUserId() !== uid) return false;
      return { agentId: 'commander', fallback: false };
    }
    if (getActiveUserId() !== uid) return false;
    if (isCommanderTaskOwner(task)) {
      if (getActiveUserId() !== uid) return false;
      return { agentId: 'commander', fallback: false };
    }
    const available = pid ? new Set(await projects.availableProjectAgentIds(uid, pid)) : null;
    const summaries = await agents.listAgentSummaries();
    const scoped = summaries.filter((a) => (
      (!available || available.has(a.agent_id))
      && (task.owner_agent_id ? a.agent_id === task.owner_agent_id : !!pid && a.name === ownerName)
    ));
    const candidates = scoped.filter(a => a.enabled !== false);
    // Legacy project tasks may have only a display name. Resolve an enabled
    // owner as before; only a unique disabled match permits the automatic fallback.
    const agent = candidates.length === 1 ? candidates[0] : undefined;
    if (getActiveUserId() !== uid) return false;
    if (automatic && candidates.length === 0 && scoped.length === 1 && scoped[0].enabled === false) {
      return { agentId: 'commander', fallback: true };
    }
    if (!agent) return false;
    return { agentId: agent.agent_id, fallback: false };
  } catch {
    // Selection precedes the status write. A lookup failure must not roll back
    // a status transition made by another caller while this lookup was pending.
    log.warn('task owner selection failed');
    return false;
  }
}

async function _applyTaskOwner(uid: string, cid: string, owner: TaskOwner): Promise<boolean | 'commander_fallback'> {
  if (!owner.agentId) return true;
  try {
    if (getActiveUserId() !== uid || !(await groupChat.setFloor(uid, cid, owner.agentId)).ok) return false;
    return owner.fallback ? 'commander_fallback' : true;
  } catch {
    log.warn('task owner selection failed');
    return false;
  }
}

function _dependenciesReady(uid: string, pid: string, task: ProjectTask): Promise<boolean> {
  return projectTasks.createTaskDependencyCheck(uid, pid, [])(task);
}

async function _prepareRunStatus(
  uid: string, pid: string, task: ProjectTask, expectedRun: TaskRunExpectation,
): Promise<'prepared' | 'dependencies_open' | 'status_update_failed'> {
  if (task.depends_on?.length && !await _dependenciesReady(uid, pid, task)) return 'dependencies_open';
  // Claim the prepared start only if the selected owner and inputs are current.
  const updated = await projectTasks.updateTask(uid, pid, task.id,
    // Review work remains at its current stage until the executor starts work
    // and updates it. The host checks the snapshot without deciding progress.
    task.status === 'review' ? {} : { status: 'progress' }, {
      expectedStatus: task.status,
      expectedOwner: { owner_agent_id: task.owner_agent_id, owner_agent: task.owner_agent },
      expectedRun,
    });
  if (!updated.ok) return 'status_update_failed';
  // A prerequisite may reopen while the status write holds or waits for its lock.
  if (task.depends_on?.length && !await _dependenciesReady(uid, pid, task)) {
    await _restoreUnsentStatus(uid, pid, task.id, task.status);
    return 'dependencies_open';
  }
  return 'prepared';
}

async function _restoreUnsentStatus(
  uid: string, pid: string, tid: string, previous: ProjectTask['status'],
): Promise<void> {
  // The host never changed a review task's status, so it owns no rollback of
  // that status. In particular, preserve any newer executor decision.
  if (previous === 'review') return;
  try {
    const restored = await projectTasks.updateTask(uid, pid, tid,
      { status: previous }, { expectedStatus: 'progress' });
    if (restored.ok === false && restored.error !== 'status_conflict' && restored.error !== 'task_not_found') {
      log.warn('run status rollback rejected', { uid: maskId(uid), pid: maskId(pid), tid: maskId(tid), error: logErrorSummary(restored.error) });
    }
  } catch (err) {
    log.warn('run status rollback failed', { uid: maskId(uid), pid: maskId(pid), tid: maskId(tid), error: logErrorSummary(err) });
  }
}

async function _associateTaskConversation(uid: string, pid: string, tid: string, cid: string, messageId?: string): Promise<void> {
  try {
    if (messageId) {
      const { associateBacklogTask } = await import('./group_chat/task_board');
      await associateBacklogTask(uid, cid, pid, tid, { sourceMessageId: messageId });
    }
  } catch (err) {
    // The run was already enqueued successfully, so never report a false start
    // failure or delete its live conversation.
    log.error('task conversation association failed', { uid: maskId(uid), pid: maskId(pid), tid: maskId(tid), error: logErrorSummary(err) });
  }
  await projectTasks.recordTaskExecution(uid, pid, tid, cid);
}

// An assigned task is advanced by its owner, which executes rather than relays:
// it holds todo_tasks itself, so it reconciles the status and hears that in the
// project's language. An unassigned project task keeps Commander orchestration;
// a global task has no Commander at all.
function _advanceSeedText(task: ProjectTask, pid: string, commanderFallback = false): string {
  if (commanderFallback) {
    // Use the existing Commander workflow for this run only. Keep the saved
    // assignment intact, including the original owner used by the claim guard.
    return _runSeedText({ ...task, owner_agent: undefined, owner_agent_id: undefined }, pid)
      + ' The designated Agent is disabled; Commander is handling this run instead.'
      + ' This run was started by auto-advance; after updating the status, stop so the next backlog item can be selected.';
  }
  const owned = !!task.owner_agent_id || !!String(task.owner_agent || '').trim();
  if (!pid || owned) {
    const ownerKey = 'project.driver.advance_seed_owner';
    const ownerNote = translate(ownerKey);
    return _runSeedText(task, pid)
      + (owned
        ? ' ' + (ownerNote === ownerKey
          ? "You are this task's assigned owner: do the work yourself rather than handing it off, and verify the result."
          : ownerNote)
        : '')
      + ' This run was started by auto-advance; after updating the status, stop so the next backlog item can be selected.';
  }
  const key = 'project.driver.advance_seed';
  const fallback = `Auto-advance: advance the project task "${task.content}" now — it is already marked `
    + 'progress. Dispatch it to its owner agent (or the right agent if unassigned), oversee the work, '
    + 'and verify the result. If and only if the work is fully complete and verified, update this exact '
    + 'task to review with todo_tasks. If the work is incomplete, interrupted, or fails, do not '
    + 'change its status; it must remain progress. During this run, never set it to blocked or done. '
    + 'Then stop; the auto-advance loop continues with the next task on its own.';
  const localized = translate(key, { title: task.content });
  return localized === key ? fallback : localized;
}

/** Hand the advanced conversation a window so its task browser has an owner.
 *
 *  `advance` and `runTaskNow` both create the conversation they are about to
 *  run, so no renderer send has bound it. Without a binding every task-browser
 *  call fails and a backlog task that needs to read a page cannot run at all.
 *  The bind deliberately does not claim foreground — a driven task must not
 *  take the view away from whatever the user is doing. Best-effort: a run with
 *  no window still proceeds, it just has no browser. */
async function _bindTaskBrowserWindow(uid: string, cid: string, taskId: string, phase: string): Promise<void> {
  try {
    const webAssist = await import('./web_assist');
    if (!webAssist.bindHostStartedWebAssistConversation(uid, cid)) {
      log.info(`${phase} browser unbound (no window) uid=${maskId(uid)} cid=${maskId(cid)} task=${maskId(taskId)}`);
    }
  } catch (e) {
    log.warn(`${phase} browser bind failed uid=${maskId(uid)} cid=${maskId(cid)} task=${maskId(taskId)}`, { error: logErrorSummary(e) });
  }
}

function _taskAttachmentSource(uid: string, pid: string, tid: string): string {
  return pid ? projectTaskAttachmentsDir(uid, pid, tid) : userTaskAttachmentsDir(uid, tid);
}

/** Same-name replacements need not advance task metadata. Check the
 * exact referenced files, not a directory scan or a second content hash. */
async function _captureRunExpectation(uid: string, pid: string, task: ProjectTask): Promise<TaskRunExpectation> {
  const selected = { ...task, attachments: task.attachments?.slice(), depends_on: task.depends_on?.slice() };
  const names = (selected.attachments || []).filter(name => name && sanitiseTaskAttachmentName(name) === name);
  if (!names.length) return { task: selected };
  const dir = _taskAttachmentSource(uid, pid, task.id);
  const cloudRoot = userCloudRoot(uid);
  if (!isPathAllowed(dir, [cloudRoot])) {
    return { task: selected, verifyAttachments: async () => !isPathAllowed(dir, [cloudRoot]) };
  }
  const readVersion = async (name: string) => {
    try {
      const stat = await fs.lstat(path.join(dir, name));
      return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs].join(':') : null;
    } catch { return null; } // Manual processing may use the existing unavailable-file path.
  };
  const versions = new Map<string, string | null>();
  for (const name of names) versions.set(name, await readVersion(name));
  return { task: selected, verifyAttachments: async () => {
    if (!isPathAllowed(dir, [cloudRoot])) return false;
    for (const [name, version] of versions) if (await readVersion(name) !== version) return false;
    return true;
  } };
}

async function _hasLocalTaskAttachments(uid: string, pid: string, task: ProjectTask): Promise<boolean> {
  try {
    for (const name of task.attachments || []) {
      if (!await projectTasks.resolveTaskAttachmentPath(uid, pid, task.id, name)) return false;
    }
    return true;
  } catch (err) {
    log.warn('automatic to-do attachment check failed', { error: logErrorSummary(err) });
    return false;
  }
}

/** Manual starts carry available files and report the remainder for this run. */
async function _copyTaskAttachments(uid: string, pid: string, task: ProjectTask, cid: string) {
  const want = (task.attachments || []).filter(name => name && sanitiseTaskAttachmentName(name) === name);
  const unavailable: string[] = [];
  const copied: string[] = [];
  if (!want.length) return { copied, unavailable };
  const srcDir = _taskAttachmentSource(uid, pid, task.id);
  const cloudRoot = userCloudRoot(uid);
  if (!isPathAllowed(srcDir, [cloudRoot])) return { copied, unavailable: want };
  const destDir = chatAttachmentDirForConversation(uid, cid, pid || null);
  for (const name of want) {
    try {
      const savedName = await copyConversationAttachment(srcDir, destDir, cloudRoot, name);
      if (savedName) {
        copied.push(savedName);
        continue;
      }
    }
    catch (err) { log.warn(`attachment copy uid=${maskId(uid)} pid=${maskId(pid)} task=${maskId(task.id)} cid=${maskId(cid)}`, { file: logPathRef(name), error: logErrorSummary(err) }); }
    unavailable.push(name);
  }
  return { copied, unavailable };
}

type AdvanceResult = { ok: boolean; cid?: string; conversation?: unknown; error?: 'attachments_unavailable' | 'dependencies_open' };

/** Fire one advance: a fresh project conversation seeded to advance a single
 *  backlog task. Mirrors auto_tasks `_fireTask` (createConversation → send;
 *  roll back the empty conversation on send failure). Returns the new cid so the
 *  caller can lease it; ok:false on any failure. */
export async function advance(uid: string, pid: string, task: ProjectTask): Promise<AdvanceResult> {
  if (!driver.runsOnCurrentDevice(await driver.readConfig(uid, pid))) return { ok: false };
  if (!await _hasLocalTaskAttachments(uid, pid, task)) return { ok: false, error: 'attachments_unavailable' };
  const expectedRun = await _captureRunExpectation(uid, pid, task).catch(err => {
    log.warn('automatic to-do attachment state unavailable', { error: logErrorSummary(err) });
    return null;
  });
  if (!expectedRun) return { ok: false, error: 'attachments_unavailable' };
  // Resolve the owner before leaving a new conversation behind.
  const owner = await _resolveTaskOwner(uid, pid, task, false, true);
  if (!owner) return { ok: false };
  const dispatchKey = `${uid}\u0000${pid}\u0000${task.id}`;
  const ownsDispatch = !_dispatchingTasks.has(dispatchKey);
  if (ownsDispatch) _dispatchingTasks.add(dispatchKey);
  let cid = '';
  let conversation: unknown;
  try {
    const conv = await chats.createConversation(uid, {
      kind: 'normal',
      title: task.content,
      ...(pid ? { projectId: pid } : {}),
    });
    cid = conv.conversation_id;
    conversation = conv;
  } catch (err) {
    if (ownsDispatch) _dispatchingTasks.delete(dispatchKey);
    log.error('advance conv-create failed', { uid: maskId(uid), pid: maskId(pid), error: logErrorSummary(err) });
    return { ok: false };
  }
  const rollback = async (): Promise<void> => {
    try { await chats.deleteConversation(uid, cid, pid || null); }
    catch (e) { log.warn('advance rollback failed', { uid: maskId(uid), pid: maskId(pid), cid: maskId(cid), error: logErrorSummary(e) }); }
  };
  if (!ownsDispatch) {
    await rollback();
    return { ok: false };
  }
  let prepared = false;
  try {
    const selection = await _applyTaskOwner(uid, cid, owner);
    if (!selection) {
      await rollback();
      return { ok: false };
    }
    const attachments = task.attachments?.length
      ? await copyConversationAttachments(_taskAttachmentSource(uid, pid, task.id),
        chatAttachmentDirForConversation(uid, cid, pid || null), userCloudRoot(uid), task.attachments)
      : [];
    await _bindTaskBrowserWindow(uid, cid, task.id, 'advance');
    const start = await _prepareRunStatus(uid, pid, task, expectedRun);
    if (start !== 'prepared') {
      await rollback();
      if (start === 'dependencies_open') return { ok: false, error: start };
      log.warn(`advance status update rejected uid=${maskId(uid)} pid=${maskId(pid)} task=${maskId(task.id)}`);
      return { ok: false };
    }
    prepared = true;
    // Preparation and the status write yield. A synced disable or device
    // change during those awaits must stop this unsent automatic run.
    if (!driver.runsOnCurrentDevice(await driver.readConfig(uid, pid))) {
      await _restoreUnsentStatus(uid, pid, task.id, task.status);
      await rollback();
      return { ok: false };
    }
    const res = await groupChat.send({
      userId: uid,
      cid,
      text: task.content,
      title_text: task.content,
      model_text: _advanceSeedText(task, pid, selection === 'commander_fallback') + '\n\n' + buildHostTurnLanguageDirective(resolveLanguageForUser(uid)),
      ...(attachments.length ? { attachments } : {}),
      // Its reply may have no reader: the turn neither reports the project's
      // news nor counts as the user having seen it. Attribution is unchanged.
      host_todo_run: true,
      automatic_todo: true,
      automaticTodoTarget: { project_id: pid, task_id: task.id },
      ...(!task.origin_cid ? { confirm_todo_admission: true } : {}),
    });
    if (!res.ok) {
      log.warn('advance send failed', { uid: maskId(uid), pid: maskId(pid), cid: maskId(cid), error: logErrorSummary(res.error || 'unknown') });
      await _restoreUnsentStatus(uid, pid, task.id, task.status);
      await rollback();
      return { ok: false };
    }
    if (!res.todo_admission_unverified) await _associateTaskConversation(uid, pid, task.id, cid, res.msg?.id);
    log.info('advanced', { uid: maskId(uid), pid: maskId(pid), cid: maskId(cid), task: maskId(task.id) });
    return { ok: true, cid, conversation };
  } catch (err) {
    if (prepared) await _restoreUnsentStatus(uid, pid, task.id, task.status);
    await rollback();
    if (!prepared && !await _hasLocalTaskAttachments(uid, pid, task)) {
      return { ok: false, error: 'attachments_unavailable' };
    }
    log.error(`advance send threw uid=${maskId(uid)} pid=${maskId(pid)} cid=${maskId(cid)}`, { error: logErrorSummary(err) });
    return { ok: false };
  } finally {
    _dispatchingTasks.delete(dispatchKey);
  }
}

/** Seed for a single-task run. The selected Agent executes and verifies assigned
 *  work; unassigned project work uses Commander orchestration. Global work
 *  uses the synthetic global selector exposed by the unbound todo_tasks tool.
 *  This is private model text; the visible chat bubble contains the complete task content. */
function _runSeedText(task: ProjectTask, pid: string): string {
  const assigned = !!task.owner_agent_id || !!String(task.owner_agent || '').trim();
  const review = task.status === 'review';
  const target = review ? 'done' : 'review';
  const start = review
    ? 'It is currently review. The user requested processing this task through verified completion. '
      + `When work starts, mark it progress with todo_tasks${pid ? '' : ' using project "__global__"'}. `
    : 'It is being marked progress. ';
  const finish = review
    ? 'During this run, never set it to blocked. Then stop.'
    : 'During this run, never set it to blocked or done. '
      + 'Only a later explicit user instruction or manual action may set it to done. Then stop.';
  const text = pid
    ? `Execute project task ${task.id} now: "${task.content}". ${start}`
      + (assigned ? 'Complete and verify the work. '
        : 'Act as the project Commander: choose and dispatch the right Agent, wait for its result, and verify the deliverable. ')
      + 'If and only if the work is fully complete and verified, '
      + `update this exact task to ${target} with todo_tasks. If the work is incomplete, interrupted, or fails, `
      + 'do not change its status; it must remain progress. ' + finish
    : `Execute account-global todo ${task.id} now: "${task.content}". ${start}`
      + 'Complete and verify the work. If and only if it is fully complete and verified, update this exact todo '
      + `to ${target} with todo_tasks using project "__global__". If the work is incomplete, interrupted, or fails, `
      + 'do not change its status; it must remain progress. ' + finish;
  return text;
}

/** User-triggered "run this task now": open a fresh conversation and route
 *  assigned work directly to its owner, otherwise use the default assistant.
 *  Review-stage transitions belong to
 *  the executor; other runnable tasks are marked progress at startup. Mirrors
 *  advance()'s create→send→rollback shape and — like auto_tasks.runTaskNow — is
 *  NOT gated by the driver's cooldown/daily-cap/lease; a manual run is explicit.
 *  The executor advances the status further via todo_tasks as work finishes. */
export async function runTaskNow(
  uid: string, pid: string, tid: string,
): Promise<{ ok: boolean; cid?: string; conversation?: unknown; error?: string; reused?: boolean }> {
  const task = await projectTasks.getTask(uid, pid, tid);
  if (!task) return { ok: false, error: 'task_not_found' };
  if (task.status !== 'todo' && task.status !== 'progress' && task.status !== 'review') {
    return { ok: false, error: 'not_runnable' };
  }
  // Requester decision 2026-11-30: like auto-advance, Process now waits until
  // the to-dos this one depends on are done.
  if (task.depends_on?.length && !await _dependenciesReady(uid, pid, task)) {
    return { ok: false, error: 'dependencies_open' };
  }

  // A to-do that already belongs to a conversation (saved from it, or run
  // before) runs there, so the work continues with that conversation's plan and
  // history instead of starting a fresh thread. A conversation that no longer
  // exists falls back to a new one. A conversation that is still working is
  // not interrupted: the caller takes the user there instead.
  const originCid = typeof task.origin_cid === 'string' ? task.origin_cid.trim() : '';
  let origin: unknown = null;
  if (originCid) {
    try { origin = await chats.getBoundTaskConversation(uid, originCid, pid || null); }
    catch (err) {
      log.warn(`runTaskNow origin lookup failed uid=${maskId(uid)} pid=${maskId(pid)} tid=${maskId(tid)}`, { error: logErrorSummary(err) });
      // Unavailable history is not proof of deletion. Leave its link and status
      // untouched so the user can retry without forking the conversation.
      return { ok: false, error: 'origin_unavailable' };
    }
  }
  // Only a conversation in the to-do's own scope can update it with
  // todo_tasks. One whose filing into the project failed or was undone, or
  // that moved into a project after a global to-do was saved from it, gets a
  // fresh conversation instead.
  if (origin && ((origin as chats.Conversation).project_id || '') !== pid) origin = null;
  const originKey = origin ? `${uid}\u0000${originCid}` : '';
  if (originKey && (_preparingTodoConversations.has(originKey) || !busIsQuiescent(uid, originCid))) {
    return { ok: false, error: 'conversation_busy', cid: originCid, conversation: origin, reused: true };
  }
  const reused = !!origin;

  const dispatchKey = `${uid}\u0000${pid}\u0000${tid}`;
  const ownsDispatch = !_dispatchingTasks.has(dispatchKey);
  if (ownsDispatch) _dispatchingTasks.add(dispatchKey);
  let cid = '';
  let conversation: unknown;
  if (reused) {
    cid = originCid;
    conversation = origin;
  } else {
    try {
      const conv = await chats.createConversation(uid, {
        kind: 'normal',
        title: task.content,
        ...(pid ? { projectId: pid } : {}),
      });
      cid = conv.conversation_id;
      conversation = conv;
    } catch (err) {
      if (ownsDispatch) _dispatchingTasks.delete(dispatchKey);
      log.error('runTaskNow conv-create failed', { error: logErrorSummary(err) });
      return { ok: false, error: 'create_failed' };
    }
  }
  // Only a conversation created for this run is removed on failure; the user's
  // original conversation is never deleted.
  const rollback = async (): Promise<void> => {
    if (reused) return;
    try { await chats.deleteConversation(uid, cid, pid || null); }
    catch (e) { log.warn('runTaskNow rollback failed', { uid: maskId(uid), pid: maskId(pid), cid: maskId(cid), error: logErrorSummary(e) }); }
  };
  if (!ownsDispatch) {
    await rollback();
    return { ok: false, error: 'status_update_failed' };
  }
  if (originKey) _preparingTodoConversations.add(originKey);
  let prepared = false;
  try {
    const expectedRun = await _captureRunExpectation(uid, pid, task);
    const floor = reused ? await readState(uid, cid, pid || null) : null;
    const owner = await _resolveTaskOwner(uid, pid, task, reused);
    let todoReplyTarget: groupChat.SendInput['todoReplyTarget'];
    let selection: boolean | 'commander_fallback' = false;
    if (owner && floor && owner.agentId) {
      if ((await groupChat.validateFloor(uid, cid, owner.agentId)).ok) {
        selection = true;
        todoReplyTarget = {
          id: owner.agentId,
          revision: floor.active_recipient_revision || 0,
          choiceRevision: floor.active_recipient_choice_revision || 0,
        };
      }
    } else if (owner) {
      selection = await _applyTaskOwner(uid, cid, owner);
    }
    if (!selection) {
      await rollback();
      return { ok: false, error: 'owner_not_bound' };
    }
    const { copied: attachments, unavailable } = await _copyTaskAttachments(uid, pid, task, cid);
    // This is a launch-time fact in user-turn context. Encode filenames as
    // data and prevent them from opening markup in the surrounding turn.
    const attachmentFact = unavailable.length
      ? `\n\nTo-do attachments unavailable at the start of this run (filenames): ${JSON.stringify(unavailable).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')}`
      : '';
    await _bindTaskBrowserWindow(uid, cid, tid, 'runTaskNow');
    const start = await _prepareRunStatus(uid, pid, task, expectedRun);
    if (start !== 'prepared') {
      if (start === 'status_update_failed') {
        log.warn(`runTaskNow status update rejected uid=${maskId(uid)} pid=${maskId(pid)} tid=${maskId(tid)}`);
      }
      await rollback();
      return { ok: false, error: start };
    }
    prepared = true;
    // The selected owner holds the conversation floor. Keep the complete task
    // visible while carrying its execution/status contract in model_text.
    const res = await groupChat.send({
      userId: uid,
      cid,
      text: task.content,
      title_text: task.content,
      model_text: _runSeedText(task, pid) + attachmentFact + '\n\n' + buildHostTurnLanguageDirective(resolveLanguageForUser(uid)),
      ...(attachments.length ? { attachments } : {}),
      host_todo_run: true,
      ...(todoReplyTarget ? { todoReplyTarget } : {}),
      ...(!task.origin_cid ? { confirm_todo_admission: true } : {}),
    });
    if (!res.ok) {
      log.warn('runTaskNow send failed', { uid: maskId(uid), pid: maskId(pid), cid: maskId(cid), error: logErrorSummary(res.error || 'unknown') });
      await _restoreUnsentStatus(uid, pid, tid, task.status);
      await rollback();
      return { ok: false, error: res.error || 'send_failed' };
    }
    if (!res.todo_admission_unverified) await _associateTaskConversation(uid, pid, tid, cid, res.msg?.id);
  } catch (err) {
    log.error(`runTaskNow send threw uid=${maskId(uid)} pid=${maskId(pid)} cid=${maskId(cid)}`, { error: logErrorSummary(err) });
    if (prepared) await _restoreUnsentStatus(uid, pid, tid, task.status);
    await rollback();
    return { ok: false, error: 'send_failed' };
  } finally {
    if (originKey) _preparingTodoConversations.delete(originKey);
    _dispatchingTasks.delete(dispatchKey);
  }
  log.info(`ran task uid=${maskId(uid)} pid=${maskId(pid)} cid=${maskId(cid)} task=${maskId(tid)} reused=${reused}`);
  return { ok: true, cid, conversation, reused };
}

// Advance notifications — index.ts wires these to a renderer broadcast so a
// driver-created conversation surfaces in the project's task list live, exactly
// like a human-started run (which the renderer adds locally). Kept an emitter
// here so this side-effecting module stays free of the ipc/window layer.
export interface AdvanceEvent { uid: string; pid: string; cid: string; conversation: unknown }
type AdvanceListener = (e: AdvanceEvent) => void;
const _advanceListeners: AdvanceListener[] = [];
export function onAdvance(cb: AdvanceListener): void {
  if (typeof cb === 'function') _advanceListeners.push(cb);
}
function _emitAdvance(e: AdvanceEvent): void {
  for (const cb of _advanceListeners) {
    try { cb(e); } catch (err) { log.warn('advance listener threw', { error: logErrorSummary(err) }); }
  }
}

/** Injectable seams so the orchestration is unit-testable without spawning a
 *  real run. Production uses the real clock / backlog / bus / fire. */
export interface RunnerDeps {
  now: () => number;
  readBacklog: typeof projectTasks.listTaskSnapshot;
  isQuiescent: (uid: string, cid: string) => boolean;
  advance: (uid: string, pid: string, task: ProjectTask) => Promise<AdvanceResult>;
}

const defaultDeps: RunnerDeps = {
  now: () => Date.now(),
  readBacklog: projectTasks.listTaskSnapshot,
  isQuiescent: busIsQuiescent,
  advance,
};

/** Evaluate one project and advance it if the guardrails allow. Persists the
 *  next state (lease release / day reset on a skip; incremented count + new
 *  lease on an advance). Returns the outcome for logging / tests. */
// The tick and the `projects.driver.set` immediate advance both call
// advanceProjectIfDue; neither module holds a lock, so two overlapping calls
// read the same lease-free state and can fire the same task twice
// (2026-08-28 review E1-9).
const _advancing = new Set<string>();

export async function advanceProjectIfDue(
  uid: string, pid: string, deps: RunnerDeps = defaultDeps,
): Promise<driver.AdvanceReason | 'advanced'> {
  const inFlightKey = `${uid}\u0000${pid}`;
  if (_advancing.has(inFlightKey)) return 'running';
  _advancing.add(inFlightKey);
  try {
    return await _advanceProjectIfDueLocked(uid, pid, deps);
  } finally {
    _advancing.delete(inFlightKey);
  }
}

async function _advanceProjectIfDueLocked(
  uid: string, pid: string, deps: RunnerDeps,
): Promise<driver.AdvanceReason | 'advanced'> {
  const cfg = await driver.readConfig(uid, pid);
  if (!cfg.enabled) return 'disabled'; // cheapest gate: skip before reading state/backlog
  if (!driver.runsOnCurrentDevice(cfg)) return 'other_device';
  const state = await driver.readState(uid, pid);
  const { tasks, unavailable } = await deps.readBacklog(uid, pid);
  // The lease blocks the next advance only while its task is still pending. Once
  // the advanced task has left `todo` (advance() flips it to progress), the
  // advance took effect, so don't keep waiting on the conversation to finish —
  // otherwise one long/stalled run stops the loop from advancing anything else.
  let leaseRunning = false;
  if (state.lease_cid) {
    const convBusy = !deps.isQuiescent(uid, state.lease_cid);
    const leasedTask = state.lease_task_id ? tasks.find((tk) => tk.id === state.lease_task_id) : undefined;
    const leasedTaskPending = leasedTask ? leasedTask.status === 'todo'
      : !state.lease_task_id || unavailable.has(state.lease_task_id);
    leaseRunning = convBusy && leasedTaskPending;
  }
  const now = deps.now();
  const { decision, nextState } = driver.decideAdvance(cfg, state, now, tasks, leaseRunning);
  if (decision.advance === false) {
    await driver.writeState(uid, pid, nextState);
    return decision.reason;
  }
  const first = decision.task;
  function* candidates(): Iterable<ProjectTask> {
    yield first;
    // Rank the rest only if the first task cannot be started.
    for (const task of [...driver.actionableTasks(tasks)].sort(projectTasks.compareDueFirst)) {
      if (task.id !== first.id) yield task;
    }
  }
  let failedFire = false;
  const dependenciesReady = projectTasks.createTaskDependencyCheck(uid, pid, tasks);
  for (const task of candidates()) {
    if (task.depends_on?.length && !await dependenciesReady(task)) continue;
    const current = await driver.readConfig(uid, pid);
    if (!current.enabled) return 'disabled';
    if (!driver.runsOnCurrentDevice(current)) return 'other_device';
    const res = await deps.advance(uid, pid, task);
    if (!res.ok) {
      if (res.error !== 'attachments_unavailable' && res.error !== 'dependencies_open') failedFire = true;
      continue;
    }
    await driver.writeState(uid, pid, res.cid
      ? { ...nextState, lease_cid: res.cid, lease_at: new Date(now).toISOString(), lease_task_id: task.id }
      : nextState);
    if (res.cid) {
      _emitAdvance({ uid, pid, cid: res.cid, conversation: res.conversation });
    }
    return 'advanced';
  }
  // Skips consume no daily quota. Retain the previous cooldown for failed
  // starts so an entirely unavailable backlog is not hammered every poll.
  const skippedState = driver.decideAdvance(cfg, state, now, [], leaseRunning).nextState;
  await driver.writeState(uid, pid, failedFire
    ? { ...skippedState, last_advance_at: new Date(now).toISOString() }
    : skippedState);
  return 'no_actionable_task';
}

/** One tick: gate every project through the guardrails. A per-project failure is
 *  isolated so one bad project cannot stall the loop. */
export async function runDriverTick(uid: string): Promise<void> {
  let pids: string[];
  // Readdir only: `listProjects` sweeps every conversation index root for
  // counts nobody here reads, and this runs every minute for a default-off
  // feature (2026-08-28 review E1-3).
  try { pids = ['', ...(await projects.listProjectIds(uid))]; }
  catch (err) { log.warn('driver tick list-projects failed', { uid: maskId(uid), error: logErrorSummary(err) }); return; }
  for (const pid of pids) {
    try { await advanceProjectIfDue(uid, pid); }
    catch (err) { log.warn('driver tick project failed', { uid: maskId(uid), pid: maskId(pid), error: logErrorSummary(err) }); }
  }
}

let _timer: ReturnType<typeof setInterval> | null = null;

/** Start the periodic driver poll. Registered at boot via boot_init, alongside
 *  the auto_tasks scheduler. Idempotent. The timer is unref'd so it never keeps
 *  the process alive. */
export function startDriverScheduler(): void {
  if (_timer) return;
  _timer = setInterval(() => {
    if (!hasActiveUser()) return;
    void runDriverTick(getActiveUserId()).catch((err) => log.warn('driver tick failed', { error: logErrorSummary(err) }));
  }, DRIVER_TICK_MS);
  if (typeof _timer.unref === 'function') _timer.unref();
  log.info('driver scheduler started');
}

/** Stop admitting periodic advances after a confirmed application quit. */
export function stopDriverScheduler(): void {
  if (_timer) clearInterval(_timer);
  _timer = null;
}
