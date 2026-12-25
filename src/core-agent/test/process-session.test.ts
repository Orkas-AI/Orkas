import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
import { get as httpGet } from "node:http";
import { SandboxExecutor } from "../src/sandbox/executor.js";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  _resetProcessSessionsForTest,
  getProcessSessionTools,
  processReadTool,
  processStartTool,
  stopAllProcessSessions,
} from "../src/tools/process-session.js";
import { bashTool } from "../src/tools/builtin.js";
import { commandSessionWait, withCommandWaitProgress } from "../src/tools/command-sessions.js";
import { markProgrammaticToolCallState } from "../src/tools/run-program.js";
import type { ToolContext, ToolResult } from "../src/tools/base.js";

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;
let workingDir = "";

function shellQuote(value: string): string {
  return process.platform === "win32"
    ? `'${value.replace(/'/g, "''")}'`
    : `'${value.replace(/'/g, "'\\''")}'`;
}

function shellInvoke(executable: string, args: string[]): string {
  const command = [shellQuote(executable), ...args.map(shellQuote)].join(" ");
  return process.platform === "win32" ? `& ${command}` : command;
}

function context(owner: string): ToolContext {
  return { workingDir, state: { processSessionOwner: owner } };
}

function tool(name: string) {
  const found = getProcessSessionTools().find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
}

function json(content: string): Record<string, any> {
  return JSON.parse(content) as Record<string, any>;
}

function processIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function waitForProcessRead(
  owner: string,
  sessionId: string,
  cursor: number,
  predicate: (payload: Record<string, any>) => boolean,
  timeoutMs = 10_000,
) {
  const deadline = performance.now() + timeoutMs;
  let lastPayload: Record<string, any> | null = null;
  while (performance.now() < deadline) {
    const result = await tool("process_session").execute({
      action: "read",
      session_id: sessionId,
      cursor,
    }, context(owner));
    const payload = json(result.content);
    lastPayload = payload;
    if (predicate(payload)) return { result, payload };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`process session did not reach the expected state: ${JSON.stringify(lastPayload)}`);
}

beforeEach(async () => {
  workingDir = await fs.mkdtemp(path.join(os.tmpdir(), "core-process-session-"));
});

afterEach(async () => {
  await _resetProcessSessionsForTest();
  await fs.rm(workingDir, {
    recursive: true,
    force: true,
    maxRetries: process.platform === "win32" ? 10 : 0,
    retryDelay: 100,
  });
});

describe("persistent process sessions", () => {
  it.each(["legacy", "managed"])("preserves split UTF-8 from a real child through completion: %s", async mode => {
    const stdout = "中文 café 😀\n";
    const stderr = "错误 🧪\n";
    const script = `const out=Buffer.from(${JSON.stringify(stdout)}),err=Buffer.from(${JSON.stringify(stderr)});
process.stdout.write(out.subarray(0,1));
setTimeout(()=>{process.stderr.write(err);process.stdout.write(out.subarray(1));},100);`;
    const ctx = { ...context("split-output"), state: { processSessionOwner: "split-output", commandSessionEnabled: mode === "managed" } };
    // Keep the real shell boundary without reserializing inline JavaScript.
    const scriptPath = path.join(workingDir, "split-output-fixture.cjs");
    await fs.writeFile(scriptPath, script, "utf8");
    const command = shellInvoke(TEST_NODE, [scriptPath]);
    const started = mode === "managed"
      ? await bashTool.execute({ command, yield_time_ms: 0 }, ctx)
      : await processStartTool.execute({ command }, ctx);
    const { result } = await waitForProcessRead("split-output",
      json(started.content).session_id, 0, payload => payload.status !== "running", 5000);
    const payload = json(result.content);
    expect(result.isError).toBeFalsy();
    expect(payload).toMatchObject({ status: "exited", exit_code: 0 });
    expect(payload.output).toContain(stdout);
    expect(payload.output).toContain(stderr);
    const execution = result.observations?.execution ?? started.observations?.execution;
    expect(execution?.stdout.bytes).toBe(Buffer.byteLength(stdout));
    expect(execution?.stderr.bytes).toBe(Buffer.byteLength(stderr));
  });

  it.each(["legacy", "managed"])("preserves UTF-8 and isolates streams in Windows continuation decoding: %s", async mode => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
    });
    const stdout = Buffer.from("中文 café 😀\n");
    const stderr = Buffer.from("错误 🧪\n");
    const spawnMock = vi.mocked(spawn);
    spawnMock.mockImplementationOnce((() => child) as typeof spawn);
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      const ctx = { ...context("windows-split-output"), state: {
        processSessionOwner: "windows-split-output", commandSessionEnabled: mode === "managed",
      } };
      const pending = mode === "managed"
        ? bashTool.execute({ command: "fixture", yield_time_ms: 0 }, ctx)
        : processStartTool.execute({ command: "fixture" }, ctx);
      child.stdout.write(stdout.subarray(0, 1));
      for (const byte of stderr) child.stderr.write(Buffer.from([byte]));
      for (const byte of stdout.subarray(1)) child.stdout.write(Buffer.from([byte]));
      child.stdout.end(); child.stderr.end(); child.emit("close", 0, null);
      const started = await pending;
      const { result } = await waitForProcessRead("windows-split-output",
        json(started.content).session_id, 0, payload => payload.status !== "running", 5000);
      expect(result.isError).toBeFalsy();
      expect(json(result.content)).toMatchObject({ status: "exited", exit_code: 0,
        output: stderr.toString("utf8") + stdout.toString("utf8") });
      const execution = result.observations?.execution ?? started.observations?.execution;
      expect(execution?.stdout.bytes).toBe(stdout.length);
      expect(execution?.stderr.bytes).toBe(stderr.length);
    } finally {
      Object.defineProperty(process, "platform", descriptor);
      spawnMock.mockReset();
      const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      spawnMock.mockImplementation(actual.spawn);
    }
  });

  it("bounds progress heartbeats to the lifetime of one completion wait", async () => {
    vi.useFakeTimers();
    try {
      const emitProgress = vi.fn();
      let release!: () => void;
      const pending = withCommandWaitProgress({ ...context("heartbeat"), emitProgress }, 600000,
        () => new Promise<void>(resolve => { release = resolve; }));
      expect(emitProgress).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120000);
      expect(emitProgress).toHaveBeenCalledTimes(3);
      expect(emitProgress.mock.lastCall?.[0].data).toMatchObject({ elapsedMs: 120000, timeoutMs: 600000 });
      release(); await pending;
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(600000);
      expect(emitProgress).toHaveBeenCalledTimes(3);
      await expect(withCommandWaitProgress({ ...context("heartbeat"), emitProgress }, 600000,
        async () => { throw new Error("controlled wait failure"); })).rejects.toThrow("controlled wait failure");
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it.each(["legacy", "managed"])("keeps a local server alive through startup, readiness checks and explicit shutdown: %s", async mode => {
    const reservation = createTcpServer();
    await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
    const port = (reservation.address() as { port: number }).port;
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    const fixture = path.join(workingDir, "startup-server.cjs");
    await fs.writeFile(fixture, `console.log('BOOTING');
process.stdin.once('data', () => {
  require('node:http').createServer((_req,res) => res.end('local-service-ready'))
    .listen(${port}, '127.0.0.1', () => console.log('LISTENING'));
});
process.stdin.resume();`);
    const owner = `local-server-${mode}`;
    const ctx = { ...context(owner), state: { processSessionOwner: owner, commandSessionEnabled: mode === "managed" } };
    const command = shellInvoke(TEST_NODE, [fixture]);
    const started = mode === "managed"
      ? await bashTool.execute({ command, yield_time_ms: 0 }, ctx)
      : await processStartTool.execute({ action: "start", command }, ctx);
    const sessionId = json(started.content).session_id;
    const read = await waitForProcessRead(owner, sessionId, 0, value => value.output.includes("BOOTING"));
    expect(read.payload.status).toBe("running");
    const request = () => new Promise<Record<string, unknown>>(resolve => {
      const req = httpGet({ hostname: "127.0.0.1", port, path: "/", timeout: 1000 }, res => {
        let body = "";
        res.setEncoding("utf8"); res.on("data", data => { body += data; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
      req.on("error", error => resolve({ error: (error as NodeJS.ErrnoException).code }));
    });
    expect(await request()).toEqual({ error: "ECONNREFUSED" });
    await tool("process_session").execute({ action: "write", session_id: sessionId, chars: "listen\n" }, ctx);
    await waitForProcessRead(owner, sessionId, 0, value => value.output.includes("LISTENING"));
    expect(await request()).toEqual({ status: 200, body: "local-service-ready" });
    const stops = await Promise.all([0, 1].map(() =>
      tool("process_session").execute({ action: "stop", session_id: sessionId }, ctx)));
    expect(stops.every(result => !result.isError)).toBe(true);
    expect(await request()).toEqual({ error: "ECONNREFUSED" });
  });

  it.each(["legacy", "foreground", "managed", "detached"])("preserves the configured Windows shell and architecture at startup: %s", async mode => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    vi.stubEnv("ORKAS_WINDOWS_SHELL", "cmd.exe");
    vi.stubEnv("SHELL", "fixture-unrelated-shell");
    const emulated = mode === "managed" || mode === "legacy";
    vi.stubEnv("PROCESSOR_ARCHITECTURE", emulated ? "x86" : "AMD64");
    vi.stubEnv("PROCESSOR_ARCHITEW6432", emulated ? "ARM64" : undefined);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(), unref: vi.fn(),
    });
    const spawnMock = vi.mocked(spawn);
    spawnMock.mockClear();
    spawnMock.mockImplementationOnce((() => {
      setImmediate(() => {
        child.stdout.end(); child.stderr.end(); child.emit("close", 0, null);
      });
      return child;
    }) as typeof spawn);
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      const ctx = { ...context("configured-shell"), state: { processSessionOwner: "configured-shell", commandSessionEnabled: mode === "managed" } };
      const command = "echo fixture && (echo native)";
      if (mode === "detached") {
        const result = new SandboxExecutor({ workingDir }).executeBackground(command, path.join(workingDir, "detached.log"));
        expect(result.error).toBeUndefined();
      }
      const result = mode === "detached" ? { content: "" } : mode === "legacy"
        ? await processStartTool.execute({ action: "start", command }, ctx)
        : await bashTool.execute({ command, ...(mode === "managed" ? { yield_time_ms: 1000 } : {}) }, ctx);
      expect(result.isError).toBeFalsy();
      expect(spawnMock).toHaveBeenCalledOnce();
      expect(spawnMock.mock.calls[0].slice(0, 2)).toEqual(["cmd.exe", ["/d", "/s", "/c", command]]);
      const environment = spawnMock.mock.calls[0][2]?.env;
      expect(environment?.PROCESSOR_ARCHITECTURE).toBe(emulated ? "x86" : "AMD64");
      if (emulated) expect(environment?.PROCESSOR_ARCHITEW6432).toBe("ARM64");
      else expect(environment).not.toHaveProperty("PROCESSOR_ARCHITEW6432");
      // The child is stubbed: this certifies startup selection, not native Windows semantics.
    } finally {
      Object.defineProperty(process, "platform", descriptor);
      vi.unstubAllEnvs();
      spawnMock.mockReset();
      const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      spawnMock.mockImplementation(actual.spawn);
    }
  });

  it("uses the ten-second default for out-of-range waits while preserving polling and valid boundaries", () => {
    for (const value of [undefined, -1, 30001, 60000]) expect(commandSessionWait(value)).toBe(10000);
    for (const value of [0, 1, 10000, 30000]) expect(commandSessionWait(value)).toBe(value);
    for (const value of [0, 30000, 30001, 600000]) expect(commandSessionWait(value, "exit")).toBe(value);
    for (const value of [undefined, -1, 600001]) expect(commandSessionWait(value, "exit")).toBe(10000);
    for (const value of [null, 1.5, Infinity, "600000"]) expect(commandSessionWait(value, "exit")).toBeNull();
  });

  it.each(["legacy", "managed"])("advances a read cursor for a positive fractional page size: %s", async (mode) => {
    const ctx = { ...context("reader"), state: { processSessionOwner: "reader", commandSessionEnabled: true } };
    const command = shellInvoke(TEST_NODE, ["-e", "process.stdout.write('hello');process.stdin.resume()"]);
    const started = mode === "managed"
      ? await bashTool.execute({ command, yield_time_ms: 0 }, ctx)
      : await processStartTool.execute({ action: "start", command }, ctx);
    const session_id = json(started.content).session_id;
    await waitForProcessRead("reader", session_id, 0, (value) => value.output_end >= 5);
    const result = json((await tool("process_session").execute({
      action: "read", session_id, cursor: 0, max_chars: 0.5, yield_time_ms: 0,
    }, ctx)).content);
    expect(result.output).toBe("h");
    expect(result.next_cursor).toBe(1);
    expect(result.has_more).toBe(true);
  });

  it.each(["legacy", "managed"])("inspects only authorized read progress without consuming results: %s", async (mode) => {
    const ctx = { ...context("reader"), state: { processSessionOwner: "reader", commandSessionEnabled: true } };
    const sessionTool = tool("process_session");
    const command = shellInvoke(TEST_NODE, ["-e", "process.stdout.write('hello');process.stdin.on('data',d=>{if(d.toString().includes('exit'))process.exit(0);else process.stdout.write('world')})"]);
    const started = mode === "managed"
      ? await bashTool.execute({ command, yield_time_ms: 0 }, ctx)
      : await processStartTool.execute({ action: "start", command }, ctx);
    const session_id = json(started.content).session_id;
    await waitForProcessRead("reader", session_id, 0, (value) => value.output_end >= 5);
    const fixed = { action: "read", session_id, cursor: 0, max_chars: 5 };
    const inspect = (input = fixed, readCtx = ctx) => sessionTool.inspectReadContinuation!(input, readCtx);
    const original = inspect()!;
    expect(original.waiting).toBe(false);
    expect(inspect({ ...fixed, cursor: 5 })?.waiting).toBe(true);
    expect(sessionTool.inspectReadContinuation!({ ...fixed, cursor: 5, yield_time_ms: 0 }, ctx)?.waiting).toBe(false);
    for (const yield_time_ms of [-1, 60000]) {
      expect(sessionTool.inspectReadContinuation!({ ...fixed, cursor: 5, yield_time_ms }, ctx)?.waiting).toBe(true);
    }
    const legacyRead = processReadTool.inspectReadContinuation!({ session_id, cursor: 5 }, ctx);
    if (mode === "legacy") expect(legacyRead?.waiting).toBe(false);
    else expect(legacyRead).toBeUndefined();
    const cancelled = new AbortController();
    cancelled.abort();
    expect(sessionTool.inspectReadContinuation!({ ...fixed, cursor: 5 }, { ...ctx, signal: cancelled.signal })?.waiting).toBe(false);
    expect(inspect(fixed, { ...ctx, state: { ...ctx.state, processSessionOwner: "foreign" } })).toBeUndefined();
    for (const input of [
      { ...fixed, action: "stop" },
      { ...fixed, cursor: "5" }, { ...fixed, yield_time_ms: 1.5 }, { ...fixed, max_chars: 0.5 },
    ]) expect(sessionTool.inspectReadContinuation!(input, ctx)).toBeUndefined();

    expect(sessionTool.inspectReadContinuation!({ ...fixed, command: "extra" }, ctx)).toBeUndefined();
    const unusedMarker = path.join(workingDir, "unused-start-command");
    const ignoredStart = shellInvoke(TEST_NODE, ["-e", `require('fs').writeFileSync(${JSON.stringify(unusedMarker)}, 'wrong')`]);
    const retiredRead = await sessionTool.execute({ ...fixed, command: ignoredStart }, ctx);
    expect(retiredRead.isError).toBe(true);
    expect(retiredRead.content).toContain("does not accept: command");
    const actualRead = await sessionTool.execute({ ...fixed, chars: { unused: true }, yield_time_ms: 60000 }, ctx);
    expect(actualRead.isError).toBeFalsy();
    expect(json(actualRead.content).output).toBe("hello");
    await expect(fs.stat(unusedMarker)).rejects.toMatchObject({ code: "ENOENT" });
    const growing = { ...fixed, max_chars: 10 };
    const beforeAppend = inspect(growing)!;
    await sessionTool.execute({ action: "write", session_id, chars: "more", add_newline: true }, ctx);
    await waitForProcessRead("reader", session_id, 5, (value) => value.output_end >= 10);
    expect(inspect()).toEqual(original);
    expect(inspect(growing)?.version).not.toBe(beforeAppend.version);
    expect(inspect({ ...fixed, cursor: 5 })?.waiting).toBe(false);

    await sessionTool.execute({ action: "write", session_id, chars: "exit", add_newline: true }, ctx);
    // Inspection observes exit without delivering (and consuming) its receipt.
    await expect.poll(() => inspect()?.version).not.toBe(original.version);
    const terminalVersion = inspect()!;
    expect(terminalVersion.waiting).toBe(false);
    const terminal = await sessionTool.execute(fixed, ctx);
    expect(json(terminal.content).status).toBe("exited");
    expect(json(terminal.content).output).toBe("hello");
    if (mode === "managed") expect(terminal.observations?.execution?.status).toBe("succeeded");
    expect(inspect()).toEqual(terminalVersion);
    expect((await sessionTool.execute(fixed, ctx)).observations).toBeUndefined();
  });

  it("exposes one lifecycle tool and rejects an unknown action", async () => {
    expect(getProcessSessionTools().map((candidate) => candidate.name)).toEqual(["process_session"]);
    expect(getProcessSessionTools()[0].inputSchema.required).toContain("action");
    const marker = path.join(workingDir, "must-not-run.txt");
    const command = shellInvoke(TEST_NODE, [
      "-e",
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`,
    ]);
    const result = await tool("process_session").execute({ action: "unknown", command }, context("owner-a"));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("E_BAD_INPUT");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses a portable schema and rejects retired startup fields on reads", async () => {
    const processSession = tool("process_session");
    const schema = processSession.inputSchema as any;

    expect(schema.oneOf).toBeUndefined();
    expect(schema.required).toEqual(["action", "session_id"]);
    const rejected = await processSession.execute({
      action: "read",
      session_id: "proc-missing",
      command: "must-not-run",
    }, context("owner-a"));
    expect(rejected).toMatchObject({ isError: true });
    expect(rejected.content).toContain("does not accept: command");
    expect(rejected.content).not.toMatch(/not found|unknown|not exist/i);
    expect(rejected.content).not.toContain('must-not-run');
  });

  it("streams cursor-based output across separate Agent tool contexts", async () => {
    const command = shellInvoke(TEST_NODE, [
      "-e",
      "process.stdout.write('first\\n');process.stdin.once('data',()=>{process.stdout.write('second\\n');process.exit(0)})",
    ]);
    const started = await processStartTool.execute({ action: "start", command }, context("conversation-a"));
    expect(started.isError).toBeUndefined();
    let firstResult = { result: started, payload: json(started.content) };
    if (!String(firstResult.payload.output).includes("first")) {
      firstResult = await waitForProcessRead(
        "conversation-a",
        firstResult.payload.session_id,
        firstResult.payload.next_cursor,
        (payload) => String(payload.output).includes("first"),
      );
    }
    const first = firstResult.payload;
    expect(first.output).toContain("first");

    const written = await tool("process_session").execute({
      action: "write",
      session_id: first.session_id,
      chars: "continue",
      add_newline: true,
    }, context("conversation-a"));
    expect(written.isError).toBeUndefined();

    const later = await waitForProcessRead(
      "conversation-a",
      first.session_id,
      first.next_cursor,
      (payload) => String(payload.output).includes("second") && payload.status === "exited",
    );
    const second = later.payload;
    expect(second.output).toContain("second");
    expect(second.output).not.toContain("first");
    expect(second.status).toBe("exited");
    expect(later.result.observations?.execution).toMatchObject({
      status: "succeeded",
      exitCode: 0,
      timedOut: false,
      outputLimitExceeded: false,
    });
    expect(later.result.observations?.execution?.stdout.bytes).toBeGreaterThan(0);

    const emptyResult = await tool("process_session").execute({
      action: "read",
      session_id: first.session_id,
      cursor: second.next_cursor,
    }, context("conversation-a"));
    const empty = json(emptyResult.content);
    expect(empty.output).toBe("");
    expect(empty.has_more).toBe(false);
    expect(emptyResult.observations?.execution).toBeUndefined();
  });

  it("keeps the legacy direct read export nonblocking", async () => {
    const started = json((await processStartTool.execute({ action: "start", command: shellInvoke(TEST_NODE, ["-e", "setInterval(()=>{},1000)"]) }, context("owner-a"))).content);
    const result = await processReadTool.execute({ session_id: started.session_id }, context("owner-a"));
    expect(json(result.content).status).toBe("running");
  });

  it("isolates session ids by host owner", async () => {
    const command = shellInvoke(TEST_NODE, ["-e", "setTimeout(()=>process.exit(0),5000)"]);
    const started = json((await processStartTool.execute({ action: "start", command }, context("owner-a"))).content);
    const denied = await tool("process_session").execute({
      action: "read",
      session_id: started.session_id,
    }, context("owner-b"));
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain("E_PROCESS_SESSION_NOT_FOUND");

    const deniedStop = await tool("process_session").execute({
      action: "stop",
      session_id: started.session_id,
    }, context("owner-b"));
    expect(deniedStop.isError).toBe(true);
    expect(deniedStop.content).toContain("E_PROCESS_SESSION_NOT_FOUND");

    const ownerView = json((await tool("process_session").execute({
      action: "read",
      session_id: started.session_id,
      yield_time_ms: 0,
    }, context("owner-a"))).content);
    expect(ownerView.status).toBe("running");
    await tool("process_session").execute({
      action: "stop",
      session_id: started.session_id,
    }, context("owner-a"));
  });

  it("writes stdin and can stop a running process tree", async () => {
    const command = shellInvoke(TEST_NODE, [
      "-e",
      "console.log(process.pid);process.stdin.once('data',d=>process.stdout.write('echo:'+d.toString()));setInterval(()=>{},1000)",
    ]);
    const started = json((await processStartTool.execute({ action: "start", command }, context("owner-a"))).content);
    const written = await tool("process_session").execute({
      action: "write",
      session_id: started.session_id,
      chars: "hello",
      add_newline: true,
    }, context("owner-a"));
    expect(written.isError).toBeUndefined();
    await expect.poll(async () => {
      const output = json((await tool("process_session").execute({
        action: "read",
        session_id: started.session_id,
        cursor: 0,
      }, context("owner-a"))).content);
      return output.output;
    }, {
      timeout: 2_000,
      interval: 25,
    }).toContain("echo:hello");

    const output = json((await processReadTool.execute({ session_id: started.session_id }, context("owner-a"))).content).output;
    const pid = Number(output.split("\n")[0]);
    expect(Number.isInteger(pid) && pid > 1).toBe(true);
    expect(processIsAlive(pid)).toBe(true);

    const stoppedResult = await tool("process_session").execute({
      action: "stop",
      session_id: started.session_id,
    }, context("owner-a"));
    const stopped = json(stoppedResult.content);
    expect(stopped.status).toBe("stopped");
    expect(stoppedResult.isError).toBeFalsy();
    expect(stoppedResult.observations?.execution).toMatchObject({
      status: "aborted",
      exitCode: null,
      timedOut: false,
    });

    const repeatedResult = await tool("process_session").execute({
      action: "stop",
      session_id: started.session_id,
    }, context("owner-a"));
    expect(repeatedResult.isError).toBeFalsy();
    const repeatedStop = json(repeatedResult.content);
    expect(repeatedStop.status).toBe("stopped");
    await expect.poll(() => processIsAlive(pid), { timeout: 2000 }).toBe(false);
  });

  it.runIf(process.platform !== "win32").each([
    { trigger: "stop", descendant: false },
    { trigger: "timeout", descendant: false },
    { trigger: "stop", descendant: true },
  ])("kills a TERM-resistant producer after $trigger (exiting parent: $descendant)", async ({ trigger, descendant }) => {
    const sessionTool = tool("process_session");
    const ctx = context("stop-owner");
    const pids: number[] = [];
    const ticks = path.join(workingDir, "resistant-ticks");
    // A bounded real producer supplies both an OS liveness oracle and an
    // independent side-effect oracle; cleanup also runs against unfixed code.
    const producer = "process.on('SIGTERM',()=>{});"
      + "require('fs').writeFileSync('producer-pid',String(process.pid));"
      + "setInterval(()=>require('fs').appendFileSync('resistant-ticks','x'),25);"
      + "setTimeout(()=>process.exit(0),20000)";
    const script = descendant
      ? `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(producer)}],{stdio:'ignore'});`
        + "console.log(process.pid);setInterval(()=>{},1000)"
      : producer + ";console.log(process.pid)";
    let expire: (() => void) | undefined;
    const setTimer = globalThis.setTimeout;
    const timerSpy = trigger === "timeout" ? vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      // Fire the real lifetime callback after readiness, without spending a
      // minute testing the already-established minimum lifetime constant.
      if (args[1] === 60_000) expire = () => args[0](...args.slice(2));
      return setTimer(...args);
    }) as typeof setTimeout) : undefined;
    try {
      const started = json((await processStartTool.execute({
        action: "start", command: shellInvoke(TEST_NODE, ["-e", script]), max_lifetime_ms: 60_000,
      }, ctx)).content);
      timerSpy?.mockRestore();
      const ready = await waitForProcessRead("stop-owner", started.session_id, 0, payload => !!payload.output.trim());
      const parentPid = Number(ready.payload.output.trim());
      expect(Number.isInteger(parentPid) && parentPid > 1).toBe(true);
      pids.push(parentPid);
      await expect.poll(() => fs.readFile(path.join(workingDir, "producer-pid"), "utf8")).toMatch(/^\d+$/);
      const producerPid = Number(await fs.readFile(path.join(workingDir, "producer-pid"), "utf8"));
      if (producerPid !== parentPid) pids.push(producerPid);
      await expect.poll(() => fs.readFile(ticks, "utf8")).not.toBe("");
      expect(processIsAlive(producerPid)).toBe(true);

      const sibling = json((await processStartTool.execute({
        action: "start", command: shellInvoke(TEST_NODE, ["-e", "console.log(process.pid);setInterval(()=>{},1000)"]),
      }, context("other-owner"))).content);
      const siblingReady = await waitForProcessRead("other-owner", sibling.session_id, 0, payload => !!payload.output.trim());
      const siblingPid = Number(siblingReady.payload.output.trim());
      pids.push(siblingPid);
      expect(processIsAlive(siblingPid)).toBe(true);
      if (trigger === "timeout") { expect(expire).toBeDefined(); expire!(); }
      const stopped = await sessionTool.execute({ action: "stop", session_id: started.session_id }, ctx);
      expect(json(stopped.content).status).toBe("stopped");
      expect(stopped.observations?.execution?.status).toBe(trigger === "timeout" ? "timed_out" : "aborted");
      const repeated = await sessionTool.execute({ action: "stop", session_id: started.session_id }, ctx);
      expect(repeated.observations).toBeUndefined();
      if (descendant) {
        // The parent and its pipes close before the resistant descendant;
        // that early terminal event must not cancel group escalation.
        await expect.poll(() => processIsAlive(parentPid), { timeout: 2000 }).toBe(false);
        expect(processIsAlive(producerPid)).toBe(true);
      }
      await expect.poll(() => processIsAlive(producerPid), { timeout: 7000, interval: 50 }).toBe(false);
      const stoppedTicks = await fs.readFile(ticks, "utf8");
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(await fs.readFile(ticks, "utf8")).toBe(stoppedTicks);
      expect(processIsAlive(siblingPid)).toBe(true);
      expect(json((await sessionTool.execute({ action: "read", session_id: sibling.session_id, yield_time_ms: 0 }, context("other-owner"))).content).status).toBe("running");
    } finally {
      timerSpy?.mockRestore();
      for (const pid of pids) if (processIsAlive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 15000);

  it("reports a non-zero terminal command as failed structured execution", async () => {
    const command = shellInvoke(TEST_NODE, [
      "-e",
      "process.stderr.write('failed\\n');process.exit(7)",
    ]);
    const result = await processStartTool.execute(
      { action: "start", command },
      context("owner-a"),
    );
    let terminal = { result, payload: json(result.content) };
    if (terminal.payload.status === "running") {
      terminal = await waitForProcessRead(
        "owner-a",
        terminal.payload.session_id,
        terminal.payload.next_cursor,
        (payload) => payload.status !== "running",
      );
    }
    const payload = terminal.payload;
    expect(payload.status).toBe("error");
    expect(payload.exit_code).toBe(7);
    expect(terminal.result.isError).toBe(true);
    expect(terminal.result.observations?.execution).toMatchObject({
      status: "failed",
      exitCode: 7,
    });
    expect(terminal.result.observations?.execution?.stderr.bytes).toBeGreaterThan(0);
  });
});


describe.each(["legacy", "managed"] as const)("explicit command completion waits: %s", mode => {
  const ctx = (signal?: AbortSignal): ToolContext => ({
    ...context("completion-owner"), signal,
    state: { processSessionOwner: "completion-owner", commandSessionEnabled: true },
  });
  const sessionTool = () => tool("process_session");
  async function start(exitCode = 0) {
    const command = shellInvoke(TEST_NODE, ["-e",
      "require('fs').appendFileSync('starts','1');console.log(process.pid);"
      + "process.stdin.on('data',d=>{if(d.toString().includes('finish'))process.exit("
      + exitCode + ");else console.log('progress')})"]);
    const result = mode === "managed"
      ? await bashTool.execute({ command, yield_time_ms: 0 }, ctx())
      : await processStartTool.execute({ command }, ctx());
    const initial = json(result.content);
    await waitForProcessRead("completion-owner", initial.session_id, 0, p => /^\d+/.test(p.output));
    return initial.session_id as string;
  }
  const wait = (session_id: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
    sessionTool().execute({ action: "read", session_id, wait_for: "exit", yield_time_ms: 600000, ...extra }, ctx(signal));
  const write = (session_id: string, chars: string) =>
    sessionTool().execute({ action: "write", session_id, chars, add_newline: true }, ctx());

  it.each([0, 7])("waits through unread and later output, then reports actual exit %s without another process", async exitCode => {
    const session_id = await start(exitCode);
    const spawns = vi.mocked(spawn).mock.calls.length;
    let settled = false;
    const pending = wait(session_id).then(result => { settled = true; return result; });
    // Both the already buffered PID and a later progress chunk must not finish
    // an explicit exit wait. Ordinary reads must remain immediately usable.
    await write(session_id, "more");
    const progress = await waitForProcessRead("completion-owner", session_id, 0, p => p.output.includes("progress"));
    expect(settled).toBe(false);
    expect(sessionTool().inspectReadContinuation!({ action: "read", session_id, wait_for: "exit", cursor: 0 }, ctx())?.waiting).toBe(true);
    expect(progress.payload.status).toBe("running");
    await write(session_id, "finish");
    const result = await pending;
    expect(json(result.content)).toMatchObject({ session_id, status: exitCode ? "error" : "exited", exit_code: exitCode });
    expect(Boolean(result.isError)).toBe(exitCode !== 0);
    expect(result.observations?.execution).toMatchObject({ status: exitCode ? "failed" : "succeeded", exitCode });
    expect(vi.mocked(spawn).mock.calls.length).toBe(spawns);
    expect(await fs.readFile(path.join(workingDir, "starts"), "utf8")).toBe("1");
    expect((await wait(session_id, { yield_time_ms: 0 })).observations).toBeUndefined();
    expect(sessionTool().inspectReadContinuation!({ action: "read", session_id, wait_for: "exit" }, ctx())?.waiting).toBe(false);
  });

  it("keeps stdin usable after rejecting a write above the UTF-16 limit", async () => {
    const session_id = await start();
    const atLimit = `finish${"📌".repeat(31_997)}`;
    const rejected = await write(session_id, `${atLimit}x`);
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toMatch(/64000|64,000/);
    expect(json((await wait(session_id, { yield_time_ms: 0 })).content).status).toBe("running");
    const accepted = await write(session_id, atLimit);
    expect(json(accepted.content)).toMatchObject({ written_chars: 64_000 });
    expect(json((await wait(session_id)).content).status).toBe("exited");
  });

  it("returns running at the wait deadline and resumes the same command with exact bounded output", async () => {
    const session_id = await start();
    const poll = await wait(session_id, { yield_time_ms: 0 });
    expect(json(poll.content).status).toBe("running");
    expect(sessionTool().inspectReadContinuation!({ action: "read", session_id, wait_for: "exit", yield_time_ms: 0 }, ctx())?.waiting).toBe(false);
    const result = await wait(session_id, { yield_time_ms: 20, max_chars: 1, cursor: 0 });
    const running = json(result.content);
    expect(running).toMatchObject({ session_id, status: "running", next_cursor: 1, has_more: true });
    expect(running.output).toHaveLength(1);
    expect(result.observations?.execution).toBeUndefined();
    await write(session_id, "finish");
    const done = await wait(session_id, { cursor: running.next_cursor });
    expect(json(done.content).status).toBe("exited");
    expect(json(done.content).cursor).toBe(1);
    expect(await fs.readFile(path.join(workingDir, "starts"), "utf8")).toBe("1");
  });

  it("cancels an independent wait without stopping or restarting its command", async () => {
    const session_id = await start();
    const controller = new AbortController();
    const pending = wait(session_id, {}, controller.signal);
    controller.abort();
    expect(json((await pending).content).status).toBe("running");
    await write(session_id, "finish");
    expect(json((await wait(session_id)).content).status).toBe("exited");
    expect(await fs.readFile(path.join(workingDir, "starts"), "utf8")).toBe("1");
  });

  it("keeps long waits observable and releases heartbeat timers on completion and cancellation", async () => {
    const session_id = await start();
    const emitProgress = vi.fn();
    const readCtx = { ...ctx(), emitProgress };
    const pending = sessionTool().execute({ action: "read", session_id, wait_for: "exit", yield_time_ms: 600000 }, readCtx);
    await expect.poll(() => emitProgress.mock.calls.length).toBeGreaterThan(0);
    expect(emitProgress).toHaveBeenCalledWith(expect.objectContaining({
      data: { elapsedMs: expect.any(Number), timeoutMs: 600000, heartbeat: true },
    }));
    await write(session_id, "finish");
    await pending;
    const count = emitProgress.mock.calls.length;
    // No heartbeat is installed for an already terminal session.
    await sessionTool().execute({ action: "read", session_id, wait_for: "exit" }, readCtx);
    expect(emitProgress).toHaveBeenCalledTimes(count);
    const next = await start();
    const controller = new AbortController();
    // Cancellation can arrive synchronously through the progress consumer.
    const cancelled = await sessionTool().execute({ action: "read", session_id: next, wait_for: "exit", yield_time_ms: 600000 }, {
      ...ctx(controller.signal), emitProgress: () => controller.abort(),
    });
    expect(json(cancelled.content).status).toBe("running");
  });

  it("rejects invalid and foreign waits, but ignores this read-only option on other actions", async () => {
    const session_id = await start();
    for (const wait_for of [null, false, {}, "unknown"]) {
      const result = await wait(session_id, { wait_for });
      expect(result.isError).toBe(true);
      expect(result.content).toContain("wait_for");
      expect(sessionTool().inspectReadContinuation!({ action: "read", session_id, wait_for }, ctx())).toBeUndefined();
    }
    const denied = await sessionTool().execute({ action: "read", session_id, wait_for: "exit" }, context("foreign"));
    expect(denied).toMatchObject({ isError: true });
    expect(denied.content).toContain("E_PROCESS_SESSION_NOT_FOUND");
    const ignored = await sessionTool().execute({ action: "write", session_id, chars: "finish\n", wait_for: {} }, ctx());
    expect(json(ignored.content).ignored_fields).toEqual(["wait_for"]);
    expect(json((await wait(session_id)).content).status).toBe("exited");
  });
});

describe("bash managed continuation", () => {
  const terminalWaitMs = 10_000;
  function managed(owner = "command-owner", signal?: AbortSignal): ToolContext {
    return { ...context(owner), signal, state: {
      ...context(owner).state, commandSessionEnabled: true, commandSessionSignal: signal,
      toolResultSpoolDir: path.join(workingDir, "spool"),
    } };
  }
  const node = (script: string) => shellInvoke(TEST_NODE, ["-e", script]);
  const read = (session_id: string, cursor = 0, ctx = managed(), yield_time_ms = 2000) =>
    tool("process_session").execute({ action: "read", session_id, cursor, yield_time_ms }, ctx);

  it("shares 12 slots across both registries and returns a scoped capacity receipt before launch", async () => {
    const finish: Array<() => void> = [];
    const execute = vi.fn(() => new Promise(resolve => finish.push(() => resolve({
      stdout: "", stderr: "", exitCode: 0, stdoutBytes: 0, stderrBytes: 0,
      startFailed: false, timedOut: false, outputLimitExceeded: false,
    }))));
    const ctx = managed();
    const localExecute = vi.spyOn(SandboxExecutor.prototype, "execute").mockImplementation(execute);
    const input = { command: "private-command", yield_time_ms: 0 };
    const start = () => bashTool.execute(input, ctx);
    try {
      const legacy = await processStartTool.execute({ command: node("console.log('private-output');process.stdin.resume()") }, ctx);
      const legacyId = json(legacy.content).session_id;
      const burst = await Promise.all(Array.from({ length: 12 }, start));
      expect(burst.filter(result => result.isError)).toHaveLength(1);
      const ids = [legacyId, ...burst.filter(result => !result.isError).map(result => json(result.content).session_id)];
      expect(new Set(ids).size).toBe(12);
      const spawns = vi.mocked(spawn).mock.calls.length;
      const blocked = await processStartTool.execute({ command: node("process.exit(1)") }, ctx);
      expect(vi.mocked(spawn).mock.calls).toHaveLength(spawns);
      expect(execute).toHaveBeenCalledTimes(11);
      expect(blocked.isError).toBe(true);
      expect(blocked.content).toEqual(burst.find(result => result.isError)!.content);
      const [message, details] = blocked.content.split("\n");
      expect(message).toBe("E_PROCESS_SESSION_LIMIT: at most 12 running process sessions are allowed");
      expect(json(details)).toEqual({ limit: 12, running_sessions: expect.arrayContaining(
        ids.map(session_id => ({ session_id, status: "running" })),
      ) });
      expect(json(details).running_sessions).toHaveLength(12);
      for (const { session_id } of json(details).running_sessions) {
        expect(json((await read(session_id, 0, ctx, 0)).content).status).toBe("running");
      }
      finish[0]();
      await tool("process_session").execute({ action: "read", session_id: ids[1], wait_for: "exit" }, ctx);
      const replacement = json((await start()).content).session_id;
      const again = await start();
      expect(again.content).toContain(replacement);
      expect(again.content).not.toContain(ids[1]);
      const unbound = { ...ctx, state: { ...ctx.state, processSessionOwnerBound: false } };
      const redacted = await processStartTool.execute({ command: node("process.exit(1)") }, unbound);
      expect(redacted.content).toBe(message);
    } finally {
      localExecute.mockRestore();
      finish.forEach(done => done());
    }
  }, 30000);

  it("finishes a short command in one call with separated stdout, stderr and exit status", async () => {
    const result = await bashTool.execute({ command: node("console.log('out');console.error('err')") }, managed());
    expect(result.content).toContain('<command-result status="succeeded"');
    expect(result.content).toContain("<stdout>\nout");
    expect(result.content).toContain("<stderr>\nerr");
    expect(result.observations?.execution?.exitCode).toBe(0);
    expect(result.content).not.toContain("session_id");
  });

  it("yields once, accepts stdin and resumes in another context without repeating side effects", async () => {
    const command = node("require('fs').appendFileSync('effects','1');process.stdout.write('ready');process.stdin.once('data',d=>{process.stdout.write('reply:'+d);process.exit(0)})");
    const started = await bashTool.execute({ command, yield_time_ms: 0 }, managed());
    const initial = json(started.content);
    expect(initial.status).toBe("running");
    expect(started.observations?.execution).toBeUndefined();
    const ready = json((await read(initial.session_id, initial.next_cursor)).content);
    expect(initial.output + ready.output).toContain("ready");
    expect((await tool("process_session").execute({ action: "write", session_id: initial.session_id, chars: "hello" }, managed())).isError).toBeUndefined();
    const terminal = await waitForProcessRead("command-owner", initial.session_id, ready.next_cursor,
      (value) => value.status === "exited");
    expect(terminal.payload.output).toBe("reply:hello");
    expect(terminal.result.observations?.execution?.status).toBe("succeeded");
    expect(await fs.readFile(path.join(workingDir, "effects"), "utf8")).toBe("1");
    expect((await read(initial.session_id, terminal.payload.next_cursor)).observations).toBeUndefined();
  });

  it("keeps programmatic and non-model callers terminal-returning even with an explicit zero wait", async () => {
    for (const ctx of [context("script"), { ...managed(), state: markProgrammaticToolCallState(managed().state) }]) {
      const result = await bashTool.execute({ command: node("setTimeout(()=>console.log('finished'),50)"), yield_time_ms: 0 }, ctx);
      expect(result.content).toContain('<command-result status="succeeded"');
      expect(result.content).toContain("finished");
    }
  });

  it("reports nonzero exit and stderr after yielding, without confusing command completion with success", async () => {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let processing = false;
    const ctx = managed();
    ctx.state.commandSessionTerminal = async (result: any) => { processing = true; await barrier; return result; };
    const initial = json((await bashTool.execute({ command: node("setTimeout(()=>{console.error('failed');process.exit(7)},100)"), yield_time_ms: 0 }, ctx)).content);
    try {
      await expect.poll(() => processing, { timeout: terminalWaitMs }).toBe(true);
      // The OS command has failed, but its host result is not delivered yet.
      const stopping = tool("process_session").execute({ action: "stop", session_id: initial.session_id }, managed());
      release();
      const terminal = await stopping;
      expect(json(terminal.content)).toMatchObject({ status: "error", execution_status: "failed", exit_code: 7 });
      expect(json(terminal.content).output).toContain("failed");
      expect(terminal.isError).toBe(true);
      expect(terminal.observations?.execution).toMatchObject({ status: "failed", exitCode: 7 });
      const repeated = await tool("process_session").execute({ action: "stop", session_id: initial.session_id }, managed());
      expect(repeated.isError).toBe(true);
      expect(repeated.observations).toBeUndefined();
    } finally { release(); }
  });

  it("expires the original total deadline without polling or the legacy one-minute clamp", async () => {
    const ctx = managed();
    let terminal = false;
    ctx.state.commandSessionTerminal = async (result: ToolResult) => { terminal = true; return result; };
    const initial = json((await bashTool.execute({ command: node("setInterval(()=>{},1000)"), timeoutMs: 100, yield_time_ms: 0 }, ctx)).content);
    // Observe completion independently of tool reads, including Windows process-tree cleanup.
    await expect.poll(() => terminal, { timeout: terminalWaitMs }).toBe(true);
    const result = await read(initial.session_id);
    expect(json(result.content).status).toBe("stopped");
    expect(result.isError).toBe(true);
    expect(result.observations?.execution).toMatchObject({ status: "timed_out", timedOut: true });
    const stopped = await tool("process_session").execute({ action: "stop", session_id: initial.session_id }, managed());
    expect(stopped.isError).toBe(true);
    expect(json(stopped.content).execution_status).toBe("timed_out");
    expect(stopped.observations).toBeUndefined();
  });

  it("keeps the original command deadline and run cancellation during an explicit completion wait", async () => {
    for (const cancel of [false, true]) {
      const run = new AbortController();
      const initial = json((await bashTool.execute({ command: node("setInterval(()=>console.log('progress'),10)"),
        timeoutMs: cancel ? 10000 : 100, yield_time_ms: 0 }, managed("command-owner", run.signal))).content);
      const pending = tool("process_session").execute({ action: "read", session_id: initial.session_id,
        wait_for: "exit", yield_time_ms: 600000 }, managed());
      if (cancel) run.abort();
      const result = await pending;
      expect(json(result.content).status).toBe("stopped");
      expect(result.isError).toBe(true);
      expect(result.observations?.execution?.status).toBe(cancel ? "aborted" : "timed_out");
    }
  });

  it.each(["run", "call"])("cancels the original %s after yield but aborting an independent read only ends that wait", async source => {
    const run = new AbortController();
    const ctx = managed("command-owner", run.signal);
    if (source === "run") ctx.signal = undefined;
    else ctx.state.commandSessionSignal = undefined;
    const initial = json((await bashTool.execute({ command: node("setInterval(()=>{},1000)"), yield_time_ms: 0 }, ctx)).content);
    const waiting = new AbortController();
    const resultPromise = read(initial.session_id, 0, managed("command-owner", waiting.signal), 30000);
    waiting.abort();
    expect(json((await resultPromise).content).status).toBe("running");
    run.abort();
    // A bounded read may return "running" before the independent five-second
    // cleanup finishes. Observe terminal cancellation through the public poll.
    const { result } = await waitForProcessRead("command-owner", initial.session_id, 0,
      payload => payload.status !== "running");
    expect(result.isError).toBe(true);
    expect(result.observations?.execution?.status).toBe("aborted");
    const stopped = await tool("process_session").execute({ action: "stop", session_id: initial.session_id }, managed());
    expect(stopped.isError).toBe(true);
    expect(json(stopped.content).execution_status).toBe("aborted");
  });

  it.each(["run", "call"])("preserves %s cancellation overlapping an explicit stop before process close", async source => {
    const run = new AbortController();
    const ctx = managed("command-owner", run.signal);
    if (source === "run") ctx.signal = undefined;
    else ctx.state.commandSessionSignal = undefined;
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
      pid: process.platform === "win32" ? 1234 : undefined,
      exitCode: null as number | null, signalCode: null,
    });
    vi.mocked(spawn).mockImplementationOnce((() => child) as typeof spawn);
    const killer = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), unref: vi.fn() });
    if (process.platform === "win32") vi.mocked(spawn).mockImplementationOnce((() => killer) as typeof spawn);
    const initial = json((await bashTool.execute({ command: "fixture-running", yield_time_ms: 0 }, ctx)).content);
    const stopping = tool("process_session").execute({ action: "stop", session_id: initial.session_id }, managed());
    if (process.platform === "win32") killer.stdout.emit("data", Buffer.from("accepting\nready:0\n"));
    run.abort();
    child.exitCode = process.platform === "win32" ? 4294967295 : null;
    child.stdout.end(); child.stderr.end(); child.emit("close", child.exitCode);
    if (process.platform === "win32") {
      killer.stdout.emit("data", Buffer.from("done:0:1\n"));
      killer.emit("exit", 0); killer.emit("close", 0);
    }
    const stopped = await stopping;
    expect(stopped.isError).toBe(true);
    expect(json(stopped.content)).toMatchObject({ status: "stopped", execution_status: "aborted" });
    expect(stopped.observations?.execution?.status).toBe("aborted");
    // Original cancellation wins even with trusted helper termination evidence.
  });

  it.each([7, 4294967295])("keeps exit %s observed before close erroneous when stop arrives while pipes are still open", async (exitCode) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(), exitCode: null as number | null,
    });
    vi.mocked(spawn).mockImplementationOnce((() => child) as typeof spawn);
    const initial = json((await bashTool.execute({ command: "fixture-running", yield_time_ms: 0 }, managed())).content);
    // The exit event can precede close when inherited output pipes stay open.
    child.exitCode = exitCode;
    const stopping = tool("process_session").execute({ action: "stop", session_id: initial.session_id }, managed());
    child.stdout.end(); child.stderr.end(); child.emit("close", exitCode);
    const result = await stopping;
    expect(result.isError).toBe(true);
    expect(json(result.content).exit_code).toBe(exitCode);
    expect(result.observations?.execution?.exitCode).toBe(exitCode);
  });

  it("rejects foreign reads, writes and stops while the owner's process stays usable", async () => {
    const initial = json((await bashTool.execute({ command: node("setInterval(()=>{},1000)"), yield_time_ms: 0 }, managed())).content);
    for (const action of ["read", "write", "stop"]) {
      const result = await tool("process_session").execute({ action, session_id: initial.session_id, ...(action === "write" ? { chars: "hello" } : {}) }, managed("foreign"));
      expect(result.content).toContain("E_PROCESS_SESSION_NOT_FOUND");
      expect(result.isError).toBe(true);
    }
    expect((await tool("process_session").execute({ action: "stop", session_id: "missing" }, managed())).isError).toBe(true);
    expect(json((await read(initial.session_id, 0, managed(), 0)).content).status).toBe("running");
    const stopped = await tool("process_session").execute({ action: "stop", session_id: initial.session_id }, managed());
    expect(json(stopped.content).status).toBe("stopped");
  });

  it.each(["exit", "stop"])("delivers terminal observations exactly once during concurrent %s receipts and retains full spooled output", async ending => {
    let completions = 0;
    const ctx = managed();
    ctx.state.commandSessionTerminal = async (result: any) => { completions++; return result; };
    const script = "process.stdout.write('A'.repeat(1200000));process.stderr.write('stderr-tail')"
      + (ending === "stop" ? ";setInterval(()=>{},1000)" : "");
    const initial = json((await bashTool.execute({ command: node(script), yield_time_ms: 0 }, ctx)).content);
    if (ending === "stop") {
      await waitForProcessRead("command-owner", initial.session_id, 0, value => value.output_end >= 1200011);
    } else await expect.poll(() => completions, { timeout: terminalWaitMs }).toBe(1);
    const receive = () => ending === "stop"
      ? tool("process_session").execute({ action: "stop", session_id: initial.session_id }, managed())
      : read(initial.session_id);
    const results = await Promise.all([receive(), receive()]);
    for (const result of results) {
      expect(result.isError).toBeFalsy();
      expect(json(result.content).execution_status).toBe(ending === "stop" ? "aborted" : "succeeded");
    }
    expect(results.filter((r) => r.observations?.execution)).toHaveLength(1);
    const delivered = results.find((r) => r.streamedOutput)!;
    expect(delivered).toBeDefined();
    const full = await fs.readFile(delivered.streamedOutput!.path, "utf8");
    expect(full).toContain("A".repeat(1200000));
    expect(full).toContain("stderr-tail");
    // Reads request cursor zero; stop has no cursor and returns the retained range.
    expect(json(delivered.content).truncated_before_cursor).toBe(ending === "exit");
    expect(json(delivered.content).output_start).toBe(200011);
    expect(json(delivered.content).output.length).toBe(32000);
    expect(json(delivered.content).next_cursor).toBe(232011);
    expect(completions).toBe(1);
    const repeated = await receive();
    expect(repeated.isError).toBeFalsy();
    expect(repeated.observations).toBeUndefined();
    expect(repeated.streamedOutput).toBeUndefined();
    if (ending === "stop") expect((await read(initial.session_id)).isError).toBe(true);
  });

  it("cleans up a streamed result whose host never confirmed adoption", async () => {
    const ctx = managed();
    ctx.state.acknowledgeCommandSpoolAdoption = true;
    const command = node("process.stdout.write('unadopted'.repeat(140000))");
    const started = json((await bashTool.execute({ command, yield_time_ms: 0 }, ctx)).content);
    const terminal = await tool("process_session").execute({
      action: "read", session_id: started.session_id, wait_for: "exit", yield_time_ms: 10_000, max_chars: 128,
    }, ctx);
    expect(terminal.observations?.execution?.status).toBe("succeeded");
    expect(terminal.streamedOutput).toBeDefined();
    const spool = terminal.streamedOutput!.path;
    expect((await fs.stat(spool)).size).toBeGreaterThan(1_000_000);
    await _resetProcessSessionsForTest();
    await expect(fs.stat(spool)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await read(started.session_id, 0, ctx)).isError).toBe(true);
  });

  // Completed records are capped at 32. A record whose terminal result was
  // already delivered goes first; its full output was handed off once.
  it("evicts delivered records before a terminal result nobody has read", async () => {
    let completions = 0;
    const ctx = managed();
    ctx.state.commandSessionTerminal = async (result: any) => { completions++; return result; };
    const unread = json((await bashTool.execute({ command: node("console.log('unread-result')"), yield_time_ms: 0 }, ctx)).content);
    await expect.poll(() => completions).toBe(1);
    for (let i = 0; i < 32; i++) {
      const started = json((await bashTool.execute({ command: node(`console.log('done-${i}')`), yield_time_ms: 0 }, ctx)).content);
      await waitForProcessRead("command-owner", started.session_id, 0, (value) => value.status === "exited");
    }
    await expect.poll(() => completions).toBe(33);
    const result = await read(unread.session_id);
    expect(json(result.content).status).toBe("exited");
    expect(json(result.content).output).toContain("unread-result");
    expect(result.observations?.execution?.exitCode).toBe(0);
  }, 60_000);

  it.runIf(process.platform !== "win32")("stops a process tree whose child ignores TERM without leaving a producer alive", async () => {
    const initial = json((await bashTool.execute({ command: node("process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>require('fs').appendFileSync('ticks','x'),30)"), yield_time_ms: 0 }, managed())).content);
    const ready = await read(initial.session_id);
    expect(initial.output + json(ready.content).output).toContain("ready");
    const stopped = await tool("process_session").execute({ action: "stop", session_id: initial.session_id }, managed());
    expect(json(stopped.content).status).toBe("stopped");
    expect(stopped.isError).toBeFalsy();
    const before = await fs.readFile(path.join(workingDir, "ticks"), "utf8");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await fs.readFile(path.join(workingDir, "ticks"), "utf8")).toBe(before);
  }, 10000);

  it.each([-1, 30001, 60000])("runs a command once with the default wait for out-of-range yield %s", async (yield_time_ms) => {
    const result = await bashTool.execute({
      command: node("require('fs').appendFileSync('effects','1');console.log('finished')"), yield_time_ms,
    }, managed());
    expect(result.isError).toBeFalsy();
    expect(result.observations?.execution).toMatchObject({ status: "succeeded", exitCode: 0 });
    expect(result.content).toContain("finished");
    expect(await fs.readFile(path.join(workingDir, "effects"), "utf8")).toBe("1");
  });

  it.each([1.5, "10", null, NaN, Infinity])("rejects malformed yield %s before command side effects", async (yield_time_ms) => {
    const result = await bashTool.execute({ command: node("require('fs').writeFileSync('forbidden','x')"), yield_time_ms }, managed());
    expect(result.isError).toBe(true);
    await expect(fs.stat(path.join(workingDir, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not execute a pre-cancelled command", async () => {
    const run = new AbortController(); run.abort();
    const result = await bashTool.execute({ command: node("require('fs').writeFileSync('forbidden','x')") }, managed("command-owner", run.signal));
    // The initial wait may return immediately on cancellation. Either receipt
    // must lead to an aborted terminal outcome without a command side effect.
    if (result.content.startsWith("{")) {
      const terminal = await read(json(result.content).session_id);
      expect(terminal.observations?.execution?.status).toBe("aborted");
    } else expect(result.observations?.execution?.status).toBe("aborted");
    await expect(fs.stat(path.join(workingDir, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

// The real shell and its children run here. Commands that keep running after
// their turn have no other owner once the app process is gone: macOS has no
// equivalent of the Windows exit sweep, and the 60-minute timer dies with the host.
describe("application exit", () => {
  const owner = "exit-owner";
  const managedContext = (): ToolContext => ({
    workingDir, state: { processSessionOwner: owner, commandSessionEnabled: true },
  });
  const pidFile = () => path.join(workingDir, "child.pid");
  const service = (extra = "") => shellInvoke(TEST_NODE, ["-e",
    `require('fs').writeFileSync('child.pid',String(process.pid));${extra}setInterval(()=>{},1000)`]);
  const children = new Set<number>();
  const reportedPid = async () => {
    await expect.poll(() => fs.readFile(pidFile(), "utf8").catch(() => ""), { timeout: 10_000 }).not.toBe("");
    const pid = Number(await fs.readFile(pidFile(), "utf8"));
    children.add(pid);
    return pid;
  };
  // A failing case must not leave a TERM-resistant fixture on the machine.
  afterEach(() => {
    for (const pid of children) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    children.clear();
  });
  const start = async (kind: "managed" | "legacy", command: string) => {
    const started = kind === "managed"
      ? await bashTool.execute({ command, yield_time_ms: 0 }, managedContext())
      : await processStartTool.execute({ action: "start", command }, managedContext());
    expect(started.isError).toBeFalsy();
    return json(started.content).session_id as string;
  };

  it.each(["managed", "legacy"] as const)("leaves no process behind and reports the stop: %s", async kind => {
    const sessionId = await start(kind, service());
    const pid = await reportedPid();
    expect(processIsAlive(pid)).toBe(true);
    const startedAt = performance.now();
    await stopAllProcessSessions();
    expect(processIsAlive(pid)).toBe(false);
    // Windows uses a bounded native tree sweep. POSIX should return before
    // the escalation delay when the command honors TERM.
    const shutdownBudgetMs = process.platform === "win32" ? 5_000 : 2_500;
    expect(performance.now() - startedAt).toBeLessThan(shutdownBudgetMs);
    const read = await tool("process_session").execute({ action: "read", session_id: sessionId, yield_time_ms: 0 }, managedContext());
    expect(json(read.content).status).toBe("stopped");
  });

  it("finishes the host's terminal bookkeeping before resolving", async () => {
    const ctx = managedContext();
    let finished = 0;
    ctx.state.commandSessionTerminal = async (result: any) => { finished++; return result; };
    await bashTool.execute({ command: service(), yield_time_ms: 0 }, ctx);
    await reportedPid();
    await stopAllProcessSessions();
    expect(finished).toBe(1);
  });

  it.runIf(process.platform !== "win32").each(["managed", "legacy"] as const)("force kills a command that ignores TERM within the budget: %s", async kind => {
    await start(kind, service("process.on('SIGTERM',()=>{});"));
    const pid = await reportedPid();
    const startedAt = performance.now();
    await stopAllProcessSessions(1_500);
    expect(processIsAlive(pid)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  });

  it.runIf(process.platform !== "win32").each(["managed", "legacy"] as const)("force kills a descendant that outlives its shell with its pipes released: %s", async kind => {
    await start(kind, `(trap '' TERM; exec sleep 300) >/dev/null 2>&1 </dev/null & echo $! > ${shellQuote(pidFile())}; wait`);
    const pid = await reportedPid();
    expect(processIsAlive(pid)).toBe(true);
    await stopAllProcessSessions(1_500);
    expect(processIsAlive(pid)).toBe(false);
  });

  it("does not touch an explicitly detached run_in_background command", async () => {
    const started = await bashTool.execute({ command: service(), run_in_background: true }, managedContext());
    expect(started.isError).toBeFalsy();
    const pid = await reportedPid();
    try {
      await stopAllProcessSessions();
      expect(processIsAlive(pid)).toBe(true);
    } finally {
      try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch { /* best effort */ }
    }
  });

  it("returns at once with nothing running and keeps a finished command's result", async () => {
    const quick = await bashTool.execute({ command: shellInvoke(TEST_NODE, ["-e", "setTimeout(()=>{},300)"]), yield_time_ms: 0 }, managedContext());
    const sessionId = json(quick.content).session_id;
    await waitForProcessRead(owner, sessionId, 0, value => value.status === "exited");
    const startedAt = performance.now();
    await stopAllProcessSessions();
    expect(performance.now() - startedAt).toBeLessThan(500);
    const read = await tool("process_session").execute({ action: "read", session_id: sessionId, yield_time_ms: 0 }, managedContext());
    expect(json(read.content)).toMatchObject({ status: "exited", exit_code: 0 });
  });

  // Main loads these leaf modules through both tsx/cjs and the ESM hook, which
  // yields separate module instances. The exit sweep runs from either one.
  it.each(["managed", "legacy"] as const)("reaches a command started through another module instance: %s", async kind => {
    await start(kind, service());
    const pid = await reportedPid();
    vi.resetModules();
    const otherInstance = await import("../src/tools/process-session.js");
    expect(otherInstance.stopAllProcessSessions).not.toBe(stopAllProcessSessions);
    await otherInstance.stopAllProcessSessions();
    expect(processIsAlive(pid)).toBe(false);
  });
});
