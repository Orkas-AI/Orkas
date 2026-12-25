import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { win32 } from 'node:path';

export const REPOSITORY_URL = 'https://github.com/Orkas-AI/Orkas';
const READ = ['api', '--hostname', 'github.com', 'graphql', '-f',
  'query=query { viewer { login } repository(owner:"Orkas-AI", name:"Orkas") { viewerHasStarred } }'];
const WRITE = ['api', '--hostname', 'github.com', '--method', 'PUT', '--include', '--silent',
  '/user/starred/Orkas-AI/Orkas'];
type State = 'missing' | 'unsupported' | 'signed_out' | 'unknown' | 'ready' | 'starred';
type Status = { state: State; login?: string };
type Snapshot = Status & { file?: string; owner: string; expires: number };
type Run = (file: string, args: string[], timeout: number) => Promise<{ code: number; stdout: string }>;
type Result = 'busy' | 'changed' | 'already' | 'success' | 'failed' | 'verified' | 'unknown';

// Never search a workspace, shell RC or the untrusted working directory.
export function ghPaths(platform = process.platform): string[] {
  if (platform === 'win32') {
    return [process.env.ProgramFiles || 'C:\\Program Files', process.env['ProgramFiles(x86)']]
      .filter((root): root is string => !!root && win32.isAbsolute(root))
      .map(root => win32.join(root, 'GitHub CLI', 'gh.exe'));
  }
  return platform === 'darwin' ? ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'] : ['/usr/bin/gh', '/usr/local/bin/gh'];
}

export function ghEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' };
  for (const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','TEMP','TMP','TMPDIR',
    'HTTPS_PROXY','HTTP_PROXY','NO_PROXY','https_proxy','http_proxy','no_proxy','DBUS_SESSION_BUS_ADDRESS','XDG_RUNTIME_DIR']) {
    if (source[key]) env[key] = source[key];
  }
  return env;
}

async function discover(): Promise<string | null> {
  // Isolated desktop automation must never use the operator's GitHub identity.
  if (process.env.ORKAS_E2E_USER_DATA_DIR) return null;
  for (const file of ghPaths()) {
    try { await access(file, constants.X_OK); return file; } catch { /* optional installation */ }
  }
  return null;
}

const runGh: Run = (file, args, timeout) => new Promise(resolve => {
  execFile(file, args, {
    cwd: homedir(), env: ghEnvironment(), windowsHide: true, timeout, killSignal: 'SIGKILL',
    maxBuffer: 32 * 1024, encoding: 'utf8',
  }, (error, stdout) => {
    // Do not forward stdout, stderr, paths or command errors to logs or IPC.
    resolve({ code: !error ? 0 : typeof error.code === 'number' ? error.code : -1, stdout });
  });
});

async function read(file: string, run: Run): Promise<Status> {
  const { code, stdout } = await run(file, READ, 2500);
  if (code === 4) return { state: 'signed_out' };
  if (code !== 0) return { state: 'unknown' };
  try {
    const { data, errors } = JSON.parse(stdout);
    const login = data?.viewer?.login;
    const starred = data?.repository?.viewerHasStarred;
    if (!errors?.length && typeof login === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(login)
        && typeof starred === 'boolean') return { state: starred ? 'starred' : 'ready', login };
  } catch { /* malformed CLI output is inconclusive */ }
  return { state: 'unknown' };
}

export class GitHubStar {
  private cache?: Snapshot;
  private pending?: { owner: string; promise: Promise<Status> };
  private writing = false;

  constructor(private run: Run = runGh, private now = Date.now, private locate = discover) {}

  private async probe(): Promise<Status & { file?: string }> {
    const file = await this.locate();
    if (!file) return { state: 'missing' };
    const version = await this.run(file, ['--version'], 1500);
    const match = /^gh version (\d+)\.(\d+)\.\d+\b/.exec(version.stdout);
    if (version.code !== 0 || !match) return { state: 'unknown' };
    // Require gh >= 2.40 for the API/exit-status contract used here.
    if (+match[1] < 2 || (+match[1] === 2 && +match[2] < 40)) return { state: 'unsupported' };
    return { file, ...await read(file, this.run) };
  }

  private remember(owner: string, status: Status, file?: string): Status {
    const ttl = status.state === 'unknown' ? 60_000 : 300_000;
    this.cache = { ...status, file, owner, expires: this.now() + ttl };
    return { state: status.state, login: status.login };
  }

  inspect(owner: string): Promise<Status> {
    const cached = this.cache;
    if (cached && owner === cached.owner && this.now() < cached.expires) {
      return Promise.resolve({ state: cached.state, login: cached.login });
    }
    if (this.pending?.owner === owner) return this.pending.promise;
    if (this.writing) return Promise.resolve({ state: 'unknown' });
    this.cache = undefined;
    const promise: Promise<Status> = this.probe().then(({ file, ...status }) => {
      if (this.pending?.promise !== promise) return { state: 'unknown' } as Status;
      return this.remember(owner, status, file);
    }).finally(() => {
      if (this.pending?.promise === promise) this.pending = undefined;
    });
    this.pending = { owner, promise };
    return promise;
  }

  async star(owner: string, expected: string, allowed: () => boolean): Promise<Result> {
    if (this.writing) return 'busy';
    const offered = this.cache;
    if (!offered?.file || offered.owner !== owner || offered.state !== 'ready'
        || !expected || offered.login !== expected || !allowed()) return 'changed';
    this.writing = true;
    const file = offered.file;
    try {
      const status = await read(file, this.run);
      if (status.login !== expected || !allowed()) {
        this.cache = undefined;
        return status.state === 'unknown' ? 'unknown' : 'changed';
      }
      if (status.state === 'starred') {
        this.remember(owner, status, file);
        return 'already';
      }
      const response = await this.run(file, WRITE, 8000);
      if (response.code === 0 && /^HTTP\/\S+ 204\b/m.test(response.stdout)) {
        this.remember(owner, { state: 'starred', login: expected }, file);
        return 'success';
      }
      if (/^HTTP\/\S+ 4\d\d\b/m.test(response.stdout)) return 'failed';
      // Uncertain transport outcome: a single GET-equivalent read, never replay a write.
      const verified = await read(file, this.run);
      this.remember(owner, verified, file);
      return verified.login === expected && verified.state === 'starred' ? 'verified' : 'unknown';
    } finally {
      this.writing = false;
    }
  }
}

export const githubStar = new GitHubStar();
