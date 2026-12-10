import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRunner } from "../src/agent/runner.js";
import { Session } from "../src/agent/session.js";
import { PersistentSession } from "../src/agent/persistent-session.js";
import { createConfig } from "../src/config/loader.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { defineTool, type AgentTool } from "../src/tools/base.js";
import type { CompletionParams, CompletionResult, LLMProvider } from "../src/providers/base.js";
import type { MessageContent } from "../src/shared/types.js";
import type { AgentRunEvent, AgentRunResult } from "../src/agent/types.js";

// Scenario: a model ends a normal turn after reasoning, with no answer text and
// no tool call (production 2026-11-14..20: 34 such runs from 8 users, mostly
// custom endpoints). The user previously saw only "empty response". The runner
// now spends at most one extra request per run, replaying that reasoning with a
// request-only control; a second empty result still ends as an empty answer.
const text = (value: string): MessageContent => ({ type: "text", text: value });
const reasoning = (value = "I should create the agent definition next."): MessageContent => ({
  type: "thinking", thinking: value, thinkingSignature: "reasoning_content",
});
const call = (id: string, name = "write_file", input = {}): MessageContent => ({ type: "tool_use", id, name, input });
const response = (content: MessageContent[], stopReason: CompletionResult["stopReason"] = "end_turn"): CompletionResult => ({
  content, stopReason, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 }, model: "mock-model",
});

const CONTROL_MARK = "no answer text and no tool call";

function setup(responses: CompletionResult[], tools: AgentTool[] = [], opts: {
  session?: Session;
  onRequest?: (params: CompletionParams, index: number) => void;
} = {}) {
  const requests: CompletionParams[] = [];
  const provider: LLMProvider = {
    id: "mock", name: "Mock",
    async complete() { throw new Error("Unexpected auxiliary inference"); },
    async *stream(params) {
      const index = requests.length;
      requests.push(structuredClone({ ...params, signal: undefined }));
      opts.onRequest?.(params, index);
      const result = responses[index];
      if (!result) throw new Error("Unexpected extra inference");
      for (const item of result.content) {
        if (item.type === "thinking") yield { type: "thinking_delta" as const, text: item.thinking };
        if (item.type === "text") yield { type: "text_delta" as const, text: item.text };
        if (item.type === "tool_use") {
          yield { type: "tool_use_start" as const, id: item.id, name: item.name };
          yield { type: "tool_use_end" as const, id: item.id };
        }
      }
      yield { type: "message_end" as const, ...result };
    },
    async validateAuth() { return true; },
  };
  const providers = new ProviderRegistry();
  providers.registerFactory("mock", () => provider);
  const session = opts.session ?? new Session();
  const runner = new AgentRunner({
    config: createConfig({ agent: { defaultProvider: "mock", defaultModel: "mock-model" } }),
    providers, session, tools, evolution: { enabled: false },
  });
  return { runner, requests, session };
}

const tool = (name: string, execute: AgentTool["execute"]) => defineTool({
  name, description: "Isolated reasoning-only fixture", inputSchema: { type: "object" }, execute,
});

async function runToEnd(runner: AgentRunner, message: string, signal?: AbortSignal) {
  const events: AgentRunEvent[] = [];
  for await (const event of runner.runStream({ message, ...(signal ? { signal } : {}) })) events.push(event);
  const done = events.filter((event): event is Extract<AgentRunEvent, { type: "done" }> => event.type === "done");
  expect(done).toHaveLength(1);
  return { events, result: done[0].result as AgentRunResult };
}

function controlOf(request: CompletionParams): string {
  const last = request.messages.at(-1);
  if (last?.role !== "developer") return "";
  return last.content.map((item) => (item.type === "text" ? item.text : "")).join("");
}

describe("reasoning-only response recovery", () => {
  it("asks once more and delivers the answer, replaying the reasoning without persisting the control", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "reasoning-only-"));
    const transcript = path.join(root, "session.jsonl");
    try {
      const { runner, requests } = setup([
        response([reasoning()]),
        response([text("The OpenIDE agent is ready.")]),
      ], [], { session: new PersistentSession({ sessionFile: transcript }) });
      const { events, result } = await runToEnd(runner, "Create an agent for OpenIDE.");

      expect(requests).toHaveLength(2);
      expect(controlOf(requests[0])).not.toContain(CONTROL_MARK);
      expect(controlOf(requests[1])).toContain(CONTROL_MARK);
      // The first response's reasoning reaches the provider before the control.
      const replayed = requests[1].messages.at(-2);
      expect(replayed?.role).toBe("assistant");
      expect(replayed?.content).toContainEqual(reasoning());
      expect(result.meta.error).toBeUndefined();
      expect(result.text).toBe("The OpenIDE agent is ready.");
      expect(result.meta.usage.totalTokens).toBe(24);
      expect(events.filter(e => e.type === "text_delta").map(e => (e as { text: string }).text).join(""))
        .toBe("The OpenIDE agent is ready.");

      const restored = new PersistentSession({ sessionFile: transcript });
      const saved = JSON.stringify(restored.getMessages());
      expect(saved).toContain("The OpenIDE agent is ready.");
      expect(saved).not.toContain("Internal execution control");
      expect(saved).not.toContain(CONTROL_MARK);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("ends as an empty answer after one unsuccessful extra request, never as an output-limit failure", async () => {
    const { runner, requests } = setup([
      response([reasoning("First plan.")]),
      response([reasoning("Second plan.")]),
    ]);
    const { result } = await runToEnd(runner, "Create an agent for OpenIDE.");

    expect(requests).toHaveLength(2);
    expect(result.meta.error).toBeUndefined();
    expect(result.text).toBe("");
    expect(result.meta.stopReason).toBe("end_turn");
    expect(result.meta.convergenceSignals ?? []).not.toContain("output_limit_unrecovered");
  });

  it("executes a tool call proposed by the extra request exactly once and continues normally", async () => {
    let writes = 0;
    const { runner, requests, session } = setup([
      response([reasoning()]),
      response([call("write")], "tool_use"),
      response([text("Agent file written.")]),
    ], [tool("write_file", async () => { writes++; return { content: "write-receipt" }; })]);
    const { result } = await runToEnd(runner, "Create an agent for OpenIDE.");

    expect(writes).toBe(1);
    expect(requests).toHaveLength(3);
    expect(controlOf(requests[2])).not.toContain(CONTROL_MARK);
    expect(JSON.stringify(requests[2].messages)).toContain("write-receipt");
    expect(result.meta.error).toBeUndefined();
    expect(result.text).toBe("Agent file written.");
    expect(session.getMessages().flatMap(m => m.content).filter(c => c.type === "tool_use")).toHaveLength(1);
  });

  it("spends at most one extra request per run", async () => {
    let reads = 0;
    const { runner, requests } = setup([
      response([reasoning("Plan A.")]),
      response([call("read", "read_files")], "tool_use"),
      response([reasoning("Plan B.")]),
    ], [tool("read_files", async () => { reads++; return { content: "read-receipt" }; })]);
    const { result } = await runToEnd(runner, "Inspect and report.");

    expect(reads).toBe(1);
    expect(requests).toHaveLength(3);
    expect(controlOf(requests[1])).toContain(CONTROL_MARK);
    expect(controlOf(requests[2])).not.toContain(CONTROL_MARK);
    expect(result.text).toBe("");
  });

  it.each([
    ["an answer with reasoning", [reasoning(), text("Done.")]],
    ["a fully empty response", []],
    ["whitespace-only reasoning", [reasoning("   ")]],
  ] as [string, MessageContent[]][])("does not add a request after %s", async (_label, content) => {
    const { runner, requests } = setup([response(content)]);
    await runToEnd(runner, "Answer briefly.");
    expect(requests).toHaveLength(1);
  });

  it("keeps the authoritative user-input boundary reply to its single inference", async () => {
    let writes = 0;
    const { runner, requests } = setup([
      response([call("preview", "preview")], "tool_use"),
      response([reasoning("The user must choose a layout.")]),
    ], [
      tool("preview", async () => ({ content: "waiting for input", synthesizeAndEndTurn: true })),
      tool("write_file", async () => { writes++; return { content: "saved" }; }),
    ]);
    await runToEnd(runner, "Prepare a preview.");
    expect(requests).toHaveLength(2);
    expect(writes).toBe(0);
  });

  it("leaves truncated reasoning to the existing output-limit recovery", async () => {
    const { runner, requests } = setup([
      response([reasoning("Work remains.")], "max_tokens"),
      response([text("Finished.")]),
    ]);
    const { result } = await runToEnd(runner, "Write the summary.");
    expect(requests).toHaveLength(2);
    expect(controlOf(requests[1])).not.toContain(CONTROL_MARK);
    expect(controlOf(requests[1])).toContain("output-token limit");
    expect(result.text).toBe("Finished.");
  });

  it("stops without another request when the user cancels during the extra request", async () => {
    const controller = new AbortController();
    const { runner, requests } = setup([
      response([reasoning()]),
      response([text("Should not be delivered.")]),
    ], [], { onRequest: (_params, index) => { if (index === 1) controller.abort(); } });
    const { result } = await runToEnd(runner, "Create an agent for OpenIDE.", controller.signal);
    expect(requests).toHaveLength(2);
    expect(result.text).not.toContain("Should not be delivered.");
    expect(result.meta.error).toBeDefined();
  });
});
