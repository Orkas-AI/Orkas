import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { expect, it } from 'vitest';

const source = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/modules/region-questions.js'), 'utf8');
function fixture() {
  let clock = 0, seq = 0, cid = 'chat', status = 'running', calls = 0, retries = 0;
  let hold: Promise<void> | undefined;
  const timers = new Map<number, { fn: () => Promise<void>; at: number }>();
  const node = (tag: string): any => ({
    tag, children: [], textContent: '', className: '', handlers: {},
    append(...children: any[]) { this.children.push(...children); },
    replaceChildren(...children: any[]) { this.children = children; },
    addEventListener(name: string, fn: any) { this.handlers[name] = fn; },
  });
  const items = () => Array.from({ length: 20 }, (_, i) => ({
    region: { id: 'r' + i, page: 1, hasText: true },
    status: i === 0 ? status : i < 10 ? 'completed' : status === 'running' ? 'queued' : 'completed',
  }));
  const window: any = { orkas: { invoke: async (_name: string, p: any) => {
    if (p.action === 'retry') { retries++; status = 'running'; return { ok: true }; }
    if (p.action !== 'batch_status') throw new Error('Unexpected ' + p.action);
    calls++;
    const result = { ok: true, batch: { items: items() }, canResume: false };
    if (hold) { const barrier = hold; hold = undefined; await barrier; }
    return result;
  } } };
  const context = vm.createContext({
    window, document: { createElement: node }, get currentCid() { return cid; },
    t: (k: string) => k, uiAlert: async () => {},
    setTimeout: (fn: () => Promise<void>, ms: number) => { timers.set(++seq, { fn, at: clock + ms }); return seq; },
    clearTimeout: (id: number) => timers.delete(id),
  });
  vm.runInContext(source, context);
  function row(message: any, connected = true, messageCid = cid) {
    const bubble = node('div');
    const value = { dataset: {}, isConnected: connected, querySelectorAll: () => [],
      querySelector: (s: string) => s === '.chat-bubble' ? bubble : null };
    window.RegionQuestions.decorate(value, message, messageCid);
    return { value, bubble };
  }
  const text = (value: any): string => [value.textContent, ...value.children.map(text)].join(' ');
  async function nextTimer() {
    const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (!next) throw Error('No timer');
    timers.delete(next[0]); clock = next[1].at; return next[1].fn();
  }
  async function advance(ms: number) {
    const end = clock + ms;
    while ([...timers.values()].some(t => t.at <= end)) await nextTimer();
    clock = end;
  }
  return { row, advance, nextTimer, text, timers, calls: () => calls, retries: () => retries,
    setStatus: (value: string) => { status = value; }, switchChat: () => { cid = 'other'; },
    hold: () => { let release!: () => void; hold = new Promise<void>(resolve => { release = resolve; }); return release; } };
}

it('shares one status read across eleven rows of a 20-question batch and stops after completion', async () => {
  const h = fixture();
  const parent = h.row({ region_batch_id: 'batch' });
  const replies = Array.from({ length: 10 }, (_, i) => h.row({ region_item: { batchId: 'batch', regionId: 'r' + i } }));
  await h.advance(0);
  expect(h.calls()).toBe(1);
  const before = h.calls();
  await h.advance(10000);
  expect(h.calls() - before).toBe(5);
  expect(h.timers.size).toBe(1);
  h.setStatus('completed'); await h.advance(2000);
  expect(h.text(parent.bubble)).not.toContain('chat.task_status_running');
  for (const reply of replies) expect(h.text(reply.bubble)).toContain('chat.task_status_done');
  const terminal = h.calls(); await h.advance(8000);
  expect(h.calls()).toBe(terminal);
  expect(h.timers.size).toBe(0);
});

it('refreshes every visible row immediately after a failed item is retried', async () => {
  const h = fixture(); h.setStatus('failed');
  const parent = h.row({ region_batch_id: 'batch' });
  const reply = h.row({ region_item: { batchId: 'batch', regionId: 'r0' } });
  await h.advance(0);
  expect(h.text(parent.bubble)).toContain('chat.task_status_failed');
  const button = reply.bubble.children[0].children[0].children.find((n: any) => n.textContent === 'chat.retry_btn');
  expect(button).toBeTruthy();
  await button.handlers.click({ currentTarget: button });
  expect(h.retries()).toBe(1);
  expect(h.text(parent.bubble)).toContain('chat.task_status_running');
  expect(h.text(reply.bubble)).toContain('chat.task_status_running');
  expect(h.timers.size).toBe(1);
});

it('does not paint a late batch result or restart polling after switching conversations', async () => {
  const h = fixture(); const parent = h.row({ region_batch_id: 'batch' });
  const release = h.hold(), inFlight = h.nextTimer();
  h.switchChat(); release(); await inFlight; await h.advance(8000);
  expect(h.text(parent.bubble)).not.toContain('chat.task_status_running');
  expect(h.timers.size).toBe(0);
});

it('waits for newly built history rows to attach before polling and stops when they are removed', async () => {
  const h = fixture();
  const parent = h.row({ region_batch_id: 'batch' }, false);
  parent.value.isConnected = true;
  await h.advance(0);
  expect(h.calls()).toBe(1);
  expect(h.text(parent.bubble)).toContain('chat.task_status_running');
  parent.value.isConnected = false;
  await h.advance(8000);
  expect(h.calls()).toBe(1);
  expect(h.timers.size).toBe(0);
});

it('does not replace the active batch poll when a background conversation row is decorated', async () => {
  const h = fixture();
  const parent = h.row({ region_batch_id: 'batch' });
  await h.advance(0);
  h.row({ region_batch_id: 'other-batch' }, true, 'other');
  await h.advance(4000);
  expect(h.calls()).toBe(3);
  expect(h.text(parent.bubble)).toContain('chat.task_status_running');
  expect(h.timers.size).toBe(1);
});
