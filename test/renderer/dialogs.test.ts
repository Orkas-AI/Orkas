import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

type Listener = (event?: any) => void;

class FakeClassList {
  constructor(private readonly element: FakeElement) {}

  add(...names: string[]): void {
    const values = new Set(this.element.className.split(/\s+/).filter(Boolean));
    names.forEach((name) => values.add(name));
    this.element.className = [...values].join(' ');
  }

  remove(...names: string[]): void {
    const rejected = new Set(names);
    this.element.className = this.element.className
      .split(/\s+/)
      .filter((name) => name && !rejected.has(name))
      .join(' ');
  }

  contains(name: string): boolean {
    return this.element.className.split(/\s+/).includes(name);
  }

  toggle(name: string, force: boolean): void {
    if (force) this.add(name);
    else this.remove(name);
  }
}

class FakeElement {
  disabled = false;
  hidden = false;
  textContent = '';
  className = '';
  id = '';
  value = '';
  dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Listener[]>();
  readonly classList = new FakeClassList(this);
  parent: FakeElement | null = null;
  selected = false;
  removed = false;
  private html = '';

  constructor(
    readonly tagName: string,
    private readonly ownerDocument: FakeDocument,
  ) {}

  set innerHTML(value: string) {
    this.html = value;
    this.children.length = 0;
    for (const match of value.matchAll(
      /<button class="([^"]*)" data-act="([^"]+)"(?: data-id="([^"]*)")?[^>]*>/g,
    )) {
      const button = new FakeElement('button', this.ownerDocument);
      button.className = match[1];
      button.dataset.act = match[2];
      if (match[3] !== undefined) button.dataset.id = match[3];
      button.disabled = match[0].includes(' disabled');
      this.appendChild(button);
    }
    if (value.includes('class="ui-dialog-input"')) {
      const input = new FakeElement('input', this.ownerDocument);
      input.className = 'ui-dialog-input';
      this.appendChild(input);
    }
    if (value.includes('class="ui-dialog-error"')) {
      const error = new FakeElement('div', this.ownerDocument);
      error.className = 'ui-dialog-error';
      error.hidden = true;
      this.appendChild(error);
    }
  }

  get innerHTML(): string {
    return this.html;
  }

  get childElementCount(): number {
    return this.children.length;
  }

  contains(target: FakeElement): boolean {
    return target === this || this.descendants().includes(target);
  }

  appendChild(child: FakeElement): FakeElement {
    child.parent = this;
    child.removed = false;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (this.parent) {
      const index = this.parent.children.indexOf(this);
      if (index >= 0) this.parent.children.splice(index, 1);
    }
    this.parent = null;
    this.removed = true;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void { this.attributes.delete(name); }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  click(): void {
    if (this.disabled) return;
    for (const listener of this.listeners.get('click') || []) listener({ target: this });
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  select(): void {
    this.selected = true;
  }

  closest(selector: string): FakeElement | null {
    if (
      ['button', 'input', 'textarea', 'select', 'a'].includes(this.tagName)
      && /button|input|textarea|select|a/.test(selector)
    ) return this;
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    if (selector === '.ui-dialog-error') {
      return this.descendants().find((element) => element.classList.contains('ui-dialog-error')) || null;
    }
    if (selector === '.ui-dialog-input') {
      return this.descendants().find((element) => element.classList.contains('ui-dialog-input')) || null;
    }
    const action = selector.match(/^\[data-act="([^"]+)"\]$/)?.[1];
    if (action) return this.descendants().find((element) => element.dataset.act === action) || null;
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector === 'button') return this.descendants().filter(element => element.tagName === 'button');
    if (selector === '[data-act="choice"]') {
      return this.descendants().filter((element) => element.dataset.act === 'choice');
    }
    return [];
  }

  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }
}

class FakeDocument {
  readonly body = new FakeElement('body', this);
  readonly listeners = new Map<string, Listener[]>();
  activeElement: FakeElement | null = null;

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(type, listeners.filter((candidate) => candidate !== listener));
  }

  contains(target: FakeElement): boolean {
    return target === this.body || this.body.descendants().includes(target);
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector === '.ui-dialog-overlay.open') {
      return this.body.descendants().filter((element) => (
        element.classList.contains('ui-dialog-overlay')
        && element.classList.contains('open')
      ));
    }
    return [];
  }

  dispatchKey(event: Record<string, unknown>): void {
    const enriched: any = {
      isComposing: false,
      keyCode: 0,
      preventDefault() {},
      ...event,
    };
    for (const listener of [...(this.listeners.get('keydown') || [])]) listener(enriched);
  }
}

function loadDialogs() {
  const source = fs.readFileSync(
    path.join(__dirname, '../../src/renderer/modules/dialogs.js'),
    'utf8',
  );
  const document = new FakeDocument();
  const timers: Array<() => void> = [];
  const nameLimitBindings: FakeElement[] = [];
  const context: any = {
    console,
    document,
    window: {
      bindNameLimitControl: (input: FakeElement) => nameLimitBindings.push(input),
    },
    t: (key: string) => ({
      'common.cancel': 'Cancel',
      'common.confirm': 'Confirm',
      'common.processing': 'Processing…',
    } as Record<string, string>)[key] || key,
    escapeHtml: (value: unknown) => String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;'),
    requestAnimationFrame: (callback: () => void) => callback(),
    setTimeout: (callback: () => void, delay = 0) => {
      if (delay === 0) callback();
      else timers.push(callback);
      return timers.length;
    },
    _document: document,
    _timers: timers,
    _nameLimitBindings: nameLimitBindings,
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'dialogs.js' });
  return context;
}

function overlays(ctx: any): FakeElement[] {
  return ctx._document.querySelectorAll('.ui-dialog-overlay.open');
}

describe('shared renderer dialogs', () => {
  it('restores an action revealed by its focusable parent without focusing disabled or detached actions', () => {
    const ctx = loadDialogs();
    const parent = ctx._document.createElement('div');
    parent.tabIndex = 0;
    const action = ctx._document.createElement('button');
    ctx._document.body.appendChild(parent);
    parent.appendChild(action);
    Object.defineProperty(action, 'parentElement', { value: { closest: () => parent } });
    action.focus = () => {
      if (ctx._document.activeElement === parent && !action.disabled) ctx._document.activeElement = action;
    };
    ctx._uiRestoreDialogFocus(action);
    expect(ctx._document.activeElement).toBe(action);
    const unrelated = ctx._document.createElement('button');
    ctx._document.body.appendChild(unrelated);
    unrelated.focus();
    action.disabled = true;
    ctx._uiRestoreDialogFocus(action);
    expect(ctx._document.activeElement).toBe(unrelated);
    action.disabled = false;
    action.remove();
    ctx._uiRestoreDialogFocus(action);
    expect(ctx._document.activeElement).toBe(unrelated);
  });

  it('keeps browser-opening confirmation busy, then allows retry on failure', async () => {
    const ctx = loadDialogs();
    let finish!: (value: boolean) => void;
    const open = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const result = ctx.uiConfirm({ message: 'Subscribe', onConfirm: open });
    const overlay = overlays(ctx)[0];
    const button = overlay.querySelector('[data-act="ok"]')!;
    button.click(); button.click();
    ctx._document.dispatchKey({ key: 'Escape' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(button.classList.contains('is-loading')).toBe(true);
    expect(overlays(ctx)).toEqual([overlay]);
    finish(false); await new Promise<void>(resolve => setImmediate(resolve));
    expect(button.disabled).toBe(false);
    expect(button.classList.contains('is-loading')).toBe(false);
    button.click(); finish(true);
    expect(await result).toBe(true);
    expect(overlays(ctx)).toHaveLength(0);
  });

  it('keeps an async danger action visible and prevents duplicate confirmation or dismissal until it succeeds', async () => {
    const ctx = loadDialogs();
    let complete!: () => void;
    const action = vi.fn(() => new Promise<void>((resolve) => { complete = resolve; }));
    const result = ctx.uiConfirmDanger({ title: 'End sharing', onConfirm: action, errorMessage: 'Please retry.' });
    const overlay = overlays(ctx)[0];
    const ok = overlay.querySelector('[data-act="ok"]')!;
    const cancel = overlay.querySelector('[data-act="cancel"]')!;
    ok.click();
    expect(ok.textContent).toBe('Processing…');
    expect(ok.classList.contains('is-loading')).toBe(true);
    expect(ok.attributes.get('aria-busy')).toBe('true');
    expect(cancel.disabled).toBe(true);
    ok.click();
    cancel.click();
    ctx._document.dispatchKey({ key: 'Escape' });
    expect(action).toHaveBeenCalledTimes(1);
    expect(overlays(ctx)).toHaveLength(1);
    complete();
    await expect(result).resolves.toBe(true);
    expect(overlays(ctx)).toHaveLength(0);
  });

  it.each(['retry', 'cancel'])('keeps a failed danger action in the same dialog and allows %s', async (recovery) => {
    const ctx = loadDialogs();
    const action = vi.fn().mockRejectedValueOnce(new Error('private transport details')).mockResolvedValueOnce(undefined);
    const result = ctx.uiConfirmDanger({ dangerLabel: 'End sharing', onConfirm: action, errorMessage: 'Could not end sharing. Please retry.' });
    const overlay = overlays(ctx)[0];
    const ok = overlay.querySelector('[data-act="ok"]')!;
    ok.click();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(overlays(ctx)).toEqual([overlay]);
    const error = overlay.querySelector('.ui-dialog-error')!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe('Could not end sharing. Please retry.');
    expect(ok.textContent).toBe('End sharing');
    expect(ok.disabled).toBe(false);
    expect(ok.classList.contains('is-loading')).toBe(false);
    if (recovery === 'retry') ok.click();
    else overlay.querySelector('[data-act="cancel"]')!.click();
    await expect(result).resolves.toBe(recovery === 'retry');
    expect(action).toHaveBeenCalledTimes(recovery === 'retry' ? 2 : 1);
  });

  it('lets a user select and deselect multiple choices, committing only on explicit confirmation', async () => {
    const ctx = loadDialogs();
    const result = ctx.uiChoice({ title: 'Checks', multiple: true, choices: [{ id: 'unit', label: 'Unit' }, { id: 'integration', label: 'Integration' }] });
    const overlay = overlays(ctx)[0];
    const confirm = overlay.querySelector('[data-act="confirm"]')!;
    const choices = overlay.querySelectorAll('[data-act="choice"]');
    expect(confirm.disabled).toBe(true);
    choices[0].click();
    choices[1].click();
    choices[0].click();
    expect(overlays(ctx)).toHaveLength(1);
    expect(choices[0].attributes.get('aria-pressed')).toBe('false');
    expect(choices[1].attributes.get('aria-pressed')).toBe('true');
    confirm.click();
    expect(await result).toEqual(['integration']);
  });
  it('groups a question dialog\'s choices above the action row and keeps confirm choices beside cancel', async () => {
    // A CLI question sends prose options. On the action row (one non-wrapping
    // line) more than a few of them collapse to their min-width and the labels
    // wrap into columns, which is what the 2026-09-09 report showed. The
    // grouped layout is the one the composer-dock question card already uses.
    const ctx = loadDialogs();
    const question = ctx.uiChoice({
      title: 'Needs your input',
      message: 'Which remote branch should this land on?',
      choiceLayout: 'group',
      choices: [
        { id: 'option-0', label: 'Create origin/release_2.0.0' },
        { id: 'option-1', label: 'Advance origin/release_1.7.0' },
        { id: 'other', label: 'Other' },
      ],
    });
    const grouped = overlays(ctx)[0];
    const groupedHtml = grouped.innerHTML;
    expect(groupedHtml).toContain('<div class="ui-dialog-choices"');
    expect(groupedHtml.indexOf('data-act="choice"'))
      .toBeGreaterThan(groupedHtml.indexOf('ui-dialog-choices'));
    expect(groupedHtml.indexOf('data-act="choice"'))
      .toBeLessThan(groupedHtml.indexOf('modal-actions'));
    expect(groupedHtml.lastIndexOf('data-act="choice"'))
      .toBeLessThan(groupedHtml.indexOf('modal-actions'));
    // The group is still the same clickable contract.
    grouped.querySelectorAll('[data-act="choice"]')[1].click();
    expect(await question).toBe('option-1');

    // A two-button confirm keeps its choices on the action row beside cancel.
    const confirmChoice = ctx.uiChoice({
      message: 'Disable cloud sync?',
      choices: [{ id: 'keep', label: 'Keep the cloud copy', style: 'primary' }],
    });
    const rowed = overlays(ctx)[0];
    expect(rowed.innerHTML).not.toContain('ui-dialog-choices');
    expect(rowed.innerHTML.indexOf('data-act="choice"'))
      .toBeGreaterThan(rowed.innerHTML.indexOf('modal-actions'));
    rowed.querySelector('[data-act="choice"]')!.click();
    expect(await confirmChoice).toBe('keep');
  });

  it('keeps cancel keyboard intent, exposes an accessible name, escapes text, and restores focus', async () => {
    const ctx = loadDialogs();
    const background = ctx._document.createElement('button');
    ctx._document.body.appendChild(background);
    background.focus();

    const result = ctx.uiConfirm({
      message: '<img src=x onerror=steal()>\\nDelete the item?',
      okLabel: 'Delete',
      cancelLabel: 'Keep',
    });
    const overlay = overlays(ctx)[0];
    const ok = overlay.querySelector('[data-act="ok"]')!;
    const cancel = overlay.querySelector('[data-act="cancel"]')!;

    expect(overlay.innerHTML).not.toContain('<img src=x');
    expect(overlay.innerHTML).toContain('&lt;img src=x onerror=steal()&gt;');
    const messageId = overlay.innerHTML.match(/id="(ui-dialog-\d+-message)"/)?.[1];
    expect(messageId).toBeTruthy();
    expect(overlay.innerHTML).toContain(`aria-labelledby="${messageId}"`);
    expect(ctx._document.activeElement).toBe(ok);

    cancel.focus();
    ctx._document.dispatchKey({ key: 'Enter', keyCode: 13, target: cancel });
    if (ctx._document.contains(overlay)) cancel.click();

    await expect(result).resolves.toBe(false);
    expect(ctx._document.activeElement).toBe(background);
  });

  // The shared task join notice offers Got it beside View task (requester, 2026-12-14).
  it('runs a header dialog\'s second footer action with the shared busy state and reports which action finished', async () => {
    const ctx = loadDialogs();
    ctx.uiIconHtml = () => '';
    let settle!: (value: boolean) => void;
    const acknowledge = vi.fn(() => new Promise<boolean>(resolve => { settle = resolve; }));
    const viewed = ctx.uiConfirm({ headerTitle: 'Joined task', message: 'Lin added you to the task "Quotes" in Launch',
      okLabel: 'View task', secondaryLabel: 'Got it', onSecondary: acknowledge });
    let overlay = overlays(ctx)[0];
    // Header Close, then the secondary action before the primary one; no footer Cancel.
    expect(overlay.querySelectorAll('button').map(button => [button.dataset.act, button.className]))
      .toEqual([['cancel', 'modal-close-btn'], ['secondary', 'btn'], ['ok', 'btn btn-primary']]);
    expect(overlay.innerHTML).toMatch(/data-act="secondary">Got it<\/button>\s*<button class="btn btn-primary" data-act="ok">View task</);
    expect(ctx._document.activeElement).toBe(overlay.querySelector('[data-act="cancel"]'));
    const ok = overlay.querySelector('[data-act="ok"]')!;
    ok.click();
    await expect(viewed).resolves.toBe(true);
    expect(acknowledge).not.toHaveBeenCalled();

    const acknowledged = ctx.uiConfirm({ headerTitle: 'Joined task', message: 'Lin added you',
      okLabel: 'View task', secondaryLabel: 'Got it', onSecondary: acknowledge });
    overlay = overlays(ctx)[0];
    const secondary = overlay.querySelector('[data-act="secondary"]')!;
    const close = overlay.querySelector('[data-act="cancel"]')!;
    secondary.click(); secondary.click();
    ctx._document.dispatchKey({ key: 'Escape' });
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(overlay.querySelectorAll('button').every(button => button.disabled)).toBe(true);
    expect(secondary.classList.contains('is-loading')).toBe(true);
    expect(overlay.querySelector('[data-act="ok"]')!.classList.contains('is-loading')).toBe(false);
    // A failed acknowledgement keeps the notice open for another try.
    settle(false); await new Promise<void>(resolve => setImmediate(resolve));
    expect(ctx._document.contains(overlay)).toBe(true);
    expect(overlay.querySelectorAll('button').some(button => button.disabled)).toBe(false);
    expect(secondary.classList.contains('is-loading')).toBe(false);
    expect(ctx._document.activeElement).toBe(secondary);
    secondary.click(); settle(true);
    await expect(acknowledged).resolves.toBe('secondary');
    expect(overlays(ctx)).toHaveLength(0);
    expect(close.disabled).toBe(false);

    const closed = ctx.uiConfirm({ headerTitle: 'Joined task', message: 'Lin added you',
      okLabel: 'View task', secondaryLabel: 'Got it', onSecondary: acknowledge });
    overlays(ctx)[0].querySelector('[data-act="cancel"]')!.click();
    await expect(closed).resolves.toBe(false);
    expect(acknowledge).toHaveBeenCalledTimes(2);
  });

  it('announces alerts as named alert dialogs and settles from the only action', async () => {
    const ctx = loadDialogs();
    const result = ctx.uiAlert('Could not save the file');
    const overlay = overlays(ctx)[0];

    expect(overlay.innerHTML).toContain('role="alertdialog"');
    expect(overlay.innerHTML).toMatch(
      /aria-labelledby="(ui-dialog-\d+-message)"[\s\S]*id="\1">Could not save the file/,
    );
    expect(overlay.querySelector('[data-act="cancel"]')).toBeNull();
    overlay.querySelector('[data-act="ok"]')!.click();

    await expect(result).resolves.toBeUndefined();
  });

  it('allows only the topmost concurrent dialog to consume Escape', async () => {
    const ctx = loadDialogs();
    let firstResult: boolean | undefined;
    let secondResult: boolean | undefined;
    const first = ctx.uiConfirm('First decision').then((value: boolean) => { firstResult = value; });
    const second = ctx.uiConfirm('Second decision').then((value: boolean) => { secondResult = value; });

    expect(overlays(ctx)).toHaveLength(2);
    ctx._document.dispatchKey({ key: 'Escape', keyCode: 27, target: ctx._document.activeElement });
    await Promise.resolve();

    expect(secondResult).toBe(false);
    expect(firstResult).toBeUndefined();
    expect(overlays(ctx)).toHaveLength(1);

    ctx._document.dispatchKey({ key: 'Escape', keyCode: 27, target: ctx._document.activeElement });
    await Promise.all([first, second]);
    expect(firstResult).toBe(false);
    expect(overlays(ctx)).toHaveLength(0);
  });

  it('removes externally cancelled confirm and choice dialogs without user input', async () => {
    const ctx = loadDialogs();
    const confirmController = new AbortController();
    const confirm = ctx.uiConfirm({
      message: 'Stale confirmation',
      signal: confirmController.signal,
    });
    expect(overlays(ctx)).toHaveLength(1);

    confirmController.abort();
    await expect(confirm).resolves.toBe(false);
    expect(overlays(ctx)).toHaveLength(0);

    const choiceController = new AbortController();
    const choice = ctx.uiChoice({
      message: 'Stale choice',
      choices: [{ id: 'allow', label: 'Allow' }],
      signal: choiceController.signal,
    });
    expect(overlays(ctx)).toHaveLength(1);

    choiceController.abort();
    await expect(choice).resolves.toBeNull();
    expect(overlays(ctx)).toHaveLength(0);
  });

  it('keeps IME composition inside an accessible prompt and returns the final input value', async () => {
    const ctx = loadDialogs();
    let settled = false;
    const result = ctx.uiPrompt('Rename this item', 'draft', { nameLimit: true })
      .then((value: string | null) => {
        settled = true;
        return value;
      });
    const overlay = overlays(ctx)[0];
    const input = overlay.querySelector('.ui-dialog-input')!;

    expect(overlay.innerHTML).toMatch(/aria-labelledby="ui-dialog-\d+-message"/);
    expect(overlay.innerHTML).toMatch(/class="ui-dialog-input"[^>]+aria-labelledby="ui-dialog-\d+-message"/);
    expect(input.value).toBe('draft');
    expect(input.selected).toBe(true);
    expect(ctx._nameLimitBindings).toEqual([input]);

    input.value = '最终名称';
    ctx._document.dispatchKey({
      key: 'Enter',
      keyCode: 229,
      isComposing: true,
      target: input,
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    ctx._document.dispatchKey({ key: 'Enter', keyCode: 13, target: input });
    await expect(result).resolves.toBe('最终名称');
  });

  it('supports secret prompts and removes them when the native request is cancelled', async () => {
    const ctx = loadDialogs();
    const controller = new AbortController();
    const result = ctx.uiPrompt('Enter token', '', {
      signal: controller.signal,
      secret: true,
    });
    const overlay = overlays(ctx)[0];

    expect(overlay.innerHTML).toContain('type="password"');
    controller.abort();
    await expect(result).resolves.toBeNull();
    expect(overlays(ctx)).toHaveLength(0);
  });

  it('requires an explicit danger or choice button and returns its stable value', async () => {
    const ctx = loadDialogs();
    const dangerResult = ctx.uiConfirmDanger({
      title: 'Delete permanently?',
      message: 'This cannot be undone.',
      dangerLabel: 'Delete',
    });
    let overlay = overlays(ctx)[0];
    const danger = overlay.querySelector('[data-act="ok"]')!;
    expect(ctx._document.activeElement).toBe(overlay.querySelector('[data-act="cancel"]'));
    ctx._document.dispatchKey({ key: 'Enter', keyCode: 13, target: overlay });
    expect(ctx._document.contains(overlay)).toBe(true);
    danger.click();
    await expect(dangerResult).resolves.toBe(true);

    const choiceResult = ctx.uiChoice({
      title: 'Keep data?',
      message: 'Choose one path.',
      choices: [
        { id: 'local', label: 'Keep locally' },
        { id: 'purge', label: 'Delete <everywhere>', style: 'danger' },
      ],
    });
    overlay = overlays(ctx)[0];
    expect(overlay.innerHTML).toContain('Delete &lt;everywhere&gt;');
    const choices = overlay.querySelectorAll('[data-act="choice"]');
    choices.find((choice) => choice.dataset.id === 'purge')!.click();
    await expect(choiceResult).resolves.toBe('purge');
  });

  it('keeps choices open with visible failure feedback and prevents duplicate saves until retry succeeds', async () => {
    const ctx = loadDialogs();
    let complete!: (value: string | null) => void;
    const save = vi.fn().mockImplementationOnce(() => new Promise(resolve => { complete = resolve; })).mockResolvedValueOnce(null);
    const result = ctx.uiChoice({ choices: [{ id: 'background', label: 'Run in background' }], onChoice: save });
    const overlay = overlays(ctx)[0];
    const choice = overlay.querySelectorAll('[data-act="choice"]')[0];
    choice.click(); choice.click();
    ctx._document.dispatchKey({ key: 'Escape' });
    expect(save).toHaveBeenCalledOnce(); expect(ctx._document.contains(overlay)).toBe(true);
    complete('Could not save settings. Please try again.');
    await vi.waitFor(() => expect(overlay.querySelector('.ui-dialog-error')!.hidden).toBe(false));
    expect(overlay.querySelector('.ui-dialog-error')!.textContent).toContain('Could not save');
    expect(ctx._document.contains(overlay)).toBe(true);
    choice.click(); await expect(result).resolves.toBe('background');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('renders bounded, dismissible, non-HTML toasts and ignores empty messages', () => {
    const ctx = loadDialogs();

    expect(ctx.uiToast('   ')).toBeNull();
    const control = ctx.uiToast('<script>steal()</script>', {
      variant: 'not-a-variant',
      timeoutMs: 99_999,
    });
    const host = ctx._document.body.children.find(
      (element: FakeElement) => element.classList.contains('ui-toast-host'),
    )!;
    const toast = host.children[0];

    expect(control.id).toBe(toast.id);
    expect(toast.className).toContain('is-info');
    expect(toast.attributes.get('role')).toBe('status');
    expect(toast.innerHTML).toContain('&lt;script&gt;steal()&lt;/script&gt;');
    expect(toast.innerHTML).not.toContain('<script>steal()</script>');

    control.close();
    control.close();
    expect(toast.classList.contains('is-leaving')).toBe(true);
    for (const timer of ctx._timers.splice(0)) timer();
    expect(ctx._document.contains(toast)).toBe(false);
  });
});
