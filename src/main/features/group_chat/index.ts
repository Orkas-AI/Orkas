/**
 * Group-chat facade — IPC layer talks only to this module.
 *
 * Responsibilities:
 *   - Send a user message (router @ + bus enqueue + UI event stream)
 *   - Subscribe to event stream (single async generator IPC handler)
 *   - List members / read plan / mark form submitted
 *   - Abort group + drop on conv delete
 */

import { RECOVERY_PRESERVATION_RULE, retryProcessToolEvidence, savedAttemptEvidence } from './recovery-evidence';
import { projectLiveConversationHistoryRecords } from '../conversation_history_cache';
import { historicalTodoCards, resolveChatTodoCards, todoCardQuoteText } from '../chat_todo_cards';
import { inspectCodingDirectory } from '../local_agents/project-directory';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  conversationMessageFile,
  conversationMessageReadFile,
} from '../../util/project-layout';
import { readJsonl, rewriteJsonlLine, nowIso, safeId } from '../../storage';
import { createLogger } from '../../logger';
import { buildHostTurnLanguageDirective, t } from '../../i18n';
import { resolveLanguageForUser } from '../config';
import { logErrorRef, logErrorSummary, maskId } from '../../util/log-redact';
import { fileEditLock } from '../../util/locks';
import { queuedMessageRecoveryDir } from '../../paths';
import {
  type QueuedMessageRecovery,
  forgetPlannedRecovery, forgetQueuedMessage, isActiveQueuedMessage,
  listTaskRecoveries, listQueuedMessageRecoveries, readPlannedRecovery,
} from './queued-message-recovery';
import { canRestorePlannedTask, type ConversationTask } from './task_board';

import {
  COMMANDER_ID, USER_ID, readMembers, readState, seedReservedActors, purgeGroupDir,
  setCodingProjectDir, setStatus, recoverOrphanRunningState, actorSessionId, setActiveRecipients, type Actor,
  boundOrchestrationGoal,
} from './state';
import { isPlaceholderTitle } from './conv_title';
import type { CommanderMentionDisplay } from './message-display';
import {
  abort as busAbort, dropConv as busDropConv, enqueue, subscribe, isQuiescent, runtimeSnapshot, liveDisplaySnapshot,
  FAILED_TURN_RETRY_ACTOR_UNAVAILABLE,
  queuedUserMessages,
  RETRY_STATE_UNAVAILABLE, QUEUED_RECOVERY_WRITE_FAILED, USER_SEND_AGENT_DISABLED,
  type ActiveTurn, type GroupEvent, type StoppedComposerSource,
  cancelConversationTask as busCancelConversationTask,
  sendConversationTaskNow as busSendConversationTaskNow,
  restorePlannedTask as busRestorePlannedTask,
  editConversationTask as busEditConversationTask,
  beginConversationTaskEdit as busBeginConversationTaskEdit,
  cancelConversationTaskEdit as busCancelConversationTaskEdit,
  listConversationTasks as busListConversationTasks,
  listPlanningDispatches as busListPlanningDispatches,
  restoreTaskDependencyResults,
  assertCliFormTaskSource,
  setConversationTaskAfter as busSetConversationTaskAfter,
  resumeBlockedTask as busResumeBlockedTask,
  reorderConversationTask as busReorderConversationTask,
  reassignConversationTask as busReassignConversationTask,
} from './bus';

/** Re-export so the IPC layer can poll the bus's true quiescent state on
 *  every state_changed event — the on-disk state.json briefly shows 'idle'
 *  in the microtask gap between turns; the bus's in-memory queues are the
 *  authoritative source. */
export const busIsQuiescent = isQuiescent;

/** Reuse history's lazy tool-output projection for an active public turn. */
async function buildDisplaySnapshot(userId: string, cid: string, snapshot: ReturnType<typeof liveDisplaySnapshot>, projectIdHint?: string | null) {
  const source = conversationMessageReadFile(userId, cid, projectIdHint);
  return {
    ...snapshot,
    turns: await Promise.all(snapshot.turns.map(async (turn) => ({
      ...turn,
      records: await projectLiveConversationHistoryRecords(userId, source, turn.records),
    }))),
  };
}

const pendingDisplaySnapshots = new Map<string, { signature: unknown; pending: ReturnType<typeof buildDisplaySnapshot> }>();
/** A process watermark covers the public event trail; compare all remaining
 * display data too so changed prose or turn membership never reuses old work. */
export function displaySnapshot(userId: string, cid: string, projectIdHint?: string | null) {
  const snapshot = liveDisplaySnapshot(userId, cid);
  const signature = { ...snapshot, turns: snapshot.turns.map(turn => ({ ...turn,
    records: turn.records.map(({ process, ...record }) => ({ ...record, processCount: process?.length })),
  })) };
  const key = JSON.stringify([userId, cid, projectIdHint]);
  const existing = pendingDisplaySnapshots.get(key);
  if (existing && isDeepStrictEqual(existing.signature, signature)) return existing.pending;
  const pending = buildDisplaySnapshot(userId, cid, snapshot, projectIdHint);
  const entry = { signature, pending };
  pendingDisplaySnapshots.set(key, entry);
  const cleanup = () => { if (pendingDisplaySnapshots.get(key) === entry) pendingDisplaySnapshots.delete(key); };
  void pending.then(cleanup, cleanup);
  return pending;
}

export async function runtimeStatus(
  userId: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<{ processing: boolean; processing_since: string | null; in_flight: string[]; active_turns: ActiveTurn[]; active_recipient?: string; active_recipients?: string[]; active_recipient_revision?: number; settled_run_id?: string }> {
  if (!safeId(cid)) return { processing: false, processing_since: null, in_flight: [], active_turns: [] };
  try {
    let state = await readState(userId, cid, projectIdHint);
    let runtime = runtimeSnapshot(userId, cid);
    const orphan = (state.status === 'running' || state.in_flight.some(Boolean)) && !runtime.processing;
    const recoveryPending = orphan && (await import('../chats'))
      .isInterruptionRecoveryPending(userId, cid, state);
    if (orphan) runtime = runtimeSnapshot(userId, cid);
    if (orphan && !recoveryPending) {
      const result = await recoverOrphanRunningState(userId, cid, () => !runtimeSnapshot(userId, cid).processing);
      state = result.state;
      // Admission can also start during the asynchronous recovery write.
      runtime = runtimeSnapshot(userId, cid);
      if (result.recovered) {
        log.warn('healed orphan running state', { user_id: maskId(userId), cid: maskId(cid) });
      }
    }
    const diskInFlight = recoveryPending ? [] : state.in_flight.filter(Boolean);
    // The conversation floor — included so a renderer reload / recovery poll
    // restores the composer target (the agent the commander handed off to)
    // instead of dropping back to the commander until the next state_changed.
    const floor = { active_recipient_revision: state.active_recipient_revision || 0,
      ...(state.active_recipient ? { active_recipient: state.active_recipient } : {}) };
    const inFlight = Array.from(new Set([
      ...diskInFlight,
      ...runtime.inFlight,
    ].filter(Boolean)));
    const diskProcessing = !recoveryPending && (state.status === 'running' || diskInFlight.length > 0);
    const processing = diskProcessing || inFlight.length > 0 || runtime.processing;
    // Planning can be busy before it has a worker or a running disk state.
    // The prior turn's activity cannot date this run. Interpret the legacy
    // disk clock in its owning process and send an absolute time to clients.
    const diskActivityMs = diskProcessing ? Date.parse(state.last_active_at) : NaN;
    const activityMs = Math.max(runtime.runStartedAtMs ?? 0, Number.isFinite(diskActivityMs) ? diskActivityMs : 0);
    return {
      processing,
      processing_since: processing && activityMs > 0 ? new Date(activityMs).toISOString() : null,
      in_flight: inFlight,
      active_turns: runtime.activeTurns,
      ...(!processing && !recoveryPending && runtime.settledRunId ? { settled_run_id: runtime.settledRunId } : {}),
      ...floor,
    };
  } catch {
    return { processing: false, processing_since: null, in_flight: [], active_turns: [] };
  }
}

/** Re-export so the IPC layer can subscribe to the bus BEFORE calling
 *  send(). enqueue wakes the recipient worker synchronously, which then
 *  starts emitting events on the same microtask cycle as send's return —
 *  if subscribe runs after send, those first events are lost. */
export const subscribeBus = subscribe;
export { submitCliAsyncInput, subscribeTaskTerminals } from './bus';
export type { TaskTerminalEvent, TaskTerminalStatus } from './bus';

import type { ChatUseSelection, ChatMessageReference, GroupMessage } from './visibility';
import { readAutomaticTodoTarget, type AutomaticTodoTarget } from '../project_task_record';
import {
  type ChatFormPayload, decodeSubmission, encodeSubmission, buildMention, validateFormAnswers,
} from './router';
import type { MarketplaceInstallRequest } from './visibility';
import * as marketplace from '../marketplace';

const log = createLogger('group_chat.facade');

function mainJsonlFile(uid: string, cid: string): string {
  return conversationMessageFile(uid, cid);
}

// ── Send (from human) ────────────────────────────────────────────────────

export interface SendInput {
  userId: string;
  cid: string;
  text: string;
  /** Host feature bookkeeping after routing accepts the message and before
   * recipient work becomes runnable. Never part of the persisted message.
   * Receives the task run the message belongs to; see `EnqueueParams`. */
  beforeDispatch?: import('./bus').EnqueueParams['beforeDispatch'];
  /** Host-owned cancellation while this message is still being admitted. */
  dispatchSignal?: AbortSignal;
  /** Host-only retry of idempotent roster preparation, before the bus is called. */
  retryBeforeEnqueue?: (error: unknown) => Promise<boolean>;
  notificationKind?: 'task' | 'automation';
  /** A renderer confirmation for the existing host-owned form record. */
  formSubmission?: true;
  /** Host-only explicit recipients. Routing skips mentions and the
   * conversation's reply target, and the reply target is left unchanged. */
  forceTo?: string[];
  automationRecipient?: import('./bus').EnqueueParams['automationRecipient'];
  queuedRecoveryId?: string;
  commander_mention_display?: CommanderMentionDisplay;
  /** Host-owned delivery decision for the explicit queue "Send now" action.
   * Analytics attribution must never imply this execution control. */
  steerActiveTurn?: boolean;
  /** Host-only: the host sends this to run a to-do (auto-advance or "run
   *  now"). The turn learns its reply may have no reader; attribution is
   *  unchanged. Never set from the renderer. */
  host_todo_run?: boolean;
  /** Host-only: the reply target chosen for a linked to-do. */
  todoReplyTarget?: import('./bus').EnqueueParams['todoReplyTarget'];
  /** Host-only marker for a to-do started by the automatic driver. */
  automatic_todo?: true;
  automaticTodoTarget?: AutomaticTodoTarget;
  /** Require proof of admission before establishing a first to-do backlink. */
  confirm_todo_admission?: boolean;
  /** Renderer-generated id for the optimistic user bubble, echoed back on the
   * persisted record so the renderer can claim that exact bubble instead of
   * guessing by sender+timestamp+text. Two sends can legitimately share those
   * three, which is why the guess needed defensive patches. */
  client_msg_id?: string;
  /** User-visible first-message text used only for automatic task titles.
   *  Callers that inject transport routing such as `@Agent` into `text`
   *  should pass the pre-routing text here. An explicitly empty string means
   *  the new task has references but no user-authored body, so its placeholder
   *  title must remain unchanged. */
  title_text?: string;
  model_text?: string;
  attachments?: string[];
  use_selections?: ChatUseSelection[];
  queue_parts?: QueuedMessageRecovery['queue_parts'];
  references?: Array<{ source_cid: string; source_msg_id: string }>;
  todo_cards?: unknown[];
  /** The exact assistant prompt selected for a region-question reply. */
  region_reply_to?: string;
}

export async function resolveMessageReferences(
  userId: string,
  requested: SendInput['references'],
  targetCid?: string,
): Promise<ChatMessageReference[]> {
  const inputs = Array.isArray(requested) ? requested.slice(0, 20) : [];
  if (!inputs.length) return [];
  const chats = await import('../chats');
  const attachmentsFeature = await import('../chat_attachments');
  const rowsByCid = new Map<string, GroupMessage[]>();
  const titleByCid = new Map<string, string>();
  const namesByCid = new Map<string, Map<string, string>>();
  const out: ChatMessageReference[] = [];
  const seen = new Set<string>();
  let remainingChars = 40_000;
  let remainingFiles = 40;

  const loadSource = async (sourceCid: string): Promise<GroupMessage[]> => {
    if (rowsByCid.has(sourceCid)) return rowsByCid.get(sourceCid) || [];
    const conv = await chats.getConversation(userId, sourceCid);
    if (!conv) {
      rowsByCid.set(sourceCid, []);
      return [];
    }
    const rows = await readJsonl<GroupMessage>(conversationMessageReadFile(userId, sourceCid), 100_000);
    rowsByCid.set(sourceCid, rows);
    titleByCid.set(sourceCid, conv.title || sourceCid);
    try {
      const members = await readMembers(userId, sourceCid);
      namesByCid.set(sourceCid, new Map(members.actors.map((actor) => [actor.id, actor.name || actor.id])));
    } catch { namesByCid.set(sourceCid, new Map()); }
    return rows;
  };

  const attachmentNames = (
    stored: ChatMessageReference['attachments'] | undefined,
    source: GroupMessage | undefined,
  ): string[] => {
    const fromSnapshot = Array.isArray(stored)
      ? stored.map((item) => typeof item === 'string' ? item : item?.name)
      : [];
    const fromSource = Array.isArray(source?.attachments) ? source.attachments : [];
    return Array.from(new Set([...fromSnapshot, ...fromSource]
      .filter((name): name is string => typeof name === 'string' && !!name.trim())));
  };

  const pushReference = async (
    ref: ChatMessageReference,
    authoritativeSource?: GroupMessage,
  ): Promise<void> => {
    if (out.length >= 20 || remainingChars <= 0) return;
    const sourceCid = ref.source_cid;
    const sourceMsgId = ref.source_msg_id;
    if (!safeId(sourceCid) || !safeId(sourceMsgId)) return;
    const identity = `${sourceCid}:${sourceMsgId}`;
    if (seen.has(identity)) return;
    seen.add(identity);

    const quotedTodo = authoritativeSource?.from === USER_ID ? todoCardQuoteText(authoritativeSource.todo_cards) : '';
    const authored = quotedTodo ? authoritativeSource?.text : ref.text || authoritativeSource?.text;
    const text = [authored, quotedTodo].filter(Boolean).join('\n\n').slice(0, Math.min(12_000, remainingChars));
    const resolvedAttachments: NonNullable<ChatMessageReference['attachments']> = [];
    for (const name of attachmentNames(ref.attachments, authoritativeSource)) {
      if (remainingFiles <= 0) break;
      const resolved = attachmentsFeature.resolveAttachmentAbsPath(userId, sourceCid, name);
      resolvedAttachments.push({
        name,
        ...(resolved.ok ? { kind: resolved.kind } : {}),
      });
      remainingFiles -= 1;
    }
    const produced = (Array.isArray(ref.produced) ? ref.produced : authoritativeSource?.produced || [])
      .slice(0, Math.max(0, remainingFiles));
    remainingFiles -= produced.length;
    if (!text.trim() && !resolvedAttachments.length && !produced.length) return;
    remainingChars -= text.length;
    const { attachments: _storedAttachments, produced: _storedProduced, ...base } = ref;
    const reference: ChatMessageReference = {
      ...base,
      text,
      ...(resolvedAttachments.length ? { attachments: resolvedAttachments } : {}),
      ...(produced.length ? { produced } : {}),
      ...(targetCid && sourceCid !== targetCid && authoritativeSource && {
        forwarded: {
          text: quotedTodo ? text : authoritativeSource.display_text || authoritativeSource.text,
          local_outputs: produced,
          local_attachments: resolvedAttachments.map(({ name }) => name),
          artifacts: authoritativeSource.artifacts,
        },
      }),
    };
    if (targetCid && reference.forwarded && authoritativeSource) {
      const { snapshotLocalQuoteFiles } = await import('./quote_files');
      reference.forwarded.local_files = await snapshotLocalQuoteFiles(userId, targetCid, reference);
    }
    out.push(reference);
  };

  for (const item of inputs) {
    if (out.length >= 20 || remainingChars <= 0) break;
    const sourceCid = typeof item?.source_cid === 'string' ? item.source_cid : '';
    const sourceMsgId = typeof item?.source_msg_id === 'string' ? item.source_msg_id : '';
    if (!safeId(sourceCid) || !safeId(sourceMsgId)) continue;
    const source = (await loadSource(sourceCid)).find((msg) => msg.id === sourceMsgId);
    if (!source || source.deleted_at || source.dispatch || !source.text?.trim()) continue;
    // The renderer localizes the reserved user/commander labels. Persist only
    // real member display names here so snapshots stay locale-independent.
    const fromName = source.from === USER_ID
      ? ''
      : namesByCid.get(sourceCid)?.get(source.from);
    await pushReference({
      source_cid: sourceCid,
      source_title: titleByCid.get(sourceCid) || sourceCid,
      source_msg_id: sourceMsgId,
      from_actor: source.from,
      ...(fromName ? { from_name: fromName } : {}),
      source_ts: source.ts,
      text: source.text,
    }, source);

    // A referenced message may itself contain a flat reference bundle.
    // Expand that bundle one level into the destination, rehydrate any
    // attachment locators from their original conversations, and dedupe by
    // source cid/message id. Since every newly-written bundle is already
    // flat, one expansion level also prevents cycles and recursive growth.
    for (const nested of source.references || []) {
      if (out.length >= 20 || remainingChars <= 0) break;
      if (!safeId(nested.source_cid) || !safeId(nested.source_msg_id)) continue;
      const nestedSource = (await loadSource(nested.source_cid))
        .find((msg) => msg.id === nested.source_msg_id && !msg.deleted_at && !msg.dispatch);
      await pushReference(nested, nestedSource);
    }
  }
  return out;
}

export type SendRejectionCode =
  | 'invalid_cid' | 'empty_message' | 'invalid_reply_target' | 'form_unavailable'
  | 'agent_disabled' | 'recovery_write_failed' | 'app_shutting_down' | 'conversation_terminating'
  | 'retry_unavailable' | 'retry_source_missing' | 'retry_link_mismatch' | 'retry_actor_unavailable';

type SendResult = {
  ok: boolean; msg?: GroupMessage; error?: string; admission_rejected?: true;
  rejection_code?: SendRejectionCode; todo_admission_unverified?: boolean;
};

function rejectSend(rejection_code: SendRejectionCode, error: string): SendResult {
  return { ok: false, admission_rejected: true, rejection_code, error };
}

export async function send(input: SendInput): Promise<SendResult> {
  if (input.formSubmission === true && safeId(input.cid)) {
    const answer = decodeSubmission(input.text);
    if (answer) {
      try { return await deliverFormAnswer(input, answer); }
      catch (error) {
        log.warn('form answer delivery could not be confirmed', { error: logErrorSummary(error) });
        return { ok: false, error: t('errors.task_restore_unavailable') };
      }
    }
  }
  return sendUserMessage(input);
}

async function sendUserMessage(
  input: SendInput,
  formDelivery?: { taskId?: string; persisted: (message: GroupMessage) => Promise<void> },
): Promise<SendResult> {
  const {
    userId, cid, text, title_text, model_text, attachments, use_selections, references,
    steerActiveTurn, commander_mention_display,
    client_msg_id, region_reply_to,
  } = input;
  if (!safeId(cid)) return rejectSend('invalid_cid', 'invalid cid');
  if (region_reply_to !== undefined && !safeId(region_reply_to)) {
    return rejectSend('invalid_reply_target', t('errors.task_restore_unavailable'));
  }
  if (!text || !text.trim()) return rejectSend('empty_message', 'empty message');
  const hasTitleText = typeof title_text === 'string';
  const titleText = hasTitleText ? title_text.trim() : '';
  try {
    for (;;) {
      try { await seedReservedActors(userId, cid); break; }
      catch (error) {
        if (!input.retryBeforeEnqueue || !await input.retryBeforeEnqueue(error)) throw error;
      }
    }
    const resolvedReferences = await resolveMessageReferences(userId, references, cid);
    const todoCards = input.todo_cards?.length ? await resolveChatTodoCards(userId, input.todo_cards) : [];
    const msg = await enqueue({
      uid: userId, cid,
      fromActorId: USER_ID,
      text,
      ...(input.dispatchSignal ? { dispatchSignal: input.dispatchSignal } : {}),
      ...(input.forceTo?.length ? { forceTo: [...input.forceTo] } : {}),
      ...(input.beforeDispatch ? { beforeDispatch: input.beforeDispatch } : {}),
      ...(input.notificationKind ? { notificationKind: input.notificationKind } : {}),
      ...(input.automationRecipient ? { automationRecipient: input.automationRecipient } : {}),
      ...(input.queuedRecoveryId ? { queuedRecoveryId: input.queuedRecoveryId } : {}),
      ...(commander_mention_display === 'preserve' || commander_mention_display === 'hide_generated_prefix'
        ? { commander_mention_display } : {}),
      ...(steerActiveTurn === true ? { steerActiveTurn: true } : {}),
      ...(input.host_todo_run === true ? { hostTodoRun: true } : {}),
      ...(input.host_todo_run === true && input.todoReplyTarget ? { todoReplyTarget: input.todoReplyTarget } : {}),
      ...(input.automatic_todo === true ? { automaticTodo: true } : {}),
      ...(input.automaticTodoTarget ? { automaticTodoTarget: input.automaticTodoTarget } : {}),
      ...(input.confirm_todo_admission === true ? { confirmTodoAdmission: true } : {}),
      ...(formDelivery ? {
        formAnswerTaskId: formDelivery.taskId, onFormAnswerPersisted: formDelivery.persisted,
      } : {}),
      ...(region_reply_to ? { regionReplyTo: region_reply_to } : {}),
      ...(typeof client_msg_id === 'string' && client_msg_id.trim()
        ? { client_msg_id: client_msg_id.trim() }
        : {}),
      ...(model_text && model_text.trim() ? { model_text } : {}),
      ...(attachments && attachments.length ? { attachments: [...attachments] } : {}),
      ...(use_selections && use_selections.length ? { use_selections } : {}),
      ...(input.queue_parts ? { queue_parts: input.queue_parts } : {}),
      ...(resolvedReferences.length ? { references: resolvedReferences } : {}),
      ...(todoCards.length ? { todo_cards: todoCards } : {}),
    });
    let todoAdmissionUnverified = false;
    if (input.confirm_todo_admission) {
      try {
        const { confirmTodoExecutionAdmission } = await import('./task_board');
        const admission = await confirmTodoExecutionAdmission(userId, cid, msg.id);
        if (admission === 'rejected') return { ok: false, error: 'todo_execution_not_admitted' };
        todoAdmissionUnverified = admission === 'unverified';
      } catch {
        // A failed read cannot justify retrying work that may already be live.
        log.warn('to-do execution admission verification failed');
        todoAdmissionUnverified = true;
      }
    }
    // Auto-title: the first real user message in a fresh / unnamed
    // conversation overwrites the placeholder title so the sidebar item
    // becomes scannable. Lazy-imported to avoid a chats↔group_chat circular.
    try {
      const chats = await import('../chats');
      const conv = await chats.getConversation(userId, cid);
      const titleSeed = hasTitleText ? titleText : text;
      if (titleSeed && conv && !conv.title_manually_set && isPlaceholderTitle(conv.title)) {
        await chats.updateConversation(
          userId,
          cid,
          { title: chats.autoTitle(titleSeed) },
          conv.project_id || null,
        );
      }
    } catch (err) {
      log.warn('auto-title failed', { error: logErrorSummary(err, { closed: true }) });
    }
    return { ok: true, msg, ...(todoAdmissionUnverified ? { todo_admission_unverified: true } : {}) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // These guards run before either the message or a queue row is written.
    if (code === 'E_EMPTY_MESSAGE') return rejectSend('empty_message', 'empty message');
    if (code === QUEUED_RECOVERY_WRITE_FAILED) return rejectSend('recovery_write_failed', 'recovery_write_failed');
    if (code === USER_SEND_AGENT_DISABLED) {
      return rejectSend('agent_disabled', t('errors.agent_disabled', undefined, resolveLanguageForUser(userId)));
    }
    if (code === 'E_APP_SHUTTING_DOWN') return rejectSend('app_shutting_down', (err as Error).message);
    if (code === 'E_CONVERSATION_TERMINATING') return rejectSend('conversation_terminating', (err as Error).message);
    if (code === FAILED_TURN_RETRY_ACTOR_UNAVAILABLE) {
      const error = t('errors.task_restore_unavailable');
      return region_reply_to ? rejectSend('retry_actor_unavailable', error) : { ok: false, error };
    }
    log.error('send failed', { error: logErrorSummary(err, { closed: true }) });
    return { ok: false, error: 'send failed' };
  }
}

export type FailedTurnRetryMode = 'resume' | 'restart' | 'recover';

export interface RetryFailedTurnInput {
  userId: string;
  cid: string;
  failedMessageId: string;
  /** Short localized text rendered in the user's bubble (for example,
   * "Continue"). The model receives host-owned text below. */
  visibleText: string;
  /** Same contract as `SendInput.client_msg_id`. A retry paints an optimistic
   * bubble exactly like a normal send, so it must echo an identity back or the
   * renderer cannot tell that bubble is this record. */
  client_msg_id?: string;
  beforeDispatch?: SendInput['beforeDispatch'];

}

export interface ResolvedFailedTurnRetry {
  mode: FailedTurnRetryMode;
  enqueue: Parameters<typeof enqueue>[0];
  recovery: FailedTurnRecoveryEvidence;
  sourceClientMsgId?: string;
}

export interface FailedTurnRecoveryEvidence {
  active_turn: boolean;
  plan_pending_steps: number;
  plan_completed_steps: number;
  completed_work_count: number;
  succeeded_work_count: number;
  resource_count: number;
  produced_count: number;
  uncertain_operation_count: number;
  /** Bounded tool names only; never arguments, results, paths, or content. */
  uncertain_operations: string[];
}

const RETRY_MODEL_INSTRUCTIONS = [
  'Continue the unfinished task from the durable state available to this retry.',
  'Read the available task checkpoint, completed-work ledger, prior tool results, and history resources before acting.',
  RECOVERY_PRESERVATION_RULE,
  'Respect every existing confirmation and permission gate. Complete the remaining work or report the smallest blocker that still requires the user.',
].join('\n');


function _isInterruptedAssistantReply(message: GroupMessage): boolean {
  if (message.system_kind === 'reply_interrupted') return true;
  return (message.process || []).some((item) => {
    const data = item?.type === 'event' && item.event?.data;
    return item?.type === 'event'
      && item.event?.stream === 'runtime'
      && !!data
      && typeof data === 'object'
      && (data as Record<string, unknown>).aborted === true;
  });
}

function retryRestoreUnavailable(userId: string, rejection_code: SendRejectionCode = 'retry_unavailable') {
  return { ok: false as const, retry_unavailable: true as const, rejection_code,
    error: t('errors.task_restore_unavailable', undefined, resolveLanguageForUser(userId)) };
}

function hasFailedTurnRestartReceipt(failed: GroupMessage): boolean {
  return failed.execution_not_started === true
    || failed.failure_code === 'task_creation_failed'
    || failed.failure_code === 'agent_unavailable'
    || failed.failure_code === 'project_directory_unavailable'
    || (failed.failure_kind === 'config'
      && (failed.failure_code === 'model_preflight' || failed.failure_code === 'model_not_configured'));
}

function hasRetrySourceContent(row: GroupMessage): boolean {
  return !!(row.model_text?.trim() || row.text?.trim() || row.attachments?.length || row.references?.length || row.todo_cards?.length);
}

// A waiting task keeps its first request as source_msg_id. Each answer is
// stamped with that task's id, while the next Agent turn points at the
// answer. Walk only those edges, backwards, up to the selected failure.
function retryClarifications(
  rows: GroupMessage[], sourceIndex: number, failed: GroupMessage,
  tasks: ReadonlyMap<string, ConversationTask>,
) {
  if (!failed.source_message_id?.trim()) return;
  const exchanges: { question: GroupMessage; answer: GroupMessage; values?: Record<string, unknown> }[] = [];
  const actorId = failed.from;
  let request = rows[sourceIndex];
  let task = failed.task_id ? tasks.get(failed.task_id) : undefined;
  let cursor = sourceIndex;
  function previous(matches: (row: GroupMessage) => boolean) {
    while (--cursor >= 0) if (matches(rows[cursor])) return rows[cursor];
  }
  while (task?.source_msg_id && task.assignee === actorId && !task.region_turn_id) {
    if (request.deleted_at || request.region_item || request.region_batch_id || !hasRetrySourceContent(request)
      || !request.to?.includes(actorId) || (request.task_id && request.task_id !== task.task_id)) return;
    if (request.id === task.source_msg_id) {
      if (!request.retry_source_message_id) {
        const userRequest = request.from === USER_ID && !request.dispatch;
        const assignment = request.from === COMMANDER_ID && request.dispatch;
        if (!userRequest && !assignment) return;
        return { request, exchanges: exchanges.reverse() };
      }
      // A retry can itself fail or ask another question. Follow the selected
      // failure, never a sibling attempt or the retry's generated model_text.
      if (request.from !== USER_ID || request.to.length !== 1 || !request.retry_of_message_id) return;
      const parent = previous(row => row.id === request.retry_of_message_id);
      if (!parent?.source_message_id || parent.deleted_at || parent.from !== actorId || parent.dispatch
        || parent.region_item || !(parent.failure_kind || parent.failure_code || _isInterruptedAssistantReply(parent))) return;
      const prior = previous(row => row.id === parent.source_message_id);
      if (!prior || (prior.retry_source_message_id || prior.id) !== request.retry_source_message_id) return;
      task = parent.task_id ? tasks.get(parent.task_id) : undefined;
      request = prior;
      continue;
    }
    const answer = request;
    if (answer.task_id !== task.task_id || answer.from !== USER_ID || answer.dispatch || answer.send_now
      || answer.retry_source_message_id || answer.to.length !== 1) return;
    const question = previous(row => row.turn_end && row.task_id === task.task_id);
    if (!question?.source_message_id || question.deleted_at || question.from !== actorId || question.dispatch
      || question.region_item || question.failure_kind || question.failure_code) return;
    const form = question.form;
    const submission = decodeSubmission(answer.text);
    if (form && (form.agent_id !== actorId
      || (form.closed_by_reply && (submission || form.closed_by_reply !== answer.id))
      || (form.submission_message_id && (!submission || form.submission_message_id !== answer.id)))) return;
    if (submission && (submission.agent_id !== actorId || submission.form_id !== form?.form_id
      || (form.values && !isDeepStrictEqual(form.values, submission.values)))) return;
    exchanges.push({ question, answer, values: submission?.values });
    const prior = previous(row => row.id === question.source_message_id);
    if (!prior) return;
    request = prior;
  }
}

function linkedSendNowTask(
  row: GroupMessage,
  actorId: string,
  tasksById: ReadonlyMap<string, ConversationTask>,
): ConversationTask | undefined {
  if (!row.send_now || row.deleted_at || row.from !== USER_ID || row.to?.length !== 1
    || row.to[0] !== actorId) return;
  const task = tasksById.get(row.send_now.task_id);
  if (task?.source_msg_id === row.id && task.assignee === actorId) return task;
}

function retrySendNowMessages(
  rows: GroupMessage[],
  failed: GroupMessage,
  source: GroupMessage,
  original: GroupMessage,
  tasksById: ReadonlyMap<string, ConversationTask>,
): GroupMessage[] {
  const turns = new Set(failed.turn_id ? [failed.turn_id] : []);
  // A retry of a retry follows only its own failure chain. A sibling retry
  // or the next request to this Agent may have different user instructions.
  if (source !== original && source.retry_of_message_id) {
    const byId = new Map(rows.map(row => [row.id, row]));
    const visited = new Set<string>();
    let current: GroupMessage | undefined = source;
    while (current?.retry_source_message_id === original.id && current.retry_of_message_id
      && !visited.has(current.id)) {
      visited.add(current.id);
      const parent = byId.get(current.retry_of_message_id);
      if (!parent || parent.deleted_at || parent.from !== failed.from || !parent.source_message_id) break;
      const parentSource = byId.get(parent.source_message_id);
      if (!parentSource || parentSource.deleted_at || parentSource.from !== USER_ID
        || !parentSource.to?.includes(failed.from)
        || (parentSource !== original && parentSource.retry_source_message_id !== original.id)) break;
      if (parent.turn_id) turns.add(parent.turn_id);
      current = parentSource;
    }
  }
  if (!turns.size) return [];
  return rows.filter(row => {
    const sent = row.send_now;
    if (!sent || !turns.has(sent.target_turn_id) || !hasRetrySourceContent(row)) return false;
    const task = linkedSendNowTask(row, failed.from, tasksById);
    if (!task) return false;
    return task.absorbed_into_turn_id
      ? task.absorbed_into_turn_id === sent.target_turn_id
      : task.status === 'cancelled' && !task.started_at;
  });
}

function retrySendNowContext(messages: GroupMessage[]): string[] {
  if (!messages.length) return [];
  return [
    '<user-send-now-updates>',
    JSON.stringify(messages.map(row => ({ message_id: row.id, text: row.model_text || row.text }))),
    '</user-send-now-updates>',
  ];
}

/** Resolve one failed or interrupted bubble retry without mutating conversation state. The
 * main process owns this decision so the renderer cannot guess from localized
 * text or stale DOM. */
export async function resolveFailedTurnRetry(
  input: RetryFailedTurnInput,
): Promise<{ ok: true; value: ResolvedFailedTurnRetry } | { ok: false; error: string; retry_unavailable?: true; rejection_code?: SendRejectionCode }> {
  const { userId, cid, failedMessageId } = input;
  const visibleText = String(input.visibleText || '').trim();
  const clientMsgId = String(input.client_msg_id || '').trim();
  if (!safeId(cid) || !safeId(failedMessageId)) return { ok: false, error: 'invalid retry target' };
  if (!visibleText) return { ok: false, error: 'empty retry message' };

  const rows = await readJsonl<GroupMessage>(mainJsonlFile(userId, cid), 100_000);
  const failedIndex = rows.findIndex((row) => row.id === failedMessageId && !row.deleted_at);
  if (failedIndex < 0) return { ok: false, error: 'failed message not found' };
  const failed = rows[failedIndex];
  // Region retry is owned by the immutable item admission path. The ordinary
  // retry API must never replay its whole multi-question source message.
  if (failed.region_item) return retryRestoreUnavailable(userId);
  if (!failed.from || failed.from === USER_ID || failed.dispatch) {
    return { ok: false, error: 'retry target is not an assistant reply' };
  }
  const interrupted = _isInterruptedAssistantReply(failed);
  if (!failed.failure_kind && !failed.failure_code && !interrupted) {
    return { ok: false, error: 'retry target is not a failed assistant reply' };
  }
  // Later work can displace the native checkpoint, never the retry target.
  const newerAttemptExists = rows.slice(failedIndex + 1).some((row) =>
    !row.deleted_at && (row.from === failed.from
      || ((row.from === USER_ID || row.dispatch) && (!row.to?.length || row.to.includes(failed.from)))),
  );

  const linkedSourceMessageId = String(failed.source_message_id || '').trim();
  let sourceIndex = linkedSourceMessageId
    ? rows.slice(0, failedIndex).findIndex((row) =>
        row.id === linkedSourceMessageId
        && !row.deleted_at
        && hasRetrySourceContent(row),
      )
    : failedIndex - 1;
  // Legacy terminal replies predate source_message_id. Preserve their
  // chronological fallback, but never fall through from an explicit broken
  // link to an unrelated newer request.
  if (!linkedSourceMessageId) {
    while (sourceIndex >= 0) {
      const row = rows[sourceIndex];
      if (!row.deleted_at && !row.dispatch && row.from === USER_ID
          && row.to?.includes(failed.from) && hasRetrySourceContent(row)) break;
      sourceIndex -= 1;
    }
  }
  if (sourceIndex < 0) return { ok: false, error: 'retry source message not found' };
  const source = rows[sourceIndex];
  const originalSource = source.retry_source_message_id
    ? rows.slice(0, sourceIndex).find(row => row.id === source.retry_source_message_id && !row.deleted_at && hasRetrySourceContent(row))
    : source;
  if (!originalSource) return retryRestoreUnavailable(userId, 'retry_source_missing');
  if (source.region_batch_id) return retryRestoreUnavailable(userId);
  const tasks = failed.task_id || rows.some(row => row.send_now) ? await busListConversationTasks(userId, cid) : [];
  const tasksById = new Map(tasks.map(task => [task.task_id, task]));
  const restoredTask = failed.task_id ? tasksById.get(failed.task_id) : undefined;
  if ((restoredTask && restoredTask.assignee !== failed.from) || (!restoredTask && source.to.length > 1)) {
    return retryRestoreUnavailable(userId, 'retry_link_mismatch');
  }
  const needsChain = (restoredTask && restoredTask.source_msg_id !== source.id)
    || (originalSource.from === USER_ID && originalSource.task_id && originalSource.task_id !== restoredTask?.task_id);
  const clarification = needsChain
    ? retryClarifications(rows, sourceIndex, failed, tasksById)
    : { request: originalSource, exchanges: [] };
  if (!clarification) return retryRestoreUnavailable(userId, 'retry_link_mismatch');
  const { request, exchanges } = clarification;
  // A Send now fallback can already own a new checkpoint even though its
  // canonical user bubble predates the original failure and it has no reply.
  const updateStartedElsewhere = !!failed.turn_id && rows.some(row => {
    if (row.send_now?.target_turn_id !== failed.turn_id) return false;
    const task = linkedSendNowTask(row, failed.from, tasksById);
    return !!task?.started_at && task.absorbed_into_turn_id !== failed.turn_id;
  });
  const checkpointDisplaced = newerAttemptExists || updateStartedElsewhere || source.retry_isolated === true;

  await seedReservedActors(userId, cid);
  const members = await readMembers(userId, cid);
  let actor: Actor | undefined = members.actors.find((item) => item.id === failed.from);
  let recoveredAgent: Awaited<ReturnType<typeof import('../agents')['getAgent']>> | null = null;
  // Conversation history is the durable proof of who produced the failed
  // reply. Older/synced conversations can retain that canonical JSONL while
  // their derived members.json roster is missing the Agent. If the same Agent
  // is still installed and enabled, recover its identity from the registry;
  // enqueue() will restore membership at its normal recipient boundary before
  // dispatch. A deleted or disabled Agent remains unavailable.
  if (!actor && safeId(failed.from)) {
    try {
      const agents = await import('../agents');
      recoveredAgent = await agents.getAgent(failed.from);
      if (recoveredAgent && recoveredAgent.enabled !== false) {
        actor = {
          kind: 'agent',
          id: recoveredAgent.agent_id,
          name: recoveredAgent.name,
          joined_at: failed.ts || nowIso(),
        };
      }
    } catch (err) {
      log.warn('retry Agent identity recovery failed', { error: logErrorRef(err) });
    }
  }
  if (!actor || actor.kind === 'user' || actor.kind === 'worker') {
    return { ok: false, error: 'retry actor is unavailable' };
  }

  let cliRuntime: string | null = null;
  if (actor.kind === 'agent') {
    try {
      const agent = recoveredAgent || await (await import('../agents')).getAgent(actor.id);
      cliRuntime = agent?.runtime?.kind === 'cli' ? agent.runtime.cli : null;
    } catch (err) {
      log.warn('retry CLI runtime inspection failed', { error: logErrorRef(err) });
    }
  }

  let context: {
    nextTurnId: number;
    activeTurn?: { id: number };
    completedTurns?: Array<{ id: number }>;
    executionPlan?: {
      updatedTurnId: number;
      objectiveTurnId: number;
      steps?: Array<{ status?: string }>;
    };
    completedWork?: Array<{ turnId: number; tool?: string; status?: string }>;
    resources?: Array<{ sourceTurnId?: number }>;
  } | null = null;
  let checkpointContainsRetryInput = false;
  if (!cliRuntime && !checkpointDisplaced) {
    try {
      const { getSessionForUser } = await import('../../model/core-agent/session-store');
      const session = await getSessionForUser(userId, actorSessionId(cid, actor));
      context = session.getSerializedContextState();
      if (source.retry_steer_message_ids?.length && source.model_text && context?.activeTurn) {
        // Canonical publication can precede model startup. A prior retry's
        // input is only evidence when that exact host-built request reached
        // the active checkpoint.
        const retryBody = `\n${source.model_text}\n</msg>`;
        checkpointContainsRetryInput = session.getMessages().some(message => message.role === 'user'
          && message.turnId === context?.activeTurn?.id
          && message.content.some(part => part.type === 'text' && part.text.endsWith(retryBody)));
      }
    } catch (err) {
      log.warn('retry context inspection failed', { error: logErrorRef(err) });
    }
  }

  let cliBindingBelongsToAttempt = false;
  if (cliRuntime && !checkpointDisplaced) {
    try {
      const { localCliResumeStrategy } = await import('../local_agents/registry');
      if (localCliResumeStrategy(cliRuntime) !== 'none') {
        const cliSessions = await import('../local_agents/sessions');
        const binding = await cliSessions.getBinding(userId, cid, actor.id, cliRuntime);
        cliBindingBelongsToAttempt = binding?.sourceMessageId === source.id
          && (binding.terminalStatus !== 'running' || (!!failed.turn_id && binding.turnId === failed.turn_id));
      }
    } catch (err) {
      log.warn('retry CLI binding inspection failed', { error: logErrorRef(err) });
    }
  }

  const activeTurnId = context?.activeTurn?.id;
  const latestCompletedTurnId = context?.completedTurns?.length
    ? context.completedTurns[context.completedTurns.length - 1]?.id
    : undefined;
  const attemptTurnId = activeTurnId || latestCompletedTurnId;
  const planBelongsToAttempt = !!context?.executionPlan && !!attemptTurnId
    && (
      context.executionPlan.updatedTurnId === attemptTurnId
      || context.executionPlan.objectiveTurnId === attemptTurnId
      || !!activeTurnId
    );
  const completedWorkBelongsToAttempt = !!attemptTurnId
    && (context?.completedWork || []).some((entry) => entry.turnId === attemptTurnId);
  const attemptRows = rows.slice(sourceIndex + 1, failedIndex).filter(row =>
    !row.deleted_at && !row.dispatch && row.from === failed.from
    && (failed.turn_id ? row.turn_id === failed.turn_id
      : !!linkedSourceMessageId && row.source_message_id === linkedSourceMessageId));
  attemptRows.push(failed);
  // A repeated click can follow another attempt of the exact same request.
  // Its receipts matter, even when it ran in a separate checkpoint.
  const relatedRetrySources = new Set(rows.filter(row =>
    !row.deleted_at && row.from === USER_ID && row.id !== source.id
      && row.retry_source_message_id === originalSource.id && row.to?.includes(failed.from)).map(row => row.id));
  if (originalSource !== source) relatedRetrySources.add(originalSource.id);
  const relatedAttemptRows = relatedRetrySources.size ? rows.filter(row =>
    !row.deleted_at && !row.dispatch && row.from === failed.from && row.source_message_id
      && relatedRetrySources.has(row.source_message_id)) : [];
  const producedCount = attemptRows.reduce(
    (count, row) => count + (Array.isArray(row.produced) ? row.produced.length : 0),
    0,
  );
  const hasProduced = producedCount > 0;
  const processToolEvidence = retryProcessToolEvidence(attemptRows);
  const hasToolState = processToolEvidence.observed;
  const attemptCompletedWork = attemptTurnId
    ? (context?.completedWork || []).filter((entry) => entry.turnId === attemptTurnId)
    : [];
  const uncertainLedgerTools = attemptCompletedWork
    .filter((entry) => /^(?:aborted|stalled)$/.test(String(entry.status || '').toLowerCase()))
    .map((entry) => String(entry.tool || 'unknown_tool').trim().slice(0, 80) || 'unknown_tool');
  const uncertainOperations = Array.from(new Set([
    ...processToolEvidence.uncertainOperations,
    ...uncertainLedgerTools,
  ])).slice(0, 20);
  const planSteps = planBelongsToAttempt && Array.isArray(context?.executionPlan?.steps)
    ? context.executionPlan.steps
    : [];
  const recovery: FailedTurnRecoveryEvidence = {
    active_turn: !!activeTurnId,
    plan_pending_steps: planSteps.filter((step) =>
      /^(?:pending|in_progress)$/.test(String(step.status || '').toLowerCase())).length,
    plan_completed_steps: planSteps.filter((step) =>
      String(step.status || '').toLowerCase() === 'completed').length,
    completed_work_count: attemptCompletedWork.length,
    succeeded_work_count: attemptCompletedWork.filter((entry) =>
      String(entry.status || '').toLowerCase() === 'succeeded').length,
    resource_count: attemptTurnId
      ? (context?.resources || []).filter((resource) => resource.sourceTurnId === attemptTurnId).length
      : 0,
    produced_count: producedCount,
    uncertain_operation_count: uncertainOperations.length,
    uncertain_operations: uncertainOperations,
  };
  const hasRecoveryState = !!activeTurnId
    || planBelongsToAttempt
    || completedWorkBelongsToAttempt
    || cliBindingBelongsToAttempt
    || (!cliRuntime && hasToolState);
  // The preflight receipt (or a legacy failure with a known preflight owner)
  // is positive evidence. A missing session, or a generic error, is not.
  const failedBeforeExecution = hasFailedTurnRestartReceipt(failed)
    && !hasProduced && !hasToolState && !(failed.run_facts?.tool_calls);
  const canResume = hasRecoveryState && !failedBeforeExecution && !checkpointDisplaced;
  // A preflight failure covers only the last answer. Work delivered before
  // the question still needs the recovery path and its saved receipts.
  const questionRows = exchanges.map(entry => entry.question);
  const earlierWork = questionRows.some(row => row.produced?.length || row.run_facts?.tool_calls)
    || (questionRows.length > 0 && retryProcessToolEvidence(questionRows).observed);
  const canStart = failedBeforeExecution && !checkpointDisplaced && !activeTurnId && !earlierWork;
  const mode: FailedTurnRetryMode = canResume ? 'resume' : canStart ? 'restart' : 'recover';
  log.info('failed-turn retry resolved', {
    mode,
    cli: cliRuntime || undefined,
    has_active_turn: !!activeTurnId,
    has_cli_binding: cliBindingBelongsToAttempt,
    has_produced: hasProduced,
    has_tool_state: hasToolState,
    recovery,
    newer_attempt: newerAttemptExists,
    failed_before_execution: failedBeforeExecution,
    interrupted,
  });
  const sourceModelText = String(request.model_text || request.text || '');
  let taskModelText = sourceModelText;
  let predecessorHandoff: Awaited<ReturnType<typeof restoreTaskDependencyResults>> | undefined;
  if (restoredTask) {
    const visibleRequest = exchanges.length ? request.text : source.text;
    if (restoredTask.instruction.trim() && (restoredTask.assignment_context || restoredTask.instruction !== visibleRequest)) {
      taskModelText = restoredTask.instruction;
    }
    if (restoredTask.after?.length || restoredTask.predecessor_results?.length) {
      predecessorHandoff = await restoreTaskDependencyResults(userId, cid, restoredTask, tasks, rows);
    }
  }
  // An active checkpoint already owns the original skip notice. Keep the
  // full hand-off for isolated recovery if that checkpoint changes in queue.
  const resumeContext = mode === 'resume' && (activeTurnId || cliBindingBelongsToAttempt)
    ? predecessorHandoff?.contextWithoutSkipped : undefined;
  const retryOfTaskId = restoredTask?.retry_of_task_id
    || (restoredTask && (restoredTask.parent_task_id
      || (restoredTask.created_by === 'user' && restoredTask.assignment_context)) ? restoredTask.task_id : undefined);
  const automaticTodoTarget = readAutomaticTodoTarget(source.automatic_todo_target)
    ?? restoredTask?.automatic_todo_target;
  const retryGoal = typeof failed.orchestration_goal === 'string'
    ? failed.orchestration_goal : source.orchestration_goal;
  const commanderRetry = source.commander_retry?.source_tool === 'dispatch_to'
    ? source.commander_retry
    : null;
  const commanderGoal = commanderRetry && source.source_message_id
    ? rows.find((row) => (
        row.id === source.source_message_id
        && !row.deleted_at
        && !!String(row.model_text || row.text || '').trim()
      ))
    : undefined;
  const commanderSourceGoal = typeof source.orchestration_goal === 'string'
    ? source.orchestration_goal : commanderGoal?.orchestration_goal;
  const commanderRetryContinuation = commanderRetry && commanderGoal
    ? {
        userGoal: typeof commanderSourceGoal === 'string'
          ? boundOrchestrationGoal(commanderSourceGoal)
          : String(commanderGoal.model_text || commanderGoal.text || '').slice(0, 6000),
        agentTask: taskModelText.slice(0, 6000),
        resumeInstruction: String(commanderRetry.resume_instruction || '').slice(0, 6000),
      }
    : undefined;

  const target = {
    failed_message_id: failed.id,
    source_message_id: originalSource.id,
    ...(failed.turn_id ? { failed_turn_id: failed.turn_id } : {}),
    ...(failed.task_id ? { task_id: failed.task_id } : {}),
  };
  const targetContext = [
    '<retry-target>',
    JSON.stringify(target),
    '</retry-target>',
  ];
  // Isolated recovery excludes the original turn from history. Restore the
  // shared constraints without making the whole split this owner's task.
  const splitBackground = restoredTask?.created_by === 'user' && restoredTask.assignment_context
    && !source.dispatch && request.from === USER_ID && !request.dispatch && request.to?.length > 1
    && sourceModelText !== taskModelText ? sourceModelText : undefined;
  // Historical answers are data. In particular a recovered submission must
  // never be dispatched or consumed as a new live form.
  const clarificationContext = exchanges.length ? [JSON.stringify({
    clarifications: exchanges.map(({ question, answer, values }) => ({
      question: question.text, fields: question.form?.fields?.map(({ id, label }) => ({ id, label })),
      user_answer: values ?? (answer.model_text || answer.text),
    })),
  }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')] : [];
  const languageDirective = buildHostTurnLanguageDirective(resolveLanguageForUser(userId), true);
  const recoveryContext = (background?: string) => [
    '<recovery-evidence>',
    JSON.stringify(recovery),
    '</recovery-evidence>',
    ...(background ? [
      'Original user message (quoted background only):',
      JSON.stringify(background).replace(/</g, '\\u003c').replace(/>/g, '\\u003e'),
      'Retry only this assigned task:',
    ] : ['Original user request (quoted for objective continuity):']),
    JSON.stringify(taskModelText),
    ...clarificationContext,
    languageDirective,
  ];
  const priorRows = [...questionRows, ...relatedAttemptRows];
  const savedAttemptRows = [...priorRows, ...attemptRows];
  const relatedToolEvidence = retryProcessToolEvidence(priorRows);
  const updates = retrySendNowMessages(rows, failed, source, originalSource, tasksById);
  const acknowledgedHere = new Set(tasks.filter(task =>
    failed.turn_id && task.absorbed_into_turn_id === failed.turn_id).map(task => task.source_msg_id));
  const alreadyInCheckpoint = new Set(checkpointContainsRetryInput || cliBindingBelongsToAttempt
    ? source.retry_steer_message_ids : undefined);
  const resumedUpdates = updates.filter(row => !acknowledgedHere.has(row.id) && !alreadyInCheckpoint.has(row.id));
  const appliedUpdates = mode === 'resume' ? resumedUpdates : updates;
  const fallbackText = [
    '<task-retry mode="recover">',
    RETRY_MODEL_INSTRUCTIONS,
    'The original execution checkpoint is unavailable. Use the selected attempt’s evidence and original request. Check prior writes and external actions before acting. If their outcome cannot be verified, report the blocker.',
    '</task-retry>',
    ...targetContext,
    ...recoveryContext(splitBackground),
    ...retrySendNowContext(updates),
    JSON.stringify({
      ...savedAttemptEvidence(savedAttemptRows, {
        observed: relatedToolEvidence.observed || processToolEvidence.observed,
        nativeCallIds: [...relatedToolEvidence.nativeCallIds, ...processToolEvidence.nativeCallIds],
        completedOperations: [...relatedToolEvidence.completedOperations, ...processToolEvidence.completedOperations].slice(-12),
        uncertainOperations: [...new Set([...uncertainOperations, ...relatedToolEvidence.uncertainOperations])].slice(0, 20),
      }),
    }),
  ].join('\n\n');
  const retryResources = (messages: GroupMessage[]) => {
    const attachments = [...new Set(messages.flatMap(row => row.attachments || []))];
    const references = new Map<string, ChatMessageReference>();
    const cards = new Map<string, string>();
    for (const row of messages) {
      if (row.todo_cards?.length) {
        const quote = historicalTodoCards(row);
        if (quote) cards.set(row.id, quote);
      }
      for (const reference of row.references || []) {
        const key = JSON.stringify([reference.source_cid, reference.source_msg_id]);
        if (!references.has(key)) references.set(key, reference);
      }
    }
    return {
      ...(attachments.length ? { attachments } : {}),
      ...(references.size ? { references: [...references.values()] } : {}),
      ...(cards.size ? { retryTodoContext: [...cards.values()].join('\n') } : {}),
    };
  };
  const retrySelections = (messages: GroupMessage[]) => messages.flatMap(row => row.use_selections || []);
  const inputs = [request, ...exchanges.map(entry => entry.answer)];
  const selectionInputs = exchanges.length ? inputs : [source];
  const recoveryResources = retryResources([...inputs, ...updates]);
  // Native restarts already project the original messages. CLI restarts and
  // isolated recovery cut history before the request. A live checkpoint only
  // needs updates it hasn't consumed. Always keep full input for fallback.
  const attemptResources = mode === 'resume' ? retryResources(resumedUpdates) : { ...recoveryResources };
  if (mode === 'restart' && !cliRuntime) delete attemptResources.retryTodoContext;
  const fallbackSelections = retrySelections([...selectionInputs, ...updates]);
  const useSelections = retrySelections([...selectionInputs, ...appliedUpdates]);
  const modelText = mode === 'restart' ? [taskModelText, ...clarificationContext, ...retrySendNowContext(updates)].join('\n\n')
    : mode === 'recover' ? fallbackText
    : ['<task-retry mode="resume">', RETRY_MODEL_INSTRUCTIONS, '</task-retry>',
      ...targetContext, ...recoveryContext(), ...retrySendNowContext(resumedUpdates)].join('\n\n');

  return {
    ok: true,
    value: {
      mode,
      recovery,
      ...(source.client_msg_id ? { sourceClientMsgId: source.client_msg_id } : {}),
      enqueue: {
        uid: userId,
        cid,
        fromActorId: USER_ID,
        text: visibleText,
        ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
        model_text: modelText,
        forceTo: [actor.id],
        failedTurnRetryMode: mode,
        retryOriginalMessageId: originalSource.id,
        retryOfMessageId: failed.id,
        ...(updates.length ? { retrySteerMessageIds: updates.map(row => row.id) } : {}),
        retrySourceMessageId: mode === 'recover' ? request.id : mode === 'resume' ? source.id : originalSource.id,
        ...(automaticTodoTarget ? { automaticTodoTarget } : {}),
        ...(retryOfTaskId ? { retryOfTaskId } : {}),
        ...(mode === 'resume' && failed.turn_id ? { retryFailedTurnId: failed.turn_id } : {}),
        ...(source.image_studio_native_png ? { imageStudioNativePng: true as const } : {}),
        retryUncertainOperationCount: recovery.uncertain_operation_count,
        ...(restoredTask ? { taskInstruction: restoredTask.instruction,
          ...(!source.dispatch && restoredTask.assignment_context ? { assignmentContext: restoredTask.assignment_context } : {}),
          ...(restoredTask.after?.length ? { completedPredecessorTaskIds: restoredTask.after.slice() } : {}),
        } : {}),
        ...(predecessorHandoff ? {
          predecessorContext: resumeContext ?? predecessorHandoff.context,
          predecessorResults: predecessorHandoff.results,
          predecessorHistoryRecords: predecessorHandoff.historyRecords,
        } : {}),
        ...(typeof retryGoal === 'string'
          ? { orchestrationGoal: boundOrchestrationGoal(retryGoal) } : {}),
        ...((failed.orchestration_request_history || source.orchestration_request_history)
          ? { orchestrationRequestHistory: failed.orchestration_request_history || source.orchestration_request_history } : {}),
        ...(commanderRetryContinuation ? {
          source_message_id: commanderGoal!.id,
          commanderRetryContinuation,
        } : {}),
        ...(mode === 'resume' ? {
          resumeActiveTurn: true,
          ...(!cliRuntime ? { expectedResumeTurn: {
            activeTurnId: activeTurnId ?? null,
            nextTurnId: context?.nextTurnId ?? null,
          } } : {}),
        } : {}),
        ...(mode === 'restart' && !cliRuntime ? { expectedResumeTurn: { activeTurnId: null } } : {}),
        ...(mode !== 'recover' ? { retryFallback: {
          modelText: fallbackText,
          originalMessageId: request.id,
          ...(resumeContext !== undefined ? { predecessorContext: predecessorHandoff!.context } : {}),
          ...recoveryResources,
          ...(updates.length ? { steerMessageIds: updates.map(row => row.id) } : {}),
          ...(updates.length && fallbackSelections.length ? { useSelections: fallbackSelections } : {}),
          ...(cliRuntime ? { cli: cliRuntime } : {}),
          ...(mode === 'restart' && cliRuntime && failed.failure_code === 'cli_session_start_timeout'
            && failed.execution_not_started === true ? { preserveCliSession: true as const } : {}),
        } } : {}),
        ...(useSelections.length ? { use_selections: useSelections } : {}),
        ...attemptResources,
      },
    },
  };
}

export interface RetryFailedTurnResult {
  ok: boolean;
  mode?: FailedTurnRetryMode;
  msg?: GroupMessage;
  error?: string;
  /** The error is the localized, app-owned recovery message. */
  retry_unavailable?: true;
  /** An exception prevented confirming whether retry admission took place. */
  retry_unconfirmed?: true;
  /** The same failed bubble already has a queued/running retry; nothing was
   * enqueued or persisted. Not an error: the user's intent is already
   * pending on the board. */
  already_pending?: boolean;
}

/** Board statuses that still own a pending execution. The terminal set is
 * `done | stopped | failed | cancelled` (task_board.ts); listing the pending
 * side keeps an unknown future status fail-open (a duplicate retry rather
 * than a bubble that can never be retried). */
const PENDING_RETRY_TASK_STATUSES: ReadonlySet<string> = new Set([
  'queued', 'running', 'waiting_input', 'blocked',
]);
/** failed-message key -> source message id of the retry task that was
 * accepted for it. Memory-only on purpose: a process restart cancels every
 * live board row, so there is never a pending retry to remember across it. */
const _acceptedRetries = new Map<string, string>();
/** Keys whose resolve + enqueue has not returned yet (a double-click lands
 * before the first retry reaches the board). */
const _retriesInFlight = new Set<string>();

function retryDedupeKey(userId: string, cid: string, failedMessageId: string): string {
  return [userId, cid, failedMessageId].join(' ');
}

async function _retryStillPending(userId: string, cid: string, retryMsgId: string): Promise<boolean> {
  try {
    const rows = await busListConversationTasks(userId, cid);
    // Editing a queued retry detaches its retry lineage but reuses the bubble id.
    return rows.some((row) => row.source_msg_id === retryMsgId && !row.instruction_revision
      && PENDING_RETRY_TASK_STATUSES.has(row.status));
  } catch (err) {
    log.warn('retry dedupe board lookup failed', { error: logErrorRef(err) });
    return false;
  }
}

/** Test-only: forget accepted/in-flight retry keys between isolated runs. */
export function _resetFailedTurnRetryDedupeForTest(): void {
  _acceptedRetries.clear();
  _retriesInFlight.clear();
}

export async function retryFailedTurn(
  input: RetryFailedTurnInput,
): Promise<RetryFailedTurnResult> {
  // One failed bubble owns at most one pending retry. A second Retry while
  // that retry is still queued/running (or still being resolved) is a no-op
  // at this boundary so a double-click cannot enqueue two tasks, persist two
  // "Retry" user messages, and run two model turns for one prompt.
  const key = retryDedupeKey(input.userId, input.cid, input.failedMessageId);
  if (_retriesInFlight.has(key)) return { ok: true, already_pending: true };
  _retriesInFlight.add(key);
  try {
    const accepted = _acceptedRetries.get(key);
    if (accepted) {
      if (await _retryStillPending(input.userId, input.cid, accepted)) {
        log.info('failed-turn retry already pending', { cid: maskId(input.cid) });
        return { ok: true, already_pending: true };
      }
      _acceptedRetries.delete(key);
    }
    const resolved = await resolveFailedTurnRetry(input);
    if (!resolved.ok) return resolved;
    const params = resolved.value.enqueue;
    const msg = await enqueue(params);
    _acceptedRetries.set(key, msg.id);
    return { ok: true, msg, mode: resolved.value.mode };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === FAILED_TURN_RETRY_ACTOR_UNAVAILABLE) {
      return retryRestoreUnavailable(input.userId, 'retry_actor_unavailable');
    }
    log.error('failed-turn retry failed', { error: logErrorRef(err) });
    return { ok: false, error: (err as Error).message || String(err), retry_unconfirmed: true };
  } finally {
    _retriesInFlight.delete(key);
  }
}

// ── Abort + drop ─────────────────────────────────────────────────────────

export async function abort(userId: string, cid: string, options?: { keepQueue?: boolean }):
  Promise<{ ok: boolean; stopped_sources?: StoppedComposerSource[] }> {
  const stoppedSources = await busAbort(userId, cid, options);
  return { ok: true, ...(options?.keepQueue ? { stopped_sources: stoppedSources ?? [] } : {}) };
}

export async function dropConv(userId: string, cid: string): Promise<void> {
  await busDropConv(userId, cid);
  // purgeGroupDir removes the whole group dir recursively — tasks.json
  // (the conversation task board snapshot) goes with it.
  await purgeGroupDir(userId, cid);
}

// ── Conversation task board (list + queued/running cancel) ───────────────

export async function listTasks(userId: string, cid: string) {
  if (!safeId(cid)) return { ok: false as const, error: 'invalid cid', tasks: [], planning: [] };
  const [tasks, recoveries] = await Promise.all([busListConversationTasks(userId, cid), listTaskRecoveries(userId, cid)]);
  const recoveredRows = [
    ...recoveries.messages.map(({ message, recipient }) => ({
      task_id: message.id, assignee: recipient.id, instruction: message.text,
      created_at: message.ts, created_by: 'user', status: 'recovered',
    })),
    ...tasks.filter(task => recoveries.plannedIds.has(task.task_id) && canRestorePlannedTask(task)).map(task => ({
      ...task, status: 'recovered', planned_recovery: true,
    })),
  ];
  return { ok: true as const, tasks, planning: busListPlanningDispatches(userId, cid),
    ...(recoveredRows.length ? { recovered: recoveredRows } : {}) };
}

// Retire the old selection before the queue stops hiding it from the composer.
// A failed edit still has its queue record and files, and can be retried.
async function releaseQueuedSelections(
  userId: string, cid: string, taskId: string, recovered: GroupMessage | undefined,
  keep: readonly string[] = [],
) {
  const owner = recovered ?? (await busListConversationTasks(userId, cid)).find(task =>
    task.task_id === taskId && task.created_by === 'user' && task.status === 'queued');
  const removed = owner?.attachments?.filter(name => !keep.includes(name));
  if (removed?.length) {
    const { releaseAttachmentSelections } = await import('../chat_attachments');
    await releaseAttachmentSelections(userId, cid, removed);
  }
}

export async function cancelTask(userId: string, cid: string, taskId: string) {
  if (!safeId(cid) || !safeId(taskId)) {
    return { ok: false as const, error: 'invalid arguments' };
  }
  return fileEditLock(path.join(queuedMessageRecoveryDir(userId, cid), taskId)).runExclusive(async () => {
    const recovered = (await listQueuedMessageRecoveries(userId, cid)).find(record => record.message.id === taskId);
    await releaseQueuedSelections(userId, cid, taskId, recovered?.message);
    if (recovered) {
      await forgetQueuedMessage(userId, cid, taskId);
      return { ok: true, scope: 'queued' as const };
    }
    const result = await busCancelConversationTask(userId, cid, taskId);
    if (result.error !== 'not_cancellable' || !await readPlannedRecovery(userId, cid, taskId)) return result;
    await forgetPlannedRecovery(userId, cid, taskId);
    return { ok: true, scope: 'queued' as const };
  });
}

export async function sendTaskNow(userId: string, cid: string, taskId: string, restorePlan = false) {
  if (!safeId(cid) || !safeId(taskId)) {
    return { ok: false as const, error: 'invalid arguments' };
  }
  if (restorePlan) {
    return fileEditLock(path.join(queuedMessageRecoveryDir(userId, cid), taskId))
      .runExclusive(() => busRestorePlannedTask(userId, cid, taskId));
  }
  return busSendConversationTaskNow(userId, cid, taskId);
}

export async function beginTaskEdit(userId: string, cid: string, taskId: string) {
  if (!safeId(cid) || !safeId(taskId)) return { ok: false, error: 'invalid arguments' };
  const live = busBeginConversationTaskEdit(userId, cid, taskId);
  if (live.ok) return live;
  const recovered = (await listQueuedMessageRecoveries(userId, cid)).find(record => record.message.id === taskId);
  return recovered ? { ok: true, ...recovered, recovered: true } : live;
}

export function cancelTaskEdit(userId: string, cid: string, taskId: string) {
  if (!safeId(cid) || !safeId(taskId)) return { ok: false, error: 'invalid arguments' };
  return busCancelConversationTaskEdit(userId, cid, taskId);
}

export async function editTask(
  userId: string, cid: string, taskId: string, instruction: string, expectedInstruction: string,
  resources?: Pick<SendInput, 'attachments' | 'references' | 'use_selections' | 'model_text' | 'queue_parts' | 'todo_cards'>,
) {
  if (!safeId(cid) || !safeId(taskId) || typeof instruction !== 'string'
    || !instruction.trim() || typeof expectedInstruction !== 'string') {
    return { ok: false as const, error: 'invalid arguments' };
  }
  if (resources && ((resources.model_text !== undefined && typeof resources.model_text !== 'string')
    || (resources.queue_parts !== undefined && !Array.isArray(resources.queue_parts))
    || (resources.todo_cards !== undefined && !Array.isArray(resources.todo_cards))
    || !Array.isArray(resources.attachments)
    || resources.attachments.some((name) => typeof name !== 'string' || !name || /[/\\\0]/.test(name) || name === '.' || name === '..')
    || !Array.isArray(resources.references) || !Array.isArray(resources.use_selections))) {
    return { ok: false, error: 'invalid arguments' };
  }
  return fileEditLock(path.join(queuedMessageRecoveryDir(userId, cid), taskId)).runExclusive(async () => {
    const recovered = (await listQueuedMessageRecoveries(userId, cid)).find(record => record.message.id === taskId);
    if (recovered) {
      if (recovered.message.text !== expectedInstruction) return { ok: false as const, error: 'edit_conflict' };
      const attachments = resources?.attachments ?? recovered.message.attachments;
      const { resolveAttachmentAbsPath } = await import('../chat_attachments');
      if (attachments?.some(name => !resolveAttachmentAbsPath(userId, cid, name).ok)) {
        return { ok: false as const, error: 'attachment_unavailable' };
      }
      await releaseQueuedSelections(userId, cid, taskId, recovered.message, attachments);
      const result = await send({ userId, cid, text: instruction,
        forceTo: [recovered.recipient.id], queuedRecoveryId: taskId, client_msg_id: `queue-recovery-${taskId}`,
        attachments, use_selections: resources?.use_selections ?? recovered.message.use_selections,
        queue_parts: resources ? resources.queue_parts : recovered.queue_parts,
        references: resources?.references ?? recovered.message.references,
        todo_cards: resources?.todo_cards ?? recovered.message.todo_cards,
        model_text: resources ? resources.model_text : recovered.message.model_text,
      });
      const message = result.msg as (GroupMessage & { persisted?: boolean }) | undefined;
      if (result.ok && message?.persisted !== true && !isActiveQueuedMessage(userId, cid, taskId)) {
        return { ok: false as const, error: 'not_queued' };
      }
      return result;
    }
    const resolved = resources ? { attachments: resources.attachments,
      ...(resources.model_text?.trim() ? { model_text: resources.model_text } : {}),
      use_selections: resources.use_selections,
      references: await resolveMessageReferences(userId, resources.references, cid),
      ...(resources.todo_cards ? { todo_cards: await resolveChatTodoCards(userId, resources.todo_cards) } : {}),
    } : undefined;
    if (resolved) await releaseQueuedSelections(userId, cid, taskId, undefined, resolved.attachments);
    return busEditConversationTask(userId, cid, taskId, instruction, expectedInstruction, resolved, resources?.queue_parts);
  });
}

export async function setTaskAfter(
  userId: string,
  cid: string,
  taskId: string,
  afterTaskId: string | null,
) {
  if (!safeId(cid) || !taskId || typeof taskId !== 'string') {
    return { ok: false as const, error: 'invalid arguments' };
  }
  return busSetConversationTaskAfter(userId, cid, taskId, afterTaskId);
}

export async function resumeBlockedTask(userId: string, cid: string, taskId: string) {
  if (!safeId(cid) || !taskId || typeof taskId !== 'string') {
    return { ok: false as const, error: 'invalid arguments' };
  }
  return busResumeBlockedTask(userId, cid, taskId);
}

export async function reorderTask(
  userId: string,
  cid: string,
  taskId: string,
  beforeTaskId: string | null,
) {
  if (!safeId(cid) || !taskId || typeof taskId !== 'string') {
    return { ok: false as const, error: 'invalid arguments' };
  }
  return busReorderConversationTask(userId, cid, taskId, beforeTaskId);
}

export async function reassignTask(
  userId: string,
  cid: string,
  taskId: string,
  assigneeId: string,
) {
  if (!safeId(cid) || !taskId || typeof taskId !== 'string' || !assigneeId || typeof assigneeId !== 'string') {
    return { ok: false as const, error: 'invalid arguments' };
  }
  return busReassignConversationTask(userId, cid, taskId, assigneeId);
}

/** Validate the requested recipient against the live local conversation scope. */
export async function validateFloor(userId: string, cid: string, actorId: string | string[]) {
  if (!safeId(cid)) return { ok: false as const, error: 'invalid cid' };
  const ids = [...new Set((Array.isArray(actorId) ? actorId : [actorId])
    .map((id) => String(id || '').trim()))];
  if (!ids.length) ids.push(COMMANDER_ID);
  const recipients = ids.filter(id => id !== COMMANDER_ID);
  if (recipients.some(id => !safeId(id))) return { ok: false as const, error: 'invalid actor' };
  if (recipients.length) {
    try {
      const agentsFeat = await import('../agents');
      const { getConversation } = await import('../chats');
      const projects = await import('../projects');
      const projectId = (await getConversation(userId, cid))?.project_id;
      if (projectId) {
        const scope = await projects.resolveProjectScope(userId, projectId);
        if (scope && recipients.some(id => !scope.agents.includes(id))) {
          return { ok: false as const, error: 'unknown agent' };
        }
      }
      for (const id of recipients) {
        const agent = await agentsFeat.getAgent(id);
        if (!agent || agent.enabled === false) return { ok: false as const, error: 'unknown agent' };
      }
    } catch {
      return { ok: false as const, error: 'unknown agent' };
    }
  }
  return { ok: true as const, ids };
}

/** Apply an explicit choice from the conversation composer. */
export async function setFloor(userId: string, cid: string, actorId: string | string[]) {
  const target = await validateFloor(userId, cid, actorId);
  if (!target.ok) return target;
  await seedReservedActors(userId, cid);
  const state = await setActiveRecipients(userId, cid, target.ids, 'user_selection');
  log.info(`floor set via chip user=${maskId(userId)} cid=${maskId(cid)} recipients=${target.ids.length}`);
  return { ok: true as const, state };
}

// ── Members + plan ───────────────────────────────────────────────────────

export async function listMembers(
  userId: string,
  cid: string,
  projectIdHint?: string | null,
) {
  if (!safeId(cid)) return { ok: false, error: 'invalid cid', actors: [] };
  await seedReservedActors(userId, cid, projectIdHint);
  const m = await readMembers(userId, cid, projectIdHint);
  // Enrich agent actors with the current `interactive` flag so the renderer
  // can decide on its own whether to auto-target the input box at this agent
  // when its plan step goes in_progress. Read from the live agent file each
  // call (no caching) — agents.ts maintains its own list cache so the read
  // is cheap, and "interactive follows the agent's current spec" is the
  // contract.
  const agentsFeat = await import('../agents');
  const enriched = await Promise.all(m.actors.map(async (a) => {
    if (a.kind !== 'agent') return a;
    try {
      const ag = await agentsFeat.getAgent(a.id);
      return ag && ag.interactive === true ? { ...a, interactive: true } : a;
    } catch {
      return a;
    }
  }));
  return { ok: true, actors: enriched };
}

// ── Streaming events ─────────────────────────────────────────────────────

export async function* streamEvents(
  userId: string, cid: string, opts: { abortSignal?: AbortSignal } = {},
): AsyncGenerator<GroupEvent | { type: 'done' }, void, unknown> {
  if (!safeId(cid)) {
    yield { type: 'done' };
    return;
  }

  // Subscribe FIRST — before any await — so events fired during the seed
  // (or any concurrent enqueue / worker activity) get buffered, not lost.
  // The earlier "await seedReservedActors → subscribe" order had a window
  // where the recipient worker could wake on the same microtask cycle as
  // a `groupChat.send(...)` caller and emit state_changed / process events
  // before the listener was attached.
  const buf: GroupEvent[] = [];
  let wake: (() => void) | null = null;
  let cancelled = false;

  const unsub = subscribe(userId, cid, (ev) => {
    buf.push(ev);
    const w = wake; wake = null; w?.();
  });

  const onAbort = () => { cancelled = true; const w = wake; wake = null; w?.(); };
  if (opts.abortSignal) {
    if (opts.abortSignal.aborted) cancelled = true;
    else opts.abortSignal.addEventListener('abort', onAbort, { once: true });
  }

  // Seed reserved actors AFTER subscribing — idempotent if `groupChat.send`
  // already ran it; safe if not (keeps `streamEvents` usable as a
  // standalone subscription channel from `groupChat.events` IPC).
  try { await seedReservedActors(userId, cid); }
  catch (err) { log.warn(`seed actors failed user=${userId} cid=${cid}: ${(err as Error).message}`); }

  try {
    while (!cancelled) {
      while (buf.length) {
        yield buf.shift()!;
      }
      if (cancelled) break;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  } finally {
    try { unsub(); } catch { /* ignore */ }
    if (opts.abortSignal) opts.abortSignal.removeEventListener?.('abort', onAbort);
    yield { type: 'done' };
  }
}

// ── Form submission ──────────────────────────────────────────────────────

export interface MarkFormSubmittedInput {
  userId: string; cid: string; msgId: string;
  formId: string;
  values: Record<string, unknown>;
  /** Desktop submits through the normal conversation send after preparation. */
  prepareDelivery?: boolean;
}

type CodingProjectDirFormUpdate = {
  projectDir: string;
  oldDir: string;
  oldExplicit: boolean;
  oldPending?: string;
  oldAgentId?: string;
};

async function _prepareCodingProjectDirFormUpdate(
  userId: string,
  cid: string,
  target: GroupMessage,
  values: Record<string, unknown>,
): Promise<
  { ok: true; update: CodingProjectDirFormUpdate | null }
  | { ok: false; error: string }
> {
  const projectDirField = target.form?.fields.find((field) => field.id === 'project_dir');
  if (!projectDirField || !target.form) return { ok: true, update: null };

  let agentsFeat: typeof import('../agents');
  let agent: Awaited<ReturnType<typeof import('../agents')['getAgent']>>;
  try {
    agentsFeat = await import('../agents');
    agent = await agentsFeat.getAgent(target.form.agent_id);
  } catch (err) {
    log.warn('form-submit project directory agent lookup failed', { error: logErrorSummary(err) });
    return { ok: false, error: t('errors.dir_not_exists') };
  }
  const cli = agent?.runtime?.kind === 'cli' ? agent.runtime.cli : '';
  if (!agentsFeat.cliIsCodingAgent(cli)) return { ok: true, update: null };

  // Unchanged controls may be omitted from submitted values, so resolve the
  // effective value the same way encodeSubmission does: explicit value first,
  // then the field default. A coding cwd is host state, not model prose; only
  // an absolute path to an existing directory is allowed across this boundary.
  const raw = Object.prototype.hasOwnProperty.call(values || {}, 'project_dir')
    ? values.project_dir
    : projectDirField.default;
  if (typeof raw !== 'string' || !raw.trim() || !path.isAbsolute(raw.trim())) {
    return { ok: false, error: t('errors.dir_not_exists') };
  }
  const projectDir = path.resolve(raw.trim());
  const inspection = inspectCodingDirectory(projectDir);
  if (inspection.kind !== 'available') {
    return { ok: false, error: t(inspection.kind === 'denied' ? 'errors.cli_directory_denied'
      : inspection.kind === 'unavailable' ? 'errors.cli_directory_unavailable'
      : inspection.code === 'ENOTDIR' ? 'errors.path_not_dir' : 'errors.dir_not_exists') };
  }

  try {
    const previous = await readState(userId, cid);
    return {
      ok: true,
      update: {
        projectDir,
        oldDir: previous.coding_project_dir || '',
        oldExplicit: previous.coding_project_dir_explicit === true,
        oldPending: previous.coding_project_dir_pending,
        oldAgentId: previous.coding_project_dir_agent_id,
      },
    };
  } catch (err) {
    log.warn('form-submit project directory state lookup failed', { error: logErrorSummary(err) });
    return { ok: false, error: t('errors.dir_not_exists') };
  }
}

/**
 * Mutate the canonical message that owns this form to mark it submitted.
 * Does **not** enqueue a follow-up
 * user→agent message — the renderer is responsible for replaying the
 * encoded submission through the normal send-stream pipeline so the UI
 * gets a user bubble + subscribes to the agent's reply stream. Doing both
 * here would either dispatch silently (no renderer subscription = lost
 * events) or double-enqueue (if renderer also sends).
 *
 * Returns the encoded submission text and the recipient actor id so the
 * renderer can fire the send without re-encoding client-side. Agent-owned
 * forms route back to that agent; user-owned plan forms route to `@user`
 * so the executor can close the user step without waking commander.
 */
type FormSubmissionResult = {
  ok: boolean;
  error?: string;
  submission?: { text: string; agent_id: string };
};

async function _buildFormSubmissionResult(
  target: GroupMessage,
  values: Record<string, unknown>,
): Promise<FormSubmissionResult> {
  if (!target.form) return { ok: false, error: 'form not found' };
  const agentId = target.form.agent_id;
  const encoded = encodeSubmission(
    { form_id: target.form.form_id, agent_id: agentId, fields: target.form.fields },
    values,
  );
  // `buildMention` keeps the display name verbatim (whitespace included);
  // falling back to the id keeps the dispatch working if the agent was
  // renamed/disabled between form emit and submit. User-owned plan forms
  // deliberately keep `@user`: it is stripped from persisted text while
  // routing the replay to the user actor, which lets plan reconciliation
  // consume the answer without starting a commander turn.
  let mention = buildMention(agentId);
  if (agentId !== USER_ID) {
    try {
      const agentsFeat = await import('../agents');
      const ag = await agentsFeat.getAgent(agentId);
      if (ag && ag.name) mention = buildMention(ag.name);
    } catch (err) {
      log.warn('form-submit name lookup failed', {
        agent_id: maskId(agentId),
        error: logErrorSummary(err),
      });
    }
  }
  // Newline (not space) between the @-mention and the bullet list so the
  // markdown renderer treats them as a paragraph followed by a list. With a
  // space, the leading `- ` of the first bullet sits inline with the mention
  // and gets parsed as a hyphen in prose, dropping the first field out of
  // the list and leaving subsequent bullets visually orphaned.
  return { ok: true, submission: { text: `${mention}\n${encoded}`, agent_id: agentId } };
}

function deliveredFormAnswers(messages: readonly GroupMessage[], keys: ReadonlySet<string>): Map<string, GroupMessage> {
  const answers = new Map<string, GroupMessage>();
  for (let index = messages.length - 1; index >= 0 && answers.size < keys.size; index -= 1) {
    const message = messages[index];
    if (message?.from !== USER_ID || message.deleted_at) continue;
    const answer = decodeSubmission(message.text);
    if (!answer || !message.to?.includes(answer.agent_id)) continue;
    const key = `${answer.agent_id}:${answer.form_id}`;
    if (keys.has(key) && !answers.has(key)) answers.set(key, message);
  }
  return answers;
}

function formWithDeliveryReceipt(form: ChatFormPayload, message: GroupMessage): ChatFormPayload {
  const { submission_pending: _, ...saved } = form;
  return { ...saved, submitted: true, submitted_at: message.ts, submission_message_id: message.id };
}

async function deliverFormAnswer(input: SendInput, answer: NonNullable<ReturnType<typeof decodeSubmission>>): Promise<SendResult> {
  const { userId, cid } = input;
  const file = mainJsonlFile(userId, cid);
  const unavailable: SendResult = rejectSend('form_unavailable', t('errors.task_restore_unavailable'));
  return fileEditLock(`${file}.form-delivery-${answer.form_id}`).runExclusive(async () => {
    const queued = await queuedUserMessages(userId, cid);
    const rows = await readJsonl<GroupMessage>(file, 100_000, { strict: true });
    const index = rows.findIndex(row => row?.form?.form_id === answer.form_id && !row.deleted_at);
    const question = rows[index];
    const form = question?.form;
    if (!form || form.closed_by_reply || form.agent_id !== answer.agent_id || (!form.submitted && !form.submission_pending)
      || !isDeepStrictEqual(form.values || {}, answer.values)) return unavailable;

    const key = `${form.agent_id}:${form.form_id}`;
    const keys = new Set([key]);
    const persisted = deliveredFormAnswers(rows, keys).get(key);
    if (persisted) return { ok: true, msg: persisted };
    if (form.submitted && form.submission_message_id) return { ok: true };
    const waiting = deliveredFormAnswers(queued, keys).get(key);
    if (waiting) return { ok: true, msg: { ...waiting, persisted: false } as GroupMessage };
    if (input.forceTo?.length && (input.forceTo.length !== 1 || input.forceTo[0] !== form.agent_id)) return unavailable;

    const result = await sendUserMessage({ ...input, forceTo: [form.agent_id], steerActiveTurn: false,
      ...(question.region_item ? { region_reply_to: question.id } : {}) }, {
      ...(form.agent_id !== USER_ID && question.task_id ? { taskId: question.task_id } : {}),
      persisted: async (message) => {
        try {
          const updated = await rewriteJsonlLine<GroupMessage>(file, index, (record) => {
            if (record?.id !== question.id || record.deleted_at || record.form?.form_id !== form.form_id
              || record.form.submission_message_id || record.form.closed_by_reply) return null;
            return { ...record, form: formWithDeliveryReceipt(record.form, message) };
          });
          if (!updated.ok) log.warn('form delivery receipt could not update the saved form');
        } catch (error) {
          // The answer owns the durable receipt. History can still present it
          // if this derived stamp could not be written.
          log.warn('form delivery stamp write failed', { error: logErrorSummary(error) });
        }
      },
    });
    if (result.ok && (result.msg as (GroupMessage & { persisted?: boolean }) | undefined)?.persisted === false) {
      const queuedAnswer = deliveredFormAnswers(await queuedUserMessages(userId, cid), keys).get(key);
      if (!queuedAnswer) {
        const history = await readJsonl<GroupMessage>(file, 100_000, { strict: true });
        if (!deliveredFormAnswers(history, keys).has(key)) return unavailable;
      }
    }
    return result;
  });
}

/** Keep the rendering of a staged answer consistent with the original
 * user message. Pre-existing submitted forms reopen only when their exact
 * task still waits for that same form and no answer has reached it. */
export async function projectFormDelivery(userId: string, cid: string, history: GroupMessage[]): Promise<GroupMessage[]> {
  const staged = history.filter(row => row.form?.submission_pending && !row.form.closed_by_reply);
  const possibleLegacy = history.filter(row => row.form?.submitted && !row.form.closed_by_reply && !row.form.submission_message_id && row.task_id);
  if (!staged.length && !possibleLegacy.length) return history;
  const waiting = possibleLegacy.length ? await busListConversationTasks(userId, cid) : [];
  const candidates = new Set([...staged, ...possibleLegacy.filter(row => waiting.some(task =>
    task.task_id === row.task_id && (task.status === 'waiting_input' || task.status === 'running')
      && task.resume?.form_id === row.form?.form_id,
  ))]);
  if (!candidates.size) return history;
  let answers: Map<string, GroupMessage>;
  try {
    const queued = await queuedUserMessages(userId, cid);
    const rows = await readJsonl<GroupMessage>(mainJsonlFile(userId, cid), 100_000, { strict: true });
    const keys = new Set(Array.from(candidates, row => `${row.form!.agent_id}:${row.form!.form_id}`));
    answers = deliveredFormAnswers([...queued, ...history, ...rows], keys);
  } catch (error) {
    log.warn('form answer receipts could not be read for history', { error: logErrorSummary(error) });
    return history;
  }
  return history.map(row => {
    if (!candidates.has(row) || !row.form) return row;
    const receipt = answers.get(`${row.form.agent_id}:${row.form.form_id}`);
    if (receipt) return { ...row, form: formWithDeliveryReceipt(row.form, receipt) };
    return { ...row, form: { ...row.form, submitted: false, submission_pending: true } };
  });
}

async function _restoreProjectDirAfterFailedFormCommit(
  userId: string,
  cid: string,
  update: CodingProjectDirFormUpdate | null,
): Promise<void> {
  if (!update) return;
  try {
    await setCodingProjectDir(userId, cid, update.oldDir || update.oldPending || '', {
      explicit: update.oldExplicit, needsConfirmation: !!update.oldPending, agentId: update.oldAgentId,
    });
  } catch (err) {
    log.error('form-submit project directory rollback failed', { error: logErrorSummary(err) });
  }
}

export async function markFormSubmittedAndDispatch(
  input: MarkFormSubmittedInput,
): Promise<FormSubmissionResult> {
  const { userId, cid, msgId, formId } = input;
  const values = input.values || {};
  if (!safeId(cid)) return { ok: false, error: 'invalid cid' };

  const file = mainJsonlFile(userId, cid);
  // A lost HTTP response or a double click may retry the same form. Serialize
  // the complete host-side commit so exactly one caller mutates state/session
  // and later identical callers receive the same replay payload idempotently.
  return fileEditLock(`${file}.form-submit`).runExclusive(async () => {
    const all = await readJsonl<GroupMessage>(file, 100_000);
    const idx = all.findIndex((m) => m.id === msgId);
    if (idx < 0) return { ok: false, error: 'message not found' };
    const target = all[idx];
    if (!target.form || target.form.form_id !== formId) {
      return { ok: false, error: 'form id mismatch' };
    }
    if (target.form.closed_by_reply) return { ok: false, error: t('errors.task_restore_unavailable') };

    if (target.form.submitted || target.form.submission_pending) {
      const storedValues = target.form.values && typeof target.form.values === 'object'
        ? target.form.values
        : {};
      if (!isDeepStrictEqual(storedValues, values)) {
        return { ok: false, error: 'form already submitted with different values' };
      }
      return _buildFormSubmissionResult(target, storedValues);
    }

    if (target.task_id && target.form.agent_id !== USER_ID) {
      const task = (await busListConversationTasks(userId, cid)).find(row => row.task_id === target.task_id);
      if (!task || task.assignee !== target.form.agent_id || !['waiting_input', 'running'].includes(task.status)
        || (task.resume?.form_id && task.resume.form_id !== formId)) {
        return { ok: false, error: t('errors.task_restore_unavailable') };
      }
    }
    if (target.form.agent_id !== USER_ID) {
      const agent = await (await import('../agents')).getAgent(target.form.agent_id);
      if (agent?.runtime?.kind === 'cli') {
        try { await assertCliFormTaskSource(userId, cid, agent, target.form, all); }
        catch (error) {
          if ((error as { code?: string })?.code !== 'E_FORM_TASK_UNAVAILABLE') throw error;
          return { ok: false, error: t('errors.task_restore_unavailable') };
        }
      }
    }

    // Validate host-affecting form values before touching state or history.
    // Invalid/stale paths therefore leave the operation retryable.
    const projectDirPreparation = await _prepareCodingProjectDirFormUpdate(
      userId,
      cid,
      target,
      values,
    );
    if (!projectDirPreparation.ok) return projectDirPreparation;
    if (!validateFormAnswers(target.form.fields, values)) {
      return { ok: false, error: t('errors.form_input_invalid') };
    }

    const agentId = target.form.agent_id;

    if (target.form.configured_video_quote) {
      const choice = values.configured_video_decision;
      if (choice !== 'accept' && choice !== 'pause') return { ok: false, error: t('errors.form_input_invalid') };
      try {
        const { answerConfiguredQuote } = await import('../video_production_budget');
        const saved = await answerConfiguredQuote({
          userId, scope: cid, id: target.form.configured_video_quote,
          accepted: choice === 'accept', formMessageId: msgId,
        });
        if (!saved) return { ok: false, error: t('video_budget.stale') };
      } catch (err) {
        log.warn('video quote decision could not be saved', { error: logErrorSummary(err) });
        return { ok: false, error: t('errors.form_input_invalid') };
      }
    }

    // Coding-agent contract: commit the validated cwd before consuming the
    // form. A state write failure therefore has zero transcript/session side
    // effects. If a later transcript rewrite fails, restore the prior cwd and
    // original main record so the same form remains retryable.
    const projectDirUpdate = projectDirPreparation.update;
    if (projectDirUpdate) {
      try {
        await setCodingProjectDir(userId, cid, projectDirUpdate.projectDir, { explicit: true });
      } catch (err) {
        log.warn('form-submit project directory update failed', { error: logErrorSummary(err) });
        return { ok: false, error: t('errors.dir_not_exists') };
      }
    }

    const updated: ChatFormPayload = {
      ...target.form,
      values,
      ...(input.prepareDelivery
        ? { submitted: false, submission_pending: true as const }
        : { submitted: true, submitted_at: nowIso() }),
    };
    try {
      const mainResult = await rewriteJsonlLine<GroupMessage>(file, idx, (rec) => {
        if (!rec || rec.id !== msgId || rec.form?.submitted) return null;
        return { ...rec, form: updated };
      });
      if (mainResult.ok === false) throw new Error(mainResult.error);
    } catch (err) {
      await _restoreProjectDirAfterFailedFormCommit(userId, cid, projectDirUpdate);
      log.warn('form mark failed', { error: logErrorSummary(err) });
      return { ok: false, error: 'form submit failed' };
    }

    if (projectDirUpdate) {
      if (projectDirUpdate.oldDir
          && path.resolve(projectDirUpdate.oldDir) !== projectDirUpdate.projectDir) {
        // Session cleanup is best-effort: cwdFingerprint still guarantees the
        // next dispatch cannot resume a binding from the old directory.
        try {
          const cliSessions = await import('../local_agents/sessions');
          await cliSessions.clearForConversation(userId, cid);
          log.info('coding project directory changed from form; cleared CLI sessions');
        } catch (err) {
          log.warn('coding project directory changed but session cleanup failed', {
            error: logErrorSummary(err),
          });
        }
      } else {
        log.info('coding project directory set explicitly from form');
      }
    }

    log.info('form submitted', {
      user_id: maskId(userId),
      cid: maskId(cid),
      message_id: maskId(msgId),
      agent_id: maskId(agentId),
      field_count: target.form.fields.length,
    });
    // Expert-signals hook (plan §5 mount #4): one form_left_blank signal per
    // field the user didn't touch. Run only after the complete commit, and
    // never again for an idempotent response retry.
    (async () => {
      try {
        const { emitSignal } = await import('../expert_signals');
        const { buildFormLeftBlankSignals } = await import('../expert_signals/extractors/event');
        const signals = buildFormLeftBlankSignals({
          cid, aid: agentId, turn_id: msgId, msg_id: msgId,
          fields: target.form!.fields as any,
          values,
        });
        for (const sig of signals) emitSignal(userId, sig);
      } catch (err) {
        log.warn('expert-signals form_left_blank emit failed', {
          cid: maskId(cid),
          message_id: maskId(msgId),
          error: logErrorSummary(err),
        });
      }
    })();

    return _buildFormSubmissionResult({ ...target, form: updated }, values);
  });
}

// ── Marketplace install confirmation ────────────────────────────────────

export interface ResolveMarketplaceInstallRequestInput {
  userId: string;
  cid: string;
  msgId: string;
  requestId: string;
  decision: 'install' | 'skip';
}

function _xmlAttr(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function _marketplaceResultSummary(req: MarketplaceInstallRequest, status: 'installed' | 'skipped' | 'failed', error?: string): string {
  const name = req.name || req.id;
  const kind = req.kind === 'skill'
    ? t('marketplace_install_result.kind_skill')
    : t('marketplace_install_result.kind_agent');
  if (status === 'installed') {
    return t('marketplace_install_result.installed', { kind, name });
  }
  if (status === 'skipped') {
    return t('marketplace_install_result.skipped', { kind, name });
  }
  return t('marketplace_install_result.failed', { kind, name, error: error || 'unknown error' });
}

function _encodeMarketplaceInstallResult(
  req: MarketplaceInstallRequest,
  status: 'installed' | 'skipped' | 'failed',
  error?: string,
): string {
  const payload = {
    request_id: req.request_id,
    kind: req.kind,
    id: req.id,
    name: req.name,
    version: req.version,
    published_at: req.published_at,
    ...(typeof req.updated_at === 'number' ? { updated_at: req.updated_at } : {}),
    status,
    ...(error ? { error } : {}),
  };
  const json = JSON.stringify(payload, null, 2)
    .replace(/<\/marketplace-install-result/gi, '<\\/marketplace-install-result');
  return [
    _marketplaceResultSummary(req, status, error),
    `<marketplace-install-result request_id="${_xmlAttr(req.request_id)}" kind="${_xmlAttr(req.kind)}" id="${_xmlAttr(req.id)}" status="${_xmlAttr(status)}">`,
    json,
    '</marketplace-install-result>',
  ].join('\n');
}

async function _patchMarketplaceRequest(
  userId: string,
  cid: string,
  msgId: string,
  requestId: string,
  patch: Partial<MarketplaceInstallRequest>,
): Promise<{ ok: true; request: MarketplaceInstallRequest; message: GroupMessage } | { ok: false; error: string }> {
  const file = mainJsonlFile(userId, cid);
  const all = await readJsonl<GroupMessage>(file, 100_000);
  const idx = all.findIndex((m) => m.id === msgId);
  if (idx < 0) return { ok: false, error: 'message not found' };
  const target = all[idx];
  const requests = Array.isArray(target.marketplace_requests) ? target.marketplace_requests : [];
  const reqIdx = requests.findIndex((r) => r.request_id === requestId);
  if (reqIdx < 0) return { ok: false, error: 'request not found' };

  let updatedReq: MarketplaceInstallRequest | null = null;
  const r = await rewriteJsonlLine<GroupMessage>(file, idx, (rec) => {
    if (!rec || rec.id !== msgId || !Array.isArray(rec.marketplace_requests)) return null;
    const currentIdx = rec.marketplace_requests.findIndex((x) => x.request_id === requestId);
    if (currentIdx < 0) return null;
    const nextReqs = rec.marketplace_requests.slice();
    updatedReq = { ...nextReqs[currentIdx], ...patch };
    nextReqs[currentIdx] = updatedReq;
    return { ...rec, marketplace_requests: nextReqs };
  });
  if (r.ok === false || !updatedReq) return { ok: false, error: r.ok === false ? r.error : 'request update failed' };

  return { ok: true, request: updatedReq, message: r.record };
}

async function _autoBindInstalledMarketplaceResource(
  userId: string,
  cid: string,
  req: MarketplaceInstallRequest,
): Promise<void> {
  try {
    const chats = await import('../chats');
    const conv = await chats.getConversation(userId, cid);
    const projectId = (conv as any)?.project_id;
    if (typeof projectId !== 'string' || !projectId) return;
    if (req.kind !== 'agent') return;
    const projectsFeat = await import('../projects');
    await projectsFeat.addAgentBinding(userId, projectId, req.id);
    log.info(`auto-bound marketplace agent ${req.id} to project ${projectId} after install`);
  } catch (err) {
    log.warn(`marketplace install auto-bind failed user=${userId} cid=${cid} id=${req.id}: ${(err as Error).message}`);
  }
}

export async function resolveMarketplaceInstallRequest(
  input: ResolveMarketplaceInstallRequestInput,
): Promise<{
  ok: boolean;
  error?: string;
  request?: MarketplaceInstallRequest;
  install_error?: {
    kind?: MarketplaceInstallRequest['kind'];
    id: string;
    name: string;
    reason: string;
  };
  submission?: { text: string; agent_id: string };
}> {
  const { userId, cid, msgId, requestId, decision } = input;
  if (!safeId(cid)) return { ok: false, error: 'invalid cid' };
  if (!safeId(msgId) || !safeId(requestId)) return { ok: false, error: 'invalid request' };
  if (decision !== 'install' && decision !== 'skip') return { ok: false, error: 'invalid decision' };

  const file = mainJsonlFile(userId, cid);
  const all = await readJsonl<GroupMessage>(file, 100_000);
  const target = all.find((m) => m.id === msgId);
  const req = target?.marketplace_requests?.find((r) => r.request_id === requestId) || null;
  if (!target || !req) return { ok: false, error: 'request not found' };
  if (req.status !== 'pending') return { ok: false, error: 'request already resolved' };
  if (req.kind !== 'agent' && req.kind !== 'skill') return { ok: false, error: 'invalid request kind' };
  if (!safeId(req.id) || !req.version || !Number.isFinite(req.published_at)) {
    return { ok: false, error: 'invalid marketplace request payload' };
  }

  if (decision === 'skip') {
    const patched = await _patchMarketplaceRequest(userId, cid, msgId, requestId, {
      status: 'skipped',
      resolved_at: nowIso(),
    });
    if (!patched.ok) return patched;
    return {
      ok: true,
      request: patched.request,
      submission: {
        text: _encodeMarketplaceInstallResult(patched.request, 'skipped'),
        agent_id: COMMANDER_ID,
      },
    };
  }

  try {
    if (req.kind === 'agent') {
      await marketplace.installMarketplaceAgent(req.id, {
        version: req.version,
        published_at: req.published_at,
        ...(typeof req.updated_at === 'number' ? { updated_at: req.updated_at } : {}),
      }, { name: req.name });
    } else {
      await marketplace.installMarketplaceSkill(req.id, {
        version: req.version,
        published_at: req.published_at,
        ...(typeof req.updated_at === 'number' ? { updated_at: req.updated_at } : {}),
      }, { name: req.name });
    }
    await _autoBindInstalledMarketplaceResource(userId, cid, req);
    const patched = await _patchMarketplaceRequest(userId, cid, msgId, requestId, {
      status: 'installed',
      resolved_at: nowIso(),
    });
    const request = patched.ok
      ? patched.request
      : { ...req, status: 'installed' as const, resolved_at: nowIso() };
    if (patched.ok === false) {
      log.warn(`marketplace request status update failed after install user=${userId} cid=${cid} msgId=${msgId}: ${patched.error}`);
    }
    return {
      ok: true,
      request,
      submission: {
        text: _encodeMarketplaceInstallResult(request, 'installed'),
        agent_id: COMMANDER_ID,
      },
    };
  } catch (err) {
    const installInfo = marketplace.getMarketplaceInstallErrorInfo(err);
    const failedKind = installInfo.kind || req.kind;
    const failedName = installInfo.name || (failedKind !== req.kind ? installInfo.id : '') || req.name || req.id;
    const failedKindLabel = failedKind === 'skill'
      ? t('marketplace_install_result.kind_skill')
      : t('marketplace_install_result.kind_agent');
    const error = `${failedKindLabel}: ${failedName} - ${installInfo.reason}`;
    const patched = await _patchMarketplaceRequest(userId, cid, msgId, requestId, {
      status: 'failed',
      resolved_at: nowIso(),
      error,
    });
    const request = patched.ok ? patched.request : { ...req, status: 'failed' as const, resolved_at: nowIso(), error };
    return {
      ok: true,
      request,
      install_error: {
        kind: failedKind,
        id: installInfo.id || '',
        name: failedName,
        reason: installInfo.reason,
      },
      submission: {
        text: _encodeMarketplaceInstallResult(request, 'failed', error),
        agent_id: COMMANDER_ID,
      },
    };
  }
}

// ── Read messages (UI initial load) ──────────────────────────────────────

export async function readMessages(userId: string, cid: string, limit = 500,
  opts?: { strict?: boolean; includeDeleted?: boolean }): Promise<GroupMessage[]> {
  if (!safeId(cid)) return [];
  let messages: GroupMessage[];
  try {
    messages = await readJsonl<GroupMessage>(conversationMessageReadFile(userId, cid), limit, opts);
  } catch (error) {
    if (opts?.strict && (error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (opts?.strict && messages.some(msg => !msg || typeof msg !== 'object' || Array.isArray(msg))) {
    throw new Error('Conversation message is invalid');
  }
  return opts?.includeDeleted ? messages : messages.filter((msg) => !msg.deleted_at);
}

function _deletedMessageRevision(message: GroupMessage, deletedAt: string): GroupMessage {
  return {
    id: message.id,
    ts: message.ts,
    from: message.from,
    to: Array.isArray(message.to) ? message.to : [],
    text: '',
    deleted_at: deletedAt,
    deleted_by_user: true,
    _v: Math.max(0, Number(message._v) || 0) + 1,
  };
}

async function _tombstoneMessagesInFile(file: string, ids: ReadonlySet<string>, deletedAt: string): Promise<number> {
  if (!fs.existsSync(file)) return 0;
  const rows = await readJsonl<GroupMessage>(file, 100_000);
  let changed = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || !ids.has(row.id) || row.deleted_at) continue;
    const rewritten = await rewriteJsonlLine<GroupMessage>(file, index, (current) => {
      if (!current || current.id !== row.id || current.deleted_at) return null;
      return _deletedMessageRevision(current, deletedAt);
    });
    if (rewritten.ok) changed += 1;
  }
  return changed;
}

/** Delete visible messages as versioned tombstones in the canonical log.
 * Persistent model sessions are purged so the next turn is rebuilt from the
 * filtered canonical history rather than retaining deleted context. */
export async function deleteMessages(
  userId: string,
  cid: string,
  messageIds: string[],
): Promise<{ ok: boolean; deleted: string[]; error?: string }> {
  if (!safeId(cid)) return { ok: false, deleted: [], error: 'invalid cid' };
  const ids = Array.from(new Set((Array.isArray(messageIds) ? messageIds : [])
    .filter((id) => typeof id === 'string' && safeId(id)))).slice(0, 100);
  if (!ids.length) return { ok: false, deleted: [], error: 'no messages selected' };
  const runtime = await runtimeStatus(userId, cid);
  if (runtime.processing) return { ok: false, deleted: [], error: 'conversation is running' };

  const mainFile = conversationMessageReadFile(userId, cid);
  const mainRows = await readJsonl<GroupMessage>(mainFile, 100_000);
  const existing = new Set(mainRows
    .filter((msg) => ids.includes(msg.id) && !msg.deleted_at && !msg.dispatch)
    .map((msg) => msg.id));
  if (!existing.size) return { ok: false, deleted: [], error: 'messages not found' };

  const deletedAt = nowIso();
  const tombstoned = await _tombstoneMessagesInFile(mainFile, existing, deletedAt);
  if (tombstoned > 0) {
    // Remove the deleted text from global search. The rebuild runs on the
    // serialized index writer; searches drain that queue before querying.
    try {
      const search = await import('../search');
      void search.reindexChatConversation(userId, cid).catch((err) => {
        log.warn('message delete search reindex failed', { error: logErrorSummary(err) });
      });
    } catch (err) {
      log.warn('message delete search reindex unavailable', { error: logErrorSummary(err) });
    }
  }

  try {
    const members = await readMembers(userId, cid);
    const sessions = await import('../../model/core-agent/session-store');
    for (const actor of members.actors) {
      if (actor.kind !== 'commander' && actor.kind !== 'agent') continue;
      const sid = actorSessionId(cid, actor);
      sessions.evictSession(sid);
      sessions.deleteSessionFileForUser(userId, sid, { preserveToolResults: true });
    }
  } catch (err) {
    log.warn('message delete session reset failed', { userId, cid, error: logErrorRef(err) });
  }
  try {
    const cliSessions = await import('../local_agents/sessions');
    await cliSessions.clearForConversation(userId, cid);
  } catch (err) {
    log.warn('message delete cli session reset failed', { userId, cid, error: logErrorRef(err) });
  }

  log.info(`messages-deleted user=${userId} cid=${cid} count=${existing.size}`);
  return { ok: true, deleted: Array.from(existing) };
}
