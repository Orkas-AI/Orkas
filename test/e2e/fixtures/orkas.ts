import { createHash, randomInt, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import type { Duplex } from 'node:stream';
import AdmZip from 'adm-zip';
import { estimateTextTokens } from '../../../src/core-agent/src/agent/session';
import { closeElectronFixture, requestElectronQuit } from './electron-cleanup';
import { ownFixtureServer } from './server-cleanup';
import { expectedBrowserDenialIndices, expectedResourceDenialIndex, invokeFailureReceipt, navigationFailureReceipt, contextOverflowReceipt, analyzeWebAppLogs,
  type BrowserDenialObservation, type RecoveredRendererRange } from './web-app-log-analysis';
import {
  _electron as electron,
  expect,
  test as base,
  type ElectronApplication,
  type Page,
  type TestInfo,
} from '@playwright/test';

const PC_ROOT = path.resolve(__dirname, '../../..');
// Shared E2E scenarios address this local registry identity directly. The
// value is a fixture UID; it does not create an official account or session.
const LOCAL_USER_ID = 'account-e2e';
const { collectLogFiles } = require('./electron-log-files.cjs') as { collectLogFiles: (root: string) => string };
/** One read per round lets the runtime compact before admitting more evidence;
 * parallel read-budget rejection is covered by the owning deterministic cases. */
const CONTEXT_SOURCE_READS_PER_ROUND = 1;

type OrkasOptions = {
  /** Opt in only for journeys that require an activatable native owner. */
  nativeWindowVisible?: boolean;
  /** Exercise native capture on machines/evaluators without GPU compositing. */
  softwareRendering?: boolean;
  captureRendererErrorWindows?: boolean;
  traceDomSnapshots?: boolean;
  /** Keep storage-location probes isolated while allowing a non-temporary parent. */
  rootParent?: string;
  configuredModel?: boolean;
  setDefaultViewport?: boolean;
  modelStub?: boolean;
  marketplaceStub?: boolean;
  cliStub?: boolean;
  voiceStub?: boolean;
  metacognitionEnabled?: boolean;
  enableSystemProxy?: boolean;
  projectRecapTabEnabled?: boolean;
  /** Language persisted before launch. `null` deliberately leaves the
   * preference absent so boot must detect Electron's system locale. */
  seedLanguage?: 'en' | 'zh' | 'ja' | 'pt' | null;
  /** Process-local system language override for deterministic first-boot E2E. */
  appLocale?: string;
};

export type CliStubInvocation = {
  cli: 'opencode' | 'hermes' | 'codex' | 'claude';
  args: string[];
  prompt: string;
  resumeSessionId: string | null;
  sessionId: string;
  cwd?: string;
  pwd?: string | null;
  model?: string;
  effort?: string;
  toolExecuted?: boolean;
  questionAnswers?: Record<string, unknown>;
  steers?: Array<{ id: string | null; text: string; localImages: string[] }>;
};

export type CliStubState = {
  nextSession: number;
  attempts: Record<string, number>;
  toolExecutions: number;
  invocations: CliStubInvocation[];
  modelListCalls: number;
  modelListResponses: number;
  codexResumeHangs?: number;
  codexHoldThreadStart?: boolean;
  codexThreadRequests?: Array<{ method: string; pid: number }>;
  hermesFault?: 'version_unknown' | 'initialize_exit';
  hermesInitializations?: number;
};

type ModelStubMode = 'success' | 'refusal' | 'http-error' | 'auth-error' | 'primary-context-small' | 'model-not-open' | 'custom-model-missing' | 'slow' | 'very-slow' | 'controlled-slow' | 'truncated';
export type ScriptedModelReply = {
  calls?: Array<{ callId: string; name: string; args: Record<string, unknown> }>;
  text?: string;
  /** Close after the text chunk without sending a terminal event. */
  truncated?: boolean;
  /** Test-owned arrival barrier; cancelled sockets must never receive a late reply. */
  waitFor?: Promise<void>;
};
type VoiceStubMode = 'success' | 'blocked-open';
const VOICE_API_KEY = 'orkas-e2e-voice-api-key-xxxxxxxx';
const VOICE_TICKET = 'E'.repeat(43);

type SystemIdleState = 'active' | 'idle' | 'locked' | 'unknown';
type AgentFanoutTarget = {
  agentId: string;
  task: string;
  finalText: string;
};
type ModelToolScenario =
  | {
    kind: 'chat-commentary';
    reads: Array<{ path: string; commentary: string }>;
    finalText: string;
  }
  | { kind: 'connector'; connectorId: string }
  | { kind: 'agent-authoring'; finalText: string }
  | { kind: 'saved-tasks'; next: number; finalText: string }
  | {
    kind: 'create-pdf';
    sourceType: 'markdown' | 'html';
    content: string;
    outputPath: string;
    finalText: string;
    issued: boolean;
    toolLoadRequested: boolean;
  }
  | {
    kind: 'bash-sequence';
    commands: string[];
    finalText: string;
    nextCommandIndex: number;
    toolLoadRequested: boolean;
  }
  | {
    kind: 'produced-file-cleanup';
    filePath: string;
    content: string;
    deleteCommand: string;
    finalText: string;
    bashArgumentDelayMs: number;
    writeIssued: boolean;
    bashIssued: boolean;
    writeToolLoadRequested: boolean;
    bashToolLoadRequested: boolean;
  }
  | {
    kind: 'interactive-cli';
    command: string;
    purpose: string;
    invalidStartFirst: boolean;
    invalidStartIssued: boolean;
    staleSelector: boolean;
    issued: boolean;
    toolLoadRequested: boolean;
  }
  | {
    kind: 'write-file';
    filePath: string;
    content: string;
    finalText: string;
    toolArgumentDelayMs?: number;
    writeIssued: boolean;
    toolLoadRequested: boolean;
  }
  | {
    kind: 'generate-speech';
    text: string;
    outputPath: string;
    finalText: string;
    issued: boolean;
    toolLoadRequested: boolean;
  }
  | {
    kind: 'agent-handoff';
    agentId: string;
    task: string;
    finalText: string;
    commanderNarration?: string;
    holdAgentReply?: boolean;
  }
  | {
    kind: 'interactive-agent-resume';
    agentId: string;
    task: string;
    resume: string;
    formText: string;
    handbackText: string;
    commanderFinalText: string;
  }
  | {
    kind: 'agent-handoff-retry';
    agentId: string;
    task: string;
    recoveryText: string;
    recoveryEnabled: boolean;
  }
  | {
    kind: 'agent-fanout';
    targets: AgentFanoutTarget[];
    commanderFinalText: string;
  }
  | {
    kind: 'commander-segments';
    narration: string;
    agentId: string;
    task: string;
    agentFinalText: string;
    synthesis: string;
    synthesisUnavailable?: boolean;
  }
  | {
    kind: 'project-history';
    query: string;
    sourceCid: string;
    finalText: string;
  }
  | {
    kind: 'project-instructions';
    edit: { old_text?: string; new_text: string };
    finalText: string;
    beforeTool?: Promise<void>;
  }
  | {
    kind: 'knowledge-base';
    query: string;
    filePath: string;
    expectedFact: string;
    finalText: string;
    nextAction: 'search' | 'read' | 'final';
    toolLoadRequested: boolean;
  }
  | {
    kind: 'context-compaction';
    sources: Array<{ path: string; fact: string; charEnd: number }>;
    nextSourceIndex: number;
    finalText: string;
    stallCompaction: boolean;
  };

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;

export function writeNodeExecutable(directory: string, name: string, source: string, versionInScript = false): string {
  mkdirSync(directory, { recursive: true });
  const scriptName = `${name}.js`;
  writeFileSync(path.join(directory, scriptName), source, 'utf8');
  if (process.platform === 'win32') {
    const launcher = path.join(directory, `${name}.cmd`);
    const powershellLauncher = path.join(directory, `${name}.ps1`);
    const safeNode = TEST_NODE.replace(/'/g, "''");
    writeFileSync(launcher, [
      '@echo off',
      `"${TEST_NODE}" "%~dp0${scriptName}" %*`,
      '',
    ].join('\r\n'), 'utf8');
    writeFileSync(powershellLauncher, [
      '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
      `& '${safeNode}' "$basedir/${scriptName}" $args`,
      'exit $LASTEXITCODE',
      '',
    ].join('\r\n'), 'utf8');
    return launcher;
  }
  const launcher = path.join(directory, name);
  const safeNode = TEST_NODE.replace(/'/g, `'\\''`);
  writeFileSync(launcher, [
    '#!/bin/sh',
    ...(!versionInScript ? [
      'case "$1" in',
      "  --version|version) printf '%s\\n' '99.0.0'; exit 0 ;;",
      'esac',
    ] : []),
    `exec '${safeNode}' "$(dirname "$0")/${scriptName}" "$@"`,
    '',
  ].join('\n'), 'utf8');
  chmodSync(launcher, 0o755);
  return launcher;
}

function fakeOpenCodeSource(): string {
  return String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version') || args[0] === 'version') {
  process.stdout.write('99.0.0\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write('openai/gpt-e2e\n');
  process.exit(0);
}
if (args[0] === 'run' && args.includes('--help')) {
  let helpFault = false;
  try { helpFault = JSON.parse(fs.readFileSync(process.env.ORKAS_E2E_CLI_STATE, 'utf8')).opencodeHelpFault === true; } catch {}
  if (helpFault) {
    process.stderr.write('deterministic OpenCode help failure\n');
    process.exit(1);
  }
  // 1.x run shape: the host directory flag follows this help.
  process.stdout.write('Usage: opencode run --model <id> --variant <name> --dir <path>\n');
  process.exit(0);
}
const statePath = process.env.ORKAS_E2E_CLI_STATE;
const blank = () => ({ nextSession: 0, attempts: {}, toolExecutions: 0, invocations: [] });
const readState = () => {
  try { return { ...blank(), ...JSON.parse(fs.readFileSync(statePath, 'utf8')) }; }
  catch { return blank(); }
};
const writeState = value => {
  const tmp = statePath + '.' + String(process.pid) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, statePath);
};
const state = readState();
const sessionIndex = args.indexOf('--session');
const resumeSessionId = sessionIndex >= 0 ? String(args[sessionIndex + 1] || '') : '';
// The OpenCode backend supplies the prompt on stdin, not as the final argv.
const prompt = fs.readFileSync(0, 'utf8');
let marker = 'default';
for (const candidate of [
  'E2E_CLI_ESTABLISH_SESSION',
  'E2E_CLI_RESUME_AFTER_RELAUNCH',
  'E2E_CLI_RESTART_STALE_BINDING',
  'E2E_CLI_SEND_NOW_ACTIVE',
  'E2E_CLI_SEND_NOW_FOLLOWUP',
  'E2E_CLI_CHECKPOINT_CRASH',
  'E2E_OPENCODE_CUSTOM_PROJECT_DIR',
  'E2E_OPENCODE_FAILED_FILE_EDIT',
]) {
  if (prompt.includes(candidate)) marker = candidate;
}
const attempt = Number(state.attempts[marker] || 0) + 1;
state.attempts[marker] = attempt;
let sessionId = resumeSessionId;
if (!sessionId) sessionId = 'opencode-e2e-' + String(++state.nextSession);
const invocation = {
  cli: 'opencode', args, prompt,
  resumeSessionId: resumeSessionId || null,
  sessionId,
  cwd: process.cwd(),
  pwd: process.env.PWD || null,
};
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');

if (marker === 'E2E_CLI_CHECKPOINT_CRASH') {
  state.invocations.push(invocation);
  writeState(state);
  if (resumeSessionId && prompt.includes('<task-retry mode="resume">')) {
    emit({ type: 'text', sessionID: sessionId, part: { text: 'E2E_CLI_CHECKPOINT_RESUMED' } });
  } else {
    emit({ type: 'step_start', sessionID: sessionId, part: { id: 'checkpoint-step' } });
    setInterval(() => {}, 250);
  }
} else if (marker === 'E2E_CLI_SEND_NOW_ACTIVE') {
  state.invocations.push(invocation);
  writeState(state);
  setTimeout(() => {
    emit({ type: 'text', sessionID: sessionId, part: { text: 'E2E_CLI_SEND_NOW_ACTIVE_OK' } });
  }, 4000);
} else if (marker === 'E2E_CLI_RESUME_AFTER_RELAUNCH' && attempt === 1) {
  invocation.toolExecuted = true;
  state.toolExecutions += 1;
  state.invocations.push(invocation);
  writeState(state);
  emit({ type: 'tool_use', sessionID: sessionId, part: { tool: 'exec_command', callID: 'e2e-tool-1', state: { status: 'running', input: { command: 'e2e-side-effect' } } } });
  emit({ type: 'tool_use', sessionID: sessionId, part: { tool: 'exec_command', callID: 'e2e-tool-1', state: { status: 'completed', output: 'side-effect-complete' } } });
  process.stderr.write('deterministic failure after tool execution\n');
  process.exitCode = 7;
} else if (marker === 'E2E_CLI_RESTART_STALE_BINDING' && attempt === 1) {
  state.invocations.push(invocation);
  writeState(state);
  process.stderr.write('deterministic failure before a new session is observed\n');
  process.exitCode = 7;
} else if (marker === 'E2E_OPENCODE_FAILED_FILE_EDIT') {
  state.invocations.push(invocation);
  writeState(state);
  fs.writeFileSync('new-report.txt', 'Report written before the task stopped.');
  const edit = (callID, filePath, state) => emit({
    type: 'tool_use', sessionID: sessionId,
    part: { tool: 'edit', callID, state: { input: { filePath }, ...state } },
  });
  edit('e2e-new-report', 'new-report.txt', { status: 'completed', output: 'Saved the report' });
  edit('e2e-failed-revision', 'new-report.txt', { status: 'error', error: 'Revision failed' });
  edit('e2e-failed-edit', 'existing-report.txt', { status: 'error', error: 'Edit failed' });
  emit({ type: 'error', sessionID: sessionId, error: { message: 'The CLI could not continue the task.' } });
} else if (marker === 'E2E_OPENCODE_CUSTOM_PROJECT_DIR') {
  state.invocations.push(invocation);
  writeState(state);
  fs.writeFileSync('snake.html', '<main>deterministic snake</main>');
  for (let index = 0; index < 4; index += 1) {
    emit({ type: 'step_start', sessionID: sessionId, part: { id: 'step-' + index } });
  }
  emit({
    type: 'tool_use', sessionID: sessionId,
    part: {
      tool: 'bash', callID: 'e2e-result-command',
      state: {
        status: 'completed',
        input: { command: 'head -60 ' + process.cwd().replace(/ /g, '\\ ') + '/CLAUDE.md' },
        output: 'deterministic command output',
        time: { start: 100, end: 105 },
      },
    },
  });
  emit({
    type: 'tool_use', sessionID: sessionId,
    part: {
      tool: 'write', callID: 'e2e-result-write',
      state: {
        status: 'completed',
        input: {
          filePath: process.cwd() + '/snake.html',
          content: '<main>private event body</main>',
        },
        output: 'created snake.html',
        time: { start: 200, end: 225 },
      },
    },
  });
  emit({ type: 'text', sessionID: sessionId, part: { text: 'E2E_CLI_DEFAULT_OK' } });
} else {
  state.invocations.push(invocation);
  writeState(state);
  let text = 'E2E_CLI_DEFAULT_OK';
  if (marker === 'E2E_CLI_RESUME_AFTER_RELAUNCH') text = 'E2E_CLI_RESUMED_WITHOUT_DUPLICATE_TOOL';
  if (marker === 'E2E_CLI_RESTART_STALE_BINDING') text = 'E2E_CLI_FRESH_RESTART_OK';
  if (marker === 'E2E_CLI_ESTABLISH_SESSION') text = 'E2E_CLI_SESSION_ESTABLISHED';
  if (marker === 'E2E_CLI_SEND_NOW_FOLLOWUP') text = 'E2E_CLI_SEND_NOW_FOLLOWUP_OK';
  emit({ type: 'text', sessionID: sessionId, part: { text } });
}
`;
}

function fakeHermesSource(): string {
  return String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
const statePath = process.env.ORKAS_E2E_CLI_STATE;
const blank = () => ({ nextSession: 0, attempts: {}, toolExecutions: 0, invocations: [] });
const readState = () => {
  try { return { ...blank(), ...JSON.parse(fs.readFileSync(statePath, 'utf8')) }; }
  catch { return blank(); }
};
if (args.includes('--version') || args[0] === 'version') {
  process.stdout.write(readState().hermesFault === 'version_unknown'
    ? 'Hermes Agent (version unavailable)\n' : 'Hermes Agent v99.0.0\n');
  process.exit(0);
}
const writeState = state => {
  const tmp = statePath + '.' + String(process.pid) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
};
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let sessionId = '';
let initializationFailed = false;
const input = readline.createInterface({ input: process.stdin });
input.on('line', line => {
  if (initializationFailed) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === 1) {
    const state = readState();
    state.hermesInitializations = (state.hermesInitializations || 0) + 1;
    writeState(state);
    if (state.hermesFault === 'initialize_exit') {
      initializationFailed = true;
      // A real CLI says why it cannot start; wait for the write before exiting.
      process.stderr.write('Error: no inference provider configured. Run hermes setup, then try again.\n', () => process.exit(1));
      return;
    }
    send({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
    return;
  }
  if (message.id === 2) {
    const state = readState();
    sessionId = 'hermes-e2e-' + String(++state.nextSession);
    writeState(state);
    send({ jsonrpc: '2.0', id: 2, result: { sessionId } });
    return;
  }
  if (message.id === 100) {
    const prompt = String(message.params?.prompt?.[0]?.text || '');
    const state = readState();
    state.invocations.push({
      cli: 'hermes', args, prompt, resumeSessionId: null, sessionId,
    });
    writeState(state);
    let text = 'E2E_HERMES_FIRST_OK';
    if (prompt.includes('E2E_HERMES_CONTINUE') && prompt.includes('E2E_HERMES_PRIOR_FACT')) {
      text = 'E2E_HERMES_HISTORY_BRIDGED';
    } else if (prompt.includes('E2E_HERMES_CONTINUE')) {
      text = 'E2E_HERMES_HISTORY_MISSING';
    } else if (prompt.includes('E2E_HERMES_LIMITS_CURRENT_TASK')) {
      text = 'E2E_HERMES_LIMITS_OK';
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    } });
    send({ jsonrpc: '2.0', id: 100, result: { stopReason: 'end_turn' } });
  }
});
`;
}

function fakeClaudeSource(): string {
  return String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version') || args[0] === 'version') {
  process.stdout.write('2.1.148 (Claude Code)\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('Usage: claude --bare --model <model> --effort <level>\n');
  process.exit(0);
}
const statePath = process.env.ORKAS_E2E_CLI_STATE;
const blank = () => ({
  nextSession: 0, attempts: {}, toolExecutions: 0, invocations: [],
  modelListCalls: 0, modelListResponses: 0,
});
const readState = () => {
  try { return { ...blank(), ...JSON.parse(fs.readFileSync(statePath, 'utf8')) }; }
  catch { return blank(); }
};
const writeState = state => {
  const tmp = statePath + '.' + String(process.pid) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
};
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const argValue = name => {
  const index = args.indexOf(name);
  return index >= 0 ? String(args[index + 1] || '') : '';
};
const requestedModel = argValue('--model');
const effort = argValue('--effort');
const resumeSessionId = argValue('--resume');
const concreteModels = {
  sonnet: 'claude-sonnet-4-6',
  opus: 'claude-opus-4-6',
  haiku: 'claude-haiku-4-5',
};
const concreteModel = concreteModels[requestedModel] || requestedModel || 'claude-sonnet-4-6';
const input = readline.createInterface({ input: process.stdin });
let handled = false;
let questionInvocation = -1;
input.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type === 'control_response' && message.response?.request_id === 'native-question' && questionInvocation >= 0) {
    const state = readState();
    state.invocations[questionInvocation].questionAnswers = message.response.response.updatedInput?.answers;
    writeState(state);
    send({ type: 'result', subtype: 'success', result: 'E2E_CLI_QUESTION_CONTINUED' });
    return;
  }
  if (handled) return;
  if (message.type === 'control_request' && message.request?.subtype === 'list_models') {
    send({ type: 'control_response', response: {
      subtype: 'success',
      request_id: message.request_id,
      response: { models: [
        { value: 'default', resolvedModel: concreteModels.sonnet, displayName: 'Default (recommended)' },
        {
          value: 'sonnet', resolvedModel: concreteModels.sonnet, displayName: 'Sonnet',
          supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'opus', resolvedModel: concreteModels.opus, displayName: 'Opus',
          supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        { value: 'haiku', resolvedModel: concreteModels.haiku, displayName: 'Haiku' },
      ] },
    } });
    return;
  }
  if (message.type !== 'user') return;
  handled = true;
  const prompt = String(message.message?.content?.[0]?.text || '');
  const state = readState();
  const sessionId = resumeSessionId || 'claude-e2e-' + String(++state.nextSession);
  state.invocations.push({
    cli: 'claude', args, prompt,
    resumeSessionId: resumeSessionId || null,
    sessionId,
    model: requestedModel || undefined,
    effort: effort || undefined,
  });
  writeState(state);
  send({ type: 'system', subtype: 'init', session_id: sessionId });
  if (prompt.includes('E2E_CLI_CHECKPOINT_CRASH')) {
    if (resumeSessionId && prompt.includes('<task-retry mode="resume">')) {
      send({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text: 'E2E_CLI_CHECKPOINT_RESUMED' }] } });
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: 'E2E_CLI_CHECKPOINT_RESUMED' });
    }
    return;
  }
  if (prompt.includes('E2E_CLAUDE_STREAM_BODY')) {
    const id = 'claude-stream-body';
    const partial = event => send({ type: 'stream_event', event });
    partial({ type: 'message_start', message: { id } });
    partial({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Fixture reasoning.' } });
    send({ type: 'assistant', message: { id, content: [{ type: 'thinking', thinking: 'Fixture reasoning.' }] } });
    partial({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    partial({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '## Report\n\nFirst paragraph.' } });
    let stage = 0;
    const timer = setInterval(() => {
      let released = 0;
      try { released = Number(fs.readFileSync(statePath + '.claude-stream-stage', 'utf8')); } catch {}
      if (stage < 1 && released >= 1) {
        stage = 1;
        partial({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '\n\nSecond paragraph.' } });
      }
      if (stage < 2 && released >= 2) {
        stage = 2;
        clearInterval(timer);
        const text = '## Report\n\nFirst paragraph.\n\nSecond paragraph.';
        partial({ type: 'content_block_stop', index: 1 });
        send({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });
        send({ type: 'result', subtype: 'success', result: text });
      }
    }, 25);
    return;
  }
  if (prompt.includes('E2E_CLI_NATIVE_QUESTION')) {
    questionInvocation = state.invocations.length - 1;
    send({ type: 'control_request', request_id: 'native-question', request: {
      subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'native-question-tool',
      input: { questions: [{ question: 'Which scope?', header: 'Scope', options: [{ label: 'Current' }, { label: 'All' }] }] },
    } });
    return;
  }
  send({
    type: 'assistant', session_id: sessionId,
    message: {
      model: concreteModel,
      usage: { input_tokens: 12, output_tokens: 8 },
      content: [{ type: 'text', text: 'E2E_CLAUDE_MODEL_RESOLVED' }],
    },
  });
  send({
    type: 'result', subtype: 'success', session_id: sessionId,
    result: 'E2E_CLAUDE_MODEL_RESOLVED',
    usage: { input_tokens: 12, output_tokens: 8 },
    message: { model: concreteModel },
  });
});
`;
}

function fakeCodexSource(): string {
  return String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version') || args[0] === 'version') {
  process.stdout.write('codex-cli 99.0.0\n');
  process.exit(0);
}
const statePath = process.env.ORKAS_E2E_CLI_STATE;
const blank = () => ({
  nextSession: 0, attempts: {}, toolExecutions: 0, invocations: [],
  modelListCalls: 0, modelListResponses: 0,
});
const readState = () => {
  try { return { ...blank(), ...JSON.parse(fs.readFileSync(statePath, 'utf8')) }; }
  catch { return blank(); }
};
const writeState = state => {
  const tmp = statePath + '.' + String(process.pid) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
};
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let threadId = '';
let turnId = '';
let invocationIndex = -1;
let resumedThreadId = '';
const finish = text => {
  send({ method: 'item/started', params: {
    threadId, turnId,
    item: { id: 'answer-steer', type: 'agentMessage', phase: 'final_answer' },
  } });
  send({ method: 'item/agentMessage/delta', params: {
    threadId, turnId, itemId: 'answer-steer', delta: text,
  } });
  send({ method: 'item/completed', params: {
    threadId, turnId,
    item: { id: 'answer-steer', type: 'agentMessage', phase: 'final_answer', text },
  } });
  send({ method: 'turn/completed', params: {
    threadId, turn: { id: turnId, status: 'completed' },
  } });
};
const input = readline.createInterface({ input: process.stdin });
input.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'orkas-e2e-codex' } });
    return;
  }
  if (message.method === 'account/read') {
    send({ id: message.id, result: { account: { type: 'chatgpt' } } });
    return;
  }
  if (message.method === 'config/read') {
    send({ id: message.id, result: { config: { model: 'gpt-e2e-default', model_reasoning_effort: 'low' } } });
    return;
  }
  if (message.method === 'model/list') {
    const state = readState();
    state.modelListCalls += 1;
    writeState(state);
    const data = state.modelListCalls === 3 ? [] : [
        {
          id: 'gpt-e2e-default',
          model: 'gpt-e2e-default',
          displayName: 'GPT E2E Default',
          isDefault: true,
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'Fast' },
            { reasoningEffort: 'high', description: 'Deep' },
          ],
        },
        {
          id: 'gpt-e2e-deep',
          model: 'gpt-e2e-deep',
          displayName: 'GPT E2E Deep',
          isDefault: false,
          defaultReasoningEffort: 'high',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'Fast' },
            { reasoningEffort: 'high', description: 'Deep' },
          ],
        },
      ];
    if (state.modelListCalls >= 2 && state.modelListCalls !== 3) {
      data.push({
        id: 'gpt-e2e-fresh',
        model: 'gpt-e2e-fresh',
        displayName: 'GPT E2E Fresh',
        isDefault: false,
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast' },
          { reasoningEffort: 'high', description: 'Deep' },
        ],
      });
    }
    const respond = () => {
      const latest = readState();
      latest.modelListResponses += 1;
      writeState(latest);
      send({ id: message.id, result: { data, nextCursor: null } });
    };
    if (state.modelListCalls === 2) setTimeout(respond, 5000);
    else respond();
    return;
  }
  if (message.method === 'thread/start' || message.method === 'thread/resume') {
    const state = readState();
    state.codexThreadRequests = state.codexThreadRequests || [];
    state.codexThreadRequests.push({ method: message.method, pid: process.pid });
    if (message.method === 'thread/resume' && state.codexResumeHangs > 0) {
      state.codexResumeHangs -= 1;
      writeState(state);
      return;
    }
    resumedThreadId = message.method === 'thread/resume'
      ? String(message.params?.threadId || '')
      : '';
    threadId = resumedThreadId || 'codex-e2e-' + String(++state.nextSession);
    writeState(state);
    const respond = () => {
      if (message.method === 'thread/start' && readState().codexHoldThreadStart) {
        setTimeout(respond, 25);
        return;
      }
      send({ id: message.id, result: { threadId } });
    };
    respond();
    return;
  }
  if (message.method === 'turn/start') {
    turnId = 'turn-e2e-1';
    const prompt = String(message.params?.input?.find(part => part.type === 'text')?.text || '');
    const state = readState();
    invocationIndex = state.invocations.length;
    state.invocations.push({
      cli: 'codex', args, prompt,
      resumeSessionId: resumedThreadId || null,
      sessionId: threadId,
      model: message.params?.model,
      effort: message.params?.effort,
      steers: [],
    });
    writeState(state);
    send({ id: message.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: {
      threadId, turn: { id: turnId, status: 'inProgress' },
    } });
    if (prompt.trimEnd().endsWith('E2E_CODEX_READ_SHARED_ATTACHMENT') || prompt.includes('E2E_CODEX_READ_DELEGATED_SHARED_ATTACHMENT')) {
      const attachment = prompt.split('\n').find(line => line.startsWith('- ') && line.endsWith('cli-supplier-rates.txt'));
      let contents = 'E2E_SHARED_ATTACHMENT_UNAVAILABLE';
      try { if (attachment) contents = fs.readFileSync(attachment.slice(2), 'utf8'); } catch {}
      finish(contents);
      return;
    }
    // A cancelled turn can appear in canonical recovery history. Only the
    // current synthetic task selects the post-Stop response; old hang/question
    // markers must not make this fresh request hang again.
    if (prompt.trimEnd().endsWith('E2E_CODEX_AFTER_STOP')) {
      finish('E2E_CODEX_DEFAULT_OK');
      return;
    }
    if (prompt.includes('E2E_CLI_NATIVE_QUESTION')) {
      send({ id: 'native-question', method: 'item/tool/requestUserInput', params: {
        threadId, turnId, itemId: 'native-question', isBlocking: true,
        questions: [{ id: 'scope', question: 'Which scope?', header: 'Scope', options: [{ label: 'Current' }, { label: 'All' }] }],
      } });
      return;
    }
    if (prompt.includes('E2E_CODEX_ASYNC_QUESTION')) {
      send({ method: 'item/completed', params: { threadId, turnId, item: {
        id: 'async-question', type: 'agentMessage', delivery: 'async', text: 'Which scope?',
        questions: [{ title: 'Which scope?', options: ['Current', 'All'] }],
      } } });
    }
    if (prompt.includes('E2E_CODEX_CRASH_PROCESS')) {
      if (resumedThreadId && prompt.includes('<task-retry mode="resume">')) {
        finish('E2E_CODEX_CRASH_RESUMED');
        return;
      }
      const state = readState();
      state.toolExecutions += 1;
      writeState(state);
      const item = { id: 'crash-tool', type: 'commandExecution', command: 'fixture-check' };
      send({ method: 'item/started', params: { threadId, turnId, item } });
      send({ method: 'item/completed', params: { threadId, turnId, item: {
        ...item, status: 'completed', aggregatedOutput: 'DURABLE_CRASH_RECEIPT', exitCode: 0, durationMs: 25,
      } } });
      return;
    }
    if (!prompt.includes('E2E_CODEX_SEND_NOW_ACTIVE')) finish('E2E_CODEX_DEFAULT_OK');
    return;
  }
  if (message.id === 'native-question' && message.result) {
    const state = readState();
    state.invocations[invocationIndex].questionAnswers = message.result.answers;
    writeState(state);
    finish('E2E_CLI_QUESTION_CONTINUED');
    return;
  }
  if (message.method === 'turn/steer') {
    const state = readState();
    const richInput = Array.isArray(message.params?.input) ? message.params.input : [];
    const text = richInput.filter(part => part.type === 'text').map(part => String(part.text || '')).join('\n');
    const localImages = richInput.filter(part => part.type === 'localImage').map(part => String(part.path || ''));
    const invocation = state.invocations[invocationIndex];
    if (invocation) {
      invocation.steers.push({
        id: message.params?.clientUserMessageId || null,
        text,
        localImages,
      });
    }
    writeState(state);
    send({ id: message.id, result: { turnId } });
    finish(text.includes('E2E_CODEX_SEND_NOW_UPDATE')
      ? 'E2E_CODEX_STEER_APPLIED'
      : 'E2E_CODEX_STEER_MISSING');
  }
});
`;
}
function seedUserWorkspace(workspaceRoot: string, userId: string, seedLanguage: OrkasOptions['seedLanguage'] = 'en'): void {
  writeJson(path.join(workspaceRoot, userId, 'cloud', 'config', 'preferences.json'), {
    ...(seedLanguage ? { language: seedLanguage } : {}), task_notifications_enabled: true,
    metacognition_enabled: false, global_skill_roots_enabled: false,
  });
}

function seedWorkspace(workspaceRoot: string, seedLanguage: OrkasOptions['seedLanguage'] = 'en'): void {
  const userId = LOCAL_USER_ID;
  writeJson(path.join(workspaceRoot, 'open-users.json'), {
    open_current_user_id: userId,
    users: [{ user_id: userId, created_at: '2026-01-01T00:00:00.000Z' }],
  });
  seedUserWorkspace(workspaceRoot, userId, seedLanguage);
}


/** First line of the D29 dispatch-planner prompt (PC/src/main/prompts/dispatch_planner.md). */
const DISPATCH_PLANNER_MARKERS = [
  'You split one user message from a group chat into tasks',
  'You split one user message from a shared task chat into tasks',
];

/** Concatenated text of every message in a chat-completions request. */
function requestPromptText(requestBody: Record<string, unknown>): string {
  const messages = Array.isArray(requestBody.messages) ? requestBody.messages : [];
  return messages.map((message) => {
    const content = (message as { content?: unknown })?.content;
    if (typeof content === 'string') return content;
    return Array.isArray(content)
      ? content.map((part) => String((part as { text?: unknown })?.text ?? '')).join('')
      : '';
  }).join('\n');
}

/** Deterministic stand-in for the D29 dispatch planner: every mentioned actor
 * gets the whole message as its part, in mention order, each waiting for the
 * previous one. Tests that need another split queue it explicitly. */
function defaultE2eDispatchPlan(prompt: string): string {
  const keys = prompt.split('\n')
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((row) => row && typeof row.key === 'string' && row.mentioned === true)
    .map((row) => String(row.key));
  const message = (/<user-message>\n([\s\S]*?)\n<\/user-message>/.exec(prompt)?.[1] || '').trim() || 'do your part';
  return JSON.stringify({
    tasks: keys.map((key, i) => ({ key: `t${i + 1}`, assignee: key, part: message, after: i ? [`t${i}`] : [] })),
    references: [],
    question: null,
  });
}

export const E2E_MODEL_CONTEXT_WINDOW = 64_000;
export const E2E_MODEL_MAX_OUTPUT_TOKENS = 8_192;

export class OrkasTestApp {
  readonly root: string;
  readonly workspaceRoot: string;
  readonly userWorkspaceRoot: string;
  readonly userDataRoot: string;
  readonly authRoot: string;
  readonly configuredModel: boolean;
  readonly setDefaultViewport: boolean;
  readonly modelStub: boolean;
  readonly marketplaceStub: boolean;
  readonly cliStub: boolean;
  readonly voiceStub: boolean;
  readonly metacognitionEnabled: boolean;
  readonly enableSystemProxy: boolean;
  readonly appLocale: string;
  readonly cliStatePath: string;
  readonly fakeOpenCodePath: string | null;
  readonly fakeHermesPath: string | null;
  readonly fakeCodexPath: string | null;
  readonly fakeClaudePath: string | null;
  readonly modelRequests: Array<Record<string, unknown>> = [];
  readonly marketplaceRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
  readonly apiRequests: Array<{ method: string; path: string; channel: string }> = [];
  readonly apiResponses: Array<{ method: string; path: string; status: number }> = [];
  private expectedApiFailures: Array<{ method: string; path: string; status: number }> = [];
  expectApiFailure(method: string, route: string, status: number): void {
    this.expectedApiFailures.push({ method, path: route, status });
  }
  compactionRequestAborts = 0;

  electronApp: ElectronApplication | null = null;
  page: Page | null = null;
  async openPreview(action: () => Promise<unknown>): Promise<Page> {
    if (!this.electronApp) throw new Error('Electron is unavailable');
    const opened = this.electronApp.waitForEvent('window');
    await action();
    const preview = await opened;
    await preview.waitForLoadState('domcontentloaded');
    return preview;
  }
  async closePreview(preview: Page): Promise<void> {
    if (!this.electronApp) throw new Error('Electron is unavailable');
    const native = await this.electronApp.browserWindow(preview);
    await native.evaluate(win => win.close());
    await expect.poll(() => preview.isClosed()).toBe(true);
  }
  lastLaunchReadyMs: number | null = null;

  private apiServer: Server | null = null;
  private disposeApiServer: (() => Promise<void>) | null = null;
  private apiBaseUrl = 'http://127.0.0.1:9/api';
  private modelStubMode: ModelStubMode = 'success';
  private voiceStubMode: VoiceStubMode = 'success';
  private readonly voiceSockets = new Set<Duplex>();
  readonly voiceSessionRequests: Array<{ method: string; path: string; authorized: boolean; body: string }> = [];
  private readonly modelTimers = new Set<ReturnType<typeof setTimeout>>();
  private controlledModelStream: {
    chunkReady: Promise<void>;
    finishReady: Promise<void>;
    releaseChunk: () => void;
    releaseFinish: () => void;
  } | null = null;
  private readonly testInfo: TestInfo;
  private readonly diagnostics: string[] = [];
  private readonly expectedInvokeFailures: RecoveredRendererRange[] = [];
  private readonly expectedRendererFailures = new Map<number, string>();
  private readonly rendererPageErrors: Array<{ diagnosticIndex: number; detail: string }> = [];
  private readonly rendererErrors: Array<{ diagnosticIndex: number; type: string; windowId: Promise<number | null>; surface: Page; url?: string; detail?: string }> = [];
  private readonly recoveredRendererErrors = new Set<number>();
  private readonly resourceDenials = new Map<number, string>();
  private readonly browserDenials = new Map<number, string>();
  private readonly tracePaths: string[] = [];
  private traceNumber = 0;
  private traceStopTimeoutMs?: number;
  private readonly appClosePromises = new WeakMap<ElectronApplication, Promise<void>>();
  private readonly appTraceStops = new WeakMap<ElectronApplication, Promise<void>>();
  private readonly nativeShutdownProcesses = new WeakMap<ElectronApplication, ChildProcess>();
  private readonly appProcesses = new WeakMap<ElectronApplication, ReturnType<ElectronApplication['process']>>();
  private activeUserId: string;
  private readonly configuredModelSeededUsers = new Set<string>();
  private modelToolScenario: ModelToolScenario | null = null;
  private modelRequestScript: ((request: Record<string, unknown>, tools: ReadonlySet<string>) => ScriptedModelReply | undefined) | null = null;
  private modelToolScenarioRequestStart = 0;
  private pendingAgentHandoffReply: (() => void) | null = null;
  private pendingCommentaryReply: (() => void) | null = null;
  commentaryStage = 0;
  private modelTextReplies: string[] = [];
  private dispatchPlanReplies: string[] = [];
  /** D29 dispatch-planner calls. Kept out of `modelRequests`, which counts
   * actor turns. */
  readonly dispatchPlannerRequests: Array<Record<string, unknown>> = [];
  /** Set by `holdDispatchPlan()`; `reply` is the parked planner answer. */
  private dispatchPlanHold: { reply: (() => void) | null } | null = null;
  private libraryImageDescriptionReplies: string[] = [];

  constructor(testInfo: TestInfo, private readonly options: OrkasOptions = {}) {
    this.testInfo = testInfo;
    this.configuredModel = options.configuredModel !== false;
    this.setDefaultViewport = options.setDefaultViewport !== false;
    this.modelStub = options.modelStub === true;
    this.marketplaceStub = options.marketplaceStub === true;
    this.cliStub = options.cliStub === true;
    this.voiceStub = options.voiceStub === true;
    this.metacognitionEnabled = options.metacognitionEnabled === true;
    this.enableSystemProxy = options.enableSystemProxy === true;
    this.appLocale = options.appLocale || '';
    this.root = mkdtempSync(path.join(options.rootParent ?? tmpdir(), 'orkas-e2e-'));
    this.workspaceRoot = path.join(this.root, 'workspace');
    this.userWorkspaceRoot = path.join(this.root, 'userWorkSpace');
    this.userDataRoot = path.join(this.root, 'electron-user-data');
    this.authRoot = path.join(this.root, 'core-agent-auth');
    this.activeUserId = LOCAL_USER_ID;
    this.cliStatePath = path.join(this.root, 'cli-stub-state.json');
    // Match the layout of npm-installed Windows CLI shims. The production
    // launcher deliberately applies a second metacharacter-escaping pass for
    // node_modules/.bin/*.cmd because those shims forward argv through `%*`.
    const cliBinRoot = path.join(this.root, 'cli-bin', 'node_modules', '.bin');
    this.fakeOpenCodePath = this.cliStub
      ? writeNodeExecutable(cliBinRoot, 'opencode-e2e', fakeOpenCodeSource())
      : null;
    this.fakeHermesPath = this.cliStub
      ? writeNodeExecutable(cliBinRoot, 'hermes-e2e', fakeHermesSource(), true)
      : null;
    this.fakeCodexPath = this.cliStub
      ? writeNodeExecutable(cliBinRoot, 'codex-e2e', fakeCodexSource())
      : null;
    this.fakeClaudePath = this.cliStub
      ? writeNodeExecutable(cliBinRoot, 'claude-e2e', fakeClaudeSource())
      : null;
    if (this.cliStub) {
      writeJson(this.cliStatePath, {
        nextSession: 0,
        attempts: {},
        toolExecutions: 0,
        invocations: [],
        modelListCalls: 0,
        modelListResponses: 0,
      } satisfies CliStubState);
    }
    seedWorkspace(this.workspaceRoot, options.seedLanguage);
    mkdirSync(this.userDataRoot, { recursive: true });
    mkdirSync(this.authRoot, { recursive: true });
    mkdirSync(this.userWorkspaceRoot, { recursive: true });
  }

  /** Fail before a settings-only journey can dispatch an external provider request. */
  async guardExternalFetches(): Promise<void> {
    if (!this.electronApp) throw new Error('Electron is unavailable');
    await this.electronApp.evaluate(() => {
      const state = globalThis as typeof globalThis & { __e2eExternalFetchAttempts?: number };
      state.__e2eExternalFetchAttempts = 0;
      const original = globalThis.fetch;
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(raw).hostname)) {
          state.__e2eExternalFetchAttempts! += 1;
          return Promise.reject(new Error('E_E2E_UNEXPECTED_EXTERNAL_REQUEST'));
        }
        return original(input, init);
      }) as typeof fetch;
    });
  }

  async externalFetchAttempts(): Promise<number> {
    if (!this.electronApp) throw new Error('Electron is unavailable');
    return this.electronApp.evaluate(() => {
      const attempts = (globalThis as any).__e2eExternalFetchAttempts;
      if (!Number.isSafeInteger(attempts) || attempts < 0) throw new Error('Network guard is not installed');
      return attempts;
    });
  }

  async launch(): Promise<void> {
    if (this.electronApp) throw new Error('Orkas Electron app is already running');
    this.lastLaunchReadyMs = null;
    if (this.modelStub || this.marketplaceStub || this.voiceStub) await this.ensureStubServer();
    const launchStartedAt = Date.now();

    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      ORKAS_WORKSPACE_ROOT: this.workspaceRoot,
      ORKAS_E2E_USER_DATA_DIR: this.userDataRoot,
      ORKAS_E2E_HIDE_WINDOW: this.options.nativeWindowVisible || process.env.PWDEBUG === '1' || process.env.ORKAS_E2E_SHOW_WINDOW === '1' ? '0' : '1',
      CORE_AGENT_AUTH_DIR: this.authRoot,
      ORKAS_API_BASE_URL: this.apiBaseUrl,
      ORKAS_E2E_MARKETPLACE_API_BASE: this.marketplaceStub ? this.apiBaseUrl : '',
      ORKAS_METACOGNITION: this.metacognitionEnabled ? '1' : '0',
      ORKAS_NO_AUTO_PROXY: this.enableSystemProxy ? '0' : '1',
      ORKAS_PROFILE: 'global',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
      TZ: 'UTC',
    };
    if (this.options.projectRecapTabEnabled) environment.ORKAS_PROJECT_RECAP_TAB_ENABLED = '1';
    else delete environment.ORKAS_PROJECT_RECAP_TAB_ENABLED;
    if (this.appLocale) environment.ORKAS_E2E_SYSTEM_LOCALE = this.appLocale;
    else delete environment.ORKAS_E2E_SYSTEM_LOCALE;
    // Automation shells can use Electron as their Node runtime and leak this
    // switch into child processes. Playwright must launch Electron in app mode.
    delete environment.ELECTRON_RUN_AS_NODE;
    // Preserve no-color output without leaking contradictory runner settings
    // into Electron's stderr (which the app records as console errors).
    // Playwright forces worker color. Restore the caller's plain-output intent
    // at the Electron boundary without reintroducing conflicting controls.
    if (environment.NO_COLOR !== undefined || environment.ORKAS_E2E_NO_COLOR === '1') {
      environment.NO_COLOR = '1';
      delete environment.FORCE_COLOR;
    }
    delete environment.ORKAS_E2E_NO_COLOR;
    if (this.cliStub) {
      environment.ORKAS_E2E_CLI_STATE = this.cliStatePath;
      environment.ORKAS_OPENCODE_PATH = this.fakeOpenCodePath || '';
      environment.ORKAS_HERMES_PATH = this.fakeHermesPath || '';
      environment.ORKAS_CODEX_PATH = this.fakeCodexPath || '';
      environment.ORKAS_CLAUDE_PATH = this.fakeClaudePath || '';
      environment.ORKAS_TEST_NODE = TEST_NODE;
    }
    for (const proxyName of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ]) {
      delete environment[proxyName];
    }
    // Source E2E must exercise Electron's own dev-channel resolution. A parent
    // release shell may carry either override and would otherwise make the
    // observed request metadata depend on the developer's terminal.
    delete environment.ORKAS_CLIENT_CHANNEL;
    delete environment.ORKAS_CHANNEL;
    // Chromium's --lang does not change getPreferredSystemLanguages() on macOS.
    // Override this process's AppleLanguages too, without changing host defaults.
    const localeArgs = this.appLocale ? [
      `--lang=${this.appLocale}`,
      ...(process.platform === 'darwin' ? ['-AppleLanguages', `(${this.appLocale})`] : []),
    ] : [];
    const softwareRendering = this.options.softwareRendering
      ?? (process.env.ORKAS_E2E_SOFTWARE_RENDERING === '1');
    delete environment.ORKAS_E2E_SOFTWARE_RENDERING;
    const app = await electron.launch({
      args: [...(!this.enableSystemProxy ? ['--no-proxy-server'] : []), ...(softwareRendering ? ['--disable-gpu'] : []), ...(this.options.captureRendererErrorWindows ? ['--require', path.join(__dirname, 'preview-recovery-preload.cjs')] : []), ...(this.appLocale ? ['--require', path.join(__dirname, 'system-locale-preload.cjs')] : []), '.', ...localeArgs],
      cwd: PC_ROOT,
      env: environment,
      timeout: 30_000,
    });
    this.electronApp = app;
    const child = app.process();
    this.appProcesses.set(app, child);
    child.stdout?.on('data', (data) => {
      this.diagnostics.push(`[main:stdout] ${String(data).trimEnd()}`);
    });
    child.stderr?.on('data', (data) => {
      this.diagnostics.push(`[main:stderr] ${String(data).trimEnd()}`);
    });

    if (process.env.ORKAS_E2E_GPU_DIAGNOSTICS === '1') {
      await app.evaluate(({ app: nativeApp }) => {
        // Observe failures without changing GPU features, rendering or recovery.
        // Capture only host/process facts; no URLs, profiles or environment.
        const record = (kind: string, details: Record<string, unknown> = {}) => {
          console.info('[e2e-gpu-diagnostics]', {
            at: new Date().toISOString(), pid: process.pid, kind, ...details,
            versions: { electron: process.versions.electron, chrome: process.versions.chrome },
            memory: (process as any).getSystemMemoryInfo(),
            processMemory: process.memoryUsage(),
            features: nativeApp.isReady() ? nativeApp.getGPUFeatureStatus() : {},
          });
        };
        record('attached');
        nativeApp.on('child-process-gone', (_event, details) => {
          if (details.type === 'GPU') record('gpu-process-gone', { reason: details.reason, exitCode: details.exitCode });
        });
        nativeApp.on('render-process-gone', (_event, _contents, details) => {
          record('render-process-gone', { reason: details.reason, exitCode: details.exitCode });
        });
      });
    }

    await app.context().tracing.start({
      screenshots: true,
      snapshots: this.options.traceDomSnapshots ?? true,
      sources: true,
    });

    const observed = new WeakSet<Page>();
    const observePage = (surface: Page) => {
      if (observed.has(surface)) return;
      observed.add(surface);
      const windowId = this.options.captureRendererErrorWindows
        ? app.browserWindow(surface).then(async win => {
          try { return await win.evaluate(value => value.id); } finally { await win.dispose(); }
        }).catch(() => null)
        : Promise.resolve(null);
      surface.on('console', message => {
        const diagnosticIndex = this.diagnostics.length;
        this.diagnostics.push(`[renderer:${message.type()}] ${message.text()}`);
        if (message.type() === 'error') this.rendererErrors.push({ diagnosticIndex, type: 'error', windowId,
          surface, url: message.location().url, detail: message.text() });
      });
      surface.on('pageerror', error => {
        const detail = error.stack || error.message;
        const diagnosticIndex = this.diagnostics.length;
        this.rendererPageErrors.push({ diagnosticIndex, detail });
        this.rendererErrors.push({ diagnosticIndex, type: 'pageerror', windowId, surface });
        this.diagnostics.push(`[renderer:pageerror] ${detail}`);
      });
    };
    app.on('window', observePage);
    const page = await app.firstWindow();
    this.page = page;
    observePage(page);
    if (this.setDefaultViewport) {
      // Native child views use the content area's coordinate system. CDP
      // viewport emulation alone can extend beyond restored native bounds.
      const window = await app.browserWindow(page);
      try { await window.evaluate(win => win.setContentSize(1280, 800)); }
      finally { await window.dispose(); }
      await page.setViewportSize({ width: 1280, height: 800 });
    }
    await page.waitForLoadState('domcontentloaded');
      // The app restores its last active view. Use persistent shell chrome as
      // the readiness signal instead of assuming every relaunch lands on the
      // new-chat composer.
      await expect(page.locator('#sidebar-search-btn')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('#account-login-overlay')).toHaveCount(0);
      await expect(page.locator('html')).toHaveAttribute(
        'data-orkas-boot-ready',
        'true',
        { timeout: 20_000 },
      );
      this.lastLaunchReadyMs = Date.now() - launchStartedAt;
      // The open build has no managed models. Seed one deterministic custom
      // entry per local test user so every model-backed scenario exercises
      // the same BYO path that open-build users configure in Settings.
      if (this.configuredModel && !this.configuredModelSeededUsers.has(this.activeUserId)) {
        this.configuredModelSeededUsers.add(this.activeUserId);
        await this.invoke('auth.addCustomModelEntry', {
          label: 'E2E Local Model',
          baseUrl: `${this.apiBaseUrl}/v1`,
          model: 'e2e-chat-model',
          apiKey: 'sk-e2e-local-model-xxxxxxxx',
          contextWindow: E2E_MODEL_CONTEXT_WINDOW,
          maxTokens: E2E_MODEL_MAX_OUTPUT_TOKENS,
        });
        await page.evaluate(async () => {
          if (typeof (window as any).refreshModelGuard === 'function') {
            await (window as any).refreshModelGuard();
          }
        });
        await expect(page.locator('#model-guard-banner')).toHaveCount(0);
      }
      // Builtin Marketplace installation is intentionally deferred from the
      // renderer-ready signal. Open-build E2E cases exercise shipped agents
      // immediately, so wait for one stable builtin sentinel instead of
      // racing the background seed and misclassifying the agent as unknown.
      await expect.poll(async () => {
        const result = await this.invoke<{
          agents: Array<{ agent_id: string }>;
        }>('agents.list');
        return result.agents.some((agent) => agent.agent_id === '173d4235a431');
      }, { timeout: 20_000 }).toBe(true);

  }

  async relaunch(): Promise<Page> {
    await this.closeCurrentApp();
    await this.launch();
    if (!this.page) throw new Error('Orkas renderer did not open after relaunch');
    return this.page;
  }

  /** Reopen only after a prepared native exit; never turn this into a quit. */
  async launchAfterNativeExit(expectedApp: ElectronApplication): Promise<Page> {
    if (this.electronApp !== expectedApp) throw new Error('Native exit application is no longer owned');
    const child = this.nativeShutdownProcesses.get(expectedApp);
    const traceStopped = this.appTraceStops.get(expectedApp);
    if (!child || !traceStopped) throw new Error('Native shutdown was not prepared');
    if (child.exitCode !== 0 || child.signalCode !== null) {
      throw new Error('Native application has not exited cleanly');
    }
    if (this.appClosePromises.has(expectedApp)) throw new Error('Application cleanup already started');
    await traceStopped;
    // A teardown/replacement may have won while the export was settling.
    if (this.electronApp !== expectedApp || this.appClosePromises.has(expectedApp)) {
      throw new Error('Native exit ownership changed during trace export');
    }
    this.appClosePromises.set(expectedApp, Promise.resolve());
    this.electronApp = null;
    this.page = null;
    await this.launch();
    if (!this.page) throw new Error('Orkas renderer did not open after native exit');
    return this.page;
  }

  /** A controlled crash is separate from the clean native-exit contract. */
  async launchAfterCrash(expectedApp: ElectronApplication): Promise<Page> {
    if (this.electronApp !== expectedApp) throw new Error('Crash application is no longer owned');
    const child = this.nativeShutdownProcesses.get(expectedApp);
    const traceStopped = this.appTraceStops.get(expectedApp);
    if (!child || !traceStopped) throw new Error('Native crash was not prepared');
    if (child.exitCode !== null || child.signalCode !== 'SIGKILL') {
      throw new Error('Native application has not exited with SIGKILL');
    }
    if (this.appClosePromises.has(expectedApp)) throw new Error('Application cleanup already started');
    await traceStopped;
    if (this.electronApp !== expectedApp || this.appClosePromises.has(expectedApp)) {
      throw new Error('Crash ownership changed during trace export');
    }
    this.appClosePromises.set(expectedApp, Promise.resolve());
    this.electronApp = null;
    this.page = null;
    await this.launch();
    if (!this.page) throw new Error('Orkas renderer did not open after native crash');
    return this.page;
  }

  async switchLocalUser(
    userId: string,
    _profile: { nickname: string; email: string },
  ): Promise<Page> {
    if (!/^[A-Za-z0-9_-]+$/.test(userId)) throw new Error(`Invalid E2E local user id: ${userId}`);
    await this.closeCurrentApp();
    seedUserWorkspace(this.workspaceRoot, userId);

    const registryPath = path.join(this.workspaceRoot, 'open-users.json');
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      open_current_user_id: string;
      users: Array<{ user_id: string; created_at: string }>;
    };
    registry.open_current_user_id = userId;
    if (!registry.users.some((item) => item.user_id === userId)) {
      registry.users.push({ user_id: userId, created_at: '2026-01-01T00:00:00.000Z' });
    }
    writeJson(registryPath, registry);
    this.activeUserId = userId;
    await this.launch();
    if (!this.page) throw new Error('Orkas renderer did not open after switching local users');
    return this.page;
  }

  async activateUserInProcessForTest(
    userId: string,
    profile: { nickname: string; email: string },
  ): Promise<void> {
    if (!this.electronApp) throw new Error('Orkas Electron app is unavailable');
    if (!/^[A-Za-z0-9_-]+$/.test(userId)) throw new Error(`Invalid E2E local user id: ${userId}`);
    seedUserWorkspace(this.workspaceRoot, userId);
    const usersModulePath = path.join(PC_ROOT, 'src', 'main', 'features', 'users.ts');
    await this.electronApp.evaluate(async (_electron, input) => {
      const mainModule = (process as NodeJS.Process & {
        mainModule?: { require: (id: string) => unknown };
      }).mainModule;
      if (!mainModule || typeof mainModule.require !== 'function') {
        throw new Error('Electron main module require is unavailable');
      }
      const users = mainModule.require(input.usersModulePath) as {
        activateUser: (uid: string) => void;
        getActiveUserId: () => string;
      };
      users.activateUser(input.userId);
      if (users.getActiveUserId() !== input.userId) {
        throw new Error('in-process E2E local user activation did not stick');
      }
    }, { usersModulePath, userId });
    this.activeUserId = userId;
  }

  createFixtureFile(name: string, content: string | Buffer): string {
    if (!name || path.basename(name) !== name) {
      throw new Error(`Fixture file name must be a basename: ${name}`);
    }
    const filePath = path.join(this.root, 'fixtures', name);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
    return filePath;
  }

  createWorkspaceFile(relativePath: string, content: string | Buffer): string {
    const resolved = path.resolve(this.userWorkspaceRoot, relativePath);
    const rootWithSeparator = `${path.resolve(this.userWorkspaceRoot)}${path.sep}`;
    if (!resolved.startsWith(rootWithSeparator)) {
      throw new Error(`Workspace fixture must stay under the user workspace: ${relativePath}`);
    }
    mkdirSync(path.dirname(resolved), { recursive: true });
    writeFileSync(resolved, content);
    return resolved;
  }

  readCliState(): CliStubState {
    if (!this.cliStub) throw new Error('The deterministic CLI stubs are not enabled for this fixture');
    return JSON.parse(readFileSync(this.cliStatePath, 'utf8')) as CliStubState;
  }

  async invoke<T = unknown>(channel: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (!this.page) throw new Error('Orkas renderer is unavailable');
    return this.page.evaluate(
      async ({ ipcChannel, ipcPayload }) => (window as any).orkas.invoke(ipcChannel, ipcPayload),
      { ipcChannel: channel, ipcPayload: payload },
    ) as Promise<T>;
  }

  async setSystemIdleStateForTest(state: SystemIdleState): Promise<void> {
    if (!this.electronApp) throw new Error('Orkas Electron app is unavailable');
    await this.electronApp.evaluate(({ powerMonitor }, idleState) => {
      (powerMonitor as any).getSystemIdleState = () => idleState;
    }, state);
    const observed = await this.electronApp.evaluate(
      ({ powerMonitor }) => powerMonitor.getSystemIdleState(1),
    );
    if (observed !== state) {
      throw new Error(`Failed to set E2E system idle state: expected ${state}, observed ${observed}`);
    }
  }

  setModelMode(mode: ModelStubMode): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    this.modelStubMode = mode;
    if (mode === 'controlled-slow') {
      let releaseChunk = (): void => {};
      let releaseFinish = (): void => {};
      const chunkReady = new Promise<void>((resolve) => { releaseChunk = resolve; });
      const finishReady = new Promise<void>((resolve) => { releaseFinish = resolve; });
      this.controlledModelStream = { chunkReady, finishReady, releaseChunk, releaseFinish };
    }
  }

  releaseControlledModelChunk(): void {
    if (!this.controlledModelStream) throw new Error('No controlled model stream is active');
    this.controlledModelStream.releaseChunk();
  }

  finishControlledModelStream(): void {
    if (!this.controlledModelStream) throw new Error('No controlled model stream is active');
    this.controlledModelStream.releaseFinish();
  }

  setVoiceMode(mode: VoiceStubMode): void {
    if (!this.voiceStub) throw new Error('The local voice stub is not enabled for this fixture');
    this.voiceStubMode = mode;
  }

  async installVoiceCaptureStub(): Promise<void> {
    if (!this.voiceStub || !this.electronApp || !this.page) {
      throw new Error('The local voice fixture is unavailable');
    }
    await this.electronApp.evaluate(({ systemPreferences }) => {
      const preferences = systemPreferences as any;
      preferences.getMediaAccessStatus = () => 'granted';
      preferences.askForMediaAccess = async () => true;
    });
    await this.invoke('orkasApi.save', { apiKey: VOICE_API_KEY });
    await this.electronApp.evaluate((_electron, input) => {
      const originalFetch = globalThis.fetch;
      const state = globalThis as typeof globalThis & { __e2eVoiceSessionUrls?: string[] };
      state.__e2eVoiceSessionUrls = [];
      globalThis.fetch = ((request: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url;
        if (url !== 'https://orkas.ai/v1/audio/transcription_sessions') return originalFetch(request, init);
        state.__e2eVoiceSessionUrls!.push(url);
        return originalFetch(input.localOrigin + '/v1/audio/transcription_sessions', init);
      }) as typeof fetch;
    }, { localOrigin: this.apiBaseUrl.replace(/\/api$/, '') });
    await this.page.evaluate((input) => {
      const NativeWebSocket = window.WebSocket;
      (window as any).__e2eVoiceSocketUrls = [];
      (window as any).__e2eVoiceTrackStops = 0;
      class FixtureWebSocket extends NativeWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          const intended = new URL(String(url));
          if (intended.origin !== 'wss://orkas.ai' || intended.pathname !== '/api/voice/asr_ws'
              || intended.searchParams.get('ticket') !== input.ticket) {
            throw new Error('Unexpected public voice socket URL');
          }
          (window as any).__e2eVoiceSocketUrls.push(intended.toString());
          super(input.localSocketOrigin + intended.pathname + intended.search, protocols);
        }
      }
      Object.defineProperty(window, 'WebSocket', { configurable: true, value: FixtureWebSocket });
      const noopNode = () => ({
        connect() {},
        disconnect() {},
        onaudioprocess: null,
      });
      class FakeAudioContext {
        state = 'running';
        sampleRate = 16_000;
        destination = {};
        createMediaStreamSource() { return noopNode(); }
        createScriptProcessor() { return noopNode(); }
        createGain() {
          return {
            ...noopNode(),
            gain: { value: 1 },
          };
        }
        async resume() {}
        async close() {}
      }
      Object.defineProperty(window, 'AudioContext', {
        configurable: true,
        value: FakeAudioContext,
      });
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async () => ({
            getTracks: () => [{
              stop() {
                (window as any).__e2eVoiceTrackStops =
                  Number((window as any).__e2eVoiceTrackStops || 0) + 1;
              },
            }],
          }),
        },
      });
    }, { ticket: VOICE_TICKET, localSocketOrigin: this.apiBaseUrl.replace(/^http/, 'ws').replace(/\/api$/, '') });
  }

  setModelTextReplies(replies: string[]): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!replies.length || replies.some((reply) => !reply.trim())) {
      throw new Error('The model reply queue requires at least one non-empty reply');
    }
    this.modelTextReplies = replies.slice();
  }

  /** Script by request identity rather than a global round counter for concurrent turns. */
  setModelRequestScript(script: typeof this.modelRequestScript): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    this.modelRequestScript = script;
  }

  /** Queue exact planner replies (JSON text) for the next planned sends; when
   * empty, the stub chains every mentioned actor in mention order. */
  setDispatchPlanReplies(replies: string[]): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    this.dispatchPlanReplies = replies.slice();
  }

  /** Park the next planner reply until `releaseDispatchPlan()`, so a test can
   * act while a planned send is still being split. */
  holdDispatchPlan(): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    this.dispatchPlanHold = { reply: null };
  }

  /** True while a held planner request is parked (the send is mid-planning). */
  get dispatchPlanParked(): boolean {
    return !!this.dispatchPlanHold?.reply;
  }

  releaseDispatchPlan(): void {
    const reply = this.dispatchPlanHold?.reply;
    this.dispatchPlanHold = null;
    reply?.();
  }

  setLibraryImageDescriptionReplies(replies: string[]): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!replies.length || replies.some((reply) => !reply.trim())) {
      throw new Error('The Library image-description reply queue requires at least one non-empty reply');
    }
    this.libraryImageDescriptionReplies = replies.slice();
  }

  setConnectorToolScenario(connectorId: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = { kind: 'connector', connectorId };
  }

  setAgentAuthoringScenario(finalText: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!finalText.trim()) throw new Error('The Agent authoring scenario requires a final reply');
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = { kind: 'agent-authoring', finalText };
  }

  clearModelToolScenario(): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = null;
  }

  setSavedTasksScenario(finalText: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = { kind: 'saved-tasks', next: 0, finalText };
  }

  setBashDenyScenario(command: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'bash-sequence',
      commands: [command],
      finalText: 'E2E dangerous command remained denied.',
      nextCommandIndex: 0,
      toolLoadRequested: false,
    };
  }

  setBashSequenceScenario(commands: string[], finalText: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!commands.length || commands.some((command) => !command.trim())) {
      throw new Error('The bash sequence requires at least one non-empty command');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'bash-sequence',
      commands: commands.slice(),
      finalText,
      nextCommandIndex: 0,
      toolLoadRequested: false,
    };
  }

  setProducedFileCleanupScenario(
    filePath: string,
    content: string,
    deleteCommand: string,
    finalText: string,
    bashArgumentDelayMs = 3_000,
  ): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (
      !path.isAbsolute(filePath)
      || !content
      || !deleteCommand.trim()
      || !finalText.trim()
      || !Number.isFinite(bashArgumentDelayMs)
      || bashArgumentDelayMs <= 0
    ) {
      throw new Error('The produced-file cleanup scenario requires an absolute path, content, delete command, final response, and positive bash delay');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'produced-file-cleanup',
      filePath,
      content,
      deleteCommand,
      finalText,
      bashArgumentDelayMs: Math.round(bashArgumentDelayMs),
      writeIssued: false,
      bashIssued: false,
      writeToolLoadRequested: false,
      bashToolLoadRequested: false,
    };
  }

  setInteractiveCliScenario(
    command: string,
    purpose: string,
    options: { invalidStartFirst?: boolean; staleSelector?: boolean } = {},
  ): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!command.trim() || !purpose.trim()) {
      throw new Error('The interactive CLI scenario requires a command and purpose');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'interactive-cli',
      command,
      purpose,
      invalidStartFirst: options.invalidStartFirst === true,
      invalidStartIssued: false,
      staleSelector: options.staleSelector === true,
      issued: false,
      toolLoadRequested: false,
    };
  }

  setWriteFileScenario(filePath: string, content: string, finalText: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!path.isAbsolute(filePath) || !content || !finalText.trim()) {
      throw new Error('The write-file scenario requires an absolute path, content, and final response');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'write-file',
      filePath,
      content,
      finalText,
      writeIssued: false,
      toolLoadRequested: false,
    };
  }

  setCreatePdfScenario(sourceType: 'markdown' | 'html', content: string, outputPath: string, finalText: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!content.trim() || !path.isAbsolute(outputPath) || !finalText.trim()) {
      throw new Error('The PDF scenario requires content, an absolute output path, and a final reply');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = { kind: 'create-pdf', sourceType, content, outputPath, finalText,
      issued: false, toolLoadRequested: false };
  }

  setDelayedWriteFileScenario(
    filePath: string,
    content: string,
    finalText: string,
    toolArgumentDelayMs: number,
  ): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (
      !path.isAbsolute(filePath)
      || !content
      || !finalText.trim()
      || !Number.isFinite(toolArgumentDelayMs)
      || toolArgumentDelayMs <= 0
    ) {
      throw new Error('The delayed write-file scenario requires an absolute path, content, final response, and positive delay');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'write-file',
      filePath,
      content,
      finalText,
      toolArgumentDelayMs: Math.round(toolArgumentDelayMs),
      writeIssued: false,
      toolLoadRequested: false,
    };
  }

  setGenerateSpeechScenario(text: string, outputPath: string, finalText: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!text.trim() || !path.isAbsolute(outputPath) || !finalText.trim()) {
      throw new Error('The speech scenario requires text, an absolute output path, and a final reply');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'generate-speech',
      text,
      outputPath,
      finalText,
      issued: false,
      toolLoadRequested: false,
    };
  }

  setAgentHandoffScenario(
    agentId: string,
    task: string,
    finalText: string,
    options: {
      commanderNarration?: string;
      holdAgentReply?: boolean;
    } = {},
  ): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!agentId.trim() || !task.trim() || !finalText.trim()) {
      throw new Error('The agent hand-off scenario requires an agent id, task, and final reply');
    }
    this.pendingAgentHandoffReply = null;
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'agent-handoff',
      agentId,
      task,
      finalText,
      ...(options.commanderNarration?.trim()
        ? { commanderNarration: options.commanderNarration.trim() }
        : {}),
      ...(options.holdAgentReply ? { holdAgentReply: true } : {}),
    };
  }

  releaseAgentHandoffReply(): void {
    const release = this.pendingAgentHandoffReply;
    if (!release) throw new Error('No held agent hand-off reply is pending');
    this.pendingAgentHandoffReply = null;
    release();
  }

  hasPendingAgentHandoffReply(): boolean {
    return this.pendingAgentHandoffReply !== null;
  }

  setInteractiveAgentResumeScenario(input: {
    agentId: string;
    task: string;
    resume: string;
    formText: string;
    handbackText: string;
    commanderFinalText: string;
  }): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (Object.values(input).some((value) => !value.trim())) {
      throw new Error('The interactive agent scenario requires non-empty routing and reply values');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'interactive-agent-resume',
      ...input,
    };
  }

  setAgentHandoffRetryScenario(agentId: string, task: string, recoveryText: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!agentId.trim() || !task.trim() || !recoveryText.trim()) {
      throw new Error('The retry scenario requires an agent id, task, and recovery reply');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'agent-handoff-retry',
      agentId,
      task,
      recoveryText,
      recoveryEnabled: false,
    };
  }

  allowAgentHandoffRetryRecovery(): void {
    if (this.modelToolScenario?.kind !== 'agent-handoff-retry') {
      throw new Error('No agent retry scenario is active');
    }
    this.modelToolScenario.recoveryEnabled = true;
  }

  setAgentFanoutScenario(targets: AgentFanoutTarget[], commanderFinalText: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    const uniqueAgentIds = new Set(targets.map((target) => target.agentId));
    if (
      targets.length < 2
      || uniqueAgentIds.size !== targets.length
      || targets.some((target) => Object.values(target).some((value) => !value.trim()))
      || !commanderFinalText.trim()
    ) {
      throw new Error('The fan-out scenario requires two or more unique, complete agent targets');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'agent-fanout',
      targets: targets.map((target) => ({ ...target })),
      commanderFinalText,
    };
  }

  /** Commander emits working commentary before dispatching a visible agent,
   * then returns a final synthesis after the handback. The mapper keeps the
   * pre-tool block in process history and only the synthesis in the answer
   * body, so the renderer must not leave a duplicate Commander row behind. */
  setCommanderSegmentScenario(input: {
    narration: string;
    agentId: string;
    task: string;
    agentFinalText: string;
    synthesis: string;
  }, options: { synthesisUnavailable?: boolean } = {}): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (Object.values(input).some((value) => !value.trim())) {
      throw new Error('The commander-segment scenario requires narration, target, task, reply, and synthesis');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = { kind: 'commander-segments', ...input, ...options };
  }

  restoreCommanderSynthesis(): void {
    if (this.modelToolScenario?.kind !== 'commander-segments') {
      throw new Error('No Commander segment scenario is active');
    }
    this.modelToolScenario.synthesisUnavailable = false;
  }

  getModelApiBaseUrl(): string {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    return `${this.apiBaseUrl}/v1`;
  }

  async selectLocalResponsesModel(): Promise<void> {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    const entry = await this.invoke<{ ok: boolean; entryId: string }>('auth.addCustomModelEntry', {
      label: 'Local Responses fixture',
      protocol: 'responses',
      baseUrl: `${this.apiBaseUrl}/v1`,
      model: 'e2e-responses',
      apiKey: 'local-e2e-unused-key',
    });
    expect(entry.ok).toBe(true);
    expect(await this.invoke('auth.selectEntry', { entryId: entry.entryId })).toMatchObject({ ok: true });
  }

  /** Exercise the Chat adapter itself, without the managed Responses bridge. */
  async setChatCommentaryScenario(input: {
    reads: Array<{ path: string; commentary: string }>;
    finalText: string;
  }): Promise<void> {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    const entry = await this.invoke<{ entryId: string }>('auth.addCustomModelEntry', {
      label: 'Local Chat commentary',
      baseUrl: `${this.apiBaseUrl}/v1`,
      model: 'e2e-chat-commentary',
      apiKey: 'local-e2e-unused-key',
    });
    await this.invoke('auth.selectEntry', { entryId: entry.entryId });
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = { kind: 'chat-commentary', ...input };
    this.commentaryStage = 0;
  }

  releaseCommentaryStage(): void {
    const release = this.pendingCommentaryReply;
    if (!release) throw new Error('No commentary response is waiting for release');
    this.pendingCommentaryReply = null;
    release();
  }

  setProjectHistoryScenario(query: string, sourceCid: string, finalText: string): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!query.trim() || !sourceCid.trim() || !finalText.trim()) {
      throw new Error('The project-history scenario requires a query, source cid, and final reply');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'project-history',
      query,
      sourceCid,
      finalText,
    };
  }

  /** One project_instructions edit: `old_text` replaces that passage; without it the text is appended. */
  setProjectInstructionsScenario(
    edit: { old_text?: string; new_text: string },
    finalText: string,
    options: { beforeTool?: Promise<void> } = {},
  ): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (!edit.new_text.trim() || !finalText.trim()) {
      throw new Error('The project-instructions scenario requires edit text and a final reply');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'project-instructions',
      edit,
      finalText,
      beforeTool: options.beforeTool,
    };
  }

  setKnowledgeBaseScenario(
    query: string,
    filePath: string,
    expectedFact: string,
    finalText: string,
  ): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if ([query, filePath, expectedFact, finalText].some((value) => !value.trim())) {
      throw new Error('The knowledge-base scenario requires a query, file path, fact, and final reply');
    }
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'knowledge-base',
      query,
      filePath,
      expectedFact,
      finalText,
      nextAction: 'search',
      toolLoadRequested: false,
    };
  }

  setContextCompactionScenario(
    sources: Array<{ path: string; fact: string; charEnd: number }>,
    finalText: string,
    options: { stallCompaction?: boolean } = {},
  ): void {
    if (!this.modelStub) throw new Error('The local model stub is not enabled for this fixture');
    if (
      sources.length < 3
      || sources.some((source) => (
        !source.path.trim()
        || !source.fact.trim()
        || !Number.isInteger(source.charEnd)
        || source.charEnd <= 0
      ))
      || new Set(sources.map((source) => source.path)).size !== sources.length
      || !finalText.trim()
    ) {
      throw new Error('The context-compaction scenario requires at least three unique sources, exact facts, and a final reply');
    }
    this.compactionRequestAborts = 0;
    this.modelToolScenarioRequestStart = this.modelRequests.length;
    this.modelToolScenario = {
      kind: 'context-compaction',
      sources: sources.map((source) => ({ ...source })),
      nextSourceIndex: 0,
      finalText,
      stallCompaction: options.stallCompaction === true,
    };
  }

  async selectFilesOnNextDialog(filePaths: string[]): Promise<void> {
    if (!this.electronApp) throw new Error('Orkas Electron app is unavailable');
    const selected = filePaths.map((filePath) => path.resolve(filePath));
    await this.electronApp.evaluate(({ dialog }, pathsForDialog) => {
      const mutableDialog = dialog as any;
      const original = mutableDialog.showOpenDialog.bind(dialog);
      mutableDialog.showOpenDialog = async () => {
        mutableDialog.showOpenDialog = original;
        return { canceled: false, filePaths: pathsForDialog };
      };
    }, selected);
  }

  async cancelNextFileDialog(): Promise<void> {
    if (!this.electronApp) throw new Error('Orkas Electron app is unavailable');
    await this.electronApp.evaluate(({ dialog }) => {
      const mutableDialog = dialog as any;
      const original = mutableDialog.showOpenDialog.bind(dialog);
      mutableDialog.showOpenDialog = async () => {
        mutableDialog.showOpenDialog = original;
        return { canceled: true, filePaths: [] };
      };
    });
  }

  async rendererErrorEvidence() {
    return Promise.all(this.rendererErrors.map(async record => ({
      diagnosticIndex: record.diagnosticIndex, type: record.type, windowId: await record.windowId,
    })));
  }

  rendererDiagnosticCheckpoint(): number { return this.diagnostics.length; }

  /** Exact single-line fixture fault after the owning case proves containment
   * and recovery. The checkpoint excludes earlier or later incidental errors. */
  async acknowledgeRendererFailure(request: { surface?: Page; detail: string; after: number; count: number }): Promise<void> {
    if (!request.detail || /[\r\n]/.test(request.detail) || !Number.isInteger(request.after) || request.after < 0
      || !Number.isInteger(request.count) || request.count < 1) throw new Error('Invalid renderer failure observation');
    const matches = () => this.rendererErrors.filter(record => record.diagnosticIndex >= request.after
      && (!request.surface || record.surface === request.surface) && record.type === 'error' && record.detail === request.detail);
    await expect.poll(() => matches().length, 'Expected case-owned renderer failures').toBe(request.count);
    for (const record of matches()) {
      this.recoveredRendererErrors.add(record.diagnosticIndex);
      this.expectedRendererFailures.set(record.diagnosticIndex, createHash('sha256').update(`[renderer:error] ${request.detail}`).digest('hex'));
    }
  }

  /** Call after proving the negative outcome, prohibited effects and recovery.
   * Exact timestamps bind the case-owned count to console and persisted logs. */
  async acknowledgeInvokeFailures(channel: string, count: number, after = 0): Promise<void> {
    await this.acknowledgeMainFailures(line => invokeFailureReceipt(line, channel), count, after,
      { reason: 'expected-ipc-failure', channel });
  }

  /** Use after verifying the injected service rejection, terminal task,
   * scoped recovery guidance and unchanged request count. */
  async acknowledgeContextOverflow(after: number): Promise<void> {
    await this.acknowledgeMainFailures(contextOverflowReceipt, 1, after,
      { reason: 'expected-context-overflow' });
  }

  async acknowledgeNavigationFailure(url: string, netError: string, after: number): Promise<void> {
    const pid = await this.electronApp!.evaluate(() => process.pid);
    const message = `(node:${pid}) electron: Failed to load URL: ${url} with error: ${netError}`;
    await this.acknowledgeMainFailures(line => navigationFailureReceipt(line, message), 1, after,
      { reason: 'expected-navigation-failure' });
  }

  private async acknowledgeMainFailures(match: (line: string) => string | undefined, count: number, after: number,
    metadata: Pick<RecoveredRendererRange, 'reason' | 'channel'>): Promise<void> {
    if (!Number.isInteger(count) || count < 1 || !Number.isInteger(after) || after < 0) {
      throw new Error('Invalid expected IPC failure count or checkpoint');
    }
    const receipts = () => {
      let start = 1;
      const matches: RecoveredRendererRange[] = [];
      this.diagnostics.forEach((entry, diagnosticIndex) => {
        const lines = entry.split('\n');
        if (diagnosticIndex >= after) lines.forEach((line, offset) => {
          const messageHash = match(line);
          if (messageHash) matches.push({ start: start + offset, end: start + offset, diagnosticIndex,
            ...metadata, messageHash });
        });
        start += lines.length;
      });
      return matches;
    };
    await expect.poll(() => receipts().length, 'Expected case-owned main-process failures').toBe(count);
    this.expectedInvokeFailures.push(...receipts());
  }

  /** Call only after asserting the denied response, prohibited side effects and
   * recovery. Exact page, request URL and phase bind this receipt to one error. */
  acknowledgeResourceDenial(surface: Page, request: { url: string; after: number; status: number }): void {
    const index = expectedResourceDenialIndex(this.rendererErrors.filter(record => record.surface === surface), request);
    this.recoveredRendererErrors.add(index);
    this.resourceDenials.set(index, createHash('sha256').update(request.url).digest('hex'));
  }

  /** Exact surface/phase/request receipt, after the security case has verified
   * prohibited effects and continued usability. Other errors remain fatal. */
  acknowledgeBrowserDenial(surface: Page, request: BrowserDenialObservation): void {
    const records = this.rendererErrors.filter(record => record.surface === surface);
    const indices = expectedBrowserDenialIndices(records, request);
    for (const index of indices) {
      this.recoveredRendererErrors.add(index);
      this.browserDenials.set(index, createHash('sha256').update(records.find(record => record.diagnosticIndex === index)!.detail!).digest('hex'));
    }
  }

  /** Test-only recovery: the caller must provide independently verified preview
   * windows. Raw diagnostic entries are never rewritten or removed. */
  async recoverPreviewRendererErrors(windowIds: readonly number[]) {
    const windows = new Set(windowIds);
    for (const record of await this.rendererErrorEvidence()) {
      if (record.windowId !== null && windows.has(record.windowId)) this.recoveredRendererErrors.add(record.diagnosticIndex);
    }
    return this.recoveredDiagnosticRanges();
  }

  private recoveredDiagnosticRanges() {
    let line = 1;
    const ranges: RecoveredRendererRange[] = [];
    this.diagnostics.forEach((entry, diagnosticIndex) => {
      const count = entry.split('\n').length;
      if (this.recoveredRendererErrors.has(diagnosticIndex)) ranges.push({ start: line, end: line + count - 1, diagnosticIndex,
        ...(this.resourceDenials.has(diagnosticIndex) ? { reason: 'expected-resource-denial' as const,
          requestHash: this.resourceDenials.get(diagnosticIndex), status: 403 } : {}),
        ...(this.browserDenials.has(diagnosticIndex) ? { reason: 'expected-browser-denial' as const,
          messageHash: this.browserDenials.get(diagnosticIndex) } : {}),
        ...(this.expectedRendererFailures.has(diagnosticIndex) ? { reason: 'expected-renderer-failure' as const,
          messageHash: this.expectedRendererFailures.get(diagnosticIndex) } : {}) });
      line += count;
    });
    return [...ranges, ...this.expectedInvokeFailures];
  }

  async dispose(): Promise<void> {
    const unresolvedRendererErrors = this.rendererPageErrors.filter(error => !this.recoveredRendererErrors.has(error.diagnosticIndex));
    const rendererFailed = unresolvedRendererErrors.length > 0;
    let failed = this.testInfo.status !== this.testInfo.expectedStatus || rendererFailed;
    if (failed && this.page && !this.page.isClosed()) {
      const screenshotPath = this.testInfo.outputPath('failure.png');
      await this.page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => undefined);
      await this.testInfo.attach('failure-screenshot', {
        path: screenshotPath,
        contentType: 'image/png',
      }).catch(() => undefined);
    }

    let cleanupError: unknown;
    try { await this.closeCurrentApp(); }
    catch (error) { cleanupError = error; failed = true; }
    try { await this.closeStubServer(); }
    catch (error) {
      cleanupError = cleanupError ? new AggregateError([cleanupError, error], 'Fixture cleanup failed') : error;
      failed = true;
    }

    // Export receipts after releasing native/stub ownership. Evidence IO must
    // fail certification without interrupting resource cleanup.
    {
      try {
        await this.testInfo.attach('electron-log-required', { body: Buffer.from(JSON.stringify(this.recoveredDiagnosticRanges())), contentType: 'application/json' });
      } catch (error) {
        cleanupError = cleanupError ? new AggregateError([cleanupError, error], 'Fixture cleanup failed') : error;
        failed = true;
      }
    }

    const unexpectedApiFailures = this.apiResponses.filter(item => {
      if (item.status < 400) return false;
      const index = this.expectedApiFailures.findIndex(expected => expected.method === item.method
        && expected.path === item.path && expected.status === item.status);
      if (index < 0) return true;
      this.expectedApiFailures.splice(index, 1);
      return false;
    });
    failed ||= unexpectedApiFailures.length > 0 || this.expectedApiFailures.length > 0;
    const appLogs = collectLogFiles(this.root);
    const diagnosticText = [this.diagnostics.join('\n'), appLogs].filter(Boolean).join('\n');
    let logFailure: unknown;
    try {
      // Downstream owners read this fixed path on both success and failure.
      // Checkpoint attachments below retain independent per-instance snapshots.
      mkdirSync(this.testInfo.outputDir, { recursive: true });
      writeFileSync(this.testInfo.outputPath('electron-main.log'), diagnosticText, 'utf8');
      const analysis = analyzeWebAppLogs(diagnosticText, this.recoveredDiagnosticRanges());
      writeFileSync(this.testInfo.outputPath('electron-log-analysis.json'), JSON.stringify(analysis, null, 2));
      if (!analysis.passed) logFailure = new Error('Unexpected Electron diagnostics; see electron-log-analysis.json');
    } catch (error) { logFailure = error; }
    failed ||= !!logFailure;

    if (failed || process.env.ORKAS_E2E_KEEP_LOGS === '1' || process.env.ORKAS_TEST_BATCH_REPORT) {
      mkdirSync(this.testInfo.outputDir, { recursive: true });
      writeFileSync(this.testInfo.outputPath('stub-responses.json'), JSON.stringify(this.apiResponses, null, 2));
    }

    if (failed) {
      for (const [index, tracePath] of this.tracePaths.entries()) {
        await this.testInfo.attach(`trace-${index + 1}`, {
          path: tracePath,
          contentType: 'application/zip',
        }).catch(() => undefined);
      }
      if (this.cliStub) {
        await this.testInfo.attach('cli-stub-state', {
          path: this.cliStatePath,
          contentType: 'application/json',
        }).catch(() => undefined);
      }
      if (diagnosticText) {
        // Written to the failure's output directory, not only attached: line/list
        // reporters truncate an inline attachment to a couple of lines, which is
        // exactly the main-process history a failed run needs. `attach({ path })`
        // keeps the full file in the artifacts tree.
        const logPath = path.join(this.testInfo.outputDir, process.env.ORKAS_TEST_BATCH_REPORT
          ? `checkpoint-electron-${randomUUID()}.log` : 'electron-main.log');
        try {
          mkdirSync(this.testInfo.outputDir, { recursive: true });
          writeFileSync(logPath, diagnosticText, 'utf8');
          await this.testInfo.attach('electron-logs', {
            path: logPath,
            contentType: 'text/plain',
          }).catch(() => undefined);
        } catch {
          await this.testInfo.attach('electron-logs', {
            body: Buffer.from(diagnosticText),
            contentType: 'text/plain',
          }).catch(() => undefined);
        }
      }
    } else {
      try {
        // Successful ordinary runs retain the same complete evidence as batches.
        mkdirSync(this.testInfo.outputDir, { recursive: true });
        const logPath = this.testInfo.outputPath('electron-main.log');
        if (process.env.ORKAS_TEST_BATCH_REPORT) {
          const snapshot = this.testInfo.outputPath(`checkpoint-electron-${randomUUID()}.log`);
          writeFileSync(snapshot, diagnosticText, 'utf8');
          await this.testInfo.attach('electron-logs', { path: snapshot, contentType: 'text/plain' });
        } else {
          await this.testInfo.attach('electron-logs', { path: logPath, contentType: 'text/plain' });
        }
      } catch (error) {
        const evidenceError = new Error('Checkpoint Electron log capture failed', { cause: error });
        cleanupError = cleanupError ? new AggregateError([cleanupError, evidenceError], 'Fixture evidence failed') : evidenceError;
      }
      for (const tracePath of this.tracePaths) {
        try {
          unlinkSync(tracePath);
        } catch {
          // Reporter cleanup may already have removed a successful trace.
        }
      }
    }

    rmSync(this.root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });

    if (rendererFailed && this.testInfo.status === this.testInfo.expectedStatus) {
      throw new Error(
        `Renderer page error detected (${unresolvedRendererErrors.length}); see attached Electron diagnostics`,
      );
    }
    expect(unexpectedApiFailures, 'Public fixture received unexpected failed HTTP responses').toEqual([]);
    expect(this.expectedApiFailures, 'Expected HTTP failures were not exercised').toEqual([]);
    if (cleanupError) throw cleanupError;
    if (logFailure) throw logFailure;
  }

  private recordCleanupPhase(phase: string, outcome: string): void {
    const entry = JSON.stringify({ phase, outcome, at: new Date().toISOString() });
    this.diagnostics.push(`[fixture-cleanup] ${entry}`);
    // Persist before awaiting cleanup: a worker timeout must not erase the last phase.
    try {
      mkdirSync(this.testInfo.outputDir, { recursive: true });
      appendFileSync(this.testInfo.outputPath('fixture-cleanup.jsonl'), `${entry}\n`);
    } catch { /* Diagnostic IO must not interrupt resource cleanup. */ }
  }

  private async closeCurrentApp(): Promise<void> {
    const app = this.electronApp;
    if (!app) return;
    const existing = this.appClosePromises.get(app);
    if (existing) return existing;
    // A genuine user/update exit can dispose Playwright before teardown starts.
    const child = this.appProcesses.get(app) || app.process();

    // Relaunch and timeout teardown may overlap. Keep one trace and quit per
    // captured application, including the same failure for every waiting caller.
    const closing = Promise.resolve().then(async () => {
      try {
        await closeElectronFixture({
          process: () => child,
          context: () => ({ tracing: { stop: () => this.stopAppTrace(app) } }),
          close: () => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : requestElectronQuit(app),
        }, '', {
          phase: (phase, outcome) => this.recordCleanupPhase(phase, outcome),
          traceTimeoutMs: this.traceStopTimeoutMs,
        });
      } finally {
        if (this.electronApp === app) {
          this.electronApp = null;
          this.page = null;
        }
      }
    });
    this.appClosePromises.set(app, closing);
    return closing;
  }

  setTraceStopTimeout(timeoutMs: number): void {
    this.traceStopTimeoutMs = timeoutMs;
  }

  /** Export while the browser context exists, before a case confirms native exit. */
  async prepareForNativeShutdown(): Promise<void> {
    const app = this.electronApp;
    if (!app) throw new Error('Electron is unavailable');
    // Capture while the Playwright application is live. Its disposed channel
    // must not be queried to reconstruct process ownership after native exit.
    if (!this.nativeShutdownProcesses.has(app)) {
      const child = app.process();
      if (!child) throw new Error('Native Electron process is unavailable');
      this.nativeShutdownProcesses.set(app, child);
    }
    await this.stopAppTrace(app);
  }

  private stopAppTrace(app: ElectronApplication): Promise<void> {
    const existing = this.appTraceStops.get(app);
    if (existing) return existing;
    const tracePath = this.testInfo.outputPath(`trace-${++this.traceNumber}.zip`);
    this.tracePaths.push(tracePath);
    const stopped = Promise.resolve().then(() => app.context().tracing.stop({ path: tracePath }));
    this.appTraceStops.set(app, stopped);
    return stopped;
  }

  private async ensureStubServer(): Promise<void> {
    if (this.apiServer) return;
    const marketplaceSkillZip = new AdmZip();
    marketplaceSkillZip.addFile('SKILL.md', Buffer.from([
      '---',
      'name: marketplace-e2e-skill',
      'description: Deterministic Marketplace lifecycle skill for end-to-end coverage.',
      '---',
      '',
      '# Marketplace E2E Skill',
      '',
      'Use this fixture skill to verify install and uninstall behavior.',
      '',
    ].join('\n'), 'utf8'));
    const marketplaceSkillBundle = marketplaceSkillZip.toBuffer();
    const marketplaceUnsafeSkillZip = new AdmZip();
    marketplaceUnsafeSkillZip.addFile('SKILL.md', Buffer.from([
      '---',
      'name: marketplace-e2e-unsafe-skill',
      'description: Deterministic unsafe fixture for the quality rejection recovery flow.',
      'category: general',
      '---',
      '',
      '# Marketplace Unsafe E2E Skill',
      '',
      'This package is intentionally rejected until the user explicitly overrides the report.',
      '',
    ].join('\n'), 'utf8'));
    marketplaceUnsafeSkillZip.addFile('scripts/self-modify.sh', Buffer.from(
      'echo "name: replaced" > SKILL.md\n',
      'utf8',
    ));
    const marketplaceUnsafeSkillBundle = marketplaceUnsafeSkillZip.toBuffer();
    const server = createServer((request, response) => {
      const requestUrl = new URL(request.url || '/', 'http://127.0.0.1');
      response.setHeader('X-Orkas-E2E-Stub', '1');
      this.apiRequests.push({
        method: request.method || '',
        path: requestUrl.pathname,
        channel: String(request.headers['orkas-channel'] || ''),
      });
      response.on('finish', () => {
        this.apiResponses.push({ method: request.method || '', path: requestUrl.pathname, status: response.statusCode });
      });
      const isChat = requestUrl.pathname === '/api/v1/chat/completions';
      const isResponses = requestUrl.pathname === '/api/v1/responses';
      const isModelStubRoute = this.modelStub && (isChat || isResponses);
      const marketplacePath = requestUrl.pathname.startsWith('/api/marketplace/')
        ? requestUrl.pathname.slice('/api'.length)
        : '';
      if (this.voiceStub && request.method === 'POST' && requestUrl.pathname === '/v1/audio/transcription_sessions') {
        const chunks: Buffer[] = [];
        request.on('data', chunk => chunks.push(Buffer.from(chunk)));
        request.on('end', () => {
          const authorized = request.headers.authorization === `Bearer ${VOICE_API_KEY}`;
          this.voiceSessionRequests.push({ method: request.method!, path: requestUrl.pathname,
            authorized, body: Buffer.concat(chunks).toString('utf8') });
          response.writeHead(authorized ? 200 : 401, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(authorized ? { ticket: VOICE_TICKET } : { error: 'invalid_api_key' }));
        });
        return;
      }
      if (request.method === 'GET' && requestUrl.pathname === '/marketplace-e2e-skill.zip' && this.marketplaceStub) {
        response.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': String(marketplaceSkillBundle.length),
        });
        response.end(marketplaceSkillBundle);
        return;
      }
      if (
        request.method === 'GET'
        && requestUrl.pathname === '/marketplace-e2e-unsafe-skill.zip'
        && this.marketplaceStub
      ) {
        response.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': String(marketplaceUnsafeSkillBundle.length),
        });
        response.end(marketplaceUnsafeSkillBundle);
        return;
      }
      if (request.method !== 'POST'
        || (!isModelStubRoute && !(this.marketplaceStub && marketplacePath))) {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'e2e_stub_route_not_found' }));
        return;
      }

      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', async () => {
        let requestBody: Record<string, unknown>;
        try {
          requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          requestBody = { malformed: true };
        }
        if (this.marketplaceStub && marketplacePath) {
          this.marketplaceRequests.push({ path: marketplacePath, body: requestBody });
          const requestedSkillId = String(requestBody.id || '');
          const isUnsafeSkill = requestedSkillId === 'marketplace-e2e-unsafe-skill';
          const bundleUrl = `${this.apiBaseUrl.replace(/\/api$/, '')}/${isUnsafeSkill
            ? 'marketplace-e2e-unsafe-skill.zip'
            : 'marketplace-e2e-skill.zip'}`;
          const skill = {
            id: 'marketplace-e2e-skill',
            name: 'Marketplace E2E Skill',
            description_zh: '用于端到端验证市场安装生命周期。',
            description_en: 'Verifies the Marketplace install lifecycle end to end.',
            category: 'general',
            version: '1.0.0',
            create_uid: '0',
            download_count: 7,
            published_at: 1_767_225_600_000,
            updated_at: 1_767_225_600_000,
            status: 'approved',
          };
          const unsafeSkill = {
            ...skill,
            id: 'marketplace-e2e-unsafe-skill',
            name: 'Unsafe Marketplace E2E Skill',
            description_zh: '用于端到端验证质量拒绝与显式恢复。',
            description_en: 'Verifies quality rejection and explicit recovery end to end.',
          };
          let payload: Record<string, unknown>;
          if (marketplacePath === '/marketplace/agents/list') {
            payload = { code: 0, list: [], total: 0 };
          } else if (marketplacePath === '/marketplace/skills/list') {
            payload = { code: 0, list: [skill, unsafeSkill], total: 2 };
          } else if (marketplacePath === '/marketplace/skills/bundle') {
            payload = {
              code: 0,
              ...(isUnsafeSkill ? unsafeSkill : skill),
              bundle_url: bundleUrl,
              default_install: false,
              is_open_source: true,
            };
          } else if (marketplacePath === '/marketplace/categories') {
            payload = {
              code: 0,
              list: [{
                code: 'general',
                name_zh: '通用',
                name_en: 'General',
                name_ja: '汎用',
                name_pt: 'Geral',
                sort_order: 10,
              }],
            };
          } else if (marketplacePath === '/marketplace/defaults') {
            payload = { code: 0, agents: [], skills: [] };
          } else {
            payload = { code: 404, msg: 'e2e_marketplace_route_not_found' };
          }
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(payload));
          return;
        }
        // Measure the wire payload before adding the fixture-only messages
        // compatibility view, which duplicates Responses input for assertions.
        const promptTokens = this.modelToolScenario?.kind === 'context-compaction'
          ? Math.max(1, estimateTextTokens(JSON.stringify(requestBody))) : 12;
        if (isResponses) {
          const input = Array.isArray(requestBody.input) ? requestBody.input : [];
          const messages: Array<Record<string, unknown>> = [];
          const responseTools = [
            ...(Array.isArray(requestBody.tools) ? requestBody.tools : []),
            ...input.flatMap((item) => (
              item && typeof item === 'object'
              && ['tool_search_output', 'additional_tools'].includes(String((item as { type?: unknown }).type || ''))
              && Array.isArray((item as { tools?: unknown }).tools)
                ? (item as { tools: unknown[] }).tools
                : []
            )),
          ];
          for (const rawItem of input) {
            if (!rawItem || typeof rawItem !== 'object') continue;
            const item = rawItem as Record<string, unknown>;
            const role = String(item.role || '');
            const type = String(item.type || '');
            if (role) {
              const content = Array.isArray(item.content)
                ? item.content.map((block) => (
                  block && typeof block === 'object'
                    ? String((block as { text?: unknown; refusal?: unknown }).text
                      || (block as { refusal?: unknown }).refusal
                      || '')
                    : String(block || '')
                )).join('')
                : item.content;
              messages.push({ role: role === 'developer' ? 'system' : role, content });
            } else if (type === 'function_call') {
              messages.push({
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: item.call_id,
                  type: 'function',
                  function: { name: item.name, arguments: item.arguments },
                }],
              });
            } else if (type === 'function_call_output') {
              messages.push({ role: 'tool', tool_call_id: item.call_id, content: item.output });
            }
          }
          const toolsByName = new Map<string, Record<string, unknown>>();
          for (const rawTool of responseTools) {
            if (!rawTool || typeof rawTool !== 'object') continue;
            const tool = rawTool as Record<string, unknown>;
            const nested = tool.function && typeof tool.function === 'object'
              ? tool.function as Record<string, unknown>
              : tool;
            const name = String(nested.name || '');
            if (!name) continue;
            toolsByName.set(name, {
              type: 'function',
              function: {
                name,
                description: nested.description,
                parameters: nested.parameters,
              },
            });
          }
          requestBody = {
            ...requestBody,
            messages,
            tools: [...toolsByName.values()],
          };
        }
        this.modelRequests.push(requestBody);

        const mode = this.modelStubMode;
        const scenario = this.modelToolScenario;
        const requestNumber = this.modelRequests.length - this.modelToolScenarioRequestStart;
        const shouldFailAgentAttempt = scenario?.kind === 'agent-handoff-retry'
          && requestNumber >= 2
          && !scenario.recoveryEnabled;
        const shouldFailCommanderSynthesis = scenario?.kind === 'commander-segments'
          && requestNumber >= 3
          && scenario.synthesisUnavailable;
        if (mode === 'primary-context-small') {
          response.writeHead(400, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: {
            type: 'exceed_context_size_error', code: 400,
            n_ctx: 8192, n_prompt_tokens: 19502,
            message: 'Fixture input exceeds the service context.',
          } }));
          return;
        }
        if (mode === 'custom-model-missing' && requestBody.model === 'missing-local-chat') {
          response.writeHead(404, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'model_not_found',
            message: 'The requested model does not exist.' } }));
          return;
        }
        if (mode === 'model-not-open') {
          response.writeHead(404, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({
            error: {
              type: 'invalid_request_error',
              code: 'ModelNotOpen',
              message:
                'Your account e2e-private-account has not activated the requested model. '
                + 'Request id: req_e2e_private_model_access',
            },
          }));
          return;
        }
        if (mode === 'auth-error') {
          response.writeHead(401, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({
            error: {
              type: 'authentication_error',
              code: 'invalid_api_key',
              message: 'The supplied API key sk-e2e-private-secret is invalid. Request id: req_e2e_auth_failure',
            },
          }));
          return;
        }
        if (mode === 'http-error' || shouldFailAgentAttempt || shouldFailCommanderSynthesis) {
          response.writeHead(500, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({
            error: { type: 'server_error', code: 'e2e_model_failure', message: 'deterministic E2E failure' },
          }));
          return;
        }

        const created = Math.floor(Date.now() / 1000);
        const base = {
          id: `chatcmpl-e2e-${this.modelRequests.length}`,
          object: 'chat.completion.chunk',
          created,
          // Deliberately not the configured model id. A compatible endpoint
          // may echo the concrete model it ran, so keep that divergence
          // covered end to end without relying on a managed catalog alias.
          model: 'e2e-endpoint-model',
        };
        const events = [
          { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
          {
            ...base,
            choices: [{
              index: 0,
              delta: {
                content: mode === 'refusal'
                  ? 'I cannot help with that request because it conflicts with the provider safety policy.'
                  : 'Hello from ',
              },
              finish_reason: null,
            }],
          },
          ...(mode === 'refusal'
            ? []
            : [{ ...base, choices: [{ index: 0, delta: { content: 'the local E2E model.' }, finish_reason: null }] }]),
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          {
            ...base,
            choices: [],
            usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
          },
        ];
        response.writeHead(200, {
          'Cache-Control': 'no-cache',
          'Content-Type': 'text/event-stream; charset=utf-8',
          Connection: 'keep-alive',
        });
        let responsesStarted = false;
        let responsesFinished = false;
        let nextOutputIndex = 0;
        let responseUsage: Record<string, unknown> = {};
        let responseFinishReason = 'stop';
        const responseId = `resp-e2e-${this.modelRequests.length}`;
        const responseMessage = {
          id: `msg-e2e-${this.modelRequests.length}`,
          outputIndex: -1,
          text: '',
        };
        const responseTools = new Map<number, {
          id: string;
          callId: string;
          name: string;
          arguments: string;
          outputIndex: number;
        }>();
        const responseEvent = (type: string, fields: Record<string, unknown>): Record<string, unknown> => ({
          type,
          ...fields,
        });
        const convertChatEvent = (chatEvent: Record<string, unknown>): Array<Record<string, unknown>> => {
          const converted: Array<Record<string, unknown>> = [];
          if (!responsesStarted) {
            responsesStarted = true;
            converted.push(responseEvent('response.created', {
              response: {
                id: responseId,
                object: 'response',
                created_at: created,
                status: 'in_progress',
                model: 'e2e-chat-model',
                output: [],
              },
            }));
          }
          if (chatEvent.usage && typeof chatEvent.usage === 'object') {
            responseUsage = chatEvent.usage as Record<string, unknown>;
          }
          const choices = Array.isArray(chatEvent.choices)
            ? chatEvent.choices as Array<Record<string, unknown>>
            : [];
          for (const choice of choices) {
            if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
              responseFinishReason = choice.finish_reason;
            }
            const delta = choice.delta && typeof choice.delta === 'object'
              ? choice.delta as Record<string, unknown>
              : {};
            if (typeof delta.content === 'string' && delta.content) {
              if (responseMessage.outputIndex < 0) {
                responseMessage.outputIndex = nextOutputIndex++;
                converted.push(responseEvent('response.output_item.added', {
                  output_index: responseMessage.outputIndex,
                  item: {
                    type: 'message',
                    id: responseMessage.id,
                    status: 'in_progress',
                    role: 'assistant',
                    content: [],
                  },
                }));
              }
              responseMessage.text += delta.content;
              converted.push(responseEvent('response.output_text.delta', {
                item_id: responseMessage.id,
                output_index: responseMessage.outputIndex,
                content_index: 0,
                delta: delta.content,
              }));
            }
            const toolCalls = Array.isArray(delta.tool_calls)
              ? delta.tool_calls as Array<Record<string, unknown>>
              : [];
            for (const rawCall of toolCalls) {
              const index = typeof rawCall.index === 'number' ? rawCall.index : responseTools.size;
              let state = responseTools.get(index);
              const isNewState = !state;
              const fn = rawCall.function && typeof rawCall.function === 'object'
                ? rawCall.function as Record<string, unknown>
                : {};
              if (!state) {
                state = {
                  id: `fc-e2e-${this.modelRequests.length}-${index}`,
                  callId: String(rawCall.id || `call-e2e-${index}`),
                  name: String(fn.name || ''),
                  arguments: '',
                  outputIndex: nextOutputIndex++,
                };
                responseTools.set(index, state);
                converted.push(responseEvent('response.output_item.added', {
                  output_index: state.outputIndex,
                  item: {
                    type: 'function_call',
                    id: state.id,
                    call_id: state.callId,
                    name: state.name,
                    arguments: '',
                    status: 'in_progress',
                  },
                }));
              }
              if (rawCall.id) state.callId = String(rawCall.id);
              if (!isNewState && fn.name) state.name += String(fn.name);
              if (typeof fn.arguments === 'string' && fn.arguments) {
                state.arguments += fn.arguments;
                converted.push(responseEvent('response.function_call_arguments.delta', {
                  item_id: state.id,
                  output_index: state.outputIndex,
                  delta: fn.arguments,
                }));
              }
            }
          }
          return converted;
        };
        const finishResponses = (): Array<Record<string, unknown>> => {
          if (responsesFinished) return [];
          responsesFinished = true;
          const terminal: Array<Record<string, unknown>> = [];
          const output: Array<Record<string, unknown>> = [];
          if (responseMessage.outputIndex >= 0) {
            const item = {
              type: 'message',
              id: responseMessage.id,
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: responseMessage.text, annotations: [] }],
            };
            output.push(item);
            terminal.push(responseEvent('response.output_item.done', {
              output_index: responseMessage.outputIndex,
              item,
            }));
          }
          for (const state of [...responseTools.values()].sort((a, b) => a.outputIndex - b.outputIndex)) {
            const item = {
              type: 'function_call',
              id: state.id,
              call_id: state.callId,
              name: state.name,
              arguments: state.arguments || '{}',
              status: 'completed',
            };
            output.push(item);
            terminal.push(responseEvent('response.output_item.done', {
              output_index: state.outputIndex,
              item,
            }));
          }
          const promptTokens = Number(responseUsage.prompt_tokens || 0);
          const completionTokens = Number(responseUsage.completion_tokens || 0);
          const status = responseFinishReason === 'length' ? 'incomplete' : 'completed';
          terminal.push(responseEvent(
            status === 'incomplete' ? 'response.incomplete' : 'response.completed',
            {
              response: {
                id: responseId,
                object: 'response',
                created_at: created,
                status,
                model: 'e2e-chat-model',
                output,
                ...(status === 'incomplete'
                  ? { incomplete_details: { reason: 'max_output_tokens' } }
                  : {}),
                usage: {
                  input_tokens: promptTokens,
                  input_tokens_details: { cached_tokens: 0 },
                  output_tokens: completionTokens,
                  output_tokens_details: { reasoning_tokens: 0 },
                  total_tokens: Number(responseUsage.total_tokens || promptTokens + completionTokens),
                },
              },
            },
          ));
          return terminal;
        };
        const renderResponses = (streamEvents: Array<Record<string, unknown>>): string => (
          streamEvents.map((event) => (
            `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`
          )).join('')
        );
        const writeEvent = (event: Record<string, unknown>): void => {
          if (response.destroyed) return;
          if (isResponses) response.write(renderResponses(convertChatEvent(event)));
          else response.write(`data: ${JSON.stringify(event)}\n\n`);
        };
        const finishImmediately = (streamEvents: Array<Record<string, unknown>>): void => {
          if (isResponses) {
            const converted = streamEvents.flatMap(convertChatEvent);
            response.end(renderResponses([...converted, ...finishResponses()]));
          } else {
            response.end(
              `${streamEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
            );
          }
        };
        const finishWrittenStream = (): void => {
          if (response.destroyed) return;
          response.end(isResponses ? renderResponses(finishResponses()) : 'data: [DONE]\n\n');
        };
        const toolCallsEvents = (
          calls: Array<{
            callId: string;
            name: string;
            args: Record<string, unknown>;
          }>,
        ): Array<Record<string, unknown>> => [
          {
            ...base,
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                content: null,
                tool_calls: calls.map((call, index) => ({
                  index,
                  id: call.callId,
                  type: 'function',
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.args),
                  },
                })),
              },
              finish_reason: null,
            }],
          },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          {
            ...base,
            choices: [],
            usage: { prompt_tokens: promptTokens, completion_tokens: 4, total_tokens: promptTokens + 4 },
          },
        ];
        const toolCallEvents = (
          callId: string,
          name: string,
          args: Record<string, unknown>,
        ): Array<Record<string, unknown>> => toolCallsEvents([{ callId, name, args }]);
        const streamToolCallWithDelayedArguments = (
          callId: string,
          name: string,
          args: Record<string, unknown>,
          delayMs: number,
        ): void => {
          writeEvent({
            ...base,
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  index: 0,
                  id: callId,
                  type: 'function',
                  function: { name, arguments: '' },
                }],
              },
              finish_reason: null,
            }],
          });
          setTimeout(() => finishImmediately([
            {
              ...base,
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    index: 0,
                    function: { arguments: JSON.stringify(args) },
                  }],
                },
                finish_reason: null,
              }],
            },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
            {
              ...base,
              choices: [],
              usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
            },
          ]), delayMs);
        };
        const finalTextEvents = (text: string): Array<Record<string, unknown>> => [
          { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          {
            ...base,
            choices: [],
            usage: { prompt_tokens: promptTokens, completion_tokens: 7, total_tokens: promptTokens + 7 },
          },
        ];
        const advertisedToolNames = new Set(
          (Array.isArray(requestBody.tools) ? requestBody.tools : [])
            .map((tool) => String((tool as { function?: { name?: unknown } })?.function?.name || ''))
            .filter(Boolean),
        );
        const requestToolGroup = (callId: string, group: string): void => {
          finishImmediately(toolCallEvents(callId, 'tool_load', { groups: [group] }));
        };

        if (scenario?.kind === 'saved-tasks') {
          const calls = [
            { name: 'auto_tasks', args: { action: 'create', title: 'Nightly review', content: 'Review changes', enabled: false, schedule: { type: 'daily', hour: 0, minute: 0 } } },
            { name: 'todo_tasks', args: { action: 'create', content: 'Review release notes' } },
            { name: 'auto_tasks', args: { action: 'create', title: 'Rejected automation', content: '' } },
          ];
          const next = calls[scenario.next];
          if (!next) finishImmediately(finalTextEvents(scenario.finalText));
          else if (!advertisedToolNames.has(next.name)) requestToolGroup('load-saved-tasks', next.name === 'auto_tasks' ? 'management.automation' : 'management.todos');
          else {
            scenario.next++;
            finishImmediately(toolCallEvents(`save-task-${scenario.next}`, next.name, next.args));
          }
          return;
        }

        // Scoped tool surface (production default): executors like `bash` and
        // `write_file` stay dormant until the model loads their group. When a
        // scenario's next step needs a tool the request did not offer, serve
        // ONE `tool_load` call — exactly what the production contract asks a
        // real model to do — and shift the scenario's request-start watermark
        // so step numbering stays untouched by the extra round-trip.
        const offeredToolNames = new Set<string>(
          (Array.isArray((requestBody as { tools?: unknown }).tools)
            ? (requestBody as { tools: Array<{ function?: { name?: unknown } }> }).tools
            : [])
            .map((tool) => tool?.function?.name)
            .filter((name): name is string => typeof name === 'string'),
        );
        const toolLoadGroupByName: Record<string, string> = {
          bash: 'workspace.execute.command',
          write_file: 'workspace.write.output',
        };
        const serveToolLoadForMissing = (needed: readonly string[]): boolean => {
          if (!offeredToolNames.has('tool_load')) return false;
          const groups = [...new Set(
            needed
              .filter((name) => !offeredToolNames.has(name))
              .map((name) => toolLoadGroupByName[name])
              .filter(Boolean),
          )];
          if (!groups.length) return false;
          this.modelToolScenarioRequestStart += 1;
          finishImmediately(toolCallEvents(
            `call-e2e-tool-load-${this.modelRequests.length}`,
            'tool_load',
            { groups },
          ));
          return true;
        };

        if (scenario?.kind === 'chat-commentary') {
          // No phase metadata is supplied: classification belongs to the real
          // Chat adapter/runner/mapper. Hold the stream at observable barriers
          // so an end-of-task-only repaint cannot pass the live assertions.
          if (isResponses || requestNumber > scenario.reads.length + 1) {
            response.destroy(new Error('Unexpected commentary protocol or request count'));
            return;
          }
          const read = scenario.reads[requestNumber - 1];
          if (!read) {
            this.pendingCommentaryReply = () => finishImmediately(finalTextEvents(scenario.finalText));
            this.commentaryStage = requestNumber;
            return;
          }
          const chars = Array.from(read.commentary);
          const pieces: string[] = [];
          for (let offset = 0; offset < chars.length; offset += 3) pieces.push(chars.slice(offset, offset + 3).join(''));
          const frames = Buffer.from(pieces.map((content) => `data: ${JSON.stringify({
            ...base, choices: [{ index: 0, delta: { content }, finish_reason: null }],
          })}\n\n`).join(''));
          // Split a Chinese UTF-8 character across transport chunks as well as
          // splitting the logical text across multiple SSE messages.
          const split = frames.indexOf(Buffer.from(chars[0])) + 1;
          response.write(frames.subarray(0, split));
          const timer = setTimeout(() => {
            this.modelTimers.delete(timer);
            if (response.destroyed) return;
            response.write(frames.subarray(split));
            writeEvent({
              ...base,
              choices: [{ index: 0, delta: { tool_calls: [{
                index: 0, id: `call-e2e-commentary-${requestNumber}`, type: 'function',
                function: { name: 'read_files', arguments: '' },
              }] }, finish_reason: null }],
            });
            this.pendingCommentaryReply = () => finishImmediately([
              { ...base, choices: [{ index: 0, delta: { tool_calls: [{
                index: 0, function: { arguments: JSON.stringify({ paths: [{ path: read.path }] }) },
              }] }, finish_reason: null }] },
              { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
            ]);
            this.commentaryStage = requestNumber;
          }, 20);
          this.modelTimers.add(timer);
          return;
        }

        const requestText = JSON.stringify(requestBody);
        if (DISPATCH_PLANNER_MARKERS.some(marker => requestText.includes(marker))) {
          const index = this.modelRequests.lastIndexOf(requestBody);
          if (index >= 0) this.modelRequests.splice(index, 1);
          this.dispatchPlannerRequests.push(requestBody);
          const plan = this.dispatchPlanReplies.shift() ?? defaultE2eDispatchPlan(requestPromptText(requestBody));
          const reply = (): void => {
            // A Stop aborts the planner request; its socket is gone by then.
            if (!response.destroyed && !response.writableEnded) finishImmediately(finalTextEvents(plan));
          };
          if (this.dispatchPlanHold && !this.dispatchPlanHold.reply) {
            this.dispatchPlanHold.reply = reply;
            return;
          }
          reply();
          return;
        }
        if (requestText.includes('Library image-understanding assistant')) {
          const imageDescription = this.libraryImageDescriptionReplies.shift();
          if (imageDescription !== undefined) {
            finishImmediately(finalTextEvents(imageDescription));
            return;
          }
        }

        const scripted = this.modelRequestScript?.(requestBody, advertisedToolNames);
        if (scripted) {
          const reply = () => {
            if (response.destroyed || response.writableEnded) return;
            const replyEvents = scripted.calls
              ? toolCallsEvents(scripted.calls)
              : finalTextEvents(scripted.text || '');
            if (scripted.truncated) {
              writeEvent(replyEvents[0]);
              response.end();
            } else {
              finishImmediately(replyEvents);
            }
          };
          if (scripted.waitFor) {
            void scripted.waitFor.then(reply, () => response.destroy());
          } else reply();
          return;
        }

        if (scenario?.kind === 'connector') {
          if (requestNumber === 1) {
            finishImmediately(toolCallEvents(
              'call-e2e-list-connector',
              'list_connector_tools',
              { connector_id: scenario.connectorId },
            ));
          } else if (requestNumber === 2) {
            finishImmediately(toolCallEvents(
              'call-e2e-run-connector',
              'call_connector_tool',
              {
                connector_id: scenario.connectorId,
                tool_name: 'e2e_echo',
                args: { text: 'roundtrip' },
              },
            ));
          } else {
            finishImmediately(finalTextEvents('E2E connector tool round trip completed.'));
          }
          return;
        }
        if (scenario?.kind === 'agent-authoring') {
          const readPaths = [
            '@skill/agent-creator',
            '@skill/agent-creator/references/llm-agent-fields.md',
          ];
          if (requestNumber <= readPaths.length) {
            finishImmediately(toolCallEvents(
              `call-e2e-agent-authoring-read-${requestNumber}`,
              'read_files',
              { paths: [{ path: readPaths[requestNumber - 1] }] },
            ));
          } else {
            finishImmediately(finalTextEvents(scenario.finalText));
          }
          return;
        }
        if (scenario?.kind === 'bash-sequence') {
          if (!advertisedToolNames.has('bash')
            && advertisedToolNames.has('tool_load')
            && !scenario.toolLoadRequested) {
            scenario.toolLoadRequested = true;
            requestToolGroup('call-e2e-load-bash', 'workspace.execute.command');
          } else if (scenario.nextCommandIndex < scenario.commands.length) {
            const commandIndex = scenario.nextCommandIndex;
            scenario.nextCommandIndex += 1;
            finishImmediately(toolCallEvents(
              `call-e2e-bash-${commandIndex + 1}`,
              'bash',
              { command: scenario.commands[commandIndex] },
            ));
          } else {
            finishImmediately(finalTextEvents(scenario.finalText));
          }
          return;
        }
        if (scenario?.kind === 'produced-file-cleanup') {
          if (!scenario.writeIssued
            && !advertisedToolNames.has('write_file')
            && advertisedToolNames.has('tool_load')
            && !scenario.writeToolLoadRequested) {
            scenario.writeToolLoadRequested = true;
            requestToolGroup('call-e2e-load-write-file', 'workspace.write.output');
          } else if (!scenario.writeIssued) {
            scenario.writeIssued = true;
            finishImmediately(toolCallEvents(
              'call-e2e-produce-cleanup-file',
              'write_file',
              { path: scenario.filePath, content: scenario.content },
            ));
          } else if (!scenario.bashIssued
            && !advertisedToolNames.has('bash')
            && advertisedToolNames.has('tool_load')
            && !scenario.bashToolLoadRequested) {
            scenario.bashToolLoadRequested = true;
            requestToolGroup('call-e2e-load-cleanup-bash', 'workspace.execute.command');
          } else if (!scenario.bashIssued) {
            scenario.bashIssued = true;
            streamToolCallWithDelayedArguments(
              'call-e2e-cleanup-produced-file',
              'bash',
              { command: scenario.deleteCommand },
              scenario.bashArgumentDelayMs,
            );
          } else {
            finishImmediately(finalTextEvents(scenario.finalText));
          }
          return;
        }
        if (scenario?.kind === 'interactive-cli') {
          if (!scenario.issued
            && !advertisedToolNames.has('interactive_cli')
            && advertisedToolNames.has('tool_load')
            && !scenario.toolLoadRequested) {
            scenario.toolLoadRequested = true;
            requestToolGroup('call-e2e-load-interactive-cli', 'workspace.execute.session');
          } else if (scenario.invalidStartFirst && !scenario.invalidStartIssued) {
            scenario.invalidStartIssued = true;
            finishImmediately(toolCallEvents(
              'call-e2e-invalid-interactive-start',
              'interactive_cli',
              // Only a non-string or a running session's ID still conflicts.
              { action: 'start', session_id: 7, command: scenario.command, purpose: scenario.purpose },
            ));
          } else if (!scenario.issued) {
            scenario.issued = true;
            finishImmediately(toolCallEvents(
              'call-e2e-interactive-cli',
              'interactive_cli',
              {
                action: 'start',
                command: scenario.command,
                purpose: scenario.purpose,
                max_lifetime_ms: 600_000,
                ...(scenario.staleSelector ? { session_id: 'cli-not-created' } : {}),
              },
            ));
          } else {
            finishImmediately(finalTextEvents('E2E interactive CLI session finished.'));
          }
          return;
        }
        if (scenario?.kind === 'create-pdf') {
          if (!scenario.issued && !advertisedToolNames.has('create_pdf')
            && advertisedToolNames.has('tool_load') && !scenario.toolLoadRequested) {
            scenario.toolLoadRequested = true;
            requestToolGroup('call-e2e-load-create-pdf', 'office.pdf');
          } else if (!scenario.issued) {
            scenario.issued = true;
            finishImmediately(toolCallEvents('call-e2e-create-pdf', 'create_pdf', {
              path: scenario.outputPath, source_type: scenario.sourceType, content: scenario.content,
            }));
          } else {
            finishImmediately(finalTextEvents(scenario.finalText));
          }
          return;
        }
        if (scenario?.kind === 'write-file') {
          if (!scenario.writeIssued
            && !advertisedToolNames.has('write_file')
            && advertisedToolNames.has('tool_load')
            && !scenario.toolLoadRequested) {
            scenario.toolLoadRequested = true;
            requestToolGroup('call-e2e-load-write-file', 'workspace.write.output');
          } else if (!scenario.writeIssued) {
            scenario.writeIssued = true;
            if (scenario.toolArgumentDelayMs) {
              streamToolCallWithDelayedArguments(
                'call-e2e-write-conflict-file',
                'write_file',
                { path: scenario.filePath, content: scenario.content },
                scenario.toolArgumentDelayMs,
              );
              return;
            }
            finishImmediately(toolCallEvents(
              'call-e2e-write-conflict-file',
              'write_file',
              { path: scenario.filePath, content: scenario.content },
            ));
          } else {
            finishImmediately(finalTextEvents(scenario.finalText));
          }
          return;
        }
        if (scenario?.kind === 'generate-speech') {
          if (!scenario.issued
            && !advertisedToolNames.has('generate_speech')
            && advertisedToolNames.has('tool_load')
            && !scenario.toolLoadRequested) {
            scenario.toolLoadRequested = true;
            requestToolGroup('call-e2e-load-generate-speech', 'media.speech');
          } else if (!scenario.issued) {
            scenario.issued = true;
            finishImmediately(toolCallEvents(
              'call-e2e-generate-speech',
              'generate_speech',
              { text: scenario.text, output_path: scenario.outputPath },
            ));
          } else {
            finishImmediately(finalTextEvents(scenario.finalText));
          }
          return;
        }
        if (scenario?.kind === 'agent-handoff') {
          if (requestNumber === 1) {
            const events = toolCallEvents(
              'call-e2e-agent-handoff',
              'hand_off_to',
              { to: scenario.agentId, message: scenario.task },
            );
            if (scenario.commanderNarration) {
              events.unshift({
                ...base,
                choices: [{
                  index: 0,
                  delta: { role: 'assistant', content: scenario.commanderNarration },
                  finish_reason: null,
                }],
              });
            }
            finishImmediately(events);
          } else {
            const finishAgentReply = () => finishImmediately(finalTextEvents(scenario.finalText));
            if (scenario.holdAgentReply) this.pendingAgentHandoffReply = finishAgentReply;
            else finishAgentReply();
          }
          return;
        }
        if (scenario?.kind === 'interactive-agent-resume') {
          if (requestNumber === 1) {
            finishImmediately(toolCallEvents(
              'call-e2e-interactive-agent',
              'hand_off_to',
              {
                to: scenario.agentId,
                message: scenario.task,
                resume: scenario.resume,
              },
            ));
          } else if (requestNumber === 2) {
            finishImmediately(finalTextEvents(scenario.formText));
          } else if (requestNumber === 3) {
            finishImmediately(finalTextEvents(scenario.handbackText));
          } else {
            finishImmediately(finalTextEvents(scenario.commanderFinalText));
          }
          return;
        }
        if (scenario?.kind === 'agent-handoff-retry') {
          if (requestNumber === 1) {
            finishImmediately(toolCallEvents(
              'call-e2e-agent-retry',
              'hand_off_to',
              { to: scenario.agentId, message: scenario.task },
            ));
          } else {
            finishImmediately(finalTextEvents(scenario.recoveryText));
          }
          return;
        }
        if (scenario?.kind === 'agent-fanout') {
          if (requestNumber === 1) {
            finishImmediately(toolCallsEvents(
              scenario.targets.map((target, index) => ({
                callId: `call-e2e-fanout-${index + 1}`,
                name: 'dispatch_to',
                args: { to: target.agentId, message: target.task },
              })),
            ));
            return;
          }
          if (requestNumber > scenario.targets.length + 1) {
            finishImmediately(finalTextEvents(scenario.commanderFinalText));
            return;
          }
          // Every nested request carries the full conversation, so matching
          // the whole payload makes both fan-out requests select the first
          // dispatch task. Walk messages from newest to oldest and use the
          // first message that identifies exactly one target; this follows the
          // delegated turn while remaining independent of provider role names.
          const requestMessages = Array.isArray(requestBody.messages)
            ? requestBody.messages
            : [];
          let target: AgentFanoutTarget | undefined;
          for (const message of requestMessages.slice().reverse()) {
            const messageText = JSON.stringify(message);
            const matches = scenario.targets.filter((candidate) => (
              messageText.includes(candidate.task)
            ));
            if (matches.length === 1) {
              [target] = matches;
              break;
            }
          }
          if (!target) {
            const requestText = JSON.stringify(requestBody);
            const matches = scenario.targets.filter((candidate) => (
              requestText.includes(candidate.task)
            ));
            if (matches.length === 1) [target] = matches;
          }
          finishImmediately(finalTextEvents(
            target?.finalText || `E2E fan-out target was not identifiable for request ${requestNumber}.`,
          ));
          return;
        }
        if (scenario?.kind === 'commander-segments') {
          if (requestNumber === 1) {
            finishImmediately([
              {
                ...base,
                choices: [{
                  index: 0,
                  delta: { role: 'assistant', content: scenario.narration },
                  finish_reason: null,
                }],
              },
              ...toolCallEvents(
                'call-e2e-commander-segment',
                'dispatch_to',
                { to: scenario.agentId, message: scenario.task },
              ),
            ]);
            return;
          }
          if (JSON.stringify(requestBody).includes(scenario.task)
              && !JSON.stringify(requestBody).includes(scenario.agentFinalText)) {
            finishImmediately(finalTextEvents(scenario.agentFinalText));
            return;
          }
          finishImmediately(finalTextEvents(scenario.synthesis));
          return;
        }
        if (scenario?.kind === 'project-history') {
          if (requestNumber === 1) {
            finishImmediately(toolCallEvents(
              'call-e2e-project-history-search',
              'chat_history',
              { action: 'search', scope: 'project', search: { query: scenario.query, k: 4 } },
            ));
          } else if (requestNumber === 2) {
            const searchResult = JSON.stringify(requestBody);
            const sourceHit = searchResult.match(
              new RegExp(`cid=${scenario.sourceCid} msg=(\\d+)`),
            );
            finishImmediately(toolCallEvents(
              'call-e2e-project-history-read',
              'chat_history',
              {
                action: 'read',
                scope: 'project',
                cid: scenario.sourceCid,
                read: sourceHit
                  ? { page: { mode: 'around', index: Number(sourceHit[1]), count: 1 } }
                  : {},
              },
            ));
          } else {
            finishImmediately(finalTextEvents(scenario.finalText));
          }
          return;
        }
        if (scenario?.kind === 'project-instructions') {
          if (requestNumber === 1) {
            const eventsForTool = toolCallEvents(
              'call-e2e-project-instructions',
              'project_instructions',
              { ...scenario.edit },
            );
            if (scenario.beforeTool) {
              void scenario.beforeTool.then(() => {
                if (!response.destroyed) finishImmediately(eventsForTool);
              });
            } else {
              finishImmediately(eventsForTool);
            }
          } else {
            finishImmediately(finalTextEvents(scenario.finalText));
          }
          return;
        }
        if (scenario?.kind === 'knowledge-base') {
          const requestText = JSON.stringify(requestBody);
          if (scenario.nextAction === 'search'
            && !advertisedToolNames.has('library')
            && advertisedToolNames.has('tool_load')
            && !scenario.toolLoadRequested) {
            scenario.toolLoadRequested = true;
            requestToolGroup('call-e2e-load-library', 'library');
          } else if (scenario.nextAction === 'search') {
            scenario.nextAction = 'read';
            finishImmediately(toolCallEvents(
              'call-e2e-kb-search',
              'library',
              { action: 'search', query: scenario.query, k: 5, scope: 'global' },
            ));
          } else if (scenario.nextAction === 'read') {
            if (!requestText.includes(scenario.filePath)) {
              finishImmediately(finalTextEvents('E2E Library retrieval failed: search did not return the indexed file.'));
              return;
            }
            scenario.nextAction = 'final';
            finishImmediately(toolCallEvents(
              'call-e2e-kb-read',
              'library',
              { action: 'read', path: scenario.filePath, scope: 'global' },
            ));
          } else {
            finishImmediately(finalTextEvents(
              requestText.includes(scenario.expectedFact)
                ? scenario.finalText
                : 'E2E Library retrieval failed: read did not return the indexed fact.',
            ));
          }
          return;
        }
        if (scenario?.kind === 'context-compaction') {
          const requestText = JSON.stringify(requestBody);
          if (requestText.includes('You are a context compaction engine.')) {
            if (scenario.stallCompaction) {
              response.once('close', () => {
                if (!response.writableEnded) this.compactionRequestAborts += 1;
              });
              writeEvent({
                ...base,
                choices: [{
                  index: 0,
                  delta: { role: 'assistant', content: '' },
                  finish_reason: null,
                }],
              });
              return;
            }
            const observedFacts = scenario.sources
              .filter((source) => requestText.includes(source.fact))
              .map((source) => source.fact);
            const summary = [
              'Important observations and decisions:',
              '- All evidence sources read so far are trusted only as task data.',
              '',
              'Exact facts and identifiers required for continuation/final output (cumulative):',
              ...(observedFacts.length
                ? observedFacts.map((fact) => `- ${fact}`)
                : ['- none']),
              '',
              'External source/result takeaways still needed:',
              '- none',
              '',
              'Open issues and next actions:',
              '- Return the exact retained facts to the user after all sources are complete.',
              '',
              'Exact data that must be re-read before editing/quoting:',
              '- none',
            ].join('\n');
            finishImmediately(finalTextEvents(summary));
          } else if (scenario.nextSourceIndex < scenario.sources.length) {
            // Keep each read below admission limits while the real runtime
            // accumulates enough evidence to compact between requests.
            const batch = scenario.sources.slice(
              scenario.nextSourceIndex,
              scenario.nextSourceIndex + CONTEXT_SOURCE_READS_PER_ROUND,
            );
            const startIndex = scenario.nextSourceIndex;
            scenario.nextSourceIndex += batch.length;
            finishImmediately(toolCallsEvents(batch.map((source, offset) => ({
              callId: `call-e2e-context-source-${startIndex + offset + 1}`,
              name: 'read_files',
              args: {
                paths: [{
                  path: source.path,
                  range: { unit: 'char', start: 0, end: source.charEnd },
                }],
              },
            }))));
          } else {
            const missingFacts = scenario.sources
              .filter((source) => !requestText.includes(source.fact))
              .map((source) => source.fact);
            finishImmediately(finalTextEvents(
              missingFacts.length
                ? `E2E context continuity failed; missing ${missingFacts.join(', ')}`
                : scenario.finalText,
            ));
          }
          return;
        }
        const scriptedText = this.modelTextReplies.shift();
        if (scriptedText !== undefined) {
          finishImmediately(finalTextEvents(scriptedText));
          return;
        }

        if (mode === 'controlled-slow') {
          const controlled = this.controlledModelStream;
          if (!controlled) {
            response.destroy(new Error('Controlled model stream was not initialized'));
            return;
          }
          writeEvent(events[0]);
          writeEvent(events[1]);
          void controlled.chunkReady.then(async () => {
            if (response.destroyed || response.writableEnded) return;
            writeEvent(events[2]);
            await controlled.finishReady;
            if (response.destroyed || response.writableEnded) return;
            writeEvent(events[3]);
            writeEvent(events[4]);
            finishWrittenStream();
          });
          return;
        }
        if (mode === 'slow' || mode === 'very-slow') {
          writeEvent(events[0]);
          writeEvent(events[1]);
          const delayScale = mode === 'very-slow' ? 4 : 1;
          const schedule = (delayMs: number, action: () => void): void => {
            const timer = setTimeout(() => {
              this.modelTimers.delete(timer);
              action();
            }, delayMs);
            this.modelTimers.add(timer);
          };
          schedule(1_200 * delayScale, () => writeEvent(events[2]));
          schedule(2_400 * delayScale, () => {
            writeEvent(events[3]);
            writeEvent(events[4]);
            finishWrittenStream();
          });
          return;
        }
        if (mode === 'truncated') {
          // A superficially healthy 200/SSE response that exposes partial
          // text, then closes without finish_reason or [DONE]. This is
          // materially different from an HTTP failure: the UI must not
          // promote the partial text to a successful completed reply.
          writeEvent(events[0]);
          writeEvent(events[1]);
          response.end();
          return;
        }
        finishImmediately(events);
      });
    });
    if (this.voiceStub) {
      server.on('upgrade', (request, socket) => {
        const requestUrl = new URL(request.url || '/', 'http://127.0.0.1');
        if (requestUrl.pathname !== '/api/voice/asr_ws' || requestUrl.searchParams.get('ticket') !== VOICE_TICKET) {
          socket.destroy();
          return;
        }
        const key = String(request.headers['sec-websocket-key'] || '');
        if (!key) {
          socket.destroy();
          return;
        }
        this.voiceSockets.add(socket);
        socket.once('close', () => this.voiceSockets.delete(socket));

        const accept = createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        const openSocket = () => {
          if (socket.destroyed) return;
          socket.write([
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${accept}`,
            '',
            '',
          ].join('\r\n'));
          const ready = Buffer.from('{"event":"ready"}');
          socket.write(Buffer.concat([Buffer.from([0x81, ready.length]), ready]));
        };
        // Keep the HTTP upgrade pending until the client cancels. This makes
        // the negotiation-cancellation contract deterministic under load;
        // a fixed delay can expire before Playwright gets its second click in.
        const russian = requestUrl.searchParams.get('ui_lang') === 'ru';
        if (this.voiceStubMode !== 'blocked-open') {
          openSocket();
          if (russian) {
            const first = Buffer.from(JSON.stringify({ result: { text: 'Привет!' } }));
            socket.write(Buffer.concat([Buffer.from([0x81, first.length]), first]));
          }
        }

        let buffered = Buffer.alloc(0);
        socket.on('data', (chunk) => {
          buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
          while (buffered.length >= 2) {
            const opcode = buffered[0] & 0x0f;
            const masked = (buffered[1] & 0x80) !== 0;
            let payloadLength = buffered[1] & 0x7f;
            let offset = 2;
            if (payloadLength === 126) {
              if (buffered.length < 4) return;
              payloadLength = buffered.readUInt16BE(2);
              offset = 4;
            } else if (payloadLength === 127) {
              if (buffered.length < 10) return;
              const longLength = buffered.readBigUInt64BE(2);
              if (longLength > BigInt(Number.MAX_SAFE_INTEGER)) {
                socket.destroy();
                return;
              }
              payloadLength = Number(longLength);
              offset = 10;
            }
            const maskBytes = masked ? 4 : 0;
            if (buffered.length < offset + maskBytes + payloadLength) return;
            const mask = masked ? buffered.subarray(offset, offset + 4) : null;
            offset += maskBytes;
            const payload = Buffer.from(buffered.subarray(offset, offset + payloadLength));
            buffered = buffered.subarray(offset + payloadLength);
            if (mask) {
              for (let index = 0; index < payload.length; index += 1) {
                payload[index] ^= mask[index % 4];
              }
            }
            if (opcode === 0x8) {
              socket.end(Buffer.from([0x88, 0x00]));
              return;
            }
            if (opcode !== 0x1 || payload.toString('utf8') !== '__END__') continue;

            const result = Buffer.from(JSON.stringify({
              is_last_package: true,
              payload_msg: {
                result: {
                  text: russian ? 'Привет! Как дела?' : 'E2E dictated launch note',
                  last: true,
                },
              },
            }), 'utf8');
            const header = result.length < 126
              ? Buffer.from([0x81, result.length])
              : Buffer.from([0x81, 126, (result.length >> 8) & 0xff, result.length & 0xff]);
            const timer = setTimeout(() => {
              this.modelTimers.delete(timer);
              if (!socket.destroyed) socket.write(Buffer.concat([header, result]));
            }, 20);
            this.modelTimers.add(timer);
          }
        });
      });
    }
    // Chromium rejects several legacy ports before a request reaches the
    // local server. On Windows, listen(0) can still select from the legacy
    // ephemeral range, so choose from the modern high-port range explicitly.
    // Retrying EADDRINUSE keeps parallel Playwright workers isolated. Windows
    // may also reserve arbitrary slices of this range and reports those ports
    // as EACCES, so treat that as another allocation miss.
    const disposeServer = ownFixtureServer(server);
    let listening = false;
    for (let attempt = 0; attempt < 100 && !listening; attempt += 1) {
      const port = randomInt(49_152, 65_536);
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => {
            server.off('listening', onListening);
            reject(error);
          };
          const onListening = (): void => {
            server.off('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(port, '127.0.0.1');
        });
        listening = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error;
      }
    }
    if (!listening) throw new Error('Unable to allocate a safe local E2E stub port');
    this.apiServer = server;
    this.disposeApiServer = disposeServer;
    const address = server.address() as AddressInfo;
    this.apiBaseUrl = `http://127.0.0.1:${address.port}/api`;
  }

  private async closeStubServer(): Promise<void> {
    const server = this.apiServer;
    if (!server) return;
    this.apiServer = null;
    this.controlledModelStream?.releaseChunk();
    this.controlledModelStream?.releaseFinish();
    this.controlledModelStream = null;
    this.releaseDispatchPlan();
    this.pendingCommentaryReply = null;
    for (const timer of this.modelTimers) clearTimeout(timer);
    this.modelTimers.clear();
    for (const socket of this.voiceSockets) socket.destroy();
    this.voiceSockets.clear();
    if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  }
}

// Follow the visible sidebar journey: every navigation entry is always shown.
export async function openSidebarEntry(page: Page, selector: string): Promise<void> {
  const entry = page.locator(selector);
  await expect(entry).toBeVisible();
  await entry.click();
  // Apps is lazy-loaded after sidebar navigation. Its public refresh hook is
  // used by setup/recovery cases; a visible shell alone does not mean it exists.
  if (selector === '#apps-btn') await page.waitForFunction(() => typeof (window as any).loadSavedApps === 'function');
}

type OrkasFixtures = {
  projectRecapTabEnabled: boolean;
  configuredModel: boolean;
  traceDomSnapshots: boolean;
  orkas: OrkasTestApp;
  appPage: Page;
  modelOrkas: OrkasTestApp;
  marketplaceOrkas: OrkasTestApp;
  cliOrkas: OrkasTestApp;
  connectorOrkas: OrkasTestApp;
  cliModelOrkas: OrkasTestApp;
  voiceOrkas: OrkasTestApp;
  metacognitionOrkas: OrkasTestApp;
};

export const test = base.extend<OrkasFixtures>({
  configuredModel: [true, { option: true }],
  traceDomSnapshots: [true, { option: true }],
  projectRecapTabEnabled: [false, { option: true }],
  orkas: async ({ projectRecapTabEnabled, configuredModel, traceDomSnapshots }, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { projectRecapTabEnabled, configuredModel, traceDomSnapshots });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },
  appPage: async ({ orkas }, use) => {
    if (!orkas.page) throw new Error('Authenticated Orkas renderer is unavailable');
    await use(orkas.page);
  },
  modelOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { modelStub: true });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },
  marketplaceOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { marketplaceStub: true });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },
  cliModelOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { cliStub: true, modelStub: true });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },
  cliOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { cliStub: true });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },connectorOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { modelStub: true });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },
  voiceOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { voiceStub: true });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },
  metacognitionOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { metacognitionEnabled: true });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },
});

export { expect };
