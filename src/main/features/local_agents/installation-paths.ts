import { spawn } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { killProcessTree } from './backends/base.js';
import type { LocalCliType } from './registry.js';

type Locations = { dirs: string[]; codex?: string[]; dsh?: string[] };
const cache = new Map<string, { expires: number; result: Promise<Locations> }>();

export function resetInstallationPaths(): void {
  cache.clear();
}

function shared(key: string, load: () => Promise<Locations>): Promise<Locations> {
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = load().catch(() => ({ dirs: [] }));
  cache.set(key, { expires: Date.now() + 30_000, result });
  return result;
}

// A profile may print banners, start subprocesses or wait for input. Never
// forward its output to logs or import arbitrary variables into the GUI.
function query(file: string, args: string[]): Promise<string> {
  return new Promise(resolve => {
    const child = spawn(file, args, {
      cwd: os.homedir(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      detached: process.platform !== 'win32',
      env: { ...process.env, HISTFILE: os.devNull },
    });
    let output = '';
    let done = false;
    const finish = (success: boolean, stop = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (stop) {
        child.stdout.destroy();
        killProcessTree(child, 'SIGKILL');
      }
      resolve(success ? output : '');
    };
    const timer = setTimeout(() => finish(false, true), 1300);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      if (output.length > 65536) finish(false, true);
    });
    child.stdout.once('error', () => finish(false, true));
    child.once('error', () => finish(false));
    child.once('close', code => finish(code === 0));
  });
}

function absoluteDirs(raw: string, api: typeof path.posix): string[] {
  return raw.split(api.delimiter).map(s => s.trim().replace(/^"(.*)"$/, '$1'))
    .filter(s => api.isAbsolute(s) && !/[\0\r\n]/.test(s));
}

async function shellPaths(): Promise<Locations> {
  const shell = process.env.SHELL || os.userInfo().shell;
  if (!shell || !path.isAbsolute(shell)) return { dirs: [] };
  const output = await query(shell, ['-ilc', "printf '\\000'; /usr/bin/printenv PATH; printf '\\000'"]);
  const match = /\0([^\0]*)\0/.exec(output);
  return { dirs: absoluteDirs(match?.[1] || '', path.posix) };
}

export function macBundleDirs(type: LocalCliType, bundle: string): string[] {
  if (!path.posix.isAbsolute(bundle) || !bundle.endsWith('.app')) return [];
  const resources = path.posix.join(bundle, 'Contents/Resources');
  if (type === 'codex') return [resources, path.posix.join(resources, 'codex-cli/CodexCLI.app/Contents/MacOS')];
  if (type === 'dsh') return [path.posix.join(resources, 'runtime/cli/bin')];
  return [];
}

async function macApplications(): Promise<Locations> {
  const output = await query('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `
    ObjC.import("AppKit");
    const ws = $.NSWorkspace.sharedWorkspace;
    JSON.stringify(["ChatGPT", "Codex", "DeepSeek Harness"].map(name => ObjC.unwrap(ws.fullPathForApplication(name)) || ""));
  `]);
  const [chat, codex, harness] = JSON.parse(output);
  return { dirs: [], codex: [chat, codex].flatMap(app => macBundleDirs('codex', app)), dsh: macBundleDirs('dsh', harness) };
}

export function windowsLocations(output: string): Locations {
  const { search, apps } = JSON.parse(output);
  const dirs = absoluteDirs(search, path.win32);
  const codex: string[] = [];
  const dsh: string[] = [];
  for (const file of apps) {
    if (typeof file !== 'string') continue;
    const exe = file.trim().replace(/^"(.*)"$/, '$1');
    if (!path.win32.isAbsolute(exe)) continue;
    const base = path.win32.dirname(exe);
    const name = path.win32.basename(exe).toLowerCase();
    if (name === 'dsh.exe') dsh.push(base);
    if (name === 'deepseek harness.exe') dsh.push(path.win32.join(base, 'resources/runtime/cli/bin'));
    if (name === 'chatgpt.exe' || name === 'codex.exe') {
      codex.push(path.win32.join(base, 'bin'), path.win32.join(base, 'resources'));
    }
  }
  return { dirs, codex, dsh };
}

async function windowsPaths(): Promise<Locations> {
  const shell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const output = await query(shell, ['-NoProfile', '-NonInteractive', '-Command', `
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $search = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
    $apps = foreach ($root in 'HKEY_CURRENT_USER','HKEY_LOCAL_MACHINE') {
      foreach ($name in 'Codex.exe','ChatGPT.exe','DeepSeek Harness.exe','dsh.exe') {
        [Microsoft.Win32.Registry]::GetValue("$root\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$name",'',$null)
      }
    }
    @{search=$search; apps=@($apps)} | ConvertTo-Json -Compress
  `]);
  return windowsLocations(output.trim());
}

export async function installationPaths(type: LocalCliType): Promise<Locations> {
  if (process.platform === 'win32') return shared('windows', windowsPaths);
  const shell = shared('shell', shellPaths);
  if (process.platform !== 'darwin' || (type !== 'codex' && type !== 'dsh')) return shell;
  const [paths, apps] = await Promise.all([shell, shared('apps', macApplications)]);
  const bundles = type === 'codex' ? ['Codex', 'ChatGPT'] : ['DeepSeek Harness'];
  const defaults = bundles.flatMap(name => macBundleDirs(type, '/Applications/' + name + '.app'));
  return { dirs: paths.dirs, [type]: [...defaults, ...(apps[type] || [])] };
}
