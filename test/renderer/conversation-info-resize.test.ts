import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const source = readFileSync(join(__dirname, '../../src/renderer/modules/conversation-info.js'), 'utf8');
const resizeSource = readFileSync(join(__dirname, '../../src/renderer/modules/task-side-panel.js'), 'utf8');
const storageKey = 'orkas.conversationInfo.width';

function createHarness(viewport = 1800, saved?: string) {
  const listeners = new Map<string, (event: any) => void>();
  const attributes = new Map<string, string>();
  const storage = new Map(saved === undefined ? [] : [[storageKey, saved]]);
  const container = { getBoundingClientRect: () => ({ width: window.innerWidth - 280, right: window.innerWidth }) };
  const panel = {
    hidden: true,
    parentElement: container,
    style: {} as Record<string, string>,
    getBoundingClientRect: () => ({ width: Number.parseFloat(panel.style.width) }),
  };
  const handle = {
    dataset: {} as Record<string, string>,
    setAttribute: (key: string, value: string) => attributes.set(key, value),
    setPointerCapture: vi.fn(),
    addEventListener: (type: string, listener: (event: any) => void) => listeners.set(type, listener),
  };
  const windowListeners = new Map<string, () => void>();
  const window = {
    innerWidth: viewport,
    addEventListener: (type: string, listener: () => void) => windowListeners.set(type, listener),
  };
  const context = {
    window,
    document: {
      readyState: 'complete',
      body: { classList: { add() {}, remove() {} } },
      getElementById: (id: string) => id === 'conversation-info-panel' ? panel : id === 'conversation-info-resize' ? handle : null,
      querySelectorAll: () => [],
    },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
  };
  runInNewContext(resizeSource + source, context);
  const dispatch = (type: string, event = {}) => listeners.get(type)!({ preventDefault() {}, ...event });
  const secondPanel = { ...panel, style: {} as Record<string, string> };
  const secondHandle = { ...handle, addEventListener() {} };
  const getElement = context.document.getElementById;
  context.document.getElementById = (id: string) => id === 'video-canvas-panel' ? secondPanel
    : id === 'video-canvas-resize' ? secondHandle : getElement(id);
  const second = (window as any).TaskSidePanel.bind('video-canvas-panel', 'video-canvas-resize');
  const ownPanel = { ...panel, style: {} as Record<string, string> };
  const ownHandle = { ...handle, addEventListener() {} };
  const beforeOwn = context.document.getElementById;
  context.document.getElementById = (id: string) => id === 'own-panel' ? ownPanel
    : id === 'own-resize' ? ownHandle : beforeOwn(id);
  (window as any).TaskSidePanel.bind('own-panel', 'own-resize', undefined, {
    storageKey: 'orkas.own.width',
    defaultWidth: (available: number) => available * 0.66,
  });
  return { panel, attributes, storage, dispatch, secondPanel, second, ownPanel, info: (window as any).ConversationInfo, resize: (width: number) => {
    window.innerWidth = width;
    windowListeners.get('resize')!();
  } };
}

describe('a side panel with its own width', () => {
  it('starts from its own default, within the room the chat leaves', () => {
    const harness = createHarness();
    // 66% of the 1520px beside the sidebar. At 1000px it would leave the chat too little.
    expect(harness.ownPanel.style.width).toBe('1003px');
    harness.resize(1000);
    expect(harness.ownPanel.style.width).toBe('400px');
  });

  it('is not moved by resizing the panels that share a width', () => {
    const harness = createHarness();
    harness.dispatch('pointerdown', { button: 0, pointerId: 1 });
    harness.dispatch('pointermove', { clientX: 1000 });
    harness.dispatch('pointerup');
    expect(harness.panel.style.width).toBe('800px');
    expect(harness.ownPanel.style.width).toBe('1003px');
    expect(harness.storage.has('orkas.own.width')).toBe(false);
  });
});

describe('conversation info resizing', () => {
  it('defaults to 30% of the app width with a 400px minimum before the user resizes', () => {
    const harness = createHarness();
    expect(harness.panel.style.width).toBe('540px');
    harness.resize(1500);
    expect(harness.panel.style.width).toBe('450px');
    harness.resize(1280);
    expect(harness.panel.style.width).toBe('400px');
    expect(harness.storage.has(storageKey)).toBe(false);
  });

  it('allows dragging beyond the default and restores the saved width on reload', () => {
    const harness = createHarness();
    harness.dispatch('pointerdown', { button: 0, pointerId: 1 });
    harness.dispatch('pointermove', { clientX: 1000 });
    expect(harness.panel.style.width).toBe('800px');
    expect(harness.panel.style.flexBasis).toBe('800px');
    expect(harness.attributes.get('aria-valuenow')).toBe('800');
    harness.dispatch('pointerup');
    expect(harness.storage.get(storageKey)).toBe('800');
    expect(createHarness(1800, harness.storage.get(storageKey)).panel.style.width).toBe('800px');
  });

  it('keeps the panel minimum and leaves space for the conversation at the drag limit', () => {
    const harness = createHarness();
    harness.dispatch('pointerdown', { button: 0, pointerId: 1 });
    harness.dispatch('pointermove', { clientX: 1790 });
    expect(harness.panel.style.width).toBe('400px');
    harness.dispatch('pointermove', { clientX: -100 });
    expect(harness.panel.style.width).toBe('1100px');
    expect(harness.attributes.get('aria-valuemax')).toBe('1100');
    harness.dispatch('pointercancel');
    harness.dispatch('pointermove', { clientX: 1000 });
    expect(harness.panel.style.width).toBe('1100px');
    harness.resize(1280);
    expect(harness.panel.style.width).toBe('580px');
  });

  it('shares the selected width with the video panel', () => {
    const harness = createHarness();
    harness.dispatch('pointerdown', { button: 0, pointerId: 1 });
    harness.dispatch('pointermove', { clientX: 1000 });
    harness.dispatch('pointerup');
    harness.second.apply();
    expect(harness.secondPanel.style.width).toBe('800px');
    expect(harness.secondPanel.style.flexBasis).toBe('800px');
  });

  // 2026-11-27: the Browser tab was unreadably narrow at the shared 30% default.
  it('gives the Browser tab half of the chat area while other tabs keep their width', () => {
    const harness = createHarness();
    expect(harness.panel.style.width).toBe('540px');
    harness.info.openAndSetTab('browser');
    expect(harness.panel.style.width).toBe('760px');
    harness.info.openAndSetTab('files');
    expect(harness.panel.style.width).toBe('540px');
    expect(harness.storage.size).toBe(0);
    // It still leaves the conversation its room in a small window.
    harness.info.openAndSetTab('browser');
    harness.resize(1280);
    expect(harness.panel.style.width).toBe('500px');
  });

  it('remembers a dragged Browser width separately from the shared panel width', () => {
    const harness = createHarness(1800, '450');
    harness.info.openAndSetTab('browser');
    expect(harness.panel.style.width).toBe('760px');
    harness.dispatch('pointerdown', { button: 0, pointerId: 1 });
    harness.dispatch('pointermove', { clientX: 900 });
    harness.dispatch('pointerup');
    expect(harness.panel.style.width).toBe('900px');
    expect(harness.storage.get('orkas.conversationInfo.browserWidth')).toBe('900');
    expect(harness.storage.get(storageKey)).toBe('450');
    harness.info.openAndSetTab('attachments');
    expect(harness.panel.style.width).toBe('450px');
    const reloaded = createHarness(1800, '450');
    reloaded.storage.set('orkas.conversationInfo.browserWidth', '900');
    reloaded.info.openAndSetTab('browser');
    expect(reloaded.panel.style.width).toBe('900px');
  });

  it('resizes from the displayed default using the keyboard and ignores IME input', () => {
    const harness = createHarness();
    harness.dispatch('keydown', { key: 'ArrowLeft', isComposing: true });
    expect(harness.storage.has(storageKey)).toBe(false);
    harness.dispatch('keydown', { key: 'ArrowLeft' });
    expect(harness.panel.style.width).toBe('564px');
    expect(harness.storage.get(storageKey)).toBe('564');
    harness.dispatch('keydown', { key: 'ArrowRight' });
    expect(harness.panel.style.width).toBe('540px');
  });
});
