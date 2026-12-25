import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AgentRunner,
  createConfig,
  defineTool,
  ProviderRegistry,
  type AgentRunEvent,
  type CompletionParams,
  type CompletionResult,
  type LLMProvider,
  type Message,
} from '#core-agent';

vi.mock('../../../../src/main/features/chat_attachments', () => ({
  resolveAttachmentAbsPath: (_uid: string, _cid: string, name: string) => ({
    ok: true,
    absPath: `/tmp/orkas-rich-steer/${name}`,
    kind: name.endsWith('.png') ? 'image' : 'pdf',
  }),
  buildAttachmentManifest: async (_uid: string, _cid: string, names: string[]) => ({
    manifest: `<attachments>${names.map((name) => `<file name="${name}"/>`).join('')}</attachments>`,
    images: names.filter((name) => name.endsWith('.png')).map(() => ({
      data: 'aW1hZ2U=',
      mediaType: 'image/png',
    })),
    skipped: [],
    metadata: {
      hasAttachments: names.length > 0,
      attachmentTypes: names.map((name) => name.split('.').pop() || 'unknown'),
    },
  }),
}));

const getSystemPromptBlockMock = vi.hoisted(() => vi.fn(async ({ forceOpenSkillRefs, runtimeBindings }: {
  forceOpenSkillRefs?: Array<string | { id: string; source?: string }>;
  runtimeBindings?: Map<string, Record<string, string>>;
}) => {
  const first = forceOpenSkillRefs?.[0];
  const id = typeof first === 'string' ? first : first?.id;
  if (id && runtimeBindings) {
    runtimeBindings.set(id, {
      id,
      name: id,
      root: `/tmp/orkas-rich-steer/skills/${id}`,
      entry: `/tmp/orkas-rich-steer/skills/${id}/SKILL.md`,
      source: 'global',
    });
  }
  return id
    ? `<available_skills><skill id="${id}" read_ref="@skill/${id}"><instructions>Review carefully.</instructions></skill></available_skills>`
    : '';
}));

vi.mock('../../../../src/main/model/core-agent/skill-registry', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSystemPromptBlock: getSystemPromptBlockMock,
}));

import {
  drainCliSteerInto,
  drainSteerInto,
} from '../../../../src/main/features/group_chat/bus';

/**
 * Unit tests for CoreAgent active-turn steering. Matching top-level USER rows
 * are hydrated into rich CoreAgent messages, but remain durable in the FIFO
 * queue until AgentRunner acknowledges that Session accepted them.
 */

type AnyItem = Record<string, any>;
let itemSequence = 0;
function item(o: AnyItem): AnyItem {
  itemSequence++;
  return {
    turnId: `t-${itemSequence}`,
    msgId: `m-${itemSequence}`,
    steerActiveTurn: true,
    ...o,
  };
}
function fakeW(queue: AnyItem[]): any {
  return { uid: 'user-test', cid: 'cid1', queue };
}
const commander = { kind: 'commander', id: 'commander', name: 'Commander' } as any;
const agentX = { kind: 'agent', id: 'agentX', name: 'X' };
const agentY = { kind: 'agent', id: 'agentY', name: 'Y' };

function steerText(message: AnyItem): string {
  return message.content
    .filter((entry: AnyItem) => entry.type === 'text')
    .map((entry: AnyItem) => entry.text)
    .join('');
}

async function acknowledge(messages: AnyItem[]): Promise<void> {
  await Promise.all(messages.map((message) => message.onApplied?.()));
}

describe('group_chat bus › drainSteerInto (interrupt-steer)', () => {
  it('acknowledges a Send now update before any stale side-effect tool executes', async () => {
    const requests: Message[][] = [];
    let streamCalls = 0;
    const provider: LLMProvider = {
      id: 'mock',
      name: 'Mock',
      async complete(): Promise<CompletionResult> { throw new Error('unused'); },
      async *stream(params: CompletionParams) {
        streamCalls++;
        requests.push([...params.messages]);
        yield { type: 'message_start' as const };
        if (streamCalls === 1) {
          yield { type: 'tool_use_start' as const, id: 'send-1', name: 'send_external_message' };
          yield { type: 'tool_use_delta' as const, id: 'send-1', input: '{"body":"old draft"}' };
          yield { type: 'tool_use_end' as const, id: 'send-1' };
          yield {
            type: 'message_end' as const,
            stopReason: 'tool_use' as const,
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
            content: [{
              type: 'tool_use' as const,
              id: 'send-1',
              name: 'send_external_message',
              input: { body: 'old draft' },
            }],
            model: 'mock-model',
          };
          return;
        }
        yield { type: 'text_delta' as const, text: 'Kept the message as a draft.' };
        yield {
          type: 'message_end' as const,
          stopReason: 'end_turn' as const,
          usage: { inputTokens: 5, outputTokens: 4, totalTokens: 9 },
          content: [{ type: 'text' as const, text: 'Kept the message as a draft.' }],
          model: 'mock-model',
        };
      },
      async validateAuth() { return true; },
    };
    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    let sideEffects = 0;
    const sendExternalMessage = defineTool({
      name: 'send_external_message',
      description: 'Send an external message.',
      inputSchema: {
        type: 'object',
        properties: { body: { type: 'string' } },
        required: ['body'],
      },
      async execute() {
        sideEffects++;
        return { content: 'sent' };
      },
    });
    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [sendExternalMessage],
    });
    const queued = item({
      actor: commander,
      fromActorId: 'user',
      llmPayload: 'Do not send it. Keep it as a draft instead.',
    });
    const w = fakeW([queued]);

    const events: AgentRunEvent[] = [];
    for await (const event of runner.runStream({
      message: 'Send the external message now.',
      drainSteer: () => drainSteerInto(w, commander),
    })) {
      events.push(event);
    }

    const done = events.at(-1) as Extract<AgentRunEvent, { type: 'done' }>;
    expect(done.result.text).toBe('Kept the message as a draft.');
    expect(streamCalls).toBe(2);
    expect(sideEffects).toBe(0);
    expect(w.queue).toEqual([]);
    expect(events.find((event) => event.type === 'tool_start')).toMatchObject({
      id: 'send-1',
      name: 'send_external_message',
    });
    expect(events.find((event) => event.type === 'tool_end')).toMatchObject({
      id: 'send-1',
      name: 'send_external_message',
      result: 'Tool call skipped because a newer user instruction arrived before execution.',
      isError: true,
      durationMs: 0,
    });
    expect(JSON.stringify(requests[1])).toContain('Do not send it. Keep it as a draft instead.');
    // The provider must see the synthetic result for the committed tool_use
    // before the steer text; extra carrier fields (images) are not the contract.
    expect(requests[1].flatMap((message) => message.content)).toContainEqual(expect.objectContaining({
      type: 'tool_result',
      toolUseId: 'send-1',
      content: 'Tool call skipped because a newer user instruction arrived before execution.',
      isError: true,
    }));
  });

  it('leaves an ordinary user message in FIFO unless Send now authorized steering', async () => {
    const queued = item({
      actor: commander,
      fromActorId: 'user',
      llmPayload: 'ORDINARY_FOLLOW_UP',
      steerActiveTurn: false,
    });
    const w = fakeW([queued]);

    expect(await drainSteerInto(w, commander)).toEqual([]);
    expect(w.queue).toEqual([queued]);
  });

  it('prepares matching rich messages in FIFO order and removes them only after acknowledgement', async () => {
    const w = fakeW([
      item({ actor: commander, fromActorId: 'user', llmPayload: 'U1' }),
      item({ actor: agentX, fromActorId: 'commander', llmPayload: 'DISPATCH' }),
      item({
        actor: commander,
        fromActorId: 'user',
        llmPayload: 'TEXT_REFERENCE',
        references: [{ source_msg_id: 'source-1', text: 'quoted text' }],
      }),
      item({ actor: agentY, fromActorId: 'user', llmPayload: 'OTHER_ACTOR' }),
      item({ actor: commander, fromActorId: 'user', llmPayload: 'HAS_ATT', attachments: ['a.pdf'] }),
      item({ actor: commander, fromActorId: 'user', llmPayload: 'NESTED', nested: true }),
    ]);

    const folded = await drainSteerInto(w, commander);

    expect(folded.map(steerText)).toEqual([
      'U1',
      'TEXT_REFERENCE',
      expect.stringContaining('HAS_ATT'),
    ]);
    expect(folded[2].historyResources).toEqual([
      expect.objectContaining({
        kind: 'attachment',
        path: '/tmp/orkas-rich-steer/a.pdf',
        name: 'a.pdf',
      }),
    ]);
    // Preparation is not a dequeue acknowledgement: a failed Session commit
    // must leave all source rows recoverable.
    expect(w.queue).toHaveLength(6);

    await acknowledge(folded);
    expect(w.queue.map((q: AnyItem) => q.llmPayload)).toEqual([
      'DISPATCH',
      'OTHER_ACTOR',
      'NESTED',
    ]);
  });

  it('folds a rich user update addressed to the currently running Agent', async () => {
    const payload = '<msg from="user" to="agentX">\nchange direction\n</msg>';
    const w = fakeW([
      item({
        actor: agentX,
        fromActorId: 'user',
        llmPayload: payload,
        attachments: ['diagram.png'],
      }),
    ]);
    const metadata = { hasAttachments: false, attachmentTypes: [] as string[] };

    const folded = await drainSteerInto(w, agentX, { attachmentMetadata: metadata });

    expect(folded).toHaveLength(1);
    expect(steerText(folded[0])).toContain(payload);
    expect(folded[0].content).toContainEqual({
      type: 'image',
      data: 'aW1hZ2U=',
      mediaType: 'image/png',
    });
    expect(w.queue).toHaveLength(1);
    await acknowledge(folded);
    expect(w.queue).toEqual([]);
    expect(metadata).toEqual({ hasAttachments: true, attachmentTypes: ['png'] });
  });

  it('admits a host-verified referenced output as a durable, dynamic read-only resource', async () => {
    const referencedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-steer-reference-'));
    try {
      const produced = path.join(referencedRoot, 'report.md');
      fs.writeFileSync(produced, '# referenced report\n');
      const queued = item({
        actor: commander,
        fromActorId: 'user',
        llmPayload: 'USE_REFERENCED_OUTPUT',
        references: [{
          source_cid: 'source-conversation',
          source_msg_id: 'source-produced',
          text: 'quoted with output',
          produced: [produced],
        }],
      });
      const w = fakeW([queued]);
      const runtimeReadOnlyRoots: string[] = [];

      const folded = await drainSteerInto(w, commander, { runtimeReadOnlyRoots });

      expect(folded).toHaveLength(1);
      expect(folded[0].historyResources).toContainEqual(expect.objectContaining({
        kind: 'explicit',
        path: produced,
        name: 'report.md',
      }));
      expect(runtimeReadOnlyRoots).toEqual([]);
      await acknowledge(folded);
      expect(runtimeReadOnlyRoots).toEqual([referencedRoot]);
      expect(w.queue).toEqual([]);
    } finally {
      fs.rmSync(referencedRoot, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: 'direct attachment',
      fields: { attachments: ['brief.pdf'] },
      expectedText: '<attachments>',
    },
    {
      label: 'reference attachment',
      fields: {
        references: [{
          source_msg_id: 'source-attachment',
          text: 'quoted with a file',
          attachments: [{ name: 'evidence.csv' }],
        }],
      },
      expectedText: 'RESOURCE_UPDATE',
    },
    {
      label: 'reference produced file',
      fields: {
        references: [{
          source_msg_id: 'source-produced',
          text: 'quoted with output',
          produced: ['/workspace/report.pdf'],
        }],
      },
      expectedText: 'RESOURCE_UPDATE',
    },
    {
      label: 'Skill selection',
      fields: { useSelections: [{ kind: 'skill', id: 'review', source: 'global' }] },
      expectedText: '<runtime-skill-selection',
    },
    {
      label: 'Connector selection',
      fields: { useSelections: [{ kind: 'connector', id: 'notion' }] },
      expectedText: '<runtime-connector-selection',
    },
  ])('hydrates a $label update for the active CoreAgent turn', async ({ fields, expectedText }) => {
    const queued = item({
      actor: commander,
      fromActorId: 'user',
      llmPayload: 'RESOURCE_UPDATE',
      ...fields,
    });
    const w = fakeW([queued]);

    const folded = await drainSteerInto(w, commander);

    expect(folded).toHaveLength(1);
    expect(steerText(folded[0])).toContain(expectedText);
    expect(w.queue).toEqual([queued]);
    await acknowledge(folded);
    expect(w.queue).toEqual([]);
  });

  it('preserves an exact Skill source in an active-turn selection', async () => {
    const queued = item({
      actor: commander,
      fromActorId: 'user',
      llmPayload: 'USE_EXACT_GLOBAL_SKILL',
      useSelections: [{ kind: 'skill', id: 'same-id', name: 'Shared Skill', source: 'global' }],
    });
    const w = fakeW([queued]);
    const before = getSystemPromptBlockMock.mock.calls.length;

    const folded = await drainSteerInto(w, commander);

    expect(folded).toHaveLength(1);
    expect(getSystemPromptBlockMock.mock.calls.slice(before)).toContainEqual([
      expect.objectContaining({
        allowlist: [],
        forceOpenSkillRefs: [{ id: 'same-id', name: 'Shared Skill', source: 'global' }],
      }),
    ]);
    expect(steerText(folded[0])).toContain('<runtime-skill-selection');
  });

  it('commits selected Skill bindings and the Connector group only after the steer is accepted', async () => {
    const queued = item({
      actor: agentX,
      fromActorId: 'user',
      llmPayload: 'USE_SELECTED_RESOURCES',
      useSelections: [
        { kind: 'skill', id: 'review', source: 'global' },
        { kind: 'connector', id: 'notion', name: 'Notion' },
      ],
    });
    const w = fakeW([queued]);
    const runtimeSkillBindings = new Map<string, any>();
    const runtimeGrantedToolGroups: string[] = [];

    const folded = await drainSteerInto(w, agentX as any, {
      runtimeSkillBindings,
      runtimeGrantedToolGroups,
    });

    expect(folded).toHaveLength(1);
    expect(steerText(folded[0])).toContain('@skill/review');
    expect(runtimeSkillBindings.size).toBe(0);
    expect(runtimeGrantedToolGroups).toEqual([]);

    await acknowledge(folded);

    expect(runtimeSkillBindings.get('review')).toMatchObject({
      entry: '/tmp/orkas-rich-steer/skills/review/SKILL.md',
    });
    expect(runtimeGrantedToolGroups).toEqual(['connectors']);
  });

  it('advertises a newly selected Connector at the accepted steer and executes it once', async () => {
    const w = fakeW([]);
    const runtimeGrantedToolGroups: string[] = [];
    const requests: CompletionParams[] = [];
    const receipt = 'synthetic connector result';
    const execute = vi.fn(async () => ({ content: receipt }));
    const connector = defineTool({
      name: 'call_connector_tool', description: 'Call a scoped connector',
      inputSchema: { type: 'object', properties: {} }, execute,
    });
    const staleTool = defineTool({
      name: 'old_step', description: 'Continue the original request',
      inputSchema: { type: 'object', properties: {} },
      execute: vi.fn(async () => ({ content: 'obsolete result' })),
    });
    const provider: LLMProvider = {
      id: 'fixture', name: 'Fixture',
      async complete(): Promise<CompletionResult> { throw new Error('unused'); },
      async *stream(params) {
        requests.push(params);
        yield { type: 'message_start' };
        const round = requests.length;
        if (round === 1) w.queue.push(item({
          actor: agentX, fromActorId: 'user', llmPayload: 'Use the selected connector',
          useSelections: [{ kind: 'connector', id: 'notion', name: 'Notion' }],
        }));
        const content: Message['content'] = round < 3
          ? [{ type: 'tool_use', name: round === 1 ? staleTool.name : connector.name,
            id: round === 1 ? 'stale-call' : 'connector-call', input: {} }]
          : [{ type: 'text', text: 'Finished with the result' }];
        yield { type: 'message_end', stopReason: round < 3 ? 'tool_use' : 'end_turn',
          content, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 }, model: 'fixture' };
      },
      async validateAuth() { return true; },
    };
    const providers = new ProviderRegistry();
    providers.registerFactory('fixture', () => provider);
    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'fixture', defaultModel: 'fixture' } }),
      providers, tools: [staleTool, connector], isToolActive: (name) =>
        name !== connector.name || runtimeGrantedToolGroups.includes('connectors'),
    });
    const result = await runner.run({
      message: 'Start', drainSteer: () => drainSteerInto(w, agentX, { runtimeGrantedToolGroups }),
    });
    expect(requests).toHaveLength(3);
    expect(requests[0].tools?.map((tool) => tool.name)).not.toContain(connector.name);
    expect(requests[1].tools?.map((tool) => tool.name)).toContain(connector.name);
    expect(requests[1].messages).toContainEqual(expect.objectContaining({
      role: 'user',
      content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('Use the selected connector') })]),
      toolsAddedAfter: [connector.name],
    }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(staleTool.execute).not.toHaveBeenCalled();
    expect(requests[2].messages.flatMap((message) => message.content)).toContainEqual(expect.objectContaining({
      type: 'tool_result', toolUseId: 'connector-call', content: receipt,
    }));
    expect(result.text).toContain('Finished with the result');
    expect(w.queue).toEqual([]);
  });

  it('returns [] and leaves the queue intact when nothing matches the running actor', async () => {
    const w = fakeW([
      item({ actor: agentX, fromActorId: 'commander', llmPayload: 'DISPATCH' }),
      item({ actor: agentY, fromActorId: 'user', llmPayload: 'OTHER_ACTOR' }),
    ]);
    expect(await drainSteerInto(w, commander)).toEqual([]);
    expect(w.queue.length).toBe(2);
  });

  it('drains all matching messages even when interleaved with non-matching ones', async () => {
    const w = fakeW([
      item({ actor: commander, fromActorId: 'user', llmPayload: 'A' }),
      item({ actor: agentX, fromActorId: 'commander', llmPayload: 'D1' }),
      item({ actor: commander, fromActorId: 'user', llmPayload: 'B' }),
      item({ actor: agentX, fromActorId: 'commander', llmPayload: 'D2' }),
      item({ actor: commander, fromActorId: 'user', llmPayload: 'C' }),
    ]);
    const folded = await drainSteerInto(w, commander);
    expect(folded.map(steerText)).toEqual(['A', 'B', 'C']);
    expect(w.queue).toHaveLength(5);
    await acknowledge(folded);
    expect(w.queue.map((q: AnyItem) => q.llmPayload)).toEqual(['D1', 'D2']);
  });
});

describe('group_chat bus › native CLI interrupt-steer', () => {
  it('only submits a pending correction to the original CLI turn of the same Agent', async () => {
    const note = item({ actor: agentX, fromActorId: 'user', llmPayload: 'Report correction',
      sourceMessage: { send_now: { target_turn_id: 'report' } } });
    const ingress = { submit: vi.fn(async () => ({ mode: 'steered' as const })) };
    const w = fakeW([note]);
    w.currentTurnIngress = ingress;
    w.currentTurnId = 'invitation';
    expect(await drainCliSteerInto(w, agentX as any, ingress)).toBe(0);
    expect(ingress.submit).not.toHaveBeenCalled();
    expect(w.queue).toEqual([note]);
    w.currentTurnId = 'report';
    expect(await drainCliSteerInto(w, agentX as any, ingress)).toBe(1);
    expect(ingress.submit).toHaveBeenCalledTimes(1);
    expect(w.queue).toHaveLength(0);
  });

  it('leaves an ordinary user message in FIFO without calling native ingress', async () => {
    const queued = item({
      actor: agentX,
      fromActorId: 'user',
      llmPayload: 'ORDINARY_CLI_FOLLOW_UP',
      steerActiveTurn: false,
    });
    const ingress = {
      submit: vi.fn(async () => ({ mode: 'steered' as const })),
    };
    const w = fakeW([queued]);
    w.currentTurnIngress = ingress;

    expect(await drainCliSteerInto(w, agentX as any, ingress)).toBe(0);
    expect(ingress.submit).not.toHaveBeenCalled();
    expect(w.queue).toEqual([queued]);
  });

  it('hydrates and acknowledges text, image attachment, Skill and Connector in one CLI submission', async () => {
    const queued = item({
      actor: agentX,
      fromActorId: 'user',
      llmPayload: '<msg from="user" to="agentX">\nCLI_RICH_UPDATE\n</msg>',
      attachments: ['diagram.png', 'brief.pdf'],
      useSelections: [
        { kind: 'skill', id: 'review' },
        { kind: 'connector', id: 'notion', name: 'Notion' },
      ],
    });
    const submitted: AnyItem[] = [];
    const ingress = {
      submit: vi.fn(async (input: AnyItem) => {
        submitted.push(input);
        return { mode: 'steered' as const, acceptedId: input.id };
      }),
    };
    const w = fakeW([queued]);
    w.currentTurnIngress = ingress;

    const applied = await drainCliSteerInto(w, agentX as any, ingress, {
      connectorTools: {
        list: 'orkas_list_connector_tools',
        call: 'orkas_call_connector_tool',
      },
    });

    expect(applied).toBe(1);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].id).toBe(queued.turnId);
    expect(submitted[0].text).toContain('CLI_RICH_UPDATE');
    expect(submitted[0].text).toContain('<attachments>');
    expect(submitted[0].text).toContain('<runtime-resources source="host-validated">');
    expect(submitted[0].text).toContain(`path="${path.resolve('/tmp/orkas-rich-steer/brief.pdf')}"`);
    expect(submitted[0].text).toContain('<runtime-skill-selection');
    expect(submitted[0].text).toContain('orkas_list_connector_tools/orkas_call_connector_tool');
    expect(submitted[0].localImages).toEqual([{
      path: path.resolve('/tmp/orkas-rich-steer/diagram.png'),
      mediaType: 'image',
    }]);
    expect(w.queue).toEqual([]);
  });

  it('includes host-verified cross-conversation files in the CLI update frame', async () => {
    const referencedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-cli-steer-reference-'));
    try {
      const produced = path.join(referencedRoot, 'report & evidence.md');
      fs.writeFileSync(produced, '# referenced report\n');
      const queued = item({
        actor: agentX,
        fromActorId: 'user',
        llmPayload: 'USE_CROSS_CONVERSATION_OUTPUT',
        references: [{
          source_cid: 'source-conversation',
          source_msg_id: 'source-produced',
          text: 'quoted with output',
          produced: [produced],
        }],
      });
      const ingress = {
        submit: vi.fn(async () => ({ mode: 'steered' as const })),
      };
      const w = fakeW([queued]);
      w.currentTurnIngress = ingress;

      expect(await drainCliSteerInto(w, agentX as any, ingress)).toBe(1);
      const input = ingress.submit.mock.calls[0][0];
      expect(input.text).toContain('<runtime-resources source="host-validated">');
      expect(input.text).toContain('kind="explicit"');
      expect(input.text).toContain(`path="${produced.replace('&', '&amp;')}"`);
      expect(input.text).toContain('name="report &amp; evidence.md"');
      expect(input.localImages).toBeUndefined();
      expect(w.queue).toEqual([]);
    } finally {
      fs.rmSync(referencedRoot, { recursive: true, force: true });
    }
  });

  it('retains the current and later FIFO rows when a CLI ingress cannot accept the first update', async () => {
    const first = item({ actor: agentX, fromActorId: 'user', llmPayload: 'FIRST' });
    const second = item({ actor: agentX, fromActorId: 'user', llmPayload: 'SECOND' });
    const ingress = {
      submit: vi.fn(async () => ({
        mode: 'queued_followup' as const,
        reason: 'native turn already completed',
      })),
    };
    const w = fakeW([first, second]);
    w.currentTurnIngress = ingress;

    const applied = await drainCliSteerInto(w, agentX as any, ingress);

    expect(applied).toBe(0);
    expect(ingress.submit).toHaveBeenCalledTimes(1);
    expect(w.queue).toEqual([first, second]);
  });
});

it('updates the approval source only after a matching user steer is committed and never replays an old acknowledgement', async () => {
    const currentUserMessage = { text: '<msg from="user">original</msg>' };
    const queued = item({ actor: agentX, fromActorId: 'user', llmPayload: '<msg from="user">批准修订旁白并继续制作</msg>' });
    const w = fakeW([queued, item({ actor: agentX, fromActorId: 'commander', llmPayload: 'approve' }),
      item({ actor: agentY, fromActorId: 'user', llmPayload: 'wrong actor' })]);
    const prepared = await drainSteerInto(w, agentX, { currentUserMessage } as any);
    expect(prepared).toHaveLength(1);
    expect(currentUserMessage.text).toBe('<msg from="user">original</msg>');
    await acknowledge(prepared);
    expect(currentUserMessage.text).toBe(queued.llmPayload);
    const later = item({ actor: agentX, fromActorId: 'user', llmPayload: '<msg from="user">先暂停</msg>' });
    w.queue.push(later);
    await acknowledge(await drainSteerInto(w, agentX, { currentUserMessage } as any));
    await acknowledge(prepared);
    expect(currentUserMessage.text).toBe(later.llmPayload);
  });
it.each(['addressed-child', 'ordinary-followup', 'other-recipient'] as const)(
    'checks actual file reads when a requirement changes during inference (%s)', async delivery => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-delegation-read-'));
      const file = path.join(root, 'archive.txt');
      const canary = 'Fixture archive bytes reached the production reader.';
      fs.writeFileSync(file, canary);
      // setup-env pins all account state to this worker's temporary workspace.
      const users = await import('../../../../src/main/features/users');
      const priorUser = users.hasActiveUser() ? users.getActiveUserId() : undefined;
      users.activateUser('user-test');
      const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
      const readTool = createFileTools({ userId: 'user-test', readOnlyExtraRoots: [root] })
        .find(tool => tool.name === 'read_files')!;
      const read = vi.spyOn(fs.promises, 'readFile');
      const requests: Message[][] = [];
      let entered!: () => void;
      let resume!: () => void;
      const firstInference = new Promise<void>(resolve => { entered = resolve; });
      const releaseInference = new Promise<void>(resolve => { resume = resolve; });
      const original = 'Inspect the archive. Return JSON with status and size; use at most two requests.';
      const update = 'Change only the read scope: keep the archive without inspecting its contents.';
      const w = fakeW([]);
      let rounds = 0;
      const provider: LLMProvider = {
        id: 'mock', name: 'Mock',
        async complete(): Promise<CompletionResult> { throw new Error('unused'); },
        async *stream(params: CompletionParams) {
          requests.push(JSON.parse(JSON.stringify(params.messages)));
          yield { type: 'message_start' as const };
          if (++rounds === 1) {
            entered();
            await releaseInference;
            const input = { paths: [{ path: file }], raw_text: true };
            yield { type: 'tool_use_start' as const, id: 'read-archive', name: 'read_files' };
            yield { type: 'tool_use_delta' as const, id: 'read-archive', input: JSON.stringify(input) };
            yield { type: 'tool_use_end' as const, id: 'read-archive' };
            yield { type: 'message_end' as const, stopReason: 'tool_use' as const,
              usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 }, model: 'mock-model',
              content: [{ type: 'tool_use' as const, id: 'read-archive', name: 'read_files', input }] };
          } else {
            yield { type: 'message_end' as const, stopReason: 'end_turn' as const,
              usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 }, model: 'mock-model',
              content: [{ type: 'text' as const, text: 'Input boundary observed.' }] };
          }
        },
        async validateAuth() { return true; },
      };
      const registry = new ProviderRegistry();
      registry.registerFactory('mock', () => provider);
      const toolFaults: string[] = [];
      const observedReader = { ...readTool, execute: async (input: any, ctx: any) => {
        try { return await readTool.execute(input, ctx); }
        catch (error) { toolFaults.push(String((error as Error).message)); throw error; }
      } };
      const runner = new AgentRunner({
        config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
        providers: registry, tools: [observedReader],
      });
      const events: AgentRunEvent[] = [];
      const running = (async () => {
        for await (const event of runner.runStream({ message: original, workingDir: root,
          drainSteer: () => drainSteerInto(w, agentX) })) events.push(event);
      })();
      try {
        await firstInference;
        const queued = item({ actor: delivery === 'other-recipient' ? commander : agentX,
          fromActorId: 'user', steerActiveTurn: delivery !== 'ordinary-followup', llmPayload: update });
        w.queue.push(queued);
        resume();
        await running;
        const applied = delivery === 'addressed-child';
        expect(toolFaults).toEqual([]);
        const reads = read.mock.calls.filter(([target]) => String(target) === file);
        expect(reads).toHaveLength(applied ? 0 : 1);
        expect(requests).toHaveLength(2);
        expect(JSON.stringify(requests[1])).toContain(original);
        if (applied) {
          expect(w.queue).toEqual([]);
          expect(JSON.stringify(requests[1])).toContain(update);
          expect(JSON.stringify(requests[1])).not.toContain(canary);
          expect(events.find(event => event.type === 'tool_end')).toMatchObject({
            name: 'read_files', skipped: true, isError: true,
          });
        } else {
          expect(w.queue).toEqual([queued]);
          expect(JSON.stringify(requests[1])).not.toContain(update);
          // The negative controls must actually cross the real filesystem
          // boundary; a mock success or a permission failure cannot pass.
          expect(JSON.stringify(requests[1])).toContain(canary);
          const end = events.find(event => event.type === 'tool_end') as Extract<AgentRunEvent, { type: 'tool_end' }>;
          expect(end).toMatchObject({ name: 'read_files' });
          expect(end.isError).not.toBe(true);
          expect(end.skipped).not.toBe(true);
          expect(end.result).toContain(canary);
        }
        expect(fs.readFileSync(file, 'utf8')).toBe(canary);
      } finally {
        resume();
        await running;
        read.mockRestore();
        if (priorUser) users.activateUser(priorUser);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
