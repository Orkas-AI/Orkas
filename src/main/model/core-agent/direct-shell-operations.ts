// Direct invocations only. The host supplies the platform and checks implicit
// client configuration. No filesystem access, command execution or expansion.
import { tokenize } from '../../../core-agent/src/sandbox/shell-words';
import {
  type ExternalMutationFinding, curlWriteMethod, isCurlQueryRead, isLiteralWebUrl, psqlShortOptions, serviceOperation,
  trustedCurlOptionWidth,
} from './external-mutation-risk';

export interface TrustedShellContext {
  platform: NodeJS.Platform;
  noCurlConfig?: () => boolean;
}

// Match only provider operations already reviewed by the calendar, Search
// Console, SharePoint and Gmail adapters. A path suffix cannot establish this.
const QUERY_URLS = new Set([
  'https://www.googleapis.com/calendar/v3/freeBusy',
  'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',
  'https://graph.microsoft.com/v1.0/search/query',
]);
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/';

function reviewedRequest(args: string[]): boolean {
  let url = '', method = '', body = '';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((i === 0 && (arg === '-q' || arg === '--disable')) || ['--silent', '--show-error', '--fail'].includes(arg)) continue;
    const width = trustedCurlOptionWidth(args, i);
    if (width) {
      i += width - 1;
    } else if ((arg === '-X' || arg === '--request') && !method) {
      // The shared write rule, spelled exactly as POST or PUT.
      method = curlWriteMethod(arg, args[++i]) === args[i] ? args[i] : '';
      if (method !== 'POST' && method !== 'PUT') return false;
    } else if (['-d', '--data', '--data-raw', '--data-binary', '--json'].includes(arg) && !body) {
      body = args[++i];
      if (!body?.startsWith('{') || !body.endsWith('}')) return false;
    } else if (!url && arg === '--url' && args[i + 1]?.startsWith('https://')) url = args[++i];
    else if (!url && arg.startsWith('https://')) url = arg;
    else return false;
  }
  if (!url || !body) return false;
  try { JSON.parse(body); } catch { return false; }
  if (method === 'PUT') {
    const prefix = GMAIL + 'drafts/';
    const id = url.slice(prefix.length);
    return url.startsWith(prefix) && /^[a-zA-Z0-9_-]+$/.test(id) && id.toLowerCase() !== 'send';
  }
  return QUERY_URLS.has(url) || url === GMAIL + 'drafts' || url === GMAIL + 'labels'
    || /^https:\/\/www\.googleapis\.com\/webmasters\/v3\/sites\/(?:sc-domain%3A[a-z0-9.-]+|https?%3A%2F%2F[a-z0-9.-]+%2F)\/searchAnalytics\/query$/.test(url);
}

// PostgreSQL EXPLAIN ANALYZE executes the statement. Prove a single
// non-executing plan with no expressions, trailing statements or scripts.
function planOnly(sql: string): boolean {
  const plan = /^explain\s+(?:(?:verbose|\(([^()]+)\))\s+)?([^;]+);?$/i.exec(sql.trim());
  if (!plan) return false;
  if (plan[1] && !plan[1].split(',').every(option =>
    /^(?:analyze\s+(?:false|off|0)|format\s+(?:json|text|xml|yaml)|(?:verbose|costs)(?:\s+(?:true|false|on|off|0|1))?)$/i.test(option.trim()))) return false;
  const statement = /^(delete\s+from|update|insert\s+into)\s+[a-z_]\w*(?:\.[a-z_]\w*)?(.*)$/i.exec(plan[2].trim());
  if (!statement) return false;
  const rest = statement[2];
  if (/^insert/i.test(statement[1])) {
    const values = rest.replace(/^\s*\(\s*[a-z_]\w*(?:\s*,\s*[a-z_]\w*)*\s*\)/i, ' ');
    return /^\s+values\s*\(\s*-?\d+(?:\s*,\s*-?\d+)*\s*\)$/i.test(values);
  }
  const condition = rest.replace(/\s+where\s+[a-z_]\w*\s*=\s*-?\d+$/i, '');
  return /^delete/i.test(statement[1]) ? condition === '' : /^\s+set\s+[a-z_]\w*\s*=\s*-?\d+$/i.test(condition);
}

// For writes, require one psql -c batch on a local socket. The first statement must create the
// session-private table or abort the batch. Always qualify writes with
// pg_temp: a custom search_path can resolve a bare name to a permanent table.
function reviewedPsql(args: string[], single: boolean) {
  let noRc = false, host = '', database = '', sql = '';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const short = psqlShortOptions(arg);
    if (short) {
      noRc ||= short.noRc;
      if (short.command === undefined) continue;
      if (sql) return;
      sql = short.command || args[++i];
      if (!sql) return;
      continue;
    }
    if (arg === '--no-psqlrc') { noRc = true; continue; }
    if (['--quiet', '--no-align', '--tuples-only', '--echo-queries'].includes(arg)) continue;
    const equal = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const key = equal < 0 ? arg : arg.slice(0, equal);
    const value = equal < 0 ? args[++i] : arg.slice(equal + 1);
    if (!value) return;
    if ((key === '-h' || key === '--host') && !host) host = value;
    else if ((key === '-d' || key === '--dbname') && !database) database = value;
    else if (key === '--command' && !sql) sql = value;
    else if (key === '-v' || key === '--set' || key === '--variable') {
      if (!/^ON_ERROR_STOP=(?:1|on|true)$/.test(value)) return;
    } else return;
  }
  if (host && (!/^\/[a-zA-Z0-9_./-]+$/.test(host) || host.startsWith('//'))) return;
  if (database && !/^[a-zA-Z0-9_-]+$/.test(database)) return;
  if (planOnly(sql)) return 'query_plan';
  if (!single || !noRc || !host || !database) return;
  const statements = sql.trim().replace(/;$/, '').split(';').map(s => s.trim());
  const create = /^create\s+temp(?:orary)?\s+table\s+([a-z_]\w{0,62})\s*\(([^()]+)\)$/i.exec(statements.shift() ?? '');
  if (!create || !statements.length || !create[2].split(',').every(column =>
    /^\s*[a-z_]\w*\s+(?:int|integer|bigint|text|boolean)\s*$/i.test(column))) return;
  const literal = /^(?:-?\d+|true|false|null|'[^']*')$/i;
  const same = (name: string) => name.toLowerCase() === create[1].toLowerCase();
  return statements.every(statement => {
    const insert = /^insert\s+into\s+pg_temp\.(\w+)\s+values\s*\(([^()]+)\)$/i.exec(statement);
    if (insert) return same(insert[1]) && insert[2].split(',').every(value => literal.test(value.trim()));
    const update = /^update\s+pg_temp\.(\w+)\s+set\s+\w+\s*=\s*(-?\d+|true|false|null|'[^']*')\s+where\s+\w+\s*=\s*-?\d+$/i.exec(statement);
    if (update) return same(update[1]);
    const read = /^select\s+\*\s+from\s+pg_temp\.(\w+)$/i.exec(statement);
    return !!read && same(read[1]);
  }) ? 'session_batch' : undefined;
}

// The remote shell interprets the payload again. Only this literal subset
// has known boundaries. An unrecognized stage invalidates the entire proof.
function remoteOperations(payload: string): DirectOperation | undefined {
  if (!/^[a-zA-Z0-9_./ :=;&|>@-]+$/.test(payload)) return;
  const surface = payload.replace(/ [12]?> *\/dev\/null(?: +2>&1)?(?= *(?:$|&&|\|\||;))/g, '');
  const changes: ExternalMutationFinding[] = [];
  const words: string[] = [];
  for (const token of [...tokenize(surface), { type: 'op', value: ';' }]) {
    if (token.type === 'word') { words.push(token.value); continue; }
    if (![';', '&&', '||'].includes(token.value) || !words.length) return;
    const [cmd, ...args] = words;
    words.length = 0;
    const service = serviceOperation(cmd, args);
    if (service) {
      if (service.kind === 'service_change') changes.push(service);
      continue;
    }
    if (cmd === 'git' && ['status', 'status --short'].includes(args.join(' '))) continue;
    if (cmd === 'ls' && args.every(arg => /^-[alh]+$/.test(arg) || /^[a-zA-Z0-9_./][a-zA-Z0-9_./-]*$/.test(arg))) continue;
    // Remote curl cannot use the host's configuration check.
    if (cmd === 'curl' && (args[0] === '-q' || args[0] === '--disable') && isCurlQueryRead(args, 'linux')) continue;
    return;
  }
  return changes.length ? { kind: 'remote_changes', changes } : { kind: 'remote_query' };
}

// OpenSSH sends the arguments after the host as a single command string.
// Keep its syntax separate from that of the local shell.
function sshOperation(args: string[]) {
  let noTty = false, port = false, i = 0;
  while (args[i]?.startsWith('-')) {
    const arg = args[i++];
    if (arg === '-T' && !noTty) {
      noTty = true;
    } else if (arg.startsWith('-p') && !port) {
      const value = arg.slice(2) || args[i++];
      if (!/^\d{1,5}$/.test(value ?? '') || Number(value) < 1 || Number(value) > 65535) return;
      port = true;
    } else return;
  }
  if (!/^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9_][\w.-]*$/.test(args[i++] ?? '')) return;
  return remoteOperations(args.slice(i).join(' '));
}

// The risk lexer can also inspect incomplete input. Only literal word lists
// can establish a direct operation. Quoted separators remain argument data.
export function literalOperationList(command: string, platform: NodeJS.Platform): boolean {
  if (command.length > 8192 || /[\x00-\x1f\x7f$\x60!]|\\(?!n)/.test(command)) return false;
  if (platform === 'win32' && /[\\@\u2018-\u201f]|%[^%]+%/.test(command)) return false;
  const word = /'[^']*'|"[^"]*"|[a-zA-Z0-9_./:@%=-]+/y;
  const space = / +/y;
  const operator = /&&|\|\||;/y;
  const source = command.trim();
  let i = 0;
  while (i < source.length) {
    word.lastIndex = i;
    if (!word.test(source)) return false;
    i = word.lastIndex;
    if (i === source.length) return true;
    space.lastIndex = i;
    const separated = space.test(source);
    if (separated) i = space.lastIndex;
    operator.lastIndex = i;
    if (operator.test(source)) {
      if (platform === 'win32') return false;
      space.lastIndex = operator.lastIndex;
      i = space.test(source) ? space.lastIndex : operator.lastIndex;
    } else if (!separated) return false;
  }
  return false;
}

// A complete operation is authoritative. Missing evidence delegates to the
// general classifier, including any specific risk it can still identify.
type DirectOperation =
  | NonNullable<ReturnType<typeof serviceOperation>>
  | { kind: 'remote_changes'; changes: ExternalMutationFinding[] }
  | { kind: 'remote_query' | 'query_plan' | 'session_batch' | 'web_launch' | 'http_query' | 'reviewed_request' };

function directOperation(words: string[], ctx: TrustedShellContext, single: boolean): DirectOperation | undefined {
  const [cmd, ...args] = words;
  const { platform } = ctx;
  const curl = platform === 'win32' ? cmd === 'curl.exe' : cmd === 'curl' || cmd === '/usr/bin/curl';
  if (words.some((word, i) => word.includes('\\') && (!curl || !['-w', '--write-out'].includes(words[i - 1])))) return;
  if (platform !== 'win32') {
    if (cmd === 'ssh' || cmd === '/usr/bin/ssh') return sshOperation(args);
    if (cmd === 'psql') {
      const kind = reviewedPsql(args, single);
      return kind ? { kind } : undefined;
    }
    const service = serviceOperation(cmd, args);
    if (service) return service;
  }
  if (single && platform === 'darwin' && (cmd === 'open' || cmd === '/usr/bin/open')
    && (args[0] === '-g' || args[0] === '--background') && args.length > 1
    && args.slice(1).every(isLiteralWebUrl)) return { kind: 'web_launch' };
  if (!curl) return;
  const query = isCurlQueryRead(args, platform);
  if (!query && (!single || !reviewedRequest(args))) return;
  // In a list, an earlier command could have changed the configuration.
  if (args[0] !== '-q' && args[0] !== '--disable'
    && (!single || platform === 'win32' || !ctx.noCurlConfig?.())) return;
  return { kind: query ? 'http_query' : 'reviewed_request' };
}

// Missing changes means the general detector must inspect this invocation.
// An empty array means we identified an ordinary operation. A direct client
// cannot change the parent shell's cwd or variables even when it does write.
export function inspectDirectStage(words: string[], ctx: TrustedShellContext, single: boolean) {
  const operation = directOperation(words, ctx, single);
  if (!operation) {
    const preservesContext = ['true', 'false', 'pwd', 'echo', 'psql', 'curl', '/usr/bin/curl',
      'ssh', '/usr/bin/ssh', 'systemctl', '/bin/systemctl', '/usr/bin/systemctl', 'pm2'].includes(words[0]);
    return { preservesContext, changes: undefined, ordinary: undefined };
  }
  if (operation.kind === 'service_change' || operation.kind === 'remote_changes') {
    const changes = operation.kind === 'service_change' ? [operation] : operation.changes;
    return { preservesContext: true, changes, ordinary: undefined };
  }
  return { preservesContext: true, changes: [], ordinary: operation.kind };
}
