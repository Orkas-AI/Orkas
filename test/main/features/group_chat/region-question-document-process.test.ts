import { EventEmitter } from 'node:events';
import { finished } from 'node:stream/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fork = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ fork }));
vi.mock('../../../../src/main/features/office/office_page_renderer', () => ({ renderOfficePageToPng: vi.fn() }));
vi.mock('../../../../src/main/features/office/office_engine', () => ({ closeOfficeFile: vi.fn() }));
import { renderRegionPdfPage } from '../../../../src/main/features/group_chat/region-question-document';

// Transport/lifecycle boundary only. Actual PDF pixels and parsing are verified
// separately by the native document/source and Electron workflow cases.
const bytes = Buffer.from('%PDF-1.7\ntransport fixture');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSugAAAAASUVORK5CYII=', 'base64');
type Mode = 'success' | 'crash' | 'late-diagnostic' | 'empty-close' | 'hold';
class Job extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = 0;
  input: any;
  constructor(private mode: Mode) { super(); }
  send(input: unknown, callback: (error: Error | null) => void) {
    this.input = input;
    callback(null);
    if (this.mode === 'hold') return;
    Promise.resolve().then(() => {
      if (this.mode === 'crash') return this.finish(-1073741819);
      if (this.mode !== 'empty-close') this.emit('message', { ok: true, png, width: 1, height: 1, pageCount: 1, text: [] });
      if (this.mode === 'late-diagnostic') this.stderr.emit('data', Buffer.from('private parser diagnostic'));
      if (this.exitCode === null && this.signalCode === null) this.finish(0);
    });
  }
  finish(code: number) { this.exitCode = code; this.emit('close', code); }
  kill() { this.killed++; this.signalCode = 'SIGTERM'; this.emit('close', null, 'SIGTERM'); return true; }
}
function next(mode: Mode) { const job = new Job(mode); fork.mockReturnValueOnce(job); return job; }
beforeEach(() => fork.mockReset());
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('uses an isolated bounded Node-mode child with bytes only and no inherited Node injection', async () => {
  vi.stubEnv('NODE_OPTIONS', '--require private-test-sentinel');
  vi.stubEnv('NODE_PATH', 'private-test-module-path');
  const job = next('success');
  const page = await renderRegionPdfPage(bytes, 1);
  const [file, args, options] = fork.mock.calls[0];
  expect(file).toMatch(/region-pdf-worker\.js$/);
  expect(args).toEqual([]);
  expect(options).toMatchObject({ execPath: process.execPath, serialization: 'advanced',
    execArgv: ['--max-old-space-size=256', '--max-semi-space-size=32'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  expect(options.env.ELECTRON_RUN_AS_NODE).toBe('1');
  expect(options.env.NODE_OPTIONS).toBeUndefined();
  expect(options.env.NODE_PATH).toBeUndefined();
  expect(job.input).toEqual({ bytes, page: 1 });
  expect(page.png).toEqual(png);
  expect(job.killed).toBe(0);
});
it.each(['crash', 'empty-close', 'late-diagnostic'] as Mode[])('rejects %s without accepting a partial render or exposing raw diagnostics', async mode => {
  next(mode);
  await expect(renderRegionPdfPage(bytes, 1)).rejects.toMatchObject({ name: 'RegionDocumentError', code: 'unsupported_document', message: 'unsupported_document' });
  next('success');
  await expect(renderRegionPdfPage(bytes, 1)).resolves.toMatchObject({ page: 1 });
});
it('kills and drains only its child on cancellation and releases the capacity slot', async () => {
  const job = next('hold');
  const controller = new AbortController();
  const result = renderRegionPdfPage(bytes, 1, controller.signal);
  const rejected = expect(result).rejects.toMatchObject({ code: 'cancelled' });
  controller.abort();
  await rejected;
  expect(job.killed).toBe(1);
  next('success');
  await expect(renderRegionPdfPage(bytes, 1)).resolves.toMatchObject({ page: 1 });
});
it('contains a real child-process abrupt exit without terminating the test host', async () => {
  const native = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-region-child-exit-'));
  let child: import('node:child_process').ChildProcess | undefined;
  try {
    const fixture = path.join(root, 'exit.cjs');
    await fs.writeFile(fixture, 'process.exit(23);');
    fork.mockImplementationOnce((_file, args, options) => {
      child = native.fork(fixture, args, options);
      return child;
    });
    await expect(renderRegionPdfPage(bytes, 1)).rejects.toMatchObject({ code: 'unsupported_document' });
    expect(child!.pid).not.toBe(process.pid);
    expect(child!.exitCode).toBe(23);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('the real parser child exits when its parent IPC channel disappears before a task', async () => {
  const native = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-region-parent-exit-'));
  let child: import('node:child_process').ChildProcess | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const fixture = path.join(root, 'ready.cjs');
    const worker = path.resolve(__dirname, '../../../../src/main/features/group_chat/region-pdf-worker.js');
    await fs.writeFile(fixture, `require(${JSON.stringify(worker)});process.send({ready:true});`);
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS; delete env.NODE_PATH;
    child = native.fork(fixture, [], { execPath: process.execPath, execArgv: [], env,
      serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let output = '';
    child.stdout!.on('data', data => { output += String(data); });
    child.stderr!.on('data', data => { output += String(data); });
    // Parent-driven disconnect consumed the IPC close count on the tested
    // Windows Node runtime (3/4); exit and both drained byte streams remain
    // independently observable. Do not mistake a missing close event for a
    // live child, or skip diagnostic drainage to make the case pass.
    const [code] = await Promise.all([new Promise<number | null>((resolve, reject) => {
      deadline = setTimeout(() => { child!.kill(); reject(new Error('Parser parent-disconnect deadline')); }, 3000);
      child!.once('message', () => child!.disconnect());
      child!.once('error', reject);
      child!.once('exit', resolve);
    }), finished(child.stdout!), finished(child.stderr!)]);
    expect(code).toBe(1);
    expect(output).toBe('');
  } finally {
    if (deadline) clearTimeout(deadline);
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
});
it('keeps the original deadline and bounded admission rather than queuing or replaying jobs', async () => {
  vi.useFakeTimers();
  const one = next('hold'), two = next('hold');
  const a = renderRegionPdfPage(bytes, 1), b = renderRegionPdfPage(bytes, 1);
  const aRejected = expect(a).rejects.toMatchObject({ code: 'render_timeout' });
  const bRejected = expect(b).rejects.toMatchObject({ code: 'render_timeout' });
  await expect(renderRegionPdfPage(bytes, 1)).rejects.toMatchObject({ code: 'renderer_busy' });
  expect(fork).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(30_000);
  await Promise.all([aRejected, bRejected]);
  expect([one.killed, two.killed]).toEqual([1, 1]);
});
