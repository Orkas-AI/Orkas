import { expect, it } from 'vitest';
import { AgentRunner, createConfig, defineTool, ProviderRegistry, type CompletionParams, type LLMProvider } from '#core-agent';
import { drainSteerInto } from '../../../../src/main/features/group_chat/bus';

// Use the actual queue, runner and session. Control only when a result arrives
// and what the model proposes, with no real delegated work or external effects.
async function exercise(timing: 'during-batch' | 'before' | 'mixed' | 'during-wait' | 'user-during-wait' | 'terminal') {
  const actor = { kind: 'commander', id: 'commander', name: 'Commander', joined_at: '2026-12-20T00:00:00Z' } as const;
  const result = { actor, fromActorId: 'worker', foldIntoTurnId: 'active', turnId: 'result', llmPayload: 'Worker result A' };
  const user = { ...result, fromActorId: 'user', steerActiveTurn: true, turnId: 'user', llmPayload: 'Stop the assignment' };
  const queue: Array<typeof result | typeof user> = [];
  const worker = { uid: 'dispatch-test', cid: 'dispatch-test', currentTurnId: 'active', queue };
  const requests: CompletionParams[] = [];
  const executed: string[] = [];
  const provider: LLMProvider = {
    id: 'mock', name: 'Mock', async validateAuth() { return true; },
    async complete() { throw new Error('unexpected completion'); },
    async *stream(params) {
      requests.push(params);
      if (requests.length > 2) throw new Error('unexpected replay');
      const first = requests.length === 1;
      if (first && ['before', 'mixed', 'terminal'].includes(timing)) queue.push(result);
      if (first && timing === 'mixed') queue.push(user);
      const targets = !first || timing === 'terminal' ? [] : timing === 'during-batch' ? ['a', 'b'] : ['b'];
      const calls = targets.map(id => ({ type: 'tool_use' as const, name: 'dispatch_to', id, input: { to: id } }));
      yield { type: 'message_start' };
      for (const { id, name, input } of calls) {
        yield { type: 'tool_use_start', id, name };
        yield { type: 'tool_use_delta', id, input: JSON.stringify(input) };
        yield { type: 'tool_use_end', id };
      }
      if (!calls.length) yield { type: 'text_delta', text: 'Acknowledged.' };
      yield { type: 'message_end', stopReason: calls.length ? 'tool_use' : 'end_turn',
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 }, model: 'mock-model',
        content: calls.length ? calls : [{ type: 'text', text: 'Acknowledged.' }] };
    },
  };
  const providers = new ProviderRegistry();
  providers.registerFactory('mock', () => provider);
  const dispatch = defineTool({
    name: 'dispatch_to', description: 'Fixture assignment',
    inputSchema: { type: 'object', properties: { to: { type: 'string' } } },
    async execute(input) {
      const to = String(input.to);
      executed.push(to);
      if (to === 'a') queue.push(result);
      if (timing === 'during-wait' || timing === 'user-during-wait') {
        queue.push(timing === 'during-wait' ? result : user);
        return { content: 'Waiting for input', synthesizeAndEndTurn: true };
      }
      return { content: 'queued' };
    },
  });
  const runner = new AgentRunner({
    config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
    providers, tools: [dispatch],
  });
  await runner.run({ message: 'Assign the work.', drainSteer: () => drainSteerInto(worker as never, actor) });
  expect(requests).toHaveLength(2);
  expect(queue).toEqual([]);
  const blocks = requests[1].messages.flatMap(message => message.content);
  const texts = blocks.filter(block => block.type === 'text').map(block => block.text);
  expect(texts.filter(text => text === result.llmPayload)).toHaveLength(timing === 'user-during-wait' ? 0 : 1);
  return { executed, texts, results: blocks.filter(block => block.type === 'tool_result'), tools: requests[1].tools };
}

it('commits both calls of one independent batch before consuming the first result once', async () => {
  const { executed, results } = await exercise('during-batch');
  expect(executed).toEqual(['a', 'b']);
  expect(results.map(block => block.content)).toEqual(['queued', 'queued']);
});

it('asks for reassessment when a prior result arrives before a different batch, without inventing user input', async () => {
  const { executed, results } = await exercise('before');
  expect(executed).toEqual([]);
  expect(results).toMatchObject([{ isError: true, content: expect.stringContaining('delegated task result') }]);
  expect(results[0].content).not.toContain('user instruction');
});

it('honors a concurrent user stop even when a worker result was queued first', async () => {
  const { executed, results, texts } = await exercise('mixed');
  expect(executed).toEqual([]);
  expect(texts).toContain('Stop the assignment');
  expect(results).toMatchObject([{ isError: true, content: expect.stringContaining('newer user instruction') }]);
});

it('keeps a wait for user input closed on a result but lets the user interrupt', async () => {
  expect((await exercise('during-wait')).tools).toBeUndefined();
  expect((await exercise('user-during-wait')).tools?.map(tool => tool.name)).toContain('dispatch_to');
});

it('delivers a result arriving at the terminal boundary without replaying a tool', async () => {
  const { executed, results } = await exercise('terminal');
  expect(executed).toEqual([]);
  expect(results).toEqual([]);
});
