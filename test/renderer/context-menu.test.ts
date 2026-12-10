import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const source = fs.readFileSync(
  path.join(__dirname, '../../src/renderer/modules/context-menu.js'),
  'utf8',
);

type Listener = (event?: any) => void;

class FakeClassList {
  constructor(private readonly element: FakeElement) {}

  private values(): Set<string> {
    return new Set(this.element.className.split(/\s+/).filter(Boolean));
  }

  add(value: string): void {
    const values = this.values();
    values.add(value);
    this.element.className = [...values].join(' ');
  }

  remove(value: string): void {
    const values = this.values();
    values.delete(value);
    this.element.className = [...values].join(' ');
  }

  toggle(value: string, force: boolean): void {
    if (force) this.add(value);
    else this.remove(value);
  }

  contains(value: string): boolean {
    return this.values().has(value);
  }
}

class FakeElement {
  className = '';
  readonly classList = new FakeClassList(this);
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Listener[]>();
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  parentNode: FakeElement | null = null;
  textContent = '';
  innerHTML = '';
  tabIndex = 0;
  disabled = false;
  type = '';

  constructor(
    readonly tagName: string,
    private readonly documentRef: { activeElement: FakeElement | null },
  ) {}

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): void {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'tabindex') this.tabIndex = Number(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches = selector === '.context-menu-item'
      ? this.children.filter((child) => child.classList.contains('context-menu-item'))
      : [];
    return matches;
  }

  contains(target: unknown): boolean {
    return target === this || this.children.some((child) => child.contains(target));
  }

  getBoundingClientRect(): { width: number; height: number } {
    return { width: 180, height: Math.max(40, this.children.length * 36) };
  }

  focus(): void {
    this.documentRef.activeElement = this;
  }
}

function createHarness() {
  const documentListeners = new Map<string, Listener[]>();
  const windowListeners = new Map<string, Listener[]>();
  const documentState = { activeElement: null as FakeElement | null };
  const body = new FakeElement('BODY', documentState);
  const priorFocus = new FakeElement('BUTTON', documentState);
  priorFocus.focus();
  const document = {
    body,
    get activeElement() { return documentState.activeElement; },
    createElement: (tag: string) => new FakeElement(tag.toUpperCase(), documentState),
    addEventListener: vi.fn((type: string, listener: Listener) => {
      const listeners = documentListeners.get(type) || [];
      listeners.push(listener);
      documentListeners.set(type, listeners);
    }),
  };
  const window = {
    innerWidth: 500,
    innerHeight: 300,
    addEventListener: vi.fn((type: string, listener: Listener) => {
      const listeners = windowListeners.get(type) || [];
      listeners.push(listener);
      windowListeners.set(type, listeners);
    }),
  } as Record<string, any>;
  const warn = vi.fn();
  vm.runInNewContext(source, {
    window,
    document,
    createLogger: () => ({ warn }),
    escapeHtml: (value: unknown) => String(value),
    uiIconHtml: (name: string) => `<svg data-icon="${name}"></svg>`,
    renderAvatarHtml: (icon: string, color: string, opts: { seed: string }) => (
      `<span data-avatar="${icon}:${color}:${opts.seed}"></span>`
    ),
    Promise,
    Number,
    Math,
  }, { filename: 'context-menu.js' });

  return {
    window,
    document,
    priorFocus,
    warn,
    dispatchDocument(type: string, event: Record<string, unknown> = {}) {
      for (const listener of documentListeners.get(type) || []) listener(event);
    },
    dispatchWindow(type: string, event: Record<string, unknown> = {}) {
      for (const listener of windowListeners.get(type) || []) listener(event);
    },
    menu() {
      return body.children.find((child) => child.classList.contains('context-menu')) || null;
    },
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('context menu', () => {
  it('marks destructive actions while preserving neutral and disabled actions', () => {
    const harness = createHarness();
    harness.window.showContextMenu({ clientX: 20, clientY: 20 }, [
      { label: 'Edit', onClick: vi.fn() },
      { label: 'Delete', danger: true, onClick: vi.fn() },
      { label: 'Unavailable', danger: true, disabled: true, onClick: vi.fn() },
    ]);
    const buttons = harness.menu()!.querySelectorAll('.context-menu-item');
    expect(buttons.map(button => button.classList.contains('is-danger'))).toEqual([false, true, true]);
    expect(buttons[2].disabled).toBe(true);
  });

  it('filters invalid items, clamps to the viewport, and focuses the first enabled action', () => {
    const harness = createHarness();
    harness.window.showContextMenu(
      { clientX: -20, clientY: -10 },
      [
        null,
        { label: 'Disabled', disabled: true, onClick: vi.fn() },
        { label: '<Copy>', onClick: vi.fn() },
        { label: 'Missing action' },
      ],
    );

    const menu = harness.menu();
    expect(menu).not.toBeNull();
    expect(menu?.style.left).toBe('4px');
    expect(menu?.style.top).toBe('4px');
    const buttons = menu?.querySelectorAll('.context-menu-item') || [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0].disabled).toBe(true);
    expect(harness.document.activeElement).toBe(buttons[1]);
    expect(buttons[1].tabIndex).toBe(0);
    expect(buttons[1].children.at(-1)?.textContent).toBe('<Copy>');
  });

  it('renders a structured Agent avatar and keeps the selected check after the label', () => {
    const harness = createHarness();
    harness.window.showContextMenu(
      { clientX: 20, clientY: 20 },
      [{
        label: 'Orkas Codex',
        avatar: { icon: 'code', color: 'lime', seed: 'agent-1' },
        trailingIcon: 'check',
        onClick: vi.fn(),
      }],
    );

    const button = harness.menu()!.querySelectorAll('.context-menu-item')[0];
    expect(button.children).toHaveLength(3);
    expect(button.children[0].className).toBe('context-menu-avatar');
    expect(button.children[0].innerHTML).toContain('data-avatar="code:lime:agent-1"');
    expect(button.children[1].className).toBe('context-menu-label');
    expect(button.children[1].textContent).toBe('Orkas Codex');
    expect(button.children[2].className).toBe('context-menu-trailing-icon');
    expect(button.children[2].innerHTML).toContain('data-icon="check"');
  });

  // 2026-11-28 browser redesign: grouped menus and an opener that shows its menu is open.
  it('separates groups without changing keyboard order or item indices', () => {
    const harness = createHarness();
    const zoom = vi.fn();
    harness.window.showContextMenu({ clientX: 20, clientY: 20 }, [
      { label: 'Auto', onClick: vi.fn() },
      { label: 'Zoom in', separatorBefore: true, onClick: zoom },
      { label: 'Phone', separatorBefore: true, onClick: vi.fn() },
    ]);
    const menu = harness.menu()!;
    expect(menu.children.map(child => child.className.split(' ')[0])).toEqual([
      'context-menu-item', 'context-menu-separator', 'context-menu-item', 'context-menu-separator', 'context-menu-item',
    ]);
    expect(menu.children[1].getAttribute('role')).toBe('separator');
    harness.dispatchDocument('keydown', { key: 'ArrowDown', preventDefault: vi.fn() });
    harness.dispatchDocument('keydown', { key: 'Enter', preventDefault: vi.fn() });
    expect(zoom).toHaveBeenCalledOnce();
  });

  it('ignores a separator on the first item and reports every dismissal to the opener', () => {
    const harness = createHarness();
    const onClose = vi.fn();
    harness.window.showContextMenu({ clientX: 20, clientY: 20 }, [
      { label: 'Only', separatorBefore: true, onClick: vi.fn() },
    ], { onClose });
    expect(harness.menu()!.children.map(child => child.className.split(' ')[0])).toEqual(['context-menu-item']);
    harness.dispatchDocument('keydown', { key: 'Escape', preventDefault: vi.fn() });
    expect(onClose).toHaveBeenCalledOnce();
    // Choosing an item and replacing the menu both end it too, once each.
    const chosen = vi.fn();
    harness.window.showContextMenu({ clientX: 20, clientY: 20 }, [{ label: 'Pick', onClick: vi.fn() }], { onClose: chosen });
    harness.dispatchDocument('keydown', { key: 'Enter', preventDefault: vi.fn() });
    const replaced = vi.fn();
    harness.window.showContextMenu({ clientX: 20, clientY: 20 }, [{ label: 'A', onClick: vi.fn() }], { onClose: replaced });
    harness.window.showContextMenu({ clientX: 20, clientY: 20 }, [{ label: 'B', onClick: vi.fn() }]);
    expect([onClose, chosen, replaced].map(fn => fn.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it('wraps keyboard navigation, supports Home/End, and ignores IME keystrokes', () => {
    const harness = createHarness();
    const first = vi.fn();
    const last = vi.fn();
    harness.window.showContextMenu(
      { clientX: 490, clientY: 290 },
      [
        { label: 'First', onClick: first },
        { label: 'Disabled', disabled: true, onClick: vi.fn() },
        { label: 'Last', onClick: last },
      ],
    );
    const buttons = harness.menu()!.querySelectorAll('.context-menu-item');
    expect(harness.document.activeElement).toBe(buttons[0]);

    harness.dispatchDocument('keydown', { key: 'ArrowUp', preventDefault: vi.fn() });
    expect(harness.document.activeElement).toBe(buttons[2]);
    harness.dispatchDocument('keydown', { key: 'ArrowDown', preventDefault: vi.fn() });
    expect(harness.document.activeElement).toBe(buttons[0]);
    harness.dispatchDocument('keydown', { key: 'End', preventDefault: vi.fn() });
    expect(harness.document.activeElement).toBe(buttons[2]);
    harness.dispatchDocument('keydown', {
      key: 'Enter',
      isComposing: true,
      preventDefault: vi.fn(),
    });
    expect(last).not.toHaveBeenCalled();
    harness.dispatchDocument('keydown', { key: 'Enter', preventDefault: vi.fn() });
    expect(last).toHaveBeenCalledTimes(1);
    expect(harness.document.activeElement).toBe(harness.priorFocus);
  });

  it('contains rejected async actions without logging raw error details', async () => {
    const harness = createHarness();
    harness.window.showContextMenu(
      { clientX: 20, clientY: 20 },
      [{
        label: 'Fail',
        onClick: () => Promise.reject(new Error('secret clipboard token')),
      }],
    );
    harness.menu()!.querySelectorAll('.context-menu-item')[0].dispatch('click', {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    await flushPromises();

    expect(harness.warn).toHaveBeenCalledWith('context menu action failed');
    expect(JSON.stringify(harness.warn.mock.calls)).not.toContain('secret clipboard token');
  });

  it('dismisses on scroll and restores focus to the prior control', () => {
    const harness = createHarness();
    harness.window.showContextMenu(
      { clientX: 20, clientY: 20 },
      [{ label: 'Copy', onClick: vi.fn() }],
    );
    expect(harness.document.activeElement).not.toBe(harness.priorFocus);

    harness.dispatchWindow('scroll');
    expect(harness.menu()).toBeNull();
    expect(harness.document.activeElement).toBe(harness.priorFocus);
  });

  it('keeps an anchored menu open while another pane scrolls and closes when its own pane scrolls', () => {
    const harness = createHarness();
    const canvas = harness.document.createElement('div');
    const anchor = canvas.appendChild(harness.document.createElement('button'));
    const chat = harness.document.createElement('div');
    harness.document.body.appendChild(canvas);
    harness.document.body.appendChild(chat);
    harness.window.showContextMenu(
      { clientX: 20, clientY: 20 },
      [{ label: 'Upload footage', onClick: vi.fn() }],
      { scrollAnchor: anchor },
    );

    harness.dispatchWindow('scroll', { target: chat });
    expect(harness.menu()).not.toBeNull();

    harness.dispatchWindow('scroll', { target: canvas });
    expect(harness.menu()).toBeNull();
    expect(harness.document.activeElement).toBe(harness.priorFocus);
  });
});
