import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { composerAccessorSource } from './composer-test-source';

// jsdom/happy-dom aren't installed. The permission dialog is a template string
// driven through querySelector / click / keydown, so this fake DOM parses that
// template into elements with exactly the API bash_permission.js uses and fails
// closed on any selector it does not know. The simulated user then presses
// buttons that were actually rendered: a choice the real markup does not offer
// cannot be "returned".

const VOID_TAGS = new Set(['br', 'input']);

function unescapeHtml(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

class FakeElement {
  attrs: Record<string, string> = {};
  classes = new Set<string>();
  dataset: Record<string, string> = {};
  children: Array<FakeElement | string> = [];
  parent: FakeElement | null = null;
  hidden = false;
  style: Record<string, string> = {};
  offsetHeight = 0;
  private listeners = new Map<string, Array<(event: any) => void>>();

  constructor(readonly tag: string, private readonly doc: FakeDocument) {}

  get className(): string { return [...this.classes].join(' '); }
  set className(value: string) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }

  set innerHTML(html: string) {
    this.children = [];
    let current: FakeElement = this;
    let last = 0;
    for (const match of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g)) {
      const text = html.slice(last, match.index);
      if (text) current.children.push(unescapeHtml(text));
      last = match.index + match[0].length;
      const [, closing, tag, rawAttrs, selfClosing] = match;
      if (closing) {
        if (current === this || current.tag !== tag) throw new Error(`unbalanced </${tag}> in dialog markup`);
        current = current.parent as FakeElement;
        continue;
      }
      const element = new FakeElement(tag, this.doc);
      for (const attr of rawAttrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) element.setAttribute(attr[1], attr[2] ?? '');
      element.parent = current;
      current.children.push(element);
      if (!selfClosing && !VOID_TAGS.has(tag)) current = element;
    }
    if (current !== this) throw new Error(`unclosed <${current.tag}> in dialog markup`);
  }

  get textContent(): string {
    return this.children
      .map((child) => (typeof child === 'string' ? child : child.tag === 'br' ? '\n' : child.textContent))
      .join('');
  }
  set textContent(value: string) { this.children = [String(value)]; }

  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
    if (name === 'class') this.className = value;
    else if (name === 'hidden') this.hidden = true;
    else if (name.startsWith('data-')) {
      this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())] = value;
    }
  }
  getAttribute(name: string): string | null { return name in this.attrs ? this.attrs[name] : null; }

  classList = {
    contains: (name: string) => this.classes.has(name),
    add: (name: string) => { this.classes.add(name); },
    remove: (name: string) => { this.classes.delete(name); },
    toggle: (name: string, force?: boolean) => {
      const on = force === undefined ? !this.classes.has(name) : force;
      if (on) this.classes.add(name); else this.classes.delete(name);
      return on;
    },
  };

  *descendants(): Generator<FakeElement> {
    for (const child of this.children) {
      if (typeof child === 'string') continue;
      yield child;
      yield* child.descendants();
    }
  }
  matches(selector: string): boolean {
    const byClass = /^\.([\w-]+)$/.exec(selector);
    if (byClass) return this.classes.has(byClass[1]);
    const byAttr = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector);
    if (byAttr) return this.attrs[byAttr[1]] === byAttr[2];
    throw new Error(`fake DOM does not support selector ${selector}`);
  }
  querySelectorAll(selector: string): FakeElement[] { return [...this.descendants()].filter((el) => el.matches(selector)); }
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
  contains(node: FakeElement): boolean { return node === this || [...this.descendants()].includes(node); }

  appendChild(child: FakeElement): FakeElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }

  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== listener));
  }
  click() {
    const event = { target: this, preventDefault() {}, stopPropagation() {} };
    // Capture-phase document listeners run before the target's own.
    this.doc.dispatch('click', event);
    for (const listener of [...(this.listeners.get('click') ?? [])]) listener(event);
  }
  focus() {}
  getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; }
}

class FakeDocument {
  readonly body: FakeElement;
  visibilityState?: string;
  hasFocus?: () => boolean;
  private listeners = new Map<string, Array<(event: any) => void>>();
  private brokenDialogs: number;

  constructor(onPresented: (overlay: FakeElement) => void, options: HarnessOptions) {
    this.body = new FakeElement('body', this);
    this.body.appendChild = (child: FakeElement) => {
      FakeElement.prototype.appendChild.call(this.body, child);
      onPresented(child);
      return child;
    };
    this.brokenDialogs = options.brokenDialogs ?? 0;
    if (options.visibility) {
      const { state, focused } = options.visibility;
      this.visibilityState = state;
      this.hasFocus = () => focused === true;
    }
  }
  createElement(tag: string): FakeElement {
    if (this.brokenDialogs > 0) {
      this.brokenDialogs -= 1;
      throw new Error('/private/dialog-failure');
    }
    return new FakeElement(tag, this);
  }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== listener));
  }
  dispatch(type: string, event: any) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

// What a test can observe about a presented dialog, read back from the
// rendered markup at the moment it is attached to the document.
interface DialogView {
  title: string;
  context: string;
  message: string;
  summary: string;
  currentMode: string;
  modeLabel: string;
  modes: Array<{ mode: string; label: string; desc: string }>;
  modeHint: string;
  showModeControl: boolean;
  allowRun: boolean;
  choices: string[];
  /** The highlighted choice, which also receives initial focus. */
  primary: string;
  choiceLabels: Record<string, string>;
}

function dialogView(overlay: FakeElement): DialogView {
  const text = (selector: string) => overlay.querySelector(selector)?.textContent ?? '';
  const options = overlay.querySelectorAll('.bash-permission-mode-option');
  const choiceButtons = overlay.querySelectorAll('[data-act="choice"]');
  const choices = choiceButtons.map((button) => button.dataset.id);
  return {
    title: text('.ui-dialog-title'),
    context: text('.ui-dialog-context'),
    message: text('.bash-permission-message'),
    summary: (overlay.querySelector('.bash-permission-message')?.children ?? [])
      .filter((child) => typeof child === 'string' || child.tag !== 'details')
      .map((child) => typeof child === 'string' ? child : child.tag === 'br' ? '\n' : child.textContent).join(''),
    currentMode: options.find((option) => option.attrs['aria-selected'] === 'true')?.dataset.mode ?? '',
    modeLabel: text('.bash-permission-mode-trigger-label'),
    modes: options.map((option) => ({
      mode: option.dataset.mode,
      label: option.querySelector('.bash-permission-mode-label')?.textContent ?? '',
      desc: option.querySelector('.bash-permission-mode-desc')?.textContent ?? '',
    })),
    modeHint: text('.bash-permission-mode-hint'),
    showModeControl: overlay.querySelector('.bash-permission-mode-control') !== null,
    allowRun: choices.includes('allow_run'),
    choices,
    primary: choiceButtons.find((button) => button.classes.has('btn-primary'))?.dataset.id ?? '',
    choiceLabels: Object.fromEntries(choiceButtons.map((button) => [button.dataset.id, button.textContent])),
  };
}

type Choice = 'allow_once' | 'allow_run' | 'deny';
// What the simulated user does once the dialog is on screen: pick a permission
// level from the real menu when it differs from the current one, then press a
// rendered button. 'pending' leaves the dialog open for cancellation cases.
type UserAction = 'pending' | Choice | { choice: Choice; mode?: string };

interface HarnessOptions {
  preview?: boolean;
  locale?: 'zh' | 'en' | 'ja' | 'pt';
  visibility?: { state: 'visible' | 'hidden'; focused?: boolean };
  // Dialogs whose `document.createElement` throws before elements work again
  // (the broken-dialog negative control).
  brokenDialogs?: number;
  // Load the real process-rail wording (conversation.js), as index.html does.
  processRail?: boolean;
}

function actOnDialog(overlay: FakeElement, user: UserAction) {
  if (user === 'pending') return;
  const action = typeof user === 'string' ? { choice: user } : user;
  if (action.mode && dialogView(overlay).currentMode !== action.mode) {
    const trigger = overlay.querySelector('.bash-permission-mode-trigger');
    const menu = overlay.querySelector('.bash-permission-mode-menu');
    if (!trigger || !menu) throw new Error('permission level control is not rendered');
    trigger.click();
    if (menu.hidden) throw new Error('permission level menu did not open');
    const option = overlay.querySelectorAll('.bash-permission-mode-option').find((item) => item.dataset.mode === action.mode);
    if (!option) throw new Error(`permission level ${action.mode} is not offered`);
    option.click();
    if (!menu.hidden) throw new Error('permission level menu did not close');
  }
  const button = action.choice === 'deny'
    ? overlay.querySelector('[data-act="cancel"]')
    : overlay.querySelector(`[data-id="${action.choice}"]`);
  if (!button) throw new Error(`choice ${action.choice} is not offered`);
  button.click();
}

function loadHarness(
  user: UserAction,
  invokeImpl?: (channel: string, payload: any) => Promise<any>,
  options: HarnessOptions = {},
) {
  const localeStrings: Record<string, string> | undefined = options.locale
    ? JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/renderer/locales', `${options.locale}.json`), 'utf8'))
    : undefined;
  let pushHandler: ((info: any) => void) | null = null;
  let cancelHandler: ((info: any) => void) | null = null;
  let localAgentPushHandler: ((info: any) => void) | null = null;
  let localAgentCancelHandler: ((info: any) => void) | null = null;
  const pushHandlers = new Map<string, (info: any) => void>();
  const dialogs: DialogView[] = [];
  const invokeCalls: Array<{ channel: string; payload: any }> = [];
  const warn = vi.fn();
  const document = new FakeDocument((overlay) => {
    dialogs.push(dialogView(overlay));
    // Listeners are wired synchronously after the overlay is attached; the
    // user acts on the next microtask, once the dialog is fully interactive.
    queueMicrotask(() => actOnDialog(overlay, user));
  }, options);

  const context: any = {
    console,
    setTimeout,
    clearTimeout,
    performance,
    Promise,
    String,
    Array,
    document,
    conversations: ['c1', 'task', 'task-1', 'private-conversation-identifier'].map(conversation_id => ({ conversation_id, title: `Title for ${conversation_id}` })),
    escapeHtml: (value: unknown) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'),
    createLogger: () => ({ warn, info() {}, error() {} }),
    t: (key: string, vars?: Record<string, unknown>) => {
      const dict: Record<string, string> = {
        'bash.permission.title': 'Run this command?',
        'bash.permission.message': '{agent} wants {reasons}:',
        'bash.permission.unresolved_paths': 'uses file paths that cannot be determined before execution',
        'bash.permission.action_title': 'Allow this sensitive action?',
        'bash.permission.action_message': '{agent} wants {operation}, which {reasons}:',
        'bash.permission.action_fallback': 'local action',
        'web_assist.action_confirm.title': 'Allow this action on the page?',
        'web_assist.action_confirm.high_impact_message':
          'The Agent wants to activate a control that sends, publishes or authorizes something.',
        'web_assist.action_confirm.page': 'Page',
        'web_assist.action_confirm.site': 'Site',
        'web_assist.action_confirm.control': 'Control',
        'web_assist.action_confirm.note': 'Approving covers this control on this site in this browser tab.',
        'bash.permission.mode_title': 'Permission level',
        'bash.permission.mode_hint': 'You can change this in Settings - General - Local operation permissions.',
        'bash.permission.allow_once': 'Allow once',
        'bash.permission.allow_run': 'Allow for this task',
        'bash.permission.deny': "Don't run",
        'bash.permission.agent_fallback': 'The assistant',
        'chat.from_commander': 'Commander',
        'bash.permission.reason.network_egress': 'network',
        'bash.permission.reason.destructive': 'deletes files',
        'bash.permission.irreversible.recursive_delete': 'delete a whole directory',
        'bash.permission.irreversible.untargeted_process_kill': 'end every matching process',
        'bash.permission.irreversible_note': 'This step cannot be undone: {actions}.',
        'bash.permission.irreversible_auto_note': 'Your permission level is {mode}, so other sensitive actions no longer ask. This one still does because it cannot be undone: {actions}.',
        'bash.permission.reason.system_package_change': 'changes system packages',
        'bash.permission.reason.external_mutation': 'changes an external system',
        'bash.permission.external_operations': 'Detected:\n{operations}',
        'bash.permission.external_kind.service_change': 'Service change',
        'bash.permission.reason_sep': ', ',
        'settings.localexec.mode.workspace_approval': 'Cautious',
        'settings.localexec.mode.workspace_approval_desc': 'Workspace files only, confirm sensitive actions',
        'settings.localexec.mode.all_files_approval': 'Standard',
        'settings.localexec.mode.all_files_approval_desc': 'All files, confirm sensitive actions',
        'settings.localexec.mode.all_files_auto': 'Trusted',
        'settings.localexec.mode.all_files_auto_desc': 'All files, no sensitive confirmations',
        'agents.cli_permission_prompt_title': 'Request execution permission',
        'agents.cli_permission_task': 'Task: {title}',
        'agents.cli_permission_requested': 'Permission: {permission}',
        'agents.cli_permission_action_fallback': 'an external CLI tool',
        'agents.cli_permission': 'Permission level',
        'agents.cli_permission_inherit': 'Use CLI default',
        'agents.cli_permission_inherit_desc': 'Follow the {cli} CLI settings',
        'agents.cli_permission_ask': 'Ask for permission',
        'agents.cli_permission_ask_desc': 'Confirm in Orkas',
        'agents.cli_permission_full_access': 'Full access',
        'agents.cli_permission_full_access_desc': 'Automatically approve requests',
        'agents.cli_permission_mode_hint': 'Change this in AI Team > {agent} > Runtime settings > Permission level.',
      };
      let text = (localeStrings ? localeStrings[key] : dict[key]) || key;
      for (const [k, v] of Object.entries(vars || {})) {
        text = text.replace(new RegExp('\\{' + k + '\\}', 'g'), String(v));
      }
      return text;
    },
    window: {
      location: { pathname: options.preview ? '/preview.html' : '/index.html' },
      addEventListener() {},
      removeEventListener() {},
      orkas: {
        invoke: vi.fn(async (channel: string, payload: any) => {
          invokeCalls.push({ channel, payload });
          if (invokeImpl) return invokeImpl(channel, payload);
          if (channel === 'permissions.getLocalExec') return { ok: true, mode: 'all_files_approval' };
          if (channel === 'permissions.setLocalExecMode') return { ok: true, mode: payload.mode };
          return { handled: true };
        }),
        onPushEvent: vi.fn((name: string, cb: (info: any) => void) => {
          pushHandlers.set(name, cb);
          if (name === 'bash:permission') pushHandler = cb;
          if (name === 'bash:permission_cancelled') cancelHandler = cb;
          if (name === 'local-agent:permission') localAgentPushHandler = cb;
          if (name === 'local-agent:permission_cancelled') localAgentCancelHandler = cb;
        }),
      },
    },
  };
  context.window.window = context.window;
  vm.createContext(context);
  if (options.processRail) {
    // conversation.js defers its page wiring while the document is loading;
    // only its pure process-rail helpers are used here.
    context.document = { readyState: 'loading', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null };
    vm.runInContext(composerAccessorSource, context);
    for (const module of ['strip-structural-blocks.js', 'conversation.js']) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, '../../src/renderer/modules', module), 'utf8'), context, { filename: module });
    }
    context.document = document;
  }
  for (const module of ['dialogs.js', 'dropdown-placement.js', ...(options.preview ? [] : ['connectors.js']), 'connector-action-dialog.js', 'bash_permission.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../src/renderer/modules', module), 'utf8'), context, { filename: module });
  }
  if (!options.preview && !pushHandler) throw new Error('bash:permission handler was not registered');
  if (!options.preview && !cancelHandler) throw new Error('bash:permission_cancelled handler was not registered');

  if (!options.preview && !localAgentPushHandler) throw new Error('local-agent:permission handler was not registered');
  if (!options.preview && !localAgentCancelHandler) throw new Error('local-agent:permission_cancelled handler was not registered');

  return {
    context,
    document,
    pushHandler,
    cancelHandler,
    localAgentPushHandler,
    localAgentCancelHandler,
    emitPush: (name: string, info: any) => pushHandlers.get(name)?.(info),
    keydown: (init: Record<string, unknown>) => document.dispatch('keydown', { preventDefault() {}, ...init }),
    openDialogs: () => document.body.querySelectorAll('[role="dialog"]').length,
    dialogs,
    invokeCalls,
    warn,
  };
}

async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

describe('connector actions share local operation permissions', () => {
  const action = {
    request_id: 'connector-request', cid: 'task-1', connector_id: 'feishu', can_allow_run: true,
    allow_trusted_auto_approval: true,
    display_name: 'Feishu', account_label: 'Work account', tool_name: 'execute_high_impact',
    action_name: 'im.+messages-send',
    risk: 'H', sensitive_operation: 'external_action',
    arguments_preview: '{"action":"im.+messages-send","text":"private-message"}',
  };

  it.each([
    { locale: 'zh', risk: 'H', connector: '连接器', operation: '操作', title: '允许这项敏感操作吗？' },
    { locale: 'en', risk: 'D', connector: 'Connector', operation: 'Action', title: 'Allow this sensitive action?' },
    { locale: 'ja', risk: 'H', connector: 'コネクター', operation: '操作', title: 'この機密操作を許可しますか？' },
    { locale: 'pt', risk: 'D', connector: 'Conector', operation: 'Ação', title: 'Permitir esta ação sensível?' },
  ] as const)('shows a localized action and account summary with collapsed details in $locale ($risk)', async ({ locale, risk, connector, operation, title }) => {
    const h = loadHarness('pending', undefined, { locale });
    h.emitPush('connectors:action-confirm', { ...action, risk, arguments_preview: '<img src=x onerror=alert(1)>' });
    await flush();
    expect(h.dialogs[0].title).toBe(title);
    const table = JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/renderer/locales', `${locale}.json`), 'utf8'));
    expect(h.dialogs[0].summary).toContain(`${connector}: Feishu\n${table['connectors.action_confirm.account']}: Work account\n${operation}: im.+messages-send`);
    expect(h.dialogs[0].summary).toContain(table['bash.permission.grant_scope']);
    expect(h.document.body.textContent).not.toMatch(/connectors\.action_confirm\.|bash\.permission\./);
    const details = h.document.body.querySelector('.bash-permission-details')!;
    expect(details.tag).toBe('details');
    expect(details.getAttribute('open')).toBeNull();
    expect(details.children.filter((child) => typeof child !== 'string' && child.tag === 'pre')
      .map((child) => (child as FakeElement).textContent)).toEqual(['<img src=x onerror=alert(1)>']);
    expect(details.textContent).toContain('<img src=x onerror=alert(1)>');
    expect([...details.descendants()].some((node) => node.tag === 'img')).toBe(false);
    h.emitPush('connectors:action-confirm-cancelled', { request_ids: [action.request_id] });
    await flush();
  });

  it('keeps a legacy request actionable without guessing from its parameter preview or offering task approval', async () => {
    const h = loadHarness('pending', undefined, { locale: 'zh' });
    h.emitPush('connectors:action-confirm', {
      ...action, action_name: undefined, can_allow_run: undefined, account_label: '', sensitive_operation: 'unknown_type',
    });
    await flush();
    expect(h.dialogs[0].summary).toBe('连接器: Feishu\n操作: execute_high_impact');
    expect(h.dialogs[0].choices).toEqual(['allow_once']);
    expect(h.dialogs[0].message).not.toContain('本次任务内允许');
    expect(h.dialogs[0].message).not.toContain('当前已连接账号');
    expect(h.dialogs[0].message).not.toContain('unknown_type');
    h.document.body.querySelector('[data-id="allow_once"]')!.click();
    await flush();
    expect(h.invokeCalls).toContainEqual({
      channel: 'connectors.action_confirm_response', payload: { request_id: action.request_id, approved: true },
    });
    expect(h.openDialogs()).toBe(0);
  });

  it('renders connector and operation markup as literal text', async () => {
    const h = loadHarness('pending');
    const markup = '<img src=x onerror=alert(1)>';
    h.emitPush('connectors:action-confirm', { ...action, connector_id: 'custom-markup', display_name: markup, action_name: markup });
    await flush();
    expect(h.dialogs[0].summary).toContain(markup);
    expect([...h.document.body.descendants()].some((node) => node.tag === 'img')).toBe(false);
    h.document.body.querySelector('[data-act="cancel"]')!.click();
    await flush();
    expect(h.invokeCalls).toContainEqual({
      channel: 'connectors.action_confirm_response', payload: { request_id: action.request_id, approved: false },
    });
  });

  it('keeps the account visible when the parameter preview is missing', async () => {
    const h = loadHarness('pending', undefined, { locale: 'zh' });
    h.emitPush('connectors:action-confirm', { ...action, arguments_preview: undefined });
    await flush();
    expect(h.dialogs[0].message).toContain('连接器: Feishu\n账号: Work account\n操作: im.+messages-send');
    expect(h.dialogs[0].message).toContain('任务授权仅覆盖此处显示的操作和目标。');
    expect(h.dialogs[0].message).toContain('查看详情{}');
    h.document.body.querySelector('[data-act="cancel"]')!.click();
    await flush();
    expect(h.openDialogs()).toBe(0);
  });

  it('sends a task-scoped approval without changing the global permission mode', async () => {
    const h = loadHarness('allow_run');
    h.emitPush('connectors:action-confirm', action);
    await flush();
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'connectors.action_confirm_response', payload: { request_id: action.request_id, approved: true, scope: 'task' } },
    ]);
  });

  it('omits task approval unless the host explicitly permits it', async () => {
    const h = loadHarness('allow_once');
    h.emitPush('connectors:action-confirm', { ...action, can_allow_run: false });
    await flush();
    expect(h.dialogs[0].allowRun).toBe(false);
  });

  it('dismisses active and queued approvals covered by a task grant without sending another decision', async () => {
    const h = loadHarness('pending');
    h.emitPush('connectors:action-confirm', action);
    h.emitPush('connectors:action-confirm', { ...action, request_id: 'queued-grant' });
    await flush();
    h.emitPush('connectors:action-confirm-cancelled', {
      request_ids: [action.request_id, 'queued-grant'], approved: true,
    });
    await flush();
    expect(h.openDialogs()).toBe(0);
    expect(h.dialogs).toHaveLength(1);
    expect(h.invokeCalls.every((call) => call.channel === 'permissions.getLocalExec')).toBe(true);
  });

  it.each(['built-in', 'codex', 'claude'])('shows the local mode menu for %s connector calls', async (caller) => {
    const h = loadHarness('allow_once');
    h.emitPush('connectors:action-confirm', {
      ...action,
      // Native CLI access must never select the connector's permission menu.
      ...(caller === 'built-in' ? {} : { cli: caller, permission_policy: 'full_access' }),
    });
    await flush();

    expect(h.dialogs).toHaveLength(1);
    expect(h.dialogs[0]).toMatchObject({
      title: 'Allow this sensitive action?', currentMode: 'all_files_approval', modeLabel: 'Standard',
      showModeControl: true, allowRun: true,
      modeHint: 'You can change this in Settings - General - Local operation permissions.',
    });
    expect(h.dialogs[0].modes.map((item: any) => item.mode)).toEqual([
      'workspace_approval', 'all_files_approval', 'all_files_auto',
    ]);
    for (const detail of ['Feishu', 'im.+messages-send', 'private-message']) {
      expect(h.dialogs[0].message).toContain(detail);
    }
    expect(h.dialogs[0].message).toContain('Work account');
    expect(h.dialogs[0].message).not.toContain('execute_high_impact');
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'connectors.action_confirm_response', payload: { request_id: action.request_id, approved: true } },
    ]);
  });

  it('persists Trusted before approval and does not prompt again for an already queued connector', async () => {
    let mode = 'all_files_approval';
    const h = loadHarness({ choice: 'allow_once', mode: 'all_files_auto' }, async (channel, payload) => {
      if (channel === 'permissions.getLocalExec') return { ok: true, mode };
      if (channel === 'permissions.setLocalExecMode') { mode = payload.mode; return { ok: true, mode }; }
      return { handled: true };
    });
    h.emitPush('connectors:action-confirm', action);
    h.emitPush('connectors:action-confirm', { ...action, request_id: 'queued-connector' });
    await flush();

    expect(mode).toBe('all_files_auto');
    expect(h.dialogs).toHaveLength(1);
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'permissions.setLocalExecMode', payload: { mode: 'all_files_auto' } },
      { channel: 'connectors.action_confirm_response', payload: { request_id: action.request_id, approved: true } },
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'connectors.action_confirm_response', payload: { request_id: 'queued-connector', approved: true } },
    ]);
  });

  it.each(['confirm', 'cancel'])('waits for the user to %s a WooCommerce refund in Trusted mode', async (decision) => {
    const h = loadHarness('pending', async channel => {
      if (channel === 'permissions.getLocalExec') return { ok: true, mode: 'all_files_auto' };
      return { handled: true };
    });
    const request = {
      ...action,
      connector_id: 'woocommerce',
      display_name: 'WooCommerce',
      action_name: 'refunds.create',
      can_allow_run: false,
      allow_trusted_auto_approval: false,
    };
    h.emitPush('connectors:action-confirm', request);
    await flush();
    expect(h.openDialogs()).toBe(1);
    expect(h.invokeCalls.some(call => call.channel === 'connectors.action_confirm_response')).toBe(false);
    const selector = decision === 'confirm' ? '[data-id="allow_once"]' : '[data-act="cancel"]';
    h.document.body.querySelector(selector)!.click();
    await flush();
    expect(h.invokeCalls.at(-1)).toEqual({
      channel: 'connectors.action_confirm_response',
      payload: { request_id: request.request_id, approved: decision === 'confirm' },
    });
  });

  it.each(['deny', 'save-failed'])('does not approve or widen trust after %s', async (scenario) => {
    const h = loadHarness({ choice: scenario === 'deny' ? 'deny' : 'allow_once', mode: 'all_files_auto' }, async (channel) => {
      if (channel === 'permissions.getLocalExec') return { ok: true, mode: 'all_files_approval' };
      if (channel === 'permissions.setLocalExecMode') return { ok: false };
      return { handled: true };
    });
    h.emitPush('connectors:action-confirm', action);
    await flush();
    expect(h.invokeCalls.at(-1)).toEqual({
      channel: 'connectors.action_confirm_response', payload: { request_id: action.request_id, approved: false },
    });
    expect(h.invokeCalls.filter((call) => call.channel === 'permissions.setLocalExecMode')).toHaveLength(scenario === 'deny' ? 0 : 1);
  });

  it('serializes connector, local operation and native CLI prompts, and cancels active and queued connector requests', async () => {
    const h = loadHarness('pending');
    h.pushHandler({ request_id: 'local-first', reasons: ['external_mutation'] });
    h.emitPush('connectors:action-confirm', action);
    h.emitPush('connectors:action-confirm', { ...action, request_id: 'cancel-in-queue' });
    h.localAgentPushHandler({ request_id: 'cli-last', cli: 'codex', tool: 'command' });
    await flush();
    expect(h.dialogs).toHaveLength(1);
    h.emitPush('connectors:action-confirm-cancelled', { request_ids: ['cancel-in-queue'] });
    h.cancelHandler({ request_ids: ['local-first'] });
    await flush();
    expect(h.dialogs).toHaveLength(2);
    expect(h.dialogs[1].message).toContain('private-message');
    h.emitPush('connectors:action-confirm-cancelled', { request_ids: [action.request_id] });
    await flush();
    expect(h.dialogs).toHaveLength(3);
    expect(h.dialogs[2].title).toBe('Request execution permission');
    h.localAgentCancelHandler({ request_ids: ['cli-last'] });
    await flush();
    expect(h.invokeCalls.every((call) => call.channel === 'permissions.getLocalExec')).toBe(true);
  });

  it.each(['lookup', 'save'])('does not send stale approval when cancelled during mode %s', async (phase) => {
    let resume!: (value: unknown) => void;
    const waiting = new Promise((resolve) => { resume = resolve; });
    const h = loadHarness({ choice: 'allow_once', mode: 'all_files_auto' }, async (channel) => {
      if (channel === (phase === 'lookup' ? 'permissions.getLocalExec' : 'permissions.setLocalExecMode')) return waiting;
      if (channel === 'permissions.getLocalExec') return { ok: true, mode: 'all_files_approval' };
      return { handled: true };
    });
    h.emitPush('connectors:action-confirm', action);
    await flush();
    h.emitPush('connectors:action-confirm-cancelled', { request_ids: [action.request_id] });
    resume({ ok: true, mode: 'all_files_auto' });
    await flush();
    expect(h.dialogs).toHaveLength(phase === 'lookup' ? 0 : 1);
    expect(h.invokeCalls.some((call) => call.channel === 'connectors.action_confirm_response')).toBe(false);
  });

  it.each(['stale', 'rejected', 'unavailable'])('handles a %s approval response without exposing private errors', async (failure) => {
    const h = loadHarness('allow_once', async (channel) => {
      if (channel === 'permissions.getLocalExec') return { ok: true, mode: 'all_files_approval' };
      if (failure === 'unavailable') throw new Error('/private/approval-response');
      return failure === 'stale' ? { handled: false } : { ok: false, error: '/private/approval-response' };
    });
    h.emitPush('connectors:action-confirm', action);
    await flush();
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('/private/approval-response');
  });

  it('denies a broken dialog and still presents the next queued action', async () => {
    // The real `document` path fails closed: when the dialog cannot even be
    // created, the request is denied and the queue keeps moving.
    const h = loadHarness('allow_once', undefined, { brokenDialogs: 1 });
    h.emitPush('connectors:action-confirm', action);
    h.emitPush('connectors:action-confirm', { ...action, request_id: 'after-ui-recovery' });
    await flush();
    expect(h.invokeCalls.filter((call) => call.channel === 'connectors.action_confirm_response')).toEqual([
      { channel: 'connectors.action_confirm_response', payload: { request_id: action.request_id, approved: false } },
      { channel: 'connectors.action_confirm_response', payload: { request_id: 'after-ui-recovery', approved: true } },
    ]);
    expect(h.dialogs).toHaveLength(1);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('/private/dialog-failure');
  });
});

describe('renderer bash permission prompt', () => {
  it('reuses the shared chevron icon in the permission level trigger', () => {
    const code = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/bash_permission.js'), 'utf8');

    expect(code).toContain("window.uiIconHtml('chevron-down', 'bash-permission-mode-trigger-caret')");
    expect(code).toContain('${caretHtml}');
  });

  it.each([
    ['allow_once', 'allow_once'],
    ['allow_run', 'allow_run'],
    ['deny', 'deny'],
  ] as const)('maps external CLI choice %s to decision %s', async (choice, expectedDecision) => {
    const h = loadHarness({ choice });

    h.localAgentPushHandler({
      request_id: 'cli-permission-1',
      cid: 'release-checklist-cid',
      conversation_title: 'Release checklist',
      agent_id: 'reviewer',
      agent_name: 'Reviewer',
      cli: 'codex',
      tool: 'command',
      description: 'Run the focused test suite',
      command: 'npm test',
      subject: '/selected/project',
      can_allow_run: true,
      permission_policy: 'ask',
      permission_policies: ['inherit', 'ask', 'full_access'],
    });
    await flush();

    expect(h.dialogs[0]).toMatchObject({
      title: 'Request execution permission',
      currentMode: 'ask',
      allowRun: true,
      showModeControl: true,
      modeHint: 'Change this in AI Team > Reviewer > Runtime settings > Permission level.',
      modes: [
        { mode: 'inherit', label: 'Use CLI default', desc: 'Follow the codex CLI settings' },
        { mode: 'ask', label: 'Ask for permission', desc: 'Confirm in Orkas' },
        { mode: 'full_access', label: 'Full access', desc: 'Automatically approve requests' },
      ],
    });
    expect(h.dialogs[0].context).toContain('Task: Release checklist');
    expect(h.dialogs[0].message).toBe('Permission: command · Run the focused test suite · npm test · /selected/project');
    expect(h.invokeCalls).toEqual([{
      channel: 'localAgents.permissionResponse',
      payload: {
        request_id: 'cli-permission-1',
        decision: expectedDecision,
        permission_policy: 'ask',
      },
    }]);
  });

  it('renders connected-service actions in the unified external CLI permission dialog', async () => {
    const h = loadHarness({ choice: 'allow_run', mode: 'ask' }, async (channel) => {
      if (channel === 'localAgents.permissionResponse') {
        return {
          handled: true,
          decision: 'allow_run',
          policy_saved: true,
          permission_policy: 'ask',
        };
      }
      return { handled: true };
    });

    h.localAgentPushHandler({
      request_id: 'connector-permission-1',
      cid: 'launch-email-cid',
      conversation_title: 'Send launch update',
      agent_name: 'Orkas Codex',
      cli: 'codex',
      tool: 'GMAIL_SEND_EMAIL',
      description: 'Gmail',
      can_allow_run: true,
      permission_kind: 'connector',
      permission_policy: 'ask',
      permission_policies: ['inherit', 'ask', 'full_access'],
    });
    await flush();

    expect(h.dialogs[0]).toMatchObject({
      title: 'Request execution permission',
      currentMode: 'ask',
      allowRun: true,
      showModeControl: true,
    });
    expect(h.dialogs[0].context).toContain('Task: Send launch update');
    expect(h.dialogs[0].message).toBe('Permission: GMAIL_SEND_EMAIL · Gmail');
    expect(h.invokeCalls).toEqual([{
      channel: 'localAgents.permissionResponse',
      payload: {
        request_id: 'connector-permission-1',
        decision: 'allow_run',
        permission_policy: 'ask',
      },
    }]);
  });

  describe('describes an external CLI MCP tool call in product words', () => {
    // Codex 0.163 sends this wording, transport id and JSON preview with an
    // MCP approval; before 2026-11-28 the dialog showed them all inline.
    const codexRequest = (mcpCall: any, extra: Record<string, unknown> = {}) => ({
      request_id: 'mcp-permission-1',
      cid: 'task',
      agent_name: 'Orkas Codex',
      cli: 'codex',
      tool: 'mcp_tool',
      description: `Allow the ${mcpCall.server} MCP server to run tool "${mcpCall.tool || 'x'}"?`,
      command: JSON.stringify(mcpCall.input || {}),
      subject: mcpCall.server,
      mcp_call: mcpCall,
      can_allow_run: true,
      permission_policy: 'inherit',
      permission_policies: ['inherit', 'ask', 'full_access'],
      ...extra,
    });
    const table = (locale: string) => JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/renderer/locales', `${locale}.json`), 'utf8'));
    const withTarget = (locale: string, action: string, target: string) => table(locale)['chat.process.with_target']
      .replace('{action}', table(locale)[action]).replace('{target}', target);
    const requested = (locale: string, permission: string) => table(locale)['agents.cli_permission_requested']
      .replace('{permission}', permission);

    it.each(['zh', 'en'] as const)('names an Orkas skill run and keeps its arguments collapsed (%s)', async (locale) => {
      const h = loadHarness('pending', undefined, { locale, processRail: true });
      h.localAgentPushHandler(codexRequest({
        server: 'orkas', tool: 'orkas_run_skill',
        input: { skill: 'pdf-tools', script: 'scripts/merge.py', note: '<img src=x onerror=alert(1)>' },
      }));
      await flush();

      expect(h.dialogs[0].summary).toBe(requested(locale, withTarget(locale, 'chat.process.action_use_skill', 'pdf-tools · scripts/merge.py')));
      expect(h.dialogs[0].summary).not.toMatch(/Allow the|mcp_tool|orkas|[{}]/);
      const details = h.document.body.querySelector('.bash-permission-details')!;
      expect(details.tag).toBe('details');
      expect(details.getAttribute('open')).toBeNull();
      expect(details.textContent).toContain(table(locale)['connectors.action_confirm.details']);
      const pre = details.children.find((child) => typeof child !== 'string' && child.tag === 'pre') as FakeElement;
      expect(JSON.parse(pre.textContent)).toEqual({ skill: 'pdf-tools', script: 'scripts/merge.py', note: '<img src=x onerror=alert(1)>' });
      expect([...details.descendants()].some((node) => node.tag === 'img')).toBe(false);
      // The decision path is unchanged.
      h.document.body.querySelector('[data-id="allow_once"]')!.click();
      await flush();
      expect(h.invokeCalls).toEqual([{
        channel: 'localAgents.permissionResponse',
        payload: { request_id: 'mcp-permission-1', decision: 'allow_once', permission_policy: 'inherit' },
      }]);
    });

    it.each(['zh', 'en'] as const)('says a to-do change is a change, with its text only in the details (%s)', async (locale) => {
      const h = loadHarness('pending', undefined, { locale, processRail: true });
      h.localAgentPushHandler(codexRequest({ server: 'orkas', tool: 'todo_tasks', input: { action: 'create', content: 'Renew the domain' } }));
      await flush();
      expect(h.dialogs[0].summary).toBe(requested(locale, table(locale)['chat.process.action_update_todos']));
      expect(h.dialogs[0].summary).not.toContain('Renew the domain');
      expect(h.document.body.querySelector('.bash-permission-details')?.textContent).toContain('Renew the domain');
    });

    it('names a tool without arguments and omits the empty details', async () => {
      const h = loadHarness('pending', undefined, { locale: 'en', processRail: true });
      h.localAgentPushHandler(codexRequest({ server: 'orkas', tool: 'orkas_list_skills', input: {} }));
      await flush();
      expect(h.dialogs[0].summary).toBe(requested('en', table('en')['chat.process.action_view_skill']));
      expect(h.document.body.querySelector('.bash-permission-details')).toBeNull();
    });

    it.each([
      { label: 'with its tool (Claude Code)', call: { server: 'github', tool: 'create_issue', input: { repo: 'acme/app' } }, prefix: 'github · create_issue' },
      { label: 'with only its server (unmatched Codex call)', call: { server: 'github', input: { repo: 'acme/app' } }, prefix: 'github' },
    ])('describes a call to the user\'s own MCP server $label as a connector use', async ({ call, prefix }) => {
      const h = loadHarness('pending', undefined, { locale: 'en', processRail: true });
      h.localAgentPushHandler(codexRequest(call, { cli: 'claude', tool: 'mcp__github__create_issue', description: '', command: '', subject: '' }));
      await flush();
      expect(h.dialogs[0].summary.startsWith(requested('en', withTarget('en', 'chat.process.action_use_connector', prefix)))).toBe(true);
      expect(h.dialogs[0].summary).not.toMatch(/mcp__|[{}]/);
      expect(h.document.body.querySelector('.bash-permission-details')?.textContent).toContain('acme/app');
    });

    it.each([
      { label: 'an Orkas call whose tool is unknown', processRail: true, call: { server: 'orkas', input: { skill: 'pdf-tools' } } },
      { label: 'a window without the process rail', processRail: false, call: { server: 'orkas', tool: 'orkas_run_skill', input: { skill: 'pdf-tools' } } },
    ])('keeps the CLI\'s own wording for $label', async ({ processRail, call }) => {
      const h = loadHarness('pending', undefined, { locale: 'en', processRail });
      const request = codexRequest(call);
      h.localAgentPushHandler(request);
      await flush();
      expect(h.dialogs[0].summary).toBe(requested('en', ['mcp_tool', request.description, request.command, 'orkas'].join(' · ')));
      expect(h.document.body.querySelector('.bash-permission-details')).toBeNull();
    });
  });

  it('returns a changed CLI full-access level through the native approval response', async () => {
    const h = loadHarness({ choice: 'allow_once', mode: 'full_access' });

    h.localAgentPushHandler({
      request_id: 'cli-change-level',
      agent_name: 'Reviewer',
      cli: 'codex',
      tool: 'command',
      can_allow_run: true,
      permission_policy: 'ask',
      permission_policies: ['inherit', 'ask', 'full_access'],
    });
    await flush();

    expect(h.invokeCalls).toEqual([{
      channel: 'localAgents.permissionResponse',
      payload: {
        request_id: 'cli-change-level',
        decision: 'allow_once',
        permission_policy: 'full_access',
      },
    }]);
  });

  it('returns CLI-native inheritance while keeping the selected one-time decision', async () => {
    const h = loadHarness({ choice: 'allow_once', mode: 'inherit' });

    h.localAgentPushHandler({
      request_id: 'cli-cautious-level',
      agent_name: 'Reviewer',
      cli: 'claude',
      tool: 'Bash',
      can_allow_run: true,
      permission_policy: 'ask',
      permission_policies: ['inherit', 'ask', 'full_access'],
    });
    await flush();

    expect(h.invokeCalls).toEqual([{
      channel: 'localAgents.permissionResponse',
      payload: {
        request_id: 'cli-cautious-level',
        decision: 'allow_once',
        permission_policy: 'inherit',
      },
    }]);
  });

  it.each(['claude', 'hermes'] as const)(
    'shows the Orkas confirmation levels advertised for %s',
    async (cli) => {
      const h = loadHarness({ choice: 'allow_once', mode: 'ask' });

      h.localAgentPushHandler({
        request_id: `cli-${cli}-levels`,
        agent_name: 'Reviewer',
        cli,
        tool: 'execute',
        can_allow_run: true,
        permission_policy: 'ask',
        permission_policies: ['inherit', 'ask', 'full_access'],
      });
      await flush();

      expect(h.dialogs[0]).toMatchObject({
        currentMode: 'ask',
        modes: [
          { mode: 'inherit', label: 'Use CLI default', desc: `Follow the ${cli} CLI settings` },
          { mode: 'ask', label: 'Ask for permission', desc: 'Confirm in Orkas' },
          { mode: 'full_access', label: 'Full access', desc: 'Automatically approve requests' },
        ],
      });
      expect(h.invokeCalls).toEqual([{
        channel: 'localAgents.permissionResponse',
        payload: {
          request_id: `cli-${cli}-levels`,
          decision: 'allow_once',
          permission_policy: 'ask',
        },
      }]);
    },
  );

  it('falls back to CLI-native defaults when permission metadata is malformed', async () => {
    const h = loadHarness('allow_once');

    h.localAgentPushHandler({
      request_id: 'cli-invalid-levels',
      agent_name: 'Reviewer',
      cli: 'codex',
      tool: 'command',
      can_allow_run: true,
      permission_policy: 'unsupported-policy',
      permission_policies: ['unsupported-policy', null],
    });
    await flush();

    expect(h.dialogs[0]).toMatchObject({
      currentMode: 'inherit',
      modes: [
        { mode: 'inherit', label: 'Use CLI default', desc: 'Follow the codex CLI settings' },
      ],
    });
    expect(h.invokeCalls).toEqual([{
      channel: 'localAgents.permissionResponse',
      payload: {
        request_id: 'cli-invalid-levels',
        decision: 'allow_once',
        permission_policy: 'inherit',
      },
    }]);
  });

  it('closes a cancelled external CLI prompt without sending a stale response', async () => {
    const h = loadHarness('pending');

    h.localAgentPushHandler({
      request_id: 'cli-cancelled',
      agent_name: 'Reviewer',
      cli: 'hermes',
      tool: 'execute',
      can_allow_run: true,
    });
    await flush();
    h.localAgentCancelHandler({ request_ids: ['cli-cancelled'] });
    await flush();

    expect(h.dialogs).toHaveLength(1);
    expect(h.invokeCalls).toEqual([]);
  });

  it('contains external CLI response failures without exposing private error text', async () => {
    const h = loadHarness('deny', async (channel) => {
      if (channel === 'localAgents.permissionResponse') {
        throw new Error('/private/workspace/request failed');
      }
      return { handled: true };
    });

    h.localAgentPushHandler({
      request_id: 'cli-response-failed',
      agent_name: 'Reviewer',
      cli: 'codex',
      tool: 'command',
      permission_kind: 'connector',
    });
    await flush();

    expect(h.warn).toHaveBeenCalledWith(
      'external CLI permission response failed',
      { error_type: 'Error' },
    );
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('/private/workspace');
  });

  it('offers task-level approval when main marks the risk category eligible', async () => {
    const h = loadHarness({ choice: 'allow_once', mode: 'all_files_auto' });

    h.pushHandler({
      request_id: 'req-1',
      agent_id: 'commander',
      agent_name: 'Commander',
      command: 'curl https://example.com',
      reasons: ['network_egress'],
      can_allow_run: true,
    });
    await flush();

    expect(h.dialogs[0]).toMatchObject({
      currentMode: 'all_files_approval',
      allowRun: true,
      showModeControl: true,
      modes: [
        {
          mode: 'workspace_approval',
          label: 'Cautious',
          desc: 'Workspace files only, confirm sensitive actions',
        },
        {
          mode: 'all_files_approval',
          label: 'Standard',
          desc: 'All files, confirm sensitive actions',
        },
        {
          mode: 'all_files_auto',
          label: 'Trusted',
          desc: 'All files, no sensitive confirmations',
        },
      ],
    });
    expect(h.dialogs[0].message).toContain('Commander wants network:');
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'permissions.setLocalExecMode', payload: { mode: 'all_files_auto' } },
      { channel: 'bash.permission_response', payload: { request_id: 'req-1', decision: 'allow_once' } },
    ]);
  });

  // A user who deliberately turned prompts off and then sees one has to be
  // told why, or the dialog reads as the setting having failed.
  it('explains why an irreversible step still asks under automatic execution', async () => {
    const h = loadHarness('deny', async (channel: string) => {
      if (channel === 'permissions.getLocalExec') return { ok: true, mode: 'all_files_auto' };
      return { handled: true };
    });

    h.pushHandler({
      request_id: 'req-irrev',
      agent_id: 'commander',
      agent_name: 'Commander',
      command: 'rm -rf /tmp/profile',
      reasons: ['destructive'],
      irreversible: ['recursive_delete'],
      can_allow_run: true,
    });
    await flush();

    expect(h.dialogs[0].currentMode).toBe('all_files_auto');
    // Names the level using the same key Settings shows, so the sentence points
    // at the switch the user actually flipped.
    expect(h.dialogs[0].message).toContain('Your permission level is Trusted');
    expect(h.dialogs[0].message).toContain('delete a whole directory');
  });

  it('states the irreversibility without the automatic-execution wording in other modes', async () => {
    const h = loadHarness('deny');

    h.pushHandler({
      request_id: 'req-irrev-approval',
      agent_id: 'commander',
      agent_name: 'Commander',
      command: 'taskkill /F /IM chrome.exe /T',
      reasons: ['destructive'],
      irreversible: ['untargeted_process_kill'],
      can_allow_run: true,
    });
    await flush();

    expect(h.dialogs[0].currentMode).toBe('all_files_approval');
    expect(h.dialogs[0].message).toContain('This step cannot be undone');
    expect(h.dialogs[0].message).not.toContain('Your permission level is');
    expect(h.dialogs[0].message).toContain('end every matching process');
  });

  it('adds no irreversibility note to an ordinary sensitive prompt', async () => {
    const h = loadHarness('deny');

    h.pushHandler({
      request_id: 'req-plain',
      agent_id: 'commander',
      agent_name: 'Commander',
      command: 'rm -f build.log',
      reasons: ['destructive'],
      can_allow_run: true,
    });
    await flush();

    expect(h.dialogs[0].message).not.toContain('cannot be undone');
  });

  it.each([
    'network_egress',
    'destructive',
    'sensitive_path',
    'system_package_change',
  ] as const)('returns task-level approval for eligible %s prompts', async (reason) => {
    const h = loadHarness({ choice: 'allow_run', mode: 'all_files_approval' });

    h.pushHandler({
      request_id: `req-${reason}`,
      agent_name: 'Agent',
      command: 'sensitive command',
      reasons: [reason],
      can_allow_run: true,
    });
    await flush();

    expect(h.dialogs[0]).toMatchObject({ allowRun: true, showModeControl: true });
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'bash.permission_response', payload: { request_id: `req-${reason}`, decision: 'allow_run' } },
    ]);
  });

  // The rendered dialog is the approval boundary: a strict category gets no
  // task-level button to press, so one command is the only grant a user can
  // give, and no category ever gets a durable "always allow" button (durable
  // trust only changes through the permission level menu).
  it.each(['priv_esc', 'external_mutation'] as const)(
    'offers only one-time approval for strict %s prompts',
    async (reason) => {
      const h = loadHarness('allow_once');

      h.pushHandler({
        request_id: `req-${reason}`,
        agent_name: 'Agent',
        command: 'sensitive command',
        reasons: [reason],
        can_allow_run: false,
      });
      await flush();

      expect(h.dialogs[0]).toMatchObject({ allowRun: false, showModeControl: true, choices: ['allow_once'] });
      expect(h.invokeCalls).toContainEqual({
        channel: 'bash.permission_response',
        payload: { request_id: `req-${reason}`, decision: 'allow_once' },
      });
    },
  );

  it.each([{ reasons: [] }, { reasons: ['sensitive_path'] }])('explains unresolved paths and offers only one-time approval with $reasons', async ({ reasons }) => {
    const h = loadHarness('allow_once');
    h.pushHandler({
      request_id: 'req-unresolved',
      agent_name: 'Agent',
      command: 'cat "$target"',
      reasons,
      unresolved_paths: true,
      can_allow_run: true,
    });
    await flush();
    expect(h.dialogs[0]).toMatchObject({ allowRun: false, choices: ['allow_once'] });
    expect(h.dialogs[0].message).toContain('uses file paths that cannot be determined before execution');
    expect(h.invokeCalls).toContainEqual({
      channel: 'bash.permission_response',
      payload: { request_id: 'req-unresolved', decision: 'allow_once' },
    });
  });

  it('offers task-level but never durable approval for system package changes', async () => {
    const h = loadHarness('allow_run');

    h.pushHandler({
      request_id: 'req-system-package',
      agent_name: 'Agent',
      command: 'winget install PostgreSQL.PostgreSQL',
      reasons: ['system_package_change'],
      can_allow_run: true,
    });
    await flush();

    expect(h.dialogs[0]).toMatchObject({ showModeControl: true, choices: ['allow_once', 'allow_run'] });
    expect(h.dialogs[0].message).toContain('changes system packages');
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'bash.permission_response', payload: { request_id: 'req-system-package', decision: 'allow_run' } },
    ]);
  });

  it('offers only one-time approval for external mutations', async () => {
    const h = loadHarness('allow_once');

    h.pushHandler({
      request_id: 'req-external-mutation',
      agent_name: 'Agent',
      command: 'ssh deploy@app "systemctl restart api"',
      reasons: ['network_egress', 'external_mutation'],
      external_mutations: [{ kind: 'service_change', action: 'restart', target: 'api' }],
    });
    await flush();

    expect(h.dialogs[0]).toMatchObject({ allowRun: false, showModeControl: true, choices: ['allow_once'] });
    expect(h.dialogs[0].message).toContain('changes an external system');
    expect(h.dialogs[0].message).toContain('Detected:\nService change · restart · api');
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'bash.permission_response', payload: { request_id: 'req-external-mutation', decision: 'allow_once' } },
    ]);
  });

  it('does not persist a changed level when the user denies the request', async () => {
    const h = loadHarness({ choice: 'deny', mode: 'all_files_auto' });

    h.pushHandler({
      request_id: 'req-deny',
      agent_name: 'Agent',
      command: 'curl https://example.com',
      reasons: ['network_egress'],
    });
    await flush();

    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'bash.permission_response', payload: { request_id: 'req-deny', decision: 'deny' } },
    ]);
  });

  it('denies the sensitive operation when its selected mode cannot be persisted', async () => {
    const h = loadHarness({ choice: 'allow_once', mode: 'all_files_auto' }, async (channel) => {
      if (channel === 'permissions.getLocalExec') return { ok: true, mode: 'all_files_approval' };
      if (channel === 'permissions.setLocalExecMode') return { ok: false };
      return { handled: true };
    });

    h.pushHandler({
      request_id: 'req-mode-failed',
      agent_name: 'Agent',
      command: 'curl https://example.com',
      reasons: ['network_egress'],
    });
    await flush();

    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
      { channel: 'permissions.setLocalExecMode', payload: { mode: 'all_files_auto' } },
      { channel: 'bash.permission_response', payload: { request_id: 'req-mode-failed', decision: 'deny' } },
    ]);
  });

  it('sends the selected response even when main reports that the request is stale', async () => {
    const h = loadHarness('allow_once', async (channel) => {
      if (channel === 'permissions.getLocalExec') return { ok: true, mode: 'all_files_approval' };
      if (channel === 'bash.permission_response') return { ok: true, handled: false };
      return { ok: true };
    });

    h.pushHandler({
      request_id: 'req-stale',
      agent_name: 'Agent',
      command: 'curl https://example.com',
      reasons: ['network_egress'],
    });
    await flush();

    expect(h.invokeCalls).toContainEqual({
      channel: 'bash.permission_response',
      payload: { request_id: 'req-stale', decision: 'allow_once' },
    });
  });

  it('contains a resolved IPC rejection without exposing its private error', async () => {
    const h = loadHarness('deny', async (channel) => {
      if (channel === 'permissions.getLocalExec') return { ok: true, mode: 'all_files_approval' };
      if (channel === 'bash.permission_response') return { ok: false, error: '/private/request' };
      return { ok: true };
    });

    h.pushHandler({
      request_id: 'req-rejected',
      agent_name: 'Agent',
      command: 'curl https://example.com',
      reasons: ['network_egress'],
    });
    await flush();

    expect(h.invokeCalls).toContainEqual({
      channel: 'bash.permission_response',
      payload: { request_id: 'req-rejected', decision: 'deny' },
    });
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('/private/request');
  });

  it('closes a cancelled prompt without sending a stale renderer response', async () => {
    const h = loadHarness('pending');

    h.pushHandler({
      request_id: 'req-cancelled',
      agent_name: 'Agent',
      command: 'rm protected.txt',
      reasons: ['network_egress'],
    });
    await flush();
    h.cancelHandler({ request_ids: ['req-cancelled'], cid: 'c1' });
    await flush();

    expect(h.dialogs).toHaveLength(1);
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
    ]);
  });

  it('cancels during mode lookup without presenting or responding', async () => {
    let resolveMode!: (value: { ok: boolean; mode: string }) => void;
    const modeLookup = new Promise<{ ok: boolean; mode: string }>((resolve) => { resolveMode = resolve; });
    const h = loadHarness('deny', async (channel) => {
      if (channel === 'permissions.getLocalExec') return modeLookup;
      return { handled: true };
    });

    h.pushHandler({ request_id: 'req-before-presented', reasons: ['destructive'] });
    await flush();
    h.cancelHandler({ request_ids: ['req-before-presented'] });
    resolveMode({ ok: true, mode: 'all_files_approval' });
    await flush();

    expect(h.dialogs).toHaveLength(0);
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
    ]);
  });

  it('drops a queued cancellation without presenting or responding', async () => {
    const h = loadHarness('pending');

    h.pushHandler({ request_id: 'req-open', reasons: ['destructive'] });
    h.pushHandler({ request_id: 'req-queued', reasons: ['network_egress'] });
    await flush();
    h.cancelHandler({ request_ids: ['req-queued'] });
    await flush();

    expect(h.dialogs).toHaveLength(1);
    expect(h.invokeCalls).toEqual([
      { channel: 'permissions.getLocalExec', payload: undefined },
    ]);
  });

  it('declines on Escape but leaves an IME composition alone', async () => {
    const h = loadHarness('pending');

    h.pushHandler({
      request_id: 'req-escape',
      agent_name: 'Agent',
      command: 'curl https://example.com',
      reasons: ['network_egress'],
    });
    await flush();
    expect(h.openDialogs()).toBe(1);

    // Escape during IME composition belongs to the IME, not to the dialog.
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      h.keydown({ key: 'Escape', ...composing });
      await flush();
      expect(h.openDialogs()).toBe(1);
      expect(h.invokeCalls.some((call) => call.channel === 'bash.permission_response')).toBe(false);
    }

    h.keydown({ key: 'Escape' });
    await flush();
    expect(h.openDialogs()).toBe(0);
    expect(h.invokeCalls.at(-1)).toEqual({
      channel: 'bash.permission_response', payload: { request_id: 'req-escape', decision: 'deny' },
    });
  });
});

describe('Web application sensitive approval', () => {
  it.each(['zh', 'en', 'ja', 'pt'] as const)('uses the shared dialog with a usage button and no additional explanation in %s', async locale => {
    const table = JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/renderer/locales', `${locale}.json`), 'utf8'));
    const h = loadHarness('pending', undefined, { locale });
    const action = { request_id: 'usage-request', connector_id: 'custom-app', display_name: 'App connector',
      tool_name: 'send', risk: 'H', arguments_preview: '{}', can_allow_run: true, usage_scope: true };
    h.emitPush('connectors:action-confirm', action);
    await flush();
    const overlay = h.document.body.children.find(child => typeof child !== 'string') as FakeElement;
    expect(overlay.querySelector('[data-id="allow_run"]')?.textContent).toBe(table['bash.permission.allow_usage']);
    expect(h.dialogs[0].message).toBe(`${table['connectors.action_confirm.connector']}: App connector\n${table['connectors.action_confirm.action']}: send${table['connectors.action_confirm.details']}{}`);
    overlay.querySelector('[data-id="allow_run"]')!.click(); await flush();
    expect(h.invokeCalls.at(-1)).toEqual({ channel: 'connectors.action_confirm_response',
      payload: { request_id: action.request_id, approved: true, scope: 'usage' } });
  });
});

it('application windows ignore task prompts and cancellations while showing their own pending approval', async () => {
  const h = loadHarness('pending', undefined, { preview: true, locale: 'en' });
  const app = { request_id: 'app-only', connector_id: 'custom-app', display_name: 'App', tool_name: 'record',
    risk: 'H', arguments_preview: '{}', usage_scope: true, can_allow_run: true };
  h.emitPush('connectors:action-confirm', { ...app, request_id: 'task-only', usage_scope: undefined, cid: 'task' });
  h.emitPush('bash:permission', { request_id: 'bash-task', command: 'task' });
  h.emitPush('connectors:action-confirm', app);
  await flush(); expect(h.openDialogs()).toBe(1);
  h.emitPush('connectors:action-confirm-cancelled', { request_ids: ['app-only'] });
  await flush(); expect(h.openDialogs()).toBe(1);
  h.emitPush('connectors:action-confirm-cancelled', { request_ids: ['app-only'], usage_scope: true });
  await flush(); expect(h.openDialogs()).toBe(0);
  expect(h.invokeCalls.some(call => call.channel === 'connectors.action_confirm_response')).toBe(false);
});


describe('global request attribution', () => {
  it.each(['bash:permission', 'connectors:action-confirm', 'local-agent:permission'])(
    'identifies the source of %s even while a different task is open', async channel => {
      const h = loadHarness('pending', undefined, { locale: 'zh' });
      h.context.currentConvId = 'unrelated';
      h.context.conversations = [
        { conversation_id: 'unrelated', title: '当前浏览的任务' },
        { conversation_id: 'origin', title: '发送本周进展' },
      ];
      h.emitPush(channel, { request_id: 'source', cid: 'origin', agent_name: 'Researcher',
        connector_id: 'gmail', display_name: 'Gmail', tool_name: 'GMAIL_SEND_EMAIL',
        reasons: ['network_egress'], command: 'curl example.com', tool: 'command',
        page_origin: 'https://example.com', control_label: 'Send' });
      await flush();
      expect(h.dialogs[0].context).toContain('发送本周进展');
      expect(h.dialogs[0].context).toContain('Researcher');
      expect(h.dialogs[0].context).not.toContain('当前浏览的任务');
      h.document.body.querySelector('[data-act="cancel"]')!.click();
      await flush();
    },
  );

  it('resolves an unloaded task without delaying the decision and ignores a late result after cancellation', async () => {
    let complete!: (value: any) => void;
    const h = loadHarness('pending', async channel => {
      if (channel === 'conversations.get') return new Promise(resolve => { complete = resolve; });
      return { mode: 'all_files_approval', handled: true };
    }, { locale: 'en' });
    const info = { request_id: 'unloaded', cid: 'unloaded-task', command: 'echo ready', reasons: ['network_egress'] };
    h.pushHandler!(info);
    await flush();
    expect(h.openDialogs()).toBe(1);
    expect(h.dialogs[0].context).toContain('Unknown task');
    complete({ conversation: { conversation_id: info.cid, title: 'Unloaded task title' } });
    await flush();
    expect(h.document.body.querySelector('.ui-dialog-context')!.textContent).toContain('Unloaded task title');
    h.cancelHandler!({ request_ids: [info.request_id] });
    await flush();
    h.pushHandler!({ ...info, request_id: 'late' });
    await flush();
    h.cancelHandler!({ request_ids: ['late'] });
    await flush();
    complete({ conversation: { conversation_id: info.cid, title: 'Late title' } });
    await flush();
    expect(h.openDialogs()).toBe(0);
    expect(h.invokeCalls.some(call => call.channel === 'bash.permission_response')).toBe(false);
  });

  it.each(['missing', 'wrong-task', 'failure'])('keeps unknown attribution on %s lookup without borrowing the current task', async outcome => {
    const h = loadHarness('pending', async channel => {
      if (channel === 'conversations.get') {
        if (outcome === 'failure') throw new Error('unavailable');
        return outcome === 'missing' ? {} : { conversation: { conversation_id: 'other', title: 'Wrong title' } };
      }
      return { mode: 'all_files_approval', handled: true };
    }, { locale: 'en' });
    h.pushHandler!({ request_id: 'unknown', cid: 'missing', command: 'echo ready' });
    await flush();
    expect(h.document.body.querySelector('.ui-dialog-context')!.textContent).toContain('Unknown task');
    expect(h.document.body.textContent).not.toContain('Wrong title');
    h.document.body.querySelector('[data-act="cancel"]')!.click();
    await flush();
    expect(h.invokeCalls.at(-1)).toEqual({ channel: 'bash.permission_response', payload: { request_id: 'unknown', decision: 'deny' } });
  });

  it('keeps queued request titles separate and renders hostile titles as text', async () => {
    const h = loadHarness('pending', undefined, { locale: 'en' });
    const title = '<img src=x onerror=alert(1)>';
    h.pushHandler!({ request_id: 'first', cid: 'one', conversation_title: title, command: 'echo one' });
    h.pushHandler!({ request_id: 'second', cid: 'two', conversation_title: 'Second task', command: 'echo two' });
    await flush();
    expect(h.dialogs[0].context).toContain(title);
    expect([...h.document.body.descendants()].some(node => node.tag === 'img')).toBe(false);
    h.document.body.querySelector('[data-act="cancel"]')!.click();
    await flush();
    expect(h.dialogs[1].context).toContain('Second task');
    expect(h.dialogs[1].context).not.toContain(title);
    h.document.body.querySelector('[data-act="cancel"]')!.click();
    await flush();
  });

  it('identifies application usage without looking up a task even if a stale cid is attached', async () => {
    const h = loadHarness('pending', undefined, { preview: true, locale: 'en' });
    h.emitPush('connectors:action-confirm', { request_id: 'app-context', usage_scope: true, cid: 'stale',
      conversation_title: 'Not this task', display_name: 'Gmail', tool_name: 'send' });
    await flush();
    expect(h.dialogs[0].context).toBe('Application request');
    expect(h.invokeCalls.some(call => call.channel === 'conversations.get')).toBe(false);
    h.document.body.querySelector('[data-act="cancel"]')!.click();
    await flush();
  });
});

describe('shell approval key facts and queued grants', () => {
  it('uses a one-time decision for the unresolved approval and clears the request', async () => {
    const h = loadHarness({ choice: 'allow_once' });
    h.pushHandler({
      request_id: 'private-request', cid: 'private-conversation', agent_id: 'private-agent-id',
      agent_name: 'private-agent-name', command: 'PRIVATE=secret-private-command',
      reasons: [], unresolved_paths: true, working_directory: '/private-working-directory',
      key_facts: [{ kind: 'write', operation: 'redirection', target: '/private-output-file', detail: 'private-expression' }],
      path_diagnostics: { operation: 'output_redirect', cause: 'assignment_expansion', count: 2, path: '/private-extra' },
    });
    await flush();
    expect(h.dialogs).toHaveLength(1);
    expect(h.dialogs[0].allowRun).toBe(false);
    expect(h.invokeCalls.filter(call => call.channel === 'bash.permission_response')).toEqual([
      { channel: 'bash.permission_response', payload: { request_id: 'private-request', decision: 'allow_once' } },
    ]);
    expect(h.openDialogs()).toBe(0);
  });

  it('drops a cancelled queued approval with malformed diagnostics while the current approval stays visible', async () => {
    const h = loadHarness('pending');
    h.pushHandler({ request_id: 'ordinary', reasons: ['destructive'] });
    h.pushHandler({ request_id: 'queued', unresolved_paths: true, reasons: [],
      path_diagnostics: { operation: '/private-operation', cause: 'private-expression', count: 100000 } });
    await flush();
    h.cancelHandler({ request_ids: ['queued'] });
    await flush();
    expect(h.dialogs).toHaveLength(1);
    expect(h.openDialogs()).toBe(1);
    h.cancelHandler({ request_ids: ['ordinary'] });
    await flush();
    expect(h.dialogs).toHaveLength(1);
    expect(h.openDialogs()).toBe(0);
    expect(h.invokeCalls.filter(call => call.channel === 'bash.permission_response')).toEqual([]);
  });

  it('shows the uncertain write, expression and folder ahead of the collapsed command preview', async () => {
    const h = loadHarness('pending', undefined, { locale: 'zh' });
    h.pushHandler({
      request_id: 'key-facts', agent_name: 'Agent', command: 'echo harmless prefix',
      reasons: [], unresolved_paths: true, can_allow_run: false, working_directory: '/project',
      key_facts: [{ kind: 'write', operation: 'Set-Content', target: '$target', unresolved: true,
        detail: '$target = Join-Path (Get-Location) "<img src=x>"' }],
    });
    await flush();
    const summary = h.dialogs[0].summary;
    for (const content of ['创建或修改', 'Set-Content', '$target', 'Get-Location', '目标未确定', '/project', '此次只能允许一次']) {
      expect(summary).toContain(content);
    }
    expect(summary).not.toContain('echo harmless prefix');
    expect(h.dialogs[0].allowRun).toBe(false);
    const details = h.document.body.querySelector('.bash-permission-details')!;
    expect(details.getAttribute('open')).toBeNull();
    expect(details.textContent).toContain('echo harmless prefix');
    expect([...h.document.body.descendants()].some(node => node.tag === 'img')).toBe(false);
    h.cancelHandler({ request_ids: ['key-facts'] }); await flush();
  });

  it('removes an already queued covered shell request and records approval instead of denial', async () => {
    const h = loadHarness('pending');
    h.pushHandler({ request_id: 'open', reasons: ['network_egress'] });
    h.pushHandler({ request_id: 'covered', reasons: ['sensitive_path'], command: 'private content' });
    await flush();
    h.cancelHandler({ request_ids: ['covered'], approved: true }); await flush();
    expect(h.dialogs).toHaveLength(1);
    h.cancelHandler({ request_ids: ['open'] }); await flush();
    expect(h.dialogs).toHaveLength(1);
    expect(h.invokeCalls.some(call => call.channel === 'bash.permission_response')).toBe(false);
  });
});
