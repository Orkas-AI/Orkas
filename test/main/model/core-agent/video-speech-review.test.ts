import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
const userId = 'speech-review';
let home: string, root: string;
const previous = process.env.ORKAS_WORKSPACE_ROOT;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-review-'));
  process.env.ORKAS_WORKSPACE_ROOT = home;
  root = path.join(home, 'workspace');
  fs.mkdirSync(root);
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(userId);
  (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(userId, root);
});
afterEach(() => {
  if (previous === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previous;
  fs.rmSync(home, { recursive: true, force: true });
});

async function setup(reviewSpeech = vi.fn()) {
  const { createVideoStudioTool } = await import('../../../../src/main/model/core-agent/video-studio-tool');
  const { createVideoTimelineTool } = await import('../../../../src/main/model/core-agent/video-timeline-tool');
  const opts = { userId, cid: 'current-chat', userMessage: 'Do not send this planning history.', reviewStudio: reviewSpeech };
  const tool = createVideoTimelineTool(opts, createVideoStudioTool(opts));
  const call = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await tool.execute({ op: 'speech.review', ...input }, { workingDir: root, state: {}, signal } as any);
    expect(result.synthesizeAndEndTurn).not.toBe(true);
    return JSON.parse(String(result.content));
  };
  return { call, reviewSpeech, tool };
}

const script = 'The two sites each tried two machines.';
const source_text = 'The two sites tried two machines.';
const issue = { quote: 'each tried two machines', source: 1, evidence: source_text, concern: 'No per-site count.' };

it('reviews the actual source with the final script once and keeps findings advisory', async () => {
  const { call, reviewSpeech, tool } = await setup();
  expect((tool.inputSchema as any).properties.op.enum).toContain('speech.review');
  fs.writeFileSync(path.join(root, 'interview.md'), source_text);
  fs.writeFileSync(path.join(root, 'scenes.md'), 'Author notes should not reach the reviewer.');
  reviewSpeech.mockResolvedValue(JSON.stringify({ issues: [issue] }));
  const input = { script, paths: ['interview.md'] };
  const [first, second] = await Promise.all([call(input), call(input)]);
  expect(first).toMatchObject({ ok: true, advisory: true, outcome: 'continue', issues: [issue] });
  expect(second).toEqual(first);
  expect(reviewSpeech).toHaveBeenCalledTimes(1);
  const packet = reviewSpeech.mock.calls[0][0];
  expect(packet.script).toBe(script);
  expect(packet.sources[0].text).toBe(source_text);
  expect(JSON.stringify(packet)).not.toMatch(/planning history|Author notes|interview.md/);
  expect(fs.readdirSync(root).sort()).toEqual(['interview.md', 'scenes.md']);
  expect(fs.readFileSync(path.join(root, 'interview.md'), 'utf8')).toBe(source_text);
  reviewSpeech.mockResolvedValue('{"issues":[]}');
  expect(await call({ script: source_text, source_text })).toMatchObject({ ok: false, advisory: true, outcome: 'continue' });
  expect(reviewSpeech).toHaveBeenCalledTimes(1);
  const next = await setup(reviewSpeech);
  expect(await next.call({ ...input, script: source_text })).toMatchObject({ ok: true, issues: [] });
  expect(reviewSpeech).toHaveBeenCalledTimes(2);
});

it('never sends missing, escaped, oversized or binary evidence to the model', async () => {
  const { call, reviewSpeech } = await setup();
  fs.writeFileSync(path.join(home, 'private.txt'), 'outside');
  fs.writeFileSync(path.join(root, 'binary.txt'), 'a\0b');
  if (process.platform !== 'win32') fs.symlinkSync(path.join(home, 'private.txt'), path.join(root, 'link.txt'));
  for (const paths of [[], ['no.txt'], ['../private.txt'], ['link.txt'], ['binary.txt'], Array(5).fill('binary.txt')]) {
    expect((await call({ script, paths })).ok).toBe(false);
  }
  for (const input of [{ script: '', source_text }, { script: 'x'.repeat(12001), source_text },
    { script, source_text: 'x'.repeat(32001) }]) expect((await call(input)).ok).toBe(false);
  expect(reviewSpeech).not.toHaveBeenCalled();
});

it.each(['not JSON', '{"issues":null}', JSON.stringify({ issues: [{ ...issue, source: 2 }] }),
  JSON.stringify({ issues: [{ ...issue, quote: 'An invented line' }] }), 'timeout'])(
  'never treats an unavailable or ungrounded response as clearance (%#)', async (response) => {
    const { call, reviewSpeech } = await setup();
    if (response === 'timeout') reviewSpeech.mockRejectedValue(new Error('private provider details'));
    else reviewSpeech.mockResolvedValue(response);
    const result = await call({ script, source_text });
    expect(result).toMatchObject({ ok: false, advisory: true, outcome: 'continue' });
    expect(result.issues).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('private provider details');
    await call({ script, source_text });
    await call({ script: source_text, source_text });
    expect(reviewSpeech).toHaveBeenCalledTimes(1);
  });

it('does no work on cancellation and sends no write or synthesis requests', async () => {
  const { call, reviewSpeech } = await setup();
  expect((await call({ script, source_text }, AbortSignal.abort())).ok).toBe(false);
  expect(reviewSpeech).not.toHaveBeenCalled();
  expect(fs.readdirSync(root)).toEqual([]);
});

it('stops waiting on cancellation even if the provider ignores abort and never retries', async () => {
  const { call, reviewSpeech } = await setup();
  const stop = new AbortController();
  reviewSpeech.mockImplementation(() => new Promise(() => {}));
  const pending = call({ script, source_text }, stop.signal);
  await vi.waitFor(() => expect(reviewSpeech).toHaveBeenCalledOnce());
  stop.abort();
  expect(await pending).toMatchObject({ advisory: true, ok: false, outcome: 'continue' });
  expect((await call({ script, source_text })).ok).toBe(false);
  expect(reviewSpeech).toHaveBeenCalledOnce();
}, 2000);
