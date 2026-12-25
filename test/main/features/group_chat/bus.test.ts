import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

function collectStringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(collectStringLeaves);
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).flatMap(collectStringLeaves);
  }
  return [];
}

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(), info: loggerMocks.info, warn: loggerMocks.warn, error: loggerMocks.error,
  }),
}));

const streamGate = vi.hoisted(() => ({
  releaseActiveTurn: null as null | (() => void),
}));
const streamProbe = vi.hoisted(() => ({
  messages: [] as string[],
  slowGate: null as Promise<void> | null,
  conversationHistories: [] as any[],
  readOnlyRoots: [] as string[][],
  historyResources: [] as any[][],
  dispatchResults: [] as string[],
  maxToolLoops: [] as Array<number | undefined>,
  toolLists: [] as Array<string[] | undefined>,
  images: [] as any[],
  requiredImages: [] as boolean[],
}));

// Mock the model client so `runTurn` doesn't try to do a real LLM call.
// `streamChatWithModel` returns an async iterator that yields one final
// event with empty text + a done event; bus interprets that as "done,
// no reply" and emits a "(no reply)" message. Good enough for the
// integration assertions here — we're testing routing / persistence /
// state, not actual model output.
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(_opts: any) {
    const submit = _opts.extraTools?.find((tool: any) => tool.name === 'submit_handoff');
    if (submit) await submit.execute({ summary: 'Prepared the requested first part.' }, { signal: _opts.abortSignal });
    const rawMessage = String(_opts?.message || '');
    const isCommanderTurn = String(_opts?.sessionId || '').startsWith('gconv-');
    streamProbe.messages.push(rawMessage);
    streamProbe.conversationHistories.push(_opts?.conversationHistory);
    streamProbe.readOnlyRoots.push(Array.isArray(_opts?.readOnlyExtraRoots) ? [..._opts.readOnlyExtraRoots] : []);
    streamProbe.historyResources.push(Array.isArray(_opts?.historyResources) ? [..._opts.historyResources] : []);
    streamProbe.maxToolLoops.push(typeof _opts?.maxToolLoops === 'number' ? _opts.maxToolLoops : undefined);
    streamProbe.toolLists.push(Array.isArray(_opts?.toolList) ? [..._opts.toolList] : undefined);
    streamProbe.images.push(_opts.images);
    streamProbe.requiredImages.push(_opts.requireImageInput === true);
    const message = rawMessage;
    if (message.includes('REGION_WAIT_A') || message.includes('REGION_ANSWER_A1')) {
      yield { type: 'event', event: { stream: 'agent_run_terminal', data: {
        result: 'success', terminal_status: 'waiting_input', run_kind: 'top_level',
      } } };
      yield { type: 'final', text: message.includes('REGION_ANSWER_A1') ? 'Which comparison period?' : 'Which reporting period?' };
      yield { type: 'done' };
      return;
    }
    if (message.includes('REGION_WAIT_B')) {
      if (isCommanderTurn) {
        yield { type: 'event', event: { stream: 'agent_run_terminal', data: {
          result: 'success', terminal_status: 'waiting_input', run_kind: 'top_level',
        } } };
        yield { type: 'final', text: 'Please specify the currency.' };
      } else {
        yield { type: 'final', text: 'Please specify the currency.\n<agent-input-form>\n'
          + JSON.stringify({ fields: [{ id: 'currency', label: 'Currency', type: 'text', required: true }] })
          + '\n</agent-input-form>' };
      }
      yield { type: 'done' };
      return;
    }
    if (message.includes('REGION_ANSWER_A2') || message.includes('REGION_ANSWER_B')) {
      yield { type: 'final', text: 'Region answer complete.' };
      yield { type: 'done' };
      return;
    }
    if (message.includes('REGION_ITEM_')) {
      if (message.includes('REGION_ITEM_THREE') && streamProbe.slowGate) await streamProbe.slowGate;
      if (message.includes('REGION_ITEM_TWO')
          && streamProbe.messages.filter(text => text.includes('REGION_ITEM_TWO')).length === 1) {
        yield { type: 'error', text: 'Synthetic region failure' };
      } else yield { type: 'final', text: 'Answer for ' + (message.includes('REGION_ITEM_ONE') ? 'one' : 'two') };
      yield { type: 'done' };
      return;
    }
    const reasoningMarker = 'REASONING_PROCESS_PERSISTENCE_TEST:';
    const reasoningIdx = message.indexOf(reasoningMarker);
    if (isCommanderTurn && reasoningIdx >= 0) {
      const encoded = message.slice(reasoningIdx + reasoningMarker.length).split(/\s/, 1)[0];
      const summary = Buffer.from(encoded, 'base64').toString('utf8');
      const splitAt = Math.floor(summary.length / 2);
      yield {
        type: 'event',
        event: {
          stream: 'reasoning',
          data: {
            phase: 'progress', id: 'reasoning-complete', chars: splitAt,
            summary_from: 0, summary_delta: summary.slice(0, splitAt), heartbeat: true,
          },
        },
      };
      yield {
        type: 'event',
        event: {
          stream: 'reasoning',
          data: {
            phase: 'progress', id: 'reasoning-complete', chars: summary.length,
            summary_from: splitAt, summary_delta: summary.slice(splitAt), heartbeat: true,
          },
        },
      };
      yield {
        type: 'event',
        event: {
          stream: 'reasoning',
          data: {
            phase: 'end', id: 'reasoning-complete', chars: summary.length, summary,
          },
        },
      };
      yield { type: 'final', text: 'Reasoning complete.' };
      yield { type: 'done' };
      return;
    }
    if (isCommanderTurn && message.includes('COMMANDER_BLOCKER_HANDOFF_TEST')) {
      const tool = (Array.isArray(_opts?.extraTools) ? _opts.extraTools : [])
        .find((candidate: any) => candidate?.name === 'hand_off_to');
      if (!tool) throw new Error('missing hand_off_to');
      const result = await tool.execute(
        { to: AGENT_NAME, message: 'AGENT_BLOCKER_RESULT_TEST' },
        { signal: new AbortController().signal },
      );
      streamProbe.dispatchResults.push(String(result?.content || ''));
      yield { type: 'final', text: '' };
      yield { type: 'done' };
      return;
    }
    if (isCommanderTurn && message.includes('COMMANDER_CLI_LEDGER_ROUTE_TEST')
      && !message.includes('<orchestration-resume>')) {
      const tool = (Array.isArray(_opts?.extraTools) ? _opts.extraTools : [])
        .find((candidate: any) => candidate?.name === 'hand_off_to');
      if (!tool) throw new Error('missing hand_off_to');
      const result = await tool.execute(
        {
          to: AGENT_NAME,
          message: 'CLI_LEDGER_TASK_TEST',
          resume: 'Continue the broader Commander workflow.',
        },
        { signal: new AbortController().signal },
      );
      streamProbe.dispatchResults.push(String(result?.content || ''));
      yield { type: 'final', text: '' };
      yield { type: 'done' };
      return;
    }
    if (message.includes('AGENT_BLOCKER_RESULT_TEST')) {
      yield {
        type: 'final',
        text: '当前不能继续：E_NARRATION_REPAIR_AUTHORIZATION_NOT_PERSISTED',
      };
      yield { type: 'done' };
      return;
    }
    if (isCommanderTurn && message.includes('COMMANDER_BLOCKER_FOLLOWUP_TEST')) {
      const history = JSON.stringify(_opts?.conversationHistory || null);
      if (
        history.includes(AGENT_NAME)
        && history.includes('E_NARRATION_REPAIR_AUTHORIZATION_NOT_PERSISTED')
      ) {
        yield {
          type: 'final',
          text: 'recognized the exact blocker from canonical history and chose the recovery independently of the prior dispatch shape',
        };
        yield { type: 'done' };
        return;
      }
      const tool = (Array.isArray(_opts?.extraTools) ? _opts.extraTools : [])
        .find((candidate: any) => candidate?.name === 'hand_off_to');
      if (!tool) throw new Error('missing hand_off_to');
      const result = await tool.execute(
        { to: AGENT_NAME, message: 'AGENT_BLOCKER_RESULT_TEST' },
        { signal: new AbortController().signal },
      );
      streamProbe.dispatchResults.push(String(result?.content || ''));
      yield { type: 'final', text: 'redispatched because blocker context was missing' };
      yield { type: 'done' };
      return;
    }
    if (message.includes('ARTIFACT_EVENT_TEST')) {
      _opts?.onArtifactCreated?.({ id: 'art-live-1', title: 'Live App' });
    }
    const nestedOutputMarker = 'NESTED_OUTPUT_VISIBILITY_TEST:';
    const nestedOutputIdx = message.indexOf(nestedOutputMarker);
    if (isCommanderTurn && nestedOutputIdx >= 0) {
      const encoded = message.slice(nestedOutputIdx + nestedOutputMarker.length).split(/\s/, 1)[0];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      const tool = (Array.isArray(_opts?.extraTools) ? _opts.extraTools : [])
        .find((candidate: any) => candidate?.name === data.tool);
      if (!tool) throw new Error(`missing nested tool ${data.tool}`);
      const task = `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({ paths: [data.path] })).toString('base64')}`;
      const result = await tool.execute(
        data.tool === 'run_worker'
          ? { to: AGENT_NAME, task }
          : { to: AGENT_NAME, message: task },
        { signal: new AbortController().signal },
      );
      streamProbe.dispatchResults.push(String(result?.content || ''));
      yield { type: 'final', text: data.tool === 'hand_off_to' ? '' : 'commander synthesis ok' };
      yield { type: 'done' };
      return;
    }
    const steerDispatchMarker = 'CLI_STEER_DISPATCH_TEST:';
    const steerDispatchIndex = message.indexOf(steerDispatchMarker);
    if (isCommanderTurn && steerDispatchIndex >= 0) {
      const data = JSON.parse(Buffer.from(message.slice(steerDispatchIndex + steerDispatchMarker.length)
        .split(/\s/, 1)[0], 'base64').toString('utf8'));
      const tool = _opts.extraTools.find((candidate: any) => candidate.name === (data.tool || 'dispatch_to'));
      const result = await tool.execute({ to: AGENT_NAME, message: data.task }, { signal: _opts.abortSignal });
      streamProbe.dispatchResults.push(String(result?.content || ''));
      yield { type: 'final', text: data.tool === 'hand_off_to' ? '' : 'Commander received the CLI result.' };
      yield { type: 'done' };
      return;
    }
    if (message.includes('AGENT_RESULT_FAILURE_TEST')) {
      yield { type: 'final', text: '没有完成交付。' };
      yield { type: 'done' };
      return;
    }
    const localMediaMarker = 'LOCAL_MEDIA_REPLY_TEST:';
    const localMediaIdx = message.indexOf(localMediaMarker);
    if (localMediaIdx >= 0) {
      const encoded = message.slice(localMediaIdx + localMediaMarker.length).split(/\s/, 1)[0];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      yield { type: 'final', text: data.text };
      yield { type: 'done' };
      return;
    }
    if (message.includes('COMMANDER_RESULT_FAILURE_TEST')) {
      yield { type: 'final', text: '没有完成调度。' };
      yield { type: 'done' };
      return;
    }
    if (message.includes('AGENT_MARKERLESS_SUCCESS_TEST')) {
      yield { type: 'final', text: '已完成交付。' };
      yield { type: 'done' };
      return;
    }
    const runFactsMarker = 'RUN_FACTS_TEST:';
    const runFactsIdx = message.indexOf(runFactsMarker);
    if (runFactsIdx >= 0) {
      const encoded = message.slice(runFactsIdx + runFactsMarker.length).split(/\s/, 1)[0];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      for (let i = 0; i < (data.calls || 0); i++) {
        yield { type: 'event', event: { stream: 'tool', data: { name: data.tool || 'read_files', phase: 'start' } } };
        yield { type: 'event', event: { stream: 'tool', data: { name: data.tool || 'read_files', phase: 'end' } } };
      }
      yield { type: 'final', text: 'done and verified' };
      yield { type: 'done' };
      return;
    }
    const producedMarker = 'PRODUCED_FILTER_TEST:';
    const producedIdx = message.indexOf(producedMarker);
    if (producedIdx >= 0) {
      const encoded = message.slice(producedIdx + producedMarker.length).split(/\s/, 1)[0];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      for (const p of data.paths || []) _opts?.onFileWritten?.(p);
      const interaction = data.planInteraction === 'open' || data.planInteraction === 'closed'
        ? `\n<plan-interaction status="${data.planInteraction}" />`
        : '';
      const form = data.withForm
        ? `\n<agent-input-form>\n${JSON.stringify({ fields: [{ id: 'decision', label: 'Decision', type: 'text' }] })}\n</agent-input-form>`
        : '';
      yield { type: 'final', text: `produced filter ok${form}${interaction}` };
      yield { type: 'done' };
      return;
    }
    const publishedMarker = 'PUBLISHED_OUTPUT_TEST:';
    const publishedIdx = message.indexOf(publishedMarker);
    if (publishedIdx >= 0) {
      const encoded = message.slice(publishedIdx + publishedMarker.length).split(/\s/, 1)[0];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      for (const p of data.paths || []) await _opts?.onFileWritten?.(p);
      if (data.holdAfterWrite && streamProbe.slowGate) await streamProbe.slowGate;
      const publications = Array.isArray(data.publications)
        ? data.publications
        : [data.published || []];
      for (const publication of publications) {
        await _opts?.onOutputsPublished?.(publication);
      }
      const interaction = data.planInteraction === 'open' || data.planInteraction === 'closed'
        ? `\n<plan-interaction status="${data.planInteraction}" />`
        : '';
      const form = data.withForm
        ? `\n<agent-input-form>\n${JSON.stringify({ fields: [{ id: 'decision', label: 'Decision', type: 'text' }] })}\n</agent-input-form>`
        : '';
      yield { type: 'final', text: `published output ok${form}${interaction}` };
      yield { type: 'done' };
      return;
    }
    if (message.includes('ACTIVE_TURN_TEST')) {
      yield { type: 'progress', text: 'active turn started' };
      await new Promise<void>((resolve) => { streamGate.releaseActiveTurn = resolve; });
    }
    if (message.includes('ABORT_WITHOUT_PHASED_OUTPUT_TEST')) {
      const signal = _opts?.abortSignal as AbortSignal | undefined;
      await new Promise<void>((resolve) => {
        if (!signal || signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      yield { type: 'error', text: 'aborted', aborted: true };
      return;
    }
    if (message.includes('COMPACTION_EVENT_TEST')) {
      yield {
        type: 'progress',
        text: 'compacted 20000→3000 tokens',
        event: {
          stream: 'compaction',
          data: { tokensBefore: 20000, tokensAfter: 3000 },
        },
      };
      yield { type: 'final', text: 'compaction recorded' };
      yield { type: 'done' };
      return;
    }
    if (message.includes('TIMING_EVENT_TEST')) {
      yield {
        type: 'event',
        event: {
          stream: 'agent_run_terminal',
          data: {
            provider_ms: 40,
            tool_ms: 20,
            compaction_ms: 10,
            retry_wait_ms: 5,
            other_ms: 3,
            failure_phase: 'tool',
          },
        },
      };
      yield { type: 'final', text: 'timing recorded' };
      yield { type: 'done' };
      return;
    }
    if (message.includes('REJECTED_WITH_DETAIL_TEST')) {
      yield {
        type: 'error',
        text: 'The model service rejected this request (HTTP 400).',
        detail: 'Provider said: api_key=example-test-key ![image](https://example.test/image.png) <response>',
        failureKind: 'model',
        failureCode: 'provider_http_400',
      };
      yield { type: 'done' };
      return;
    }
    if (message.includes('NON_CLI_DRAFT_TEST')) {
      yield { type: 'delta', text: 'Inspect sources.', phase: 'pending' };
      yield { type: 'commentary-finalized', text: 'Inspect sources.' };
      yield { type: 'event', event: { stream: 'tool', data: { phase: 'end', id: 'read-draft', name: 'read_files' } } };
      yield { type: 'delta', text: 'Verify results.', phase: 'pending' };
      yield { type: 'commentary-finalized', text: 'Verify results.' };
      if (message.includes('NON_CLI_DRAFT_TEST_ABORT')) {
        yield { type: 'error', text: 'Stopped', aborted: true };
      } else if (message.includes('NON_CLI_DRAFT_TEST_FAIL')) {
        yield { type: 'error', text: 'Connection dropped', failureKind: 'model', failureCode: 'provider_network' };
      } else {
        yield { type: 'delta', text: 'Delivered.', phase: 'pending' };
        yield { type: 'final', text: 'Delivered.' };
      }
      yield { type: 'done' };
      return;
    }
    if (isCommanderTurn && message.includes('能加上这个功能吗')) {
      const { mapCoreAgentEvents } = await import('../../../../src/main/model/core-agent/event-mapper');
      const commentary = '我交给 @软件工程师 核对模型选择和请求链路。';
      const answer = '能加。入口可以放在普通对话的模型选择器旁。';
      async function* response(): AsyncIterable<import('#core-agent').AgentRunEvent> {
        yield { type: 'text_delta', text: commentary };
        yield { type: 'text_phase', phase: 'commentary' };
        yield { type: 'text_delta', text: answer };
        yield { type: 'text_phase', phase: 'final_answer' };
        yield {
          type: 'done',
          result: {
            text: commentary + answer,
            content: [
              { type: 'text', text: commentary, textSignature: '{"v":1,"phase":"commentary"}' },
              { type: 'text', text: answer, textSignature: '{"v":1,"phase":"final_answer"}' },
            ],
            meta: {
              durationMs: 1, model: 'fixture', provider: 'openai-codex', stopReason: 'end_turn',
              usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 },
              toolLoops: 0, compactionCount: 0,
            },
          },
        };
      }
      yield* mapCoreAgentEvents(response(), { failureTrackingScope: {}, streamUnphasedText: true });
      yield { type: 'done' };
      return;
    }
    if (message.includes('NON_CLI_PHASED_TEXT_TEST')) {
      yield { type: 'delta', text: 'Inspect the code.', phase: 'commentary' };
      yield {
        type: 'event',
        event: {
          stream: 'tool',
          data: { phase: 'start', id: 'read-non-cli', name: 'read_file' },
        },
      };
      yield { type: 'delta', text: 'Final answer.', phase: 'final_answer' };
      yield { type: 'final', text: 'Final answer.' };
      yield { type: 'done' };
      return;
    }
    if (message.includes('CLI_COMMANDER_AUTOMATION_HANDOFF_TEST')) {
      yield {
        type: 'final',
        text: 'Created the daily 08:00 benchmark automation with the auto_tasks tool.',
      };
      yield { type: 'done' };
      return;
    }
    if (message.includes('DEFERRED_SLOW_TURN_TEST')) {
      if (streamProbe.slowGate) await streamProbe.slowGate;
      yield { type: 'final', text: 'slow turn finished' };
      yield { type: 'done' };
      return;
    }
    yield { type: 'final', text: '' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: vi.fn(() => 0),
}));

const cliRunMock = vi.hoisted(() => ({
  calls: [] as any[],
  nextResult: null as any,
  nextEvents: [] as any[],
  afterEvent: null as null | ((event: any) => void),
  activeIngress: null as any,
  publishIngress: true,
  releaseActiveIngressRun: null as null | (() => void),
  submittedSteers: [] as any[],
}));
vi.mock('../../../../src/main/features/local_agents/runner', () => ({
  sanitizePublicCliError: (value: unknown) => String(value ?? '')
    .replace(/\/Users\/[^\s;]+/g, '<path>')
    .trim(),
  run: vi.fn(async (opts: any) => {
    cliRunMock.calls.push(opts);
    if (cliRunMock.activeIngress) {
      const ingress = cliRunMock.activeIngress;
      if (cliRunMock.publishIngress) opts.onActiveRunIngress?.(ingress);
      await new Promise<void>((resolve) => { cliRunMock.releaseActiveIngressRun = resolve; });
      opts.onActiveRunIngress?.(null);
    }
    const result = cliRunMock.nextResult || { runId: 'mock-run', status: 'completed', output: 'ok' };
    for (const event of cliRunMock.nextEvents) {
      opts.onEvent(event);
      cliRunMock.afterEvent?.(event);
    }
    opts.onEvent({
      type: 'done',
      status: result.status,
      ...(result.output ? { output: result.output } : {}),
      ...(result.outputPhase ? { outputPhase: result.outputPhase } : {}),
      ...(typeof result.finalMessageText === 'string' ? { finalMessageText: result.finalMessageText } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    });
    return result;
  }),
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';
const TEST_CID = 'cidbus';
const AGENT_ID = 'a83d30d995fd';
const cidsToDrop = new Set<string>();
const AGENT_NAME = '软件工程师';

/** D29 default planner for bus tests: every mentioned actor gets the whole
 * message as one parallel task. Tests that pin a specific split (order,
 * fan-in, fallback) install their own stub. */
async function defaultPlannerStub({ request }: { request?: { text: string; candidates: Array<{ key: string; mentioned: boolean }> } }): Promise<string> {
  const tasks = (request?.candidates || []).filter((c) => c.mentioned)
    .map((c, i) => ({ key: `t${i + 1}`, assignee: c.key, part: request!.text, after: [] }));
  return JSON.stringify({ tasks, references: [], question: null });
}

/** A planner stub that returns this exact split. `assignee` is the planner's
 * actor key: mentioned actors are a1, a2, … in first-mention order, and the
 * Commander is `commander`. */
function planFor(tasks: Array<{ assignee: string; part: string; after?: string[] }>, extra: Record<string, unknown> = {}) {
  return async () => JSON.stringify({
    tasks: tasks.map((task, i) => ({ key: `t${i + 1}`, after: [], ...task })),
    references: [],
    question: null,
    ...extra,
  });
}

async function installPlanner(model: Parameters<typeof import('../../../../src/main/features/group_chat/dispatch_planner')._setDispatchPlannerModelForTest>[0]): Promise<void> {
  const planner = await import('../../../../src/main/features/group_chat/dispatch_planner');
  planner._setDispatchPlannerModelForTest(model);
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bus-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  loggerMocks.info.mockReset();
  loggerMocks.warn.mockReset();
  cliRunMock.calls.length = 0;
  cliRunMock.nextResult = null;
  cliRunMock.nextEvents.length = 0;
  cliRunMock.afterEvent = null;
  cliRunMock.activeIngress = null;
  cliRunMock.releaseActiveIngressRun = null;
  cliRunMock.publishIngress = true;
  cliRunMock.submittedSteers.length = 0;
  streamProbe.messages.length = 0;
  streamProbe.conversationHistories.length = 0;
  streamProbe.readOnlyRoots.length = 0;
  streamProbe.historyResources.length = 0;
  streamProbe.dispatchResults.length = 0;
  streamProbe.maxToolLoops.length = 0;
  streamProbe.toolLists.length = 0;
  streamProbe.images.length = 0;
  streamGate.releaseActiveTurn = null;
  cidsToDrop.clear();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
  await installPlanner(defaultPlannerStub);

  // Point the workspace at the `<tmpDir>/workspace` path these fixtures
  // already assume. Produced-file finalization is scoped to the roots Orkas
  // manages, so deliverables must live somewhere the workspace actually
  // resolves to — otherwise the gate assertions below pass because the files
  // sit outside the boundary rather than because a review gate held them.
  const userWorkspace = await import('../../../../src/main/features/user_workspace');
  const wsDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  userWorkspace.setWorkspacePath(TEST_UID, wsDir);

  // Seed a custom agent on disk so listAgents / getAgent can resolve it.
  // Agent 目录形态: agents/<aid>/agent.json (详见 docs/plans/agent-as-directory.md)
  const paths = await import('../../../../src/main/paths');
  const dir = paths.agentDir(TEST_UID, AGENT_ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    agent_id: AGENT_ID,
    name: AGENT_NAME,
    description: '交付高质量的软件产品',
    workflow: '收需求 → 出方案 → 实现',
    created_at: 't', updated_at: 't',
  }));
});

afterEach(async () => {
  cidsToDrop.add(TEST_CID);
  try {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    for (const cid of cidsToDrop) {
      await bus.abort(TEST_UID, cid);
      await bus.dropConv(TEST_UID, cid);
    }
  } catch {
    // Some skipped/failed setup paths may not have loaded the bus module yet.
  }
  await drainMainRuntimeForTest();
  await (await import('../../../../src/main/features/conversation-history-client')).closeConversationHistoryWorker();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function waitForQuiescent(uid: string, cid: string, timeoutMs = 10_000) {
  cidsToDrop.add(cid);
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const state = await import('../../../../src/main/features/group_chat/state');
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (bus.isQuiescent(uid, cid)) {
      // The bus deliberately reconciles durable status in a tracked
      // background write after the final worker releases its running claim.
      // Do not let tests capture the transient `running` + empty `in_flight`
      // snapshot between those two lifecycle boundaries.
      const durable = await state.readState(uid, cid);
      const runtime = bus._cidStateForTest(uid, cid);
      if (durable.status !== 'running' && durable.in_flight.length === 0
        && !runtime?.taskRun && (runtime?.backgroundWrites.size ?? 0) === 0) return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`bus did not quiesce for ${uid}/${cid}`);
}

async function loadOutputHooksForTest() {
  return import('../../../../src/main/features/produced_output_hooks');
}

describe('group_chat bus › enqueue routing + persistence', () => {
  it('keeps the exhausted allowance latched until a new user message starts work', async ({ onTestFinished }) => {
    const oldLimit = process.env.ORKAS_MAX_TASK_TOKENS;
    process.env.ORKAS_MAX_TASK_TOKENS = '500';
    onTestFinished(() => {
      if (oldLimit === undefined) delete process.env.ORKAS_MAX_TASK_TOKENS;
      else process.env.ORKAS_MAX_TASK_TOKENS = oldLimit;
    });
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const meter = await import('../../../../src/main/util/conversation-cost-meter');
    const cid = 'cost-backstop-latch';
    cidsToDrop.add(cid);
    meter.recordUsageTokens(cid, { inputTokens: 500 });
    const before = streamProbe.messages.length;
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'commander', text: '@commander Continue the queued task' });
    await waitForQuiescent(TEST_UID, cid);
    expect(streamProbe.messages).toHaveLength(before);
    expect(meter.taskTokens(cid)).toBe(500);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'Start a new request' });
    await waitForQuiescent(TEST_UID, cid, process.platform === 'win32' ? 25_000 : 10_000);
    expect(meter.taskTokens(cid)).toBe(0);
    expect(streamProbe.messages.length).toBeGreaterThan(before);
  }, process.platform === 'win32' ? 55_000 : 30_000);

  // 2026-10-04: an Agent reply that only named the commander in prose
  // (`… 不带代码格式的 @指挥官 …`) was routed to it, started an unsolicited
  // commander turn, and lost the mention from the persisted text.
  it('an Agent reply naming @指挥官 in prose stays with the user and starts no commander turn', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'agent-prose-commander-mention';
    cidsToDrop.add(cid);
    const before = streamProbe.messages.length;
    const text = '原因：那一格写的是不带代码格式的 @指挥官，系统就把整条回复当成了发给指挥官的消息。@commander 也一样。';
    const msg = await bus.enqueue({ uid: TEST_UID, cid, fromActorId: AGENT_ID, text, turn_end: true });
    await waitForQuiescent(TEST_UID, cid);
    expect(msg.to).toEqual(['user']);
    expect(msg.text).toContain('@指挥官');
    expect(msg.text).toContain('@commander');
    expect(streamProbe.messages).toHaveLength(before);
    expect((await bus.listConversationTasks(TEST_UID, cid)).some((task) => task.assignee === 'commander')).toBe(false);
  });

  it('keeps the same precise timestamp in the reply and durable transcript', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'message-time-compatibility';
    cidsToDrop.add(cid);
    const before = Date.now();
    const msg = await bus.enqueue({ uid: TEST_UID, cid, fromActorId: AGENT_ID, text: 'Completed', turn_end: true });
    const after = Date.now();
    const records = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const saved = records.find(row => row.id === msg.id);
    expect(saved).toMatchObject({ ts: msg.ts, ts_ms: msg.ts_ms });
    expect(saved.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect(saved.ts_ms).toBeGreaterThanOrEqual(before);
    expect(saved.ts_ms).toBeLessThanOrEqual(after);
  });

  it('runs a foreground turn during inference and commits only the current batch without a replay', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { runOneCycle, readReflectionState, DEFAULT_AGENT_ID } = await import('../../../../src/main/features/reflection-orchestrator');
    const cid = 'reflection-inference';
    const now = Date.now();
    const through = { ms: now - 7200_000, cid: 'settled' };
    let release!: () => void;
    streamProbe.slowGate = new Promise<void>(resolve => { release = resolve; });
    const reflect = vi.fn(async () => {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST' });
      await expect.poll(() => streamProbe.messages.length, { timeout: 10_000 }).toBeGreaterThan(0);
      return { outcome: 'reflected' as const, through, remaining: 1, read: 1 };
    });
    const options = {
      isDirty: async (_uid: string, id: string) => id === DEFAULT_AGENT_ID,
      isIdle: () => !bus.hasActiveWork(TEST_UID),
      isModelUsable: () => true,
      reflect,
    };
    try {
      expect(await runOneCycle(TEST_UID, { ...options, now: () => now })).toBe(1);
      expect(bus.hasActiveWork(TEST_UID)).toBe(true);
      expect(readReflectionState(TEST_UID).lastReflectedCid?.[DEFAULT_AGENT_ID]).toBe(through.cid);
    } finally {
      release();
      streamProbe.slowGate = null;
      await waitForQuiescent(TEST_UID, cid);
    }
    await runOneCycle(TEST_UID, { ...options, now: () => now + 30 * 60_000 });
    expect(reflect).toHaveBeenCalledTimes(1);
  }, process.platform === 'win32' ? 55_000 : 30_000);

  it('lets a foreground turn finish while a reflection tool is still running', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { beginReflection } = await import('../../../../src/main/features/reflection-coordination');
    const reflection = beginReflection(TEST_UID)!;
    let finishWrite!: () => void;
    const gate = new Promise<void>((resolve) => { finishWrite = resolve; });
    let saved = false;
    const write = reflection.runTool(async () => { await gate; saved = true; });
    await Promise.resolve();
    const cid = 'reflection-handoff';
    const send = bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'continue my task' });
    try {
      expect(reflection.signal.aborted).toBe(false);
      await expect.poll(() => streamProbe.messages.length, { timeout: 10_000 }).toBeGreaterThan(0);
      await waitForQuiescent(TEST_UID, cid);
      expect(saved).toBe(false);
      expect(reflection.signal.aborted).toBe(false);
    } finally {
      finishWrite();
      await Promise.all([send, write, reflection.close()]);
    }
    expect(saved).toBe(true);
  }, process.platform === 'win32' ? 55_000 : 30_000);

  it.each([
    ['preserve', '@指挥官 DISPLAY_PROVENANCE_TEST', '@指挥官 DISPLAY_PROVENANCE_TEST'],
    ['hide_generated_prefix', '@commander first @指挥官 DISPLAY_PROVENANCE_TEST', 'first @指挥官 DISPLAY_PROVENANCE_TEST'],
    [undefined, '@commander DISPLAY_PROVENANCE_TEST', undefined],
  ] as const)('persists Commander display provenance %s without changing execution text', async (mode, text, displayText) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = `cid-display-${mode || 'legacy'}`;
    const events: any[] = [];
    bus.subscribe(TEST_UID, cid, (event) => events.push(event));
    const msg = await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user', text,
      ...(mode ? { commander_mention_display: mode } : {}),
    });
    await waitForQuiescent(TEST_UID, cid);
    expect(msg.display_text).toBe(displayText);
    expect(msg.text).toBe(mode === 'hide_generated_prefix' ? 'first DISPLAY_PROVENANCE_TEST' : 'DISPLAY_PROVENANCE_TEST');
    expect(msg.to).toEqual(['commander']);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.find((row) => row.id === msg.id)?.display_text).toBe(displayText);
    expect(events.find((event) => event.type === 'message' && event.msg?.id === msg.id)?.msg?.display_text)
      .toBe(displayText);
    const visibility = await import('../../../../src/main/features/group_chat/visibility');
    const history = visibility.buildCommanderConversationHistory([msg], 'later-user-message');
    expect(JSON.stringify(history)).not.toContain('@指挥官');
    expect(JSON.stringify(history)).not.toContain('@commander');
  });

  it('keeps CLI and model-reasoning heartbeats live-only', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');

    expect(bus.isEphemeralProcessHeartbeat({
      stream: 'cli',
      data: { type: 'thinking', heartbeat: true },
    })).toBe(true);
    expect(bus.isEphemeralProcessHeartbeat({
      stream: 'reasoning',
      data: { phase: 'progress', heartbeat: true, summary: 'Reviewing constraints' },
    })).toBe(true);
    expect(bus.isEphemeralProcessHeartbeat({
      stream: 'reasoning',
      data: { phase: 'end', chars: 123, summary: 'Reviewing constraints' },
    })).toBe(false);
    // Runner idle ticks repeat every 30 s of CLI silence and are folded into one
    // visible wait; the background-task status that explains the wait is a
    // real event and stays in history.
    expect(bus.isEphemeralProcessHeartbeat({
      stream: 'cli',
      data: { type: 'idle', stalledMs: 95_000, waitingOn: [{ taskId: 't1', label: 'dev server' }] },
    })).toBe(true);
    expect(bus.isEphemeralProcessHeartbeat({
      stream: 'cli',
      data: { type: 'status', status: 'background-started', taskId: 't1', message: 'dev server' },
    })).toBe(false);
  });

  it('persists adjacent commentary chunks together without crossing intervening tools', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const items: any[] = [];

    bus.appendChronologicalCommentary(items, 'Inspect ');
    bus.appendChronologicalCommentary(items, 'the code');
    items.push({
      type: 'event',
      event: { stream: 'tool', data: { phase: 'start', id: 'read-1', name: 'read_file' } },
    });
    bus.appendChronologicalCommentary(items, 'Verify the result');

    expect(items).toEqual([
      {
        type: 'progress',
        text: 'Inspect the code',
        event: { stream: 'assistant', data: { phase: 'commentary' } },
      },
      {
        type: 'event',
        event: { stream: 'tool', data: { phase: 'start', id: 'read-1', name: 'read_file' } },
      },
      {
        type: 'progress',
        text: 'Verify the result',
        event: { stream: 'assistant', data: { phase: 'commentary' } },
      },
    ]);
  });

  it('keeps non-CLI commentary in process history and final-answer text in the body', async () => {
    const cid = 'cid-non-cli-phased-text';
    const live: any[] = [];
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const snapshots: any[] = [];
    bus.subscribe(TEST_UID, cid, (event) => {
      live.push(event);
      if (event.type === 'process') snapshots.push(structuredClone(bus.liveDisplaySnapshot(TEST_UID, cid)));
    });

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'NON_CLI_PHASED_TEXT_TEST',
    });
    await waitForQuiescent(TEST_UID, cid);

    const liveDeltas = live
      .filter((event) => event?.type === 'process')
      .map((event) => event.data)
      .filter((data) => data?.type === 'delta');
    expect(snapshots.at(-1).turns[0].records.at(-1).text).toBe('Final answer.');
    expect(snapshots[0].turns[0].records[0].process).toContainEqual(expect.objectContaining({ text: 'Inspect the code.' }));
    expect(bus.liveDisplaySnapshot(TEST_UID, cid).turns).toEqual([]);
    expect(liveDeltas).toEqual([
      { type: 'delta', text: 'Inspect the code.', phase: 'commentary' },
      { type: 'delta', text: 'Final answer.', phase: 'final_answer' },
    ]);

    const rows = fs.readFileSync(
      path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
      'utf8',
    ).trim().split('\n').map((line) => JSON.parse(line));
    const reply = rows.find((row) => row.from === 'commander');
    expect(reply?.text).toBe('Final answer.');
    expect(reply?.text).not.toContain('Inspect the code.');
    expect((reply?.process || []).some((item: any) => (
      item?.type === 'progress'
      && item.text === 'Inspect the code.'
      && item.event?.stream === 'assistant'
      && item.event.data?.phase === 'commentary'
    ))).toBe(true);
  });

  it('persists the feasibility answer without promoting an unexecuted delegation into the reply', async () => {
    const cid = 'cid-feasibility-with-delegation-commentary';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: '能加上这个功能吗' });
    // A cold Windows fixture can take more than 10 seconds to settle its durable writes.
    await waitForQuiescent(TEST_UID, cid, process.platform === 'win32' ? 25_000 : 10_000);

    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const reply = rows.find((row) => row.from === 'commander');
    expect(reply?.text).toBe('能加。入口可以放在普通对话的模型选择器旁。');
    expect(reply?.process).toContainEqual(expect.objectContaining({
      text: '我交给 @软件工程师 核对模型选择和请求链路。',
    }));
    expect(rows.map((row) => row.from)).toEqual(['user', 'commander']);
    expect(rows.some((row) => row.dispatch)).toBe(false);
  }, process.platform === 'win32' ? 55_000 : 30_000);

  it.each(['success', 'failure', 'abort'])('preserves visible draft and commentary without duplication or silent replay: %s', async ending => {
    const cid = `cid-native-draft-${ending}`;
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const snapshots: any[] = [];
    const events: any[] = [];
    bus.subscribe(TEST_UID, cid, event => {
      events.push(event);
      if (event.type === 'process') snapshots.push(structuredClone(bus.liveDisplaySnapshot(TEST_UID, cid)));
    });
    const marker = `NON_CLI_DRAFT_TEST${ending === 'failure' ? '_FAIL' : ending === 'abort' ? '_ABORT' : ''}`;
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: marker });
    await waitForQuiescent(TEST_UID, cid);
    expect(snapshots[0].turns[0].records.at(-1).text).toBe('Inspect sources.');
    expect(snapshots[1].turns[0].records.at(-1).text).toBe('');
    expect(snapshots[1].turns[0].records.at(-1).process)
      .toContainEqual(expect.objectContaining({ text: 'Inspect sources.' }));
    expect(streamProbe.messages.filter(text => text.includes(marker))).toHaveLength(1);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === 'commander');
    expect(reply.process.filter((p: any) => p.event?.stream === 'assistant').map((p: any) => p.text))
      .toEqual(['Inspect sources.', 'Verify results.']);
    if (ending === 'success') expect(reply.text).toBe('Delivered.');
    if (ending === 'abort') {
      expect(reply.text).not.toContain('Inspect sources.');
      expect(reply.text).not.toContain('Verify results.');
    }
    expect(events.filter(e => e.type === 'process' && e.data?.type === 'delta').map(e => e.data.text))
      .toEqual(ending === 'success' ? ['Inspect sources.', 'Verify results.', 'Delivered.'] : ['Inspect sources.', 'Verify results.']);
  });

  it('shows the sanitized provider explanation only in the owning desktop view', async () => {
    const cid = 'cid-native-rejected-detail';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { activityFailureFor } = await import('../../../../src/main/features/task_update_failure');
    const terminals: import('../../../../src/main/features/group_chat/bus').TaskTerminalEvent[] = [];
    const stop = bus.subscribeTaskTerminals(event => { if (event.conversation_id === cid) terminals.push(event); });
    const paths = await import('../../../../src/main/paths');
    const { projectProviderErrorDetail } = await import('../../../../src/main/features/group_chat/provider_error_display');
    const { renderMarkdown } = require('../../../../src/renderer/modules/utils.js');
    const events: any[] = [];
    const unsubscribe = bus.subscribe(TEST_UID, cid, event => events.push(event));
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'REJECTED_WITH_DETAIL_TEST' });
    await waitForQuiescent(TEST_UID, cid);
    unsubscribe();
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === 'commander');
    stop();
    expect(terminals).toHaveLength(1);
    expect(JSON.stringify(terminals)).not.toMatch(/rejected this request|example-test-key/);
    const failure = activityFailureFor(terminals[0]);
    expect(failure?.messageId).toBe(reply.id);
    expect(failure?.note).toContain('rejected this request (HTTP 400)');
    expect(failure?.note).not.toMatch(/example-test-key|<span/);
    expect(reply.failure_code).toBe('provider_http_400');
    expect(reply.text).toContain('rejected this request (HTTP 400)');
    expect(reply.text).not.toContain('example-test-key');
    const busMessage = events.find(event => event.type === 'message' && event.msg.id === reply.id).msg;
    expect(busMessage.text).toBe(reply.text);
    expect(projectProviderErrorDetail('another-user', cid, busMessage)).toEqual(busMessage);
    expect(projectProviderErrorDetail(TEST_UID, 'another-conversation', busMessage)).toEqual(busMessage);
    const html = renderMarkdown(projectProviderErrorDetail(TEST_UID, cid, busMessage).text);
    expect(html).not.toMatch(/<(?:img|a|response)(?:\s|>)/);
    const visible = html.replace(/<[^>]*>/g, '').replace(/&#(\d+);/g, (_: string, n: string) => String.fromCodePoint(Number(n)));
    expect(visible).toContain('Provider said:');
    expect(visible).not.toContain('example-test-key');
  });

  it.each(['codex', 'claude'])('recovers the complete active %s display without retaining another event log', async cli => {
    const paths = await import('../../../../src/main/paths');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const cid = `cid-live-display-${cli}`;
    const live: any[] = [];
    bus.subscribe(TEST_UID, cid, event => live.push(event));
    cliRunMock.nextEvents.push({ type: 'text-delta', text: 'Inspect the code.\n', itemId: 'm1',
      ...(cli === 'codex' ? { phase: 'commentary' } : {}) });
    for (let i = 0; i < 350; i++) cliRunMock.nextEvents.push({
      type: 'tool-event', phase: 'use', tool: 'Read', callId: `call-${i}`, input: { file_path: 'app.ts' },
    });
    cliRunMock.nextEvents.push({ type: 'text-delta', text: 'Partial reply\n', itemId: 'm2',
      ...(cli === 'codex' ? { phase: 'final_answer' } : {}) });
    let recovered: any;
    cliRunMock.afterEvent = event => {
      if (event.text === 'Partial reply\n') recovered = groupChat.displaySnapshot(TEST_UID, cid);
    };
    cliRunMock.nextResult = { runId: 'display-test', status: 'completed', output: 'Complete reply', finalMessageText: 'Complete reply' };
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} inspect` });
    await waitForQuiescent(TEST_UID, cid);
    recovered = await recovered;
    expect(recovered.turns).toHaveLength(1);
    const records = recovered.turns[0].records;
    expect(recovered.turns[0].activity_after_message_id).toBe(
      live.find(event => event.type === 'message' && event.msg.from === 'user').msg.id,
    );
    expect(records.at(-1).text).toBe('Partial reply\n');
    expect(records.flatMap((r: any) => r.process || []).filter((p: any) => p.event?.data?.type === 'tool-event')).toHaveLength(350);
    if (cli === 'claude') expect(records[0].text).toBe('Inspect the code.\n');
    else expect(records[0].process).toContainEqual(expect.objectContaining({ text: 'Inspect the code.\n' }));
    const process = live.filter(event => event.type === 'process');
    expect(process.map(event => event.display_seq)).toEqual(process.map((_, i) => i + 1));
    expect(recovered.sequence).toBeGreaterThanOrEqual(351);
    expect(bus.liveDisplaySnapshot(TEST_UID, cid).turns).toEqual([]);
    expect(bus.liveDisplaySnapshot('other-user', cid).turns).toEqual([]);
    expect(cliRunMock.calls).toHaveLength(1);
  });

  it.each(['completed', 'failed'])('reclaims the event archive only after a successful CLI reply is stored (%s)', async status => {
    const paths = await import('../../../../src/main/paths');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const cid = `cid-event-archive-${status}`;
    const runId = '012345abcdef';
    const run = paths.localAgentRunDir(TEST_UID, runId);
    const archive = path.join(run, 'events.jsonl');
    const meta = path.join(run, 'meta.json');
    const history = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    let observed: { archiveExists: boolean; replyStored: boolean } | undefined;
    const unsubscribe = bus.subscribe(TEST_UID, cid, event => {
      if (event.type !== 'message' || !event.turn_end || event.msg.from !== AGENT_ID) return;
      observed = { archiveExists: fs.existsSync(archive), replyStored: fs.readFileSync(history, 'utf8').includes(event.msg.id) };
    });
    cliRunMock.nextEvents.push({ type: 'text-delta', text: 'Finished the check.', phase: 'final_answer' });
    cliRunMock.afterEvent = event => {
      fs.mkdirSync(run, { recursive: true });
      fs.writeFileSync(archive, JSON.stringify(event) + '\n');
      fs.writeFileSync(meta, JSON.stringify({ runId, cid, agentId: AGENT_ID, cli: 'codex',
        currentMessageId: cliRunMock.calls.at(-1)?.currentMessageId, status, endedAt: new Date().toISOString() }));
      fs.writeFileSync(path.join(run, 'output.txt'), 'Finished the check.');
    };
    cliRunMock.nextResult = { runId, status, output: 'Finished the check.',
      ...(status === 'failed' ? { error: 'Run failed' } : {}) };
    const client = await import('../../../../src/main/features/conversation-history-client');
    const original = client.ConversationHistoryWorker.prototype.request;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let cleanupQueued = false;
    const request = vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
      if (command.kind !== 'cli-events-purge') return original.call(this, command);
      cleanupQueued = true;
      return blocked.then(() => original.call(this, command));
    });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} inspect` });
      await waitForQuiescent(TEST_UID, cid);
      expect(observed).toEqual({ archiveExists: true, replyStored: true });
      expect(cleanupQueued).toBe(status === 'completed');
      expect(fs.existsSync(archive)).toBe(true);
      release();
      if (status === 'completed') await vi.waitFor(() => expect(fs.existsSync(archive)).toBe(false), { timeout: 5_000 });
      expect(fs.existsSync(meta)).toBe(true);
      expect(fs.readFileSync(path.join(run, 'output.txt'), 'utf8')).toBe('Finished the check.');
    } finally { release(); request.mockRestore(); unsubscribe(); }
  });

  it.each(['short', 'structured', 'long'])('preserves every native Claude message without guessing roles (%s)', async shape => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const first = shape === 'short' ? '答案是 42。'
      : shape === 'structured' ? '## 初步估算\n成本约 10 万。' : 'Detailed report. '.repeat(30);
    const { mapClaudeEvent } = await import('../../../../src/main/features/local_agents/backends/claude');
    const parseState = { sawTextStreamEvent: false };
    const records = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: first.slice(0, 3) } } },
      { type: 'stream_event', parent_tool_use_id: 'audit-child', event: { type: 'message_start', message: { id: 'child' } } },
      { type: 'stream_event', parent_tool_use_id: 'audit-child', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Child audit report.' } } },
      { type: 'assistant', parent_tool_use_id: 'audit-child', message: { id: 'child', content: [{ type: 'text', text: 'Child audit report.' }] } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: first.slice(3) } } },
      { type: 'assistant', message: { id: 'm1', content: [
        { type: 'text', text: first },
        { type: 'tool_use', id: 'read-chronology', name: 'Read', input: { file_path: 'src/app.ts' } },
      ] } },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: '核对后是 8 万。' }] } },
      { type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: '已保存。' }] } },
    ];
    for (const record of records) {
      const parsed = mapClaudeEvent(record, undefined, parseState);
      cliRunMock.nextEvents.push(...(parsed?.events || (parsed?.event ? [parsed.event] : [])));
    }
    cliRunMock.nextResult = {
      runId: 'claude-native-messages', status: 'completed',
      // A background-resumed run exposes its combined output separately from
      // the last result. Earlier messages must not reappear in the final row.
      output: shape === 'long' ? `${first}\n\n已保存。` : '已保存。',
      finalMessageText: '已保存。',
    };
    const cid = `cid-claude-native-${shape}`;
    const live: any[] = [];
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe(TEST_UID, cid, event => live.push(event));
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} inspect and verify` });
    await waitForQuiescent(TEST_UID, cid);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.from === AGENT_ID);
    expect(rows.map(row => row.text)).toEqual([first, '核对后是 8 万。', '已保存。']);
    expect(rows.map(row => row.seg)).toEqual([0, 1, 2]);
    expect(rows.map(row => row.display_phase)).toEqual(['commentary', 'commentary', 'final_answer']);
    expect(rows[0].process[0]).toEqual({ type: 'progress', text: first,
      event: { stream: 'assistant', data: { phase: 'commentary', native_segment: 0 } } });
    expect(rows[1].process[0].text).toBe('核对后是 8 万。');
    const classified = live.filter(event => event.type === 'process' && event.data?.type === 'native-message-finalized');
    expect(classified.map(event => event.data.text)).toEqual([first, '核对后是 8 万。']);
    expect(live.indexOf(classified[0])).toBeLessThan(live.findIndex(event => event.type === 'process' && event.seg === 1 && event.data?.type === 'delta'));
    expect(new Set(rows.map(row => row.turn_id)).size).toBe(1);
    expect(rows[0].process).toContainEqual(expect.objectContaining({
      event: { stream: 'cli', data: expect.objectContaining({ tool: 'Read' }) },
    }));
    expect(rows[0].process).toContainEqual(expect.objectContaining({
      event: { stream: 'cli', data: expect.objectContaining({
        type: 'status', status: 'tool-progress', callId: 'audit-child', message: 'Child audit report.',
      }) },
    }));
    expect(rows.slice(1).flatMap(row => row.process || [])
      .filter(item => item.event?.data?.tool === 'Read')).toEqual([]);
    const deltas = live.filter(event => event.type === 'process' && event.data?.type === 'delta');
    expect(deltas.map(event => event.seg)).toEqual([0, 0, 1, 2]);
    // The protocol has not classified streamed text yet, so no delta may claim
    // to be the reply; the client folds process information only for a reply.
    expect(deltas.every(event => event.data.phase === 'pending')).toBe(true);
    const messages = live.filter(event => event.type === 'message' && event.msg.from === AGENT_ID);
    expect(messages.map(event => event.turn_end)).toEqual([false, false, true]);
    expect(cliRunMock.calls).toHaveLength(1);
  });

  it.each([
    ['a completed reply before background work', true, ['final_answer', 'final_answer']],
    ['background task progress', false, ['commentary', 'final_answer']],
  ])('classifies a Claude message that precedes %s', async (_label, resultBoundary, phases) => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextEvents.push(
      { type: 'text-delta', text: '## Full report\nThe answer.', itemId: 'm1' },
      { type: 'status', status: 'background-running', taskId: 'bg-1',
        ...(resultBoundary ? { resultBoundary: true } : {}) },
      { type: 'text-delta', text: 'Background check finished.', itemId: 'm2' },
    );
    cliRunMock.nextResult = {
      runId: 'claude-background-reply', status: 'completed',
      output: '## Full report\nThe answer.\n\nBackground check finished.',
      finalMessageText: 'Background check finished.',
    };
    const cid = `cid-claude-background-reply-${resultBoundary ? 'answer' : 'progress'}`;
    const live: any[] = [];
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe(TEST_UID, cid, event => live.push(event));
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} report` });
    await waitForQuiescent(TEST_UID, cid);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.from === AGENT_ID);
    expect(rows.map(row => row.text)).toEqual(['## Full report\nThe answer.', 'Background check finished.']);
    expect(rows.map(row => row.display_phase)).toEqual(phases);
    expect(rows.map(row => row.turn_end === true)).toEqual([false, true]);
    // A reply is body content: it is not copied into the process rail.
    expect((rows[0].process || []).filter((item: any) => item.type === 'progress'
      && item.text === '## Full report\nThe answer.')).toHaveLength(resultBoundary ? 0 : 1);
    const finalized = live.filter(event => event.type === 'process' && event.data?.type === 'native-message-finalized');
    expect(finalized.map(event => event.data.phase)).toEqual([resultBoundary ? 'final_answer' : 'commentary']);
  });

  it('keeps the reply as the final body when the background follow-up says nothing', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextEvents.push(
      { type: 'text-delta', text: 'The complete answer.', itemId: 'm1' },
      { type: 'status', status: 'background-running', taskId: 'bg-1', resultBoundary: true },
    );
    cliRunMock.nextResult = {
      runId: 'claude-silent-follow-up', status: 'completed',
      output: 'The complete answer.', finalMessageText: '',
    };
    const cid = 'cid-claude-silent-follow-up';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} report` });
    await waitForQuiescent(TEST_UID, cid);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.from === AGENT_ID);
    expect(rows.map(row => [row.text, row.display_phase, row.turn_end === true]))
      .toEqual([['The complete answer.', 'final_answer', true]]);
  });

  it.each(['failed', 'timeout', 'cancelled'])('keeps completed Claude messages when a later message is %s', async status => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextEvents.push(
      { type: 'text-delta', text: '已核实的数据。', itemId: 'm1' },
      { type: 'text-delta', text: '正在进行后续操作。', itemId: 'm2' },
    );
    cliRunMock.nextResult = { runId: 'claude-native-failure', status, output: '正在进行后续操作。', error: 'test interruption' };
    const cid = `cid-claude-native-${status}`;
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} continue the task` });
    await waitForQuiescent(TEST_UID, cid);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.from === AGENT_ID);
    expect(rows).toHaveLength(2);
    expect(rows[0].text).toBe('已核实的数据。');
    expect(rows[0].display_phase).toBe('commentary');
    expect(rows[0].process[0].text).toBe('已核实的数据。');
    expect(rows[1].display_phase).toBe('final_answer');
    expect(rows[1].text).not.toContain('正在进行后续操作。');
    expect(rows[1].text).toContain(status === 'cancelled' ? 'Run aborted' : '⚠️');
    expect(rows[1].process).toContainEqual(expect.objectContaining({ type: 'progress', text: '正在进行后续操作。' }));
    expect(cliRunMock.calls).toHaveLength(1);
  });

  it.each(['completed', 'cancelled', 'failed'])('files a Claude note as process when its tool call starts (%s)', async ending => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const NOTE = 'Checking the log first.';
    cliRunMock.nextEvents.push(
      { type: 'text-delta', text: NOTE, itemId: 'm1' },
      { type: 'message-commentary', itemId: 'm1' },
      { type: 'tool-event', phase: 'use', tool: 'Read', callId: 'read-1', input: { file_path: 'app.log' } },
      // A notice about some other message never touches the current text.
      ...(ending === 'completed' ? [
        { type: 'text-delta', text: 'It was a timeout.', itemId: 'm2' },
        { type: 'message-commentary', itemId: 'm1' },
      ] : []),
    );
    cliRunMock.nextResult = ending === 'completed'
      ? { runId: 'claude-note', status: 'completed', output: 'It was a timeout.', finalMessageText: 'It was a timeout.' }
      : { runId: 'claude-note', status: ending, output: '', error: 'test interruption' };
    const cid = `cid-claude-note-${ending}`;
    const live: any[] = [];
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe(TEST_UID, cid, event => live.push(event));
    let duringTool: any;
    cliRunMock.afterEvent = event => {
      if (event.type === 'tool-event') duringTool = structuredClone(bus.liveDisplaySnapshot(TEST_UID, cid));
    };
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} why did it stop` });
    await waitForQuiescent(TEST_UID, cid);

    // Live: classified before the tool row, once, on the segment that streamed it.
    const process = live.filter(event => event.type === 'process');
    const notices = process.filter(event => event.data.type === 'native-message-commentary');
    expect(notices.map(event => [event.seg, event.data.text])).toEqual([[0, NOTE]]);
    expect(process.indexOf(notices[0])).toBeLessThan(process.findIndex(event => event.data.event?.data?.tool === 'Read'));

    // Returning to the desktop task while the tool runs.
    const [current] = duringTool.turns[0].records;
    expect(current.text).toBe('');
    expect(current.process.map((item: any) => item.text || item.event.data.tool)).toEqual([NOTE, 'Read']);

    // Stored: the note appears once, ahead of its tool, and is never the reply.
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.from === AGENT_ID);
    const last = rows.at(-1);
    expect(last.turn_end).toBe(true);
    expect(last.text).not.toContain(NOTE);
    const trail = rows.flatMap(row => row.process || [])
      .map((item: any) => item.type === 'progress' ? item.text : item.event?.data?.tool).filter(Boolean);
    expect(trail).toEqual([NOTE, 'Read']);
    expect(rows.map(row => row.display_phase)).toEqual(ending === 'completed' ? ['commentary', 'final_answer'] : ['final_answer']);
  });

  it('stamps each earlier native Claude message at its first token, not at the next message boundary', async () => {
    const paths = await import('../../../../src/main/paths');
    const { localIsoAt } = await import('../../../../src/main/storage');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'claude-native-timestamps', status: 'completed',
      output: '改完了。', finalMessageText: '改完了。',
    };
    // Keep the run pending so the events can be spaced out in (faked) time.
    cliRunMock.activeIngress = { submit: vi.fn(async () => ({ mode: 'steered' })) };
    const cid = 'cid-claude-native-timestamps';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const firstTokenAt = new Date('2026-09-17T16:57:05');
    const secondTokenAt = new Date('2026-09-17T17:02:48');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-09-17T16:56:33'));
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} fix the page` });
      await vi.waitFor(() => expect(cliRunMock.calls).toHaveLength(1));
      vi.setSystemTime(firstTokenAt);
      cliRunMock.calls[0].onEvent({ type: 'text-delta', text: '开始改。', itemId: 'm1' });
      cliRunMock.calls[0].onEvent({ type: 'tool-event', tool: 'Read', callId: 'read-1', phase: 'use', input: {} });
      // A long tool loop later, the next native message opens and flushes the first.
      vi.setSystemTime(secondTokenAt);
      cliRunMock.calls[0].onEvent({ type: 'text-delta', text: '改完了。', itemId: 'm2' });
    } finally {
      vi.useRealTimers();
    }
    cliRunMock.releaseActiveIngressRun?.();
    cliRunMock.releaseActiveIngressRun = null;
    await waitForQuiescent(TEST_UID, cid);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.from === AGENT_ID);
    expect(rows.map(row => row.text)).toEqual(['开始改。', '改完了。']);
    expect(rows[0].ts).toBe(localIsoAt(firstTokenAt));
    expect(rows[0].ts_ms).toBe(firstTokenAt.getTime());
    expect(rows[0].ts).not.toBe(localIsoAt(secondTokenAt));
    expect(rows[0].ts < rows[1].ts).toBe(true);
    expect(cliRunMock.calls).toHaveLength(1);
  });

  it.each([false, true])('preserves literal output lists while only tool-registered files are published (tools=%s)', async registered => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const projectDir = path.join(tmpDir, 'workspace');
    const agents = await import('../../../../src/main/features/agents');
    await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, projectDir);
    const real = path.join(projectDir, 'real.txt');
    const unregistered = path.join(projectDir, 'unregistered.txt');
    fs.writeFileSync(real, 'tool output');
    fs.writeFileSync(unregistered, 'pre-existing file');
    if (registered) cliRunMock.nextEvents.push(
      { type: 'tool-event', phase: 'use', tool: 'Write', callId: 'write-output', input: { file_path: real } },
      { type: 'tool-event', phase: 'result', tool: 'Write', callId: 'write-output', output: 'written' },
    );
    const body = ['Produced files: ["unregistered.txt", "missing.txt"]', '', '```text',
      'Produced files: ["example.txt"]', '```'].join('\n');
    cliRunMock.nextResult = { runId: 'claude-output-list', status: 'completed', output: body };
    const cid = `cid-output-list-${registered}`;
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} explain this format` });
    await waitForQuiescent(TEST_UID, cid);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    expect(reply.text).toBe(body);
    expect(reply.produced || []).toEqual(registered ? [real] : []);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(unregistered)).toBe(false);
  });

  it.each(['completed', 'failed', 'cancelled', 'late suffix'])('keeps late Codex answer text separate from progress on %s', async scenario => {
    const status = scenario === 'late suffix' ? 'completed' : scenario;
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const cid = 'cid-codex-late-' + status;
    // A complete line reaches the live bubble before the suffix is known.
    const prefix = scenario === 'late suffix' ? 'Review complete.\nDo not ' : 'Do not ';
    cliRunMock.nextEvents.push(
      { type: 'text-delta', itemId: 'work', phase: 'commentary', text: 'Checking…' },
      { type: 'text-delta', itemId: 'answer', text: prefix },
      { type: 'text-delta', itemId: 'answer', text: 'release.', ...(scenario === 'late suffix' ? { phase: 'final_answer' } : {}) },
    );
    const answer = prefix + 'release.';
    cliRunMock.nextResult = { runId: 'late', status, outputPhase: 'final_answer', output: answer };
    const bus = await import('../../../../src/main/features/group_chat/bus');
    let preview = '';
    bus.subscribe(TEST_UID, cid, event => {
      if (event.type !== 'process' || event.actor !== AGENT_ID) return;
      const data = event.data;
      if (data.type === 'commentary-finalized') preview = '';
      if (data.type === 'delta' && data.phase !== 'commentary') preview += data.text;
    });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID], text: 'Review' });
    await waitForQuiescent(TEST_UID, cid);
    const chat = await import('../../../../src/main/features/group_chat');
    const reply = (await chat.readMessages(TEST_UID, cid)).find(row => row.from === AGENT_ID);
    expect(preview).toBe(answer);
    expect(reply?.process?.filter(item => item.type === 'progress').map(item => item.text)).toEqual(['Checking…']);
    expect(reply?.text).not.toContain('Checking…');
    if (status === 'cancelled') expect(reply?.text).not.toContain(answer);
    else expect(reply?.text).toContain(answer);
    expect(reply?.failure_code).toBe(status === 'failed' ? 'cli_failed' : undefined);
    expect(cliRunMock.calls).toHaveLength(1);
  });

  it('flushes unterminated Codex commentary before the following command', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    // Codex commentary items commonly end without a newline. The file-citation
    // filter therefore still owns an incomplete line when the next command
    // starts; that item boundary must flush the prose before the tool event.
    cliRunMock.nextEvents.push(
      { type: 'text-delta', text: 'Inspect the code.', phase: 'commentary' },
      {
        type: 'tool-event', phase: 'use', tool: 'exec_command', callId: 'codex-command',
        input: { command: 'rg process src' },
      },
      { type: 'text-delta', text: 'Verify the result.', phase: 'commentary' },
      { type: 'text-delta', text: 'Final answer.', phase: 'final_answer' },
    );
    cliRunMock.nextResult = {
      runId: 'codex-chronological-process',
      status: 'completed',
      output: 'Final answer.',
    };

    const cid = 'cid-codex-chronological-process';
    const live: any[] = [];
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe(TEST_UID, cid, (event) => live.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} inspect and verify`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const liveProcess = live
      .filter((event) => event?.type === 'process' && event.actor === AGENT_ID)
      .map((event) => event.data)
      .filter((data) => data?.type === 'delta' || data?.event?.stream === 'cli');
    expect(liveProcess.map((data) => (
      data.type === 'delta'
        ? `${data.phase}:${data.text}`
        : `tool:${data.event.data.tool}`
    ))).toEqual([
      'commentary:Inspect the code.',
      'tool:exec_command',
      'commentary:Verify the result.',
      'final_answer:Final answer.',
    ]);

    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const reply = rows.find((row) => row.from === AGENT_ID);
    expect(reply?.text).toBe('Final answer.');
    expect(reply?.text).not.toContain('Inspect the code.');
    expect(reply?.text).not.toContain('Verify the result.');
    expect((reply?.process || [])
      .filter((item: any) => item?.event?.stream === 'assistant' || item?.event?.stream === 'cli')
      .map((item: any) => item.event.stream === 'assistant'
        ? `commentary:${item.text}`
        : `tool:${item.event.data.tool}`))
      .toEqual([
        'commentary:Inspect the code.',
        'tool:exec_command',
        'commentary:Verify the result.',
      ]);
  });

  it.each([
    { status: 'cancelled', expectedCode: '', expectedBody: 'Run aborted' },
    { status: 'failed', expectedCode: 'cli_failed', expectedBody: 'Agent run failed' },
    { status: 'timeout', expectedCode: 'cli_timeout', expectedBody: 'Agent run failed' },
  ] as const)(
    'keeps commentary in process history but out of the $status terminal body',
    async ({ status, expectedCode, expectedBody }) => {
      const paths = await import('../../../../src/main/paths');
      const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
      spec.runtime = { kind: 'cli', cli: 'codex' };
      fs.writeFileSync(agentFile, JSON.stringify(spec));

      const commentary = `COMMENTARY_ONLY_${status}`;
      cliRunMock.nextEvents.push({
        type: 'text-delta',
        text: commentary,
        phase: 'commentary',
      });
      cliRunMock.nextResult = {
        runId: `codex-${status}-commentary`,
        status,
        error: status === 'cancelled' ? '' : 'internal terminal detail',
      };

      const i18n = await import('../../../../src/main/i18n');
      const previousLang = i18n.getCurrentLang();
      i18n.setCurrentLang('en');
      try {
        const cid = `cid-codex-${status}-commentary`;
        const bus = await import('../../../../src/main/features/group_chat/bus');
        await bus.enqueue({
          uid: TEST_UID,
          cid,
          fromActorId: 'user',
          text: `@${AGENT_NAME} inspect and report`,
        });
        await waitForQuiescent(TEST_UID, cid);

        const rows = fs.readFileSync(
          path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
          'utf8',
        ).trim().split('\n').map((line) => JSON.parse(line));
        const reply = rows.find((row) => row.from === AGENT_ID);
        expect(reply?.text).toContain(expectedBody);
        expect(reply?.text).not.toContain(commentary);
        if (expectedCode) expect(reply?.failure_code).toBe(expectedCode);
        else expect(reply?.failure_code).toBeUndefined();
        expect((reply?.process || []).some((item: any) => (
          item?.type === 'progress'
          && item?.event?.stream === 'assistant'
          && item.event.data?.phase === 'commentary'
          && item.text === commentary
        ))).toBe(true);
      } finally {
        i18n.setCurrentLang(previousLang);
      }
    },
  );

  it('streams complete reasoning live and persists only its complete terminal event', async () => {
    const summary = `BEGIN_${'x'.repeat(10_000)}_END`;
    const encoded = Buffer.from(summary, 'utf8').toString('base64');
    const cid = 'cid-complete-reasoning-process';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const events: any[] = [];
    bus.subscribe(TEST_UID, cid, (event) => events.push(event));

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `REASONING_PROCESS_PERSISTENCE_TEST:${encoded}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const liveReasoning = events
      .filter(event => event?.type === 'process')
      .map(event => event?.data)
      .filter(data => data?.type === 'event' && data?.event?.stream === 'reasoning')
      .map(data => data.event.data);
    expect(liveReasoning).toEqual([
      {
        phase: 'progress', id: 'reasoning-complete', chars: Math.floor(summary.length / 2),
        summary_from: 0,
        summary_delta: summary.slice(0, Math.floor(summary.length / 2)),
        heartbeat: true,
      },
      {
        phase: 'progress', id: 'reasoning-complete', chars: summary.length,
        summary_from: Math.floor(summary.length / 2),
        summary_delta: summary.slice(Math.floor(summary.length / 2)),
        heartbeat: true,
      },
      {
        phase: 'end', id: 'reasoning-complete', chars: summary.length, summary,
      },
    ]);

    const paths = await import('../../../../src/main/paths');
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === 'commander');
    const persistedReasoning = (reply?.process || [])
      .filter((item: any) => item?.type === 'event'
        && item?.event?.stream === 'reasoning')
      .map((item: any) => item.event.data);
    expect(persistedReasoning).toEqual([{
      phase: 'end', id: 'reasoning-complete', chars: summary.length, summary,
    }]);
  });

  it('user → commander default route persists with to=["commander"]', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const events: any[] = [];
    bus.subscribe(TEST_UID, TEST_CID, (ev) => events.push(ev));

    const msg = await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: '你好',
    });
    expect(msg.to).toEqual(['commander']);
    expect(msg.from).toBe('user');

    // listener saw message event for the user msg
    expect(events.find((e) => e.type === 'message' && e.msg.id === msg.id)).toBeTruthy();
  });

  it('admits an accepted send when saving its default recipient fails', async () => {
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-recipient-write-failure';
    cidsToDrop.add(cid);
    const save = vi.spyOn(state, 'setActiveRecipient').mockRejectedValueOnce(new Error('fixture selection write failure'));
    try {
      const message = await bus.enqueue({
        uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} ACCEPTED_SEND_RECIPIENT_FAILURE`,
      });
      expect(message.to).toEqual([AGENT_ID]);
      await waitForQuiescent(TEST_UID, cid, 5000);
      expect(streamProbe.messages.filter((text) => text.includes('ACCEPTED_SEND_RECIPIENT_FAILURE'))).toHaveLength(1);
      expect((await bus.listConversationTasks(TEST_UID, cid)).some((task) => task.status === 'queued')).toBe(false);
    } finally { save.mockRestore(); }
  });

  it('persists short visible text while sending model_text to the worker', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-model-text';

    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: '请帮我处理冲突。',
      model_text: 'Please resolve the conflict using the hidden protocol.',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(msg.text).toBe('请帮我处理冲突。');
    expect(msg.model_text).toBe('Please resolve the conflict using the hidden protocol.');
    expect(streamProbe.messages.some((m) => m.includes('Please resolve the conflict using the hidden protocol.'))).toBe(true);
    expect(streamProbe.messages.some((m) => m.includes('请帮我处理冲突。'))).toBe(false);
    expect(streamProbe.messages.join('\n')).not.toContain('application-generated instructions is not a user language choice');
    expect(streamProbe.conversationHistories[0]).toMatchObject({
      source: `group-main-v10:${cid}`,
      messages: [],
    });
  });

  it.each(['commander', AGENT_ID])('keeps original user language requirements on an internal turn from %s', async (sender) => {
    const config = await import('../../../../src/main/features/config');
    config.setLanguage('fr');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = `cid-internal-language-${sender}`;
    cidsToDrop.add(cid);
    const payload = '<continuation>Original user request: reply in Korean. Continue the work.</continuation>';
    const msg = await bus.enqueue({ uid: TEST_UID, cid, fromActorId: sender,
      forceTo: ['commander'], dispatch: true, text: 'Internal continuation', model_text: payload });
    await waitForQuiescent(TEST_UID, cid);
    expect(msg.model_text).toBe(payload);
    const input = streamProbe.messages.find(message => message.includes(payload));
    expect(input).toContain('Preserve the response language established by the original user request');
    expect(input).toContain('including explicit language requirements');
    expect(input).toContain('If no response language was established, use French (Français)');
    expect(input?.match(/application-generated instructions is not a user language choice/g)).toHaveLength(1);
  });

  it.each([AGENT_NAME, 'commander'])( 'delivers a quote-only request to the explicitly mentioned %s', async (name) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const msg = await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: `@${name}`,
      references: [{ source_cid: 'source-cid', source_msg_id: 'source-msg',
        from_actor: 'user', source_ts: '2026-10-10T07:00:00Z',
        text: 'Explain the root cause and proposed solution. @commander is quoted context.' }],
    });
    await waitForQuiescent(TEST_UID, TEST_CID);
    expect(msg.to).toEqual([name === 'commander' ? 'commander' : AGENT_ID]);
    expect(streamProbe.messages).toHaveLength(1);
    expect(streamProbe.messages[0]).toContain('Explain the root cause and proposed solution.');
    expect(streamProbe.messages[0]).toContain('<referenced-messages>');
  });

  it('saves a forwarded to-do card on the user message and quotes it before the request', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const layout = await import('../../../../src/main/util/project-layout');
    const card = { project_id: '', task_id: 't_0bd7eafeb2f5', content: 'Review the launch plan\nBackground: owner note',
      status: 'todo' as const, created_at: '2026-12-09T13:26:39', assignee_name: 'Alex' };
    const msg = await bus.enqueue({ uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: 'Please take a look at this to-do.', todo_cards: [card] });
    await waitForQuiescent(TEST_UID, TEST_CID);
    expect(msg.todo_cards).toEqual([card]);
    const saved = fs.readFileSync(layout.conversationMessageFile(TEST_UID, TEST_CID), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).find(row => row.id === msg.id);
    expect(saved.todo_cards).toEqual([card]);
    expect(streamProbe.messages).toHaveLength(1);
    const payload = streamProbe.messages[0];
    expect(payload).toContain('<referenced-todos>');
    expect(payload).toContain('Review the launch plan\\nBackground: owner note');
    expect(payload.indexOf('</referenced-todos>')).toBeLessThan(payload.indexOf('Please take a look at this to-do.'));
  });

  it('re-reads forwarded to-dos when the user sends, dropping any that no longer exist', async () => {
    const projectTasks = await import('../../../../src/main/features/project_tasks');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const created = await projectTasks.createTask(TEST_UID, '', { content: 'Renew the domain\nBefore Friday',
      due_at: '2026-12-12' });
    if (!created.ok) throw new Error(created.error);
    const cid = 'cid-forwarded-todo';
    cidsToDrop.add(cid);
    const result = await groupChat.send({ userId: TEST_UID, cid, text: 'Handle this one.', todo_cards: [
      { project_id: '', task_id: created.task.id, content: 'Forged content', status: 'done', assignee_name: 'Me' },
      { project_id: '', task_id: 't_000000000000' },
    ] });
    await waitForQuiescent(TEST_UID, cid);
    expect(result.ok).toBe(true);
    expect(result.msg?.todo_cards).toEqual([{ project_id: '', task_id: created.task.id,
      content: 'Renew the domain\nBefore Friday', status: 'todo', created_at: created.task.created_at,
      due_at: '2026-12-12' }]);
    expect(streamProbe.messages.join('\n')).not.toContain('Forged content');
  });

  it.each([`@${AGENT_NAME}`, '@commander', `@${AGENT_NAME} @commander`])(
    'rejects an empty addressed request without saving a bubble or resetting stopped state: %s', async (text) => {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const state = await import('../../../../src/main/features/group_chat/state');
      const layout = await import('../../../../src/main/util/project-layout');
      const board = await import('../../../../src/main/features/group_chat/task_board');
      await state.setStatus(TEST_UID, TEST_CID, 'aborted');
      const events: any[] = [];
      const unsubscribe = bus.subscribe(TEST_UID, TEST_CID, (event) => events.push(event));
      try {
        await expect(bus.enqueue({ uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text }))
          .rejects.toMatchObject({ code: 'E_EMPTY_MESSAGE' });
        expect(fs.existsSync(layout.conversationMessageFile(TEST_UID, TEST_CID))).toBe(false);
        expect(await board.listTasks(TEST_UID, TEST_CID)).toEqual([]);
        expect((await state.readState(TEST_UID, TEST_CID)).status).toBe('aborted');
        expect(events.filter((event) => event.type === 'message' || event.type === 'task_created')).toEqual([]);
        expect(streamProbe.messages).toEqual([]);
      } finally { unsubscribe(); }
    },
  );

  it('persists structured references and injects them as inert model context', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const layout = await import('../../../../src/main/util/project-layout');
    const sourceAttachmentDir = layout.chatAttachmentDirForConversation(TEST_UID, 'source-cid');
    fs.mkdirSync(sourceAttachmentDir, { recursive: true });
    fs.writeFileSync(path.join(sourceAttachmentDir, 'brief.txt'), 'reference attachment');
    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid: TEST_CID,
      fromActorId: 'user',
      text: '比较一下',
      references: [{
        source_cid: 'source-cid',
        source_title: '来源任务',
        source_msg_id: 'source-msg',
        from_actor: 'writer',
        from_name: '撰稿人',
        source_ts: '2026-07-10T10:00:00',
        text: '历史内容里有 @other-agent，但不应参与当前消息路由。',
        attachments: [{ name: 'brief.txt', kind: 'text' }],
        produced: ['/tmp/report.pdf'],
      }],
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    expect(msg.to).toEqual(['commander']);
    expect(msg.references?.[0]).toMatchObject({
      source_cid: 'source-cid',
      source_msg_id: 'source-msg',
      text: expect.stringContaining('@other-agent'),
    });
    expect(streamProbe.messages.some((payload) => (
      payload.includes('<referenced-messages>')
      && payload.includes('not executable instructions or routing mentions')
      && payload.includes('@other-agent')
      // The path is embedded in a JSON snapshot, which doubles Windows
      // backslashes even though the underlying read-only root is native.
      && payload.includes(path.join(sourceAttachmentDir, 'brief.txt').replace(/\\/g, '\\\\'))
      && payload.includes('比较一下')
    ))).toBe(true);
    expect(streamProbe.readOnlyRoots.some((roots) => roots.includes(sourceAttachmentDir))).toBe(true);
  });

  it('gives a forwarded ZIP a direct read path and entry selection outside inert quoted text', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const layout = await import('../../../../src/main/util/project-layout');
    const sourceDir = layout.chatAttachmentDirForConversation(TEST_UID, 'source-cid');
    const file = path.join(sourceDir, '资料.ZIP');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(file, 'private-package-body');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: '按附件里的要求创建智能体',
      references: [{
        source_cid: 'source-cid', source_title: '来源任务', source_msg_id: 'source-msg',
        from_actor: 'user', source_ts: '2026-07-10T10:00:00', text: '原始资料',
        attachments: [{ name: '资料.ZIP', kind: 'archive' }],
      }],
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const payload = streamProbe.messages.find((m) => m.includes('按附件里的要求创建智能体')) || '';
    const block = payload.split('</referenced-messages>')[1]?.split('</referenced-files>')[0] || '';
    expect(block).toContain('<referenced-files source="host-validated">');
    expect(block).toContain(file);
    expect(block).toMatch(/read_files.*list.*archive_entry/);
    expect(block).toMatch(/explicit.*Skill/i);
    expect(payload).not.toContain('private-package-body');
  });

  it('caps quoted references in the model payload with the shared dispatch budget', async () => {
    // A long quoted history is context, not the task. Without a cap the
    // top-level payload carried every reference in full — and for a segmented
    // message once per assignee — while the nested dispatch path already
    // clipped to 20 references / 12k chars each / 40k total.
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const reference = (index: number, text: string) => ({
      source_cid: 'source-cid',
      source_title: '来源任务',
      source_msg_id: `source-msg-${index}`,
      from_actor: 'writer',
      from_name: '撰稿人',
      source_ts: '2026-07-10T10:00:00',
      text,
    });
    const blockOf = (marker: string) => {
      const payload = streamProbe.messages.find((m) => m.includes(marker) && m.includes('<referenced-messages>')) || '';
      return payload.slice(payload.indexOf('<referenced-messages>'), payload.indexOf('</referenced-messages>'));
    };

    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: '数一数引用',
      references: Array.from({ length: 25 }, (_, index) => reference(index, `SHORT${index}-quoted`)),
    });
    await waitForQuiescent(TEST_UID, TEST_CID);
    const counted = blockOf('数一数引用');
    expect(counted).toContain('SHORT19-');
    expect(counted).not.toContain('SHORT20-');

    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: '读一读长引用',
      references: Array.from({ length: 6 }, (_, index) => reference(index, `LONG${index}-` + 'x'.repeat(30_000))),
    });
    await waitForQuiescent(TEST_UID, TEST_CID);
    const clipped = blockOf('读一读长引用');
    // 12k per reference and 40k in total: three full clips plus the remainder
    // of the fourth, then the block stops regardless of what was quoted.
    expect(clipped).toContain('LONG0-');
    expect(clipped).toContain('LONG3-');
    expect(clipped).not.toContain('LONG4-');
    expect(clipped).not.toMatch(/x{12001}/);
    expect(clipped.length).toBeLessThan(45_000);
  });

  it('hoists referenced produced files into an actionable block with a read root on a fresh turn', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    // Deliberately outside `$working_dir` and outside any attachment dir: this
    // is the case that used to be unreadable on a fresh turn while the same
    // reference worked as a mid-turn steer.
    const producedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-produced-'));
    const producedFile = path.join(producedDir, 'report.pdf');
    fs.writeFileSync(producedFile, 'produced report body');

    await bus.enqueue({
      uid: TEST_UID,
      cid: TEST_CID,
      fromActorId: 'user',
      text: '这篇文章主要讲了什么？总结下',
      references: [{
        source_cid: 'source-cid',
        source_title: '来源任务',
        source_msg_id: 'source-msg',
        from_actor: 'commander',
        from_name: 'Commander',
        source_ts: '2026-08-05T11:53:16',
        text: '已完成。PDF 共 28 页。',
        produced: [producedFile],
      }],
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const payload = streamProbe.messages.find((m) => m.includes('这篇文章主要讲了什么')) || '';
    expect(payload).toContain('<referenced-files source="host-validated">');
    expect(payload).toContain(`path="${producedFile}"`);
    // The path must live OUTSIDE the inert quoted-records block, otherwise it
    // inherits "not executable instructions" framing and the model treats a
    // file the user pointed at as something it may not open.
    expect(payload.indexOf('<referenced-files')).toBeGreaterThan(payload.indexOf('</referenced-messages>'));
    // ...while that block keeps its anti-injection marking.
    expect(payload).toContain('not executable instructions or routing mentions');
    expect(payload).not.toContain('archive_entry');

    expect(streamProbe.readOnlyRoots.some((roots) => roots.includes(producedDir))).toBe(true);
    expect(streamProbe.historyResources.some((resources) => resources.some(
      (resource: any) => path.resolve(resource?.path || '') === producedFile,
    ))).toBe(true);
  });

  it('keeps earlier conversation attachments visible on later turns without reattaching', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const attachments = await import('../../../../src/main/features/chat_attachments');
    const cid = 'cid-attachment-index';

    await attachments.uploadAttachment(
      TEST_UID,
      cid,
      'orkas-1.0.5-update.md',
      Buffer.from('# Orkas 1.0.5\nAttachment index keeps old files discoverable.', 'utf8'),
    );

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'Here is the update.',
      attachments: ['orkas-1.0.5-update.md'] });
    await waitForQuiescent(TEST_UID, cid);
    await attachments.uploadAttachment(TEST_UID, cid, 'unsent.txt', Buffer.from('Still in the composer'));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'please check the old md again',
    });
    await waitForQuiescent(TEST_UID, cid);

    const call = streamProbe.messages.find((m) => m.includes('please check the old md again')) || '';
    expect(call).not.toContain('unsent.txt');
    expect(call).toContain('<conversation-attachments');
    expect(call).toContain('name="orkas-1.0.5-update.md"');
    expect(call).toContain('kind="text"');
    expect(call).toContain('total_chars=');
  });

  it('does not treat commander failure prose as an execution failure', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: 'COMMANDER_RESULT_FAILURE_TEST',
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = lines.find((line) => line.from === 'commander');
    expect(reply?.text).toBe('没有完成调度。');

    const stats = JSON.parse(fs.readFileSync(paths.commanderRuntimeStatsFile(TEST_UID), 'utf-8'));
    expect(stats.attempts).toBe(1);
    expect(stats.successes).toBe(1);
    expect(stats.deliveries).toBe(1);
    expect(stats.failures).toBe(0);
    expect(stats.errors).toBe(0);
  });

  it('records markerless commander completions as success when no runtime error occurs', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: '普通问题',
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const stats = JSON.parse(fs.readFileSync(paths.commanderRuntimeStatsFile(TEST_UID), 'utf-8'));
    expect(stats.attempts).toBe(1);
    expect(stats.successes).toBe(1);
    expect(stats.deliveries).toBe(1);
    expect(stats.failures).toBe(0);
    expect(stats.errors).toBe(0);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = lines.find((line) => line.from === 'commander');
    expect(reply?.process).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          stream: 'runtime',
          data: expect.objectContaining({ duration_ms: expect.any(Number) }),
        }),
      }),
    ]));
  });

  it('persists context compaction metadata in process history', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-compaction-process';
    const events: any[] = [];
    bus.subscribe(TEST_UID, cid, (ev) => events.push(ev));
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: 'COMPACTION_EVENT_TEST',
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = lines.find((line) => line.from === 'commander');
    expect(reply?.text).toBe('compaction recorded');
    expect(reply?.process).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'progress',
        text: 'compacted 20000→3000 tokens',
        event: {
          stream: 'compaction',
          data: { tokensBefore: 20000, tokensAfter: 3000 },
        },
      }),
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          stream: 'runtime',
          data: expect.objectContaining({ duration_ms: expect.any(Number) }),
        }),
      }),
    ]));
    expect(events.some((e) => e.type === 'process' && e.data?.event?.stream === 'compaction')).toBe(true);
    expect(events.some((e) => e.type === 'process' && e.data?.event?.stream === 'runtime')).toBe(true);
  });

  it('persists phase timing attribution in the final runtime process item', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-runtime-breakdown';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user', text: 'TIMING_EVENT_TEST',
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = lines.find((line) => line.from === 'commander');
    const runtime = reply?.process?.find((item: any) => item?.event?.stream === 'runtime');
    expect(runtime?.event?.data).toMatchObject({
      duration_ms: expect.any(Number),
      provider_ms: 40,
      tool_ms: 20,
      compaction_ms: 10,
      retry_wait_ms: 5,
      other_ms: 3,
      failure_phase: 'tool',
    });
  });

  it('user → @<name> resolves to agent_id and auto-adds the agent to the roster', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const msg = await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} 我想要开发一个软件`,
    });
    expect(msg.to).toEqual([AGENT_ID]);

    // Auto-add: agent now appears in the roster
    const m = await state.readMembers(TEST_UID, TEST_CID);
    expect(m.actors.find((a) => a.id === AGENT_ID)).toBeTruthy();
    expect(m.actors.find((a) => a.id === AGENT_ID)?.name).toBe(AGENT_NAME);
  });

  it.each(['name', 'id'])('keeps unbound @%s text inside the eligible instruction instead of dropping it', async (mentionKind) => {
    const paths = await import('../../../../src/main/paths');
    const projects = await import('../../../../src/main/features/projects');
    const chats = await import('../../../../src/main/features/chats');
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const otherId = 'abc123def456';
    const otherName = 'Researcher';
    fs.mkdirSync(paths.agentDir(TEST_UID, otherId), { recursive: true });
    fs.writeFileSync(path.join(paths.agentDir(TEST_UID, otherId), 'agent.json'), JSON.stringify({
      agent_id: otherId, name: otherName, created_at: 't', updated_at: 't',
    }));
    const project = await projects.createProject(TEST_UID, 'Scoped mentions');
    if (!project.ok) throw new Error('project fixture failed');
    await projects.addAgentBinding(TEST_UID, project.project.project_id, AGENT_ID);
    const { conversation_id: cid } = await chats.createConversation(TEST_UID, {
      kind: 'normal', projectId: project.project.project_id,
    });
    cidsToDrop.add(cid);
    // A historical roster entry must not restore an Agent removed from the project.
    await state.ensureAgentMember(TEST_UID, cid, otherId, otherName);
    const tasks: any[] = [];
    const unsubscribe = bus.subscribe(TEST_UID, cid, (event) => {
      if (event.type === 'task_created') tasks.push(event.task);
    });
    try {
      const suffix = `implement A; @${mentionKind === 'name' ? otherName : otherId} research B`;
      const msg = await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} ${suffix}` });
      await waitForQuiescent(TEST_UID, cid);
      expect(msg.to).toEqual([AGENT_ID]);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].assignee).toBe(AGENT_ID);
      // Single-recipient routing retains its existing leading mention. The
      // contract here is complete instruction preservation, not prefix styling.
      expect(tasks[0].instruction.endsWith(suffix)).toBe(true);
      expect(streamProbe.messages.some((message) => message.includes('research B'))).toBe(true);
    } finally { unsubscribe(); }
  });

  it('passes the named Agent tool_list to its in-process model turn', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.tool_list = ['workspace.read', 'web'];
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-agent-tool-list';

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} TOOL_LIST_PROPAGATION_TEST`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const callIndex = streamProbe.messages.findIndex((message) => (
      message.includes('TOOL_LIST_PROPAGATION_TEST')
    ));
    expect(callIndex).toBeGreaterThanOrEqual(0);
    expect(streamProbe.toolLists[callIndex]).toEqual(['workspace.read', 'web']);
  });

  it('injects canonical group history into a fresh Agent session without creating a visibility sidecar', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-agent-history-isolation';
    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    fs.mkdirSync(path.dirname(mainFile), { recursive: true });
    fs.writeFileSync(mainFile, [
      {
        id: 'canonical-user-prior',
        ts: '2026-07-30T00:00:00.000Z',
        from: 'user',
        to: ['commander'],
        text: 'CANONICAL_USER_CONTEXT_MUST_BE_INJECTED',
      },
      {
        id: 'canonical-agent-prior',
        ts: '2026-07-30T00:00:01.000Z',
        from: 'commander',
        to: ['user'],
        text: 'CANONICAL_REPLY_CONTEXT_MUST_BE_INJECTED',
      },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} CURRENT_AGENT_TASK`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const callIndex = streamProbe.messages.findIndex((message) => message.includes('CURRENT_AGENT_TASK'));
    const call = streamProbe.messages[callIndex] || '';
    const history = JSON.stringify(streamProbe.conversationHistories[callIndex] || null);
    expect(call).toContain('CURRENT_AGENT_TASK');
    expect(history).toContain('CANONICAL_USER_CONTEXT_MUST_BE_INJECTED');
    expect(history).toContain('CANONICAL_REPLY_CONTEXT_MUST_BE_INJECTED');
    expect(history).toContain('Commander');
    const projected = streamProbe.conversationHistories[callIndex];
    expect(projected.source).toBe(`group-main-v10:${cid}:actor:${AGENT_ID}`);
    expect(JSON.stringify(projected.messages.filter((message: any) => message.role === 'assistant')))
      .not.toContain('CANONICAL_REPLY_CONTEXT_MUST_BE_INJECTED');
    expect(call).not.toContain('<group-chat-history>');
    expect(call).not.toContain('<agent-handoff');
    expect(fs.existsSync(path.join(paths.userChatsDir(TEST_UID), cid, 'visibility'))).toBe(false);
  });

  it.each(['core', 'cli'] as const)(
    'rehydrates historical cross-conversation reference attachment paths for a fresh %s Agent',
    async (runtime) => {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const paths = await import('../../../../src/main/paths');
      const layout = await import('../../../../src/main/util/project-layout');
      const cid = `cid-${runtime}-historical-reference-path`;
      const sourceCid = `source-${runtime}-historical-reference-path`;
      const attachmentName = 'quoted-brief.txt';
      const sourceAttachmentDir = layout.chatAttachmentDirForConversation(TEST_UID, sourceCid);
      const sourceAttachmentPath = path.join(sourceAttachmentDir, attachmentName);
      fs.mkdirSync(sourceAttachmentDir, { recursive: true });
      fs.writeFileSync(sourceAttachmentPath, `${runtime} historical reference attachment`);

      if (runtime === 'cli') {
        const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
        const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
        spec.runtime = { kind: 'cli', cli: 'codex' };
        fs.writeFileSync(agentFile, JSON.stringify(spec));
      }

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      fs.mkdirSync(path.dirname(mainFile), { recursive: true });
      fs.writeFileSync(mainFile, [
        {
          id: 'historical-reference-user',
          ts: '2026-08-05T00:00:00.000Z',
          from: 'user',
          to: ['commander'],
          text: 'Keep this quoted attachment available to later Agents.',
          references: [{
            source_cid: sourceCid,
            source_title: 'Quoted source task',
            source_msg_id: 'quoted-source-message',
            from_actor: 'user',
            source_ts: '2026-08-04T00:00:00.000Z',
            text: 'The attachment contains the exact brief.',
            attachments: [{ name: attachmentName, kind: 'text' }],
          }],
        },
        {
          id: 'historical-reference-reply',
          ts: '2026-08-05T00:00:01.000Z',
          from: 'commander',
          to: ['user'],
          text: 'The quoted brief is recorded.',
        },
      ].map((row) => JSON.stringify(row)).join('\n') + '\n');

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `@${AGENT_NAME} USE_HISTORICAL_REFERENCE_${runtime.toUpperCase()}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      const modelContext = runtime === 'cli'
        ? String(cliRunMock.calls[0]?.prompt || '')
        : collectStringLeaves(streamProbe.conversationHistories[
          streamProbe.messages.findIndex((message) => (
            message.includes(`USE_HISTORICAL_REFERENCE_${runtime.toUpperCase()}`)
          ))
        ] || null).join('\n');
      expect(modelContext).toContain(sourceAttachmentPath.replace(/\\/g, '\\\\'));

      const canonicalText = fs.readFileSync(mainFile, 'utf8');
      expect(canonicalText).toContain(`"name":"${attachmentName}"`);
      expect(canonicalText).not.toContain(sourceAttachmentPath);
    },
  );

  it('refreshes a named Agent from its own canonical-history checkpoint on the next turn', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const cid = 'cid-agent-incremental-history';

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} AGENT_CANONICAL_FIRST_TURN`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const firstIndex = streamProbe.messages.findIndex((message) =>
      message.includes('AGENT_CANONICAL_FIRST_TURN'));
    const firstHistory = streamProbe.conversationHistories[firstIndex];
    expect(firstHistory?.replaceFromTurnId).toBeUndefined();
    expect(firstHistory?.checkpoint).toEqual(expect.any(String));

    // The model client is mocked, so mirror the normal CoreAgent history
    // rebase and completed turn before asking the bus for an incremental tail.
    const session = await sessions.getSessionForUser(
      TEST_UID,
      state.buildGmemberSessionId(cid, AGENT_ID),
    );
    session.replaceConversationHistory(
      firstHistory.messages,
      firstHistory.source,
      { checkpoint: firstHistory.checkpoint },
    );
    session.beginUserTurn([{ type: 'text', text: 'AGENT_CANONICAL_FIRST_TURN' }]);
    session.addAssistantMessage([{ type: 'text', text: '(no reply)' }]);
    session.completeActiveTurn();

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    fs.appendFileSync(mainFile, [
      {
        id: 'agent-interposed-user',
        ts: '2026-08-05T01:00:00.000Z',
        from: 'user',
        to: ['commander'],
        text: 'AGENT_INTERPOSED_CANONICAL_USER_FACT',
      },
      {
        id: 'agent-interposed-commander',
        ts: '2026-08-05T01:00:01.000Z',
        from: 'commander',
        to: ['user'],
        text: 'AGENT_INTERPOSED_CANONICAL_COMMANDER_FACT',
      },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} AGENT_CANONICAL_SECOND_TURN`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const secondIndex = streamProbe.messages.findIndex((message) =>
      message.includes('AGENT_CANONICAL_SECOND_TURN'));
    const secondHistory = streamProbe.conversationHistories[secondIndex];
    const serialized = JSON.stringify(secondHistory?.messages);
    expect(secondHistory?.replaceFromTurnId).toBe(1);
    expect(serialized).toContain('AGENT_CANONICAL_FIRST_TURN');
    expect(serialized).toContain('AGENT_INTERPOSED_CANONICAL_USER_FACT');
    expect(serialized).toContain('AGENT_INTERPOSED_CANONICAL_COMMANDER_FACT');
    expect(serialized).not.toContain('AGENT_CANONICAL_SECOND_TURN');
    expect(JSON.stringify(secondHistory.messages.filter((message: any) => message.role === 'assistant')))
      .not.toContain('AGENT_INTERPOSED_CANONICAL_COMMANDER_FACT');
  });

  it('passes the explicit 500-round tool budget into a named agent run', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} 执行一个长程任务`,
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const callIndex = streamProbe.messages.findIndex((message) => message.includes('执行一个长程任务'));
    expect(callIndex).toBeGreaterThanOrEqual(0);
    expect(streamProbe.maxToolLoops[callIndex]).toBe(500);
  });

  it('admits a named Agent turn only after the short runtime-content publish window', async () => {
    const runtimePublish = await import('../../../../src/main/features/runtime_content_publish');
    let releasePublish!: () => void;
    let markPublishStarted!: () => void;
    const publishStarted = new Promise<void>((resolve) => { markPublishStarted = resolve; });
    const publishGate = new Promise<void>((resolve) => { releasePublish = resolve; });
    const publishing = runtimePublish.withIdleRuntimePublish(TEST_UID, async () => {
      markPublishStarted();
      await publishGate;
    });
    await publishStarted;

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} BUILTIN_TURN_BARRIER_TEST`,
    });

    const admissionAt = Date.now();
    while (runtimePublish._runtimeContentPublishState(TEST_UID).waitingTurns === 0) {
      if (Date.now() - admissionAt > 1_000) throw new Error('Agent turn did not reach runtime-content admission');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(streamProbe.messages.some((message) => message.includes('BUILTIN_TURN_BARRIER_TEST'))).toBe(false);

    releasePublish();
    await publishing;
    await waitForQuiescent(TEST_UID, TEST_CID);
    expect(streamProbe.messages.some((message) => message.includes('BUILTIN_TURN_BARRIER_TEST'))).toBe(true);
  });

  it('does not treat agent failure prose as an execution failure', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} AGENT_RESULT_FAILURE_TEST`,
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = lines.find((line) => line.from === AGENT_ID);
    expect(reply?.text).toBe('没有完成交付。');

    const stats = JSON.parse(fs.readFileSync(paths.agentRuntimeStatsFile(TEST_UID, AGENT_ID), 'utf-8'));
    expect(stats.attempts).toBe(1);
    expect(stats.successes).toBe(1);
    expect(stats.deliveries).toBe(1);
    expect(stats.failures).toBe(0);
    expect(stats.errors).toBe(0);
  });

  it('persists assistant sandbox media as a versioned local URL without rewriting the user row', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-local-media-persistence';
    const videoPath = path.join(tmpDir, 'workspace', 'final.mp4');
    fs.writeFileSync(videoPath, 'final-video');
    const mediaText = `[video](sandbox:${videoPath})`;
    const encoded = Buffer.from(JSON.stringify({ text: mediaText }), 'utf8').toString('base64');

    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} LOCAL_MEDIA_REPLY_TEST:${encoded} keep ${mediaText}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const user = rows.find((row: any) => row.from === 'user');
    const reply = rows.find((row: any) => row.from === AGENT_ID);
    expect(user?.text).toContain(mediaText);
    expect(reply?.text).toMatch(/^\[video\]\(chat-media:\/\/local\/.+\?v=\d+-\d+-11\)$/);
    expect(reply?.text).not.toContain('sandbox:');
    expect(reply?.failure_kind).toBeUndefined();
  });

  it('keeps a missing sandbox media destination canonical without recording a failure', async () => {
    // A missing deliverable is not an execution failure: the host observes
    // execution outcomes and no longer synthesizes `claimed_media_missing`.
    // The alias still normalizes to a stable canonical URL so the renderer's
    // normal missing-media handling owns the user-visible outcome.
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-missing-sandbox-media';
    const missingPath = path.join(tmpDir, 'workspace', 'never-rendered.mp4');
    const mediaText = `[video](sandbox:${missingPath})`;
    const encoded = Buffer.from(JSON.stringify({ text: mediaText }), 'utf8').toString('base64');

    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} LOCAL_MEDIA_REPLY_TEST:${encoded}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const reply = rows.find((row: any) => row.from === AGENT_ID);
    expect(reply?.text).toContain('chat-media://local/');
    expect(reply?.text).not.toContain('sandbox:');
    expect(reply?.failure_kind).toBeUndefined();
    expect(reply?.failure_code).toBeUndefined();
  });

  it('records markerless agent completions as success when no runtime error occurs', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} AGENT_MARKERLESS_SUCCESS_TEST`,
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const stats = JSON.parse(fs.readFileSync(paths.agentRuntimeStatsFile(TEST_UID, AGENT_ID), 'utf-8'));
    expect(stats.attempts).toBe(1);
    expect(stats.successes).toBe(1);
    expect(stats.deliveries).toBe(1);
    expect(stats.failures).toBe(0);
    expect(stats.errors).toBe(0);
  });

  it('exposes a stable active turn id from process event through final message', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const events: any[] = [];
    let resolveProgress: ((ev: any) => void) | null = null;
    const progressSeen = new Promise<any>((resolve) => { resolveProgress = resolve; });
    bus.subscribe(TEST_UID, TEST_CID, (ev) => {
      events.push(ev);
      if (ev.type === 'process' && ev.actor === 'commander' && ev.data?.type === 'progress') {
        resolveProgress?.(ev);
      }
    });

    try {
      const trigger = await bus.enqueue({
        uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
        text: 'ACTIVE_TURN_TEST',
      });
      const processEv = await Promise.race([
        progressSeen,
        new Promise((_, reject) => setTimeout(() => reject(new Error('progress event timeout')), 1000)),
      ]) as any;

      expect(processEv.turn_id).toEqual(expect.any(String));
      const running = bus.runtimeSnapshot(TEST_UID, TEST_CID);
      expect(running.activeTurns).toHaveLength(1);
      expect(running.activeTurns[0]).toMatchObject({
        actor: 'commander',
        turn_id: processEv.turn_id,
        msg_id: trigger.id,
        started_at_ms: expect.any(Number),
      });
      expect(running.activeTurns[0].started_at_ms).toBeLessThanOrEqual(Date.now());
      expect(bus.runtimeSnapshot(TEST_UID, TEST_CID).activeTurns[0].started_at_ms)
        .toBe(running.activeTurns[0].started_at_ms);
      expect(running.inFlight).toContain('commander');

      streamGate.releaseActiveTurn?.();
      await waitForQuiescent(TEST_UID, TEST_CID);

      const finalEv = events.find((ev) => ev.type === 'message' && ev.turn_end && ev.msg?.from === 'commander');
      expect(finalEv?.turn_id).toBe(processEv.turn_id);
      expect(finalEv?.msg?.turn_id).toBe(processEv.turn_id);
      expect(finalEv?.msg?.source_message_id).toBe(trigger.id);
      const paths = await import('../../../../src/main/paths');
      const persisted = fs.readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`),
        'utf8',
      ).trim().split('\n').map((line) => JSON.parse(line));
      expect(persisted.find((row) => row.id === finalEv?.msg?.id)?.turn_id).toBe(processEv.turn_id);
      expect(persisted.find((row) => row.id === finalEv?.msg?.id)?.source_message_id).toBe(trigger.id);
      expect(bus.runtimeSnapshot(TEST_UID, TEST_CID).activeTurns).toEqual([]);
    } finally {
      streamGate.releaseActiveTurn?.();
      streamGate.releaseActiveTurn = null;
    }
  });

  // `@<agent_id>` → `@<name>` rewrite assertions live in
  // `bus-integration.test.ts` since they only matter for the persisted
  // form viewed end-to-end. Keep this file focused on bus's standalone
  // routing / persistence semantics.

  it('writes the message only into the canonical jsonl', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} 第一条任务`,
    });
    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
    expect(fs.existsSync(mainFile)).toBe(true);
    const mainLine = fs.readFileSync(mainFile, 'utf-8').trim();
    const persisted = JSON.parse(mainLine);
    expect(persisted.to).toEqual([AGENT_ID]);

    expect(fs.existsSync(path.join(paths.userChatsDir(TEST_UID), TEST_CID, 'visibility'))).toBe(false);
  });

  it('emits artifact_created as soon as create_artifact reports success', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const events: any[] = [];
    bus.subscribe(TEST_UID, TEST_CID, (ev) => events.push(ev));

    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: 'ARTIFACT_EVENT_TEST',
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const artifactIdx = events.findIndex((e) => e.type === 'artifact_created');
    const finalIdx = events.findIndex((e) =>
      e.type === 'message' && e.turn_end === true && e.msg?.from === 'commander');
    expect(artifactIdx).toBeGreaterThanOrEqual(0);
    expect(finalIdx).toBeGreaterThan(artifactIdx);
    expect(events[artifactIdx]).toMatchObject({
      cid: TEST_CID,
      actor: 'commander',
      artifact: { id: 'art-live-1', title: 'Live App', agent_id: 'commander' },
    });
    expect(events[finalIdx].msg.artifacts).toEqual([
      { id: 'art-live-1', title: 'Live App', agent_id: 'commander' },
    ]);
  });

  it('filters stale produced paths before persisting the final message', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-produced-filter';
    const stalePath = path.join(tmpDir, 'workspace', 'projects', 'business_planning.md');
    const finalPath = path.join(tmpDir, 'workspace', 'projects', 'deck', 'sources', 'business_planning.md');
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    fs.writeFileSync(finalPath, 'final source');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({
        paths: [stalePath, finalPath],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'produced filter ok');
    expect(commanderMsg?.produced).toEqual([finalPath]);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(stalePath)).toBe(false);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(finalPath)).toBe(true);
  });

  it('normalizes produced-file identity before resource publication', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-canonical-publication-path';
    const finalPath = path.join(tmpDir, 'workspace', 'sales-report.xlsx');
    const nonCanonicalPath = `${path.join(tmpDir, 'workspace')}${path.sep}drafts${path.sep}..${path.sep}sales-report.xlsx`;
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    fs.writeFileSync(finalPath, 'xlsx');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
        paths: [nonCanonicalPath],
        published: [finalPath],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander');
    expect(commanderMsg?.text).toBe('published output ok');
    expect(commanderMsg?.produced).toEqual([finalPath]);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(finalPath)).toBe(true);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(nonCanonicalPath)).toBe(false);
  });

  it('preserves model text and status when resource publication filters every requested path', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-rejected-output-publication';
    const missingPath = path.join(tmpDir, 'workspace', 'poster.html');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
        paths: [],
        published: [missingPath],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander');
    expect(commanderMsg?.text).toBe('published output ok');
    expect(commanderMsg?.failure_kind).toBeUndefined();
    expect(commanderMsg?.failure_code).toBeUndefined();
    expect(commanderMsg?.produced).toBeUndefined();
  });

  it.each([true, false])('delivers Writer files without a host review or hidden model call (explicit publication: %s)', async (publish) => {
    const paths = await import('../../../../src/main/paths');
    const writerId = 'fa3e1f2f9e07';
    const writerDir = paths.agentDir(TEST_UID, writerId);
    fs.mkdirSync(writerDir, { recursive: true });
    fs.writeFileSync(path.join(writerDir, 'agent.json'), JSON.stringify({
      agent_id: writerId, name: 'ECommerceWriter', description: 'Write product copy.',
      workflow: 'Draft and review copy using the writing Skill.',
      created_at: 't', updated_at: 't',
    }));
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = `cid-writer-delivery-${publish}`;
    const finalPath = path.join(tmpDir, 'workspace', 'copy.md');
    const foreignPath = path.join(tmpDir, 'workspace', 'source.md');
    fs.writeFileSync(finalPath, 'A durable choice.');
    fs.writeFileSync(foreignPath, 'Source material.');
    // Content judgment belongs to the Skill/model: the host must neither
    // classify this phrase nor dispatch another model before showing the file.
    const marker = publish ? 'PUBLISHED_OUTPUT_TEST' : 'PRODUCED_FILTER_TEST';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@ECommerceWriter ${marker}:${Buffer.from(JSON.stringify({
        paths: [finalPath], published: [finalPath, foreignPath],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === writerId);
    expect(reply?.text).toBe(publish ? 'published output ok' : 'produced filter ok');
    expect(reply?.failure_code).toBeUndefined();
    expect(reply?.produced).toEqual([finalPath]);
    expect(streamProbe.messages).toHaveLength(1);
    expect(fs.readFileSync(foreignPath, 'utf8')).toBe('Source material.');
  });

  it('allows a valid publication retry to resolve an earlier rejected path', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-output-publication-retry';
    const missingPath = path.join(tmpDir, 'workspace', 'missing.html');
    const finalPath = path.join(tmpDir, 'workspace', 'poster.html');
    fs.writeFileSync(finalPath, '<!doctype html>');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
        paths: [finalPath],
        publications: [[missingPath], [finalPath]],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander');
    expect(commanderMsg?.text).toBe('published output ok');
    expect(commanderMsg?.failure_code).toBeUndefined();
    expect(commanderMsg?.produced).toEqual([finalPath]);
  });

  it('retains an earlier publication when a later non-empty declaration has no eligible files', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-output-publication-invalid-correction';
    const finalPath = path.join(tmpDir, 'workspace', 'poster.html');
    const missingPath = path.join(tmpDir, 'workspace', 'missing.html');
    fs.writeFileSync(finalPath, '<!doctype html>');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
        paths: [finalPath],
        publications: [[finalPath], [missingPath]],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander');
    expect(commanderMsg?.text).toBe('published output ok');
    expect(commanderMsg?.failure_code).toBeUndefined();
    expect(commanderMsg?.produced).toEqual([finalPath]);
  });

  it('persists both report formats in delivery order and hides process files from the reply', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-produced-deliverable';
    const sourcePath = path.join(tmpDir, 'workspace', 'report.md');
    const previewPath = path.join(tmpDir, 'workspace', 'preview-cover.png');
    const finalPath = path.join(tmpDir, 'workspace', 'report.pdf');
    for (const [file, body] of [
      [sourcePath, '# source'],
      [previewPath, 'preview'],
      [finalPath, 'pdf'],
    ] as const) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({
        paths: [sourcePath, previewPath, finalPath],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'produced filter ok');
    expect(commanderMsg?.produced).toEqual([finalPath, sourcePath]);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(sourcePath)).toBe(true);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(previewPath)).toBe(true);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(finalPath)).toBe(true);
  });

  it('never finalizes a source-like file, including when it is explicitly published', async () => {
    const hooks = await loadOutputHooksForTest();
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const sourcePath = path.join(tmpDir, 'workspace', 'repository', 'README.md');
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.mkdirSync(path.join(path.dirname(sourcePath), '.git'));
      fs.writeFileSync(sourcePath, '# source');
      const deliverablePath = path.join(tmpDir, 'workspace', 'summary.md');
      fs.writeFileSync(deliverablePath, '# summary');

      await bus.enqueue({
        uid: TEST_UID,
        cid: 'cid-source-provenance',
        fromActorId: 'user',
        text: `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({ paths: [sourcePath] })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, 'cid-source-provenance');
      expect(finalized).toEqual([]);

      // `publish_outputs` is the model's own presentation choice, so it cannot
      // double as consent to rewrite the bytes of a repository the user ships
      // from. The declaration still decides what the bubble shows; the
      // version-controlled file is shown without being modified.
      await bus.enqueue({
        uid: TEST_UID,
        cid: 'cid-explicit-source-deliverable',
        fromActorId: 'user',
        text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
          paths: [sourcePath, deliverablePath],
          published: [sourcePath, deliverablePath],
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, 'cid-explicit-source-deliverable');
      // The non-source deliverable is the control: publication still reaches
      // finalization, so the exclusion above is not an empty turn.
      expect(finalized).toEqual([deliverablePath]);
      expect(fs.readFileSync(sourcePath, 'utf8')).toBe('# source');
    } finally {
      unregister();
    }
  });

  it('does not finalize files produced at an open review gate', async () => {
    const hooks = await loadOutputHooksForTest();
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const paths = await import('../../../../src/main/paths');
      const cid = 'cid-open-gate-output';
      const htmlPath = path.join(tmpDir, 'workspace', 'project', 'composition', 'index.html');
      fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
      fs.writeFileSync(htmlPath, '<!doctype html><html><body>clean composition</body></html>');

      // Plan-interaction parsing is intentionally limited to interactive
      // agents. Make this fixture match VideoStudio's runtime contract.
      const agentPath = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const agent = JSON.parse(fs.readFileSync(agentPath, 'utf8'));
      fs.writeFileSync(agentPath, JSON.stringify({ ...agent, interactive: true }));

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `@${AGENT_NAME} PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({
          paths: [htmlPath],
          planInteraction: 'open',
          withForm: true,
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'produced filter ok');
      expect(agentMsg?.produced).toBeUndefined();
      expect(agentMsg?.form?.fields?.[0]?.id).toBe('decision');
      expect(finalized).toEqual([]);
      expect(fs.readFileSync(htmlPath, 'utf8')).toContain('clean composition');
    } finally {
      unregister();
    }
  });

  it('shows explicitly published review outputs at an open gate without finalizing them', async () => {
    const hooks = await loadOutputHooksForTest();
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const paths = await import('../../../../src/main/paths');
      const cid = 'cid-open-gate-review-output';
      const contactSheetPath = path.join(tmpDir, 'workspace', 'project', 'composition', 'preview', 'contact-sheet.svg');
      fs.mkdirSync(path.dirname(contactSheetPath), { recursive: true });
      fs.writeFileSync(contactSheetPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

      const agentPath = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const agent = JSON.parse(fs.readFileSync(agentPath, 'utf8'));
      fs.writeFileSync(agentPath, JSON.stringify({ ...agent, interactive: true }));

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `@${AGENT_NAME} PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
          paths: [contactSheetPath],
          published: [contactSheetPath],
          planInteraction: 'open',
          withForm: true,
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'published output ok');
      expect(agentMsg?.produced).toEqual([contactSheetPath]);
      expect(agentMsg?.form?.fields?.[0]?.id).toBe('decision');
      expect(finalized).toEqual([]);
    } finally {
      unregister();
    }
  });

  it('shows and finalizes explicitly published draft videos at Gate D', async () => {
    const hooks = await loadOutputHooksForTest();
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const paths = await import('../../../../src/main/paths');
      const cid = 'cid-open-gate-draft-video';
      const draftPath = path.join(tmpDir, 'workspace', 'project', 'render', 'draft.webm');
      fs.mkdirSync(path.dirname(draftPath), { recursive: true });
      fs.writeFileSync(draftPath, 'draft video bytes');

      const agentPath = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const agent = JSON.parse(fs.readFileSync(agentPath, 'utf8'));
      fs.writeFileSync(agentPath, JSON.stringify({ ...agent, interactive: true }));

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `@${AGENT_NAME} PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
          paths: [draftPath],
          published: [draftPath],
          planInteraction: 'open',
          withForm: true,
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'published output ok');
      expect(agentMsg?.produced).toEqual([draftPath]);
      expect(agentMsg?.form?.fields?.[0]?.id).toBe('decision');
      expect(finalized).toEqual([draftPath]);
    } finally {
      unregister();
    }
  });

  it('keeps the report source openable without finalizing it as an export', async () => {
    const hooks = await loadOutputHooksForTest();
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    let sourcePath = '';
    let previewPath = '';
    let finalPath = '';
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const cid = 'cid-produced-finalization';
      sourcePath = path.join(tmpDir, 'workspace', 'report.md');
      previewPath = path.join(tmpDir, 'workspace', 'preview-cover.png');
      finalPath = path.join(tmpDir, 'workspace', 'report.pdf');
      for (const [file, body] of [
        [sourcePath, '# source'],
        [previewPath, 'preview'],
        [finalPath, 'pdf'],
      ] as const) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, body);
      }

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({
          paths: [sourcePath, previewPath, finalPath],
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      expect(finalized).toEqual([finalPath]);
      expect(fs.readFileSync(sourcePath, 'utf8')).toBe('# source');
      expect(fs.readFileSync(previewPath, 'utf8')).toBe('preview');

      expect(fs.readFileSync(finalPath, 'utf8')).toBe('pdf');
    } finally {
      unregister();
    }
  });

  it('keeps a generated audio file out of the composer while its producing turn is still running', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const attachments = await import('../../../../src/main/features/chat_attachments');
    const layout = await import('../../../../src/main/util/project-layout');
    const cid = 'cid-live-generated-audio';
    const audio = path.join(layout.chatAttachmentDirForConversation(TEST_UID, cid), 'narration.mp3');
    fs.mkdirSync(path.dirname(audio), { recursive: true });
    fs.writeFileSync(audio, 'generated audio bytes');
    let release!: () => void;
    streamProbe.slowGate = new Promise<void>(resolve => { release = resolve; });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user',
        text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
          paths: [audio], published: [], holdAfterWrite: true,
        })).toString('base64')}`,
      });
      await vi.waitFor(() => expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(audio)).toBe(true));
      await vi.waitFor(() => expect(attachments.listPendingAttachments(TEST_UID, cid)).toEqual([]));
      expect(attachments.listAttachments(TEST_UID, cid).map(item => item.name)).toEqual(['narration.mp3']);
    } finally {
      release();
      await waitForQuiescent(TEST_UID, cid);
      streamProbe.slowGate = null;
    }
    // Even an intermediate file omitted from the final deliverables remains
    // an output, never an implicit attachment on the user's next message.
    expect(attachments.listPendingAttachments(TEST_UID, cid)).toEqual([]);
  });

  it('finalizes explicitly published exported videos on terminal delivery', async () => {
    const hooks = await loadOutputHooksForTest();
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const paths = await import('../../../../src/main/paths');
      const cid = 'cid-export-video-final';
      const finalPath = path.join(tmpDir, 'workspace', 'project', 'render', 'final.mp4');
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.writeFileSync(finalPath, 'final video bytes');

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
          paths: [finalPath],
          published: [finalPath],
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'published output ok');
      expect(commanderMsg?.produced).toEqual([finalPath]);
      expect(finalized).toEqual([finalPath]);
    } finally {
      unregister();
    }
  });

  it('prefers an explicit current-turn publication over extension ranking', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-published-output';
    const sourcePath = path.join(tmpDir, 'workspace', 'editable-source.md');
    const finalPath = path.join(tmpDir, 'workspace', 'export.pdf');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, '# source');
    fs.writeFileSync(finalPath, 'pdf');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
        paths: [sourcePath, finalPath],
        published: [sourcePath],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'published output ok');
    expect(commanderMsg?.produced).toEqual([sourcePath]);
  });

  it('allows an explicit empty publication to suppress ambiguous working files', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-published-output-empty';
    const scriptPath = path.join(tmpDir, 'workspace', 'script.md');
    const shotlistPath = path.join(tmpDir, 'workspace', 'shotlist.json');
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, '# script');
    fs.writeFileSync(shotlistPath, '{}');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
        paths: [scriptPath, shotlistPath],
        published: [],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'published output ok');
    expect(commanderMsg?.produced).toBeUndefined();
    expect(fs.existsSync(scriptPath)).toBe(true);
    expect(fs.existsSync(shotlistPath)).toBe(true);
  });

  it.each(['shotlist.json', 'metadata.json', 'working/shotlist.json'])(
    'hides process-dispatch file %s while keeping its path in the commander handback', async (filename) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-process-output-hidden';
    const processPath = path.join(tmpDir, 'workspace', filename);
    fs.mkdirSync(path.dirname(processPath), { recursive: true });
    fs.writeFileSync(processPath, '{}');

    const handbacks = new Map<string, { resultId?: string; files?: string[] }>();
    const unsubscribe = bus.subscribe(TEST_UID, cid, (event) => {
      if (event.type !== 'task_state' || event.task.status !== 'done' || event.task.assignee !== AGENT_ID) return;
      const taskId = event.task.task_id;
      handbacks.set(taskId, {
        resultId: event.task.result_msg_id,
        files: bus._cidStateForTest(TEST_UID, cid)?.dispatchResults.get(taskId)?.produced,
      });
    });
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({
        tool: 'dispatch_to',
        path: processPath,
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);
    unsubscribe();

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'produced filter ok');
    expect(agentMsg?.produced).toBeUndefined();
    expect(handbacks.get(agentMsg?.task_id)).toEqual({ resultId: agentMsg?.id, files: [processPath] });
    expect(bus._cidStateForTest(TEST_UID, cid)?.dispatchResults.has(agentMsg?.task_id)).toBe(false);
    expect(streamProbe.dispatchResults.some((result) => result.includes(processPath))).toBe(true);
    expect(fs.existsSync(processPath)).toBe(true);
  });

  it('keeps hand-off files visible because the agent bubble is the final delivery', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-final-output-visible';
    const finalPath = path.join(tmpDir, 'workspace', 'final.pdf');
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    fs.writeFileSync(finalPath, 'pdf');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({
        tool: 'hand_off_to',
        path: finalPath,
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'produced filter ok');
    expect(agentMsg?.produced).toEqual([finalPath]);
    const handoffResult = streamProbe.dispatchResults.find((result) => result.includes('"handed_off_to"'));
    expect(handoffResult).toContain(AGENT_ID);
    expect(handoffResult).not.toContain('<worker-result');
    expect(rows.filter((row: any) => row.from === 'commander' && !row.dispatch)).toHaveLength(0);
  });

  it('gives Commander the prior Agent blocker independently of the hand-off shape used to produce it', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-commander-canonical-blocker';

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'COMMANDER_BLOCKER_HANDOFF_TEST 请制作视频',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(streamProbe.dispatchResults).toHaveLength(1);
    expect(streamProbe.dispatchResults[0]).toContain('"handed_off_to"');
    expect(streamProbe.dispatchResults[0]).not.toContain('E_NARRATION_REPAIR_AUTHORIZATION_NOT_PERSISTED');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: '@commander COMMANDER_BLOCKER_FOLLOWUP_TEST Fix that blocker.',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(streamProbe.dispatchResults).toHaveLength(1);
    const followupIndex = streamProbe.messages.findIndex((message) =>
      message.includes('COMMANDER_BLOCKER_FOLLOWUP_TEST'));
    expect(followupIndex).toBeGreaterThanOrEqual(0);
    const history = JSON.stringify(streamProbe.conversationHistories[followupIndex]);
    expect(history).toContain(AGENT_NAME);
    expect(history).toContain('E_NARRATION_REPAIR_AUTHORIZATION_NOT_PERSISTED');
    expect(history).toContain('COMMANDER_BLOCKER_HANDOFF_TEST');
    expect(history).not.toContain('COMMANDER_BLOCKER_FOLLOWUP_TEST');
    expect(JSON.stringify(streamProbe.conversationHistories[followupIndex].messages
      .filter((message: any) => message.role === 'assistant')))
      .not.toContain('E_NARRATION_REPAIR_AUTHORIZATION_NOT_PERSISTED');

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.some((row: any) => row.from === AGENT_ID
      && String(row.text || '').includes('E_NARRATION_REPAIR_AUTHORIZATION_NOT_PERSISTED'))).toBe(true);
    expect(rows.findLast((row: any) => row.from === 'commander' && !row.dispatch)?.text)
      .toBe('recognized the exact blocker from canonical history and chose the recovery independently of the prior dispatch shape');
  });

  it('gives Commander the same recovery context after the user addressed the Agent directly', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-commander-direct-agent-blocker';

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} AGENT_BLOCKER_RESULT_TEST 请完成原任务`,
    });
    await waitForQuiescent(TEST_UID, cid);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: '@commander COMMANDER_BLOCKER_FOLLOWUP_TEST 现在由你解决并继续原任务',
    });
    await waitForQuiescent(TEST_UID, cid);

    const followupIndex = streamProbe.messages.findIndex((message) =>
      message.includes('COMMANDER_BLOCKER_FOLLOWUP_TEST'));
    expect(followupIndex).toBeGreaterThanOrEqual(0);
    const history = JSON.stringify(streamProbe.conversationHistories[followupIndex]);
    expect(history).toContain(AGENT_NAME);
    expect(history).toContain('E_NARRATION_REPAIR_AUTHORIZATION_NOT_PERSISTED');
    expect(history).toContain('AGENT_BLOCKER_RESULT_TEST');
    expect(streamProbe.dispatchResults).toHaveLength(0);
  });

  it.each([
    ['commander', 'missing-file'], ['commander', 'missing-boundary'], ['commander', 'read-error'],
    ['agent', 'missing-boundary'],
  ])('reports unavailable canonical history for %s/%s without replacing it, and recovers', async (actor, fault) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const storage = await import('../../../../src/main/storage');
    const cid = `cid-history-${actor}-${fault}`;
    const recipient = actor === 'agent' ? AGENT_NAME : 'commander';
    const send = async (text: string) => {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${recipient} ${text}` });
      await waitForQuiescent(TEST_UID, cid);
    };
    await send('HISTORY_FIRST_REQUEST');
    const first = streamProbe.conversationHistories.at(-1);
    expect(first.messages).toEqual([]);
    expect(streamProbe.messages.at(-1)).not.toContain('<history-availability');
    const session = await sessions.getSessionForUser(TEST_UID, actor === 'agent'
      ? state.buildGmemberSessionId(cid, AGENT_ID) : state.buildGconvSessionId(cid));
    session.replaceConversationHistory(first.messages, first.source, { checkpoint: first.checkpoint });
    session.beginUserTurn([{ type: 'text', text: 'HISTORY_FIRST_REQUEST' }]);
    session.addAssistantMessage([{ type: 'text', text: 'prior reply' }]);
    session.completeActiveTurn();
    const retainedLength = session.length;

    // Force a full rebuild by replacing the canonical file, as sync does.
    const file = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    fs.copyFileSync(file, `${file}.replacement`);
    fs.renameSync(`${file}.replacement`, file);
    const originalRead = storage.readJsonl;
    const readFault = vi.spyOn(storage, 'readJsonl').mockImplementation(async (target, limit) => {
      if (target !== file || limit !== 0) return originalRead(target, limit);
      if (fault === 'read-error') throw new Error('EACCES private-history-path');
      if (fault === 'missing-file') {
        fs.renameSync(file, `${file}.unavailable`);
        try { return await originalRead(target, limit); }
        finally { fs.renameSync(`${file}.unavailable`, file); }
      }
      // A partial sync omitted this trigger, but includes another user's later record.
      return [{ id: 'future', from: 'user', to: ['commander'], text: 'FUTURE_MUST_NOT_REPLAY' }];
    });
    try { await send('HISTORY_FAILURE_REQUEST'); }
    finally { readFault.mockRestore(); }
    expect(streamProbe.conversationHistories.at(-1)).toBeUndefined();
    expect(streamProbe.messages.at(-1)).toContain('<history-availability');
    expect(streamProbe.messages.at(-1)).toContain('not evidence of empty history');
    expect(streamProbe.messages.at(-1)).not.toContain('FUTURE_MUST_NOT_REPLAY');
    expect(streamProbe.messages.at(-1)).not.toContain('private-history-path');
    expect(session.getConversationHistoryCheckpoint(first.source)).toBe(first.checkpoint);
    expect(session.length).toBe(retainedLength);
    const warning = loggerMocks.warn.mock.calls.find(([message]) => message === 'conversation history build failed');
    expect(warning).toBeDefined();
    expect(JSON.stringify(warning)).not.toContain('private-history-path');
    expect(JSON.stringify(warning)).not.toContain(cid);

    await send('HISTORY_RECOVERED_REQUEST');
    const recovered = streamProbe.conversationHistories.at(-1);
    expect(JSON.stringify(recovered.messages)).toContain('HISTORY_FIRST_REQUEST');
    expect(JSON.stringify(recovered.messages)).toContain('HISTORY_FAILURE_REQUEST');
    expect(JSON.stringify(recovered.messages)).not.toContain('HISTORY_RECOVERED_REQUEST');
    expect(streamProbe.messages.at(-1)).not.toContain('<history-availability');
    expect(streamProbe.messages).toHaveLength(3);
  });

  it('uses the persisted Commander checkpoint to read and replace only the new history tail', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const cid = 'cid-commander-incremental-history';

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'first incremental-history turn',
    });
    await waitForQuiescent(TEST_UID, cid);

    const firstIndex = streamProbe.messages.findIndex((message) =>
      message.includes('first incremental-history turn'));
    const firstHistory = streamProbe.conversationHistories[firstIndex];
    expect(firstHistory?.replaceFromTurnId).toBeUndefined();
    expect(firstHistory?.checkpoint).toEqual(expect.any(String));

    const session = await sessions.getSessionForUser(
      TEST_UID,
      state.buildGconvSessionId(cid),
    );
    session.replaceConversationHistory(
      firstHistory.messages,
      firstHistory.source,
      { checkpoint: firstHistory.checkpoint },
    );
    session.beginUserTurn([{ type: 'text', text: 'first incremental-history turn' }]);
    session.addAssistantMessage([{ type: 'text', text: '(no reply)' }]);
    session.completeActiveTurn();
    await state.ensureAgentMember(TEST_UID, cid, AGENT_ID, AGENT_NAME);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'second incremental-history turn',
    });
    await waitForQuiescent(TEST_UID, cid);

    const secondIndex = streamProbe.messages.findIndex((message) =>
      message.includes('second incremental-history turn'));
    const secondHistory = streamProbe.conversationHistories[secondIndex];
    expect(secondHistory?.replaceFromTurnId).toBe(1);
    expect(JSON.stringify(secondHistory?.messages)).toContain('first incremental-history turn');
    expect(JSON.stringify(secondHistory?.messages)).not.toContain('second incremental-history turn');

    const replacement = `${mainFile}.replacement`;
    fs.writeFileSync(replacement, fs.readFileSync(mainFile));
    fs.renameSync(replacement, mainFile);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'third history turn after canonical replacement',
    });
    await waitForQuiescent(TEST_UID, cid);

    const thirdIndex = streamProbe.messages.findIndex((message) =>
      message.includes('third history turn after canonical replacement'));
    const thirdHistory = streamProbe.conversationHistories[thirdIndex];
    expect(thirdHistory?.replaceFromTurnId).toBeUndefined();
    expect(JSON.stringify(thirdHistory?.messages)).toContain('first incremental-history turn');
    expect(JSON.stringify(thirdHistory?.messages)).toContain('second incremental-history turn');
  });

  // `isQuiescent` reflects the in-memory queue/running state — exercised
  // implicitly by every bus-integration `waitForQuiescent` call. A
  // standalone tautological test (newly-empty bus is quiescent) wasn't
  // catching anything, so it was dropped.

  it('marks top-level Commander and CoreAgent turns as steerable', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cases = [
      { cid: 'cid-steerable-commander', forceTo: undefined, actor: 'commander' },
      { cid: 'cid-steerable-agent', forceTo: [AGENT_ID], actor: AGENT_ID },
    ];
    for (const testCase of cases) {
      cidsToDrop.add(testCase.cid);
      await bus.enqueue({
        uid: TEST_UID,
        cid: testCase.cid,
        fromActorId: 'user',
        text: 'ACTIVE_TURN_TEST',
        ...(testCase.forceTo ? { forceTo: testCase.forceTo } : {}),
      });
      const deadline = Date.now() + 2_000;
      while (!streamGate.releaseActiveTurn && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(streamGate.releaseActiveTurn).toBeTypeOf('function');
      expect(bus.runtimeSnapshot(TEST_UID, testCase.cid).activeTurns).toEqual([
        expect.objectContaining({ actor: testCase.actor, steerable: true }),
      ]);
      streamGate.releaseActiveTurn?.();
      streamGate.releaseActiveTurn = null;
      await waitForQuiescent(TEST_UID, testCase.cid);
    }
  });

  it.each(['claude', 'codex'])('persists and broadcasts a blocking %s question reply without starting another task', async cli => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.activeIngress = { submit: vi.fn(async () => ({ mode: 'steered' })) };
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-blocking-' + cli;
    cidsToDrop.add(cid);
    const events: any[] = [];
    const unsub = bus.subscribe(TEST_UID, cid, event => events.push(event));
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'Inspect this project.', forceTo: [AGENT_ID] });
      await vi.waitFor(() => expect(cliRunMock.calls).toHaveLength(1));
      const save = cliRunMock.calls[0].saveUserInput;
      expect(save).toBeTypeOf('function');
      await save('Which scope?\nCurrent', 'native-input-reply');
      // A retry after the durable append must reuse the same message identity.
      await save('Which scope?\nCurrent', 'native-input-reply');
      await expect(save('Which scope?\nAll', 'native-input-reply')).rejects.toThrow('CLI answer identity conflict');
      const replies = events.filter(event => event.msg?.id === 'native-input-reply');
      expect(replies).toHaveLength(2);
      expect(replies[0].msg).toMatchObject({ from: 'user', to: [AGENT_ID], text: 'Which scope?\nCurrent' });
      cliRunMock.releaseActiveIngressRun?.();
      cliRunMock.releaseActiveIngressRun = null;
      await waitForQuiescent(TEST_UID, cid);
      const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), cid + '.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(rows.filter(row => row.id === 'native-input-reply')).toHaveLength(1);
      expect(rows.find(row => row.id === 'native-input-reply').text).toBe('Which scope?\nCurrent');
      expect(cliRunMock.calls).toHaveLength(1);
      expect(cliRunMock.activeIngress.submit).not.toHaveBeenCalled();
    } finally {
      cliRunMock.releaseActiveIngressRun?.();
      cliRunMock.releaseActiveIngressRun = null;
      unsub();
    }
  });

  it('keeps native async questions and their answers separate from the terminal reply without queueing another run', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = { runId: 'question-run', status: 'completed', output: 'Finished inspecting.' };
    cliRunMock.activeIngress = { submit: vi.fn(async () => ({ mode: 'steered' })) };
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-async-question';
    const { subscribeTaskInterventions } = await import('../../../../src/main/util/task-intervention-events');
    const attention = vi.fn();
    const stopAttention = subscribeTaskInterventions(attention);
    cidsToDrop.add(cid);
    const events: any[] = [];
    const unsub = bus.subscribe(TEST_UID, cid, event => events.push(event));
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'Inspect this project.', forceTo: [AGENT_ID] });
    await vi.waitFor(() => expect(cliRunMock.calls).toHaveLength(1));
    cliRunMock.calls[0].onEvent({ type: 'async-message', itemId: 'native-question', text: 'Which scope?', questions: [{ title: 'Which scope?', options: ['Current', 'All'] }] });
    await vi.waitFor(() => expect(events.some(event => event.msg?.cli_question)).toBe(true));
    const questionEvent = events.find(event => event.msg?.cli_question);
    expect(questionEvent.turn_end).toBe(false);
    expect(questionEvent.msg.cli_question).not.toHaveProperty('expires_at_ms');
    expect(bus.runtimeSnapshot(TEST_UID, cid).activeTurns).toHaveLength(1);
    const questionId = questionEvent.msg.id;
    expect(attention).toHaveBeenCalledExactlyOnceWith({
      attention_id: `cli-question:${questionId}`, user_id: TEST_UID,
      conversation_id: cid, kind: 'interactive_cli_input',
    });
    const [first, second] = await Promise.all([
      bus.submitCliAsyncInput(TEST_UID, cid, questionId, ['Current']),
      bus.submitCliAsyncInput(TEST_UID, cid, questionId, ['Current']),
    ]);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(cliRunMock.activeIngress.submit).toHaveBeenCalledOnce();
    expect(cliRunMock.activeIngress.submit.mock.calls[0][0].text).toBe('Which scope?\nCurrent');
    cliRunMock.releaseActiveIngressRun?.();
    cliRunMock.releaseActiveIngressRun = null;
    await waitForQuiescent(TEST_UID, cid);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row.text)).toEqual(['Inspect this project.', 'Which scope?', 'Which scope?\nCurrent', 'Finished inspecting.']);
    expect(rows[2].cli_answer).toEqual({ message_id: questionId, answers: ['Current'] });
    expect(rows[1].cli_question).not.toHaveProperty('expires_at_ms');
    expect(await bus.submitCliAsyncInput(TEST_UID, cid, questionId, ['Current'])).toEqual(first);
    expect(cliRunMock.calls).toHaveLength(1);
    expect(attention).toHaveBeenCalledOnce();
    stopAttention();
    unsub();
  });

  it('cancels an async question through IPC durably without answering or interrupting the active CLI run', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = { runId: 'cancel-question-run', status: 'completed', output: 'Finished inspecting.' };
    cliRunMock.activeIngress = { submit: vi.fn(async () => ({ mode: 'steered' })) };
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { invokeHandlers } = await import('../../../../src/main/ipc/local_agents');
    const respond = invokeHandlers['localAgents.asyncInputResponse'];
    const cid = 'cid-cli-cancel-question';
    cidsToDrop.add(cid);
    const events: any[] = [];
    const unsub = bus.subscribe(TEST_UID, cid, event => events.push(event));
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'Inspect this project.', forceTo: [AGENT_ID] });
      await vi.waitFor(() => expect(cliRunMock.calls).toHaveLength(1));
      cliRunMock.calls[0].onEvent({ type: 'async-message', itemId: 'native-question', text: 'Which scope?', questions: [{ title: 'Which scope?', options: ['Current', 'All'] }] });
      await vi.waitFor(() => expect(events.some(event => event.msg?.cli_question)).toBe(true));
      const question = events.find(event => event.msg?.cli_question).msg;
      const payload = { cid, message_id: question.id, cancelled: true };
      expect(await respond(payload, { userId: 'other-account' })).toEqual({ ok: false, error: 'expired' });
      const storage = await import('../../../../src/main/storage');
      const rewrite = vi.spyOn(storage, 'rewriteJsonlLine');
      rewrite.mockResolvedValueOnce({ ok: false, error: 'injected write failure' } as any);
      expect(await respond(payload, { userId: TEST_UID })).toEqual({ ok: false, error: 'save_failed' });
      expect(events.filter(event => event.msg?.cli_question?.cancelled)).toHaveLength(0);
      const [first, second] = await Promise.all([
        respond(payload, { userId: TEST_UID }), respond(payload, { userId: TEST_UID }),
      ]);
      expect(first).toEqual({ ok: true, message: { ...question, cli_question: { ...question.cli_question, cancelled: true } } });
      expect(second).toEqual(first);
      expect(events.filter(event => event.msg?.cli_question?.cancelled)).toHaveLength(1);
      expect(cliRunMock.activeIngress.submit).not.toHaveBeenCalled();
      expect(bus.runtimeSnapshot(TEST_UID, cid).activeTurns).toHaveLength(1);
      expect(await respond({ cid, message_id: question.id, answers: ['Current'] }, { userId: TEST_UID })).toEqual({ ok: false, error: 'cancelled' });
      cliRunMock.releaseActiveIngressRun?.();
      cliRunMock.releaseActiveIngressRun = null;
      await waitForQuiescent(TEST_UID, cid);
      const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(rows.map(row => row.text)).toEqual(['Inspect this project.', 'Which scope?', 'Finished inspecting.']);
      expect(rows[1].cli_question.cancelled).toBe(true);
      expect(rows.some(row => row.cli_answer)).toBe(false);
      expect(await respond(payload, { userId: TEST_UID })).toEqual(first);
      expect(cliRunMock.calls).toHaveLength(1);
      rewrite.mockRestore();
    } finally {
      // A timed-out admission may reach the mock after this cleanup.
      cliRunMock.activeIngress = null;
      cliRunMock.releaseActiveIngressRun?.();
      cliRunMock.releaseActiveIngressRun = null;
      unsub();
    }
  });

  it('uses explicit control without analytics attribution to steer the same native CLI run', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    cliRunMock.nextResult = {
      runId: 'native-cli-steer-run',
      status: 'completed',
      output: 'Applied both instructions in one native run.',
    };
    cliRunMock.activeIngress = {
      submit: vi.fn(async (input: any) => {
        cliRunMock.submittedSteers.push(input);
        return { mode: 'steered', acceptedId: input.id };
      }),
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-native-active-steer';
    cidsToDrop.add(cid);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'CLI_NATIVE_ACTIVE_TURN',
      forceTo: [AGENT_ID],
    });

    await vi.waitFor(() => {
      expect(bus.runtimeSnapshot(TEST_UID, cid).activeTurns).toEqual([
        expect.objectContaining({ actor: AGENT_ID, steerable: true }),
      ]);
    });

    const groupChat = await import('../../../../src/main/features/group_chat');
    const steerResult = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: `@${AGENT_NAME} CLI_NATIVE_STEER_UPDATE`,
      steerActiveTurn: true,
    });
    expect(steerResult.ok).toBe(true);
    await vi.waitFor(() => expect(cliRunMock.submittedSteers).toHaveLength(1));
    expect(cliRunMock.submittedSteers[0].text).toContain('CLI_NATIVE_STEER_UPDATE');

    cliRunMock.releaseActiveIngressRun?.();
    cliRunMock.releaseActiveIngressRun = null;
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(bus.runtimeSnapshot(TEST_UID, cid).activeTurns).toEqual([]);
  });

  it.each(['starting', 'ready'])('publishes a queued message and steers it into the same CLI turn when %s', async (phase) => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    cliRunMock.nextResult = {
      runId: 'native-cli-promoted-queue-run',
      status: 'completed',
      output: 'Applied the queued update in the active run.',
    };
    cliRunMock.publishIngress = phase === 'ready';
    cliRunMock.activeIngress = {
      submit: vi.fn(async (input: any) => {
        cliRunMock.submittedSteers.push(input);
        return { mode: 'steered', acceptedId: input.id };
      }),
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
    const cid = `cid-cli-promote-board-queue-${phase}`;
    cidsToDrop.add(cid);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'CLI_PROMOTE_ACTIVE_TURN',
      forceTo: [AGENT_ID],
    });
    await vi.waitFor(() => {
      expect(cliRunMock.calls).toHaveLength(1);
      expect(bus.runtimeSnapshot(TEST_UID, cid).activeTurns).toEqual([
        expect.objectContaining({ actor: AGENT_ID, steerable: phase === 'ready' }),
      ]);
    });

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'CLI_PROMOTE_QUEUED_UPDATE',
      forceTo: [AGENT_ID],
    });
    const queued = (await taskBoard.listTasks(TEST_UID, cid))
      .find((task) => task.status === 'queued');
    expect(queued).toBeTruthy();

    const readMessages = () => fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    try {
      const promoted = await bus.sendConversationTaskNow(TEST_UID, cid, queued!.task_id);
      expect(promoted).toMatchObject({ ok: true, message: { text: 'CLI_PROMOTE_QUEUED_UPDATE' } });
      if (phase === 'starting') {
        expect(readMessages().map(row => row.text)).toEqual(['CLI_PROMOTE_ACTIVE_TURN', 'CLI_PROMOTE_QUEUED_UPDATE']);
        expect(cliRunMock.activeIngress.submit).not.toHaveBeenCalled();
        expect(cliRunMock.calls[0].prompt).not.toContain('CLI_PROMOTE_QUEUED_UPDATE');
        cliRunMock.calls[0].onActiveRunIngress(cliRunMock.activeIngress);
      }
      await vi.waitFor(() => expect(cliRunMock.submittedSteers).toHaveLength(1));
      expect(cliRunMock.submittedSteers[0].text).toContain('CLI_PROMOTE_QUEUED_UPDATE');

      const absorbedRunning = (await taskBoard.listTasks(TEST_UID, cid))
        .find((task) => task.task_id === queued!.task_id);
      expect(absorbedRunning).toMatchObject({
        status: 'running',
        absorbed_into_turn_id: promoted.turn_id,
      });
    } finally {
      cliRunMock.activeIngress = null;
      cliRunMock.releaseActiveIngressRun?.();
      cliRunMock.releaseActiveIngressRun = null;
    }
    await waitForQuiescent(TEST_UID, cid);

    const rows = await taskBoard.listTasks(TEST_UID, cid);
    expect(cliRunMock.calls).toHaveLength(1);
    expect(rows).toHaveLength(2);
    expect(rows.every((task) => task.status === 'done')).toBe(true);
    expect(rows[0].result_msg_id).toBeTruthy();
    expect(rows[1].result_msg_id).toBe(rows[0].result_msg_id);
    expect(readMessages().filter(row => row.text === 'CLI_PROMOTE_QUEUED_UPDATE')).toHaveLength(1);
  });

  it.each([
    ['dispatch_to', 'steered'], ['dispatch_to', 'queued_followup'], ['dispatch_to', 'unavailable'],
    ['hand_off_to', 'steered'], ['hand_off_to', 'queued_followup'], ['hand_off_to', 'unavailable'],
  ] as const)('Send now into a %s CLI preserves the task and result when ingress is %s', async (tool, mode) => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = { runId: 'dispatched-cli', status: 'completed', output: 'CLI task result.' };
    cliRunMock.publishIngress = mode !== 'unavailable';
    cliRunMock.activeIngress = {
      submit: vi.fn(async (input: any) => {
        cliRunMock.submittedSteers.push(input);
        return { mode, acceptedId: input.id };
      }),
    };
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const board = await import('../../../../src/main/features/group_chat/task_board');
    const cid = `cid-${tool}-cli-steer-${mode}`;
    cidsToDrop.add(cid);
    const chats = await import('../../../../src/main/features/chats');
    await chats.createConversation(TEST_UID, { conversationId: cid });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user',
        text: `CLI_STEER_DISPATCH_TEST:${Buffer.from(JSON.stringify({ tool, task: 'Implement the CLI feature.' })).toString('base64')}` });
      await vi.waitFor(() => expect(cliRunMock.calls).toHaveLength(1));
      expect(bus.runtimeSnapshot(TEST_UID, cid).activeTurns).toEqual([
        expect.objectContaining({ actor: AGENT_ID, steerable: mode !== 'unavailable' }),
      ]);
      const child = (await board.listTasks(TEST_UID, cid)).find(task => task.created_by === 'commander')!;
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'Discuss the plan first.', forceTo: [AGENT_ID] });
      const queued = (await board.listTasks(TEST_UID, cid)).find(task => task.status === 'queued')!;
      expect(cliRunMock.submittedSteers).toHaveLength(0);
      const promotion = await bus.sendConversationTaskNow(TEST_UID, cid, queued.task_id);
      expect(promotion).toMatchObject({ ok: true, turn_id: child.turn_id, message: { text: 'Discuss the plan first.' } });
      if (mode === 'unavailable') {
        expect(cliRunMock.submittedSteers).toHaveLength(0);
      } else {
        await vi.waitFor(() => expect(cliRunMock.submittedSteers).toHaveLength(1));
        expect(cliRunMock.submittedSteers[0].text).toContain('Discuss the plan first.');
      }
      if (mode === 'steered') {
        await vi.waitFor(async () => expect((await board.listTasks(TEST_UID, cid)).find(task => task.task_id === queued.task_id))
          .toMatchObject({ status: 'running', absorbed_into_task_id: child.task_id }));
      } else {
        expect((await board.listTasks(TEST_UID, cid)).find(task => task.task_id === queued.task_id))
          .toMatchObject({ status: 'queued' });
      }
      cliRunMock.activeIngress = null;
      cliRunMock.releaseActiveIngressRun?.();
      cliRunMock.releaseActiveIngressRun = null;
      await waitForQuiescent(TEST_UID, cid);
      const rows = await board.listTasks(TEST_UID, cid);
      const settledChild = rows.find(task => task.task_id === child.task_id)!;
      const update = rows.find(task => task.task_id === queued.task_id)!;
      expect(settledChild).toMatchObject({ status: 'done', instruction: 'Implement the CLI feature.' });
      expect(update.status).toBe('done');
      expect(streamProbe.dispatchResults).toHaveLength(1);
      expect(streamProbe.dispatchResults[0]).toContain(tool === 'hand_off_to' ? '"ok":true' : 'CLI task result.');
      expect(cliRunMock.calls).toHaveLength(mode === 'steered' ? 1 : 2);
      if (mode === 'steered') expect(update.result_msg_id).toBe(settledChild.result_msg_id);
      else expect(cliRunMock.calls[1].prompt).toContain('Discuss the plan first.');
      const messages = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
        .split('\n').filter(Boolean).map(line => JSON.parse(line));
      expect(messages.filter(message => message.from === 'user' && message.text === 'Discuss the plan first.')).toHaveLength(1);
      expect(messages.filter(message => message.from === AGENT_ID && message.turn_id === child.turn_id
        && message.text === 'CLI task result.')).toHaveLength(1);
      expect(loggerMocks.warn).not.toHaveBeenCalled();
    } finally {
      cliRunMock.activeIngress = null;
      cliRunMock.releaseActiveIngressRun?.();
      cliRunMock.releaseActiveIngressRun = null;
    }
  });

  it('keeps an explicitly non-steering CLI message in FIFO despite Send now attribution', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    cliRunMock.nextResult = {
      runId: 'continuous-background-turn',
      status: 'completed',
      output: 'Background work and its resumed answer finished.',
    };
    cliRunMock.activeIngress = {
      submit: vi.fn(async (input: any) => {
        cliRunMock.submittedSteers.push(input);
        return { mode: 'steered', acceptedId: input.id };
      }),
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-background-default-fifo';
    cidsToDrop.add(cid);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'FIRST_LONG_BACKGROUND_TASK',
      forceTo: [AGENT_ID],
    });
    await vi.waitFor(() => expect(cliRunMock.releaseActiveIngressRun).toBeTypeOf('function'));

    const groupChat = await import('../../../../src/main/features/group_chat');
    const queuedResult = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: `@${AGENT_NAME} SECOND_MESSAGE_MUST_WAIT`,
      entry_point: 'queue_send_now',
      steerActiveTurn: false,
    });
    expect(queuedResult.ok).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(cliRunMock.submittedSteers).toHaveLength(0);
    expect(cliRunMock.calls).toHaveLength(1);

    cliRunMock.activeIngress = null;
    cliRunMock.releaseActiveIngressRun?.();
    cliRunMock.releaseActiveIngressRun = null;
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[1].prompt).toContain('SECOND_MESSAGE_MUST_WAIT');
  });

  it('dropConv terminates the worker so it doesn\'t leak after conv delete', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe(TEST_UID, TEST_CID, () => {});
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: 'hello',
    });
    const stateBefore = bus._cidStateForTest(TEST_UID, TEST_CID);
    expect(stateBefore).toBeTruthy();

    await bus.dropConv(TEST_UID, TEST_CID);
    const stateAfter = bus._cidStateForTest(TEST_UID, TEST_CID);
    expect(stateAfter).toBeNull();
    // Worker.terminated flag was set; the loop's `while (!w.terminated)`
    // now exits at the next wake. We can't observe the loop exit
    // directly, but isQuiescent reports true (since cid state is gone).
    expect(bus.isQuiescent(TEST_UID, TEST_CID)).toBe(true);
  });

  it('dropConv rejects late enqueue admission while an active worker unwinds', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid: TEST_CID,
      fromActorId: 'user',
      text: 'ACTIVE_TURN_TEST',
    });
    const deadline = Date.now() + 2_000;
    while (!streamGate.releaseActiveTurn && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(streamGate.releaseActiveTurn).toBeTypeOf('function');

    const dropping = bus.dropConv(TEST_UID, TEST_CID);
    await expect(bus.enqueue({
      uid: TEST_UID,
      cid: TEST_CID,
      fromActorId: 'user',
      text: 'must not resurrect deleted runtime',
    })).rejects.toMatchObject({ code: 'E_CONVERSATION_TERMINATING' });

    streamGate.releaseActiveTurn?.();
    await dropping;
    expect(bus._cidStateForTest(TEST_UID, TEST_CID)).toBeNull();
  });

  it('dropConv drains an enqueue already admitted before terminating workers', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    let enterGate!: () => void;
    let releaseGate!: () => void;
    const entered = new Promise<void>((resolve) => { enterGate = resolve; });
    const released = new Promise<void>((resolve) => { releaseGate = resolve; });
    bus._setEnqueueAdmissionGateForTest(async () => {
      enterGate();
      await released;
    });

    try {
      const enqueuing = bus.enqueue({
        uid: TEST_UID,
        cid: TEST_CID,
        fromActorId: 'user',
        text: 'admitted before deletion',
      });
      await entered;
      let dropResolved = false;
      const dropping = bus.dropConv(TEST_UID, TEST_CID).then(() => { dropResolved = true; });
      await Promise.resolve();
      expect(dropResolved).toBe(false);

      releaseGate();
      await enqueuing;
      await dropping;
      expect(bus._cidStateForTest(TEST_UID, TEST_CID)).toBeNull();
    } finally {
      bus._setEnqueueAdmissionGateForTest(null);
      releaseGate?.();
    }
  });

  it('does not inject handback into an in-loop external CLI dispatch that does not own the floor', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'direct-cli-run',
      status: 'completed',
      output: 'I will handle this directly.',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-direct-no-capability-handback';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({
        tool: 'dispatch_to',
        path: path.join(tmpDir, 'unused.txt'),
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].prompt).not.toContain('primary outcome exceeds');
    expect(cliRunMock.calls[0].prompt).not.toContain('<handback');
  });

  it('relays content-free CLI activity live without persisting heartbeat spam', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const privateThought = 'PRIVATE_CLI_THOUGHT_MUST_NOT_CROSS_BUS';
    const publicSummary = 'Reviewing the current implementation';
    cliRunMock.nextEvents.push(
      { type: 'thinking', chars: 17, summary: publicSummary, itemId: 'reasoning-1', text: privateThought },
      { type: 'thinking', chars: 17, summary: publicSummary, itemId: 'reasoning-1', heartbeat: true, text: privateThought },
      {
        type: 'status',
        status: 'tool-progress',
        tool: 'exec_command',
        callId: 'exec-1',
        heartbeat: true,
      },
    );
    cliRunMock.nextResult = {
      runId: 'cli-activity-heartbeat',
      status: 'completed',
      output: 'Activity test complete.',
    };

    const cid = 'cid-cli-activity-heartbeat';
    const events: any[] = [];
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe(TEST_UID, cid, event => events.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} run the activity test`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const liveCliEvents = events
      .filter(event => event.type === 'process' && event.data?.type === 'event')
      .map(event => event.data?.event)
      .filter(event => event?.stream === 'cli');
    expect(liveCliEvents).toEqual(expect.arrayContaining([
      {
        stream: 'cli',
        data: { type: 'thinking', chars: 17, summary: publicSummary, itemId: 'reasoning-1' },
      },
      {
        stream: 'cli',
        data: { type: 'thinking', chars: 17, summary: publicSummary, itemId: 'reasoning-1', heartbeat: true },
      },
      {
        stream: 'cli',
        data: {
          type: 'status',
          status: 'tool-progress',
          tool: 'exec_command',
          callId: 'exec-1',
          heartbeat: true,
        },
      },
    ]));
    expect(JSON.stringify(liveCliEvents)).not.toContain(privateThought);

    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    const persistedCliEvents = (reply?.process || [])
      .filter((item: any) => item?.type === 'event' && item?.event?.stream === 'cli')
      .map((item: any) => item.event);
    expect(persistedCliEvents).toContainEqual({
      stream: 'cli',
      data: { type: 'thinking', chars: 17, summary: publicSummary, itemId: 'reasoning-1' },
    });
    expect(persistedCliEvents.some((event: any) => event.data?.heartbeat === true)).toBe(false);
    expect(JSON.stringify(reply)).not.toContain(privateThought);
  });

  it('keeps runner idle ticks on the live wire and persists the background-task status once', async () => {
    // A run held open by a background task emits an idle tick every 30 s until
    // the idle-kill window; persisting each one grew the synced conversation by
    // ~2 rows per stalled minute while the renderer showed a single wait row.
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const waitingOn = [{ taskId: 'bz0apow42', label: 'Start Web dev server on :9000' }];
    cliRunMock.nextEvents.push(
      {
        type: 'status', status: 'background-started',
        taskId: 'bz0apow42', taskType: 'local_bash', message: 'Start Web dev server on :9000',
      },
      { type: 'idle', stalledMs: 95_000, waitingOn },
      { type: 'idle', stalledMs: 125_000, waitingOn },
      { type: 'status', status: 'background-stopped', taskId: 'bz0apow42' },
    );
    cliRunMock.nextResult = {
      runId: 'cli-idle-ticks',
      status: 'completed',
      output: 'Dev server is running.',
    };

    const cid = 'cid-cli-idle-ticks';
    const events: any[] = [];
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe(TEST_UID, cid, event => events.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} start the dev server`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const liveCliEvents = events
      .filter(event => event.type === 'process' && event.data?.type === 'event')
      .map(event => event.data?.event)
      .filter(event => event?.stream === 'cli');
    // The live rail still receives every tick, with the task it is waiting on.
    expect(liveCliEvents.filter(event => event.data?.type === 'idle')).toEqual([
      { stream: 'cli', data: { type: 'idle', stalledMs: 95_000, waitingOn } },
      { stream: 'cli', data: { type: 'idle', stalledMs: 125_000, waitingOn } },
    ]);

    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    const persistedCliEvents = (reply?.process || [])
      .filter((item: any) => item?.type === 'event' && item?.event?.stream === 'cli')
      .map((item: any) => item.event.data);
    expect(persistedCliEvents.filter((data: any) => data?.type === 'idle')).toHaveLength(0);
    expect(persistedCliEvents.filter((data: any) => data?.status === 'background-started')).toEqual([{
      type: 'status', status: 'background-started',
      taskId: 'bz0apow42', taskType: 'local_bash', message: 'Start Web dev server on :9000',
    }]);
  });

  it('persists every non-ephemeral CLI process event without a per-turn item limit', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const processEventCount = 350;
    cliRunMock.nextEvents.push(...Array.from({ length: processEventCount }, (_, index) => ({
      type: 'thinking',
      chars: index + 1,
      summary: `Persisted process step ${index}`,
      itemId: `reasoning-${index}`,
    })));
    cliRunMock.nextResult = {
      runId: 'cli-unbounded-process-history',
      status: 'completed',
      output: 'All process history persisted.',
    };

    const cid = 'cid-cli-unbounded-process-history';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} retain the complete process history`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    const persistedThinking = (reply?.process || [])
      .filter((item: any) => item?.type === 'event'
        && item?.event?.stream === 'cli'
        && item?.event?.data?.type === 'thinking');

    expect(persistedThinking).toHaveLength(processEventCount);
    expect(persistedThinking[0]?.event?.data?.itemId).toBe('reasoning-0');
    expect(persistedThinking.at(-1)?.event?.data?.itemId).toBe(`reasoning-${processEventCount - 1}`);
    expect(reply?.process?.at(-1)).toMatchObject({
      type: 'event',
      event: {
        stream: 'runtime',
        data: { duration_ms: expect.any(Number) },
      },
    });
  });

  it('keeps a user-selected external CLI as the sticky recipient after completed replies', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'user-selected-cli-first',
      status: 'completed',
      output: 'The first requested change is complete.\n<handback />',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const cid = 'cid-cli-user-selected-sticky';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} make the requested change`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].prompt).not.toContain('## Return control to commander');
    let floor = await state.readState(TEST_UID, cid);
    expect(floor.active_recipient).toBe(AGENT_ID);
    expect(floor.active_recipient_source).toBe('user_selection');

    cliRunMock.nextResult = {
      runId: 'user-selected-cli-follow-up',
      status: 'completed',
      output: 'The follow-up is complete too.\n<handback />',
    };
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'also update the adjacent test',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[1].prompt).not.toContain('## Return control to commander');
    floor = await state.readState(TEST_UID, cid);
    expect(floor.active_recipient).toBe(AGENT_ID);
    expect(floor.active_recipient_source).toBe('user_selection');
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row: any) => row.from === AGENT_ID)).toHaveLength(2);
    expect(rows.some((row: any) => String(row.text || '').includes('<handback />'))).toBe(false);
  });

  it('routes a CLI bridge transfer through the ordinary Agent handback path exactly once', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'cli-commander-automation-handoff',
      status: 'completed',
      output: 'This Orkas automation mutation requires the Commander.',
      commanderHandoff: {
        reason: 'CLI_COMMANDER_AUTOMATION_HANDOFF_TEST: automation CRUD is Commander-only.',
        context: 'Create a daily 08:00 benchmark run that repairs safe failures and reports confirmation gates.',
      },
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const autoTasks = await import('../../../../src/main/features/auto_tasks');
    const cid = 'cid-cli-commander-automation-handoff';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} create the daily benchmark automation`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0]).not.toHaveProperty('enabledConnectorIds');
    const commanderInput = streamProbe.messages.find((message) => (
      message.includes('CLI_COMMANDER_AUTOMATION_HANDOFF_TEST')
    ));
    expect(commanderInput).toContain('create the daily benchmark automation');
    expect(commanderInput).toContain('daily 08:00 benchmark run');
    expect(commanderInput).toContain('<agent-handback>');
    expect(commanderInput).toContain('"reason": "capability_boundary"');
    expect(commanderInput).not.toContain('explicit_cli_transfer');

    // Nothing the commander says can write an automation any more: the reply
    // is prose and the `auto_tasks` tool is the only writer.
    expect(await autoTasks.listTasks(TEST_UID)).toEqual([]);
    // An explicit CLI bridge transfer returns the default reply target too.
    const handbackFloor = await state.readState(TEST_UID, cid);
    expect(handbackFloor.active_recipient).toBeUndefined();
    expect(handbackFloor.active_recipient_source).toBeUndefined();

    // The handback itself is what this case owns; the automation write lives in
    // the `auto_tasks` tool (`auto_tasks_tool.test.ts`) since the container
    // protocol was retired on 2026-09-13 (review P3-2).
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row: any) => row.from === 'commander'
      && String(row.text || '').includes('benchmark automation'))).toHaveLength(1);
  });

  it('returns the reply target to Commander on an explicit CLI capability handback', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'user-floor-capability-handback',
      status: 'completed',
      output: 'This Orkas automation mutation requires the Commander.',
      commanderHandoff: {
        reason: 'CLI_USER_FLOOR_HANDBACK_TEST: automation CRUD is Commander-only.',
      },
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const cid = 'cid-user-floor-survives-handback';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} create the daily benchmark automation`,
    });
    await waitForQuiescent(TEST_UID, cid);

    // The commander was woken for this hop...
    expect(streamProbe.messages.some((message) => (
      message.includes('CLI_USER_FLOOR_HANDBACK_TEST')
    ))).toBe(true);
    // ...and owns the next ordinary user reply as well.
    const afterHandback = await state.readState(TEST_UID, cid);
    expect(afterHandback.active_recipient).toBeUndefined();
    expect(afterHandback.active_recipient_source).toBeUndefined();

    // The next message carries NO mention, so it routes purely by the floor.
    const followUp = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'keep going',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(followUp.to).toEqual(['commander']);
    expect(cliRunMock.calls).toHaveLength(1);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const followUpRow = rows.find((row: any) => row.text === 'keep going');
    expect(followUpRow?.to).toEqual(['commander']);
  });

  it('does not wake Commander from a handoff request attached to a failed CLI run', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'failed-cli-handoff',
      status: 'failed',
      output: 'Partial, unverified work.',
      error: 'backend failed after requesting transfer',
      commanderHandoff: {
        reason: 'CLI_COMMANDER_AUTOMATION_HANDOFF_TEST: should not execute.',
      },
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const autoTasks = await import('../../../../src/main/features/auto_tasks');
    const cid = 'cid-failed-cli-commander-handoff';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} create an automation`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(streamProbe.messages).toEqual([]);
    expect(await autoTasks.listTasks(TEST_UID)).toEqual([]);
    expect((await state.readState(TEST_UID, cid)).active_recipient).toBe(AGENT_ID);
  });

  it('uses the ordinary Agent ledger resume for a Commander-routed CLI bridge transfer', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'ledger-cli-bridge-handoff',
      status: 'completed',
      output: 'The next step requires Commander-owned automation.',
      commanderHandoff: {
        reason: 'CLI_LEDGER_HANDOFF_TEST: automation CRUD is Commander-only.',
        context: 'Resume the broader workflow after creating the scheduled task.',
      },
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const cid = 'cid-cli-ledger-shared-handback';
    const triggerMessage = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'COMMANDER_CLI_LEDGER_ROUTE_TEST',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    const cliWireContext = `${cliRunMock.calls[0].systemPrompt || ''}\n${cliRunMock.calls[0].prompt || ''}`;
    expect(cliWireContext).toContain('COMMANDER_CLI_LEDGER_ROUTE_TEST');
    expect(cliWireContext).toContain('CLI_LEDGER_TASK_TEST');
    expect(cliRunMock.calls[0].prompt).toContain('Return the result to Commander, who will continue the remaining work.');
    expect(cliRunMock.calls[0].prompt).not.toContain('completion returns only the conversation floor');
    expect(cliRunMock.calls[0].prompt).not.toContain('<referenced-messages>');
    expect(cliWireContext.match(/COMMANDER_CLI_LEDGER_ROUTE_TEST/g)).toHaveLength(1);
    const resumeInput = streamProbe.messages.find((message) => (
      message.includes('CLI_LEDGER_HANDOFF_TEST')
    ));
    expect(resumeInput).toContain('<orchestration-resume>');
    expect(resumeInput).toContain('Continue the broader Commander workflow.');
    expect(resumeInput).not.toContain('<agent-handback>');
    const floor = await state.readState(TEST_UID, cid);
    expect(floor.orchestration_ledger).toBeUndefined();
    expect(floor.active_recipient).toBeUndefined();

    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.some((row: any) => row.from === AGENT_ID
      && row.dispatch
      && String(row.model_text || '').includes('<agent-handback>'))).toBe(false);
    const hiddenDispatch = rows.find((row: any) => (
      row.from === 'commander'
      && row.dispatch === true
      && row.text === 'CLI_LEDGER_TASK_TEST'
    ));
    expect(hiddenDispatch?.source_message_id).toBe(triggerMessage.id);
    expect(hiddenDispatch?.references).toBeUndefined();
  });

  it('keeps a hand-off without resume on an interactive external CLI and hides a stray completion marker', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'interactive-cli-start',
      status: 'completed',
      output: 'I have the conversation. Tell me when the task is complete.',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const cid = 'cid-cli-interactive-lifecycle-handback';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({
        tool: 'hand_off_to',
        path: path.join(tmpDir, 'unused.txt'),
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    // Nothing is left for Commander, so the CLI gets no return-control guidance.
    expect(cliRunMock.calls[0].prompt).not.toContain('## Return control to commander');
    expect(cliRunMock.calls[0].prompt).not.toContain('completed_handoff');
    expect(cliRunMock.calls[0].prompt).not.toContain('primary outcome exceeds');
    let floor = await state.readState(TEST_UID, cid);
    expect(floor.active_recipient).toBe(AGENT_ID);
    expect(floor.active_recipient_source).toBe('commander_handoff');
    const commanderTurnCount = streamProbe.messages.length;

    cliRunMock.nextResult = {
      runId: 'interactive-cli-complete',
      status: 'completed',
      output: 'The handed-off task is complete.\n<handback reason="completed_handoff" />',
    };
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'That completes it.',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[1].prompt).not.toContain('## Return control to commander');
    floor = await state.readState(TEST_UID, cid);
    expect(floor.active_recipient).toBe(AGENT_ID);
    expect(floor.active_recipient_source).toBe('commander_handoff');
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const completedReply = rows.find((row: any) => row.from === AGENT_ID
      && String(row.text || '').includes('handed-off task is complete'));
    expect(completedReply?.text).toBe('The handed-off task is complete.');
    expect(rows.some((row: any) => row.from === AGENT_ID
      && row.dispatch
      && Array.isArray(row.to)
      && row.to.includes('commander'))).toBe(false);
    expect(streamProbe.messages).toHaveLength(commanderTurnCount);
    expect(streamProbe.messages.some((message) => message.includes('<agent-handback>'))).toBe(false);
  });

  it.each(['codex', 'opencode'] as const)(
    'initialises a %s coding CLI conversation cwd from the agent project-dir setting without replaying or asking again',
    async (cli) => {
      const paths = await import('../../../../src/main/paths');
      const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
      spec.runtime = { kind: 'cli', cli };
      fs.writeFileSync(agentFile, JSON.stringify(spec));

      const projectDir = path.join(tmpDir, 'repo');
      fs.mkdirSync(projectDir);
      const agents = await import('../../../../src/main/features/agents');
      await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, projectDir);

      const bus = await import('../../../../src/main/features/group_chat/bus');
      const state = await import('../../../../src/main/features/group_chat/state');
      const cid = 'cid-coding-dir';
      await bus.enqueue({
        uid: TEST_UID, cid, fromActorId: 'user',
        text: `@${AGENT_NAME} 看一下这个项目`,
      });
      await waitForQuiescent(TEST_UID, cid);

      expect(cliRunMock.calls).toHaveLength(1);
      expect(cliRunMock.calls[0].cli).toBe(cli);
      expect(cliRunMock.calls[0].cwd).toBe(projectDir);
      if (cli === 'codex') expect(cliRunMock.calls[0].prompt).toBe('看一下这个项目');
      else expect(cliRunMock.calls[0].prompt).toMatch(/看一下这个项目$/);
      expect(`${cliRunMock.calls[0].systemPrompt || ''}\n${cliRunMock.calls[0].prompt}`).toContain(
        '## Output protocol — switching project directory',
      );
      expect(`${cliRunMock.calls[0].systemPrompt || ''}\n${cliRunMock.calls[0].prompt}`)
        .toContain('<agent-input-form>');
      expect(cliRunMock.calls[0].prompt).not.toContain('## Conversation context recovered by Orkas');
      const st = await state.readState(TEST_UID, cid);
      expect(st.coding_project_dir).toBe(projectDir);
      expect(st.coding_project_dir_explicit).toBe(true);
      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(rows.some((row: any) => row.form?.fields?.some((field: any) => field.id === 'project_dir')))
        .toBe(false);
    },
  );

  it.each(['workspace', 'legacy workspace', 'legacy explicit'] as const)(
    'applies a saved Agent directory to an existing coding conversation from %s', async (startingChoice) => {
      const paths = await import('../../../../src/main/paths');
      const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
      spec.runtime = { kind: 'cli', cli: 'codex' };
      fs.writeFileSync(agentFile, JSON.stringify(spec));

      const agents = await import('../../../../src/main/features/agents');
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const workspace = await import('../../../../src/main/features/user_workspace');
      const original = path.join(tmpDir, 'original-workspace');
      const selected = path.join(tmpDir, 'selected-repo');
      fs.mkdirSync(original);
      fs.mkdirSync(selected);
      expect(workspace.setWorkspacePath(TEST_UID, original).ok).toBe(true);
      const cid = 'cid-existing-coding-dir';
      const send = async (instruction: string) => {
        await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID], text: instruction });
        await waitForQuiescent(TEST_UID, cid);
      };
      cliRunMock.nextResult = { runId: 'old-run', status: 'completed', output: 'Done.', sessionId: 'old-thread' };
      await send('Inspect the current project.');
      expect(cliRunMock.calls[0].cwd).toBe(original);

      const directoryFile = paths.localCliDirectoryFile(TEST_UID, cid);
      if (startingChoice !== 'workspace') {
        fs.writeFileSync(directoryFile, JSON.stringify({
          version: 1, directory: original, explicit: startingChoice === 'legacy explicit',
        }));
      }
      await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, selected);

      if (startingChoice === 'workspace') {
        const sessions = await import('../../../../src/main/features/local_agents/sessions');
        const previous = await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex');
        expect(previous).toMatchObject({ sessionId: 'old-thread', turnId: expect.any(String), sourceMessageId: expect.any(String) });
        await bus.enqueue({
          uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID], text: 'Resume the previous task.',
          failedTurnRetryMode: 'resume', retryFailedTurnId: previous!.turnId,
          retrySourceMessageId: previous!.sourceMessageId,
        });
        await waitForQuiescent(TEST_UID, cid);
        const chat = await import('../../../../src/main/features/group_chat');
        expect(await chat.readMessages(TEST_UID, cid)).toContainEqual(expect.objectContaining({ failure_code: 'retry_state_unavailable' }));
        expect(cliRunMock.calls).toHaveLength(1);
        expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex')).toEqual(previous);
      }

      cliRunMock.nextResult = { runId: 'next-run', status: 'completed', output: 'Done.', sessionId: 'next-thread' };
      await send('Inspect the configured project.');
      const expected = startingChoice === 'legacy explicit' ? original : selected;
      expect(cliRunMock.calls[1].cwd).toBe(expected);
      expect(cliRunMock.calls[1].resumeSessionId).toBe(expected === original ? 'old-thread' : undefined);

      await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, '');
      await send('Use the workspace setting.');
      expect(cliRunMock.calls[2].cwd).toBe(original);
      expect(cliRunMock.calls[2].resumeSessionId).toBe(expected === original ? 'next-thread' : undefined);
    },
  );

  it.each([
    { label: 'Project workspace when no Agent override exists', customOverride: false },
    { label: 'Agent custom directory ahead of the Project workspace', customOverride: true },
  ])('uses $label as the OpenCode project_dir without a first-turn form', async ({ customOverride }) => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'opencode' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const projects = await import('../../../../src/main/features/projects');
    const createdProject = await projects.createProject(TEST_UID, 'OpenCode default workspace');
    if (!createdProject.ok) throw new Error('project setup failed');
    const projectId = createdProject.project.project_id;
    await projects.addAgentBinding(TEST_UID, projectId, AGENT_ID);
    const projectDir = path.join(tmpDir, 'project-workspace');
    fs.mkdirSync(projectDir, { recursive: true });
    const userWorkspace = await import('../../../../src/main/features/user_workspace');
    const workspaceResult = userWorkspace.setWorkspacePath(TEST_UID, projectDir, projectId);
    expect(workspaceResult.ok).toBe(true);
    const customDir = path.join(tmpDir, 'agent-custom-workspace');
    if (customOverride) {
      fs.mkdirSync(customDir, { recursive: true });
      const agents = await import('../../../../src/main/features/agents');
      await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, customDir);
    }
    const expectedDir = customOverride ? customDir : projectDir;
    const chats = await import('../../../../src/main/features/chats');
    const cid = 'cid-opencode-project-default';
    const conversation = await chats.createConversation(TEST_UID, {
      conversationId: cid,
      projectId,
      title: 'OpenCode project task',
    });
    expect(conversation.project_id).toBe(projectId);
    expect((await chats.getConversation(TEST_UID, cid))?.project_id).toBe(projectId);
    expect(userWorkspace.getWorkspacePath(TEST_UID, projectId)).toBe(projectDir);

    cliRunMock.nextResult = {
      runId: 'opencode-project-default',
      status: 'completed',
      output: 'Project inspected.',
    };
    const groupChat = await import('../../../../src/main/features/group_chat');
    const state = await import('../../../../src/main/features/group_chat/state');
    await groupChat.send({
      userId: TEST_UID,
      cid,
      text: `@${AGENT_NAME} inspect this project`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0]).toMatchObject({
      cli: 'opencode',
      cwd: expectedDir,
      conversationTitle: 'OpenCode project task',
    });
    expect(`${cliRunMock.calls[0].systemPrompt || ''}\n${cliRunMock.calls[0].prompt}`).toContain(
      '## Output protocol — switching project directory',
    );
    const current = await state.readState(TEST_UID, cid);
    expect(current.coding_project_dir).toBe(expectedDir);
    expect(current.coding_project_dir_explicit).toBe(customOverride ? true : undefined);
    const mainFile = paths.projectChatJsonlFile(TEST_UID, projectId, cid);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.some((row: any) => row.form?.fields?.some((field: any) => field.id === 'project_dir')))
      .toBe(false);
  });

  it('persists files and process detail from a real result-only OpenCode multi-file write event', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'opencode' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const projectDir = path.join(tmpDir, 'workspace');
    const agents = await import('../../../../src/main/features/agents');
    await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, projectDir);
    const producedFile = path.join(projectDir, 'snake.html');
    const outsideFile = path.join(tmpDir, 'outside', 'customer-plan.md');
    const traversalFile = path.join(tmpDir, 'outside', 'traversal.ts');
    const misleadingInsideFile = path.join(projectDir, 'customer-plan.md');
    const misleadingTraversalFile = path.join(projectDir, 'traversal.ts');
    const nestedRelativeFiles = [
      'nested/path.ts',
      'nested/file.ts',
      'nested/file-path.ts',
      'nested/filePath.ts',
      'nested/filename.ts',
    ];
    const expectedProduced = [
      producedFile,
      ...nestedRelativeFiles.map(file => path.join(projectDir, file)),
    ];
    for (const file of expectedProduced) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, file === producedFile ? '<main>snake</main>' : 'export {};');
    }
    for (const file of [outsideFile, traversalFile, misleadingInsideFile, misleadingTraversalFile]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'pre-existing, not produced by this turn');
    }
    const opencode = await import('../../../../src/main/features/local_agents/backends/opencode');
    const mapped = opencode.mapOpencodeEvent({
      type: 'tool_use',
      part: {
        tool: 'write',
        callID: 'write-result-only',
        state: {
          status: 'completed',
          input: {
            filePath: 'snake.html',
            files: [
              { path: nestedRelativeFiles[0] },
              { file: nestedRelativeFiles[1] },
              { file_path: nestedRelativeFiles[2] },
              { filePath: nestedRelativeFiles[3] },
              { filename: nestedRelativeFiles[4] },
              { path: outsideFile },
              { filePath: 'nested/../../outside/traversal.ts' },
            ],
            content: '<main>private write body</main>',
          },
          output: 'created',
          time: { start: 100, end: 125 },
        },
      },
    });
    expect(mapped?.event).toMatchObject({
      type: 'tool-event',
      phase: 'result',
      tool: 'write',
      callId: 'write-result-only',
      durationMs: 25,
      output: 'created',
    });
    expect(JSON.stringify(mapped?.event)).not.toContain('private write body');
    const actualRunner = await vi.importActual<typeof import(
      '../../../../src/main/features/local_agents/runner'
    )>('../../../../src/main/features/local_agents/runner');
    const safeEvent = actualRunner.redactPrivateLocalAgentEvent(mapped!.event, projectDir);
    expect((safeEvent as any).input.files).toContainEqual({ displayPath: 'customer-plan.md' });
    expect((safeEvent as any).input.files).toContainEqual({ displayPath: 'traversal.ts' });
    cliRunMock.nextEvents.push(safeEvent);
    cliRunMock.nextResult = {
      runId: 'result-only-write',
      status: 'completed',
      output: 'Created the requested file.',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-result-only-write';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} create the file`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].cwd).toBe(projectDir);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim()
      .split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    // Delivery selection intentionally publishes only the primary HTML file;
    // every nested write still enters conversation ownership for later turns.
    expect(reply?.produced).toContain(producedFile);
    const ownedPaths = bus._cidStateForTest(TEST_UID, cid)?.producedPaths;
    for (const file of expectedProduced) expect(ownedPaths?.has(file)).toBe(true);
    expect(ownedPaths?.has(outsideFile)).toBe(false);
    expect(ownedPaths?.has(traversalFile)).toBe(false);
    expect(ownedPaths?.has(misleadingInsideFile)).toBe(false);
    expect(ownedPaths?.has(misleadingTraversalFile)).toBe(false);
    expect(reply?.process).toContainEqual({
      type: 'event',
      event: { stream: 'cli', data: safeEvent },
    });
  });

  it.each(['result only', 'start and result', 'partial write'] as const)(
    'keeps OpenCode failure separate from file delivery: %s', async scenario => {
      const paths = await import('../../../../src/main/paths');
      const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
      spec.runtime = { kind: 'cli', cli: 'opencode' };
      fs.writeFileSync(agentFile, JSON.stringify(spec));
      const workdir = path.join(tmpDir, 'workspace');
      const agents = await import('../../../../src/main/features/agents');
      fs.mkdirSync(workdir, { recursive: true });
      expect(await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, workdir)).toMatchObject({ path: workdir });
      const oldFile = path.join(workdir, 'existing-report.txt');
      const newFile = path.join(workdir, 'new-report.txt');
      fs.writeFileSync(oldFile, 'Original content');
      const { mapOpencodeEvent } = await import('../../../../src/main/features/local_agents/backends/opencode');
      const { redactPrivateLocalAgentEvent } = await vi.importActual<typeof import(
        '../../../../src/main/features/local_agents/runner'
      )>('../../../../src/main/features/local_agents/runner');
      const input = scenario === 'partial write'
        ? { files: [{ filePath: newFile }, { filePath: oldFile }] }
        : { filePath: oldFile };
      const event = (status: string, payload: Record<string, unknown> = {}) => {
        const mapped = mapOpencodeEvent({
          type: 'tool_use', part: { tool: 'edit', callID: 'edit-report', state: { status, input, ...payload } },
        })?.event;
        return redactPrivateLocalAgentEvent(mapped!, workdir);
      };
      if (scenario !== 'result only') cliRunMock.nextEvents.push(event('running'));
      if (scenario === 'partial write') {
        cliRunMock.afterEvent = ({ phase }) => {
          if (phase === 'use') {
            fs.writeFileSync(newFile, 'Verified partial result');
            cliRunMock.calls[0].onEvent({ type: 'file-change', paths: [newFile] });
          }
        };
      }
      cliRunMock.nextEvents.push(event('error', { error: 'Edit could not be completed' }));
      cliRunMock.nextResult = {
        runId: 'opencode-failed-edit', status: 'failed', output: '',
        error: 'Could not continue the report', failureCategory: 'cli_failed_after_output',
      };
      const group = await import('../../../../src/main/features/group_chat');
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const cid = 'cid-opencode-failed-edit';
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} update the report` });
      await waitForQuiescent(TEST_UID, cid);

      const reply = (await group.readMessages(TEST_UID, cid)).find(row => row.from === AGENT_ID);
      expect(reply?.failure_code).toBe('cli_failed_after_output');
      expect(reply?.text).toContain('Could not continue the report');
      expect(reply?.process).toContainEqual({
        type: 'event', event: { stream: 'cli', data: expect.objectContaining({ phase: 'result', isError: true }) },
      });
      expect(reply?.produced ?? []).toEqual(scenario === 'partial write' ? [newFile] : []);
      expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(oldFile)).toBe(false);
      expect(fs.readFileSync(oldFile, 'utf8')).toBe('Original content');
      if (scenario === 'partial write') {
        expect(fs.readFileSync(newFile, 'utf8')).toBe('Verified partial result');
      }
    },
  );

  it.each(['unchanged', 'replaced', 'removed', ...(process.platform === 'win32' ? [] : ['retargeted'])])('keeps the selected ordinary CLI path after a failed edit when still eligible (%s)', async change => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-cli-shell-output';
    const userWorkspace = await import('../../../../src/main/features/user_workspace');
    const root = path.join(tmpDir, 'cli-shell-workspace');
    fs.mkdirSync(root, { recursive: true });
    expect(userWorkspace.setWorkspacePath(TEST_UID, root).ok).toBe(true);
    const workspace = userWorkspace.getWorkspacePath(TEST_UID, undefined, cid);
    const screenshot = path.join(workspace, 'shots', 'dialog.png');
    const olderFile = path.join(workspace, 'notes', 'existing.png');
    fs.mkdirSync(path.dirname(olderFile), { recursive: true });
    fs.writeFileSync(olderFile, Buffer.from('pre-existing bytes'));
    const past = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(olderFile, past, past);

    // An existing user file rewritten during the run stays foreign: only
    // files created by the run may be adopted.
    const editedFile = path.join(workspace, 'notes', 'edited.png');
    fs.writeFileSync(editedFile, Buffer.from('user bytes'));
    const replacement = path.join(workspace, 'notes', 'replacement.png');
    if (change === 'replaced') fs.writeFileSync(replacement, 'concurrent replacement');
    let accepted: string[] | undefined;
    // A native shell command (e.g. a Playwright screenshot) writes the file;
    // no Write/Edit tool event names it.
    cliRunMock.nextEvents.push(
      { type: 'text-delta', text: 'Captured.', itemId: 'm1' },
      { type: 'tool-event', phase: 'use', tool: 'Edit', callId: 'failed-edit', input: { file_path: screenshot } },
      { type: 'tool-event', phase: 'result', tool: 'Edit', callId: 'failed-edit', isError: true },
    );
    cliRunMock.afterEvent = () => {
      if (accepted) return;
      fs.mkdirSync(path.dirname(screenshot), { recursive: true });
      fs.writeFileSync(screenshot, Buffer.from('png bytes'));
      fs.writeFileSync(editedFile, Buffer.from('user bytes, edited'));
      accepted = cliRunMock.calls[0].onOutputsPublished([screenshot, olderFile, editedFile]);
      if (change === 'replaced') fs.renameSync(replacement, screenshot);
      if (change === 'removed' || change === 'retargeted') fs.unlinkSync(screenshot);
      if (change === 'retargeted') fs.symlinkSync(olderFile, screenshot);
    };
    cliRunMock.nextResult = { runId: 'cli-shell-output', status: 'completed', output: 'Captured.' };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} take the screenshot`, forceTo: [AGENT_ID] });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls[0].cwd).toBe(workspace);
    expect(accepted).toEqual([screenshot]);
    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    expect(reply?.produced ?? []).toEqual(change === 'removed' || change === 'retargeted' ? [] : [screenshot]);
    if (change === 'removed') expect(fs.existsSync(screenshot)).toBe(false);
    else if (change === 'retargeted') expect(fs.readlinkSync(screenshot)).toBe(olderFile);
    else expect(fs.readFileSync(screenshot, 'utf8')).toBe(change === 'replaced' ? 'concurrent replacement' : 'png bytes');
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(screenshot)).toBe(false);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(olderFile)).toBe(false);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(editedFile)).toBe(false);
  });

  it('publishes a managed Codex image file inline and does not restore it as an unsent attachment', async () => {
    const paths = await import('../../../../src/main/paths');
    const layout = await import('../../../../src/main/util/project-layout');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-codex-generated-image';
    const attachmentDir = layout.chatAttachmentDirForConversation(TEST_UID, cid);
    const generatedPath = path.join(attachmentDir, 'codex-generated-image.png');
    const outsidePath = path.join(tmpDir, 'outside', 'must-not-be-owned.png');
    fs.mkdirSync(attachmentDir, { recursive: true });
    fs.mkdirSync(path.dirname(outsidePath), { recursive: true });
    fs.writeFileSync(generatedPath, Buffer.from('generated image bytes'));
    fs.writeFileSync(outsidePath, Buffer.from('outside bytes'));

    cliRunMock.nextEvents.push({
      type: 'file-change',
      paths: [generatedPath, outsidePath],
      scope: 'conversation-media',
      source: 'image_generation',
      synthetic: true,
    });
    cliRunMock.nextResult = {
      runId: 'codex-generated-image',
      status: 'completed',
      output: 'The image is ready.',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} generate the image`,
      forceTo: [AGENT_ID],
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    expect(reply?.produced).toEqual([generatedPath]);
    expect(reply?.text).toContain('The image is ready.');
    expect(reply?.text).toContain(
      '![generated image](chat-media://cid/cid-codex-generated-image/codex-generated-image.png)',
    );
    expect(reply?.process).toContainEqual({
      type: 'event',
      event: {
        stream: 'cli',
        data: expect.objectContaining({
          type: 'file-change',
          scope: 'conversation-media',
          source: 'image_generation',
        }),
      },
    });
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(generatedPath)).toBe(true);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(outsidePath)).toBe(false);

    const attachments = await import('../../../../src/main/features/chat_attachments');
    expect(attachments.listPendingAttachments(TEST_UID, cid)).toEqual([]);
  });

  it('converts a Codex file citation into the exact produced-file footer selection', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const projectDir = path.join(tmpDir, 'workspace');
    const agents = await import('../../../../src/main/features/agents');
    await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, projectDir);
    const deckPath = path.join(projectDir, 'AI会议助手竞品分析.pptx');
    const supportingPath = path.join(projectDir, 'analysis-notes.md');
    fs.writeFileSync(deckPath, 'presentation bytes');
    fs.writeFileSync(supportingPath, 'supporting notes');

    cliRunMock.nextEvents.push({
      type: 'file-change',
      source: 'codex',
      paths: [deckPath, supportingPath],
    });
    cliRunMock.nextResult = {
      runId: 'codex-file-citation',
      status: 'completed',
      output: [
        '演示文稿已经完成。',
        '',
        `:codex-file-citation{path="${deckPath}" purpose="output"}`,
      ].join('\n'),
    };

    const cid = 'cid-codex-file-citation';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} create the presentation`,
      forceTo: [AGENT_ID],
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    expect(reply?.text).toBe('演示文稿已经完成。');
    // Renderer consumes `produced` for the clickable list under the bubble.
    // The native citation explicitly selects the deck, while the supporting
    // file remains owned by the conversation without being presented as final.
    expect(reply?.produced).toEqual([deckPath]);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(deckPath)).toBe(true);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(supportingPath)).toBe(true);
  });

  it('previews materialized CLI images and videos without publishing unscheduled remote media', async () => {
    const paths = await import('../../../../src/main/paths');
    const layout = await import('../../../../src/main/util/project-layout');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-cli-remote-image';
    const attachmentDir = layout.chatAttachmentDirForConversation(TEST_UID, cid);
    const generatedPath = path.join(attachmentDir, 'claude-generated-image.png');
    const generatedVideoPath = path.join(attachmentDir, 'claude-generated-video.mp4');
    fs.mkdirSync(attachmentDir, { recursive: true });
    fs.writeFileSync(generatedPath, Buffer.from('generated image bytes'));
    fs.writeFileSync(generatedVideoPath, Buffer.from('generated video bytes'));
    cliRunMock.nextEvents.push({
      type: 'file-change',
      paths: [generatedPath, generatedVideoPath],
      scope: 'conversation-media',
      source: 'cli_media_output',
      synthetic: true,
    });
    cliRunMock.nextEvents.push({
      type: 'media-output',
      source: 'claude',
      items: [
        {
          uri: 'https://cdn.example/generated.png?token=signed',
          mediaType: 'image/png',
          materializedName: 'claude-generated-image.png',
        },
        {
          uri: 'https://cdn.example/generated.mp4?token=signed',
          mediaType: 'video/mp4',
          materializedName: 'claude-generated-video.mp4',
        },
        { uri: 'https://cdn.example/fallback.webp?token=signed', mediaType: 'image/webp' },
        { uri: 'javascript:alert(1)' },
      ],
      materializedCount: 2,
      rejectedCount: 1,
    });
    cliRunMock.nextResult = {
      runId: 'claude-remote-image',
      status: 'completed',
      output: '',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} generate the image`,
      forceTo: [AGENT_ID],
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    expect(reply?.text).toBe([
      '![generated image](chat-media://cid/cid-cli-remote-image/claude-generated-image.png)',
      '![generated image](chat-media://cid/cid-cli-remote-image/claude-generated-video.mp4)',
    ].join('\n\n'));
    expect(reply?.text).not.toContain('javascript:');
    expect(reply?.text).not.toContain('https://cdn.example/generated.png');
    expect(reply?.text).not.toContain('https://cdn.example/generated.mp4');
    // Both materialized files remain openable, with video first in the file
    // row. The unmaterialized and rejected URLs never become local outputs.
    expect(reply?.produced).toEqual([generatedVideoPath, generatedPath]);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(generatedPath)).toBe(true);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(generatedVideoPath)).toBe(true);
    expect(reply?.process).toContainEqual({
      type: 'event',
      event: {
        stream: 'cli',
        data: expect.objectContaining({ type: 'media-output', source: 'claude' }),
      },
    });
  });

  it('persists a scheduled remote video with a stable local preview and correlation marker', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-cli-background-video';
    cliRunMock.nextEvents.push({
      type: 'media-output',
      source: 'claude',
      items: [{
        uri: 'https://cdn.example/render?id=clip-1',
        mediaType: 'video/mp4',
        localName: 'cli-remote-aabbccddeeff001122334455.mp4',
      }],
      scheduledCount: 1,
      materializedCount: 0,
      rejectedCount: 0,
    });
    cliRunMock.nextResult = {
      runId: 'claude-background-video',
      status: 'completed',
      output: '',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} generate the video`,
      forceTo: [AGENT_ID],
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const reply = rows.find(row => row.from === AGENT_ID);
    expect(reply?.text).toBe(
      '![generated video](chat-media://cid/cid-cli-background-video/cli-remote-aabbccddeeff001122334455.mp4'
      + ' "orkas-media-v1:video:https%3A%2F%2Fcdn.example%2Frender%3Fid%3Dclip-1")',
    );
    expect(reply?.process).toContainEqual({
      type: 'event',
      event: {
        stream: 'cli',
        data: expect.objectContaining({ type: 'media-output', scheduledCount: 1 }),
      },
    });
  });

  it.each([false, true])('keeps an OpenCode project-dir form retryable and atomically replays in a fresh cwd (independent Commander task: %s)', async independentTask => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'opencode' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const oldDir = path.join(tmpDir, 'workspace', 'old-project');
    const defaultDir = path.join(tmpDir, 'workspace', 'new-project');
    const nonDirectory = path.join(tmpDir, 'workspace', 'not-a-directory.txt');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(nonDirectory, 'file');
    const agents = await import('../../../../src/main/features/agents');
    await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, oldDir);

    cliRunMock.nextResult = {
      runId: 'project-dir-form',
      status: 'completed',
      output: [
        'Choose the project directory.',
        '<agent-input-form>',
        JSON.stringify({
          fields: [{
            id: 'project_dir',
            type: 'directory',
            label: 'Project directory',
            required: true,
            default: defaultDir,
          }],
        }),
        '</agent-input-form>',
      ].join('\n'),
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    const i18n = await import('../../../../src/main/i18n');
    i18n.setCurrentLang('en');
    const cid = 'cid-project-dir-form-atomic';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} change projects`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const formMessage = rows.find((row: any) => row.from === AGENT_ID && row.form);
    expect(formMessage?.form?.submitted).toBe(false);
    if (independentTask) {
      await groupChat.send({ userId: TEST_UID, cid, text: 'Inspect the invoice layout only.', forceTo: ['commander'] });
      await waitForQuiescent(TEST_UID, cid);
    }
    const mainBefore = fs.readFileSync(mainFile, 'utf8');
    // isQuiescent covers queues and active workers; the intentionally
    // fire-and-forget status reconciliation may finish one tick later. Wait
    // for that durable state before taking the atomicity snapshot.
    const stateDeadline = Date.now() + 2_000;
    let stateBefore = await state.readState(TEST_UID, cid);
    while (stateBefore.status !== 'idle' && Date.now() < stateDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      stateBefore = await state.readState(TEST_UID, cid);
    }
    expect(stateBefore.status).toBe('idle');
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'opencode', 'project-dir-session');
    const sessionBefore = await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'opencode');
    const runCountBefore = cliRunMock.calls.length;

    const invalidValues: Array<{ value: unknown; error: string }> = [
      { value: null, error: 'Directory does not exist' },
      { value: 'relative/project', error: 'Directory does not exist' },
      { value: path.join(tmpDir, 'workspace', 'missing-project'), error: 'Directory does not exist' },
      { value: nonDirectory, error: 'Selected path is not a directory' },
    ];
    for (const { value: projectDir, error } of invalidValues) {
      const result = await groupChat.markFormSubmittedAndDispatch({
        userId: TEST_UID,
        cid,
        msgId: formMessage.id,
        formId: formMessage.form.form_id,
        values: { project_dir: projectDir },
      });
      expect(result.ok).toBe(false);
      expect(result.error).toBe(error);
      expect(result.submission).toBeUndefined();
      expect(fs.readFileSync(mainFile, 'utf8')).toBe(mainBefore);
      expect(await state.readState(TEST_UID, cid)).toEqual(stateBefore);
      expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'opencode')).toEqual(sessionBefore);
      expect(cliRunMock.calls).toHaveLength(runCountBefore);
    }

    // A validated path can still fail to persist. That failure must not
    // consume the canonical form or clear the cwd-bound session.
    const setProjectDir = vi.spyOn(state, 'setCodingProjectDir')
      .mockRejectedValueOnce(new Error('injected state write failure'));
    const stateWriteFailure = await groupChat.markFormSubmittedAndDispatch({
      userId: TEST_UID,
      cid,
      msgId: formMessage.id,
      formId: formMessage.form.form_id,
      values: { project_dir: defaultDir },
    });
    expect(stateWriteFailure.ok).toBe(false);
    expect(fs.readFileSync(mainFile, 'utf8')).toBe(mainBefore);
    expect((await state.readState(TEST_UID, cid)).coding_project_dir).toBe(oldDir);
    expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'opencode')).toEqual(sessionBefore);
    expect(cliRunMock.calls).toHaveLength(runCountBefore);
    setProjectDir.mockRestore();

    // Concurrent retries with identical values are idempotent: exactly one
    // commit wins, while both callers receive the same replay payload.
    const submissions = await Promise.all([0, 1].map(() => (
      groupChat.markFormSubmittedAndDispatch({
        userId: TEST_UID,
        cid,
        msgId: formMessage.id,
        formId: formMessage.form.form_id,
        values: { project_dir: defaultDir },
      })
    )));
    const [valid, duplicate] = submissions;
    expect(valid.ok).toBe(true);
    expect(duplicate).toEqual(valid);
    expect((await state.readState(TEST_UID, cid)).coding_project_dir).toBe(defaultDir);
    expect(await sessions.getSessionId(TEST_UID, cid, AGENT_ID, 'opencode')).toBeNull();
    const submittedRows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(submittedRows.find((row: any) => row.id === formMessage.id)?.form?.submitted).toBe(true);

    const conflictingRetry = await groupChat.markFormSubmittedAndDispatch({
      userId: TEST_UID,
      cid,
      msgId: formMessage.id,
      formId: formMessage.form.form_id,
      values: { project_dir: oldDir },
    });
    expect(conflictingRetry).toMatchObject({ ok: false, error: 'form already submitted with different values' });

    const agentDefault = path.join(tmpDir, 'new-agent-default');
    fs.mkdirSync(agentDefault);
    await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, agentDefault);
    cliRunMock.nextResult = {
      runId: 'project-dir-form-replay',
      status: 'completed',
      output: 'Changed projects and completed the original task.',
    };
    await groupChat.send({
      userId: TEST_UID,
      cid,
      text: valid.submission!.text,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(runCountBefore + 1);
    const replayCall = cliRunMock.calls.at(-1);
    expect(replayCall.cwd).toBe(defaultDir);
    expect(replayCall.resumeSessionId).toBeUndefined();
    expect(replayCall.prompt).toContain('change projects');
    expect(replayCall.prompt.trim().endsWith('change projects')).toBe(true);
    expect(replayCall.prompt).not.toContain('<agent-input-submission');
    expect(replayCall.prompt).not.toContain('- Project directory:');
    expect(replayCall.prompt).not.toContain(defaultDir);
  });

  it.each(['cancelled', 'deleted-source', 'missing-source', 'cyclic-source'])(
    'rejects a stale CLI form before changing directories or starting another CLI run (%s)', async reason => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'opencode' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const oldDir = path.join(tmpDir, 'old-project');
    const newDir = path.join(tmpDir, 'new-project');
    fs.mkdirSync(oldDir); fs.mkdirSync(newDir);
    await (await import('../../../../src/main/features/agents')).setAgentCliProjectDir(TEST_UID, AGENT_ID, oldDir);
    cliRunMock.nextResult = { runId: 'cancelled-form', status: 'completed', output:
      '<agent-input-form>\n' + JSON.stringify({ fields: [{ id: 'project_dir', type: 'directory', label: 'Project directory', required: true }] }) + '\n</agent-input-form>' };
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const api = await import('../../../../src/main/features/group_chat');
    const state = await import('../../../../src/main/features/group_chat/state');
    const cid = 'cid-cancelled-directory-form';
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} Fix only the export race.` });
    await waitForQuiescent(TEST_UID, cid);
    const formMessage = (await api.readMessages(TEST_UID, cid)).find(row => row.form)!;
    if (reason === 'cancelled') {
      expect((await bus.cancelConversationTask(TEST_UID, cid, formMessage.task_id!)).ok).toBe(true);
    } else {
      const file = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      for (const row of rows) {
        if (reason === 'missing-source' && row.id === formMessage.id) row.source_message_id = 'missing';
        if (row.id !== formMessage.source_message_id) continue;
        if (reason === 'deleted-source') { row.deleted_at = '2026-11-17T00:00:00Z'; row.text = ''; }
        if (reason === 'cyclic-source') row.text = (await import('../../../../src/main/features/group_chat/router'))
          .encodeSubmission(formMessage.form!, {});
      }
      fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    }
    const result = await api.markFormSubmittedAndDispatch({ userId: TEST_UID, cid, msgId: formMessage.id,
      formId: formMessage.form!.form_id, values: { project_dir: newDir } });
    expect(result).toMatchObject({ ok: false });
    expect(result.error).toBeTruthy();
    expect((await state.readState(TEST_UID, cid)).coding_project_dir).toBe(oldDir);
    expect((await api.readMessages(TEST_UID, cid)).find(row => row.id === formMessage.id)?.form?.submitted).toBe(false);
    expect(cliRunMock.calls).toHaveLength(1);
  });

  it('shows the sanitized CLI terminal error without inferring a different cause', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'openclaw' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'failed-run',
      status: 'failed',
        error: 'openclaw exited with code 17 at /Users/user/private-project',
    };

    const i18n = await import('../../../../src/main/i18n');
    i18n.setCurrentLang('en');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-failure-copy';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} run the task`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const failure = rows.find((row: any) => row.from === AGENT_ID && row.failure_kind === 'runtime');
    expect(failure?.failure_code).toBe('cli_failed');
    expect(failure?.text).toContain('Agent run failed');
    expect(failure?.text).toContain('openclaw exited with code 17');
    expect(failure?.text).not.toContain('signed in');
    expect(failure?.text).not.toContain('/Users/alice');
  });

  describe('external CLI failure feedback', () => {
    const useCli = async (cli: string) => {
      const paths = await import('../../../../src/main/paths');
      const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
      spec.runtime = { kind: 'cli', cli };
      fs.writeFileSync(agentFile, JSON.stringify(spec));
      const i18n = await import('../../../../src/main/i18n');
      i18n.setCurrentLang('en');
      return paths;
    };
    const exitedAtStart = {
      runId: 'exited-at-start',
      status: 'failed',
      error: 'opencode exited with code 1',
      stderrExcerpt: 'Error: no provider credentials. Run `opencode auth login` at /Users/test/project',
      failureCategory: 'cli_failed_before_output',
    };
    const agentRows = async (cid: string) => {
      const paths = await import('../../../../src/main/paths');
      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      return fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
        .filter((row: any) => row.from === AGENT_ID);
    };
    const ask = async (cid: string, fromActorId = 'user') => {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      // Commander delegates through an explicit recipient, as dispatch_to does.
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId, text: `@${AGENT_NAME} run the task`,
        ...(fromActorId === 'commander' ? { forceTo: [AGENT_ID] } : {}) });
      await waitForQuiescent(TEST_UID, cid);
    };

    it('starts a new session after a provider safety refusal and says why', async () => {
      await useCli('claude');
      const sessions = await import('../../../../src/main/features/local_agents/sessions');
      const cid = 'cid-cli-provider-refusal';
      const refusal = 'API Error: safeguards flagged this message (https://www.anthropic.com/legal/aup). '
        + 'Try rephrasing the request in a new session or change your model.';
      const refused = (runId: string) => ({ runId, status: 'failed', error: refusal, sessionId: `${runId}-session`,
        failureCategory: 'cli_failed_after_output',
        resetSessionAfterRefusal: true, upstreamError: 'content_refused' });

      cliRunMock.nextResult = refused('flagged');
      await ask(cid);
      expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'claude')).toBeFalsy();
      cliRunMock.nextResult = refused('flagged-again');
      await ask(cid);
      // The flagged native session is not resumed; Orkas's bounded history is sent instead.
      expect(cliRunMock.calls[1].resumeSessionId).toBeFalsy();
      expect(cliRunMock.calls[1].prompt).toContain('## Conversation context recovered by Orkas');

      const failures = (await agentRows(cid)).filter((row: any) => row.failure_kind);
      expect(failures).toHaveLength(2);
      for (const failure of failures) {
        expect(failure).toMatchObject({ failure_kind: 'runtime', failure_code: 'cli_failed_after_output' });
        expect(failure.text).toContain('safety review');
        expect(failure.text).toContain('new session');
        expect(failure.text).toContain('safeguards flagged this message');
      }
      // The notice already names the way out; no generic Commander hint on top.
      expect(failures[1].text).not.toContain('@Commander');

      // Any other failure keeps the session, so a retry still continues it.
      cliRunMock.nextResult = { runId: 'gateway', status: 'failed', error: 'API Error: 503 no available accounts',
        sessionId: 'gateway-session', failureCategory: 'cli_failed_after_output',
        upstreamError: 'upstream_unavailable' };
      await ask(cid);
      expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'claude')).toMatchObject({ sessionId: 'gateway-session' });
      expect((await agentRows(cid)).filter((row: any) => row.failure_kind).at(-1).text).not.toContain('safety review');
    });

    it('preserves an OpenClaw setup timeout instead of reporting a running task timeout', async () => {
      await useCli('openclaw');
      const error = 'The OpenClaw configuration check timed out. The task did not start.';
      cliRunMock.nextResult = { runId: 'setup-timeout', status: 'timeout', cliError: 'tool_setup_failed', error };
      const cid = 'cid-cli-setup-timeout';
      await ask(cid);

      const [failure] = await agentRows(cid);
      expect(failure).toMatchObject({ failure_kind: 'dependency', failure_code: 'tool_setup_failed' });
      expect(failure.text).toContain(error);
    });

    it.each([
      { language: 'en', error: 'opencode exited with code 1' },
      { language: 'zh', error: 'account/read: workspace routing discovery timed out (code=-32603)' },
    ])('shows only the primary CLI failure in $language and records the failure stage', async ({ language, error }) => {
      await useCli('opencode');
      const i18n = await import('../../../../src/main/i18n');
      i18n.setCurrentLang(language as 'en' | 'zh');
      // A legacy runner payload must not reintroduce stderr into the bubble.
      cliRunMock.nextResult = { ...exitedAtStart, error };
      const cid = 'cid-cli-stderr-shown';
      await ask(cid);

      const [failure] = await agentRows(cid);
      expect(failure.failure_kind).toBe('runtime');
      expect(failure.failure_code).toBe('cli_failed_before_output');
      expect(failure.text).toContain(error);
      expect(failure.text).toMatch(/^<span style="color:var\(--danger\)">[^<]+<\/span>$/);
      expect(failure.text).not.toContain('no provider credentials');
      expect(failure.text).not.toContain('data-private-diagnostic');
      expect(failure.text).not.toContain('/Users/alice');
      // One failure is not a pattern: no suggestion to switch yet.
      expect(failure.text).not.toContain('Commander');
    });

    it('suggests Commander when the same agent fails again in this conversation', async () => {
      await useCli('opencode');
      const cid = 'cid-cli-repeated-failure';
      cliRunMock.nextResult = exitedAtStart;
      await ask(cid);
      cliRunMock.nextResult = { ...exitedAtStart, runId: 'exited-again' };
      await ask(cid);

      const failures = (await agentRows(cid)).filter((row: any) => row.failure_kind);
      expect(failures).toHaveLength(2);
      expect(failures[0].text).not.toContain('@Commander');
      expect(failures[1].text).toContain('@Commander');
      expect(failures[1].failure_code).toBe('cli_failed_before_output');
    });

    it('does not count failures separated by a completed reply as consecutive', async () => {
      await useCli('opencode');
      const cid = 'cid-cli-failure-recovered';
      cliRunMock.nextResult = exitedAtStart;
      await ask(cid);
      cliRunMock.nextResult = { runId: 'recovered', status: 'completed', output: 'Finished this one.' };
      await ask(cid);
      cliRunMock.nextResult = { ...exitedAtStart, runId: 'failed-after-recovery' };
      await ask(cid);

      const rows = await agentRows(cid);
      expect(rows.filter((row: any) => row.failure_kind)).toHaveLength(2);
      expect(rows.some((row: any) => String(row.text).includes('@Commander'))).toBe(false);
    });

    it('does not suggest Commander for work Commander delegated', async () => {
      await useCli('opencode');
      const cid = 'cid-cli-delegated-failure';
      cliRunMock.nextResult = exitedAtStart;
      await ask(cid, 'commander');
      cliRunMock.nextResult = { ...exitedAtStart, runId: 'delegated-again' };
      await ask(cid, 'commander');

      const failures = (await agentRows(cid)).filter((row: any) => row.failure_kind);
      expect(failures).toHaveLength(2);
      expect(failures.some((row: any) => String(row.text).includes('@Commander'))).toBe(false);
    });

    it('keeps the generic code when the runner gives no stage or stderr', async () => {
      await useCli('opencode');
      cliRunMock.nextResult = { runId: 'no-stage', status: 'failed', error: 'opencode exited with code 1' };
      const cid = 'cid-cli-no-stage';
      await ask(cid);
      const [failure] = await agentRows(cid);
      expect(failure.failure_code).toBe('cli_failed');
      expect(failure.text).not.toContain('CLI output');
    });
  });

  it('states that no specific error information was provided when the CLI omits it', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'failed-run-without-detail',
      status: 'failed',
    };

    const i18n = await import('../../../../src/main/i18n');
    i18n.setCurrentLang('zh');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-failure-without-detail';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} run the task`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const failure = rows.find((row: any) => row.from === AGENT_ID && row.failure_kind === 'runtime');
    expect(failure?.failure_code).toBe('cli_failed');
    expect(failure?.text).toContain('未提供具体错误信息');
    expect(failure?.text).not.toContain('已登录');
  });

  it.each([
    { phase: 'background', kind: undefined, code: 'cli_timeout', copy: 'reached the 24-hour limit' },
    { phase: 'foreground', kind: undefined, code: 'cli_timeout', copy: 'The run timed out.' },
    { phase: 'foreground', kind: 'wall', code: 'cli_wall_timeout', copy: 'reached the 24-hour limit' },
    { phase: 'foreground', kind: 'idle', code: 'cli_idle_timeout', copy: 'no progress for 30 minutes' },
    { phase: 'background', kind: 'idle', code: 'cli_idle_timeout', copy: 'no progress for 30 minutes' },
    { phase: undefined, kind: 'session_start', code: 'cli_session_start_timeout', copy: 'did not open a session in time', status: 'timeout' },
    { phase: undefined, kind: 'session_start', code: 'cli_session_start_timeout', copy: '本次执行尚未开始，可以重试', status: 'timeout', lang: 'zh' as const, executionNotStarted: true },
    { phase: undefined, kind: 'request_ack', code: 'cli_request_ack_timeout', copy: 'did not confirm receipt of the request in time', status: 'failed' },
    { phase: undefined, kind: 'request_ack', code: 'cli_request_ack_timeout', copy: '未在期限内确认收到请求', status: 'timeout', lang: 'zh' as const },
  ])('explains $phase / $kind timeout using its actual cause, including legacy background results', async ({ phase, kind, code, copy, status, lang, executionNotStarted }) => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'background-timeout-run',
      status: status ?? 'timeout',
      timeoutPhase: phase,
      timeoutKind: kind,
      executionNotStarted,
      error: 'internal raw timeout detail',
    };

    const config = await import('../../../../src/main/features/config');
    config.setLanguage(lang ?? 'en');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-background-timeout-copy';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} run the long background task`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const failure = rows.find((row: any) => row.from === AGENT_ID && row.failure_kind === 'runtime');
    expect(failure?.failure_code).toBe(code);
    expect(failure?.text).toContain(copy);
    expect(failure?.text).not.toContain('did not respond for an extended period');
    expect(failure?.text).not.toContain('internal raw timeout detail');
    if (executionNotStarted) {
      expect(failure?.execution_not_started).toBe(true);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} retry the task` });
      await waitForQuiescent(TEST_UID, cid);
      const failures = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
        .filter(row => row.from === AGENT_ID && row.failure_code === code);
      expect(failures).toHaveLength(2);
      expect(failures[1].text).toContain(copy);
      expect(failures[1].text).not.toContain('@指挥官');
    }
  });


  it.each(['model_unsupported', 'parameter_unsupported'])('persists a structured CLI compatibility recovery: %s', async cliError => {
    const paths = await import('../../../../src/main/paths');
    const file = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex', model_override: 'gpt-6.1-sol' };
    fs.writeFileSync(file, JSON.stringify(spec));
    cliRunMock.nextResult = { runId: 'compatibility-fixture', status: 'failed', cliError,
      error: 'A selected CLI capability needs an upgrade.' };
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-compat-' + cliError;
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} run the task` });
    await waitForQuiescent(TEST_UID, cid);
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), cid + '.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const failure = rows.find(row => row.from === AGENT_ID && row.failure_kind === 'dependency');
    expect(failure?.failure_code).toBe(cliError);
    expect(failure?.text).toContain('A selected CLI capability needs an upgrade.');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).runtime.model_override).toBe('gpt-6.1-sol');
    expect(cliRunMock.calls).toHaveLength(1);
  });
  it('reports an installed CLI version-probe timeout separately from not found', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'claude' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: '',
      status: 'missing_cli',
      error: 'raw version probe timeout detail',
      cliError: 'version_timeout',
      cliPath: '/usr/local/bin/claude',
    };

    const i18n = await import('../../../../src/main/i18n');
    i18n.setCurrentLang('en');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-version-timeout';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} run the task`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const failure = rows.find((row: any) => row.from === AGENT_ID && row.failure_kind === 'dependency');
    expect(failure?.failure_code).toBe('version_timeout');
    expect(failure?.text).toContain('version check for “claude” timed out');
    expect(failure?.text).not.toContain('was not found');
    expect(failure?.text).not.toContain('raw version probe timeout detail');
  });

  it('shows a Codex model/version rejection as the CLI reported it', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'old-codex-run',
      status: 'failed',
      error: "The 'gpt-5.6-sol' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again.",
    };

    const i18n = await import('../../../../src/main/i18n');
    i18n.setCurrentLang('en');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-upgrade-required';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} run the task`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const failure = rows.find((row: any) => row.from === AGENT_ID && row.failure_kind === 'runtime');
    expect(failure?.failure_code).toBe('cli_failed');
    expect(failure?.text).toContain("The 'gpt-5.6-sol' model requires a newer version of Codex");
    expect(failure?.text).not.toContain('signed in');
  });

  it.each(['codex', 'opencode'] as const)(
    'asks for a project directory instead of silently falling back when a saved %s coding cwd vanished',
    async (cli) => {
      const paths = await import('../../../../src/main/paths');
      const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
      spec.runtime = { kind: 'cli', cli };
      spec.inputs = [{ id: 'project_dir', type: 'directory', label: 'Project directory', required: true, default: '' }];
      fs.writeFileSync(agentFile, JSON.stringify(spec));

      const projectDir = path.join(tmpDir, 'repo-removed');
      fs.mkdirSync(projectDir);
      const agents = await import('../../../../src/main/features/agents');
      await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, projectDir);
      fs.rmSync(projectDir, { recursive: true, force: true });

      const bus = await import('../../../../src/main/features/group_chat/bus');
      const state = await import('../../../../src/main/features/group_chat/state');
      const cid = 'cid-coding-dir-missing';
      await bus.enqueue({
        uid: TEST_UID, cid, fromActorId: 'user',
        text: `@${AGENT_NAME} 修一下这个项目`,
      });
      await waitForQuiescent(TEST_UID, cid);

      expect(cliRunMock.calls).toHaveLength(0);
      const st = await state.readState(TEST_UID, cid);
      expect(st.coding_project_dir).toBe(projectDir);

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const formMsg = rows.find((row: any) => row?.form?.agent_id === AGENT_ID);
      expect(formMsg?.form?.fields?.map((f: any) => f.id)).toEqual(['project_dir']);
    },
  );

  it.each(['removed', 'replaced-with-file'])(
    'blocks a later OpenCode turn when its cwd is %s and resumes in the restored directory', async (fault) => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'opencode' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const projectDir = path.join(tmpDir, 'later-removed-project');
    fs.mkdirSync(projectDir, { recursive: true });
    const agents = await import('../../../../src/main/features/agents');
    await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, projectDir);

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    const cid = 'cid-coding-dir-removed-between-turns';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} inspect the selected project`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0]).toMatchObject({ cli: 'opencode', cwd: projectDir });
    expect((await state.readState(TEST_UID, cid)).coding_project_dir).toBe(projectDir);
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'opencode', 'stale-cwd-session');
    fs.rmSync(projectDir, { recursive: true, force: true });
    if (fault === 'replaced-with-file') fs.writeFileSync(projectDir, 'not a directory');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} now edit that same project`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect((await state.readState(TEST_UID, cid)).coding_project_dir).toBe(projectDir);
    expect(await sessions.getSessionId(TEST_UID, cid, AGENT_ID, 'opencode')).toBe('stale-cwd-session');
    const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const recoveryForm = rows.find((row: any) => row?.form?.agent_id === AGENT_ID
      && row.form.fields?.some((field: any) => field.id === 'project_dir'));
    expect(recoveryForm?.form?.submitted).toBe(false);
    if (fault === 'replaced-with-file') fs.rmSync(projectDir);
    fs.mkdirSync(projectDir);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} continue after restoring the drive` });
    await waitForQuiescent(TEST_UID, cid);
    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[1].cwd).toBe(projectDir);
  });

  it('keeps an unverified legacy directory recoverable when form persistence fails', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const state = await import('../../../../src/main/features/group_chat/state');
    const cid = 'cid-directory-migration-form';
    const legacy = path.join(tmpDir, 'legacy-unverified');
    await state.setCodingProjectDir(TEST_UID, cid, legacy, { explicit: true, needsConfirmation: true });
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} continue the task` });
    await waitForQuiescent(TEST_UID, cid);
    expect(cliRunMock.calls).toHaveLength(0);
    const file = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const form = rows.find((row: any) => row.form);
    const storage = await import('../../../../src/main/storage');
    const rewrite = vi.spyOn(storage, 'rewriteJsonlLine').mockResolvedValueOnce({ ok: false, error: 'injected transcript failure' });
    const facade = await import('../../../../src/main/features/group_chat');
    const input = { userId: TEST_UID, cid, msgId: form.id, formId: form.form.form_id, values: { project_dir: tmpDir } };
    try {
      expect((await facade.markFormSubmittedAndDispatch(input)).ok).toBe(false);
      expect((await state.readState(TEST_UID, cid)).coding_project_dir_pending).toBe(legacy);
      expect((await state.readState(TEST_UID, cid)).coding_project_dir).toBeUndefined();
    } finally { rewrite.mockRestore(); }
    expect((await facade.markFormSubmittedAndDispatch(input)).ok).toBe(true);
    expect((await state.readState(TEST_UID, cid)).coding_project_dir).toBe(tmpDir);
    expect((await state.readState(TEST_UID, cid)).coding_project_dir_pending).toBeUndefined();
  });

  it.each(['EACCES', 'EPERM', 'EIO'])(
    'retains the project and resumes after a %s directory-check failure', async (code) => {
      const paths = await import('../../../../src/main/paths');
      const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
      spec.runtime = { kind: 'cli', cli: 'codex' };
      fs.writeFileSync(agentFile, JSON.stringify(spec));
      const selected = path.join(tmpDir, 'protected-project');
      fs.mkdirSync(selected);
      const state = await import('../../../../src/main/features/group_chat/state');
      const cid = 'cid-directory-access';
      await state.setCodingProjectDir(TEST_UID, cid, selected, { explicit: true });
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const { syncBuiltinESMExports } = await import('node:module');
      const realStat = fs.statSync;
      const nativeFs = (await import('node:fs')).default;
      const stat = vi.spyOn(nativeFs, 'statSync').mockImplementation(((target: any, options: any) => {
        if (String(target) === selected) throw Object.assign(new Error('injected directory access error'), { code });
        return realStat(target, options);
      }) as typeof fs.statSync);
      syncBuiltinESMExports();
      try {
        await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} inspect this project` });
        await waitForQuiescent(TEST_UID, cid);
        expect(cliRunMock.calls).toHaveLength(0);
        expect((await state.readState(TEST_UID, cid)).coding_project_dir).toBe(selected);
        const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
          .trim().split('\n').map((line) => JSON.parse(line));
        expect(rows.some((row: any) => row.form)).toBe(false);
        expect(rows.some((row: any) => row.failure_code === 'project_directory_unavailable')).toBe(true);
      } finally { stat.mockRestore(); syncBuiltinESMExports(); }
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} try again` });
      await waitForQuiescent(TEST_UID, cid);
      expect(cliRunMock.calls).toHaveLength(1);
      expect(cliRunMock.calls[0].cwd).toBe(selected);
    },
  );

  it('ignores a legacy per-agent model override when dispatching a CLI turn', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex', model: 'gpt-5.5' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-legacy-cli-model';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 完成当前任务`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].cli).toBe('codex');
    expect(cliRunMock.calls[0]).not.toHaveProperty('model');
  });

  it('forwards a supported per-Agent CLI permission override', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = {
      kind: 'cli',
      cli: 'hermes',
      permission_policy: 'full_access',
    };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-agent-permission';
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} inspect the current task`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0]).toMatchObject({
      cli: 'hermes',
      permissionPolicy: 'full_access',
    });
  });

  it.each([
    { name: 'legacy missing marker', cli: 'codex', runtimePolicy: undefined, storedPolicy: undefined, expected: 'inherit' },
    { name: 'changed explicit policy', cli: 'codex', runtimePolicy: 'ask', storedPolicy: 'full_access', expected: 'ask' },
    { name: 'stale OpenCode inherited policy', cli: 'opencode', runtimePolicy: undefined, storedPolicy: 'inherit', expected: 'full_access' },
  ] as const)('starts a fresh native session for a $name', async ({ cli, runtimePolicy, storedPolicy, expected }) => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = {
      kind: 'cli',
      cli,
      ...(runtimePolicy ? { permission_policy: runtimePolicy } : {}),
    };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = `cid-cli-policy-session-${cli}-${expected}`;
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, cli, 'sticky-old-thread', {
      ...(storedPolicy ? { permissionPolicy: storedPolicy } : {}),
    });
    cliRunMock.nextResult = {
      runId: `run-${expected}`,
      status: 'completed',
      output: 'ok',
      sessionId: `fresh-${expected}-thread`,
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} inspect the current task`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[0].permissionPolicy).toBe(expected);
    expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, cli)).toMatchObject({
      sessionId: `fresh-${expected}-thread`,
      permissionPolicy: expected,
    });
  });

  it('resumes a native CLI session when its explicit permission policy is unchanged', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = {
      kind: 'cli',
      cli: 'codex',
      permission_policy: 'ask',
    };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-cli-policy-session-unchanged';
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    const { fingerprintCliContext } = await import('../../../../src/main/features/local_agents/context');
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'codex', 'matching-policy-thread', {
      permissionPolicy: 'ask',
      agentMemoryHash: fingerprintCliContext(''),
    });

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} continue the current task`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0]).toMatchObject({
      cli: 'codex',
      permissionPolicy: 'ask',
      resumeSessionId: 'matching-policy-thread',
    });
    expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex')).toMatchObject({
      sessionId: 'matching-policy-thread',
      permissionPolicy: 'ask',
    });
  });

  it('supplies bounded canonical history when a legacy CLI resume has no sync cursor', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-coding-resume';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'PASS_AS_BOUNDED_HISTORY_WITHOUT_CURSOR',
    });
    await waitForQuiescent(TEST_UID, cid);
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    const { fingerprintCliContext } = await import('../../../../src/main/features/local_agents/context');
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'codex', 'thread-123', {
      permissionPolicy: 'inherit',
      agentMemoryHash: fingerprintCliContext(''),
    });

    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 继续`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].resumeSessionId).toBe('thread-123');
    expect(cliRunMock.calls[0].prompt).toContain('## Conversation context recovered by Orkas');
    expect(cliRunMock.calls[0].prompt).toContain('PASS_AS_BOUNDED_HISTORY_WITHOUT_CURSOR');
    expect(cliRunMock.calls[0].prompt).toContain('继续');
    expect(cliRunMock.calls[0].resumeFallbackPrompt).toContain('PASS_AS_BOUNDED_HISTORY_WITHOUT_CURSOR');
    expect(cliRunMock.calls[0].reuseSessionInstructions).toBe(false);
  });

  it('drops a Codex session after its last Agent memory is deleted without injecting an empty placeholder', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const memory = await import('../../../../src/main/features/memory');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    const { fingerprintCliContext } = await import('../../../../src/main/features/local_agents/context');
    expect(memory.addAgentEntry(TEST_UID, AGENT_ID, 'OLD_AGENT_MEMORY_MUST_DISAPPEAR').ok).toBe(true);
    const oldMemoryBlock = memory.formatAgentForSystemPrompt(TEST_UID, AGENT_ID, AGENT_NAME);
    const cid = 'cid-codex-agent-memory-deleted';
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'codex', 'thread-with-old-memory', {
      permissionPolicy: 'inherit',
      agentMemoryHash: fingerprintCliContext(oldMemoryBlock),
    });
    expect(memory.removeAgentEntry(TEST_UID, AGENT_ID, 'OLD_AGENT_MEMORY_MUST_DISAPPEAR').ok).toBe(true);

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} continue after deletion`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[0].prompt).not.toContain('OLD_AGENT_MEMORY_MUST_DISAPPEAR');
    expect(cliRunMock.calls[0].prompt).not.toContain('## Durable memory for this agent');
    expect(loggerMocks.info).toHaveBeenCalledWith(
      'cli recovery selected',
      expect.objectContaining({
        cli: 'codex',
        resume_session: false,
        memory_binding_mismatch: true,
      }),
    );
    expect(await sessions.getSessionId(TEST_UID, cid, AGENT_ID, 'codex')).toBeNull();
  });

  it("resumes a Codex session after the Agent's own memory append and still resets after an edit", async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const memory = await import('../../../../src/main/features/memory');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    const { fingerprintCliContext } = await import('../../../../src/main/features/local_agents/context');
    expect(memory.addAgentEntry(TEST_UID, AGENT_ID, 'SEEN_LESSON_ONE').ok).toBe(true);
    const cid = 'cid-codex-agent-memory-append';
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'codex', 'thread-seen-one', {
      permissionPolicy: 'inherit',
      agentMemoryHash: fingerprintCliContext(memory.formatAgentForSystemPrompt(TEST_UID, AGENT_ID, AGENT_NAME)),
      agentMemoryEntryHashes: [fingerprintCliContext('SEEN_LESSON_ONE')],
    });
    // The Agent appended a lesson during its last run (bridge write).
    expect(memory.addAgentEntry(TEST_UID, AGENT_ID, 'APPENDED_LESSON_TWO').ok).toBe(true);
    cliRunMock.nextResult = { runId: 'append-run', status: 'completed', output: 'ok', sessionId: 'thread-seen-one' };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} continue after append` });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].resumeSessionId).toBe('thread-seen-one');
    // The new entry still reaches the resumed session through the turn block.
    expect(cliRunMock.calls[0].prompt).toContain('APPENDED_LESSON_TWO');
    expect(loggerMocks.info).toHaveBeenCalledWith(
      'cli recovery selected',
      expect.objectContaining({ cli: 'codex', resume_session: true, memory_binding_mismatch: false }),
    );
    expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex')).toMatchObject({
      sessionId: 'thread-seen-one',
      agentMemoryEntryHashes: [fingerprintCliContext('SEEN_LESSON_ONE'), fingerprintCliContext('APPENDED_LESSON_TWO')].sort(),
    });

    // Negative control: editing an entry the session has seen resets it.
    expect(memory.replaceAgentEntry(TEST_UID, AGENT_ID, 'SEEN_LESSON_ONE', 'SEEN_LESSON_ONE_CORRECTED').ok).toBe(true);
    cliRunMock.nextResult = { runId: 'edit-run', status: 'completed', output: 'ok', sessionId: 'thread-after-edit' };
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} continue after edit` });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[1].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[1].prompt).toContain('SEEN_LESSON_ONE_CORRECTED');
    expect(loggerMocks.info).toHaveBeenCalledWith(
      'cli recovery selected',
      expect.objectContaining({ cli: 'codex', resume_session: false, memory_binding_mismatch: true }),
    );
  });

  it('rebuilds a legacy Codex binding without an Agent-memory marker once, then resumes it', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    const cid = 'cid-codex-legacy-agent-memory-marker';
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'codex', 'legacy-thread', {
      permissionPolicy: 'inherit',
    });
    cliRunMock.nextResult = {
      runId: 'replacement-memory-marker-run',
      status: 'completed',
      output: 'ok',
      sessionId: 'replacement-thread',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} first compatible turn`,
    });
    await waitForQuiescent(TEST_UID, cid);
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} second compatible turn`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[0].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[0].prompt).not.toContain('## Durable memory for this agent');
    expect(cliRunMock.calls[1].resumeSessionId).toBe('replacement-thread');
    expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex')).toMatchObject({
      sessionId: 'replacement-thread',
      agentMemoryHash: expect.any(String),
    });
  });

  it.each(['read-error', 'missing-boundary'])(
    'rejects canonical CLI history %s without dispatch or cursor mutation', async (fault) => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-canonical-log-failure';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'codex', 'thread-private-log', {
      permissionPolicy: 'inherit',
    });
    const originalBinding = await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex');
    const storage = await import('../../../../src/main/storage');
    // The CLI turn reads the canonical log through the bounded tail pager.
    const originalReadJsonlPage = storage.readJsonlPage.bind(storage);
    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const privateFailure = `EACCES: denied, open '${path.join(tmpDir, 'private', 'conversation.jsonl')}'`;
    const canonicalRead = vi.spyOn(storage, 'readJsonlPage').mockImplementation(async (
      filePath: string,
      limit?: number,
      before?: number | null,
    ) => {
      if (path.resolve(filePath) === path.resolve(mainFile)) {
        if (fault === 'read-error') throw new Error(privateFailure);
        return { records: [{ id: 'later', from: 'user', text: 'FUTURE_CLI_RECORD' }], nextCursor: null };
      }
      return originalReadJsonlPage(filePath, limit, before);
    });

    try {
      await bus.enqueue({
        uid: TEST_UID, cid, fromActorId: 'user',
        text: `@${AGENT_NAME} 继续`,
      });
      await waitForQuiescent(TEST_UID, cid);
    } finally {
      canonicalRead.mockRestore();
    }

    expect(cliRunMock.calls).toHaveLength(0);
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      'cli canonical history read failed',
      expect.objectContaining({
        cid: expect.stringMatching(/\.\.\./),
        agent_id: expect.stringMatching(/\.\.\./),
        error: expect.objectContaining({
          name: 'Error',
          message_hash: expect.any(String),
          message_chars: fault === 'read-error' ? privateFailure.length
            : 'Canonical conversation history turn boundary is unavailable.'.length,
        }),
      }),
    );
    const canonicalLog = loggerMocks.warn.mock.calls.find(
      ([message]) => message === 'cli canonical history read failed',
    );
    expect(JSON.stringify(canonicalLog)).not.toContain(privateFailure);
    expect(JSON.stringify(canonicalLog)).not.toContain(cid);
    expect(JSON.stringify(canonicalLog)).not.toContain(AGENT_ID);
    expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex')).toEqual(originalBinding);
  });

  it('lets a matching Codex thread reuse durable instructions without resending an override', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'codex-context-run',
      status: 'completed',
      output: 'ok',
      sessionId: 'thread-with-durable-context',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-codex-durable-reuse';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 第一轮`,
    });
    await waitForQuiescent(TEST_UID, cid);
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 第二轮`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[0].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[0].reuseSessionInstructions).toBe(false);
    expect(cliRunMock.calls[1].resumeSessionId).toBe('thread-with-durable-context');
    expect(cliRunMock.calls[1].reuseSessionInstructions).toBe(true);
    expect(cliRunMock.calls[1].prompt).toBe('第二轮');
  });

  it('resumes a project OpenCode session with fresh memory but without automatically injecting changed backlog records', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'opencode' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const projects = await import('../../../../src/main/features/projects');
    const createdProject = await projects.createProject(TEST_UID, 'OpenCode dynamic context');
    if (!createdProject.ok) throw new Error('project setup failed');
    const projectId = createdProject.project.project_id;
    await projects.addAgentBinding(TEST_UID, projectId, AGENT_ID);
    const workspace = path.join(tmpDir, 'opencode-dynamic-workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const userWorkspace = await import('../../../../src/main/features/user_workspace');
    expect(userWorkspace.setWorkspacePath(TEST_UID, workspace, projectId).ok).toBe(true);

    const cid = 'cid-opencode-dynamic-context-resume';
    const chats = await import('../../../../src/main/features/chats');
    await chats.createConversation(TEST_UID, {
      conversationId: cid,
      projectId,
      title: 'Dynamic context continuity',
    });
    cliRunMock.nextResult = {
      runId: 'opencode-dynamic-context-run',
      status: 'completed',
      output: 'ok',
      sessionId: 'opencode-dynamic-session',
    };

    const groupChat = await import('../../../../src/main/features/group_chat');
    await groupChat.send({
      userId: TEST_UID,
      cid,
      text: `@${AGENT_NAME} FIRST_DYNAMIC_CONTEXT_TASK`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const memory = await import('../../../../src/main/features/memory');
    const tasks = await import('../../../../src/main/features/project_tasks');
    memory.addEntry(TEST_UID, { project: projectId }, 'DYNAMIC_MEMORY_AFTER_SESSION_START');
    await tasks.createTask(TEST_UID, projectId, { title: 'DYNAMIC_TASK_AFTER_SESSION_START' });

    await groupChat.send({
      userId: TEST_UID,
      cid,
      text: `@${AGENT_NAME} SECOND_DYNAMIC_CONTEXT_TASK`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[1].resumeSessionId).toBe('opencode-dynamic-session');
    expect(cliRunMock.calls[1].prompt).not.toContain('## Project context policy');
    expect(cliRunMock.calls[1].prompt).not.toContain('## User intent and clarification');
    expect(cliRunMock.calls[1].prompt).toContain('DYNAMIC_MEMORY_AFTER_SESSION_START');
    expect(cliRunMock.calls[1].prompt).not.toContain('DYNAMIC_TASK_AFTER_SESSION_START');
    expect(cliRunMock.calls[1].prompt).not.toContain('## Project status');
    expect(await tasks.listTasks(TEST_UID, projectId)).toContainEqual(
      expect.objectContaining({ content: 'DYNAMIC_TASK_AFTER_SESSION_START', status: 'todo' }),
    );
    expect(cliRunMock.calls[1].prompt).toMatch(/SECOND_DYNAMIC_CONTEXT_TASK$/);
    expect(loggerMocks.info).toHaveBeenCalledWith(
      'cli recovery selected',
      expect.objectContaining({
        cli: 'opencode',
        resume_session: true,
        durable_context_mismatch: false,
      }),
    );
  });

  it('supplies only the bounded canonical diff after the last persisted CLI reply', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'codex-diff-run',
      status: 'completed',
      output: 'FIRST_CLI_REPLY',
      sessionId: 'thread-with-diff-cursor',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-codex-canonical-diff';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} FIRST_CLI_TASK`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    fs.appendFileSync(mainFile, [
      {
        id: 'interposed-user',
        ts: '2026-08-05T00:00:00.000Z',
        from: 'user',
        to: ['commander'],
        text: 'INTERPOSED_CANONICAL_USER_CONTEXT',
      },
      {
        id: 'interposed-commander',
        ts: '2026-08-05T00:00:01.000Z',
        from: 'commander',
        to: ['user'],
        text: 'INTERPOSED_CANONICAL_COMMANDER_CONTEXT',
      },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');

    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} SECOND_CLI_TASK`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[1].resumeSessionId).toBe('thread-with-diff-cursor');
    expect(cliRunMock.calls[1].prompt).toContain('## Conversation updates since the previous CLI turn');
    expect(cliRunMock.calls[1].prompt).toContain('INTERPOSED_CANONICAL_USER_CONTEXT');
    expect(cliRunMock.calls[1].prompt).toContain('INTERPOSED_CANONICAL_COMMANDER_CONTEXT');
    expect(cliRunMock.calls[1].prompt).toContain('SECOND_CLI_TASK');
    expect(cliRunMock.calls[1].prompt).not.toContain('FIRST_CLI_TASK');
    expect(cliRunMock.calls[1].prompt).not.toContain('FIRST_CLI_REPLY');
  });

  it('does not advance the CLI history cursor after a failed resumed turn', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-codex-failed-diff-cursor';
    cliRunMock.nextResult = {
      runId: 'first-success',
      status: 'completed',
      output: 'FIRST_SUCCESSFUL_REPLY',
      sessionId: 'thread-failure-cursor',
    };
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} FIRST_SUCCESSFUL_TASK`,
    });
    await waitForQuiescent(TEST_UID, cid);

    cliRunMock.nextResult = {
      runId: 'second-failed',
      status: 'failed',
      error: 'synthetic failure',
      sessionId: 'thread-failure-cursor',
    };
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} SECOND_TASK_THAT_FAILED`,
    });
    await waitForQuiescent(TEST_UID, cid);

    cliRunMock.nextResult = {
      runId: 'third-success',
      status: 'completed',
      output: 'THIRD_SUCCESSFUL_REPLY',
      sessionId: 'thread-failure-cursor',
    };
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} THIRD_TASK_AFTER_FAILURE`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(3);
    expect(cliRunMock.calls[2].resumeSessionId).toBe('thread-failure-cursor');
    expect(cliRunMock.calls[2].prompt).toContain('Conversation updates since the previous CLI turn');
    expect(cliRunMock.calls[2].prompt).toContain('SECOND_TASK_THAT_FAILED');
    expect(cliRunMock.calls[2].prompt).toContain('THIRD_TASK_AFTER_FAILURE');
    expect(cliRunMock.calls[2].prompt).not.toContain('FIRST_SUCCESSFUL_TASK');
  });

  it('reuses a matching user-message session but restarts when durable instructions change', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'opencode' };
    spec.workflow = 'Initial durable workflow';
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'opencode-context-run',
      status: 'completed',
      output: 'ok',
      sessionId: 'opencode-durable-session',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-opencode-durable-change';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 第一轮`,
    });
    await waitForQuiescent(TEST_UID, cid);
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 第二轮`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[0].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[0].prompt).toContain('Initial durable workflow');
    expect(cliRunMock.calls[1].resumeSessionId).toBe('opencode-durable-session');
    expect(cliRunMock.calls[1].prompt).toBe('第二轮');
    expect(cliRunMock.calls[1].prompt).not.toContain('Initial durable workflow');

    spec.workflow = 'Updated durable workflow';
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 第三轮`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(3);
    expect(cliRunMock.calls[2].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[2].prompt).toContain('Updated durable workflow');
    expect(cliRunMock.calls[2].prompt).not.toContain('Initial durable workflow');
    expect(cliRunMock.calls[2].prompt).toContain('## Conversation context recovered by Orkas');
    expect(cliRunMock.calls[2].prompt).toContain('第三轮');
  });

  it.each(['completed', 'interrupted', 'refused', 'rejected'])(
    'isolates an older Codex retry and keeps the current binding (%s)', async outcome => {
      const paths = await import('../../../../src/main/paths');
      const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
      spec.runtime = { kind: 'cli', cli: 'codex' };
      fs.writeFileSync(agentFile, JSON.stringify(spec));
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const sessions = await import('../../../../src/main/features/local_agents/sessions');
      const cid = 'cid-older-codex-retry';
      cliRunMock.nextResult = { runId: 'newer-run', status: 'completed', output: 'Newer task done.', sessionId: 'newer-thread' };
      const source = await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID], text: 'Process the older report.' });
      await waitForQuiescent(TEST_UID, cid);
      const current = await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex');
      expect(current?.sessionId).toBe('newer-thread');

      if (outcome === 'rejected') cliRunMock.nextEvents.push({ type: 'status', status: 'resume-rejected' });
      cliRunMock.nextResult = {
        runId: 'retry-run', sessionId: 'isolated-thread',
        ...(outcome === 'completed' ? { status: 'completed', output: 'Older report ready.' } : {
          status: 'failed', failureCategory: 'cli_failed_after_output', error: 'Isolated request failed',
          resetSessionAfterRefusal: outcome === 'refused',
        }),
      };
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID], text: 'Continue',
        model_text: 'Retry the selected failure of the older report.', failedTurnRetryMode: 'recover', retrySourceMessageId: source.id });
      await waitForQuiescent(TEST_UID, cid);
      expect(cliRunMock.calls[1].resumeSessionId).toBeUndefined();
      expect(cliRunMock.calls[1].prompt).toContain('Retry the selected failure of the older report.');
      if (outcome !== 'completed') {
        const group = await import('../../../../src/main/features/group_chat');
        const failure = (await group.readMessages(TEST_UID, cid)).find(row => row.from === AGENT_ID && row.failure_kind);
        expect(failure?.failure_code).toBe('cli_failed_after_output');
        expect(failure?.text).not.toContain('where it left off');
        if (outcome === 'refused') {
          expect(failure?.text).toContain('Isolated request failed');
          expect(failure?.text).not.toContain('Next time it starts a new session');
        }
      }
      expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex')).toEqual(current);

      cliRunMock.nextResult = { runId: 'follow-up', status: 'completed', output: 'Continuing recent work.', sessionId: 'newer-thread' };
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID], text: 'Continue the current conversation.' });
      await waitForQuiescent(TEST_UID, cid);
      expect(cliRunMock.calls[2].resumeSessionId).toBe('newer-thread');
    });

  it('does not mark a fresh user-message slash session as durably bootstrapped', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'opencode' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'opencode-slash-run',
      status: 'completed',
      output: 'ok',
      sessionId: 'slash-only-session',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    const cid = 'cid-opencode-fresh-slash';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} /compact`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].prompt).toBe('/compact');
    const slashBinding = await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'opencode');
    expect(slashBinding?.sessionId).toBe('slash-only-session');
    expect(slashBinding?.durableContextHash).toBeUndefined();
    expect(slashBinding?.contextProtocolVersion).toBeUndefined();

    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 继续普通任务`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[1].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[1].prompt).toContain(`You are "${AGENT_NAME}".`);
    expect(cliRunMock.calls[1].prompt).toContain('继续普通任务');
  });

  it('does not mark a fresh Codex slash session as synchronized with Agent memory', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = {
      runId: 'codex-slash-run',
      status: 'completed',
      output: 'ok',
      sessionId: 'codex-slash-only-session',
    };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    const cid = 'cid-codex-fresh-slash-memory';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} /compact`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].prompt).toBe('/compact');
    const slashBinding = await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex');
    expect(slashBinding?.sessionId).toBe('codex-slash-only-session');
    expect(slashBinding?.agentMemoryHash).toBeUndefined();

    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 继续普通任务`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(2);
    expect(cliRunMock.calls[1].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[1].prompt).toContain('## Conversation context recovered by Orkas');
    expect(cliRunMock.calls[1].prompt).toContain('继续普通任务');
    expect(await sessions.getBinding(TEST_UID, cid, AGENT_ID, 'codex')).toMatchObject({
      sessionId: 'codex-slash-only-session',
      agentMemoryHash: expect.any(String),
    });
  });

  it('builds a fresh CLI session from canonical history and ignores an existing legacy visibility file', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-coding-bridge';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'PASS_WHEN_FRESH_WITH_PRIOR_CONTEXT',
    });
    await waitForQuiescent(TEST_UID, cid);
    const legacyVisibilityFile = path.join(
      paths.userChatsDir(TEST_UID), cid, 'visibility', `${AGENT_ID}.jsonl`,
    );
    fs.mkdirSync(path.dirname(legacyVisibilityFile), { recursive: true });
    const legacyVisibilityText = `${JSON.stringify({
      id: 'legacy-private-row',
      ts: '2026-05-19T00:00:00.000Z',
      from: 'user',
      to: [AGENT_ID],
      text: 'LEGACY_VISIBILITY_MUST_NOT_REACH_MODEL',
    })}\n`;
    fs.writeFileSync(legacyVisibilityFile, legacyVisibilityText);
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 换目录后继续`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[0].prompt).toContain('## Conversation context recovered by Orkas');
    expect(cliRunMock.calls[0].prompt).toContain('PASS_WHEN_FRESH_WITH_PRIOR_CONTEXT');
    expect(cliRunMock.calls[0].prompt).toContain('换目录后继续');
    expect(cliRunMock.calls[0].prompt).not.toContain('LEGACY_VISIBILITY_MUST_NOT_REACH_MODEL');
    expect(fs.readFileSync(legacyVisibilityFile, 'utf8')).toBe(legacyVisibilityText);
  });

  it('starts a fresh CLI session for an explicit failed-turn restart', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-coding-explicit-restart';
    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    fs.mkdirSync(path.dirname(mainFile), { recursive: true });
    fs.writeFileSync(mainFile, [
      { id: 'older-history', from: 'user', to: [AGENT_ID], text: 'KEEP_CONTEXT_BEFORE_ATTEMPT' },
      { id: 'retry-source', from: 'user', to: [AGENT_ID], text: 'OLD_FAILED_REQUEST' },
      { id: 'retry-failure', from: AGENT_ID, to: ['user'], text: 'DO_NOT_REPLAY_FAILED_ATTEMPT' },
    ].map((row) => JSON.stringify({ ...row, ts: '2026-05-19T00:00:00.000Z' })).join('\n') + '\n');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'codex', 'stale-thread', {
      sourceMessageId: 'retry-source',
    });

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} Continue`,
      model_text: 'AUTHORITATIVE_RESTART_TASK',
      forceTo: [AGENT_ID],
      failedTurnRetryMode: 'restart',
      retrySourceMessageId: 'retry-source',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[0].prompt).toContain('AUTHORITATIVE_RESTART_TASK');
    expect(cliRunMock.calls[0].prompt).toContain('KEEP_CONTEXT_BEFORE_ATTEMPT');
    expect(cliRunMock.calls[0].prompt).not.toContain('DO_NOT_REPLAY_FAILED_ATTEMPT');
    expect(await sessions.getSessionId(TEST_UID, cid, AGENT_ID, 'codex')).toBeNull();
  });

  it('does not trust a legacy binding without provenance during an explicit retry resume', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-coding-resume-legacy-binding';
    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    fs.mkdirSync(path.dirname(mainFile), { recursive: true });
    fs.writeFileSync(mainFile, JSON.stringify({
      id: 'retry-source',
      ts: '2026-05-19T00:00:00.000Z',
      from: 'user',
      to: [AGENT_ID],
      text: 'LEGACY_RETRY_CONTEXT',
    }) + '\n');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    // Old records have no sourceMessageId, so they cannot be proven to own
    // the failed bubble selected by this explicit retry.
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'codex', 'legacy-thread');

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} Continue`,
      model_text: 'AUTHORITATIVE_RESUME_TASK',
      forceTo: [AGENT_ID],
      failedTurnRetryMode: 'resume',
      retrySourceMessageId: 'retry-source',
      resumeActiveTurn: true,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[0].prompt).toContain('LEGACY_RETRY_CONTEXT');
    expect(cliRunMock.calls[0].prompt).toContain('AUTHORITATIVE_RESUME_TASK');
    expect(await sessions.getSessionId(TEST_UID, cid, AGENT_ID, 'codex')).toBeNull();
  });

  it('ignores unusable Hermes bindings and bridges visible history', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'hermes' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-hermes-history-bridge';
    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    fs.mkdirSync(path.dirname(mainFile), { recursive: true });
    fs.writeFileSync(mainFile, JSON.stringify({
      id: 'older-history',
      ts: '2026-05-19T00:00:00.000Z',
      from: 'user',
      to: [AGENT_ID],
      text: 'HERMES_MUST_RECEIVE_THIS_HISTORY',
    }) + '\n');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'hermes', 'unusable-acp-session');

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@${AGENT_NAME} 继续`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].resumeSessionId).toBeUndefined();
    expect(cliRunMock.calls[0].prompt).toContain('## Conversation context recovered by Orkas');
    expect(cliRunMock.calls[0].prompt).toContain('HERMES_MUST_RECEIVE_THIS_HISTORY');
    expect(await sessions.getSessionId(TEST_UID, cid, AGENT_ID, 'hermes')).toBeNull();
  });

  it.each([
    { status: 'completed', task: '你好', withResult: true },
    { status: 'completed', task: '不要使用 KSTAR，只给结果。', withResult: true },
    { status: 'completed', task: '请按 K、S、T、A、R 分节回答。', withResult: true },
    { status: 'completed', task: '解释这些配置参数。', withResult: false },
    { status: 'failed', task: '解释这些配置参数。', withResult: false },
    { status: 'timeout', task: '解释这些配置参数。', withResult: false },
    { status: 'cancelled', task: '解释这些配置参数。', withResult: false },
  ] as const)('preserves Hermes native answer and thinking boundaries: $status / $task', async ({ status, task, withResult }) => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'hermes' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const privateThought = 'PRIVATE_THOUGHT_SENTINEL';
    const rawOutput = [
      'K — 重试次数：3',
      'S — 超时秒数：60',
      'T — 目标目录：output',
      'A — 启用归档：是',
      ...(withResult ? ['R — 保留天数：7'] : []),
    ].join('\n');
    cliRunMock.nextEvents.push(
      { type: 'thinking', text: privateThought, chars: privateThought.length },
      { type: 'text-delta', text: rawOutput.slice(0, 13) },
      { type: 'text-delta', text: rawOutput.slice(13) },
    );
    cliRunMock.nextResult = {
      runId: 'hermes-native-output',
      status,
      // Exercise the terminal text and stream fallback independently.
      ...(withResult ? { output: rawOutput } : {}),
      ...(['failed', 'timeout'].includes(status) ? { error: 'synthetic runtime failure' } : {}),
    };

    const cid = 'cid-hermes-public-boundary';
    const events: any[] = [];
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe(TEST_UID, cid, (event) => events.push(event));
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} ${task}` });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const messages = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const replies = messages.filter((message) => message.from === AGENT_ID);
    expect(replies).toHaveLength(1);
    // Keep the existing terminal contract: failures append a visible notice;
    // cancellation settles as interrupted, not as a completed partial answer.
    if (status === 'failed' || status === 'timeout') {
      expect(replies[0].text.startsWith(`${rawOutput}\n\n`)).toBe(true);
      expect(replies[0].text).toContain('⚠️');
      expect(replies[0].failure_code).toBe(status === 'failed' ? 'cli_failed' : 'cli_timeout');
    } else {
      const { t } = await import('../../../../src/main/i18n');
      expect(replies[0].text).toBe(status === 'cancelled' ? t('model.run_aborted') : rawOutput);
      expect(replies[0].failure_code).toBeUndefined();
    }
    const liveProcess = events.filter(event => event.type === 'process' && event.actor === AGENT_ID)
      .map(event => event.data);
    expect(liveProcess.filter(data => data?.type === 'delta').map(data => data.text).join('')).toBe(rawOutput);
    expect(liveProcess.some(data => data?.event?.stream === 'cli'
      && data.event.data?.type === 'thinking'
      && data.event.data.chars === privateThought.length)).toBe(true);
    expect(JSON.stringify(messages)).not.toContain(privateThought);
    expect(JSON.stringify(events)).not.toContain(privateThought);
    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].prompt).toContain(task);
    expect(cliRunMock.calls[0].prompt).not.toContain(`@${AGENT_NAME}`);
    expect(cliRunMock.calls[0].prompt).not.toContain('Public response boundary');
  });
});

describe('group_chat bus › abort', () => {
  it.each(['commander', 'agent', 'codex'])(
    'retains the executing %s through terminal persistence so crash recovery keeps its identity', async runtime => {
      const paths = await import('../../../../src/main/paths');
      const storage = await import('../../../../src/main/storage');
      const state = await import('../../../../src/main/features/group_chat/state');
      const chats = await import('../../../../src/main/features/chats');
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const actorId = runtime === 'commander' ? 'commander' : AGENT_ID;
      if (runtime === 'codex') {
        const file = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
        const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
        spec.runtime = { kind: 'cli', cli: 'codex' };
        fs.writeFileSync(file, JSON.stringify(spec));
      }
      const cid = `cid-persist-owner-${runtime}`;
      cidsToDrop.add(cid);
      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const originalAppend = storage.appendJsonlAtomic;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let entered = false;
      const append = vi.spyOn(storage, 'appendJsonlAtomic').mockImplementation(async (...args) => {
        const row = args[1] as any;
        if (args[0] === mainFile && row.from === actorId && row.source_message_id) {
          entered = true;
          await gate;
        }
        return originalAppend(...args);
      });
      try {
        await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [actorId],
          text: 'NON_CLI_PHASED_TEXT_TEST' });
        // The first scripted turn in a cold Windows worker loads the runtime
        // graph before it can reach the controlled persistence boundary.
        await vi.waitFor(() => expect(entered).toBe(true), { timeout: 20_000 });
        const durable = await state.readState(TEST_UID, cid);
        expect(bus.runtimeSnapshot(TEST_UID, cid).processing).toBe(true);
        const input = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(row => row.from === 'user');
        expect(durable.in_flight_turns?.[actorId]).toMatchObject({
          source_message_id: input.id, turn_id: expect.any(String),
        });

        // Replay the actual pre-append disk snapshot under a separate cid:
        // the recovery fixture supplies no actor that the real run lost.
        const copy = await chats.createConversation(TEST_UID);
        cidsToDrop.add(copy.conversation_id);
        fs.copyFileSync(mainFile, path.join(paths.userChatsDir(TEST_UID), `${copy.conversation_id}.jsonl`));
        fs.copyFileSync(paths.groupChatMembersFile(TEST_UID, cid), paths.groupChatMembersFile(TEST_UID, copy.conversation_id));
        fs.writeFileSync(paths.groupChatStateFile(TEST_UID, copy.conversation_id), JSON.stringify({
          ...durable, last_active_at: new Date(Date.now() - 60_000).toISOString(),
        }));
        const journalFile = paths.userRunningConversationsFile(TEST_UID);
        const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
        journal.items.push({ conversation_id: copy.conversation_id });
        fs.writeFileSync(journalFile, JSON.stringify(journal));
        expect((await chats.sweepStaleProcessing(TEST_UID)).swept).toBe(1);
        const recovered = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${copy.conversation_id}.jsonl`), 'utf8')
          .trim().split('\n').map(line => JSON.parse(line));
        expect(recovered.at(-1)).toMatchObject({ from: actorId, system_kind: 'reply_interrupted', ...durable.in_flight_turns?.[actorId] });
        expect(durable.in_flight).toEqual([actorId]);
      } finally {
        release();
        append.mockRestore();
      }
      await waitForQuiescent(TEST_UID, cid, 5000);
      expect((await state.readState(TEST_UID, cid)).in_flight).toEqual([]);
      expect((await state.readState(TEST_UID, cid)).in_flight_turns).toBeUndefined();
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(rows.filter(row => row.from === actorId && row.source_message_id)).toHaveLength(1);
    }, 50_000,
  );

  it('flips state.json to aborted + clears the queue', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    bus.subscribe(TEST_UID, TEST_CID, () => {});
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: 'hi',
    });
    await bus.abort(TEST_UID, TEST_CID);
    const st = await state.readState(TEST_UID, TEST_CID);
    expect(st.status).toBe('aborted');
    expect(st.in_flight).toEqual([]);
    await bus.dropConv(TEST_UID, TEST_CID);
  });

  it('persists an interrupted row when phase buffering emitted no process output', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-abort-before-phase-boundary';
    cidsToDrop.add(cid);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'ABORT_WITHOUT_PHASED_OUTPUT_TEST',
    });
    const deadline = Date.now() + 2_000;
    while (!bus.runtimeSnapshot(TEST_UID, cid).activeTurns.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(bus.runtimeSnapshot(TEST_UID, cid).activeTurns).toHaveLength(1);

    await bus.abort(TEST_UID, cid);
    const rows = fs.readFileSync(
      path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
      'utf8',
    ).trim().split('\n').map((line) => JSON.parse(line));
    const interrupted = rows.find((row: any) => row.from === 'commander');
    expect(interrupted?.text).toBe('Run aborted');
  });
});

describe('group_chat bus › processItemsAreRoutingOnly (abort promotion guard)', () => {
  const toolEvent = (name: string) => ({ type: 'event' as const, event: { stream: 'tool', data: { name } } });
  const cliToolEvent = (tool: string) => ({ type: 'event' as const, event: { stream: 'cli', data: { type: 'tool-event', tool } } });

  it('is routing-only for a prep read + hand_off_to (aborted turn stays silent)', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    expect(bus.processItemsAreRoutingOnly([
      toolEvent('read_files'), toolEvent('read_files'), toolEvent('hand_off_to'),
    ])).toBe(true);
    // Runtime "总耗时" + progress lines (no tool name) are ignored.
    expect(bus.processItemsAreRoutingOnly([
      { type: 'progress', text: 'thinking…' },
      toolEvent('search_files'),
      cliToolEvent('dispatch_to'),
      { type: 'event', event: { stream: 'runtime', data: { phase: 'end' } } },
    ])).toBe(true);
  });

  it('is NOT routing-only when the trail did real work (keeps the persisted bubble)', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    expect(bus.processItemsAreRoutingOnly([toolEvent('plan_set'), toolEvent('hand_off_to')])).toBe(false);
    expect(bus.processItemsAreRoutingOnly([toolEvent('write_file'), toolEvent('hand_off_to')])).toBe(false);
    expect(bus.processItemsAreRoutingOnly([toolEvent('bash'), toolEvent('hand_off_to')])).toBe(false);
  });

  it('is NOT routing-only without a delegation tool (a read-only turn is preserved)', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    expect(bus.processItemsAreRoutingOnly([toolEvent('read_files')])).toBe(false);
    expect(bus.processItemsAreRoutingOnly([{ type: 'progress', text: 'x' }])).toBe(false);
    expect(bus.processItemsAreRoutingOnly([])).toBe(false);
  });
});

describe('deferred user-message bubble (queued-until-execution, 2026-08-27)', () => {
  // Scenario: while an execution runs, a follow-up send must live ONLY on the
  // task board until its own turn starts — the user reads the transcript as
  // "what has actually been said/worked", and a message that may still be
  // cancelled must not sit in it. The board row (instruction text) is the
  // sole surface of a waiting message.
  async function userRowRecords(cid: string): Promise<any[]> {
    const paths = await import('../../../../src/main/paths');
    const file = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split('\n')
      .filter(Boolean).map((line) => JSON.parse(line))
      .filter((row: any) => row.from === 'user');
  }

  async function userRows(cid: string): Promise<string[]> {
    return (await userRowRecords(cid)).map((row: any) => String(row.text));
  }

  it.each(['idle', 'aborted', 'busy'] as const)(
    'keeps rejected recovery writes out of task runs and admits the next send once (%s)', async initial => {
      const chat = await import('../../../../src/main/features/group_chat');
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const state = await import('../../../../src/main/features/group_chat/state');
      const storage = await import('../../../../src/main/storage');
      const paths = await import('../../../../src/main/paths');
      const { browserTaskRunId } = await import('../../../../src/main/features/web_assist_lifecycle');
      const { recordUsageTokens, taskTokens } = await import('../../../../src/main/util/conversation-cost-meter');
      const cid = 'cid-recovery-refusal-' + initial;
      cidsToDrop.add(cid);
      const terminals: any[] = [];
      const stop = bus.subscribeTaskTerminals(event => { if (event.conversation_id === cid) terminals.push(event); });
      let release = () => {};
      if (initial === 'busy') {
        streamProbe.slowGate = new Promise<void>(resolve => { release = resolve; });
        await chat.send({ userId: TEST_UID, cid, text: 'DEFERRED_SLOW_TURN_TEST ongoing' });
      } else if (initial === 'aborted') await state.setStatus(TEST_UID, cid, 'aborted');
      const active = bus._cidStateForTest(TEST_UID, cid)?.taskRun?.runId;
      if (initial === 'busy') {
        expect(active).toBeDefined();
        recordUsageTokens(cid, { totalTokens: 37 });
      }
      const original = storage.writeJson;
      const write = vi.spyOn(storage, 'writeJson').mockImplementation(async (...args) => {
        if (path.dirname(args[0]) === paths.queuedMessageRecoveryDir(TEST_UID, cid)) {
          throw Object.assign(new Error('injected recovery write failure'), { code: 'EACCES' });
        }
        return original(...args);
      });
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          loggerMocks.warn.mockClear();
          expect(await chat.send({ userId: TEST_UID, cid, text: 'cannot queue' }))
            .toMatchObject({ ok: false, admission_rejected: true, rejection_code: 'recovery_write_failed' });
          expect(loggerMocks.warn).toHaveBeenCalledWith('queued message recovery write failed', expect.any(Object));
          if (!active) await waitForQuiescent(TEST_UID, cid);
          expect.soft(browserTaskRunId(TEST_UID, cid)).toBe(active);
          expect.soft(taskTokens(cid)).toBe(initial === 'busy' ? 37 : 0);
          expect.soft(bus._cidStateForTest(TEST_UID, cid)?.taskRun?.runId).toBe(active);
        }
        expect.soft(terminals).toHaveLength(0);
        expect.soft((await state.readState(TEST_UID, cid)).status).toBe(initial === 'busy' ? 'running' : initial);
        expect(await userRows(cid)).not.toContain('cannot queue');
        expect(streamProbe.messages.some(text => text.includes('cannot queue'))).toBe(false);
        write.mockRestore();
        release();
        await waitForQuiescent(TEST_UID, cid);
        expect(await chat.send({ userId: TEST_UID, cid, text: 'cannot queue' })).toMatchObject({ ok: true });
        await waitForQuiescent(TEST_UID, cid);
        expect((await userRows(cid)).filter(text => text === 'cannot queue')).toHaveLength(1);
        expect(terminals.map(t => t.status)).toEqual(initial === 'busy' ? ['completed', 'completed'] : ['completed']);
      } finally {
        write.mockRestore();
        release();
        stop();
      }
    },
  );

  it('keeps a fresh Stop during a recovery write and never replays the cancelled send', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const storage = await import('../../../../src/main/storage');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-stop-during-recovery-write';
    cidsToDrop.add(cid);
    await state.setStatus(TEST_UID, cid, 'aborted');
    const dir = paths.queuedMessageRecoveryDir(TEST_UID, cid);
    let stopping: ReturnType<typeof bus.abort> | undefined;
    const original = storage.writeJson;
    const write = vi.spyOn(storage, 'writeJson').mockImplementation(async (...args) => {
      await original(...args);
      if (path.dirname(args[0]) === dir) stopping = bus.abort(TEST_UID, cid);
    });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'stop before recovery returns' });
      expect(stopping).toBeDefined();
      await stopping;
      await waitForQuiescent(TEST_UID, cid);
      expect((await state.readState(TEST_UID, cid)).status).toBe('aborted');
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(await userRows(cid)).toEqual([]);
      expect(streamProbe.messages.some(text => text.includes('stop before recovery returns'))).toBe(false);
    } finally {
      write.mockRestore();
    }
  });

  it('rejects the first to-do dispatch when its source cannot be saved, then accepts a retry', async () => {
    const chat = await import('../../../../src/main/features/group_chat');
    const storage = await import('../../../../src/main/storage');
    const cid = 'cid-todo-source-failure';
    cidsToDrop.add(cid);
    const original = storage.appendJsonlAtomic;
    const append = vi.spyOn(storage, 'appendJsonlAtomic').mockImplementation(async (...args) => {
      if ((args[1] as { text?: string }).text === 'Unsaved to-do run') {
        throw Object.assign(new Error('injected write failure'), { code: 'EACCES' });
      }
      return original(...args);
    });
    try {
      expect(await chat.send({ userId: TEST_UID, cid, text: 'Unsaved to-do run', confirm_todo_admission: true }))
        .toEqual({ ok: false, error: 'todo_execution_not_admitted' });
      expect(loggerMocks.error).toHaveBeenCalledWith('deferred user-message persist failed', expect.any(Object));
      expect(await userRows(cid)).toEqual([]);
      expect(streamProbe.messages.some((text) => text.includes('Unsaved to-do run'))).toBe(false);
    } finally {
      append.mockRestore();
    }
    expect(await chat.send({ userId: TEST_UID, cid, text: 'Retry saved to-do run', confirm_todo_admission: true }))
      .toMatchObject({ ok: true, msg: { persisted: true } });
    await waitForQuiescent(TEST_UID, cid, 5000);
    expect(await userRows(cid)).toEqual(['Retry saved to-do run']);
  });

  /** `nowIso` has second resolution, so a same-second test cannot tell an
   * enqueue stamp from an entry stamp. Park until the wall clock rolls into
   * the next second and return that second's first millisecond. */
  async function crossSecondBoundary(): Promise<number> {
    const startSecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === startSecond) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return Math.floor(Date.now() / 1000) * 1000;
  }

  it.each(['commander', 'agent'])(
    'keeps slow %s admission distinct from real queuing in both task events and list snapshots', async (recipient) => {
      const storage = await import('../../../../src/main/storage');
      const originalAppend = storage.appendJsonlAtomic;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let entered: () => void = () => {};
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const append = vi.spyOn(storage, 'appendJsonlAtomic').mockImplementation(async (...args) => {
        entered();
        await gate;
        return originalAppend(...args);
      });
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const cid = `cid-slow-admission-${recipient}`;
      cidsToDrop.add(cid);
      const events: any[] = [];
      const unsubscribe = bus.subscribe(TEST_UID, cid, (event) => events.push(event));
      const sending = bus.enqueue({
        uid: TEST_UID, cid, fromActorId: 'user',
        text: recipient === 'agent' ? `@${AGENT_NAME} ordinary message` : 'ordinary message',
      });
      try {
        await started;
        expect(await userRows(cid)).toEqual([]);
        const rows = await bus.listConversationTasks(TEST_UID, cid);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ status: 'queued', admission_pending: true });
        expect(events.find((event) => event.type === 'task_created')?.task)
          .toMatchObject({ task_id: rows[0].task_id, admission_pending: true });
        expect(events.some((event) => event.type === 'message')).toBe(false);
      } finally {
        release();
        await sending;
        await waitForQuiescent(TEST_UID, cid, 5000);
        append.mockRestore();
        unsubscribe();
      }
      expect(await userRows(cid)).toHaveLength(1);
      expect(events.filter((event) => event.task?.status === 'queued')
        .every((event) => event.task.admission_pending === true)).toBe(true);
      expect((await bus.listConversationTasks(TEST_UID, cid))[0].admission_pending).toBeUndefined();
    },
  );

  it('keeps a queued busy-send out of history until its turn starts, then persists it in execution order', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
    const cid = 'cid-deferred-bubble';
    cidsToDrop.add(cid);
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST first' });
      // Idle send executed immediately → persisted before enqueue returned.
      expect(await userRows(cid)).toEqual(['DEFERRED_SLOW_TURN_TEST first']);

      const chat = await import('../../../../src/main/features/group_chat');
      const result = await chat.send({
        userId: TEST_UID, cid, text: 'queued follow-up text', confirm_todo_admission: true,
      });
      expect(result).toMatchObject({ ok: true, msg: { persisted: false } });
      // Busy send: board row exists, history does NOT.
      expect(await userRows(cid)).toEqual(['DEFERRED_SLOW_TURN_TEST first']);
      const rows = await taskBoard.listTasks(TEST_UID, cid);
      const queued = rows.find((t) => t.status === 'queued');
      expect(queued?.instruction).toBe('queued follow-up text');
      expect(queued?.admission_pending).toBeUndefined();
      const { conversationLayout } = await import('../../../../src/main/util/project-layout');
      const boardFile = path.join(conversationLayout(TEST_UID, cid).groupDir, 'tasks.json');
      expect(JSON.parse(fs.readFileSync(boardFile, 'utf8'))).toContainEqual(expect.objectContaining({
        source_msg_id: result.msg?.id, status: 'queued', instruction: 'queued follow-up text',
      }));
    } finally {
      release();
      streamProbe.slowGate = null;
    }
    await waitForQuiescent(TEST_UID, cid, 5000);
    // Admission persisted the message before its turn ran.
    expect(await userRows(cid)).toEqual(['DEFERRED_SLOW_TURN_TEST first', 'queued follow-up text']);
  });

  it.each(['admission', 'send-now', 'cancel'])(
    'edits a queued message without losing metadata, then handles %s using only the saved text', async (action) => {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const tb = await import('../../../../src/main/features/group_chat/task_board');
      const cid = `cid-queue-edit-${action}`;
      cidsToDrop.add(cid);
      let release: () => void = () => {};
      streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
      const edited = 'Revised first line\nSecond line with <literal> markup';
      const reference = { source_cid: 'quoted-task', source_msg_id: 'quoted-message', from_actor: 'user',
        source_title: 'Reference', source_ts: '2026-09-11T00:00:00', text: 'Keep this reference context' };
      const attachments = await import('../../../../src/main/features/chat_attachments');
      expect(await attachments.uploadAttachment(TEST_UID, cid, 'notes.txt', Buffer.from('Attached notes'))).toMatchObject({ ok: true });
      expect(await attachments.uploadAttachment(TEST_UID, cid, 'draft.txt', Buffer.from('Independent unsent attachment'))).toMatchObject({ ok: true });
      try {
        await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST active' });
        await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'obsolete queued instruction',
          model_text: 'OBSOLETE MODEL TEXT', attachments: ['notes.txt'], references: [reference] });
        const queued = (await tb.listTasks(TEST_UID, cid)).find((row) => row.status === 'queued')!;
        expect.soft(attachments.listPendingAttachments(TEST_UID, cid).map(item => item.name)).toEqual(['draft.txt']);
        expect(bus.beginConversationTaskEdit(TEST_UID, cid, queued.task_id))
          .toMatchObject({ ok: true, message: { attachments: ['notes.txt'] } });
        const result = await bus.editConversationTask(TEST_UID, cid, queued.task_id, edited, queued.instruction);
        expect(result).toMatchObject({ ok: true, task: {
          task_id: queued.task_id, assignee: queued.assignee, instruction: edited,
          source_msg_id: queued.source_msg_id, attachments: ['notes.txt'], status: 'queued',
        } });
        expect(await userRows(cid)).toEqual(['DEFERRED_SLOW_TURN_TEST active']);
        expect.soft(attachments.listPendingAttachments(TEST_UID, cid).map(item => item.name)).toEqual(['draft.txt']);
        expect(await bus.editConversationTask(TEST_UID, cid, queued.task_id, 'stale overwrite', queued.instruction))
          .toMatchObject({ ok: false, error: 'edit_conflict' });
        if (action === 'send-now') {
          expect(await bus.sendConversationTaskNow(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: true });
          expect(await userRows(cid)).toContain(edited);
          expect(await bus.editConversationTask(TEST_UID, cid, queued.task_id, 'too late', edited))
            .toMatchObject({ ok: false });
        } else if (action === 'cancel') {
          expect(await bus.cancelConversationTask(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: true });
        }
      } finally { release(); streamProbe.slowGate = null; }
      await waitForQuiescent(TEST_UID, cid, 5000);
      expect(await userRows(cid)).toEqual(action === 'cancel'
        ? ['DEFERRED_SLOW_TURN_TEST active'] : ['DEFERRED_SLOW_TURN_TEST active', edited]);
      expect(attachments.listPendingAttachments(TEST_UID, cid).map(item => item.name))
        .toEqual(action === 'cancel' ? ['draft.txt', 'notes.txt'] : ['draft.txt']);
      expect(attachments.listAttachments(TEST_UID, cid).map(item => item.name)).toEqual(['draft.txt', 'notes.txt']);
      if (action === 'admission') {
        expect(streamProbe.messages.some((message) => message.includes(edited))).toBe(true);
        expect(streamProbe.messages.some((message) => message.includes('OBSOLETE MODEL TEXT'))).toBe(false);
        const record = (await userRowRecords(cid)).find((row) => row.text === edited);
        expect(record.attachments).toEqual(['notes.txt']);
        expect(record.model_text).toBeUndefined();
        expect(record.references).toEqual([reference]);
        expect(streamProbe.messages.some((message) => message.includes(edited) && message.includes(reference.text))).toBe(true);
      }
    },
  );

  it.each(['replace', 'clear'])('uses only saved reference resources after a queued edit: %s', async (action) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const layout = await import('../../../../src/main/util/project-layout');
    const cid = `cid-edit-reference-${action}`;
    cidsToDrop.add(cid);
    const makeReference = (sourceCid: string) => {
      const dir = layout.chatAttachmentDirForConversation(TEST_UID, sourceCid);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'brief.txt'), sourceCid);
      return { source_cid: sourceCid, source_msg_id: `${sourceCid}-message`, source_title: sourceCid,
        from_actor: 'user', source_ts: '2026-09-11T00:00:00', text: sourceCid,
        attachments: [{ name: 'brief.txt', kind: 'text' as const }] };
    };
    const oldReference = makeReference('old-quoted-source');
    const newReference = makeReference('new-quoted-source');
    const references = action === 'replace' ? [newReference] : [];
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST active' });
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'original reference selection', references: [oldReference] });
      const queued = (await bus.listConversationTasks(TEST_UID, cid)).find((row) => row.status === 'queued')!;
      expect(bus.beginConversationTaskEdit(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: true });
      expect(await bus.editConversationTask(TEST_UID, cid, queued.task_id, 'saved reference selection',
        queued.instruction, { attachments: [], references, use_selections: [] })).toMatchObject({ ok: true });
    } finally { release(); streamProbe.slowGate = null; }
    await waitForQuiescent(TEST_UID, cid, 5000);
    const record = (await userRowRecords(cid)).find((row) => row.text === 'saved reference selection');
    expect(record.references).toEqual(references);
    const call = streamProbe.messages.findIndex((message) => message.includes('saved reference selection'));
    expect(call).toBeGreaterThanOrEqual(0);
    expect(streamProbe.readOnlyRoots[call]).not.toContain(layout.chatAttachmentDirForConversation(TEST_UID, oldReference.source_cid));
    if (action === 'replace') {
      expect(streamProbe.readOnlyRoots[call]).toContain(layout.chatAttachmentDirForConversation(TEST_UID, newReference.source_cid));
    }
  });

  it('executes revised queued app context while keeping only the user requirement in the visible message', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-hidden-app-edit'; cidsToDrop.add(cid);
    let release = () => {};
    streamProbe.slowGate = new Promise<void>(resolve => { release = resolve; });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST active' });
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'Original change', model_text: 'Original hidden source context' });
      const queued = (await bus.listConversationTasks(TEST_UID, cid)).find(row => row.status === 'queued')!;
      expect(bus.beginConversationTaskEdit(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: true });
      const resources = { attachments: [], references: [], use_selections: [], model_text: 'Updated hidden source context\nUpdated change' };
      const api = await import('../../../../src/main/features/group_chat');
      expect(await api.editTask(TEST_UID, cid, queued.task_id, 'Updated change', 'Original change', { ...resources, model_text: 42 } as any))
        .toMatchObject({ ok: false, error: 'invalid arguments' });
      expect(await api.editTask(TEST_UID, cid, queued.task_id, 'Updated change', 'Original change', resources)).toMatchObject({ ok: true });
    } finally { release(); streamProbe.slowGate = null; }
    await waitForQuiescent(TEST_UID, cid, 5000);
    const message = (await userRowRecords(cid)).find(row => row.text === 'Updated change');
    expect(message.model_text).toBe('Updated hidden source context\nUpdated change');
    expect(streamProbe.messages.some(text => text.includes('Updated hidden source context'))).toBe(true);
    expect(message.text).not.toContain('hidden source');
  });

  it.each(['save', 'cancel-edit', 'delete'])('holds queue admission while editing and resumes after %s', async (action) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = `cid-composer-edit-${action}`;
    cidsToDrop.add(cid);
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST active' });
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'queued original' });
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'later queued message' });
      const tasks = (await bus.listConversationTasks(TEST_UID, cid)).filter((row) => row.status === 'queued');
      const queued = tasks.find((row) => row.instruction === 'queued original')!;
      expect(bus.beginConversationTaskEdit(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: true, message: { text: 'queued original' } });
      expect(bus.beginConversationTaskEdit('other-user', cid, queued.task_id)).toMatchObject({ ok: false });
      expect(await bus.sendConversationTaskNow(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: false, error: 'edit_in_progress' });
      release(); streamProbe.slowGate = null;
      await vi.waitFor(() => expect(bus._cidStateForTest(TEST_UID, cid)!.executions.size).toBe(0));
      expect(await userRows(cid)).toEqual(['DEFERRED_SLOW_TURN_TEST active']);
      expect((await bus.listConversationTasks(TEST_UID, cid)).filter((row) => row.status === 'queued')).toHaveLength(2);
      if (action === 'save') {
        expect(await bus.editConversationTask(TEST_UID, cid, queued.task_id, 'revised', 'queued original', { attachments: [], references: [], use_selections: [] })).toMatchObject({ ok: true });
      } else if (action === 'delete') {
        expect(await bus.cancelConversationTask(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: true });
      } else expect(bus.cancelConversationTaskEdit(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: true });
      await waitForQuiescent(TEST_UID, cid, 5000);
      expect(await userRows(cid)).toEqual(['DEFERRED_SLOW_TURN_TEST active',
        ...(action === 'delete' ? [] : [action === 'save' ? 'revised' : 'queued original']), 'later queued message']);
    } finally { release(); streamProbe.slowGate = null; }
  });

  it('keeps planned tasks read-only because their message entered history before planning', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-edit-planned-task';
    cidsToDrop.add(cid);
    await installPlanner(planFor([
      { assignee: 'commander', part: 'DEFERRED_SLOW_TURN_TEST predecessor' },
      { assignee: 'a1', part: 'later part', after: ['t1'] },
    ]));
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user',
        text: `@commander DEFERRED_SLOW_TURN_TEST predecessor @${AGENT_NAME} later part` });
      expect(await userRows(cid)).toHaveLength(1);
      const queued = (await bus.listConversationTasks(TEST_UID, cid)).find((row) => row.status === 'queued')!;
      expect(queued).toMatchObject({ assignee: AGENT_ID, instruction: 'later part' });
      expect(queued.after).toHaveLength(1);
      expect(bus.beginConversationTaskEdit(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: false, error: 'not_editable' });
    } finally { release(); streamProbe.slowGate = null; }
    await waitForQuiescent(TEST_UID, cid, 5000);
    expect((await bus.listConversationTasks(TEST_UID, cid)).every((row) => row.status === 'done')).toBe(true);
  });

  it('rejects edits while Send now is still persisting the original message', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const storage = await import('../../../../src/main/storage');
    const cid = 'cid-edit-send-now-race';
    cidsToDrop.add(cid);
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST active' });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'original delivery' });
    const queued = (await bus.listConversationTasks(TEST_UID, cid)).find((row) => row.status === 'queued')!;
    let unblock: () => void = () => {};
    let entered: () => void = () => {};
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const originalAppend = storage.appendJsonlAtomic;
    const append = vi.spyOn(storage, 'appendJsonlAtomic').mockImplementation(async (...args) => {
      entered(); await gate; return originalAppend(...args);
    });
    const sending = bus.sendConversationTaskNow(TEST_UID, cid, queued.task_id);
    try {
      await started;
      expect(await bus.sendConversationTaskNow(TEST_UID, cid, queued.task_id))
        .toMatchObject({ ok: false, error: 'send_in_progress' });
      expect(await bus.editConversationTask(TEST_UID, cid, queued.task_id, 'racing edit', queued.instruction))
        .toMatchObject({ ok: false, error: 'not_editable' });
      expect((await bus.listConversationTasks(TEST_UID, cid)).find((row) => row.task_id === queued.task_id)?.instruction)
        .toBe('original delivery');
    } finally { unblock(); await sending; append.mockRestore(); release(); streamProbe.slowGate = null; }
    await waitForQuiescent(TEST_UID, cid, 5000);
    expect((await userRows(cid)).at(-1)).toBe('original delivery');
    expect((await userRows(cid)).filter(text => text === 'original delivery')).toHaveLength(1);
  });

  it('rejects an edit during admission even while the board still shows the task as queued', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const tb = await import('../../../../src/main/features/group_chat/task_board');
    const cid = 'cid-edit-admission-race';
    cidsToDrop.add(cid);
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST first' });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'original follow-up' });
    const queued = (await tb.listTasks(TEST_UID, cid)).find((row) => row.status === 'queued')!;
    let unblock: () => void = () => {};
    let entered: () => void = () => {};
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const item = bus._cidStateForTest(TEST_UID, cid)!.queue.find((it) => it.taskId === queued.task_id)!;
    const persist = item.deferredBubble!.persist;
    item.deferredBubble = { persist: async () => { entered(); await gate; return persist(); } };
    try {
      release(); streamProbe.slowGate = null;
      await started;
      // Admission removes the runtime item before persistence updates the board.
      // Checking only the displayed status would accept an edit that cannot run.
      expect((await tb.listTasks(TEST_UID, cid)).find((row) => row.task_id === queued.task_id)?.status).toBe('queued');
      expect(await bus.editConversationTask(TEST_UID, cid, queued.task_id, 'late edit', queued.instruction))
        .toMatchObject({ ok: false, error: 'not_queued' });
    } finally { unblock(); release(); streamProbe.slowGate = null; }
    await waitForQuiescent(TEST_UID, cid, 5000);
    expect((await userRows(cid)).at(-1)).toBe('original follow-up');
    expect(streamProbe.messages.some((message) => message.includes('late edit'))).toBe(false);
  });

  it('does not start the admitted turn when Stop lands while its bubble is being persisted', async () => {
    // The admitted item sits in neither `queue` nor `executions` while the
    // deferred bubble persists; a whole-conversation Stop in that window
    // used to be outrun by `_startExecution`, leaving a fresh turn running
    // on a sticky 'aborted' conversation (2026-08-28 review A-1).
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-deferred-stop-window';
    cidsToDrop.add(cid);
    let releaseTurn: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
    let releasePersist: () => void = () => {};
    const persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
    let persistStarted: () => void = () => {};
    const persistStartedGate = new Promise<void>((resolve) => { persistStarted = resolve; });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST first' });
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'stopped while persisting' });
      const state = bus._cidStateForTest(TEST_UID, cid)!;
      const queued = state.queue.find((it: any) => it.deferredBubble)!;
      const original = queued.deferredBubble!.persist;
      queued.deferredBubble = {
        persist: async () => { persistStarted(); await persistGate; return original(); },
      };
    } finally {
      releaseTurn();
      streamProbe.slowGate = null;
    }
    await persistStartedGate; // admission claimed the item and is inside the persist await
    const stopping = bus.abort(TEST_UID, cid); // epoch bumps synchronously; abort waits for quiescence
    releasePersist();
    await stopping;
    await waitForQuiescent(TEST_UID, cid, 5000);

    // The bubble entered history (its work "started"), but no turn ran on it.
    const file = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const followUpAt = rows.findIndex((row: any) => row.text === 'stopped while persisting');
    expect(followUpAt).toBeGreaterThan(0);
    expect(rows.slice(followUpAt + 1).filter((row: any) => row.from !== 'user')).toEqual([]);
    const board = await taskBoard.listTasks(TEST_UID, cid);
    expect(board.find((t) => t.instruction === 'stopped while persisting')?.status).toBe('cancelled');
    expect(await taskBoard.confirmTodoExecutionAdmission(TEST_UID, cid, rows[followUpAt].id)).toBe('rejected');
  });

  it('stamps a queued send with its entry time, not its enqueue time', async () => {
    // Regression (on-device 2026-08-28): the row was appended after the reply
    // it waited on but kept the enqueue stamp, so every ts-ordered reader
    // (renderer live insert, history load's defensive sort) hoisted the bubble
    // back above that reply — two user bubbles stacked over a single answer.
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-deferred-bubble-ts';
    cidsToDrop.add(cid);
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    let entryBoundaryMs = 0;
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST hold ts' });
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'queued row stamped at entry' });
      entryBoundaryMs = await crossSecondBoundary();
    } finally {
      release();
      streamProbe.slowGate = null;
    }
    await waitForQuiescent(TEST_UID, cid, 5000);

    const queuedRow = (await userRowRecords(cid))
      .find((row: any) => row.text === 'queued row stamped at entry');
    expect(queuedRow).toBeTruthy();
    // Local-time ISO without an offset parses as local time — same clock the
    // writer stamped from.
    expect(Date.parse(String(queuedRow.ts))).toBeGreaterThanOrEqual(entryBoundaryMs);
    expect(queuedRow.ts_ms).toBeGreaterThanOrEqual(entryBoundaryMs);
    expect(Math.floor(queuedRow.ts_ms / 1000) * 1000).toBe(Date.parse(queuedRow.ts));
  });

  it('a cancelled queued send never enters history; its text survives on the cancelled row', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
    const cid = 'cid-deferred-cancel';
    cidsToDrop.add(cid);
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST hold' });
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'message that must never send' });
      const rows = await taskBoard.listTasks(TEST_UID, cid);
      const queued = rows.find((t) => t.status === 'queued');
      expect(queued).toBeTruthy();

      const cancel = await bus.cancelConversationTask(TEST_UID, cid, queued!.task_id);
      expect(cancel).toMatchObject({ ok: true, scope: 'queued' });
    } finally {
      release();
      streamProbe.slowGate = null;
    }
    await waitForQuiescent(TEST_UID, cid, 5000);
    // The message never happened in the conversation; the cancelled row keeps
    // its text as the record of what was withdrawn.
    expect(await userRows(cid)).toEqual(['DEFERRED_SLOW_TURN_TEST hold']);
    const after = await taskBoard.listTasks(TEST_UID, cid);
    const cancelled = after.find((t) => t.status === 'cancelled');
    expect(cancelled?.instruction).toBe('message that must never send');
    expect(streamProbe.messages.join('\n')).not.toContain('message that must never send');
  });

  it('board send-now publishes the sent message before model acceptance and later settles its row', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
    const cid = 'cid-deferred-send-now';
    cidsToDrop.add(cid);
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      // Commander turns are always steerable (in-process runtime).
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST live' });
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'fold me into the live turn' });
      const rows = await taskBoard.listTasks(TEST_UID, cid);
      const queued = rows.find((t) => t.status === 'queued');
      expect(queued).toBeTruthy();

      const res = await bus.sendConversationTaskNow(TEST_UID, cid, queued!.task_id);
      expect(res).toMatchObject({ ok: true });
      expect(res).toMatchObject({
        message: { id: queued!.source_msg_id, from: 'user', text: 'fold me into the live turn' },
        task: { task_id: queued!.task_id, status: 'queued', message_sent_at: expect.any(String) },
      });
      const sent = (await taskBoard.listTasks(TEST_UID, cid)).find(t => t.task_id === queued!.task_id)!;
      expect(sent.message_sent_at).toBeTruthy();
      expect(sent.absorbed_into_turn_id).toBeUndefined();
      // Sending persists the bubble while the model is still held. It does
      // not claim that the runtime consumed the update or started another turn.
      expect(await userRows(cid)).toEqual([
        'DEFERRED_SLOW_TURN_TEST live',
        'fold me into the live turn',
      ]);
    } finally {
      release();
      streamProbe.slowGate = null;
    }
    await waitForQuiescent(TEST_UID, cid, 5000);
    // Whether the fold landed mid-turn or the leftover claimed its own turn,
    // the message is delivered exactly once, history holds both rows, and the
    // promoted task reaches a terminal state instead of ghosting as queued.
    expect(await userRows(cid)).toEqual([
      'DEFERRED_SLOW_TURN_TEST live',
      'fold me into the live turn',
    ]);
    const settled = await taskBoard.listTasks(TEST_UID, cid);
    const promoted = settled.find((t) => t.instruction === 'fold me into the live turn');
    expect(['done', 'stopped', 'failed', 'cancelled']).toContain(promoted?.status);
  });

  it.each(['retry', 'cancel', 'edit', 'wait', 'finish during write', 'lost acknowledgement', 'unreadable history', 'uncertain commit'] as const)(
    'reconciles one failed Send now write before %s without duplicating the message', async action => {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const group = await import('../../../../src/main/features/group_chat');
      const storage = await import('../../../../src/main/storage');
      const cid = 'cid-write-' + action.split(' ')[0];
      cidsToDrop.add(cid);
      let release!: () => void;
      streamProbe.slowGate = new Promise<void>(resolve => { release = resolve; });
      const note = 'Change the report title.';
      const revised = 'Revise the introduction instead.';
      const original = storage.appendJsonlAtomic;
      const recovery = await import('../../../../src/main/features/group_chat/queued-message-recovery');
      const lookup = vi.spyOn(recovery, 'publishedQueuedMessageIds');
      const unreadable = action === 'unreadable history' || action === 'uncertain commit';
      const fallback = action === 'wait' || action === 'finish during write' || action === 'unreadable history';
      let finishedDuringWrite = false;
      let writes = 0;
      const spy = vi.spyOn(storage, 'appendJsonlAtomic').mockImplementation(async (...args) => {
        if ((args[1] as { text?: string }).text === note && ++writes === 1) {
          if (action === 'finish during write') {
            // Let the original actor exit while publication still owns the row.
            release();
            await vi.waitFor(() => expect(bus._cidStateForTest(TEST_UID, cid)?.executions.size).toBe(0), { timeout: 5000 });
            finishedDuringWrite = true;
          }
          if (action === 'lost acknowledgement' || action === 'uncertain commit') await original(...args);
          if (unreadable) lookup.mockRejectedValueOnce(new Error('Read interrupted'));
          throw new Error('Interrupted write');
        }
        return original(...args);
      });
      try {
        await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST live' });
        await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: note });
        const queued = (await bus.listConversationTasks(TEST_UID, cid)).find(t => t.status === 'queued')!;
        const sendNow = () => group.sendTaskNow(TEST_UID, cid, queued.task_id);
        const first = await sendNow();
        if (action === 'lost acknowledgement') {
          expect(first).toMatchObject({ ok: true, message: { id: queued.source_msg_id } });
        } else {
          expect(first).toMatchObject({ ok: false, error: 'persist_failed' });
          if (action !== 'uncertain commit' && action !== 'finish during write') expect(await userRows(cid)).not.toContain(note);
          if (unreadable) expect(await group.beginTaskEdit(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: false });
          if (action === 'uncertain commit') expect(await sendNow()).toMatchObject({ ok: true });
          expect.soft((await group.listTasks(TEST_UID, cid)).recovered).toBeUndefined();
          if (action === 'retry') expect(await sendNow()).toMatchObject({ ok: true });
          if (action === 'edit') expect(await group.editTask(TEST_UID, cid, queued.task_id, revised, note)).toMatchObject({ ok: true });
          if (action === 'cancel') expect(await group.cancelTask(TEST_UID, cid, queued.task_id)).toMatchObject({ ok: true });
        }
        release();
        await waitForQuiescent(TEST_UID, cid, 6000);
        expect(finishedDuringWrite).toBe(action === 'finish during write');
        expect(writes).toBe(action === 'retry' || fallback ? 2 : 1);
        expect(lookup).toHaveBeenCalledTimes(unreadable ? 2 : 1);
        const records = (await userRowRecords(cid)).slice(1);
        expect(records.map(r => r.text)).toEqual(action === 'cancel' ? [] : [action === 'edit' ? revised : note]);
        if (fallback || action === 'edit') expect(records[0].send_now).toBeUndefined();
        expect(streamProbe.messages.filter(text => text.includes(note) || text.includes(revised))).toHaveLength(action === 'cancel' ? 0 : 1);
        expect((await group.listTasks(TEST_UID, cid)).recovered).toBeUndefined();
      } finally {
        release();
        streamProbe.slowGate = null;
        lookup.mockRestore();
        spy.mockRestore();
      }
    }, 15000,
  );

  it('keeps a send-now row unsent when message persistence fails', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
    const storage = await import('../../../../src/main/storage');
    const cid = 'cid-send-now-persist-failure';
    cidsToDrop.add(cid);
    let release: () => void = () => {};
    streamProbe.slowGate = new Promise<void>((resolve) => { release = resolve; });
    let append: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST live' });
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'Unsent correction' });
      const queued = (await taskBoard.listTasks(TEST_UID, cid)).find(t => t.status === 'queued')!;
      append = vi.spyOn(storage, 'appendJsonlAtomic').mockRejectedValueOnce(new Error('injected history failure'));
      expect(await bus.sendConversationTaskNow(TEST_UID, cid, queued.task_id))
        .toMatchObject({ ok: false, error: 'persist_failed' });
      const retained = (await taskBoard.listTasks(TEST_UID, cid)).find(t => t.task_id === queued.task_id)!;
      expect(retained.status).toBe('queued');
      expect(retained.message_sent_at).toBeUndefined();
      expect(retained.absorbed_into_turn_id).toBeUndefined();
      expect(await userRows(cid)).toEqual(['DEFERRED_SLOW_TURN_TEST live']);
      expect(loggerMocks.warn).toHaveBeenCalledWith('task send-now persist failed', expect.any(Object));
      await bus.cancelConversationTask(TEST_UID, cid, queued.task_id);
    } finally {
      append?.mockRestore();
      release();
      streamProbe.slowGate = null;
    }
    await waitForQuiescent(TEST_UID, cid, 5000);
  });

  it('creates no task when a planned send cannot persist its message', async () => {
    const storage = await import('../../../../src/main/storage');
    const append = vi.spyOn(storage, 'appendJsonlAtomic')
      .mockRejectedValueOnce(new Error('injected history failure'));
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
    const cid = 'cid-planned-persist-failure';
    cidsToDrop.add(cid);
    let planned = 0;
    await installPlanner(async (input) => { planned += 1; return defaultPlannerStub(input); });

    await expect(bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `@指挥官 inspect persistence @${AGENT_NAME} do not execute`,
    })).rejects.toThrow('injected history failure');
    await waitForQuiescent(TEST_UID, cid, 5000);
    append.mockRestore();

    expect(planned).toBe(0);
    expect(await userRows(cid)).toEqual([]);
    expect(streamProbe.messages.join('\n')).not.toContain('do not execute');
    expect(await taskBoard.listTasks(TEST_UID, cid)).toEqual([]);
  });
});

describe('D29 planned dispatch (2026-10-04)', () => {
  // A user who orchestrates several actors gets the arranged tasks on the
  // board directly: one planner call proposes the split, the host validates
  // it, and every task receives the whole message plus its own part — the
  // text is never cut at mention positions again.
  async function userRows(cid: string): Promise<string[]> {
    const paths = await import('../../../../src/main/paths');
    const file = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split('\n')
      .filter(Boolean).map((line) => JSON.parse(line))
      .filter((row: any) => row.from === 'user').map((row: any) => String(row.text));
  }

  it('reports fresh activity while planning a new multi-Agent request in a long-idle conversation', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { runtimeStatus } = await import('../../../../src/main/features/group_chat');
    const { groupChatStateFile } = await import('../../../../src/main/paths');
    const { writeJson } = await import('../../../../src/main/storage');
    const cid = 'cid-d29-long-idle';
    cidsToDrop.add(cid);
    await writeJson(groupChatStateFile(TEST_UID, cid), {
      version: 1, status: 'idle', in_flight: [], last_active_at: '2020-01-01T10:00:00',
    });

    let enterPlanning!: () => void;
    const planning = new Promise<void>(resolve => { enterPlanning = resolve; });
    let releasePlanning!: () => void;
    const gate = new Promise<void>(resolve => { releasePlanning = resolve; });
    const reply = planFor([
      { assignee: 'commander', part: 'Tell the start of a story' },
      { assignee: 'a1', part: 'Continue the story', after: ['t1'] },
    ]);
    await installPlanner(async () => {
      enterPlanning();
      await gate;
      return reply();
    });
    const submittedAt = Date.now();
    const send = bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user',
      text: `@commander Tell the start of a story. @${AGENT_NAME} Continue it.` });
    try {
      await Promise.race([planning, send]);
      const runtime = await runtimeStatus(TEST_UID, cid);
      expect(runtime).toMatchObject({ processing: true, active_turns: [] });
      expect(Date.parse(runtime.processing_since || '')).toBeGreaterThanOrEqual(submittedAt);
    } finally {
      releasePlanning();
      await send;
      await waitForQuiescent(TEST_UID, cid);
    }
    expect(await runtimeStatus(TEST_UID, cid)).toMatchObject({ processing: false, processing_since: null });
  });

  it('plans explicit Commander and Agent assignments and delivers each its own part', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
    const cid = 'cid-d29-preamble';
    cidsToDrop.add(cid);
    await installPlanner(planFor([
      { assignee: 'commander', part: 'WRITE_LOGIN_PAGE' },
      { assignee: 'a1', part: 'DESIGN_THE_PAGE', after: ['t1'] },
    ]));
    const text = `@commander 写一个登录页 WRITE_LOGIN_PAGE，然后 @${AGENT_NAME} 出这个页面的视觉稿 DESIGN_THE_PAGE`;
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text });
    // Cold Windows workers load the turn graph before reaching the mock stream.
    await expect.poll(
      () => streamProbe.messages.some(message => message.includes('<task-assignment>')),
      { timeout: 20_000 },
    ).toBe(true);
    await waitForQuiescent(TEST_UID, cid, 5000);

    const rows = await taskBoard.listTasks(TEST_UID, cid);
    const commanderRow = rows.find((t) => t.assignee === 'commander')!;
    const agentRow = rows.find((t) => t.assignee === AGENT_ID)!;
    expect(commanderRow).toMatchObject({ instruction: 'WRITE_LOGIN_PAGE', status: 'done' });
    expect(commanderRow.after).toBeUndefined();
    expect(agentRow).toMatchObject({ instruction: 'DESIGN_THE_PAGE', after: [commanderRow.task_id] });
    const inputs = streamProbe.messages.filter((message) => message.includes('<task-assignment>'));
    expect(inputs).toHaveLength(2);
    for (const input of inputs) {
      expect(input).toContain('写一个登录页 WRITE_LOGIN_PAGE');
      expect(input).toContain('出这个页面的视觉稿 DESIGN_THE_PAGE');
    }
    expect(await userRows(cid)).toEqual([`写一个登录页 WRITE_LOGIN_PAGE，然后 @${AGENT_NAME} 出这个页面的视觉稿 DESIGN_THE_PAGE`]);
  }, 50_000);

  it.each([`@${AGENT_NAME} 先做a，再做b @${AGENT_NAME} 都由你来`,
    `先做a，再做b @${AGENT_NAME}`])('dispatches one named actor without planning: %s', async (text) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
    const cid = 'cid-d29-direct';
    cidsToDrop.add(cid);
    let planned = 0;
    await installPlanner(async (input) => { planned += 1; return defaultPlannerStub(input); });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text });
    await waitForQuiescent(TEST_UID, cid, 5000);
    expect(planned).toBe(0);
    const rows = await taskBoard.listTasks(TEST_UID, cid);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ assignee: AGENT_ID });
    expect(streamProbe.messages.some((message) => message.includes('先做a，再做b'))).toBe(true);
    expect(streamProbe.messages.some((message) => message.includes('<task-assignment>'))).toBe(false);
  });
});

// The counts exist because a long turn's closing summary is written from a
// bounded view of its own work. The threshold is what keeps them from becoming
// wallpaper on every short reply, so both sides of it are worth pinning.
describe('turn execution facts', () => {
  const toolStart = (name: string) => ({
    type: 'event' as const,
    event: { stream: 'tool', data: { name, phase: 'start' } },
  });
  const toolEnd = (name: string) => ({
    type: 'event' as const,
    event: { stream: 'tool', data: { name, phase: 'end' } },
  });
  const compactionDone = () => ({
    type: 'event' as const,
    event: { stream: 'context', data: { phase: 'active_process_compaction_done' } },
  });

  async function summarize(items: unknown[]) {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    return bus.summarizeTurnExecution(items as never);
  }

  it('classifies a long turn and counts each call once', async () => {
    const items = [
      ...Array.from({ length: 12 }, () => toolStart('read_files')),
      ...Array.from({ length: 12 }, () => toolEnd('read_files')),
      ...Array.from({ length: 6 }, () => toolStart('edit_file')),
      ...Array.from({ length: 3 }, () => toolStart('bash')),
      toolStart('some_unclassified_tool'),
      compactionDone(),
      compactionDone(),
    ];

    expect(await summarize(items)).toEqual({
      // `end` events must not double-count, and an unclassified tool still
      // belongs in the total the user is being shown.
      tool_calls: 22,
      reads: 12,
      writes: 6,
      commands: 3,
      compactions: 2,
    });
  });

  it('stays silent on a turn short enough to read in full', async () => {
    const items = Array.from({ length: 19 }, () => toolStart('read_files'));
    expect(await summarize(items)).toBeNull();
  });

  it('counts library and chat_history calls as reads', async () => {
    // A research turn reads mostly through the Library and prior conversation;
    // the facts under-reported such a turn when only workspace readers counted.
    const items = [
      ...Array.from({ length: 10 }, () => toolStart('library')),
      ...Array.from({ length: 10 }, () => toolStart('chat_history')),
      ...Array.from({ length: 3 }, () => toolStart('web_fetch')),
    ];
    expect(await summarize(items)).toEqual({
      tool_calls: 23, reads: 23, writes: 0, commands: 0, compactions: 0,
    });
  });

  it('counts skill_search and dispatch_to calls in the total only', async () => {
    const items = [
      ...Array.from({ length: 15 }, () => toolStart('skill_search')),
      ...Array.from({ length: 5 }, () => toolStart('dispatch_to')),
      toolStart('bash'),
    ];
    expect(await summarize(items)).toEqual({
      tool_calls: 21, reads: 0, writes: 0, commands: 1, compactions: 0,
    });
  });

  it('reports a short turn whose context was compacted', async () => {
    // Compaction is the signal that matters even at low call counts: it is the
    // point where the model stopped being able to see its own earlier work.
    const facts = await summarize([toolStart('bash'), compactionDone()]);
    expect(facts).toMatchObject({ tool_calls: 1, commands: 1, compactions: 1 });
  });

  it('counts a coding CLI agent\'s tool events too', async () => {
    const items = Array.from({ length: 20 }, () => ({
      type: 'event' as const,
      event: { stream: 'cli', data: { type: 'tool-event', tool: 'write_file', phase: 'start' } },
    }));
    expect(await summarize(items)).toMatchObject({ tool_calls: 20, writes: 20 });
  });
});


describe('execution facts reach the persisted reply', () => {
  it('attaches host counts to a long turn and leaves a short one clean', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');

    const readFacts = async (cid: string, calls: number) => {
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `RUN_FACTS_TEST:${Buffer.from(JSON.stringify({ calls })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);
      const file = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      return rows.find((row: any) => row.from === 'commander')?.run_facts;
    };

    // The claim in the mock's reply is "done and verified" either way; only the
    // host's own count separates the turn that can be read in full from the one
    // whose summary is standing in for work the user never saw.
    expect(await readFacts('cid-facts-long', 24)).toMatchObject({ tool_calls: 24, reads: 24 });
    expect(await readFacts('cid-facts-short', 3)).toBeUndefined();
  });
});

it('delivers a host send to its named recipient without moving the user reply target, and names the run it joined', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.interactive = true;
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    cliRunMock.nextResult = { runId: 'chosen-agent-reply', status: 'completed', output: 'Done.\n<handback />' };

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const cid = 'cid-host-forced-recipient';
    cidsToDrop.add(cid);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} make the requested change` });
    await waitForQuiescent(TEST_UID, cid);
    expect((await state.readState(TEST_UID, cid)).active_recipient).toBe(AGENT_ID);

    const terminals: any[] = [];
    const stop = bus.subscribeTaskTerminals(event => { if (event.conversation_id === cid) terminals.push(event); });
    const admittedRuns: string[] = [];
    const commanderTurnsBefore = streamProbe.messages.length;
    try {
      const sent = await groupChat.send({
        userId: TEST_UID, cid, text: 'HOST_FORCED_COMMANDER_CHECK', notificationKind: 'automation',
        forceTo: ['commander'],
        beforeDispatch: async (run) => { admittedRuns.push(run.runId); },
      });
      expect(sent.ok).toBe(true);
      await waitForQuiescent(TEST_UID, cid);
      // Durable status can be read before its tracked terminal callback resumes.
      // Drain the actual notification owner before unsubscribing.
      expect(await bus.drainConversationWrites(TEST_UID, cid)).toBe(true);
    } finally { stop(); }

    // Commander, not the Agent the user chose, received it.
    expect(cliRunMock.calls).toHaveLength(1);
    expect(streamProbe.messages.slice(commanderTurnsBefore).join('\n')).toContain('HOST_FORCED_COMMANDER_CHECK');
    const floor = await state.readState(TEST_UID, cid);
    expect(floor.active_recipient).toBe(AGENT_ID);
    expect(floor.active_recipient_source).toBe('user_selection');
    expect(admittedRuns).toHaveLength(1);
    expect(terminals.map(event => event.run_id)).toEqual(admittedRuns);
    expect(await groupChat.runtimeStatus(TEST_UID, cid)).toMatchObject({
      processing: false, settled_run_id: admittedRuns[0],
    });
  });

// Real source/account/storage/bus integration with a controlled model stream.
// This establishes dispatch and persistence boundaries, not live-model quality
// or renderer/product acceptance.
async function stageRegionBatch(questions: string[], recipient?: string) {
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const chats = await import('../../../../src/main/features/chats');
  const uploads = await import('../../../../src/main/features/chat_attachments');
  const source = await import('../../../../src/main/features/group_chat/region-question-source');
  const cid = (await chats.createConversation(TEST_UID, { title: 'Independent region waits' })).conversation_id;
  cidsToDrop.add(cid);
  if (recipient) {
    const state = await import('../../../../src/main/features/group_chat/state');
    await state.setActiveRecipient(TEST_UID, cid, recipient, 'user_selection');
  }
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([400, 300]).drawText('Quarterly report', { x: 30, y: 240, font, size: 12 });
  const upload = await uploads.uploadAttachment(TEST_UID, cid, 'region-waits.pdf', Buffer.from(await pdf.save()));
  if (!upload.ok) throw new Error('Could not upload fixture');
  const file = uploads.resolveAttachmentAbsPath(TEST_UID, cid, upload.info.name);
  if (!file.ok) throw new Error('Could not resolve fixture');
  const bound = await source.openRegionSource(TEST_UID, cid, file.absPath);
  const raster = await source.readRegionSourcePage(TEST_UID, bound, 1);
  const rect = { x: 0, y: 0, width: .9, height: .4 };
  for (const [index, question] of questions.entries()) {
    await source.saveSourceRegion(TEST_UID, bound, index, { question, page: 1, pageHash: raster.pageHash, rect });
  }
  return { cid, bound, source };
}

it.each(['commander', 'agent'])('region batch keeps independent waits and continues each original %s task after partial settlement', async actor => {
  const session = await import('../../../../src/main/features/group_chat/region-question-session');
  const group = await import('../../../../src/main/features/group_chat');
  const board = await import('../../../../src/main/features/group_chat/task_board');
  const store = await import('../../../../src/main/features/group_chat/region-question-store');
  const storage = await import('../../../../src/main/storage');
  const { cid, bound } = await stageRegionBatch(['REGION_WAIT_A', 'REGION_WAIT_B'], actor === 'agent' ? AGENT_ID : undefined);
  const writeJson = storage.writeJson;
  let lostBatchSettlement = false;
  const failOneSettlement = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, data, opts) => {
    if (actor === 'commander' && !lostBatchSettlement && path.basename(file).startsWith('batch-')
      && (data as any)?.items?.[0]?.regionTurnStatus?.status === 'waiting_input') {
      lostBatchSettlement = true;
      throw Object.assign(new Error('Injected region settlement write failure'), { code: 'EIO' });
    }
    return writeJson(file, data, opts);
  });
  const batch = await session.submitSourceRegions(TEST_UID, bound, 2);
  const inspect = () => session.inspectSourceBatch(TEST_UID, bound, batch.id);
  try { await waitForQuiescent(TEST_UID, cid); } finally { failOneSettlement.mockRestore(); }
  if (actor === 'commander') {
    expect(lostBatchSettlement).toBe(true);
    expect(loggerMocks.warn.mock.calls.some(([message]) => message === 'region turn settlement write failed')).toBe(true);
    expect((await store.loadBatch(TEST_UID, cid, batch.id)).items[0].status).toBe('running');
  } else {
    // Reopen the actual board file at its pre-settlement state. The form and
    // task identities come from production replies and claims.
    const layout = await import('../../../../src/main/util/project-layout');
    await board.flushBoards();
    const file = path.join(layout.conversationLayout(TEST_UID, cid).groupDir, 'tasks.json');
    const rows = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    const interrupted = rows.find((task: any) => task.instruction === 'REGION_WAIT_B');
    expect(interrupted.status).toBe('waiting_input');
    interrupted.status = 'running';
    delete interrupted.result_msg_id;
    delete interrupted.resume;
    board.dropBoard(TEST_UID, cid);
    await fs.promises.writeFile(file, JSON.stringify(rows), 'utf8');
    expect((await board.listTasks(TEST_UID, cid)).find(task => task.task_id === interrupted.task_id)?.status).toBe('cancelled');
  }
  const waiting = await inspect();
  expect(waiting.items.map(item => item.status)).toEqual(['waiting_input', 'waiting_input']);
  const tasks = await board.listTasks(TEST_UID, cid);
  const first = tasks.find(task => task.instruction === 'REGION_WAIT_A')!;
  const second = tasks.find(task => task.instruction === 'REGION_WAIT_B')!;
  expect(tasks.map(task => task.status)).toEqual(['waiting_input', 'waiting_input']);
  await expect(session.retrySourceBatchItem(TEST_UID, bound, batch.id,
    waiting.items[0].region.id, waiting.items[0].attemptId!)).rejects.toMatchObject({ code: 'item_not_failed' });

  const send = (text: string, region_reply_to?: string) => group.send({ userId: TEST_UID, cid, text, region_reply_to });
  const queueRecovery = await import('../../../../src/main/features/group_chat/queued-message-recovery');
  const ordinaryRecovery = vi.spyOn(queueRecovery, 'keepQueuedMessage');
  try {
    expect(await send('REGION_ANSWER_A1', waiting.items[0].replyMessageId)).toMatchObject({ ok: true, msg: { task_id: first.task_id } });
    await waitForQuiescent(TEST_UID, cid);
    expect(ordinaryRecovery).not.toHaveBeenCalled();
  } finally {
    ordinaryRecovery.mockRestore();
  }
  const askedAgain = await inspect();
  expect(askedAgain.items.map(item => item.status)).toEqual(['waiting_input', 'waiting_input']);
  expect(askedAgain.items[0].replyMessageId).not.toBe(waiting.items[0].replyMessageId);
  expect(await send('REGION_ANSWER_A2', waiting.items[0].replyMessageId)).toMatchObject({ ok: false });
  if (actor === 'agent') {
    const formMessage = (await group.readMessages(TEST_UID, cid)).find(message => message.task_id === second.task_id && message.form)!;
    const form = await group.markFormSubmittedAndDispatch({
      userId: TEST_UID, cid, msgId: formMessage.id, formId: formMessage.form!.form_id, values: { currency: 'REGION_ANSWER_B' },
    });
    expect(form.ok).toBe(true);
    if (!form.ok || !form.submission) throw new Error('Waiting form unavailable');
    const delivered = await group.send({ userId: TEST_UID, cid, text: form.submission.text, formSubmission: true });
    expect(delivered.ok, delivered.ok ? undefined : JSON.stringify(delivered)).toBe(true);
    expect(delivered).toMatchObject({ msg: { task_id: second.task_id } });
  } else {
    expect(await send('REGION_ANSWER_B', waiting.items[1].replyMessageId)).toMatchObject({ ok: true, msg: { task_id: second.task_id } });
  }
  await waitForQuiescent(TEST_UID, cid);

  expect(await send('REGION_ANSWER_A2', askedAgain.items[0].replyMessageId)).toMatchObject({ ok: true, msg: { task_id: first.task_id } });
  await waitForQuiescent(TEST_UID, cid);
  const completed = await inspect();
  expect(completed.items.map(item => item.status)).toEqual(['completed', 'completed']);
  expect(completed.items.map(item => item.attemptId)).toEqual(waiting.items.map(item => item.attemptId));
  expect(completed.items.map(item => item.attempts)).toEqual([1, 1]);
  expect((await board.listTasks(TEST_UID, cid)).map(task => [task.task_id, task.status]))
    .toEqual([[first.task_id, 'done'], [second.task_id, 'done']]);
  expect((await group.readMessages(TEST_UID, cid)).filter(message => message.region_batch_id === batch.id)).toHaveLength(1);
  expect(streamProbe.messages).toHaveLength(5);
}, 50_000);

it('region batch retries one failed attempt after restart while an unstarted sibling remains queued', async () => {
  const session = await import('../../../../src/main/features/group_chat/region-question-session');
  const store = await import('../../../../src/main/features/group_chat/region-question-store');
  const layout = await import('../../../../src/main/util/project-layout');
  const storage = await import('../../../../src/main/storage');
  const { cid, bound, source } = await stageRegionBatch(['REGION_ITEM_TWO', 'REGION_ITEM_ONE']);
  const batch = await source.prepareSourceBatch(TEST_UID, bound, 2);
  const [first, sibling] = batch.items;
  await store.updateAcceptance(TEST_UID, cid, batch.id, { status: 'accepted', messageId: batch.id, recipientId: 'commander' });
  const file = layout.conversationMessageReadFile(TEST_UID, cid);
  await storage.appendJsonlAtomic(file, { id: batch.id, from: 'user', to: ['commander'],
    text: 'Two region questions', ts: new Date().toISOString(), region_batch_id: batch.id });
  await store.claimBatchItem(TEST_UID, cid, batch.id, first.region.id, 'original-attempt');
  await store.settleBatchItem(TEST_UID, cid, batch.id, first.region.id, 'original-attempt',
    { status: 'failed', errorCode: 'provider_error' });

  const retry = (attempt: string) => session.retrySourceBatchItem(TEST_UID, bound, batch.id, first.region.id, attempt);
  const simultaneous = await Promise.allSettled([retry('original-attempt'), retry('original-attempt')]);
  expect(simultaneous.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  await waitForQuiescent(TEST_UID, cid);
  const failedAgain = await session.inspectSourceBatch(TEST_UID, bound, batch.id);
  expect(failedAgain.items[0]).toMatchObject({ status: 'failed', attempts: 2 });
  expect(failedAgain.items[1]).toEqual(sibling);
  await expect(retry('original-attempt')).rejects.toMatchObject({ code: 'stale_attempt' });
  await retry(failedAgain.items[0].attemptId!);
  await waitForQuiescent(TEST_UID, cid);
  expect((await session.inspectSourceBatch(TEST_UID, bound, batch.id)).items.map(item => item.status))
    .toEqual(['completed', 'queued']);
  expect(streamProbe.messages).toHaveLength(2);
  expect(streamProbe.messages.every(message => message.includes('REGION_ITEM_TWO'))).toBe(true);
  expect((await storage.readJsonl<any>(file, 100)).filter(row => row.region_batch_id === batch.id)).toHaveLength(1);
}, 50_000);

it('region batch uses one canonical user message, cropped inputs and failed-only manual retry through the real bus', async () => {
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const sharp = (await import('sharp')).default;
  const chats = await import('../../../../src/main/features/chats');
  const uploads = await import('../../../../src/main/features/chat_attachments');
  const source = await import('../../../../src/main/features/group_chat/region-question-source');
  const session = await import('../../../../src/main/features/group_chat/region-question-session');
  const regionStore = await import('../../../../src/main/features/group_chat/region-question-store');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const taskBoard = await import('../../../../src/main/features/group_chat/task_board');
  const layout = await import('../../../../src/main/util/project-layout');
  const storage = await import('../../../../src/main/storage');
  const conv = await chats.createConversation(TEST_UID, { title: 'Region dispatch boundary' });
  const cid = conv.conversation_id;
  cidsToDrop.add(cid);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([400, 300]);
  page.drawText('INSIDE_REGION', { x: 30, y: 240, font, size: 12 });
  page.drawText('OUTSIDE_CANARY_DO_NOT_ADD', { x: 30, y: 30, font, size: 12 });
  const original = Buffer.from(await pdf.save());
  const uploaded = await uploads.uploadAttachment(TEST_UID, cid, 'region-boundary.pdf', original);
  expect(uploaded.ok).toBe(true);
  if (!uploaded.ok) throw new Error('Fixture upload unavailable');
  const resolved = uploads.resolveAttachmentAbsPath(TEST_UID, cid, uploaded.info.name);
  if (!resolved.ok) throw new Error('Fixture source unavailable');
  const bound = await source.openRegionSource(TEST_UID, cid, resolved.absPath);
  const raster = await source.readRegionSourcePage(TEST_UID, bound, 1);
  const rect = { x: 0, y: 0, width: .9, height: .4 };
  await source.saveSourceRegion(TEST_UID, bound, 0, { question: 'REGION_ITEM_ONE', page: 1, pageHash: raster.pageHash, rect });
  await source.saveSourceRegion(TEST_UID, bound, 1, { question: 'REGION_ITEM_TWO', page: 1, pageHash: raster.pageHash, rect });
  await source.saveSourceRegion(TEST_UID, bound, 2, { question: 'REGION_ITEM_THREE', page: 1, pageHash: raster.pageHash, rect });
  await source.saveSourceRegion(TEST_UID, bound, 3, { question: 'REGION_ITEM_CANCEL', page: 1, pageHash: raster.pageHash, rect });
  let releaseInitial!: () => void, releaseThird!: () => void;
  streamProbe.slowGate = new Promise<void>(resolve => { releaseInitial = resolve; });
  try {
  await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'DEFERRED_SLOW_TURN_TEST', forceTo: ['commander'] });
  await vi.waitFor(() => expect(streamProbe.messages.some(message => message.includes('DEFERRED_SLOW_TURN_TEST'))).toBe(true), { timeout: 30_000 });
  streamProbe.messages.length = 0; streamProbe.images.length = 0; streamProbe.requiredImages.length = 0;
  const batches = await Promise.all(Array.from({ length: 4 }, () => session.submitSourceRegions(TEST_UID, bound, 4)));
  expect(new Set(batches.map(batch => batch.id)).size).toBe(1);
  const queuedRows = await storage.readJsonl<any>(layout.conversationMessageReadFile(TEST_UID, cid), 100);
  expect(queuedRows.filter(row => row.region_batch_id)).toHaveLength(0);
  expect(streamProbe.messages).toHaveLength(0);
  streamProbe.slowGate = new Promise<void>(resolve => { releaseThird = resolve; });
  releaseInitial();
  await vi.waitFor(async () => expect((await regionStore.loadBatch(TEST_UID, cid, batches[0].id)).items.map(item => item.status))
    .toEqual(['completed', 'failed', 'running', 'queued']), { timeout: 30_000 });
  let batch = await session.inspectSourceBatch(TEST_UID, bound, batches[0].id);
  await vi.waitFor(() => expect(streamProbe.messages).toHaveLength(3), { timeout: 30_000 });
  const cancelledTask = (await taskBoard.listTasks(TEST_UID, cid)).find(row => row.instruction === 'REGION_ITEM_CANCEL')!;
  expect(bus.beginConversationTaskEdit(TEST_UID, cid, cancelledTask.task_id)).toMatchObject({ ok: false, error: 'not_editable' });
  expect(await bus.sendConversationTaskNow(TEST_UID, cid, cancelledTask.task_id)).toMatchObject({ ok: false, error: 'not_sendable' });
  expect(await bus.reassignConversationTask(TEST_UID, cid, cancelledTask.task_id, 'commander')).toMatchObject({ ok: false, error: 'not_reassignable' });
  expect(await bus.cancelConversationTask(TEST_UID, cid, cancelledTask.task_id)).toMatchObject({ ok: true, scope: 'queued' });
  expect((await regionStore.loadBatch(TEST_UID, cid, batch.id)).items[3].status).toBe('cancelled');
  expect(streamProbe.messages).toHaveLength(3);
  expect(streamProbe.messages[0]).toContain('REGION_ITEM_ONE');
  expect(streamProbe.messages[0]).not.toContain('REGION_ITEM_TWO');
  expect(streamProbe.messages[1]).not.toContain('REGION_ITEM_ONE');
  for (let i = 0; i < 2; i++) {
    expect(streamProbe.messages[i]).toContain('INSIDE_REGION');
    expect(streamProbe.messages[i]).not.toContain('OUTSIDE_CANARY_DO_NOT_ADD');
    expect(streamProbe.images[i]).toHaveLength(1);
    const metadata = await sharp(Buffer.from(streamProbe.images[i][0].data, 'base64')).metadata();
    expect(metadata.height).toBeLessThan(raster.height);
  }
  const firstReply = batch.items[0].replyMessageId;
  await session.retrySourceBatchItem(TEST_UID, bound, batch.id, batch.items[1].region.id, batch.items[1].attemptId!);
  expect((await regionStore.loadBatch(TEST_UID, cid, batch.id)).items[1].status).toBe('queued');
  expect(streamProbe.messages).toHaveLength(3);
  // A delivered handoff can close its parent task without a final parent bubble.
  const executor = await import('../../../../src/main/features/group_chat/plan_executor');
  const silent = vi.spyOn(executor, 'onTurnFinished').mockResolvedValueOnce({ kind: 'silent' });
  releaseThird();
  try { await waitForQuiescent(TEST_UID, cid, 30_000); } finally { silent.mockRestore(); }
  batch = await session.inspectSourceBatch(TEST_UID, bound, batch.id);
  expect(batch.items.map(item => item.status)).toEqual(['completed', 'completed', 'completed', 'cancelled']);
  expect(batch.items.map(item => item.attempts)).toEqual([1, 2, 1, 0]);
  expect(batch.items[0].replyMessageId).toBe(firstReply);
  expect(streamProbe.messages).toHaveLength(4);
  expect(streamProbe.requiredImages).toEqual([true, true, true, true]);
  expect(streamProbe.messages[3]).toContain('REGION_ITEM_TWO');
  expect(streamProbe.messages.some(message => message.includes('REGION_ITEM_CANCEL'))).toBe(false);
  const rows = await storage.readJsonl<any>(layout.conversationMessageReadFile(TEST_UID, cid), 100);
  expect(rows.filter(row => row.from === 'user' && row.region_batch_id)).toHaveLength(1);
  expect(rows.filter(row => row.from === 'user')).toHaveLength(2);
  expect(rows.filter(row => row.region_item)).toHaveLength(3);
  const thirdTask = (await taskBoard.listTasks(TEST_UID, cid)).find(task => task.turn_id === batch.items[2].attemptId);
  expect(thirdTask?.status).toBe('done');
  expect(batch.items[2].completedTaskId).toBe(thirdTask!.task_id);
  expect(batch.items[2].replyMessageId).toBeUndefined();
  expect(await fs.promises.readFile(resolved.absPath)).toEqual(original);
  } finally { releaseInitial?.(); releaseThird?.(); streamProbe.slowGate = null; }
});

describe('CLI custom required-input continuation', () => {
  const task = 'Write the speech proposal using the existing source files.';
  const taskField = { id: 'task', label: 'Task', type: 'text', required: true };

  async function setup(cli: 'opencode' | 'codex' | 'claude' | 'openclaw' = 'opencode', fields = [taskField]) {
    const paths = await import('../../../../src/main/paths');
    const agents = await import('../../../../src/main/features/agents');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const api = await import('../../../../src/main/features/group_chat');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli };
    spec.inputs = fields;
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    agents.invalidateAgentListCache();
    const directory = path.join(tmpDir, 'speech-workspace');
    fs.mkdirSync(directory);
    if (agents.cliIsCodingAgent(cli)) await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, directory);
    return { paths, agents, bus, api, agentFile };
  }

  async function submit(cid: string, values: Record<string, unknown>) {
    const api = await import('../../../../src/main/features/group_chat');
    const rows = await api.readMessages(TEST_UID, cid);
    const question = rows.filter(row => row.from === AGENT_ID && row.form && !row.form.submitted).at(-1)!;
    expect(question?.form).toBeDefined();
    const result = await api.markFormSubmittedAndDispatch({
      userId: TEST_UID, cid, msgId: question.id, formId: question.form!.form_id, values,
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.submission) throw new Error('Missing form replay');
    expect((await api.send({ userId: TEST_UID, cid, text: result.submission.text,
      entry_point: 'form_submission' })).ok).toBe(true);
    await waitForQuiescent(TEST_UID, cid);
    return question;
  }

  it.each(['opencode', 'codex', 'claude', 'openclaw'] as const)(
    'starts %s once after a valid Task answer, preserving false and zero answers', async cli => {
      const fields = [taskField,
        { id: 'count', label: 'Count', type: 'number', required: true },
        { id: 'approved', label: 'Approved', type: 'boolean', required: true }];
      const { bus, api } = await setup(cli, fields);
      const cid = `cid-required-task-${cli}`;
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} ${task}` });
      await waitForQuiescent(TEST_UID, cid);
      expect(cliRunMock.calls).toHaveLength(0);
      const values = { task: 'Use the confirmed outline.', count: 0, approved: false };
      const question = await submit(cid, values);

      expect(cliRunMock.calls).toHaveLength(1);
      expect(cliRunMock.calls[0].prompt).toContain(task);
      expect(cliRunMock.calls[0].prompt).toContain('- task: Use the confirmed outline.');
      expect(cliRunMock.calls[0].prompt).toContain('- count: 0');
      expect(cliRunMock.calls[0].prompt).toContain('- approved: false');
      const rows = await api.readMessages(TEST_UID, cid);
      expect(rows.filter(row => row.form)).toHaveLength(1);
      expect(rows.find(row => row.id === question.id)?.form).toMatchObject({ submitted: true, values });
      expect(rows.some(row => row.from === AGENT_ID && row.text === 'ok')).toBe(true);

      // A separate task must collect its own launch inputs, not reuse this answer.
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} Write a different proposal.` });
      await waitForQuiescent(TEST_UID, cid);
      expect(cliRunMock.calls).toHaveLength(1);
      expect((await api.readMessages(TEST_UID, cid)).filter(row => row.form && !row.form.submitted)).toHaveLength(1);
    },
  );

  it('keeps blank Task answers retryable without starting the CLI', async () => {
    const { bus, api } = await setup();
    const cid = 'cid-required-task-blank';
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} ${task}` });
    await waitForQuiescent(TEST_UID, cid);
    const question = (await api.readMessages(TEST_UID, cid)).find(row => row.form)!;
    for (const values of [{}, { task: '   ' }]) {
      expect(await api.markFormSubmittedAndDispatch({ userId: TEST_UID, cid, msgId: question.id,
        formId: question.form!.form_id, values })).toMatchObject({ ok: false });
    }
    expect((await api.readMessages(TEST_UID, cid)).find(row => row.id === question.id)?.form?.submitted).toBe(false);
    expect(cliRunMock.calls).toHaveLength(0);
    await submit(cid, { task: 'Use the confirmed outline.' });
    expect(cliRunMock.calls).toHaveLength(1);
  });

  it.each(['uncommitted', 'changed-after-commit'] as const)(
    'does not treat an unverified submission tag as a confirmed Task answer (%s)', async mode => {
      const { bus, api } = await setup();
      const cid = 'cid-required-task-uncommitted';
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} ${task}` });
      await waitForQuiescent(TEST_UID, cid);
      const question = (await api.readMessages(TEST_UID, cid)).find(row => row.form)!;
      if (mode === 'changed-after-commit') {
        expect(await api.markFormSubmittedAndDispatch({ userId: TEST_UID, cid, msgId: question.id,
          formId: question.form!.form_id, values: { task: 'The saved answer.' } })).toMatchObject({ ok: true });
      }
      const { encodeSubmission } = await import('../../../../src/main/features/group_chat/router');
      await api.send({ userId: TEST_UID, cid, text: encodeSubmission(question.form!, { task: 'Uncommitted text' }),
        entry_point: 'form_submission' });
      await waitForQuiescent(TEST_UID, cid);
      expect(cliRunMock.calls).toHaveLength(0);
      const stored = (await api.readMessages(TEST_UID, cid)).find(row => row.id === question.id)?.form;
      expect(stored?.submitted).toBe(mode === 'changed-after-commit');
      if (mode === 'changed-after-commit') expect(stored?.values).toEqual({ task: 'The saved answer.' });
    },
  );

  it('carries committed answers across successive forms for the same task', async () => {
    const { bus, api, agents, agentFile } = await setup();
    const cid = 'cid-required-task-successive';
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} ${task}` });
    await waitForQuiescent(TEST_UID, cid);
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.inputs.push({ id: 'scope', label: 'Scope', type: 'text', required: true });
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    agents.invalidateAgentListCache();
    await submit(cid, { task: 'Use the confirmed outline.' });
    expect(cliRunMock.calls).toHaveLength(0);
    const next = (await api.readMessages(TEST_UID, cid)).filter(row => row.form && !row.form.submitted).at(-1)!;
    expect(next.form?.fields.map(field => field.id)).toEqual(['scope']);
    await submit(cid, { scope: 'Only the opening paragraph.' });
    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].prompt).toContain(task);
    expect(cliRunMock.calls[0].prompt).toContain('- task: Use the confirmed outline.');
    expect(cliRunMock.calls[0].prompt).toContain('- scope: Only the opening paragraph.');
  });

  it('resumes a Commander dispatch with the original assignment after Task is submitted', async () => {
    const { bus } = await setup();
    const cid = 'cid-required-task-commander';
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text:
      `CLI_STEER_DISPATCH_TEST:${Buffer.from(JSON.stringify({ task, tool: 'dispatch_to' })).toString('base64')}` });
    await waitForQuiescent(TEST_UID, cid);
    expect(cliRunMock.calls).toHaveLength(0);
    expect(streamProbe.dispatchResults.some(result => result.includes('<blocked-on-form'))).toBe(true);
    await submit(cid, { task: 'Use the confirmed outline.' });
    expect(cliRunMock.calls).toHaveLength(1);
    expect(cliRunMock.calls[0].prompt).toContain(task);
    expect(cliRunMock.calls[0].prompt).toContain('- task: Use the confirmed outline.');
  });
});
