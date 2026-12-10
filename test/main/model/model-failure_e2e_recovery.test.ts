import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Message } from '#core-agent';

let root: string;
let users: typeof import('../../../src/main/features/users');
let auth: typeof import('../../../src/main/features/auth');
let buildRunner: typeof import('../../../src/main/model/core-agent/runner').buildRunner;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-model-recovery-'));
  vi.stubEnv('ORKAS_WORKSPACE_ROOT', root);
  // Keep cold module loading separate from each provider recovery deadline.
  users = await import('../../../src/main/features/users');
  auth = await import('../../../src/main/features/auth');
  ({ buildRunner } = await import('../../../src/main/model/core-agent/runner'));
}, 60_000);
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

function success() {
  return new Response('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
    model: 'fixture-model', choices: [{ index: 0, delta: { content: 'recovered' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
  }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

describe('explicit model failures through the host runner and real SDK', () => {
  it.each(['unsupported-image', 'rate-limit'] as const)('%s follows its configured fallback policy and a fresh user turn can recover', async kind => {
    const uid = `model-recovery-${kind}`;
    users.activateUser(uid);
    const primary = await auth.addCustomModelEntry({ baseUrl: 'https://example.invalid/v1', model: 'fixture-model', apiKey: 'fixture-key' });
    const fallback = await auth.addCustomModelEntry({ baseUrl: 'https://fallback.invalid/v1', model: 'fallback-model', apiKey: 'fixture-fallback' });
    await auth.reorderEntries([primary.entryId, fallback.entryId]);
    const history: Message[] = [{ role: 'user', turnId: 1, content: [
      { type: 'text', text: 'earlier image' }, { type: 'image', mediaType: 'image/png', data: 'cGl4ZWxz' },
    ] }, { role: 'assistant', turnId: 1, content: [{ type: 'text', text: 'earlier answer' }] }];
    const original = structuredClone(history);
    const requests: Array<{ host: string; body: unknown }> = [];
    const fetchStub = vi.fn(async (url: any, init: any) => {
      const host = new URL(String(url)).hostname;
      expect(['example.invalid', 'fallback.invalid']).toContain(host);
      requests.push({ host, body: JSON.parse(init.body) });
      if (requests.length === 1) return new Response(JSON.stringify({ error: {
        message: kind === 'unsupported-image' ? 'This model does not support image inputs.' : 'Too many requests',
        type: kind === 'unsupported-image' ? 'invalid_request_error' : 'rate_limit_error',
      } }), { status: kind === 'unsupported-image' ? 400 : 429, headers: { 'retry-after': '60', 'content-type': 'application/json' } });
      return success();
    });
    vi.stubGlobal('fetch', fetchStub);
    try {
      const build = (resumeActiveTurn: boolean, userMessage: string) => buildRunner({
        userId: uid, sessionId: `gconv-${uid}`, resumeActiveTurn, userMessage,
        conversationHistory: { source: 'fixture-history', messages: history },
      });
      const first = await build(true, 'inspect image');
      const events: any[] = [];
      for await (const event of first.runner.runStream({ message: 'inspect image', images: [{ data: 'cGl4ZWxz', mediaType: 'image/png' }] })) events.push(event);
      expect(requests).toHaveLength(2);
      expect(requests.map(request => request.host)).toEqual(['example.invalid', 'fallback.invalid']);
      expect(JSON.stringify(requests[0].body)).toContain('image_url');
      expect(events.some(event => event.type === 'retry')).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: 'done', result: { text: 'recovered' } });
      // A proven remote rejection tries the configured compatible candidate
      // without repeating the rejected request or discarding its image history.
      expect(JSON.stringify(requests[1].body)).toContain('image_url');
      const next = await build(false, 'text-only follow-up');
      const result = await next.runner.run({ message: 'text-only follow-up' });
      expect(result.meta.error).toBeUndefined();
      expect(result.text).toBe('recovered');
      expect(requests).toHaveLength(3);
      if (kind === 'unsupported-image') expect(JSON.stringify(requests[2].body)).not.toContain('image_url');
      expect(history).toEqual(original);
      expect(JSON.stringify(next.failureTrackingScope.getMessages())).toContain('cGl4ZWxz');
    } finally { vi.unstubAllGlobals(); }
  });
});
