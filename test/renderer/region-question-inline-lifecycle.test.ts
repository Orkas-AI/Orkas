import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { expect, it } from 'vitest';

const source = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/modules/region-question-inline.js'), 'utf8');

function fixture(location = false) {
  const rect = { x: 0, y: 0, width: 100, height: 100, top: 0 };
  const element = (tag = '', className = ''): any => ({
    tag, className, style: {}, dataset: {}, hidden: false, value: '', children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    append(...children: any[]) { this.children.push(...children); },
    remove() {}, replaceChildren() { this.children = []; },
    setAttribute() {}, removeAttribute() {}, querySelector() { return null; }, closest() { return null; },
    focus() {}, addEventListener() {}, removeEventListener() {}, getBoundingClientRect() { return rect; }, offsetHeight: 0,
  });
  const host = element(), buttons = new Map<string, () => void>();
  const calls: string[] = [], timers = new Map<number, { at: number; fn: () => Promise<void> }>();
  let now = 100_000, id = 0, revoked = false, geometryX = 0;
  let geometryBarrier: Promise<void> | undefined;
  const window: any = { addEventListener() {}, removeEventListener() {}, innerWidth: 1000, innerHeight: 800 };
  const document = { visibilityState: 'visible', createTextNode: () => element(), activeElement: null };
  vm.runInNewContext(source, {
    window, document, t: (key: string) => key, uiToast() {}, Date: { now: () => now },
    setTimeout: (fn: () => Promise<void>, delay: number) => { timers.set(++id, { at: now + delay, fn }); return id; },
    clearTimeout: (key: number) => timers.delete(key),
  });
  const api = {
    node: element, tt: (key: string) => key, errorText: String, register() {}, unregister() {},
    button(label: string, fn: () => void) { buttons.set(label, fn); return element('button'); },
    async call(action: string) {
      calls.push(action);
      if (action === 'open') return { source: { format: 'pdf' }, draft: { items: [], revision: 1 }, executionAllowed: true };
      if (action === 'view_geometry') {
        const clip = { ...rect, x: geometryX };
        const barrier = geometryBarrier; geometryBarrier = undefined;
        if (barrier) await barrier;
        return { geometry: { format: 'pdf', clip, pages: [], rotation: 0 } };
      }
      if (action === 'draft') {
        if (revoked) throw Object.assign(new Error('access revoked'), { code: 'permission_denied' });
        return { draft: { items: [], revision: 1 }, state: { pending: [] }, executionAllowed: true };
      }
      if (action === 'view_scroll' || action === 'view_page') return {};
      throw new Error('Unexpected action ' + action);
    },
  };
  async function nextTimer() {
    const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (!next) throw new Error('No scheduled timer');
    timers.delete(next[0]); now = next[1].at;
    return next[1].fn();
  }
  async function advance(ms: number) {
    const end = now + ms;
    while ([...timers.values()].some(timer => timer.at <= end)) await nextTimer();
    now = end;
  }
  return {
    host, calls, timers, advance, nextTimer,
    overlay: () => host.children[0].children[0],
    setGeometryX: (value: number) => { geometryX = value; },
    count: (action: string) => calls.filter(value => value === action).length,
    mount: () => window.mountRegionQuestionInline(host, { cid: 'fixture', path: 'fixture.pdf',
      ...(location ? { location: { page: 1, rect: { x: 0, y: 0, width: .2, height: .2 } } } : {}) }, api),
    leave: () => buttons.get('exit_select')!(),
    revoke: (value = true) => { revoked = value; },
    holdGeometry: () => { let release!: () => void; geometryBarrier = new Promise<void>(resolve => { release = resolve; }); return release; },
  };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

it('stops geometry requests while reading after exit, keeps source checks, and resumes immediately on re-entry', async () => {
  const h = fixture(), editor = await h.mount();
  await h.advance(800);
  expect(h.count('view_geometry')).toBeGreaterThan(1);
  h.leave();
  const geometryBefore = h.count('view_geometry'), draftBefore = h.count('draft');
  await h.advance(8000);
  expect(h.count('view_geometry')).toBe(geometryBefore);
  expect(h.count('draft') - draftBefore).toBeGreaterThanOrEqual(2);
  expect(h.count('draft') - draftBefore).toBeLessThanOrEqual(3);
  editor.enter();
  await flush();
  expect(h.count('view_geometry')).toBeGreaterThan(geometryBefore);
  await h.advance(800);
  expect(h.count('view_geometry')).toBeGreaterThan(geometryBefore + 1);
  editor.destroy();
  const total = h.calls.length;
  await h.advance(8000);
  expect(h.calls).toHaveLength(total);
  expect(h.timers.size).toBe(0);
});

it('hides a revoked source even while the selection overlay is hidden', async () => {
  const h = fixture(), editor = await h.mount();
  h.leave(); h.revoke();
  const before = h.count('view_geometry');
  await h.advance(4000);
  expect(h.host.style.visibility).toBe('hidden');
  expect(h.count('view_geometry')).toBe(before);
  h.revoke(false); await h.advance(4000);
  expect(h.host.style.visibility).toBe('');
  expect(h.count('view_geometry')).toBe(before);
  editor.destroy();
});

it('does not restart hidden geometry polling when an in-flight query settles after exit', async () => {
  const h = fixture(), editor = await h.mount();
  const release = h.holdGeometry(), inFlight = h.nextTimer();
  h.leave(); const before = h.count('view_geometry');
  release(); await inFlight;
  await h.advance(8000);
  expect(h.count('view_geometry')).toBe(before);
  editor.destroy();
});

it('continues tracking geometry for a visible historical reference without selection mode', async () => {
  const h = fixture(true), editor = await h.mount();
  const before = h.count('view_geometry');
  await h.advance(800);
  expect(h.count('view_geometry')).toBeGreaterThan(before);
  editor.destroy();
});

it('coalesces rapid exit and re-entry during an outstanding geometry request', async () => {
  const h = fixture(), editor = await h.mount();
  h.setGeometryX(25);
  const release = h.holdGeometry(), inFlight = h.nextTimer();
  const before = h.count('view_geometry');
  h.leave(); editor.enter(); h.leave(); editor.enter();
  h.setGeometryX(50);
  expect(h.count('view_geometry')).toBe(before);
  release(); await inFlight;
  expect(h.overlay().style.left).toBe('0px'); // The old geometry was never painted.
  await h.advance(0);
  expect(h.count('view_geometry')).toBe(before + 1);
  expect(h.overlay().style.left).toBe('50px');
  expect(h.timers.size).toBe(1);
  editor.destroy();
});
