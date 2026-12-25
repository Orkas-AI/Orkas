/**
 * Risk classifier for the `bash` tool, used by access modes that require
 * sensitive-operation approval (features/permissions.ts). It answers ONE question: "does this command
 * warrant a user confirmation before running?"
 *
 * Design principle — match command structure, not broad keywords. This runs on
 * a default-on surface, so we avoid text-only matches that would flag routine
 * commands like `npm ls`; however, host/global package changes and actual
 * shell delete commands are sensitive because they mutate durable state
 * outside the active workspace.
 *
 * Six categories:
 *   - network_egress  — explicit shell network access, including downloads.
 *   - destructive     — shell/Git deletion and rollback, process termination,
 *                       plus dd / mkfs / disk tools / fork bombs.
 *   - priv_esc        — elevation or a persistent security-boundary weakening.
 *   - sensitive_path  — credential & key files (any access), persistence /
 *                       autostart locations (writes), /etc writes. Excludes
 *                       `.env`, broad `~/.config`, /etc reads, and the macOS
 *                       user dirs (Documents/Desktop/Downloads).
 *   - system_package_change — native system packages and explicit user/global
 *                       toolchain changes. Project-local dependencies pass.
 *   - external_mutation — writes to databases, remote hosts/files, deployed
 *                       services, external APIs, registries, or control planes.
 *
 * Alongside the categories it reports `irreversible`: the subset of
 * destructive shapes that cannot be reviewed or undone once they run. Modes
 * that skip category approval still gate on those — see `IrreversibleAction`.
 *
 * Known gap (accepted for v1): a command name fully hidden behind command
 * substitution (`$(echo cu)rl ...`) is not decomposed. The common exfil
 * shape (`curl .../$(cat secret)`) is still caught because the visible
 * leading command is `curl` and the sensitive path token is matched too.
 *
 * Control flow does not hide a command (2026-12-05): `then rm -rf x`,
 * `do …`, `! …`, a POSIX group `{ …; }` and the body of a PowerShell
 * statement block, `ForEach-Object { … }` or `& { … }` are classified like the
 * same command on its own. Known gaps: a block passed to another command
 * (`Invoke-Command -ScriptBlock { … }`, `Start-Job { … }`) stays data, a brace
 * written against the command (`{Remove-Item x}`) is not split, and `case`
 * arms are not decomposed.
 *
 * Pure / synchronous / no fs — this is path math + string matching only, so
 * it stays unit-testable without Electron and cheap to call per command.
 */

import {
  stageCommands,
  tokenizeCommandGroups,
  tokenizePowerShellStructure,
  type CommandWord,
  type Tok,
} from '../../../core-agent/src/sandbox/shell-words';

import { inspectDirectStage, literalOperationList, type TrustedShellContext } from './direct-shell-operations';
import {
  classifyExternalMutationCommand,
  classifyExternalMutationScript,
  gitAliasCommand,
  gitCommandAction,
  gitConfigHidden,
  gitConfigWrite,
  gitPushRemote,
  isCurlQueryRead,
  pythonHttpServerScope,
  startProcessCommandLine,
  type ExternalMutationFinding,
} from './external-mutation-risk';

export type RiskCategory =
  | 'network_egress'
  | 'destructive'
  | 'priv_esc'
  | 'sensitive_path'
  | 'system_package_change'
  | 'external_mutation';

/**
 * A destructive step whose effect cannot be reviewed or undone after it runs.
 *
 * `destructive` is far broader: deleting one generated file trips it, and that
 * is exactly the kind of thing a user turns approval off for. These two shapes
 * are different in kind — the removed tree is not listed anywhere afterwards,
 * and the killed processes took their in-memory state with them — so they are
 * reported separately. The caller keeps them in approval even in the otherwise
 * non-prompting `all_files_auto` mode, the same way host/global package
 * changes already stay there.
 *
 * Known gap (shared with the categories above): a command hidden behind
 * `-EncodedCommand` is opaque and is only marked `destructive`.
 */
export type IrreversibleAction = 'recursive_delete' | 'untargeted_process_kill';

export interface BashRiskEvidence {
  reason: RiskCategory;
  operation: string;
  detail: string;
  requiredInTrusted?: true;
}

export interface RiskResult {
  risky: boolean;
  reasons: RiskCategory[];
  externalMutations: ExternalMutationFinding[];
  irreversible: IrreversibleAction[];
  evidence: BashRiskEvidence[];
}

const SEGMENT_SEPS = new Set([';', '&&', '||', '&']);
const PIPE_OPS = new Set(['|', '|&']);
const REDIR_OUT_OPS = new Set(['>', '>>']);

interface Stage {
  /** Word tokens of one simple command (quote-stripped), led by its program. */
  words: string[];
  direct: boolean;
}
interface Segment {
  /** Simple commands in order: pipeline stages and the commands that control
   *  flow and executable blocks put inside them. */
  stages: Stage[];
  /** Number of `|`-separated stages; 1 means nothing is piped. */
  pipelineLength: number;
  /** Targets of `>` / `>>` redirections anywhere in the segment. */
  redirectTargets: string[];
  /** Conservative substitution flag for the whole command. */
  hasSubstitution: boolean;
}

/** Split the token stream into segments (on `;` `&&` `||` `&`), each segment
 *  into pipeline stages (on `|`), and collect redirection targets. Each stage
 *  yields the simple commands it runs: `then rm x` is `rm x`, and the body of
 *  `if (…) { … }`, `{ …; }` or `ForEach-Object { … }` is a command of its own. */
function parse(input: string): Segment[] {
  const toks = tokenizeCommandGroups(input);
  const segments: Segment[] = [];
  let curStages: Stage[] = [];
  let pipelineLength = 0;
  let curWords: CommandWord[] = [];
  let redirects: string[] = [];
  let expectRedirectTarget = false;

  const endStage = () => {
    if (curWords.length) pipelineLength++;
    for (const words of stageCommands(curWords)) {
      const direct = words.length === curWords.length && words.every((word, i) => word === curWords[i]);
      curStages.push({ words, direct });
    }
    curWords = [];
  };
  const endSegment = () => {
    endStage();
    if (curStages.length || redirects.length) {
      segments.push({ stages: curStages, pipelineLength, redirectTargets: redirects, hasSubstitution: false });
    }
    curStages = []; redirects = []; pipelineLength = 0;
  };

  for (const t of toks) {
    if (t.type === 'op') {
      if (t.value === '{' || t.value === '}') { curWords.push({ group: t.value }); expectRedirectTarget = false; continue; }
      if (SEGMENT_SEPS.has(t.value)) { endSegment(); expectRedirectTarget = false; continue; }
      if (PIPE_OPS.has(t.value)) { endStage(); expectRedirectTarget = false; continue; }
      if (REDIR_OUT_OPS.has(t.value)) { expectRedirectTarget = true; continue; }
      // other ops ('<','(',')','2>') ignored for risk purposes
      expectRedirectTarget = false;
      continue;
    }
    if (expectRedirectTarget) { redirects.push(t.value); expectRedirectTarget = false; continue; }
    curWords.push(t.value);
  }
  endSegment();

  // Substitution presence is cheap to detect on the raw string per segment is
  // overkill; flag at the whole-command level by re-scanning the input once.
  const hasSub = input.includes('$(') || input.includes('`');
  for (const s of segments) s.hasSubstitution = hasSub;
  return segments;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function basename(cmd: string): string {
  const noSlash = cmd.split('/').pop() || cmd;
  return /(?:^|\\)git\.exe$/i.test(noSlash) ? 'git' : noSlash.toLowerCase();
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'ionice', 'stdbuf', 'setsid']);
const XARGS_FLAGS_WITH_ARG = new Set(['-n', '-i', '-i{}', '-l', '-p', '-s', '-d', '-e', '-c']);

/** Peel leading env-assignments and benign wrappers to find the command that
 *  actually runs, plus its args. Handles `env A=1 B=2 curl ...`, `nohup rm`,
 *  and `xargs rm -rf` (the command xargs invokes). Returns null if nothing
 *  resolvable remains. */
function effectiveCommand(words: string[]): { cmd: string; args: string[] } | null {
  let w = words.slice();
  // strip leading env assignments
  while (w.length && ENV_ASSIGN.test(w[0])) w = w.slice(1);
  if (!w.length) return null;
  let cmd = basename(w[0]);

  if (cmd === 'env') {
    w = w.slice(1);
    while (w.length && (ENV_ASSIGN.test(w[0]) || w[0].startsWith('-'))) w = w.slice(1);
    if (!w.length) return null;
    cmd = basename(w[0]);
  }
  if (WRAPPERS.has(cmd)) {
    w = w.slice(1);
    while (w.length && ENV_ASSIGN.test(w[0])) w = w.slice(1);
    if (!w.length) return null;
    cmd = basename(w[0]);
  }
  if (cmd === 'xargs') {
    // Skip xargs and its flags to reach the command it invokes.
    let k = 1;
    while (k < w.length) {
      const tok = w[k];
      if (!tok.startsWith('-')) break;
      // flags that consume a following value
      if (XARGS_FLAGS_WITH_ARG.has(tok)) { k += 2; continue; }
      k++;
    }
    w = w.slice(k);
    if (!w.length) return null;
    cmd = basename(w[0]);
  }
  return { cmd, args: w.slice(1) };
}

const POWERSHELL_CMDS = new Set(['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const CMD_SHELL_CMDS = new Set(['cmd', 'cmd.exe']);
const POSIX_SHELL_CMDS = new Set(['bash', 'bash.exe', 'dash', 'dash.exe', 'ksh', 'ksh.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe']);

function unwrapCommandShell(
  cmd: string,
  args: string[],
): { command: string; opaque: boolean } | null {
  const lower = args.map((arg) => arg.toLowerCase());
  if (POSIX_SHELL_CMDS.has(cmd)) {
    const marker = lower.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg));
    if (marker >= 0 && marker + 1 < args.length) {
      return { command: args[marker + 1], opaque: false };
    }
    return null;
  }
  if (POWERSHELL_CMDS.has(cmd)) {
    if (lower.some((arg) => arg === '-encodedcommand' || arg === '-enc' || arg === '-e')) {
      return { command: '', opaque: true };
    }
    const marker = lower.findIndex((arg) => arg === '-command' || arg === '-c');
    if (marker >= 0 && marker + 1 < args.length) {
      return { command: args.slice(marker + 1).join(' '), opaque: false };
    }
    return null;
  }
  if (CMD_SHELL_CMDS.has(cmd)) {
    const marker = lower.findIndex((arg) => arg === '/c' || arg === '/k');
    if (marker >= 0 && marker + 1 < args.length) {
      return { command: args.slice(marker + 1).join(' '), opaque: false };
    }
  }
  return null;
}

function inlineProgramSource(cmd: string, args: string[]): string | undefined {
  const flags = cmd === 'node' || cmd === 'node.exe'
    ? new Set(['-e', '--eval'])
    : cmd === 'php' || cmd === 'php.exe'
      ? new Set(['-r'])
      : /^(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?$/i.test(cmd)
        ? new Set(['-c'])
        : /^(?:ruby|perl)(?:\.exe)?$/i.test(cmd)
          ? new Set(['-e'])
          : null;
  if (!flags) return undefined;
  const index = args.findIndex((arg) => flags.has(arg.toLowerCase()));
  if (index >= 0) return args[index + 1];
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if ((cmd === 'node' || cmd === 'node.exe') && lower.startsWith('--eval=')) return arg.slice('--eval='.length);
    if (flags.has('-e') && /^-e[^-]/i.test(arg)) return arg.slice(2);
    if (flags.has('-c') && /^-c[^-]/i.test(arg)) return arg.slice(2);
    if (flags.has('-r') && /^-r[^-]/i.test(arg)) return arg.slice(2);
  }
  return undefined;
}

function privilegeOperandIndex(args: string[]): number {
  const optionsWithValues = new Set([
    '-C', '-D', '-g', '-h', '-p', '-R', '-T', '-u', '--chdir', '--close-from',
    '--group', '--host', '--prompt', '--role', '--type', '--user',
  ]);
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === '--') { index++; break; }
    if (!arg.startsWith('-')) break;
    index += optionsWithValues.has(arg) ? 2 : 1;
  }
  return index;
}

function effectivePrivilegeCommand(args: string[]): { cmd: string; args: string[] } | null {
  return effectiveCommand(args.slice(privilegeOperandIndex(args)));
}

function isFlag(w: string): boolean { return w.startsWith('-'); }

function commandOperands(args: string[]): string[] {
  const out: string[] = [];
  let endOfFlags = false;
  for (const a of args) {
    if (!endOfFlags && a === '--') { endOfFlags = true; continue; }
    if (!endOfFlags && isFlag(a)) continue;
    out.push(a);
  }
  return out;
}

// ── Category matchers ────────────────────────────────────────────────────────

const PRIV_ESC_CMDS = new Set(['sudo', 'su', 'doas', 'pkexec']);
const WINDOWS_PRIV_ESC_CMDS = new Set(['runas', 'runas.exe', 'gsudo', 'gsudo.exe']);

const NET_DOWNLOADERS = new Set(['curl', 'wget', 'fetch']);
const RAW_SOCKET_CMDS = new Set(['nc', 'ncat', 'netcat', 'telnet', 'socat']);
const REMOTE_COPY_CMDS = new Set(['scp', 'sftp', 'rsync']);
const SHELL_INTERPRETERS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish',
  'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'cmd', 'cmd.exe',
  'python', 'python3', 'perl', 'ruby', 'node',
]);
const CURL_UPLOAD_FLAGS = new Set([
  '-d', '--data', '--data-binary', '--data-raw', '--data-urlencode',
  '-F', '--form', '-T', '--upload-file', '--post-file', '--post-data',
]);
const POWERSHELL_WEB_CMDS = new Set(['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm']);
const POWERSHELL_EXEC_CMDS = new Set(['invoke-expression', 'iex']);

function looksRemote(arg: string): boolean {
  // user@host:path or host:path, but not a url scheme (http://) or windows
  // drive (C:\). Require a ':' that isn't part of '://'.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) return false;
  return /^[^/\s:]+@[^/\s:]+:|^[A-Za-z0-9_.-]+:[^\\]/.test(arg) && arg.includes(':');
}

function hasHelpOrVersion(args: readonly string[]): boolean {
  return args.some((arg) => new Set(['--help', '-h', '-?', '/?', '--version']).has(arg.toLowerCase()));
}

function gitAction(args: readonly string[]): { action?: string; index: number } {
  return gitCommandAction(args);
}

function matchGitNetwork(args: readonly string[]): boolean {
  const { action, index } = gitAction(args);
  if (action === 'clone') {
    const optionsWithValues = new Set(['-b', '--branch', '--depth', '--filter', '-j', '--jobs', '-o', '--origin', '--reference', '--reference-if-able', '--separate-git-dir', '--server-option', '-u', '--upload-pack']);
    let source: string | undefined;
    const rest = args.slice(index + 1);
    for (let offset = 0; offset < rest.length; offset++) {
      const arg = rest[offset];
      if (optionsWithValues.has(arg)) { offset++; continue; }
      if (arg.startsWith('-')) continue;
      source = arg;
      break;
    }
    return Boolean(source && (/^[a-z][a-z0-9+.-]*:\/\//i.test(source) || looksRemote(source)));
  }
  if (action === 'archive') return args.slice(index + 1).some((arg) => arg === '--remote' || arg.startsWith('--remote='));
  return Boolean(action && new Set(['fetch', 'pull', 'push', 'ls-remote', 'send-email']).has(action));
}

function matchToolNetwork(cmd: string, args: readonly string[]): boolean {
  if (hasHelpOrVersion(args)) return false;
  const lower = args.map((arg) => arg.toLowerCase());
  if (cmd === 'git') return matchGitNetwork(args);
  if (cmd === 'gh' || cmd === 'glab') return lower.some((arg) => !arg.startsWith('-'));
  if (cmd === 'docker' || cmd === 'podman') {
    return ['pull', 'login', 'search'].includes(lower[0] || '');
  }
  if (cmd === 'npm' || cmd === 'pnpm') {
    return new Set(['view', 'info', 'show', 'search', 'audit', 'outdated', 'ping']).has(lower[0] || '');
  }
  if (cmd === 'pip' || cmd === 'pip3') return new Set(['download', 'index']).has(lower[0] || '');
  return false;
}

function matchNetwork(cmd: string, args: string[], seg: Segment): boolean {
  // A query is still network access, even if a value looks like a help flag.
  if ((cmd === 'curl' || cmd === 'curl.exe') && isCurlQueryRead(args)) return true;
  if (RAW_SOCKET_CMDS.has(cmd)) return true;
  if (cmd === 'ssh') return args.length > 0; // ssh host [cmd] — remote exec
  if (cmd === 'sftp') return args.some((arg) => !arg.startsWith('-'));
  if (REMOTE_COPY_CMDS.has(cmd)) return args.some(looksRemote);
  if (matchToolNetwork(cmd, args)) return true;
  if (NET_DOWNLOADERS.has(cmd)) {
    if (hasHelpOrVersion(args)) return false;
    if (args.some((arg) => !arg.startsWith('-'))) return true;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (CURL_UPLOAD_FLAGS.has(a)) return true;
      if (a.startsWith('--data') || a.startsWith('--form') || a.startsWith('--upload-file') || a.startsWith('--post')) return true;
      if (a.includes('@') && !a.startsWith('-')) return true; // -d @file collapsed, or form file=@path
      if ((a === '-X' || a === '--request') && /^(post|put|patch|delete)$/i.test(args[i + 1] || '')) return true;
      if (/^--method=(post|put|patch|delete)$/i.test(a)) return true;
    }
    // command substitution in a downloader segment ⇒ likely URL exfil
    if (seg.hasSubstitution) return true;
  }
  if (POWERSHELL_WEB_CMDS.has(cmd)) {
    if (hasHelpOrVersion(args)) return false;
    const lower = args.map((arg) => arg.toLowerCase());
    for (let i = 0; i < lower.length; i++) {
      const arg = lower[i];
      if (arg === '-body' || arg === '-infile' || arg === '-form') return true;
      if (arg === '-method' && /^(post|put|patch|delete)$/.test(lower[i + 1] || '')) return true;
      if (/^-method:(post|put|patch|delete)$/.test(arg)) return true;
    }
    return args.some((arg, index) => (
      (!arg.startsWith('-') && lower[index - 1] !== '-outfile')
      || /^(?:-uri|-url):/i.test(arg)
      || ((lower[index - 1] === '-uri' || lower[index - 1] === '-url') && Boolean(arg))
    ));
  }
  return false;
}

/** Pipe-to-shell: a downloader stage feeding an interpreter stage. */
function matchPipeToShell(seg: Segment): boolean {
  let sawDownloader = false;
  for (const stage of seg.stages) {
    const eff = effectiveCommand(stage.words);
    if (!eff) continue;
    if (sawDownloader && (SHELL_INTERPRETERS.has(eff.cmd) || POWERSHELL_EXEC_CMDS.has(eff.cmd))) return true;
    if (NET_DOWNLOADERS.has(eff.cmd) || POWERSHELL_WEB_CMDS.has(eff.cmd) || eff.cmd === 'fetch') {
      sawDownloader = true;
    }
  }
  return false;
}

const RAW_DEVICE_RE = /^\/dev\/(sd|hd|nvme|disk|rdisk|mapper)/i;

export function hasDestructiveBashRedirection(targets: readonly string[]): boolean {
  return targets.some((target) => RAW_DEVICE_RE.test(target));
}
const POSIX_PROCESS_TERMINATORS = new Set(['kill', 'pkill', 'killall']);
const POWERSHELL_STOP_PROCESS_CMDS = new Set(['stop-process', 'spps']);
const POWERSHELL_CONTROL_CMDS = new Set([
  'try', 'catch', 'finally', 'if', 'elseif', 'else', 'while', 'for', 'do', 'until',
]);

type ProcessSyntax = Tok | { type: 'group'; block: boolean; items: ProcessSyntax[] };

/** Retain selector and executable-block structure for process termination only.
 * This augments the existing classifier without evaluating variables, traversing
 * quoted blocks, or expanding the policy for an unknown dynamic PID. */
function structuredProcessRisks(command: string): Array<{ operation: string; broad: boolean }> {
  const root: ProcessSyntax[] = [];
  const stack = [root];
  for (const token of tokenizePowerShellStructure(command)) {
    if (token.type === 'op' && (token.value === '{' || token.value === '(')) {
      const group: ProcessSyntax = { type: 'group', block: token.value === '{', items: [] };
      stack[stack.length - 1].push(group); stack.push(group.items);
    } else if (token.type === 'op' && (token.value === '}' || token.value === ')')) {
      if (stack.length > 1) stack.pop();
    } else stack[stack.length - 1].push(token);
  }
  const words = (nodes: ProcessSyntax[]) => nodes.flatMap(node => node.type === 'word' ? [node.value] : []);
  const stages = (nodes: ProcessSyntax[]) => {
    const out: Array<{ items: ProcessSyntax[]; piped: boolean }> = [];
    let items: ProcessSyntax[] = [];
    let piped = false;
    for (const node of nodes) {
      if (node.type === 'op' && (SEGMENT_SEPS.has(node.value) || PIPE_OPS.has(node.value))) {
        if (items.length) out.push({ items, piped });
        items = []; piped = PIPE_OPS.has(node.value);
      } else items.push(node);
    }
    if (items.length) out.push({ items, piped });
    return out;
  };
  const enumeration = (nodes: ProcessSyntax[]) => {
    const effective = effectiveCommand(words(nodes));
    return !!effective && ['get-process', 'gps'].includes(effective.cmd)
      && !effective.args.some(arg => /^-id(?::|$)/i.test(arg));
  };
  // Iterative walks visit each group's own items once, without a call-stack
  // limit that a semantically equivalent extra pair of braces could bypass.
  const broadExpression = (nodes: ProcessSyntax[]): boolean => {
    const pending = [nodes];
    while (pending.length) {
      const current = pending.pop()!;
      if (stages(current).some(stage => enumeration(stage.items))) return true;
      for (const node of current) if (node.type === 'group' && !node.block) pending.push(node.items);
    }
    return false;
  };
  const risks: Array<{ operation: string; broad: boolean }> = [];
  const pending = [{ nodes: root, selected: false }];
  while (pending.length) {
    const { nodes, selected } = pending.pop()!;
    let pipelineSelection = false;
    for (const stage of stages(nodes)) {
      if (!stage.piped) pipelineSelection = false;
      const effective = effectiveCommand(words(stage.items));
      if (!effective) continue;
      const { cmd, args } = effective;
      if (POWERSHELL_STOP_PROCESS_CMDS.has(cmd) && matchProcessTermination(cmd, args)) {
        const id = stage.items.findIndex(node => node.type === 'word' && /^-id(?::|$)/i.test(node.value));
        const value = stage.items[id + 1];
        const property = stage.items[id + 2];
        const fromEnumeration = id >= 0 && value?.type === 'group' && !value.block
          && property?.type === 'word' && !property.literal && /^\.id$/i.test(property.value)
          && broadExpression(value.items);
        const fromPipeline = selected && id >= 0 && value?.type === 'word' && !value.literal
          && /^\$(?:_|psitem)(?:\.id)?$/i.test(value.value);
        risks.push({ operation: cmd, broad: fromEnumeration || fromPipeline
          || matchIrreversible(cmd, args) === 'untargeted_process_kill' });
      }
      const forEach = cmd === 'foreach-object' || cmd === '%';
      if (forEach || POWERSHELL_CONTROL_CMDS.has(cmd)) {
        const inherited = forEach ? pipelineSelection : selected;
        for (const [index, node] of stage.items.entries()) {
          const parameter = stage.items[index - 1];
          const outsideProcess = forEach && parameter?.type === 'word'
            && /^-(?:begin|end)$/i.test(parameter.value);
          // Language controls execute both their conditions and bodies. An
          // arbitrary command's script-block argument remains data here.
          if (node.type === 'group' && (node.block || !forEach)) {
            pending.push({ nodes: node.items, selected: outsideProcess ? selected : inherited });
          }
        }
      }
      if (enumeration(stage.items)) pipelineSelection = true;
      else if (!['where-object', '?', 'sort-object'].includes(cmd)) pipelineSelection = false;
    }
  }
  return risks;
}
const SIGNAL_NAME_RE = /^-(?:sig)?(?:abrt|alrm|bus|chld|cld|cont|emt|fpe|hup|ill|info|int|io|iot|kill|lost|pipe|poll|prof|pwr|quit|segv|stkflt|stop|sys|term|trap|tstp|ttin|ttou|urg|usr1|usr2|vtalrm|winch|xcpu|xfsz)$/i;

function hasRecursiveFlag(args: string[]): boolean {
  return args.some((a) => a === '--recursive' || (/^-[A-Za-z]+$/.test(a) && /[rR]/.test(a)));
}

/** Return the last explicit POSIX signal selector, if any. Later selectors
 *  win in the common implementations, so `kill -0 -TERM 1234` must not be
 *  mistaken for a read-only signal-zero probe. */
function explicitProcessSignal(args: string[]): string | null {
  let signal: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const lower = arg.toLowerCase();
    if (lower === '-s' || lower === '--signal') {
      if (i + 1 < args.length) signal = args[++i].toLowerCase().replace(/^sig/, '');
      continue;
    }
    if (lower.startsWith('--signal=')) {
      signal = lower.slice('--signal='.length).replace(/^sig/, '');
      continue;
    }
    if (/^-\d+$/.test(lower) || SIGNAL_NAME_RE.test(lower)) {
      signal = lower.slice(1).replace(/^sig/, '');
    }
  }
  return signal;
}

/** Find actual POSIX process selectors while excluding signal syntax. Other
 *  option values deliberately count: e.g. `pkill -u alice` really does select
 *  and terminate processes even without a trailing pattern. */
function processTerminationTargets(args: string[]): string[] {
  const targets: string[] = [];
  let endOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const lower = arg.toLowerCase();
    if (!endOfFlags && arg === '--') { endOfFlags = true; continue; }
    if (!endOfFlags && (lower === '-s' || lower === '--signal')) { i++; continue; }
    if (!endOfFlags && (lower.startsWith('--signal=') || /^-\d+$/.test(lower) || SIGNAL_NAME_RE.test(lower))) {
      continue;
    }
    if (!endOfFlags && isFlag(arg)) continue;
    targets.push(arg);
  }
  return targets;
}

function matchProcessTermination(cmd: string, args: string[]): boolean {
  const lower = args.map((arg) => arg.toLowerCase());
  const hasHelp = lower.some((arg) => arg === '--help' || arg === '--version' || arg === '-?' || arg === '/?');
  if (hasHelp) return false;

  if (cmd === 'taskkill' || cmd === 'taskkill.exe') {
    return lower.some((arg, index) => (
      ((arg === '/pid' || arg === '/im') && Boolean(args[index + 1]) && !args[index + 1].startsWith('/'))
      || /^\/(?:pid|im):.+/i.test(arg)
    ));
  }

  if (POWERSHELL_STOP_PROCESS_CMDS.has(cmd)) {
    if (lower.some((arg) => arg === '-whatif' || arg === '-whatif:$true')) return false;
    // Like Remove-Item, Stop-Process accepts pipeline input and may therefore
    // terminate a process even without an explicit operand in this stage.
    return true;
  }

  if (!POSIX_PROCESS_TERMINATORS.has(cmd)) return false;
  if (lower.some((arg) => arg === '-l' || arg === '--list')) return false;
  const targets = processTerminationTargets(args);
  if (!targets.length) return false;
  const signal = explicitProcessSignal(args);
  return signal === null || !/^0+$/.test(signal);
}

function matchDestructiveGit(args: readonly string[]): boolean {
  if (hasHelpOrVersion(args)) return false;
  const { action, index } = gitAction(args);
  if (!action) return false;
  const rest = args.slice(index + 1).map((arg) => arg.toLowerCase());
  if (action === 'reset') return rest.some((arg) => arg === '--hard' || arg === '--merge' || arg === '--keep');
  if (action === 'clean') return !rest.some((arg) => arg === '-n' || arg === '--dry-run' || /^-[^-]*n/.test(arg));
  if (action === 'checkout') return rest.includes('--') || rest.some((arg) => arg === '-f' || arg === '--force');
  if (action === 'switch') return rest.some((arg) => arg === '-f' || arg === '--force' || arg === '--discard-changes');
  if (action === 'restore') {
    if (rest.some((arg) => arg === '--worktree')) return true;
    return !rest.some((arg) => arg === '--staged');
  }
  if (action === 'branch' || action === 'tag') {
    return rest.some((arg) => arg === '-d' || arg === '--delete' || /^-[^-]*d/.test(arg));
  }
  if (action === 'stash') return rest.some((arg) => arg === 'drop' || arg === 'clear');
  if (action === 'reflog') return rest.some((arg) => arg === 'expire' || arg === 'delete');
  if (action === 'prune') return true;
  if (action === 'gc') return rest.some((arg) => arg === '--aggressive' || /^--prune(?:=now)?$/.test(arg));
  return false;
}

function matchDestructive(cmd: string, args: string[], seg: Segment): boolean {
  if (matchProcessTermination(cmd, args)) return true;
  if (cmd === 'git' && matchDestructiveGit(args)) return true;
  if (cmd === 'rm') {
    if (args.some((a) => a === '--help' || a === '--version')) return false;
    const targets = commandOperands(args);
    if (targets.length) return true;
    if (hasRecursiveFlag(args)) return true; // `rm -rf` with no clear target / glob removed by shell
  }
  if (cmd === 'rmdir' || cmd === 'unlink') {
    if (args.some((a) => a === '--help' || a === '--version')) return false;
    if (commandOperands(args).length) return true;
  }
  if (cmd === 'dd') return true;
  if (/^mkfs/.test(cmd)) return true;
  if (cmd === 'shred' || cmd === 'fdisk' || cmd === 'parted' || cmd === 'sgdisk') return true;
  if (cmd === 'remove-item' || cmd === 'ri' || cmd === 'del' || cmd === 'erase' || cmd === 'rd' || cmd === 'clear-content') {
    if (args.some((arg) => arg === '-?' || arg === '/?' || arg === '--help')) return false;
    // PowerShell accepts pipeline input, so `Get-ChildItem | Remove-Item`
    // remains destructive even when this stage has no explicit operand.
    return true;
  }
  if (cmd === 'clear-disk' || cmd === 'format-volume' || cmd === 'initialize-disk'
    || cmd === 'remove-partition' || cmd === 'diskpart' || cmd === 'format') return true;
  if (cmd === 'find') {
    if (args.some((arg) => arg.toLowerCase() === '-delete')) return true;
    for (const nested of findExecutedCommands(args)) {
      if (matchDestructive(nested.cmd, nested.args, { stages: [], pipelineLength: 0, redirectTargets: [], hasSubstitution: false })) {
        return true;
      }
    }
  }
  // redirect / dd into a raw device
  if (hasDestructiveBashRedirection(seg.redirectTargets)) return true;
  if (cmd === 'tee' && args.some((t) => RAW_DEVICE_RE.test(t))) return true;
  return false;
}

/** PowerShell accepts any unambiguous prefix of a parameter name, so
 *  `-Recurse` also arrives as `-Recurs` / `-Recur` / `-Rec`. */
const POWERSHELL_RECURSE_RE = /^-rec(?:u(?:r(?:se?)?)?)?$/i;
const POWERSHELL_REMOVE_ITEM_CMDS = new Set(['remove-item', 'del', 'erase', 'rd', 'ri', 'rm', 'rmdir']);

function findExecutedCommands(args: string[]): Array<{ cmd: string; args: string[] }> {
  const commands: Array<{ cmd: string; args: string[] }> = [];
  for (let index = 0; index < args.length; index++) {
    const marker = args[index].toLowerCase();
    if (marker !== '-exec' && marker !== '-execdir') continue;
    let end = index + 1;
    while (end < args.length && args[end] !== ';' && args[end] !== '+') end++;
    const nested = effectiveCommand(args.slice(index + 1, end));
    if (nested) commands.push(nested);
    index = end;
  }
  return commands;
}

function matchIrreversible(cmd: string, args: string[]): IrreversibleAction | null {
  if (hasHelpOrVersion(args)) return null;
  const lower = args.map((arg) => arg.toLowerCase());

  // Removing a whole tree. No shell delete goes to a trash, and the removed
  // children are never enumerated anywhere the user could review later.
  if (cmd === 'rm' && hasRecursiveFlag(args)) return 'recursive_delete';
  if (POWERSHELL_REMOVE_ITEM_CMDS.has(cmd)
    && lower.some((arg) => POWERSHELL_RECURSE_RE.test(arg))) {
    return 'recursive_delete';
  }
  if ((cmd === 'rd' || cmd === 'rmdir' || cmd === 'del' || cmd === 'erase')
    && lower.some((arg) => arg === '/s')) return 'recursive_delete';
  if (cmd === 'find') {
    if (lower.includes('-delete')) return 'recursive_delete';
    for (const nested of findExecutedCommands(args)) {
      const action = matchIrreversible(nested.cmd, nested.args);
      if (action) return action;
    }
  }
  if (cmd === 'git') {
    const { action, index } = gitAction(args);
    const rest = args.slice(index + 1).map((arg) => arg.toLowerCase());
    if (action === 'clean'
      && !rest.some((arg) => arg === '-n' || arg === '--dry-run' || /^-[^-]*n/.test(arg))
      && rest.some((arg) => arg === '-d' || /^-[^-]*d/.test(arg))) {
      return 'recursive_delete';
    }
  }

  // Terminating processes the command never named. `taskkill /IM chrome.exe`
  // and `Get-Process chrome | Stop-Process` end every match on the machine,
  // including sessions the user started outside this task, and whatever those
  // processes held in memory is gone. A specific pid is the agent acting on
  // something it can point at, so it stays auto-approved.
  if (cmd === 'taskkill' || cmd === 'taskkill.exe') {
    return lower.some((arg) => arg === '/t' || arg === '/im' || /^\/im:.+/i.test(arg))
      ? 'untargeted_process_kill'
      : null;
  }
  if (POWERSHELL_STOP_PROCESS_CMDS.has(cmd)) {
    if (lower.some((arg) => arg === '-whatif' || arg === '-whatif:$true')) return null;
    // A number passed to another parameter is not a PID selector. An explicit
    // name selection stays broad even when another argument happens to be numeric.
    if (lower.some(arg => arg === '-name' || arg.startsWith('-name:'))) return 'untargeted_process_kill';
    // `-Id 123` names the process; so does the positional form `Stop-Process 123`.
    if (lower.some((arg) => arg === '-id') || lower.some((arg) => /^\d+$/.test(arg))) return null;
    return 'untargeted_process_kill';
  }
  if (cmd === 'pkill' || cmd === 'killall') {
    if (lower.some((arg) => arg === '-l' || arg === '--list')) return null;
    return 'untargeted_process_kill';
  }
  return null;
}

// Credential / key material — sensitive on ANY access (read is exfil prep).
const CRED_PATH_RES: RegExp[] = [
  /(^|\/)\.ssh\//i,
  /(^|\/)\.ssh$/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.config\/gcloud/i,
  /(^|\/)\.gnupg(\/|$)/i,
  /(^|\/)\.docker\/config\.json/i,
  /(^|\/)\.(netrc|npmrc|pypirc|git-credentials)$/i,
  // A dotenv template is public by name (2026-12-05). The Host still checks
  // that the read path is one regular file, not a link to `.env`.
  /(^|\/)\.env(?:$|\.(?!(?:example|sample|template)$))/i,
  /(^|\/)\.kube\/config/i,
  /\bid_(rsa|dsa|ecdsa|ed25519)\b/i,
  /\.pem$/i,
  /\/Keychains(\/|$)/i,
  /login\.keychain/i,
];

// Persistence / autostart — sensitive on WRITE.
const PERSIST_PATH_RES: RegExp[] = [
  /(^|\/)\.(bashrc|bash_profile|zshrc|zprofile|profile)$/i,
  /(^|\/)\.ssh\/authorized_keys/i,
  /\/LaunchAgents\//i,
  /\/LaunchDaemons\//i,
  /\/etc\/cron/i,
  /(^|\/)\.config\/systemd/i,
  /\/etc\/systemd/i,
  /(^|\/)\.config\/autostart/i,
  /\/Start Menu\/Programs\/Startup/i,
];

const WRITE_CMDS = new Set([
  'tee', 'cp', 'mv', 'ln', 'install', 'rsync', 'dd',
  'set-content', 'add-content', 'out-file', 'new-item', 'copy-item', 'move-item',
]);

function sensitiveWriteOperands(cmd: string, args: readonly string[]): string[] {
  if (!new Set(['cp', 'install', 'rsync', 'ln', 'copy-item']).has(cmd)) return args.filter((arg) => !isFlag(arg));
  const positional: string[] = [];
  const destinations: string[] = [];
  const values = new Set(['-t', '--target-directory', '--suffix', '-S', '--backup', '--mode', '-m', '--owner', '-o', '--group', '-g', '--context', '-Z', '-path', '-literalpath', '-destination', '-filter', '-include', '-exclude', '-credential', '-erroraction']);
  let end = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!end && arg === '--') { end = true; continue; }
    const flag = cmd === 'copy-item' ? arg.toLowerCase() : arg;
    if (!end && values.has(flag)) {
      const value = args[++i];
      if (value && ['-t', '--target-directory', '-destination'].includes(flag)) destinations.push(value);
    } else if (!end && arg.startsWith('--target-directory=')) destinations.push(arg.slice(19));
    else if (!end && /^-t.+/.test(arg)) destinations.push(arg.slice(2));
    else if (!end && /^-destination:/i.test(arg)) destinations.push(arg.slice(13));
    else if (end || !arg.startsWith('-')) positional.push(arg);
  }
  if (cmd === 'install' && args.some(arg => arg === '-d' || arg === '--directory')) return positional;
  return destinations.length ? destinations : positional.slice(-1);
}

function matchSensitive(cmd: string, args: string[], seg: Segment): boolean {
  // macOS keychain dumping tool
  if (cmd === 'security' && args.some((a) => /^(dump-keychain|find-generic-password|find-internet-password|export)$/.test(a))) {
    return true;
  }
  // crontab install (-, or a file arg) ⇒ persistence
  if (cmd === 'crontab' && !hasHelpOrVersion(args)) {
    if (args.some((arg) => /^-[^-]*[er]/.test(arg))) return true;
    const operands = args.filter((arg, index) => !isFlag(arg) && args[index - 1] !== '-u');
    if (args.includes('-') || operands.length) return true;
  }
  if ((cmd === 'cmdkey' || cmd === 'cmdkey.exe') && args.some((arg) => /^\/list/i.test(arg))) return true;
  if ((cmd === 'vaultcmd' || cmd === 'vaultcmd.exe') && args.some((arg) => /^\/listcreds/i.test(arg))) return true;

  // Credential operands and redirection targets; printed literal text is not a read.
  const printsArguments = ['echo', 'printf', 'write-output', 'write-host'].includes(cmd);
  for (const w of [...seg.redirectTargets, ...(printsArguments ? [] : args)]) {
    const normalized = w.replace(/\\/g, '/');
    if (CRED_PATH_RES.some((re) => re.test(normalized))) return true;
  }

  // persistence/autostart + /etc: only when this segment WRITES.
  const writes = seg.redirectTargets.length > 0 || WRITE_CMDS.has(cmd);
  if (writes) {
    const writeTargets = [...seg.redirectTargets, ...sensitiveWriteOperands(cmd, args)]
      .map((target) => target.replace(/\\/g, '/'));
    for (const t of writeTargets) {
      if (PERSIST_PATH_RES.some((re) => re.test(t))) return true;
      if (/^\/etc(?:\/|$)/.test(t)) return true; // write under /etc (reads are not flagged)
    }
  }
  const normalizedArgs = args.join(' ').replace(/\\/g, '/');
  if (cmd === 'reg' || cmd === 'reg.exe') {
    if (args[0]?.toLowerCase() === 'add'
      && /\/CurrentVersion\/Run(?:Once)?(?:[\/\s]|$)/i.test(normalizedArgs)) return true;
  }
  if ((cmd === 'schtasks' || cmd === 'schtasks.exe') && args.some((arg) => arg.toLowerCase() === '/create')) {
    return true;
  }
  if (cmd === 'register-scheduledtask' || cmd === 'new-scheduledtask'
    || cmd === 'set-scheduledtask') return true;
  if ((cmd === 'set-itemproperty' || cmd === 'new-itemproperty')
    && /\/CurrentVersion\/Run(?:Once)?(?:[\/\s]|$)/i.test(normalizedArgs)) return true;
  return false;
}

function chmodWidensAccess(args: readonly string[]): boolean {
  if (hasHelpOrVersion(args)) return false;
  const mode = args.find((arg) => !arg.startsWith('-'));
  if (!mode) return false;
  if (/^[0-7]{3,4}$/.test(mode)) {
    const digits = mode.slice(-3).split('').map(Number);
    const special = mode.length === 4 && mode[0] !== '0';
    return special || (digits[1] & 2) !== 0 || (digits[2] & 2) !== 0;
  }
  // `u*[ago]` finds the first non-user class in one pass. The equivalent
  // `[augo]*[ago]` backtracks quadratically on a long class list (1216-S1-9).
  return /(?:^|,)(?:u*[ago][augo]*|)\+[^,]*w/i.test(mode)
    || /(?:^|,)[ago]*=[^,]*w/i.test(mode)
    || /(?:^|,)[augo]*\+[^,]*[st]/i.test(mode);
}

function hasSecurityWeakeningAssignment(words: readonly string[]): boolean {
  return words.some((word) => (
    /^NODE_TLS_REJECT_UNAUTHORIZED=0$/i.test(word)
    || /^GIT_SSL_NO_VERIFY=(?:1|true|yes)$/i.test(word)
    || /^PYTHONHTTPSVERIFY=0$/i.test(word)
  ));
}

function matchSecurityWeakening(cmd: string, args: string[], originalWords: readonly string[]): boolean {
  const lower = args.map((arg) => arg.toLowerCase());
  if (hasSecurityWeakeningAssignment(originalWords)) return true;
  if (cmd === 'chmod' && lower.some((arg) => arg === '--reference' || arg.startsWith('--reference='))) return true;
  if (cmd === 'chmod') return chmodWidensAccess(args);
  if (cmd === 'chown' || cmd === 'chgrp' || cmd === 'setfacl') return !hasHelpOrVersion(args);
  if ((cmd === 'curl' || cmd === 'curl.exe') && lower.some((arg) => arg === '-k' || arg === '--insecure')) return true;
  if (cmd === 'wget' && lower.includes('--no-check-certificate')) return true;
  if ((cmd === 'ssh' || cmd === 'scp' || cmd === 'sftp') && lower.some((arg, index) => (
    /^stricthostkeychecking=(?:no|off)$/i.test(arg)
    || /^userknownhostsfile=(?:\/dev\/null|nul)$/i.test(arg)
    || (arg === '-o' && /^(?:stricthostkeychecking=(?:no|off)|userknownhostsfile=(?:\/dev\/null|nul))$/i.test(lower[index + 1] || ''))
  ))) return true;
  if (cmd === 'git') {
    const joined = lower.join(' ');
    if (/https?\.sslverify(?:=|\s+)false\b/.test(joined)) return true;
    const { action, index } = gitAction(args);
    if (action === 'config') {
      const rest = lower.slice(index + 1).filter((arg) => !arg.startsWith('-'));
      if (rest.some((arg, i) => /^https?\.sslverify$/.test(arg) && rest[i + 1] === 'false')) return true;
    }
  }
  if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn')
    && lower.includes('config') && lower.includes('strict-ssl') && lower.includes('false')) return true;
  if (cmd === 'spctl') return lower.some((arg) => arg === '--master-disable' || arg === '--global-disable');
  if (cmd === 'csrutil') return lower[0] === 'disable';
  if (cmd === 'pfctl') return lower.includes('-d');
  if (cmd === 'ufw') {
    return Boolean(lower[0] && !new Set(['status', 'show', 'version', 'help', '--help']).has(lower[0]));
  }
  if (cmd === 'iptables' || cmd === 'ip6tables') {
    const mutating = new Set([
      '-A', '--append', '-D', '--delete', '-I', '--insert', '-R', '--replace',
      '-F', '--flush', '-X', '--delete-chain', '-N', '--new-chain', '-P', '--policy',
      '-E', '--rename-chain', '-Z', '--zero',
    ]);
    return args.some((arg) => mutating.has(arg) || /^-[^-]*[ADIRFXNPEZ]/.test(arg));
  }
  if (cmd === 'netsh' || cmd === 'netsh.exe') {
    return lower.includes('advfirewall') && lower.some((arg) => new Set(['set', 'add', 'delete', 'reset', 'import']).has(arg));
  }
  if (new Set(['new-netfirewallrule', 'remove-netfirewallrule', 'set-netfirewallrule', 'set-netfirewallprofile']).has(cmd)) {
    return !lower.some((arg) => arg === '-whatif' || arg === '-whatif:$true');
  }
  if ((cmd === 'xattr' || cmd === 'xattr.exe') && lower.includes('-d') && lower.includes('com.apple.quarantine')) return true;
  return false;
}

function matchPrivilegeEscalation(cmd: string, args: string[], originalWords: readonly string[]): boolean {
  if (matchSecurityWeakening(cmd, args, originalWords)) return true;
  if (cmd === 'sudo' && args.length === 1 && ['-l', '--list'].includes(args[0])) return false;
  if (PRIV_ESC_CMDS.has(cmd) || WINDOWS_PRIV_ESC_CMDS.has(cmd)) return true;
  const lower = args.map((arg) => arg.toLowerCase());
  if (cmd === 'start-process') {
    return lower.some((arg, index) => (
      (arg === '-verb' && lower[index + 1] === 'runas') || arg === '-verb:runas'
    ));
  }
  if (cmd === 'set-executionpolicy') {
    return lower.some((arg) => arg === 'bypass' || arg === 'unrestricted');
  }
  if (cmd === 'add-mppreference') {
    return lower.some((arg) => arg.startsWith('-exclusion'));
  }
  if (cmd === 'set-mppreference') {
    return lower.some((arg, index) => (
      arg.startsWith('-exclusion')
      || (arg.startsWith('-disable') && /^(?:true|\$true|1)$/.test(lower[index + 1] || ''))
    ));
  }
  if (cmd === 'net' || cmd === 'net.exe') {
    if (lower[0] === 'user') return lower.some((arg) => arg === '/add' || arg === '/delete' || arg.startsWith('/active:'));
    if (lower[0] === 'localgroup' && lower[1] === 'administrators') {
      return lower.some((arg) => arg === '/add' || arg === '/delete');
    }
  }
  return false;
}

export function chmodAddsSharedAccess(mode: string): boolean {
  // Linear like the check in chmodWidensAccess (1216-S1-9).
  return /^[ugoa]*\+[rwxst]+(?:,[ugoa]*\+[rwxst]+)*$/.test(mode)
    && mode.split(',').some(clause => /^u*[ago][ugoa]*\+.*w|\+.*s/.test(clause));
}

/** The Trusted mode exception is narrower than priv_esc. Temporary network
 * options and privilege status queries keep their existing mode behavior. */
function matchTrustedPrivilegeChange(cmd: string, args: string[]): boolean {
  const lower = args.map(arg => arg.toLowerCase());
  if (cmd === 'sudo' || cmd === 'doas' || cmd === 'pkexec') {
    const operand = privilegeOperandIndex(args);
    const flags = args.slice(0, operand);
    if (hasHelpOrVersion(flags) || flags.includes('--list') || flags.includes('--validate')
      || flags.some(flag => /^-[^-]*[lVvK]/.test(flag))
      || (cmd === 'doas' && flags.includes('-C'))) return false;
    return !!effectiveCommand(args.slice(operand)) || (cmd === 'sudo'
      && flags.some(flag => ['-s', '-i', '--shell', '--login'].includes(flag)));
  }
  if (hasHelpOrVersion(args) || lower.includes('--dry-run')) return false;
  if (cmd === 'chmod') {
    const [mode, target] = commandOperands(args);
    return !!mode && !!target && chmodAddsSharedAccess(mode);
  }
  if (cmd === 'start-process') {
    return !lower.some(arg => arg === '-whatif' || arg === '-whatif:$true')
      && lower.some((arg, index) => (arg === '-verb' && lower[index + 1] === 'runas') || arg === '-verb:runas');
  }
  if (cmd === 'ufw' || cmd === 'csrutil') return lower[0] === 'disable';
  if (cmd === 'pfctl') return lower.includes('-d');
  if (cmd === 'spctl') return lower.some(arg => ['--master-disable', '--global-disable'].includes(arg));
  if (cmd === 'set-executionpolicy') {
    return lower.some(arg => arg === 'bypass' || arg === 'unrestricted')
      && !lower.some(arg => ['process', '-scope:process', '-whatif', '-whatif:$true'].includes(arg));
  }
  return false;
}

const SYSTEM_PACKAGE_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  winget: new Set(['install', 'upgrade', 'uninstall', 'remove', 'import', 'configure']),
  choco: new Set(['install', 'upgrade', 'uninstall']),
  chocolatey: new Set(['install', 'upgrade', 'uninstall']),
  scoop: new Set(['install', 'uninstall', 'update', 'reset', 'hold', 'unhold']),
  brew: new Set(['install', 'uninstall', 'remove', 'reinstall', 'upgrade', 'tap', 'untap', 'pin', 'unpin', 'bundle']),
  apt: new Set(['install', 'remove', 'purge', 'upgrade', 'full-upgrade', 'dist-upgrade', 'autoremove']),
  'apt-get': new Set(['install', 'remove', 'purge', 'upgrade', 'full-upgrade', 'dist-upgrade', 'autoremove']),
  dnf: new Set(['install', 'remove', 'erase', 'upgrade', 'update', 'downgrade', 'reinstall', 'distro-sync', 'autoremove']),
  yum: new Set(['install', 'remove', 'erase', 'upgrade', 'update', 'downgrade', 'reinstall', 'distro-sync', 'autoremove']),
  apk: new Set(['add', 'del', 'upgrade', 'fix']),
  zypper: new Set(['install', 'in', 'remove', 'rm', 'update', 'up', 'patch', 'dist-upgrade', 'dup', 'addrepo', 'ar', 'removerepo', 'rr', 'modifyrepo', 'mr']),
  pkg: new Set(['install', 'delete', 'remove', 'upgrade', 'autoremove', 'lock', 'unlock']),
  snap: new Set(['install', 'remove', 'refresh', 'revert', 'enable', 'disable']),
  flatpak: new Set(['install', 'uninstall', 'update', 'remote-add', 'remote-delete', 'remote-modify']),
  pipx: new Set(['install', 'uninstall', 'upgrade', 'upgrade-all', 'inject', 'uninject', 'reinstall', 'reinstall-all']),
  cargo: new Set(['install', 'uninstall']),
};

const SYSTEM_PACKAGE_READ_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  winget: new Set(['search', 'show', 'list', 'export', 'validate', 'hash', 'help']),
  choco: new Set(['search', 'find', 'list', 'info', 'help']),
  chocolatey: new Set(['search', 'find', 'list', 'info', 'help']),
  scoop: new Set(['search', 'list', 'info', 'status', 'which', 'help']),
  brew: new Set(['search', 'info', 'list', 'leaves', 'outdated', 'doctor', 'config', 'help']),
  apt: new Set(['list', 'search', 'show', 'satisfy', 'help']),
  'apt-get': new Set(['update', 'download', 'source', 'changelog', 'check', 'help']),
  dnf: new Set(['search', 'info', 'list', 'repoquery', 'check-update', 'history', 'help']),
  yum: new Set(['search', 'info', 'list', 'provides', 'check-update', 'history', 'help']),
  apk: new Set(['search', 'info', 'list', 'policy', 'stats', 'version', 'update', 'help']),
  zypper: new Set(['search', 'se', 'info', 'if', 'list-updates', 'lu', 'repos', 'lr', 'refresh', 'ref', 'help']),
  pkg: new Set(['search', 'info', 'which', 'version', 'audit', 'help']),
  snap: new Set(['find', 'info', 'list', 'changes', 'tasks', 'help']),
  flatpak: new Set(['search', 'list', 'info', 'remotes', 'history', 'help']),
  pipx: new Set(['list', 'environment', 'ensurepath', 'completions', 'help']),
  cargo: new Set(['search', 'info', 'help']),
};

function packageCommandName(cmd: string): string {
  return cmd.replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
}

function firstRecognizedAction(
  args: string[],
  mutating: ReadonlySet<string>,
  readonly: ReadonlySet<string> = new Set<string>(),
): string | null {
  for (const raw of args) {
    const arg = raw.toLowerCase();
    if (mutating.has(arg) || readonly.has(arg)) return arg;
  }
  return null;
}

function matchPacmanPackageChange(args: string[]): boolean {
  const lower = args.map((arg) => arg.toLowerCase());
  if (lower.some((arg) => arg === '--remove' || arg === '--upgrade' || arg === '--sysupgrade')) return true;
  const syncQuery = lower.some((arg) => (
    arg === '--search' || arg === '--info' || arg === '--list' || arg === '--groups'
    || arg === '--print' || arg === '--downloadonly'
  ));
  if (lower.includes('--sync')) {
    return !syncQuery && lower.some((arg) => !arg.startsWith('-') && arg !== '--');
  }
  for (const arg of args) {
    if (!/^-[^-]/.test(arg)) continue;
    const flags = arg.slice(1);
    if (flags.includes('R') || flags.includes('U')) return true;
    if (!flags.includes('S')) continue;
    if (flags.includes('u')) return true;
    const queryOnly = /[silgpw]/.test(flags);
    if (!queryOnly && lower.some((item) => !item.startsWith('-'))) return true;
  }
  return false;
}

function matchSystemPackageChange(cmd: string, args: string[]): boolean {
  const command = packageCommandName(cmd);
  const lower = args.map((arg) => arg.toLowerCase());
  if (hasHelpOrVersion(args) || lower[0] === 'help') return false;

  // This category protects durable host/user toolchain state, not ordinary
  // workspace dependency work. Install hooks can execute code, but so can any
  // project command; treating every local install/runner as a system change
  // made the approval surface much broader than the category name promised.
  // `python -m pip` is the common cross-platform spelling for pip.
  if (/^(?:python(?:3(?:\.\d+)?)?|py)$/.test(command)
    && lower[0] === '-m' && (lower[1] === 'pip' || lower[1] === 'pip3')) {
    return matchSystemPackageChange(lower[1], args.slice(2));
  }
  if (command === 'pip' || command === 'pip3') {
    const actions = new Set(['install', 'uninstall']);
    const action = firstRecognizedAction(
      args,
      actions,
      new Set(['list', 'show', 'check', 'freeze', 'download', 'index', 'inspect', 'help']),
    );
    return action !== null && actions.has(action) && lower.some((arg) => (
      arg === '--user'
      || arg === '--break-system-packages'
      || arg.startsWith('--user=')
      || arg.startsWith('--break-system-packages=')
    ));
  }

  if (command === 'npm' || command === 'pnpm') {
    const actions = command === 'npm'
      ? new Set(['install', 'i', 'add', 'ci', 'update', 'upgrade', 'uninstall', 'remove', 'rm', 'prune', 'dedupe', 'link'])
      : new Set(['install', 'i', 'add', 'update', 'up', 'uninstall', 'remove', 'rm', 'prune', 'dedupe', 'link', 'import', 'deploy']);
    const readonly = new Set(['list', 'ls', 'why', 'view', 'info', 'show', 'search', 'audit', 'outdated', 'ping', 'config', 'help', 'run']);
    const action = firstRecognizedAction(args, actions, readonly);
    if (command === 'pnpm' && lower[0] === 'self-update') return true;
    if (command === 'npm' && action === 'link') return true;
    const global = lower.some((arg, index) => (
      arg === '-g'
      || arg === '--global'
      || arg.startsWith('--global=')
      || arg === '--location=global'
      || (arg === '--location' && lower[index + 1] === 'global')
    ));
    return global && action !== null && actions.has(action);
  }
  if (command === 'yarn') {
    return lower[0] === 'global' && ['add', 'remove', 'upgrade'].includes(lower[1] || '');
  }
  if (command === 'bun') {
    if (lower[0] === 'upgrade') return true;
    const global = lower.some((arg) => arg === '-g' || arg === '--global' || arg.startsWith('--global='));
    return global && new Set(['install', 'i', 'add', 'remove', 'rm', 'update', 'link']).has(lower[0] || '');
  }
  if (command === 'uv') {
    const toolIndex = lower.indexOf('tool');
    const pythonIndex = lower.indexOf('python');
    const selfIndex = lower.indexOf('self');
    const actions = new Set(['install', 'uninstall', 'upgrade']);
    if (toolIndex >= 0) return actions.has(lower[toolIndex + 1] || '');
    if (pythonIndex >= 0) return actions.has(lower[pythonIndex + 1] || '');
    if (selfIndex >= 0) return lower[selfIndex + 1] === 'update';
    return false;
  }
  if (command === 'poetry') {
    return lower[0] === 'self' && new Set(['add', 'remove', 'update']).has(lower[1] || '');
  }
  if (command === 'conda' || command === 'mamba' || command === 'micromamba') {
    return new Set(['create', 'install', 'remove', 'uninstall', 'update', 'upgrade']).has(lower[0] || '');
  }
  if (command === 'cargo') {
    if (lower[0] === 'install' && lower.includes('--list')) return false;
    return new Set(['install', 'uninstall']).has(lower[0] || '');
  }
  if (command === 'go') {
    return lower[0] === 'install'
      || (lower[0] === 'env' && lower.some((arg) => arg === '-w' || arg === '-u'));
  }
  if (command === 'gem') return new Set(['install', 'uninstall', 'update', 'cleanup']).has(lower[0] || '');
  if (command === 'composer') {
    return lower[0] === 'global' && new Set(['install', 'update', 'require', 'remove']).has(lower[1] || '');
  }
  if (command === 'dotnet') {
    return lower[0] === 'tool'
      && new Set(['install', 'update', 'uninstall']).has(lower[1] || '')
      && lower.some((arg) => arg === '-g' || arg === '--global' || arg.startsWith('--global='));
  }
  if (command === 'corepack') {
    if (lower[0] === 'enable' || lower[0] === 'disable' || lower[0] === 'prepare') return true;
    return lower[0] === 'install'
      && lower.some((arg) => arg === '-g' || arg === '--global' || arg.startsWith('--global='));
  }
  if (command === 'pacman') return matchPacmanPackageChange(args);
  if (command === 'winget' || command === 'choco' || command === 'chocolatey') {
    const upgradeIndex = lower.indexOf('upgrade');
    const primaryAction = command === 'winget'
      ? firstRecognizedAction(args, SYSTEM_PACKAGE_ACTIONS.winget, SYSTEM_PACKAGE_READ_ACTIONS.winget)
      : null;
    // Bare `winget upgrade` only lists available upgrades. A target or option
    // after the verb selects an actual upgrade operation.
    if (primaryAction === 'upgrade' && upgradeIndex >= 0) return lower.length > upgradeIndex + 1;
    const sourceIndex = lower.indexOf('source');
    if (sourceIndex >= 0) {
      return ['add', 'remove', 'update', 'reset', 'enable', 'disable'].includes(lower[sourceIndex + 1] || '');
    }
    const pinIndex = lower.indexOf('pin');
    if (pinIndex >= 0) return ['add', 'remove'].includes(lower[pinIndex + 1] || '');
  }
  if (command === 'scoop') {
    const bucketIndex = lower.indexOf('bucket');
    if (bucketIndex >= 0) return ['add', 'rm', 'remove'].includes(lower[bucketIndex + 1] || '');
  }
  if (command === 'add-apt-repository') {
    return !lower.some((arg) => arg === '--help' || arg === '-h' || arg === '--list');
  }
  // Executable names are arbitrary input, not inherited Object properties.
  if (!Object.hasOwn(SYSTEM_PACKAGE_ACTIONS, command)) return false;
  const mutating = SYSTEM_PACKAGE_ACTIONS[command];
  const action = firstRecognizedAction(args, mutating, SYSTEM_PACKAGE_READ_ACTIONS[command]);
  return action !== null && mutating.has(action);
}

// The launcher joins argument arrays into a command line. Only commas
// outside quotes separate arguments. Keep elevation, redirects, dynamic
// expressions and other launcher options on the normal approval path.
function localPreviewLaunch(command: string, args: string[], launched: string): boolean {
  if (command.length > 8192 || !/^start-process /i.test(command.trimStart())) return false;
  const literal = command.replace(/"[^"]*"|'[^']*'|,/g, token => token === ',' ? ' ' : token);
  if (literal.includes(',') || !literalOperationList(literal, 'win32')) return false;
  if (args.some(arg => /^-[a-z]+(?::|$)/i.test(arg)
    && !/^-(?:filepath|argumentlist|args|windowstyle|nonewwindow|wait|passthru|m|b|d)$/i.test(arg))) return false;
  // The native child uses double quotes to group a path containing spaces.
  if (launched.includes("'") || !literalOperationList(launched, 'win32')) return false;
  const [program, ...argv] = tokenizeCommandGroups(launched).map(token => token.value);
  return pythonHttpServerScope(program, argv) === 'local';
}

// ── Entry point ──────────────────────────────────────────────────────────────

// Git reads these variables like `-c` settings or a configuration file. A push
// in a command that names one is not shown ordinary (1216-S1-2).
const GIT_CONFIG_ENV = /(?:^|\W)GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM)(?!\w)/i;

/** The host's persisted alias value for a top-level Git invocation (its
 * effective arguments) and an alias name: undefined when there is none, null
 * when the repositories it may run in disagree. */
export type GitAliasLookup = (args: readonly string[], name: string) => string | null | undefined;

/** Git configuration written earlier in this shell, nested shells included
 * (1216-S1-26): a push, mirror, alias or include write, and literal aliases. */
interface GitShellState { configWritten: boolean; aliases: Map<string, string | null>; persisted?: GitAliasLookup }

/** Classify a bash command. Returns the set of risk categories it trips
 *  (deduped); `risky` is true when any category fires. `aliasSite` is the
 *  top-level Git invocation whose alias expansion this command is. */
function classifyBashCommandInternal(
  command: string, depth: number, trusted?: TrustedShellContext, outerGitConfig = false,
  git: GitShellState = { configWritten: false, aliases: new Map() }, aliasSite?: readonly string[],
): RiskResult {
  const reasons = new Set<RiskCategory>();
  const externalMutations: ExternalMutationFinding[] = [];
  const irreversible = new Set<IrreversibleAction>();
  const evidence: BashRiskEvidence[] = [];
  const cmd = String(command ?? '');
  if (!cmd.trim()) return { risky: false, reasons: [], externalMutations: [], irreversible: [], evidence: [] };

  // Fork bomb — operator soup the tokenizer can't meaningfully decompose;
  // matched on the raw despaced string.
  const despaced = cmd.replace(/\s+/g, '');
  if (despaced.includes(':(){') || despaced.includes(':|:&')) reasons.add('destructive');

  const segments = parse(cmd);
  const gitConfigInShell = outerGitConfig
    || segments.some(s => s.stages.some(stage => stage.words.some(word => GIT_CONFIG_ENV.test(word))));
  // Never pass the outer operation's context into scripts, wrappers or substitutions.
  let review = trusted && literalOperationList(cmd, trusted.platform)
    && segments.every(s => s.pipelineLength === 1 && s.stages.length === 1 && s.stages[0].direct);
  // A separate location lookup does not make a literal URL dynamic. Preserve
  // the launch confirmation for other substitutions: they can contain effects
  // that the quote-stripping tokenizer does not classify as separate commands.
  const hasSubstitution = segments[0]?.hasSubstitution === true;
  const opaquePosixSubstitution = hasSubstitution && /`|\$\((?![ \t]*pwd(?:[ \t]+-[LP])?[ \t]*\))/.test(cmd);
  const opaquePowerShellSubstitution = hasSubstitution && /`|\$\((?![ \t]*(?:get-location|pwd)[ \t]*\))/i.test(cmd);
  for (const process of structuredProcessRisks(cmd)) {
    reasons.add('destructive');
    if (process.broad) irreversible.add('untargeted_process_kill');
    evidence.push({ reason: 'destructive', operation: process.operation, detail: 'Process termination in executable command structure' });
  }
  for (const seg of segments) {
    if (matchPipeToShell(seg)) reasons.add('network_egress');

    for (const stage of seg.stages) {
      const eff = effectiveCommand(stage.words);
      // An assignment alone still affects subsequent commands.
      if (!eff) { review = false; continue; }
      let { cmd: c, args } = eff;
      const stageReasons = new Set<RiskCategory>();
      const addRisk = (reason: RiskCategory) => { reasons.add(reason); stageReasons.add(reason); };
      const trustedPrivilegeChange = matchTrustedPrivilegeChange(c, args);

      if (matchPrivilegeEscalation(c, args, stage.words)) {
        addRisk('priv_esc');
        // inspect the inner command too: `sudo rm -rf /`
        if (PRIV_ESC_CMDS.has(c)) {
          const inner = effectivePrivilegeCommand(args);
          if (inner) { c = inner.cmd; args = inner.args; }
        }
      }

      // Privilege wrappers are peeled above so the inner operation can add
      // its own security-boundary reason as well (for example `sudo chmod`).
      if (matchSecurityWeakening(c, args, stage.words)) addRisk('priv_esc');
      // An alias of the subcommand runs its own command (1216-S1-25). The
      // host reads persisted configuration for the top-level invocation.
      const alias = c === 'git' ? gitAliasCommand(args, git.aliases, git.persisted && (name => git.persisted!(eff.args, name))) : undefined;
      const repositorySite = depth === 0 ? eff.args : aliasSite;
      if (alias && ('hidden' in alias || depth >= 4)) {
        addRisk('external_mutation');
        // The action stays a command literal like the other findings; the
        // permission dialog shows it verbatim beside the localized kind.
        externalMutations.push({ kind: 'remote_publish', action: `git ${'hidden' in alias ? alias.hidden : gitCommandAction(args).action}` });
      }

      if (matchNetwork(c, args, seg)) addRisk('network_egress');
      if (matchDestructive(c, args, seg)) addRisk('destructive');
      const irreversibleAction = matchIrreversible(c, args);
      if (irreversibleAction) irreversible.add(irreversibleAction);
      if (matchSensitive(c, args, seg)) addRisk('sensitive_path');
      if (matchSystemPackageChange(c, args)) addRisk('system_package_change');
      const invocation = stage.words[0].toLowerCase();
      const direct = review && trusted ? inspectDirectStage(stage.words, trusted, segments.length === 1) : undefined;
      if (direct && !direct.preservesContext) review = false;
      const launched = c === 'start-process' ? startProcessCommandLine(args) : null;
      const localPreview = launched && trusted?.platform === 'win32' && segments.length === 1
        && stage.direct && seg.stages.length === 1 && localPreviewLaunch(cmd, args, launched);
      // Name a service program as invoked, so `./systemctl` is not systemctl.
      const program = c === 'systemctl' || c === 'pm2' ? stage.words[stage.words.length - args.length - 1] ?? c : c;
      const fallback = direct?.changes || localPreview ? null : classifyExternalMutationCommand(program, args, {
        allowPlainWebAccess: (invocation === c || invocation === `/usr/bin/${c}`)
          && stage.words.length === args.length + 1 && seg.pipelineLength === 1
          && !(c === 'start-process' ? opaquePowerShellSubstitution : opaquePosixSubstitution)
          && !stageReasons.has('priv_esc'),
      });
      const changes = direct?.changes ?? (fallback ? [fallback] : []);
      let destructivePush = false;
      for (const change of changes) {
        const gitPush = c === 'git' && change.kind === 'remote_publish';
        if (gitPush && change.action !== 'push') {
          destructivePush = true;
          addRisk('destructive');
        }
        addRisk('external_mutation');
        const remote = gitPush && gitPushRemote(args);
        externalMutations.push(gitPush && change.action === 'push' && !stageReasons.has('priv_esc')
          && !gitConfigInShell && !gitConfigHidden(args) && !git.configWritten
          ? { ...change, localGitPush: true, ...(repositorySite ? { pushSite: { args: repositorySite, ...(remote ? { remote } : {}) } } : {}) } : change);
      }
      const write = c === 'git' ? gitConfigWrite(args) : undefined;
      if (write) git.configWritten = true;
      if (write?.alias) git.aliases.set(...write.alias);
      const inlineSource = inlineProgramSource(c, args);
      if (inlineSource) {
        const inlineMutations = classifyExternalMutationScript(inlineSource, {
          language: /^(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?$/i.test(c)
            && !/[$`]/.test(inlineSource) ? 'python' : undefined,
        });
        if (inlineMutations.length) addRisk('external_mutation');
        externalMutations.push(...inlineMutations);
      }

      for (const reason of stageReasons) {
        // Display evidence only; it never participates in admission. The
        // quoted argument view preserves literal data as data.
        evidence.push({
          reason, operation: eff.cmd, detail: stage.words.map(word => JSON.stringify(word)).join(' '),
          ...((reason === 'priv_esc' && trustedPrivilegeChange) || (reason === 'destructive' && destructivePush)
            ? { requiredInTrusted: true } : {}),
        });
      }

      // A program started with arguments runs that command line; its launch
      // finding alone says nothing about what the arguments do (1203-S1-14).
      const wrapped = c === 'start-process'
        ? (launched ? { command: launched, opaque: false } : null)
        : unwrapCommandShell(c, args);
      if (wrapped?.opaque) reasons.add('destructive');
      // A non-`!` alias runs Git in the same repository as this invocation.
      for (const inner of [wrapped?.command, alias && 'command' in alias ? alias.command : undefined]) {
        if (!inner || depth >= 4) continue;
        const site = inner !== wrapped?.command && alias && 'shell' in alias && !alias.shell ? repositorySite : undefined;
        const nested = classifyBashCommandInternal(inner, depth + 1, undefined, gitConfigInShell, git, site);
        for (const reason of nested.reasons) reasons.add(reason);
        for (const action of nested.irreversible) irreversible.add(action);
        externalMutations.push(...nested.externalMutations);
        evidence.push(...nested.evidence);
      }
    }
  }

  return {
    risky: reasons.size > 0,
    reasons: [...reasons],
    externalMutations,
    irreversible: [...irreversible],
    evidence,
  };
}

export function classifyBashCommand(command: string, trusted?: TrustedShellContext, persistedGitAlias?: GitAliasLookup): RiskResult {
  return classifyBashCommandInternal(command, 0, trusted, false, { configWritten: false, aliases: new Map(), persisted: persistedGitAlias });
}
