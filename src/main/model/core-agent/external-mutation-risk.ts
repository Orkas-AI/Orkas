/**
 * Structural detection for commands that can change state outside the local
 * conversation workspace: databases, remote hosts/files, deployed services,
 * external APIs, registries, and infrastructure control planes.
 *
 * Keep this deliberately narrower than a keyword scan. A word such as
 * "DELETE" in `echo`, documentation, or a search pattern is not an action.
 */

import { isIPv4 } from 'node:net';
import { tokenize } from '../../../core-agent/src/sandbox/shell-words';
import { pythonSqliteResources, type SqliteResource } from './python-sqlite-resources';
import { safeExternalHttpUrl } from '../../util/window-security';

export type ExternalMutationKind =
  | 'database_write'
  | 'remote_command'
  | 'remote_file_write'
  | 'service_change'
  | 'deployment_change'
  | 'external_api_write'
  | 'remote_publish'
  | 'external_launch';

export interface ExternalMutationFinding {
  kind: ExternalMutationKind;
  action: string;
  target?: string;
  /** Only ordinary Git pushes in the current local shell can skip Trusted approval. */
  localGitPush?: true;
  /** Internal, with `localGitPush`: the top-level Git invocation and the remote
   * it names, so the host can read that repository's push configuration. */
  pushSite?: { args: readonly string[]; remote?: string };
  /** Internal provenance only; the host authorizes the resource and removes it
   * before serializing the existing permission payload. */
  resource?: SqliteResource;
  /** Internal locality evidence, read only by the `all_files_auto` filter and
   * removed with `resource` before serialization. `sqlite_script`: a database
   * write in Python source whose only database module is `sqlite3`. `launch`:
   * opens a local program or file. 'web_batch' opens only literal web URLs. */
  local?: 'sqlite_script' | 'launch' | 'web_batch';
  /** Internal: literal `connect(...)` targets found with `sqlite_script`
   * evidence, for the host's location check. */
  sqliteTargets?: string[];
}

const HELP_FLAGS = new Set(['--help', '-h', '-?', '/?', '--version']);
const CURL_WRITE_METHODS = new Set(['post', 'put', 'patch', 'delete']);
const CURL_DATA_FLAGS = new Set(['-d', '--data', '--data-ascii', '--data-binary', '--data-raw', '--data-urlencode']);
const CURL_WRITE_FLAGS = new Set([
  ...CURL_DATA_FLAGS,
  '-F', '--form', '--form-string', '-T', '--upload-file', '--json',
  '-body', '-infile', '-form',
]);
const SSH_OPTIONS_WITH_VALUE = new Set([
  '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-R', '-S', '-W', '-w',
]);
const DATABASE_CLIENTS = new Set(['mysql', 'mysql.exe', 'mariadb', 'psql', 'sqlcmd', 'sqlcmd.exe', 'mongosh', 'mongo']);
const SQL_ARG_FLAGS = new Set(['-e', '--execute', '-c', '--command', '-q', '--query']);
const SERVICE_ACTIONS = new Set(['restart', 'reload', 'start', 'stop', 'enable', 'disable', 'delete']);

const SQL_WRITE_RE = /\b(insert\s+into|update\s+[a-z0-9_$"`.\[\]-]+\s+set|delete\s+from|replace\s+into|merge\s+into|upsert\b|create\s+(?:table|index|view|schema|database|user|role)\b|alter\s+(?:table|view|schema|database|user|role)\b|drop\s+(?:table|index|view|schema|database|user|role)\b|truncate\s+(?:table\s+)?|grant\s+|revoke\s+|rename\s+table\b)\b/i;
const SQL_IDENTIFIER_CHAR = /[\w$\u0080-\uffff]/;
const SQL_GROUP_PREFIXES = new Set([
  'select', 'distinct', 'from', 'where', 'having', 'in', 'exists', 'values',
  'as', 'on', 'and', 'or', 'not', 'when', 'then', 'else', 'by', 'returning',
]);

function commandName(raw: string): string {
  return (raw.split(/[\\/]/).pop() || raw).toLowerCase();
}

function cleanTarget(raw: string | undefined): string | undefined {
  const value = String(raw || '').trim().replace(/^[`'"\[]|[`'"\],;)]$/g, '');
  if (!value || value.includes('$(') || value.includes('${')) return undefined;
  return value.slice(0, 120);
}

function isSqlCallOpening(code: string, opening: number): boolean {
  let end = opening - 1;
  while (end >= 0 && /\s/.test(code[end])) end--;
  if (code[end] === ']') return true;
  let start = end;
  while (start >= 0 && SQL_IDENTIFIER_CHAR.test(code[start])) start--;
  if (start === end) return false;
  if (!SQL_GROUP_PREFIXES.has(code.slice(start + 1, end + 1).toLowerCase())) return true;
  while (start >= 0 && /\s/.test(code[start])) start--;
  return code[start] === '.';
}

/** Keep legacy write evidence only in the arguments of an opaque SQL call.
 * Parentheses and name tokens come from masked SQL, not quoted data/comments. */
function restoreSqlCallArguments(text: string, code: string, literals: ReadonlyArray<readonly [number, number]>): string {
  if (!literals.length) return code;
  const parentheses = code.matchAll(/[()]/g);
  let next = parentheses.next();
  let depth = 0;
  let callDepth = 0;
  let from = 0;
  const parts: string[] = [];
  for (const [start, end] of literals) {
    while (!next.done && next.value.index < start) {
      if (next.value[0] === '(') {
        depth++;
        if (!callDepth && isSqlCallOpening(code, next.value.index)) callDepth = depth;
      } else {
        if (callDepth === depth) callDepth = 0;
        depth = Math.max(0, depth - 1);
      }
      next = parentheses.next();
    }
    if (!callDepth) continue;
    parts.push(code.slice(from, start), text.slice(start, end));
    from = end;
  }
  if (!parts.length) return code;
  parts.push(code.slice(from));
  return parts.join('');
}

/** Keep offsets into the original SQL for target display. Quoted identifiers
 * still occupy an identifier position but cannot contribute SQL keywords. */
function sqlCode(text: string, postgres: boolean): string {
  const delimiter = /--|\/\*|['"`]|\\|#|\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/g;
  const lineBody = /[^\r\n]*/y;
  const parts: string[] = [];
  const potentialSqlArguments: Array<readonly [number, number]> = [];
  let from = 0;
  for (let match = delimiter.exec(text); match; match = delimiter.exec(text)) {
    const start = match.index;
    const token = match[0];
    const body = delimiter.lastIndex;
    let end: number;
    let mask = ' ';
    if (token === '--') {
      // MySQL requires whitespace after --. Leave ambiguous input unchanged.
      if (!postgres && body < text.length && !/\s/.test(text[body])) return text;
      lineBody.lastIndex = body;
      lineBody.exec(text);
      end = lineBody.lastIndex;
    } else if (token === '/*') {
      const close = text.indexOf('*/', body);
      if (close < 0 || /^m?!/i.test(text.slice(body, body + 2))) return text;
      const nested = text.indexOf('/*', body);
      if (nested >= 0 && nested < close) return text;
      end = close + 2;
    } else if (token.startsWith('$')) {
      if (!postgres) return text;
      if (start > 0 && /[\w$\u0080-\uffff]/.test(text[start - 1])) continue;
      const close = text.indexOf(token, body);
      if (close < 0) return text;
      end = close + token.length;
      mask = '?';
    } else {
      // Backslash escape and # comment rules vary across clients and modes.
      if (token === '\\' || token === '#') return text;
      end = body;
      for (;;) {
        const close = text.indexOf(token, end);
        if (close < 0 || text.slice(end, close).includes('\\')) return text;
        end = close + 1;
        if (text[end] !== token) break;
        end++;
      }
      mask = token === "'" ? '?' : '_';
    }
    // Double quotes are also string delimiters in some non-PG SQL modes.
    if ((mask === '?' || (token === '"' && !postgres)) && SQL_WRITE_RE.test(text.slice(start, end))) {
      potentialSqlArguments.push([start, end]);
    }
    parts.push(text.slice(from, start), mask.repeat(end - start));
    delimiter.lastIndex = from = end;
  }
  parts.push(text.slice(from));
  const code = parts.join('');
  // These forms can execute a quoted body as code. Preserve existing
  // detection inside it when lexical analysis cannot prove it is just data.
  if (/\b(?:do|exec(?:ute)?|call|create\s+(?:or\s+replace\s+)?(?:function|procedure|trigger))\b|\b(?:dblink(?:_exec)?|eval|sp_executesql)\s*\(/i.test(code)) return text;
  return restoreSqlCallArguments(text, code, potentialSqlArguments);
}

function sqlFinding(text: string, postgres = false): ExternalMutationFinding | null {
  const code = sqlCode(text, postgres);
  const match = SQL_WRITE_RE.exec(code);
  if (!match) return null;
  const phrase = match[1].toLowerCase().replace(/\s+/g, ' ');
  const action = phrase.split(' ')[0];
  const statement = code.slice(match.index);
  const targetMatch = /(?:insert\s+into|update|delete\s+from|replace\s+into|merge\s+into)\s+([a-z0-9_$"`.\[\]-]+)/i.exec(statement)
    || /(?:create|alter|drop|truncate|rename)\s+(?:(?:table|index|view|schema|database|user|role)\s+)?(?:if\s+(?:not\s+)?exists\s+)?([a-z0-9_$"`.\[\]-]+)/i.exec(statement);
  const targetEnd = targetMatch ? match.index + targetMatch.index + targetMatch[0].length : 0;
  const target = targetMatch ? cleanTarget(text.slice(targetEnd - targetMatch[1].length, targetEnd)) : undefined;
  return { kind: 'database_write', action, ...(target ? { target } : {}) };
}

function firstAction(args: readonly string[], optionsWithValues: ReadonlySet<string> = new Set()): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg) continue;
    if (optionsWithValues.has(arg)) { index++; continue; }
    if (arg.startsWith('-')) continue;
    return arg.toLowerCase();
  }
  return undefined;
}

// Script hosts can run a command line that the shell classifier never sees;
// launching one through open/Start-Process is not a local program launch.
const LAUNCH_SCRIPT_HOSTS = /^(?:powershell|pwsh|cmd|command|bash|sh|zsh|dash|ksh|fish|wsl|wt|conhost|python(?:w|3(?:\.\d+)?)?|py|node|deno|bun|ruby|perl|php|wscript|cscript|mshta|rundll32|regsvr32|msiexec|osascript|terminal|iterm2?)(?:\.(?:exe|app|com))?$/i;
// Script, installer and shortcut files run or redirect to something other than
// the named local file.
const LAUNCH_INDIRECT_EXTENSIONS = /\.(?:sh|bash|zsh|command|tool|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|py|pyw|rb|pl|php|scpt|applescript|workflow|reg|msi|msix|appx|pkg|mpkg|dmg|lnk|url|webloc|inetloc|desktop|scr|cpl)$/i;

/** True when every operand and option value of an open/Start-Process call
 * names a local program or file. Variables, URLs, protocol links, UNC shares,
 * elevation, alternate credentials, script hosts and shortcuts are not local. */
function launchIsLocal(args: readonly string[]): boolean {
  for (const raw of args) {
    const arg = String(raw || '').trim().replace(/^['"]|['"]$/g, '');
    const lower = arg.toLowerCase();
    if (!arg) continue;
    if (/[$`%\x00-\x1f]/.test(arg)) return false;
    if (/^-(?:verb|credential)(?::|$)/.test(lower)) return false;
    // A one-letter prefix is a Windows drive, not a URL scheme.
    if (/^[a-z][a-z0-9+.-]+:/i.test(arg) || arg.includes('://') || /^(?:\\\\|\/\/)/.test(arg)) return false;
    if (arg.startsWith('-')) continue;
    for (const part of arg.split(',')) {
      const name = (part.trim().replace(/^['"]|['"]$/g, '').split(/[\\/]/).pop() || '');
      if (LAUNCH_SCRIPT_HOSTS.test(name) || LAUNCH_INDIRECT_EXTENSIONS.test(name)) return false;
    }
  }
  return true;
}

const START_PROCESS_PARAMETERS = [
  'filepath', 'argumentlist', 'credential', 'workingdirectory', 'loaduserprofile', 'nonewwindow', 'passthru',
  'redirectstandarderror', 'redirectstandardinput', 'redirectstandardoutput', 'verb', 'windowstyle', 'wait',
  'usenewenvironment', 'environment', 'whatif', 'confirm',
];
const START_PROCESS_ALIASES: Readonly<Record<string, string>> = {
  path: 'filepath', pspath: 'filepath', args: 'argumentlist', lup: 'loaduserprofile', nnw: 'nonewwindow',
  rse: 'redirectstandarderror', rsi: 'redirectstandardinput', rso: 'redirectstandardoutput',
};
const START_PROCESS_SWITCHES = new Set(['loaduserprofile', 'nonewwindow', 'passthru', 'wait', 'usenewenvironment', 'whatif', 'confirm']);

/** The program and arguments a `Start-Process` call runs, as one command line,
 * when it passes arguments; otherwise null. The launched program receives
 * them as if it ran directly, so the classifier can inspect that command. */
export function startProcessCommandLine(args: readonly string[]): string | null {
  let program: string | undefined;
  const named: string[] = [];
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = String(args[index] ?? '');
    const option = /^-([A-Za-z]+)(?::([\s\S]*))?$/.exec(arg);
    const name = option?.[1].toLowerCase();
    // PowerShell accepts an alias or any unambiguous parameter prefix.
    const matches = name ? START_PROCESS_PARAMETERS.filter(parameter => parameter.startsWith(name)) : [];
    const parameter = name && (START_PROCESS_ALIASES[name] ?? (matches.length === 1 ? matches[0] : matches.find(p => p === name)));
    if (!parameter) { positional.push(arg); continue; }
    // `-WhatIf` only describes the launch; `-WhatIf:$false` runs it.
    if (parameter === 'whatif' && !/^\$false$/i.test(option![2] ?? '')) return null;
    if (START_PROCESS_SWITCHES.has(parameter)) continue;
    const value = option![2] ?? args[++index];
    if (value === undefined) continue;
    if (parameter === 'filepath') program = value;
    else if (parameter === 'argumentlist') named.push(value);
  }
  // Positional binding: FilePath first, then ArgumentList.
  if (program === undefined) program = positional.shift();
  // An argument array arrives as one comma-joined word.
  const argv = [...named, ...positional].map(value => value.replace(/,/g, ' ').trim()).filter(Boolean);
  if (!program || !argv.length) return null;
  const file = program.replace(/"/g, '');
  return `${/\s/.test(file) ? `"${file}"` : file} ${argv.join(' ')}`;
}

function launchFinding(action: string, target: string | undefined, args: readonly string[]): ExternalMutationFinding | null {
  if (!target) return null;
  const displayTarget = cleanTarget(target);
  return {
    kind: 'external_launch', action,
    ...(displayTarget ? { target: displayTarget } : {}),
    ...(launchIsLocal(args) ? { local: 'launch' as const } : {}),
  };
}

export function isLiteralWebUrl(url: string): boolean {
  return /^https?:\/\/[^/]/i.test(url)
    && !/[\s\\$`*{}\u0000-\u001f\u007f]|%(?![a-f0-9]{2})|%[a-z_][\w]*%/i.test(url)
    && safeExternalHttpUrl(url) !== null;
}

function isPlainWebLaunch(args: readonly string[], powershell = false): boolean {
  const operands = powershell && args[0]?.toLowerCase() === '-filepath' ? args.slice(1) : args;
  return operands.length === 1 && (!powershell || !operands[0].includes(',')) && isLiteralWebUrl(operands[0]);
}

function hasHelp(args: readonly string[]): boolean {
  return args.some((arg) => HELP_FLAGS.has(arg.toLowerCase()));
}

// psql groups display switches with -X. Only -c takes SQL, either the
// remainder of this word or the next argument. Keep detection and the
// temporary-table check on the same interpretation of these switches.
export function psqlShortOptions(arg: string): { noRc: boolean; command?: string } | undefined {
  const match = /^-([XqAte]*)(?:c(.*))?$/s.exec(arg);
  if (!match || arg === '-') return;
  return { noRc: match[1].includes('X'), command: match[2] };
}

function databaseMutation(args: readonly string[], postgres: boolean): ExternalMutationFinding | null {
  for (let i = 0; i < args.length; i++) {
    const lower = args[i].toLowerCase();
    const options = postgres && psqlShortOptions(args[i]);
    if (options) {
      if (options.command === undefined) continue;
      const finding = sqlFinding(options.command || args[++i] || '', true);
      if (finding) return finding;
      continue;
    }
    if (SQL_ARG_FLAGS.has(lower) && args[i + 1]) {
      const finding = sqlFinding(args[i + 1], postgres);
      if (finding) return finding;
      i++;
      continue;
    }
    const equal = /^(?:--execute|--command|--query)=(.*)$/is.exec(args[i]);
    if (equal) {
      const finding = sqlFinding(equal[1], postgres);
      if (finding) return finding;
    }
  }
  return null;
}

const METHOD_OVERRIDE_HEADER = /^\s*x-(?:http-method(?:-override)?|method-override)\s*:\s*([A-Za-z]+)\s*$/i;
const METHOD_OVERRIDE_ENTRY = /(?:^|[{;\s])x-(?:http-method(?:-override)?|method-override)\s*=\s*([A-Za-z]+)/i;

/** The write method one curl or PowerShell web option and its value select:
 * an explicit POST, PUT, PATCH or DELETE, or a method-override header naming
 * any method other than GET or HEAD (1216-S1-27). Every curl walker decides
 * writes here, so a query read cannot carry an overridden method. */
export function curlWriteMethod(option: string, value: string | undefined): string | undefined {
  const lower = option.toLowerCase();
  const inline = /^(?:--request|--method)=(.*)$/is.exec(option);
  if (inline || lower === '-x' || lower === '--request' || lower === '-method') {
    const method = (inline ? inline[1] : value ?? '').toLowerCase();
    return CURL_WRITE_METHODS.has(method) ? method.toUpperCase() : undefined;
  }
  const header = /^-headers?$/.test(lower) ? METHOD_OVERRIDE_ENTRY.exec(value ?? '')
    : METHOD_OVERRIDE_HEADER.exec((option === '-H' || lower === '--header' ? value : /^-H./.test(option) ? option.slice(2) : '') ?? '');
  const method = header?.[1].toUpperCase();
  return method && method !== 'GET' && method !== 'HEAD' ? method : undefined;
}

// Only call at an option boundary. Removing switches from an unparsed argv
// could turn a value into a method, URL or another option.
export function trustedCurlOptionWidth(args: readonly string[], i: number): 0 | 1 | 2 {
  const arg = args[i];
  if (/^-[sSfi46]+$/.test(arg) || ['--compressed', '--fail-with-body', '--include', '--no-progress-meter',
    '--ipv4', '--ipv6', '--http1.1', '--http2'].includes(arg)) return 1;
  if (arg === '-w' || arg === '--write-out') {
    // Other formats can read a file or direct output to one.
    return /^%\{(?:http_code|response_code)\}(?:\\n)?$/.test(args[i + 1] ?? '') ? 2 : 0;
  }
  if (arg === '-H' || arg === '--header') {
    return /^(?:Accept:\s*(?:application\/json|\*\/\*)|Content-Type:\s*application\/json(?:\s*;\s*charset\s*=\s*utf-8)?|Authorization:\s*Bearer [a-z0-9._~+\/=-]+)$/i
      .test(args[i + 1] ?? '') ? 2 : 0;
  }
  const short = /^-[sSfi46]*m(.*)$/.exec(arg);
  if (!short && arg !== '--max-time' && arg !== '--connect-timeout') return 0;
  const seconds = short?.[1] || args[i + 1];
  if (!seconds || !/^\d+(?:\.\d+)?$/.test(seconds) || !Number.isFinite(Number(seconds)) || Number(seconds) <= 0) return 0;
  return short?.[1] ? 1 : 2;
}

// Prove one transfer, consuming option values in order. A value of "-G" is
// not a GET switch. Unknown options, other transfers and file inputs cannot
// inherit the query exemption.
export function isCurlQueryRead(args: readonly string[], trustedPlatform?: NodeJS.Platform): boolean {
  const trustedSingle = trustedPlatform !== undefined;
  let get = false, data = false, dump = false, url = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (curlWriteMethod(arg, args[i + 1])) return false;
    const width = trustedSingle ? trustedCurlOptionWidth(args, i) : 0;
    if (width) {
      i += width - 1;
    } else if (trustedSingle && ['--retry', '--retry-delay', '--retry-max-time'].includes(arg)) {
      // Only reads can be repeated. Never apply this to JSON actions.
      if (!/^\d{1,9}$/.test(args[++i] ?? '')) return false;
    } else if (trustedSingle && (arg === '-A' || arg === '--user-agent')) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_. ()/-]*$/.test(args[++i] ?? '')) return false;
    } else if (trustedSingle && arg === '--url' && !url && isLiteralWebUrl(args[i + 1] ?? '')) {
      url = true;
      i++;
    } else if ((trustedSingle ? /^-[qfsSLIgGi46]+$/ : /^-[qfsSLIgG]+$/).test(arg)) {
      if (trustedSingle && arg.includes('L')) return false;
      if (arg.includes('G')) get = true;
    } else if (arg === '--get') {
      get = true;
    } else if (['--silent', '--show-error', '--location', '--head', '--fail', '--disable'].includes(arg)) {
      if (trustedSingle && arg === '--location') return false;
      continue;
    } else if (arg === '-X' || arg === '--request') {
      if (!['GET', 'HEAD'].includes(args[++i])) return false;
    } else if (arg === '-H' || arg === '--header') {
      if (trustedSingle) return false; // Only the reviewed headers above qualify.
      const header = args[++i];
      if (!header || !/^[\w-]+:/.test(header) || /[$`\r\n]/.test(header)) return false;
    } else if (arg === '-D' || arg === '--dump-header' || arg === '-o' || arg === '--output') {
      const file = args[++i];
      const discard = trustedPlatform !== 'win32' && (arg === '-o' || arg === '--output') && file === '/dev/null';
      if (trustedSingle && file !== '-' && !discard) return false;
      if (!file || /[$`*{}%]/.test(file) || file.startsWith('#') || (file !== '-' && file.startsWith('-'))) return false;
      if (arg === '-D') dump = true;
    } else if (CURL_DATA_FLAGS.has(arg) || arg.startsWith('--data=')) {
      const value = arg.startsWith('--data=') ? arg.slice(7) : args[++i];
      if (!value || /[$`*{}]/.test(value) || /^[#@]/.test(value)
        || (arg === '--data-urlencode' && /^[^=]*@/.test(value))) return false;
      data = true;
    } else if (!url && isLiteralWebUrl(arg)) {
      url = true;
    } else return false;
  }
  return url && (data ? get : dump);
}

/** The write method the PowerShell `-Headers` table at word `i` overrides.
 * Ask in ascending word order. A table spans the words up to its closing
 * brace, or to the end without one. Tables that share that end are suffixes
 * of the first, so they reuse its scan until it is behind them, and a command
 * of repeated or unclosed tables is read in linear time. */
function headerTableOverrides(args: readonly string[]): (i: number) => string | undefined {
  let text = '';
  const start: number[] = [];
  const close: number[] = [];
  let scannedEnd = -1, found = -1, method: string | undefined;
  return (i) => {
    if (i + 1 >= args.length) return undefined;
    if (!start.length) {
      text = args.join(' ');
      for (let j = 0, offset = 0; j < args.length; offset += args[j++].length + 1) start.push(offset);
      for (let j = args.length - 1, next = j; j >= 0; j--) {
        close[j] = next;
        if (args[j].endsWith('}')) next = j;
      }
    }
    // The joining space before the table stands for the start of its value.
    const from = start[i + 1] - 1;
    const end = start[close[i]] + args[close[i]].length;
    if (end !== scannedEnd || from > found) {
      const match = METHOD_OVERRIDE_ENTRY.exec(text.slice(from, end));
      scannedEnd = end;
      found = match ? from + match.index : Infinity;
      method = match?.[1].toUpperCase();
    }
    return method && method !== 'GET' && method !== 'HEAD' ? method : undefined;
  };
}

function curlMutation(args: readonly string[], native: boolean): ExternalMutationFinding | null {
  // curl's -H is a header, not -h (help), and -D is not -d (data).
  if (native ? HELP_FLAGS.has(args[0]) : hasHelp(args)) return null;
  let unverifiedTransfer = false;
  const table = native ? undefined : headerTableOverrides(args);
  // A server that honors an override runs the overriding method.
  const override = args.map((arg, i) => !/^-H|^--header$|^-headers?$/i.test(arg) ? undefined
    : table && /^-headers?$/i.test(arg) ? table(i) : curlWriteMethod(arg, args[i + 1])).find(Boolean);
  if (override) return { kind: 'external_api_write', action: override };
  for (let i = 0; i < args.length; i++) {
    if (native && args[i] === '-D') {
      unverifiedTransfer = true;
      continue;
    }
    const lower = args[i].toLowerCase();
    const method = curlWriteMethod(args[i], args[i + 1]);
    if (method) return { kind: 'external_api_write', action: method };
    if (CURL_WRITE_FLAGS.has(args[i]) || CURL_WRITE_FLAGS.has(lower) || lower.startsWith('--data=') || lower.startsWith('--form=') || lower.startsWith('--upload-file=')) {
      return { kind: 'external_api_write', action: lower.includes('upload') || args[i] === '-T' ? 'UPLOAD' : 'POST' };
    }
  }
  return unverifiedTransfer ? { kind: 'external_api_write', action: 'unverified transfer' } : null;
}

function remoteDestination(args: readonly string[]): string | undefined {
  if (args.some((arg) => arg === '--dry-run' || arg === '-n')) return undefined;
  let endOfFlags = false;
  const operands: string[] = [];
  for (const arg of args) {
    if (!endOfFlags && arg === '--') { endOfFlags = true; continue; }
    if (!endOfFlags && arg.startsWith('-')) continue;
    operands.push(arg);
  }
  const destination = operands.at(-1);
  if (!destination || /^[a-z][a-z0-9+.-]*:\/\//i.test(destination) || /^[a-z]:[\\/]/i.test(destination)) return undefined;
  return /^[^\s/:]+@[^\s:]+:.+|^[a-z0-9_.-]+:.+/i.test(destination) ? cleanTarget(destination) : undefined;
}

function sshPayload(args: readonly string[]): { host?: string; command?: string } {
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') { index++; break; }
    if (!arg.startsWith('-')) break;
    if (SSH_OPTIONS_WITH_VALUE.has(arg)) index++;
  }
  const host = cleanTarget(args[index]);
  const command = args.slice(index + 1).join(' ').trim();
  return { host, ...(command ? { command } : {}) };
}

// A double-quoted shell word. The former `"(?:\\.|[^"])*"` overlapped on
// backslashes and backtracked exponentially on an unclosed quote. The first
// branch is the same closed string without overlap; the second gives an
// unclosed one the result the former reached by backtracking (it ends at the
// last escaped quote, as PowerShell ends `"a\"`), both in linear time.
const DOUBLE_QUOTED_WORD = String.raw`"(?:\\[\s\S]|[^"\\])*"|"(?=(?:\\[\s\S]|[^"\\])*\\?$)[\s\S]*\\"`;

interface ShellStage {
  words: string[];
  redirectTargets: string[];
}

function shellStages(command: string): ShellStage[] {
  const raw = command.match(new RegExp(String.raw`${DOUBLE_QUOTED_WORD}|'[^']*'|&&|\|\||>>|[;&|>]|[^\s;&|>]+`, 'g')) || [];
  const stages: ShellStage[] = [];
  let words: string[] = [];
  let redirectTargets: string[] = [];
  let expectRedirect = false;
  const flush = () => {
    if (words.length || redirectTargets.length) stages.push({ words, redirectTargets });
    words = [];
    redirectTargets = [];
    expectRedirect = false;
  };
  for (const token of raw) {
    if (new Set([';', '&&', '||', '&', '|']).has(token)) { flush(); continue; }
    if (token === '>' || token === '>>') { expectRedirect = true; continue; }
    const value = token.replace(/^['"]|['"]$/g, '');
    if (expectRedirect) { redirectTargets.push(value); expectRedirect = false; continue; }
    words.push(value);
  }
  flush();
  return stages;
}

function effectiveRemoteCommand(words: readonly string[]): { cmd: string; args: string[] } | null {
  let remaining = [...words];
  const optionsWithValues = new Set([
    '-C', '-D', '-g', '-h', '-p', '-R', '-T', '-u', '--chdir', '--close-from',
    '--group', '--host', '--prompt', '--role', '--type', '--unset', '--user',
  ]);
  while (remaining.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(remaining[0])) remaining.shift();
  while (remaining.length) {
    const wrapper = commandName(remaining[0]);
    if (!new Set(['sudo', 'doas', 'env', 'command', 'builtin', 'exec', 'nohup']).has(wrapper)) break;
    remaining.shift();
    while (remaining.length) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(remaining[0])) { remaining.shift(); continue; }
      if (remaining[0] === '--') { remaining.shift(); break; }
      if (!remaining[0].startsWith('-')) break;
      const option = remaining.shift()!;
      if (optionsWithValues.has(option) && remaining.length) remaining.shift();
    }
  }
  if (!remaining.length) return null;
  return { cmd: commandName(remaining[0]), args: remaining.slice(1) };
}

function shellLikeMutation(command: string): ExternalMutationFinding | null {
  const text = command.trim();
  if (!text || /(?:^|\s)--dry-run(?:\s|=|$)/i.test(text)) return null;
  for (const stage of shellStages(text)) {
    const effective = effectiveRemoteCommand(stage.words);
    if (!effective) continue;
    const direct = classifyExternalMutationCommand(effective.cmd, effective.args, { allowPlainWebAccess: false });
    if (direct) return direct;
    if (stage.redirectTargets.length) {
      const target = cleanTarget(stage.redirectTargets.at(-1));
      return { kind: 'remote_command', action: 'redirect', ...(target ? { target } : {}) };
    }
    const { cmd, args } = effective;
    if (new Set(['rm', 'mv', 'cp', 'install', 'chmod', 'chown', 'truncate']).has(cmd) && !hasHelp(args)) {
      const target = cleanTarget(args.filter((arg) => !arg.startsWith('-')).at(-1));
      return { kind: 'remote_command', action: cmd, ...(target ? { target } : {}) };
    }
    if (cmd === 'sed' && args.some((arg) => /^-[a-z]*i[a-z]*$/i.test(arg) || arg === '--in-place')) {
      const target = cleanTarget(args.filter((arg) => !arg.startsWith('-')).at(-1));
      return { kind: 'remote_command', action: 'sed', ...(target ? { target } : {}) };
    }
    if (cmd === 'tee' && !hasHelp(args)) {
      const target = cleanTarget(args.filter((arg) => !arg.startsWith('-')).at(-1));
      return { kind: 'remote_command', action: 'tee', ...(target ? { target } : {}) };
    }
  }
  return null;
}

const GIT_GLOBAL_VALUES = new Set(['-c', '-C', '--config-env', '--exec-path', '--git-dir', '--namespace', '--super-prefix', '--work-tree']);

/** Git global options bind values before the subcommand. Argument text (for
 * example a log search for "push") does not select an operation. */
export function gitCommandAction(args: readonly string[]): { action?: string; index: number } {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === '--') { index++; break; }
    if (!arg.startsWith('-')) break;
    if (GIT_GLOBAL_VALUES.has(arg)) { index += 2; continue; }
    index++;
  }
  return { action: args[index]?.toLowerCase(), index };
}

/** `-c` and `--config-env` settings before the subcommand, keyed in lower
 * case. A bare `-c` key is true; `--config-env` reads the value from the
 * environment, so the command does not show it. */
function gitCommandConfig(args: readonly string[], actionIndex: number): { key: string; value?: string }[] {
  const config: { key: string; value?: string }[] = [];
  for (let i = 0; i < actionIndex; i++) {
    const arg = args[i];
    const fromEnvironment = arg === '--config-env' || arg.startsWith('--config-env=');
    if (arg !== '-c' && !fromEnvironment) {
      if (GIT_GLOBAL_VALUES.has(arg)) i++;
      continue;
    }
    const setting = arg.startsWith('--config-env=') ? arg.slice('--config-env='.length) : args[++i] ?? '';
    const equals = setting.indexOf('=');
    config.push({
      key: (equals < 0 ? setting : setting.slice(0, equals)).toLowerCase(),
      value: fromEnvironment ? undefined : equals < 0 ? 'true' : setting.slice(equals + 1),
    });
  }
  return config;
}

/** Settings whose effect the command does not show: an included file, or a
 * push refspec read from the environment. Such a push is not shown ordinary. */
export function gitConfigHidden(args: readonly string[]): boolean {
  return gitCommandConfig(args, gitCommandAction(args).index).some(({ key, value }) => (
    /^include(?:if\..+)?\.path$/.test(key) || (value === undefined && /^remote\..+\.push$/.test(key))));
}

// `git --list-cmds=main` (2.52) plus common external commands. Git runs one of
// these instead of an alias of the same name; most commands need no lookup.
const GIT_MAIN_COMMANDS = new Set(`add am annotate apply archimport archive backfill bisect blame branch bugreport
bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick
citool clean clone column commit commit-graph commit-tree config count-objects credential credential-cache
credential-netrc credential-osxkeychain credential-store cvsexportcommit cvsimport cvsserver daemon describe
diagnose diff diff-files diff-index diff-pairs diff-tree difftool fast-export fast-import fetch fetch-pack
filter-branch fmt-merge-msg for-each-ref for-each-repo format-patch fsck fsck-objects gc get-tar-commit-id grep
gui hash-object help hook http-backend http-fetch http-push imap-send index-pack init init-db instaweb
interpret-trailers last-modified lfs log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge
merge-base merge-file merge-index merge-octopus merge-one-file merge-ours merge-recursive merge-recursive-ours
merge-recursive-theirs merge-resolve merge-subtree merge-tree mergetool mktag mktree multi-pack-index mv name-rev
notes p4 pack-objects pack-redundant pack-refs patch-id pickaxe prune prune-packed pull push quiltimport
range-diff read-tree rebase receive-pack reflog refs remote remote-ext remote-fd remote-ftp remote-ftps
remote-http remote-https repack replace replay repo request-pull rerere reset restore rev-list rev-parse revert rm
send-email send-pack shell shortlog show show-branch show-index show-ref sparse-checkout stage stash status
stripspace submodule subtree svn switch symbolic-ref tag unpack-file unpack-objects update-index update-ref
update-server-info upload-archive upload-pack var verify-commit verify-pack verify-tag version whatchanged
worktree write-tree`.split(/\s+/));

export const isGitMainCommand = (name: string) => GIT_MAIN_COMMANDS.has(name);

const shellWord = (word: string) => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;

/** The command a Git alias of the invoked subcommand runs, to classify on
 * its own (1216-S1-25), or `hidden` when its value is not shown. A `-c`
 * setting wins over a definition earlier in the shell (`known`, lower-case
 * names; null when not literal), which wins over the host's persisted value.
 * Git runs a main command instead of an alias of that name, but older Git
 * lacks some of them, so the alias is classified as well. A `!` value is a
 * shell command that receives the remaining arguments. */
export function gitAliasCommand(
  args: readonly string[], known?: ReadonlyMap<string, string | null>, persisted?: (name: string) => string | null | undefined,
): { command: string; shell: boolean } | { hidden: string } | undefined {
  const { action, index } = gitCommandAction(args);
  if (!action) return;
  const setting = gitCommandConfig(args, index).filter(({ key }) => key === `alias.${action}`).at(-1);
  const shown = setting ? setting.value ?? null : known?.get(action);
  const value = shown === undefined ? persisted?.(action) : shown && !/[$`]/.test(shown) ? shown : null;
  if (value === undefined) return;
  if (value === null) return { hidden: action };
  const rest = args.slice(index + 1).map(shellWord);
  if (value.trimStart().startsWith('!')) return { command: [value.trimStart().slice(1), ...rest].join(' '), shell: true };
  const words = [...args.slice(0, index), ...tokenize(value).map(token => token.value)].map(shellWord);
  return { command: ['git', ...words, ...rest].join(' '), shell: false };
}

const GIT_PUSH_CONFIG_KEY = /^(?:remote\..+\.(?:mirror|push)|alias\..+|include\.path|includeif\..+\.path)$/;

/** A configuration write that can make a later push in the same shell
 * destructive or define the alias a later command runs (1216-S1-26):
 * `git config` setting a push, mirror, alias or include key (or opening the
 * editor), and `git remote add --mirror` for pushes. */
export function gitConfigWrite(args: readonly string[]): { alias?: [string, string | null] } | undefined {
  const { action, index } = gitCommandAction(args);
  const rest = args.slice(index + 1);
  if (action === 'remote') return rest[0] === 'add' && rest.some(arg => arg === '--mirror' || arg === '--mirror=push') ? {} : undefined;
  if (action !== 'config') return;
  const operands: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (['-f', '--file', '--blob', '-t', '--type', '--default', '--comment', '--value'].includes(rest[i])) i++;
    else if (/^-(?:e|-edit)$/.test(rest[i])) return {};
    else if (/^-(?:l|-get.*|-list|-unset.*|-remove-section|-rename-section)$/.test(rest[i])) return;
    else if (!rest[i].startsWith('-')) operands.push(rest[i]);
  }
  if (operands[0] === 'edit') return {};
  const [key, value] = operands[0] === 'set' ? operands.slice(1) : /^(?:get|list|unset|remove-section|rename-section)$/.test(operands[0] ?? '') ? [] : operands;
  if (value === undefined || !GIT_PUSH_CONFIG_KEY.test(key.toLowerCase())) return;
  return key.toLowerCase().startsWith('alias.') ? { alias: [key.slice(6).toLowerCase(), /[$`]/.test(value) ? null : value] } : {};
}

/** The options that select the repository of a Git invocation, or null when
 * one of their values is not literal (1216-S1-26). */
export function gitRepositoryOptions(args: readonly string[]): string[] | null {
  const options: string[] = [];
  const { index } = gitCommandAction(args);
  for (let i = 0; i < index; i++) {
    const [name, inline] = args[i].startsWith('--') ? args[i].split(/=(.*)/s, 2) : [args[i]];
    if (name === '--bare') options.push(name);
    else if (name === '-C' || name === '--git-dir' || name === '--work-tree') {
      const value = inline ?? args[++i];
      if (value === undefined || /[$`%~*?[\]{}\x00-\x1f]/.test(value)) return null;
      options.push(name, value);
    } else if (GIT_GLOBAL_VALUES.has(name) && inline === undefined) i++;
  }
  return options;
}

// The matching refspec ":" has no destination and deletes nothing.
const forcesRef = (spec: string) => spec.startsWith('+');
const deletesRef = (spec: string) => /^\+?:./.test(spec);
export const gitRefspecDestructive = (spec: string) => forcesRef(spec) || deletesRef(spec);

/** The repository a push names, from the shared push parser. */
export function gitPushRemote(args: readonly string[]): string | undefined {
  return gitPushAction(args, gitCommandAction(args).index)?.remote;
}

// Include competing names so only unambiguous abbreviations select an option.
const PUSH_VALUES = ['--repo', '--receive-pack', '--exec', '--push-option', '--recurse-submodules'];
const PUSH_OPTIONS = [...PUSH_VALUES, '--delete', '--dry-run', '--mirror', '--prune', '--progress',
  '--porcelain', '--force', '--force-with-lease', '--force-if-includes'];

function gitPushAction(args: readonly string[], actionIndex: number): { action: string; remote?: string } | null {
  for (let i = 0; i < actionIndex; i++) {
    if (GIT_GLOBAL_VALUES.has(args[i])) { i++; continue; }
    if (args[i] === '--help' || args[i] === '--version') return null;
  }

  const flags = new Set<string>();
  let options = true, remote: string | undefined, forcedRef = false, deletedRef = false;
  const refspec = (spec: string) => {
    if (forcesRef(spec)) forcedRef = true;
    if (deletesRef(spec)) deletedRef = true;
  };
  for (let i = actionIndex + 1; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === '--') { options = false; continue; }
    if (options && arg.startsWith('--')) {
      if (arg === '--help') return null;
      const negated = arg.startsWith('--no-');
      const name = arg.split('=', 1)[0].replace(/^--no-/, '--');
      const matches = PUSH_OPTIONS.filter(full => full.startsWith(name));
      const option = matches.length === 1 ? matches[0] : name;
      if (negated) flags.delete(option);
      else if (PUSH_VALUES.includes(option)) {
        const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++i];
        if (option === '--repo') remote ??= value;
      } else flags.add(option);
    } else if (options && arg.startsWith('-')) {
      // -o consumes the rest of the cluster or the next token as payload.
      for (let j = 1; j < arg.length; j++) {
        if (arg[j] === 'o') { if (j === arg.length - 1) i++; break; }
        if (arg[j] === 'h') return null;
        if (arg[j] === 'n') flags.add('--dry-run');
        if (arg[j] === 'f') flags.add('--force');
        if (arg[j] === 'd') flags.add('--delete');
      }
    } else if (remote === undefined) {
      remote = arg;
    } else refspec(arg);
  }
  // Command configuration can make a plain push mirror or supply its refspecs
  // (1216-S1-2). No other key forces, deletes, mirrors or prunes: `push.default`
  // only selects which branches an ordinary push updates.
  for (const { key, value } of gitCommandConfig(args, actionIndex)) {
    if (/^remote\..+\.mirror$/.test(key) && !/^(?:false|no|off|0|)$/i.test(value ?? 'true')) flags.add('--mirror');
    if (/^remote\..+\.push$/.test(key) && value !== undefined) refspec(value);
  }
  if (flags.has('--dry-run')) return null;
  const action = flags.has('--mirror') ? 'push --mirror' : flags.has('--prune') ? 'push --prune'
    : flags.has('--delete') || deletedRef ? 'push --delete' : flags.has('--force') || forcedRef ? 'push --force'
      : flags.has('--force-with-lease') ? 'push --force-with-lease' : 'push';
  return { action, ...(remote !== undefined ? { remote } : {}) };
}

// A service can itself be named "start" or "restart". Check the verb
// in position, without skipping options that might take an argument.
export function serviceOperation(cmd: string, args: readonly string[]) {
  if (cmd !== 'pm2' && !['systemctl', '/usr/bin/systemctl', '/bin/systemctl'].includes(cmd)) return;
  const positional: string[] = [];
  let property = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) { positional.push(arg); continue; }
    if (cmd === 'pm2') {
      if (args[0] !== 'logs') return;
      if (arg === '--nostream') continue;
      if (arg !== '--lines' || !/^\d+$/.test(args[++i] ?? '')) return;
    } else {
      if (['--user', '--system', '--no-pager', '--full', '-l', '--quiet', '-q', '--plain'].includes(arg)) continue;
      if (/^(?:-n|--lines=)\d+$/.test(arg)) continue;
      if (arg === '-n' || arg === '--lines') {
        if (!/^\d+$/.test(args[++i] ?? '')) return;
        continue;
      }
      property = true;
      if (arg === '--value' || /^(?:-p|--property=)[a-zA-Z]\w*$/.test(arg)) continue;
      if ((arg !== '-p' && arg !== '--property') || !/^[a-zA-Z]\w*$/.test(args[++i] ?? '')) return;
    }
  }
  const [verb, name] = positional;
  if (positional.length !== 2 || !/^[a-zA-Z0-9_][\w.@-]*$/.test(name)) return;
  if (SERVICE_ACTIONS.has(verb)) return { kind: 'service_change', action: verb, target: name } as const;
  const read = cmd === 'pm2' ? ['show', 'describe', 'logs'].includes(verb)
    : verb === 'show' || (!property && ['status', 'is-active', 'is-enabled'].includes(verb));
  if (read) return { kind: 'service_query', action: verb, target: name } as const;
}

// http.server serves the working directory on all interfaces by default.
// Only an explicit loopback bind establishes a local static preview.
export function pythonHttpServerScope(cmd: string, args: readonly string[]): 'local' | 'external' | undefined {
  if (!/^(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?$/i.test(cmd)) return;
  let i = /^py(?:\.exe)?$/i.test(cmd) && /^-3(?:\.\d+)?$/.test(args[0]) ? 1 : 0;
  while (['-u', '-I', '-B'].includes(args[i])) i++;
  if (args[i] === '-mhttp.server') i++;
  else if (args[i++] !== '-m' || args[i++] !== 'http.server') return;
  let bind: string | undefined;
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') return 'local';
    if (/^\d+$/.test(arg)) continue;
    if (arg === '-d' || arg === '--directory' || arg.startsWith('--directory=')) {
      const dir = arg.startsWith('--directory=') ? arg.slice(12) : args[++i];
      if (!dir || /^-|[$\x60*?]|^(?:\\\\|\/\/)/.test(dir)) return 'external';
      continue;
    }
    if (bind !== undefined) return 'external';
    if (arg === '--bind' || arg === '-b') bind = args[++i];
    else if (arg.startsWith('--bind=')) bind = arg.slice(7);
    else if (arg.startsWith('-b')) bind = arg.slice(2);
    else return 'external';
  }
  return bind === '::1' || bind?.toLowerCase() === 'localhost'
    || (bind?.startsWith('127.') && isIPv4(bind)) ? 'local' : 'external';
}

/** Classify one already-tokenized executable and its quote-stripped args. */
export function classifyExternalMutationCommand(
  cmdRaw: string,
  args: readonly string[],
  { allowPlainWebAccess = true }: { allowPlainWebAccess?: boolean } = {},
): ExternalMutationFinding | null {
  const cmd = commandName(cmdRaw);
  const dryRun = args.some((arg) => arg === '--dry-run' || arg.startsWith('--dry-run='));

  if (pythonHttpServerScope(cmd, args) === 'external') {
    return { kind: 'external_launch', action: 'start', target: cmd };
  }
  if ((cmd === 'open' || cmd === 'xdg-open') && !hasHelp(args)) {
    if (allowPlainWebAccess && isPlainWebLaunch(args)) return null;
    if (allowPlainWebAccess && cmd === 'open' && args.length > 1 && args.every(isLiteralWebUrl)) {
      return { kind: 'external_launch', action: 'open', target: cleanTarget(args[0]), local: 'web_batch' };
    }
    const target = args.find((arg) => arg && !arg.startsWith('-'));
    return launchFinding('open', target, args);
  }
  if (cmd === 'gio' && args[0]?.toLowerCase() === 'open' && !hasHelp(args)) {
    if (allowPlainWebAccess && isPlainWebLaunch(args.slice(1))) return null;
    const target = args.slice(1).find((arg) => arg && !arg.startsWith('-'));
    return launchFinding('open', target, args.slice(1));
  }
  if (cmd === 'start-process' && !hasHelp(args)) {
    if (allowPlainWebAccess && isPlainWebLaunch(args, true)) return null;
    const optionsWithValues = new Set(['-argumentlist', '-credential', '-filepath', '-redirectstandarderror', '-redirectstandardinput', '-redirectstandardoutput', '-verb', '-windowstyle', '-workingdirectory']);
    let target: string | undefined;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      const lower = arg.toLowerCase();
      if (lower === '-whatif' || lower === '-whatif:$true') return null;
      if (optionsWithValues.has(lower)) {
        if (lower === '-filepath') target = args[index + 1];
        index++;
        continue;
      }
      if (!arg.startsWith('-') && !target) target = arg;
    }
    return launchFinding('start', target, args);
  }

  // SHUTDOWN changes a service even when it targets localhost. It is not the
  // operating-system shutdown executable, and endpoint locality is not ownership.
  if (cmd === 'redis-cli' || cmd === 'redis-cli.exe') {
    const valueOptions = new Set([
      '-h', '-p', '-t', '-s', '-a', '-u', '-r', '-i', '-n', '-d', '-D', '-X',
      '--user', '--pass', '--name', '--sni', '--cacert', '--cacertdir', '--cert',
      '--key', '--tls-ciphers', '--tls-ciphersuites', '--show-pushes',
    ]);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--help' || arg === '--version') return null;
      if (valueOptions.has(arg)) { i++; continue; }
      if (arg.startsWith('-')) continue;
      const action = args.includes('--quoted-input') ? arg.replace(/^["']|["']$/g, '') : arg;
      return action.toLowerCase() === 'shutdown' ? { kind: 'service_change', action: 'shutdown' } : null;
    }
    return null;
  }
  if (DATABASE_CLIENTS.has(cmd)) {
    if (args.some((arg) => arg === '--help' || arg === '--version' || arg === '-?')) return null;
    return databaseMutation(args, cmd === 'psql');
  }
  if (cmd === 'curl' || cmd === 'curl.exe' || cmd === 'invoke-restmethod' || cmd === 'irm' || cmd === 'invoke-webrequest' || cmd === 'iwr') {
    const native = cmd === 'curl' || cmd === 'curl.exe';
    if (native && allowPlainWebAccess && isCurlQueryRead(args)) return null;
    return curlMutation(args, native);
  }
  if (cmd === 'ssh' || cmd === 'ssh.exe') {
    const remote = sshPayload(args);
    if (!remote.command) return null;
    const nested = shellLikeMutation(remote.command);
    return nested ? { ...nested, target: nested.target || remote.host } : null;
  }
  if (cmd === 'scp' || cmd === 'scp.exe' || cmd === 'rsync') {
    const target = remoteDestination(args);
    return target ? { kind: 'remote_file_write', action: 'upload', target } : null;
  }
  if (cmd === 'service') {
    const target = cleanTarget(args.find((arg) => arg && !arg.startsWith('-')));
    const action = args.find((arg) => SERVICE_ACTIONS.has(arg.toLowerCase()))?.toLowerCase();
    if (action) return { kind: 'service_change', action, ...(target ? { target } : {}) };
  }
  if (cmd === 'systemctl' || cmd === 'supervisorctl' || cmd === 'pm2') {
    // Read the systemctl/pm2 verb in position (1216-S1-5). A shape that
    // parser cannot read keeps the match anywhere, so uncertainty still asks.
    const operation = serviceOperation(cmdRaw, args);
    if (operation) return operation.kind === 'service_change' ? operation : null;
    const actionIndex = args.findIndex((arg) => SERVICE_ACTIONS.has(arg.toLowerCase()));
    if (actionIndex >= 0) {
      const action = args[actionIndex].toLowerCase();
      const target = cleanTarget(args.slice(actionIndex + 1).find((arg) => arg && !arg.startsWith('-')));
      return { kind: 'service_change', action, ...(target ? { target } : {}) };
    }
  }
  if (cmd === 'kubectl') {
    if (dryRun) return null;
    const action = firstAction(args, new Set([
      '--context', '--cluster', '--user', '--namespace', '-n', '--kubeconfig', '--server', '-s',
      '--token', '--as', '--as-group', '--request-timeout', '--cache-dir',
    ]));
    const rolloutIndex = args.findIndex((arg) => arg.toLowerCase() === 'rollout');
    const mutatingRollout = rolloutIndex >= 0
      && new Set(['restart', 'undo', 'pause', 'resume']).has((args[rolloutIndex + 1] || '').toLowerCase());
    if (action && (new Set(['apply', 'create', 'delete', 'edit', 'patch', 'replace', 'scale', 'set', 'taint', 'label', 'annotate', 'cordon', 'uncordon', 'drain']).has(action) || mutatingRollout)) {
      return { kind: 'deployment_change', action: mutatingRollout ? `rollout ${args[rolloutIndex + 1].toLowerCase()}` : action };
    }
  }
  if (cmd === 'helm') {
    if (dryRun) return null;
    const action = firstAction(args, new Set([
      '--namespace', '-n', '--kube-context', '--kubeconfig', '--registry-config',
      '--repository-cache', '--repository-config',
    ]));
    if (action && new Set(['install', 'upgrade', 'uninstall', 'rollback']).has(action)) return { kind: 'deployment_change', action };
  }
  if (cmd === 'terraform' || cmd === 'tofu') {
    const action = firstAction(args);
    if (action && new Set(['apply', 'destroy', 'import', 'taint', 'untaint']).has(action)) return { kind: 'deployment_change', action };
  }
  if (cmd === 'ansible-playbook') {
    if (dryRun || args.some((arg) => new Set(['--check', '--syntax-check', '--list-hosts', '--list-tasks', '--list-tags']).has(arg.toLowerCase()))) return null;
    return { kind: 'deployment_change', action: 'run playbook' };
  }
  if (cmd === 'git') {
    const { action, index } = gitCommandAction(args);
    if (action === 'push') {
      const push = gitPushAction(args, index);
      if (push) return { kind: 'remote_publish', action: push.action };
    }
  }
  if ((cmd === 'docker' || cmd === 'podman') && args[0]?.toLowerCase() === 'push') return { kind: 'remote_publish', action: 'push image' };
  if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') && !dryRun && new Set(['publish', 'unpublish']).has((args[0] || '').toLowerCase())) {
    return { kind: 'remote_publish', action: args[0].toLowerCase() };
  }
  if (cmd === 'gh' && args[0]?.toLowerCase() === 'release' && new Set(['create', 'delete', 'edit', 'upload']).has((args[1] || '').toLowerCase())) {
    return { kind: 'remote_publish', action: `release ${args[1].toLowerCase()}` };
  }
  if (cmd === 'vercel' && !dryRun && !hasHelp(args)) {
    const action = firstAction(args);
    if (!action || new Set(['deploy', 'promote', 'rollback', 'remove']).has(action)) {
      return { kind: 'deployment_change', action: action || 'deploy' };
    }
    if ((action === 'env' || action === 'alias' || action === 'domains')
      && args.some((arg) => new Set(['add', 'rm', 'remove', 'set']).has(arg.toLowerCase()))) {
      return { kind: 'deployment_change', action: `${action} change` };
    }
  }
  return null;
}

// Preserve offsets and literal arguments while excluding example text from
// executable call matching. Interpolations are expressions, not literal text.
// This is a bounded lexical inspection, not a language interpreter or sandbox.
function scriptCodeMask(source: string): Uint8Array {
  const code = new Uint8Array(source.length).fill(1);
  const scan = (start: number, interpolation: boolean, depth: number): number => {
    // Retain conservative inspection of the remaining text at the nesting cap.
    if (depth >= 32) return source.length;
    let braces = 0;
    let lineHasCode = interpolation;
    for (let i = start; i < source.length;) {
      const char = source[i];
      if (char === '\n') { lineHasCode = false; i++; continue; }
      if (!lineHasCode && (char === '#' || source.startsWith('//', i))) {
        const end = source.indexOf('\n', i);
        const next = end < 0 ? source.length : end;
        code.fill(0, i, next);
        i = next;
        continue;
      }
      const blockEnd = source.startsWith('/*', i) ? '*/' : source.startsWith('<!--', i) ? '-->' : '';
      if (blockEnd) {
        const end = source.indexOf(blockEnd, i + 2);
        const next = end < 0 ? source.length : end + blockEnd.length;
        code.fill(0, i, next);
        i = next;
        continue;
      }
      if (!/\s/.test(char)) lineHasCode = true;
      if (interpolation && char === '}' && braces-- === 0) return i + 1;
      if (char === '{') braces++;
      if (char !== '"' && char !== "'" && char !== '`') { i++; continue; }
      const quote = char !== '`' && source.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
      const formatted = char !== '`' && /(?:^|\W)(?:f|fr|rf)$/i.test(source.slice(Math.max(0, i - 3), i));
      let segment = i;
      i += quote.length;
      while (i < source.length) {
        // Python backslashes do not escape replacement-field braces. JS
        // template escapes do, including an escaped `${` sequence.
        if (source[i] === '\\') { i += formatted && source[i + 1] === '{' ? 1 : 2; continue; }
        // Do not let an unmatched quote in a trailing comment hide executable
        // code on following lines. Multiline source uses triple/template quotes.
        if (source[i] === '\n' && quote.length === 1 && char !== '`') break;
        if (source.startsWith(quote, i)) { i += quote.length; break; }
        if (formatted && source.startsWith('{{', i)) { i += 2; continue; }
        const expression = char === '`' && source.startsWith('${', i) ? 2
          : formatted && source[i] === '{' ? 1 : 0;
        if (expression) {
          code.fill(0, segment, i + expression);
          i = scan(i + expression, true, depth + 1);
          segment = i;
        } else i++;
      }
      code.fill(0, segment, i);
    }
    return source.length;
  };
  scan(0, false, 0);
  return code;
}

function* executableMatches(source: string, pattern: RegExp, code: Uint8Array) {
  for (const match of source.matchAll(pattern)) {
    if (code[match.index!]) yield match;
  }
}

const SCRIPT_LITERAL = /(?:[rubf]{0,2})?(?:"""([\s\S]{0,4000}?)"""|'''([\s\S]{0,4000}?)'''|'((?:\\.|[^'\\\n]){0,4000})'|"((?:\\.|[^"\\\n]){0,4000})"|`((?:\\.|[^`\\]){0,4000})`)/.source;

function matchedLiteral(match: RegExpMatchArray): string | undefined {
  return match.slice(1).find(value => value !== undefined)?.replace(/\\(['"`\\])/g, '$1');
}

function literalCallArguments(source: string, callPattern: RegExp, code: Uint8Array): string[] {
  const results: string[] = [];
  for (const match of executableMatches(source, callPattern, code)) {
    const value = matchedLiteral(match);
    if (value) results.push(value);
  }
  return results;
}

function assignedLiteral(source: string, variable: string, code: Uint8Array): string | undefined {
  const escaped = variable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp('\\b' + escaped + '\\s*=\\s*' + SCRIPT_LITERAL, 'gi');
  for (const match of executableMatches(source, pattern, code)) return matchedLiteral(match);
  return undefined;
}

// Database drivers, ORMs and SQL clients that can reach a server, a cloud
// service or a non-sqlite3 engine. Any of them makes a SQL call's connection
// ambiguous, so the script does not count as sqlite3-only.
const NON_SQLITE_DATABASE_MODULES = new Set([
  'psycopg', 'psycopg2', 'psycopg_pool', 'pg8000', 'asyncpg', 'aiopg', 'pgdb',
  'pymysql', 'mysql', 'mysqldb', 'mysqlclient', 'aiomysql', 'asyncmy', 'mariadb',
  'pymssql', 'pyodbc', 'pypyodbc', 'cx_oracle', 'oracledb', 'ibm_db', 'ibm_db_dbi',
  'jaydebeapi', 'jpype', 'teradatasql', 'snowflake', 'redshift_connector', 'vertica_python',
  'trino', 'prestodb', 'pyhive', 'impala', 'databricks', 'clickhouse_driver',
  'clickhouse_connect', 'aiochclient', 'pymongo', 'motor', 'mongoengine', 'redis',
  'aioredis', 'valkey', 'cassandra', 'neo4j', 'py2neo', 'elasticsearch', 'opensearchpy',
  'influxdb', 'influxdb_client', 'chromadb', 'pinecone', 'weaviate', 'qdrant_client',
  'pymilvus', 'supabase', 'postgrest', 'firebase_admin', 'google', 'googleapiclient',
  'boto3', 'botocore', 'aioboto3', 'azure', 'sqlalchemy', 'sqlmodel', 'databases',
  'peewee', 'pony', 'tortoise', 'django', 'ormar', 'piccolo', 'records', 'dataset',
  'duckdb', 'apsw', 'libsql', 'libsql_client', 'libsql_experimental', 'sqlitecloud',
  'pyrqlite', 'rqlite', 'adbc_driver_manager', 'adbc_driver_postgresql',
  'adbc_driver_snowflake', 'adbc_driver_flightsql', 'sshtunnel', 'paramiko', 'fabric',
]);

/**
 * Literal connection targets when Python source imports `sqlite3`, imports
 * none of the modules above, loads no module or SQLite extension dynamically,
 * and names no URI/UNC/remote literal connection target; otherwise null. This
 * is lexical evidence for the user-selected `all_files_auto` locality rule,
 * not a proof of the resource.
 */
function pythonSqliteOnlyScript(source: string, code: Uint8Array): string[] | null {
  let sqlite = false;
  // A statement starts a line or follows `;` or a compound header's `:`
  // (`try: import x`, `if fast: import y`).
  const statements = /(?:^|[;:])[ \t]*(?:import[ \t]+([^\n#;]+)|from[ \t]+(\.*[A-Za-z_][\w.]*|\.+)[ \t]+import\b)/gm;
  // The shared mask keeps text after a mid-line `#` (a shell or JS word may
  // contain one); in Python an unquoted `#` always starts a comment.
  const inTrailingComment = (index: number): boolean => {
    for (let i = source.lastIndexOf('\n', index - 1) + 1; i < index; i++) if (source[i] === '#' && code[i]) return true;
    return false;
  };
  for (const match of executableMatches(source, statements, code)) {
    if (inTrailingComment(match.index!)) continue;
    // A continued import line can name further modules on the next line.
    if (match[1]?.trimEnd().endsWith('\\')) return null;
    const names = match[1] ? match[1].split(',').map(part => part.trim().split(/\s+/)[0]) : [match[2]];
    for (const name of names) {
      const root = String(name || '').replace(/^\.+/, '').split('.')[0].toLowerCase();
      if (!root) continue;
      if (root === 'sqlite3') sqlite = true;
      else if (NON_SQLITE_DATABASE_MODULES.has(root)) return null;
    }
  }
  if (!sqlite) return null;
  // Builtin evaluation (not `re.compile` or `df.eval`), dynamic imports,
  // extension loading and URI mode can each redirect the connection.
  if (executableMatches(source, /(?<![.\w])(?:__import__|exec|eval|compile)\s*\(|\b(?:import_module|load_extension|enable_load_extension)\s*\(|\buri\s*=\s*True\b/g, code).next().value) return null;
  const targets = literalCallArguments(source, new RegExp('\\bconnect\\s*\\(\\s*' + SCRIPT_LITERAL, 'gi'), code);
  // A plain `DB = "..."` assignment is the common way to name the file.
  for (const match of executableMatches(source, /\bconnect\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[,)]/g, code)) {
    const value = assignedLiteral(source, match[1], code);
    if (value) targets.push(value);
  }
  for (const target of targets) {
    // Literal extraction unescapes backslashes, so a raw `r"\\host"` arrives
    // with one; a leading backslash may be a UNC share.
    if (/^\s*(?:\\|\/\/|file:)|:\/\//i.test(target)) return null;
  }
  const unique = [...new Set(targets)];
  return unique.length > 16 ? null : unique;
}

/**
 * Inspect script source for concrete write APIs. This intentionally requires
 * an executable call shape (execute/exec_command/upload/HTTP verb), so a SQL
 * migration mentioned only in a comment or README string does not prompt.
 */
export function classifyExternalMutationScript(sourceRaw: string, options?: { language?: 'python' }): ExternalMutationFinding[] {
  return inspectScript(String(sourceRaw || ''), 0, options?.language);
}

function inspectScript(source: string, depth: number, language?: 'python'): ExternalMutationFinding[] {
  const code = depth < 4 ? scriptCodeMask(source) : new Uint8Array(source.length).fill(1);
  const resources = language === 'python' ? pythonSqliteResources(source, code) : new Map<number, SqliteResource>();
  const findings: ExternalMutationFinding[] = [];
  const add = (finding: ExternalMutationFinding | null) => {
    if (!finding) return;
    if (!findings.some((item) => item.kind === finding.kind && item.action === finding.action && item.target === finding.target
      && item.resource?.database === finding.resource?.database)) findings.push(finding);
  };
  const addSql = (literal: string | undefined, at: number) => {
    if (!literal) return;
    const finding = sqlFinding(literal);
    if (finding) add({ ...finding, ...(resources.has(at) ? { resource: resources.get(at)! } : {}) });
  };

  const executeCalls = new RegExp('(?:\\.\\s*(?:execute|executemany|executescript|query)|\\bmysqli_query)\\s*\\(\\s*' + SCRIPT_LITERAL, 'gim');
  for (const match of executableMatches(source, executeCalls, code)) addSql(matchedLiteral(match), match.index!);

  const remoteExecCalls = new RegExp('\\.\\s*(?:exec_command|execCommand)\\s*\\(\\s*' + SCRIPT_LITERAL, 'gim');
  for (const literal of literalCallArguments(source, remoteExecCalls, code)) {
    add(shellLikeMutation(literal));
    for (const interpolation of literal.matchAll(/\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/g)) {
      const value = assignedLiteral(source, interpolation[1], code);
      if (value) add(sqlFinding(value) || shellLikeMutation(value));
    }
  }

  const variableSink = /(?:\.\s*(?:execute|executemany|executescript|query|exec_command|execCommand)|\bmysqli_query)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\b/gim;
  for (const match of executableMatches(source, variableSink, code)) {
    const value = assignedLiteral(source, match[1], code);
    if (value) {
      if (sqlFinding(value)) addSql(value, match.index!);
      else add(shellLikeMutation(value));
    }
  }

  if (executableMatches(source, /(?:\bsftp\s*\.\s*put|\.\s*(?:upload_file|uploadFile|put_object|upload_fileobj))\s*\(/gi, code).next().value
    && executableMatches(source, /\b(?:sftp|paramiko|boto3|ssh2|scp)\b/gi, code).next().value) {
    add({ kind: 'remote_file_write', action: 'upload' });
  }
  const httpCalls = /\b(?:requests|httpx|axios)\s*\.\s*(post|put|patch|delete)\s*\(|\bfetch\s*\([^)]{0,1000}\bmethod\s*:\s*['"](POST|PUT|PATCH|DELETE)['"]/gi;
  for (const match of executableMatches(source, httpCalls, code)) {
    add({ kind: 'external_api_write', action: (match[1] || match[2]).toUpperCase() });
  }

  // A literal becomes executable again at an explicit evaluation sink. Bound
  // recursion; at the cap retain the previous conservative text inspection.
  if (depth < 4) {
    const evaluations = new RegExp('\\b(?:exec|eval|Function)\\s*\\(\\s*' + SCRIPT_LITERAL, 'gi');
    const evaluated = literalCallArguments(source, evaluations, code);
    for (const match of executableMatches(source, /\b(?:exec|eval|Function)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\b/gi, code)) {
      const value = assignedLiteral(source, match[1], code);
      if (value) evaluated.push(value);
    }
    for (const value of new Set(evaluated)) for (const finding of inspectScript(value, depth + 1)) add(finding);
  }

  const sqliteTargets = language === 'python' && findings.some(f => f.kind === 'database_write')
    ? pythonSqliteOnlyScript(source, code) : null;
  if (sqliteTargets) {
    for (const finding of findings) {
      if (finding.kind !== 'database_write') continue;
      finding.local = 'sqlite_script';
      if (sqliteTargets.length) finding.sqliteTargets = sqliteTargets;
    }
  }
  return findings;
}

/** Find literal script entrypoints that the shell command will execute. */
function referencedExecutableScriptsInternal(command: string, depth: number): string[] {
  const results: string[] = [];
  const add = (raw: string | undefined) => {
    const value = String(raw || '').trim().replace(/^['"]|['"]$/g, '');
    if (value && !results.includes(value)) results.push(value);
  };
  const rawWords = command.match(new RegExp(String.raw`${DOUBLE_QUOTED_WORD}|'[^']*'|&&|\|\||<<<|<<-?|>>|[\r\n;&|<>]|[^\s;&|<>]+`, 'g')) || [];
  const words = rawWords.map((raw) => /^[\r\n]$/.test(raw) ? ';' : raw.replace(/^['"]|['"]$/g, ''));
  const separators = new Set([';', '&&', '||', '&', '|']);
  const interpreters = /^(?:python(?:3(?:\.\d+)?)?|py|node|ruby|perl|php|bash|dash|ksh|sh|zsh|pwsh|powershell|source|\.)(?:\.exe)?$/i;
  const posixShells = /^(?:bash|dash|ksh|sh|zsh)(?:\.exe)?$/i;
  const powerShells = /^(?:pwsh|powershell)(?:\.exe)?$/i;
  const scriptExtension = /\.(?:py|js|cjs|mjs|ts|rb|pl|php|sh|bash|zsh|ps1)$/i;
  const optionsWithValues = new Set([
    '-w', '-x', '-q', '--require', '--import', '--loader', '--conditions',
    '-executionpolicy', '-windowstyle', '-workingdirectory',
  ]);
  for (let i = 0; i < words.length; i++) {
    const current = words[i];
    const executable = commandName(current);
    if (scriptExtension.test(current) && (/^(?:\.\.?[\\/]|[A-Za-z]:[\\/])/.test(current) || i === 0 || separators.has(words[i - 1]))) {
      add(current);
      continue;
    }
    if (/^blender(?:\.exe)?$/.test(executable)) {
      // Blender runs the Python file named by -P or --python; lowercase -p is
      // window geometry, and arguments after -- belong to that script.
      for (let j = i + 1; j < words.length && !separators.has(words[j]) && words[j] !== '--'; j++) {
        if ((words[j] === '-P' || words[j] === '--python') && words[j + 1]) add(words[++j]);
        else if (words[j].startsWith('--python=')) add(words[j].slice('--python='.length));
      }
      continue;
    }
    if (!interpreters.test(executable)) continue;
    // An interpreter may execute a script received through a file redirect,
    // including a file produced earlier in the same shell invocation.
    for (let j = i + 1; j < words.length && !separators.has(words[j]); j++) {
      if (words[j] === '<' && words[j + 1]) add(words[++j]);
    }
    if (depth < 4 && (posixShells.test(executable) || powerShells.test(executable))) {
      const commandIndex = words.findIndex((word, index) => (
        index > i && (posixShells.test(executable)
          ? /^-[a-z]*c[a-z]*$/i.test(word)
          : /^(?:-command|-c)$/i.test(word))
      ));
      if (commandIndex >= 0 && words[commandIndex + 1]) {
        for (const nested of referencedExecutableScriptsInternal(words[commandIndex + 1], depth + 1)) add(nested);
        continue;
      }
    }
    for (let j = i + 1; j < words.length && !separators.has(words[j]); j++) {
      const candidate = words[j];
      const lower = candidate.toLowerCase();
      if (lower === '-c' || lower === '--command' || lower === '-e' || lower === '--eval' || lower === '-m' || lower === '--module') break;
      if ((lower === '-file' || lower === '-f') && words[j + 1]) {
        add(words[j + 1]);
        break;
      }
      if (optionsWithValues.has(lower)) { j++; continue; }
      if (['<', '>', '>>', '<<', '<<-', '<<<'].includes(candidate)) { j++; continue; }
      if (candidate.startsWith('-')) continue;
      add(candidate);
      break;
    }
  }
  return results;
}

export function referencedExecutableScripts(command: string): string[] {
  return referencedExecutableScriptsInternal(command, 0);
}
