import * as path from 'node:path';
import * as vm from 'node:vm';

import { describe, expect, it } from 'vitest';

import {
  isWebAssistPermissionAllowed,
  normalizeWebAssistUserUrl,
  normalizeWebAssistBounds,
  safeWebAssistUrl,
} from '../../../src/main/features/web_assist';
import {
  buildWebAssistActionScript,
  describeWebAssistCover,
  sanitizeWebAssistObservation,
  webAssistObserveScript,
  type WebAssistPageScope,
} from '../../../src/main/features/web_assist_page';
import { WS_ROOT, userWebAssistProfileDir } from '../../../src/main/paths';

function executeSubmitAction(options: {
  sensitive: boolean;
  action?: 'click' | 'check' | 'uncheck' | 'drag';
  checked?: boolean;
  scope?: WebAssistPageScope;
  tag?: 'button' | 'input';
  label?: string;
  type?: string;
  autocomplete?: string;
  becomesSensitive?: boolean;
  nextLabel?: string;
  becomesDisabled?: boolean;
}): {
  result: Record<string, unknown>;
  clicks: number;
  checked: boolean;
  requiresUserAction: boolean;
} {
  class FakeElement {
    nodeType = 1;
    childNodes: unknown[] = [];
    children: FakeElement[] = [];
    parentNode: unknown;
    disabled = false;
    form: { elements: FakeElement[] } | null = null;
    innerText: string;
    isContentEditable = false;
    labels: FakeElement[] = [];
    tagName: string;
    type: string;
    autocomplete: string;
    clicks = 0;
    checked = false;

    constructor(tag: string, type: string, label: string, autocomplete = '') {
      this.tagName = tag.toUpperCase();
      this.type = type;
      this.innerText = label;
      this.autocomplete = autocomplete;
    }

    getAttribute(name: string): string | null {
      if (name === 'type') return this.type;
      if (name === 'aria-label') return null;
      if (name === 'role') return null;
      if (name === 'aria-disabled') return null;
      return null;
    }

    getBoundingClientRect() { return { width: 100, height: 30 }; }
    scrollIntoView(): void {}
    focus(): void {}
    click(): void {
      this.clicks += 1;
      if (this.type === 'checkbox') this.checked = !this.checked;
      if (this.type === 'radio') this.checked = true;
    }
  }

  const submit = new FakeElement(options.tag || 'button', options.type || 'submit', options.label ?? 'Save');
  submit.checked = options.checked ?? false;
  const fields = options.sensitive
    ? [new FakeElement('input', 'password', 'Password', 'current-password')]
    : [new FakeElement('input', 'text', 'Display name', options.autocomplete)];
  submit.form = { elements: fields };
  const document = {
    children: [submit],
    body: Object.assign(new FakeElement('body', '', ''), { childNodes: [submit] }),
    querySelectorAll: (selector: string) => selector.startsWith('a[href]') ? [submit] : [],
  };
  submit.parentNode = document;
  const context = { crypto: require('node:crypto').webcrypto,
    document, Element: FakeElement, ShadowRoot: class {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
  };
  const observation = vm.runInNewContext(webAssistObserveScript(options.scope), context);
  if (options.becomesSensitive) fields[0].type = 'password';
  if (options.nextLabel) submit.innerText = options.nextLabel;
  if (options.becomesDisabled) submit.disabled = true;
  const script = buildWebAssistActionScript({
    action: options.action || 'click',
    ref: {
      path: observation.elements[0].path,
      signature: observation.elements[0].signature,
    },
  }, options.scope);
  const result = vm.runInNewContext(script, context) as Record<string, unknown>;
  // Task actions are never flagged for the user (2026-10-03); the flag is no
  // longer emitted at all, so an absent flag counts as not flagged.
  return { result, clicks: submit.clicks, checked: submit.checked, requiresUserAction: observation.elements[0].requires_user_action === true };
}

describe('Web Assist security boundary', () => {
  it('permits sensitive native targeting in connector setup without returning values', () => {
    const action = executeSubmitAction({ sensitive: false, scope: 'connector_setup', action: 'drag', tag: 'input', type: 'password', label: 'Secret' });
    expect(action.result).toMatchObject({ ok: false, code: 'invalid_action' });
    expect(action.clicks).toBe(0);
  });

  it('round-trips long complete addresses while retaining search limits and credential rejection', () => {
    const url = `https://example.com/work?q=${'a'.repeat(2200)}&x=one&x=two&encoded=%2F%26#section`;
    expect(normalizeWebAssistUserUrl(url)).toBe(url);
    expect(normalizeWebAssistUserUrl(url.slice('https://'.length))).toBe(url);
    expect(normalizeWebAssistUserUrl('query '.repeat(500))).toBeNull();
    expect(normalizeWebAssistUserUrl(url.replace('https://', 'https://user:password@'))).toBeNull();
  });
  it('accepts credential-free web pages and rejects privileged schemes', () => {
    expect(safeWebAssistUrl('https://seller.example.test/setup?shop=42#permissions'))
      .toBe('https://seller.example.test/setup?shop=42#permissions');
    expect(safeWebAssistUrl('http://localhost:4000/connect')).toBe('http://localhost:4000/connect');

    for (const value of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,unsafe',
      'orkas://oauth/callback',
      'https://user:secret@seller.example.test/setup',
      'https://seller.example.test/\nfile:///etc/passwd',
      '',
    ]) {
      expect(safeWebAssistUrl(value), value).toBeNull();
    }
  });

  it('opens address-bar URLs and domains directly, then searches ordinary text with Bing', () => {
    expect(normalizeWebAssistUserUrl('example.com/docs')).toBe('https://example.com/docs');
    expect(normalizeWebAssistUserUrl('http://localhost:4400')).toBe('http://localhost:4400/');
    expect(normalizeWebAssistUserUrl('localhost:4400/docs')).toBe('http://localhost:4400/docs');
    expect(normalizeWebAssistUserUrl('127.0.0.1:4400/docs')).toBe('http://127.0.0.1:4400/docs');

    for (const query of ['orkas', '上海 天气']) {
      const result = normalizeWebAssistUserUrl(query);
      expect(result, query).not.toBeNull();
      const search = new URL(result as string);
      expect(search.origin).toBe('https://www.bing.com');
      expect(search.pathname).toBe('/search');
      expect(search.searchParams.get('q')).toBe(query);
    }

    for (const value of ['file:///tmp/private', 'javascript:alert(1)', 'user:secret@example.com', '']) {
      expect(normalizeWebAssistUserUrl(value), value).toBeNull();
    }
  });

  it.each([
    ['localhost', 'http://localhost/'],
    ['localhost:4400/docs?item=one#board', 'http://localhost:4400/docs?item=one#board'],
    ['LOCALHOST:443/one%20two?x=%2F&x=two#hash', 'http://localhost:443/one%20two?x=%2F&x=two#hash'],
    ['127.0.0.1:443/ready', 'http://127.0.0.1:443/ready'],
    ['127.0.0.2:8080/', 'http://127.0.0.2:8080/'],
    ['127.1:4400/docs', 'http://127.0.0.1:4400/docs'],
    ['[::1]:4400/docs', 'http://[::1]:4400/docs'],
    ['[0:0:0:0:0:0:0:1]:443/ready', 'http://[::1]:443/ready'],
  ])('opens a scheme-less loopback address over HTTP: %s', (input, expected) => {
    expect(normalizeWebAssistUserUrl(input)).toBe(expected);
  });

  it.each([
    ['localhost.example.test:4400/docs', 'https://localhost.example.test:4400/docs'],
    ['127.0.0.1.example.test:4400/docs', 'https://127.0.0.1.example.test:4400/docs'],
    ['192.168.1.1:4400/docs', 'https://192.168.1.1:4400/docs'],
    ['[2001:db8::1]:4400/docs', 'https://[2001:db8::1]:4400/docs'],
    ['example.com:80/docs', 'https://example.com:80/docs'],
    ['http://localhost:443/docs', 'http://localhost:443/docs'],
    ['https://localhost:4400/docs', 'https://localhost:4400/docs'],
    ['http://[::1]:443/docs', 'http://[::1]:443/docs'],
    ['https://127.0.0.1:4400/docs', 'https://127.0.0.1:4400/docs'],
  ])('preserves explicit protocols and non-loopback address defaults: %s', (input, expected) => {
    expect(normalizeWebAssistUserUrl(input)).toBe(expected);
  });

  it('clamps renderer geometry to the owner window and rejects unusable rectangles', () => {
    expect(normalizeWebAssistBounds(
      { x: -10.2, y: 12.9, width: 2_000, height: 2_000 },
      { width: 900, height: 640 },
    )).toEqual({ x: 0, y: 12, width: 900, height: 628 });

    expect(normalizeWebAssistBounds(
      { x: 860, y: 610, width: 300, height: 300 },
      { width: 900, height: 640 },
    )).toBeNull();
    expect(normalizeWebAssistBounds(
      { x: 0, y: 0, width: Number.NaN, height: 300 },
      { width: 900, height: 640 },
    )).toBeNull();
  });

  it('allows provider copy buttons without granting clipboard read or device access', () => {
    expect(isWebAssistPermissionAllowed('clipboard-sanitized-write')).toBe(true);
    expect(isWebAssistPermissionAllowed('clipboard-read')).toBe(false);
    expect(isWebAssistPermissionAllowed('media')).toBe(false);
    expect(isWebAssistPermissionAllowed('geolocation')).toBe(false);
  });

  it('stores each user browser profile only under that user local tree', () => {
    const alice = userWebAssistProfileDir('alice');
    const bob = userWebAssistProfileDir('bob');
    expect(alice).toBe(path.join(WS_ROOT, 'alice', 'local', 'web-assist', 'profile'));
    expect(bob).toBe(path.join(WS_ROOT, 'bob', 'local', 'web-assist', 'profile'));
    expect(alice).not.toBe(bob);
    expect(alice).not.toContain(`${path.sep}cloud${path.sep}`);
  });

  it('publishes snapshot-scoped refs without DOM paths or form values', () => {
    const sanitized = sanitizeWebAssistObservation({
      ok: true,
      title: 'Provider console',
      text: 'Create an app\n[e1 input:password "Secret" sensitive]',
      text_truncated: false,
      elements: [{
        ref: 'e1',
        path: [0, 1, 2],
        signature: { tag: 'input', type: 'password', role: '', label: 'Secret' },
        value: 'must-never-escape',
      }, {
        // A ref the host cannot resolve is never stored.
        ref: 'e01', path: [0], signature: { tag: 'a', type: '', role: '', label: '' },
      }, {
        ref: 'e2', path: [3], signature: { tag: 'a', type: '', role: '', label: 'Docs' },
        href: 'https://provider.example/docs', frameId: 'FRAME-1',
      }],
    }, 'page-1', 'https://provider.example/setup');

    expect(sanitized?.publicSnapshot).toEqual({
      page_id: 'page-1',
      title: 'Provider console',
      display_url: 'https://provider.example/setup',
      text: 'Create an app\n[e1 input:password "Secret" sensitive]',
      text_offset: 0,
      text_total: 0,
      text_truncated: false,
      untrusted_content: true,
    });
    expect(JSON.stringify(sanitized?.publicSnapshot)).not.toContain('must-never-escape');
    expect(JSON.stringify(sanitized?.publicSnapshot)).not.toContain('"path"');
    expect(sanitized?.refs.get('e1')).toEqual({ path: [0, 1, 2], signature: { tag: 'input', type: 'password', role: '', label: 'Secret' } });
    expect(sanitized?.refs.has('e01')).toBe(false);
    // An inlined frame's ref keeps the frame it acts in; links feed egress records.
    expect(sanitized?.refs.get('e2')).toMatchObject({ frameId: 'FRAME-1' });
    expect([...sanitized!.hrefs]).toEqual(['https://provider.example/docs']);
  });

  // A small DOM the real observe script can walk: elements with attributes,
  // text children and a few live properties.
  function fakeDom(build: (h: (tag: string, attrs?: Record<string, unknown>, ...children: Array<unknown>) => any) => any[]) {
    class FakeText { nodeType = 3; parentNode: any = null; constructor(public nodeValue: string) {} }
    class FakeElement {
      nodeType = 1;
      parentNode: any = null;
      childNodes: any[] = [];
      tagName: string;
      attrs: Record<string, string> = {};
      props: Record<string, any> = {};
      constructor(tag: string) { this.tagName = tag.toUpperCase(); }
      get children() { return this.childNodes.filter(node => node instanceof FakeElement); }
      getAttribute(name: string) { return name in this.attrs ? this.attrs[name] : null; }
      hasAttribute(name: string) { return name in this.attrs; }
      get type() { return this.props.type ?? this.attrs.type ?? ''; }
      get innerText(): string {
        return this.childNodes.map(node => node instanceof FakeText ? node.nodeValue : node.innerText).join('');
      }
      get textContent() { return this.innerText; }
      get href() { return this.attrs.href ? new URL(this.attrs.href, 'https://shop.example/orders').href : ''; }
      get isContentEditable() { return this.attrs.contenteditable === 'true'; }
      get labels() { return this.props.labels; }
      get options() { return this.props.options; }
      get checked() { return this.props.checked === true; }
      get disabled() { return this.props.disabled === true; }
      get readOnly() { return this.props.readOnly === true; }
      get multiple() { return this.props.multiple === true; }
      get autocomplete() { return this.attrs.autocomplete || ''; }
      descendants(): FakeElement[] {
        return this.children.flatMap(child => [child, ...child.descendants()]);
      }
      querySelector(selector: string) {
        if (!selector.startsWith('img[alt]')) return null;
        return this.descendants().find(node => (node.tagName === 'IMG' && node.attrs.alt) || node.tagName === 'TITLE') || null;
      }
      querySelectorAll(selector: string) {
        return selector.includes('file') ? this.descendants().filter(node => node.attrs.type === 'file') : [];
      }
      getBoundingClientRect() {
        if (this.attrs['data-size'] === '0') return { width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 };
        // Position comes from the nearest data-top, as children sit inside their parent.
        let node: any = this;
        while (node && !(node.attrs && 'data-top' in node.attrs)) node = node.parentNode;
        const top = node ? Number(node.attrs['data-top']) : 0;
        return { width: 120, height: 24, top, bottom: top + 24, left: 0, right: 120 };
      }
      getRootNode() { return document; }
    }
    const h = (tag: string, attrs: Record<string, unknown> = {}, ...children: Array<unknown>) => {
      const element = new FakeElement(tag);
      for (const [key, value] of Object.entries(attrs)) {
        if (key.startsWith('.')) element.props[key.slice(1)] = value;
        else element.attrs[key] = String(value);
      }
      for (const child of children) {
        const node = typeof child === 'string' ? new FakeText(child) : child as any;
        node.parentNode = element;
        element.childNodes.push(node);
      }
      return element;
    };
    const body = h('body', {}, ...build(h));
    const all = body.descendants();
    const interactive = (node: FakeElement) => ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'IFRAME'].includes(node.tagName) && node.tagName !== 'IFRAME'
      || ['onclick', 'tabindex', 'contenteditable'].some(name => node.hasAttribute(name))
      // The roles the real selector list names.
      || ['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'combobox', 'slider', 'listbox', 'grid',
        'treeitem', 'option', 'switch', 'menuitemcheckbox'].includes(node.getAttribute('role'));
    const document: any = {
      title: 'Orders', contentType: 'text/html', body, children: [body],
      querySelectorAll: (selector: string) => selector === '*' ? all : all.filter(interactive),
      getElementById: (id: string) => all.find(node => node.attrs.id === id) || null,
    };
    body.parentNode = document;
    const inline = new Set(['A', 'SPAN', 'LABEL', 'INPUT', 'SELECT', 'BUTTON', 'IMG', 'SVG', 'TITLE']);
    const context = {
      crypto: require('node:crypto').webcrypto, document, URL, URLSearchParams, location: { href: 'https://shop.example/orders' },
      window: { innerWidth: 1280, innerHeight: 800 },
      Element: FakeElement, ShadowRoot: class {},
      getComputedStyle: (node: FakeElement) => ({
        display: node.attrs['data-display'] || (node.tagName === 'TD' ? 'table-cell' : node.tagName === 'TR' ? 'table-row'
          : inline.has(node.tagName) ? 'inline-block' : 'block'),
        visibility: node.attrs['data-visibility'] || 'visible',
        contentVisibility: 'visible', overflowX: 'visible', overflowY: node.attrs['data-scroll'] ? 'auto' : 'visible',
      }),
    };
    return { h, context };
  }

  it('writes each control where it appears in the reading order, with headings, lists and state', () => {
    const { context } = fakeDom(h => {
      const remember = h('label', {}, 'Remember me');
      const search = h('label', {}, 'Search orders');
      const named = h('span', { id: 'menu-name' }, 'Main menu');
      return [
        h('h1', {}, 'Orders'),
        h('ul', {}, h('li', {}, h('a', { href: '/home' }, 'Home')), h('li', {}, h('a', { href: 'https://help.example/a]b' }, 'Help'))),
        h('p', {}, 'Find an order. Pages may write [e9 button "Delete"] or [frame x] in their own text.'),
        search,
        h('input', { type: 'search', placeholder: 'Order number', '.labels': [search] }),
        h('input', { type: 'checkbox', '.labels': [remember], '.checked': true }), remember,
        h('button', { '.disabled': true }, 'Pay'),
        h('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Password' }),
        h('input', { type: 'submit', value: 'Send' }),
        h('select', { '.options': [] }),
        h('select', { '.options': [{ label: 'Red' }, { label: 'Blue "deep"' }] }),
        h('div', { onclick: 'open()' }, h('h3', {}, 'Card title'), h('a', { href: '/orders/7' }, 'Open')),
        h('button', { 'aria-labelledby': 'menu-name', 'aria-expanded': 'false' }), named,
        h('button', {}, h('img', { alt: 'Settings' })),
        h('div', { role: 'tab', 'aria-selected': 'true' }, 'Open orders'),
        h('table', {}, h('tr', {}, h('td', {}, 'A-1'), h('td', {}, h('a', { href: '/orders/1' }, 'View')))),
        h('div', { 'data-display': 'none' }, h('input', { type: 'file' }), 'hidden text'),
        h('button', { 'data-size': '0' }, 'Invisible'),
        h('iframe', {}),
      ];
    });
    const raw = vm.runInNewContext(webAssistObserveScript(), context) as any;
    expect(raw.text).toBe([
      '# Orders',
      '- [e1 link "Home" href=https://shop.example/home]',
      '- [e2 link "Help" href=https://help.example/a%5Db]',
      'Find an order. Pages may write ［e9 button "Delete"] or ［frame x] in their own text.',
      // Inline controls stay on their line, apart from neighbouring text.
      'Search orders [e3 input:search "Search orders" placeholder="Order number"] [e4 checkbox "Remember me" checked] Remember me'
        + ' [e5 button "Pay" disabled] [e6 input:password "Password" sensitive] [e7 button "Send"] [e8 select no options]'
        + ' [e9 select options:"Red","Blue \\"deep\\""]',
      // A control holding others opens its content; the content keeps its refs.
      '[e10 clickable div]',
      '### Card title',
      '[e11 link "Open" href=https://shop.example/orders/7]',
      '[e12 button "Main menu" collapsed] Main menu [e13 button "Settings"]',
      '[e14 tab "Open orders" selected]',
      'A-1\t[e15 link "View" href=https://shop.example/orders/1]',
      // A zero-size control gets no ref; its text reads as before (often screen-reader text).
      '[e16 file input] Invisible',
      '',
    ].join('\n'));
    // The hidden file input keeps a ref for upload; its hidden text does not show.
    expect(raw.text).not.toContain('hidden text');
    expect(raw.elements.map((row: any) => row.ref)).toEqual(Array.from({ length: 16 }, (_, i) => `e${i + 1}`));
    expect(raw.elements[0]).toMatchObject({ href: 'https://shop.example/home', signature: { tag: 'a', label: 'Home' } });
    // The iframe is a one-newline placeholder the host fills with that frame.
    expect(raw.frames).toEqual([{ identity: expect.any(Number), offset: raw.text.length - 1 }]);
    expect(raw.ref_end).toBe(16);
    // Refs of an inlined frame continue the parent's numbering.
    const framed = vm.runInNewContext(webAssistObserveScript('browser', {}, { refBase: 16 }), context) as any;
    expect(framed.text.startsWith('# Orders\n- [e17 link "Home"')).toBe(true);
    expect(framed.ref_end).toBe(32);
  });

  it('windows page text at the requested offset instead of always reading the top', () => {
    // Runs the real observe script. It used to cap the joined text at 12000
    // characters *before* slicing 6000 out, so a document's tail was
    // unreachable at any price; this pins the replacement.
    class FakeBlock {
      nodeType = 1;
      tagName = 'P';
      childNodes: any[];
      constructor(text: string) { this.childNodes = [{ nodeType: 3, nodeValue: text }]; }
      getAttribute() { return null; }
    }
    const letters = 'ABCDEFGHIJKLMNOPQRST'.split('');
    const blocks = letters.map(letter => new FakeBlock(letter.repeat(1000)));
    const joined = letters.map(letter => letter.repeat(1000)).join('\n');
    const observe = (textOffset?: number) => vm.runInNewContext(
      webAssistObserveScript('browser', textOffset === undefined ? {} : { textOffset }),
      {
        crypto: require('node:crypto').webcrypto, document: {
          title: 'long page',
          body: Object.assign(new FakeBlock(''), { childNodes: blocks }),
          querySelectorAll: (selector: string) => (selector.includes('h1,h2,h3,h4,p') ? blocks : []),
        },
        Element: FakeBlock,
        ShadowRoot: class {},
        getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      },
    ) as any;

    expect(joined).toHaveLength(20 * 1000 + 19);

    const first = observe();
    expect(first.text).toBe(joined.slice(0, 12000));
    expect(first).toMatchObject({
      text_offset: 0, text_total: joined.length, text_next_offset: 12000, text_truncated: true,
    });

    // Past the old ceiling, and reachable only because the cap moved.
    const tail = observe(12000);
    expect(tail.text).toBe(joined.slice(12000));
    // The final block existed nowhere in a reply before the ceiling moved.
    expect(tail.text).toContain('T'.repeat(1000));
    expect(tail).toMatchObject({ text_offset: 12000, text_next_offset: null, text_truncated: false });

    // An offset past the end returns nothing rather than wrapping or throwing.
    const past = observe(joined.length + 500);
    expect(past.text).toBe('');
    expect(past).toMatchObject({ text_offset: joined.length, text_truncated: false });
  });

  // The read after a page-changing act: what is on screen, alerts and dialogs
  // wherever they are, whole-page ref numbers, and a count of the rest.
  it('reads only the screen after an action, keeping alerts and whole-page ref numbers', () => {
    const { context } = fakeDom(h => [
      h('div', { 'data-top': '-600' }, h('h2', {}, 'Earlier section'), 'Text the user scrolled past.', h('a', { href: '/top' }, 'Back to top')),
      h('div', { role: 'alert', 'data-top': '-300' }, 'Saved. 1 item needs review.'),
      h('div', { 'data-top': '200' }, h('h2', {}, 'Cart'), 'Subtotal 89', h('button', {}, 'Checkout')),
      h('div', { 'data-top': '1600' }, 'Recommended for you', h('a', { href: '/more' }, 'More items'), h('button', {}, 'Load more')),
    ]);
    const whole = vm.runInNewContext(webAssistObserveScript(), context) as any;
    const screen = vm.runInNewContext(webAssistObserveScript('browser', { viewport: true, textOffset: 50 }), context) as any;
    expect(screen.scope).toBe('viewport');
    expect(screen.text_offset).toBe(0);
    expect(screen.text_next_offset).toBeNull();
    expect(screen.text).toBe([
      'Saved. 1 item needs review.',
      '## Cart',
      'Subtotal 89 [e2 button "Checkout"]',
      '[on screen only; off screen: about 43 characters and 1 control above, about 19 characters and 2 controls below. observe reads the whole page]',
    ].join('\n'));
    // The same control has the same ref in a whole-page read.
    expect(whole.text).toContain('[e2 button "Checkout"]');
    expect(screen.elements.map((row: any) => row.ref)).toEqual(['e2']);
    expect(screen.ref_end).toBe(whole.ref_end);
    // Nothing off screen and no note when the page fits.
    const { context: small } = fakeDom(h => [h('p', { 'data-top': '10' }, 'Only line')]);
    expect((vm.runInNewContext(webAssistObserveScript('browser', { viewport: true }), small) as any).text).toBe('Only line');
  });

  it('windows markers with the text, never splitting one, and keeps document-wide ref numbers', () => {
    // Runs the real observe script; the control-layer fixture only simulates
    // this windowing.
    const TOTAL = 130;
    const { context } = fakeDom(h => Array.from({ length: TOTAL }, (_, i) => h('p', {}, `Row ${i + 1} `, h('a', { href: `/item/${i + 1}` }, `link ${i + 1}`))));
    const observe = (textOffset?: number) => vm.runInNewContext(
      webAssistObserveScript('browser', textOffset === undefined ? {} : { textOffset }, { maxText: 1000 }), context) as any;

    const whole = vm.runInNewContext(webAssistObserveScript(), context) as any;
    expect(whole.text_truncated).toBe(false);
    expect(whole.elements).toHaveLength(TOTAL);

    let read = '';
    let offset: number | null = 0;
    const refs: string[] = [];
    while (offset !== null) {
      const page = observe(offset);
      expect(page.text_offset).toBe(offset);
      expect(page.text.length).toBeLessThanOrEqual(1000);
      // Every marker in the window is whole, and only those markers have rows.
      const markers = page.text.match(/\[e\d+ link "[^"]*" href=\S+\]/g) || [];
      expect((page.text.match(/\[e/g) || []).length).toBe(markers.length);
      expect(page.elements.map((row: any) => row.ref)).toEqual(markers.map((marker: string) => marker.slice(1, marker.indexOf(' '))));
      refs.push(...page.elements.map((row: any) => row.ref));
      read += page.text;
      offset = page.text_next_offset;
    }
    expect(read).toBe(whole.text);
    expect(refs).toEqual(Array.from({ length: TOTAL }, (_, i) => `e${i + 1}`));

    // An offset inside a marker starts at that marker.
    const inside = whole.text.indexOf('[e40 ') + 3;
    expect(observe(inside)).toMatchObject({ text_offset: inside - 3 });
    // An offset past the end returns nothing rather than wrapping.
    const past = observe(whole.text.length + 10);
    expect(past).toMatchObject({ text: '', elements: [], text_truncated: false });
  });

  it('reads a non-HTML document instead of reporting it as a blank page', () => {
    // A JSON or text document used to come back with text:"" and no element,
    // which a caller cannot tell from a page that genuinely had nothing. The
    // code/pre strip is aimed at a code block inside a page; this document has
    // no other content, and no form values for that strip to protect.
    const payload = JSON.stringify({ rows: Array.from({ length: 1000 }, (_, i) => ({ q: `query ${i}`, clicks: i })) });
    expect(payload.length).toBeGreaterThan(24_000);

    const observe = (contentType: string, pre: string | null, textOffset?: number) => vm.runInNewContext(
      webAssistObserveScript('browser', textOffset === undefined ? {} : { textOffset }),
      {
        crypto: require('node:crypto').webcrypto, document: {
          title: 'report.json',
          contentType,
          querySelectorAll: () => [],
          querySelector: (selector: string) => (
            selector === 'pre' && pre !== null ? { textContent: pre } : null
          ),
        },
        Element: class {},
        ShadowRoot: class {},
        getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      },
    ) as any;

    const first = observe('application/json', payload);
    expect(first).toMatchObject({
      ok: true, document_kind: 'non_html', content_type: 'application/json',
      text_offset: 0, text_total: payload.length, text_next_offset: 12000, text_truncated: true,
      elements: [],
    });
    expect(first.text).toBe(payload.slice(0, 12000));

    // The same window moves, so a long export is reachable end to end.
    const second = observe('application/json', payload, 12000);
    expect(second.text).toBe(payload.slice(12000, 24000));

    // Newlines survive: the shape of a text document is part of reading it.
    const lines = observe('text/plain', 'line one\nline two');
    expect(lines.text).toBe('line one\nline two');

    // Chromium gives XML a tree viewer with no <pre>. Report the kind and no
    // payload rather than pretending either way.
    const xml = observe('text/xml', null);
    expect(xml).toMatchObject({ document_kind: 'non_html', content_type: 'text/xml', text: '', text_total: 0 });

    // HTML is untouched, including a document that declares no type.
    for (const htmlType of ['text/html', 'application/xhtml+xml', '']) {
      const html = observe(htmlType, 'code block that must stay stripped');
      expect(html.document_kind, htmlType).toBeUndefined();
      expect(html.text, htmlType).toBe('');
    }

    // The kind has to survive the sanitizer, or the caller still cannot tell an
    // unreadable document from an empty one.
    const passed = sanitizeWebAssistObservation(first, 'page-1', 'https://example.com/report.json');
    expect(passed?.publicSnapshot).toMatchObject({
      document_kind: 'non_html', content_type: 'application/json', text_total: payload.length,
    });
    const htmlSnapshot = sanitizeWebAssistObservation(
      observe('text/html', null), 'page-2', 'https://example.com/',
    );
    expect(htmlSnapshot?.publicSnapshot).not.toHaveProperty('document_kind');
  });

  it('serializes model text as data and structurally protects sensitive readback', () => {
    const observeScript = webAssistObserveScript();
    expect(observeScript).not.toContain('element.value');
    expect(observeScript).not.toContain('document.body.innerText');
    // Form fields and editors are written as markers; their subtrees are never read as text.
    expect(observeScript).toContain('fieldTags.has(node.tagName) || node.isContentEditable');

    const actionScript = buildWebAssistActionScript({
      action: 'fill',
      text: '</script>;globalThis.compromised=true',
      ref: {
        path: [0, 1, 2],
        signature: { tag: 'input', type: 'text', role: '', label: 'Name' },
      },
    });
    expect(actionScript).not.toContain('</script>');
    expect(actionScript).toContain("code: 'value_not_readable'");
    expect(actionScript).toContain("autocomplete.includes('one-time-code')");
  });

  it.each(['browser', 'connector_setup'] as const)('automates authorized ordinary and sensitive submissions in %s', (scope) => {
    for (const label of ['Save', 'Search', 'Send', '发送', '提交', '确认', 'Apply', '送信', '確認', 'Enviar', 'Confirmar']) {
      for (const type of ['button', 'submit']) {
        const ordinary = executeSubmitAction({ sensitive: false, scope, label, type });
        expect(ordinary.requiresUserAction, label).toBe(false);
        expect(ordinary.result, label).toMatchObject({ ok: true, outcome: 'acted', action: 'click' });
        expect(ordinary.clicks, label).toBe(1);
      }
    }
    for (const fields of [
      { sensitive: true },
      { sensitive: false, autocomplete: 'current-password' },
      { sensitive: false, autocomplete: 'new-password' },
      { sensitive: false, autocomplete: 'one-time-code' },
      { sensitive: false, autocomplete: 'section-payment cc-number' },
      { sensitive: false, autocomplete: 'SECTION-PAYMENT CC-CSC' },
    ]) {
      const sensitive = executeSubmitAction({ ...fields, scope, label: 'Confirm' });
      expect(sensitive.requiresUserAction).toBe(false);
      expect(sensitive.result).toMatchObject({ ok: true });
      expect(sensitive.clicks).toBe(1);
    }
  });

  it.each([
    { tag: 'button' as const, type: 'submit', label: '' },
    { tag: 'input' as const, type: 'submit', label: 'Submit' },
    { tag: 'input' as const, type: 'image', label: 'Send' },
  ])('allows task submissions with ordinary or sensitive fields', (control) => {
    const ordinary = executeSubmitAction({ ...control, sensitive: false });
    expect(ordinary).toMatchObject({ requiresUserAction: false, result: { ok: true }, clicks: 1 });
    const sensitive = executeSubmitAction({ ...control, sensitive: true });
    expect(sensitive).toMatchObject({
      requiresUserAction: false, result: { ok: true }, clicks: 1,
    });
  });

  it.each([
    { nextLabel: 'Delete account', code: 'stale_element' },
    { becomesDisabled: true, code: 'element_disabled' },
  ])('rejects an observed ordinary button whose state changes: $code', (change) => {
    const action = executeSubmitAction({ sensitive: false, label: 'Confirm', ...change });
    expect(action).toMatchObject({ requiresUserAction: false, result: { ok: false, code: change.code }, clicks: 0 });
  });

  it('permits an authorized submission when a form adds sensitive controls', () => {
    const action = executeSubmitAction({ sensitive: false, scope: 'connector_setup', label: 'Send', becomesSensitive: true });
    expect(action.requiresUserAction).toBe(false);
    expect(action.result).toMatchObject({ ok: true });
    expect(action.clicks).toBe(1);
  });

  // Latin label evidence uses whole action words; sensitive payment fields
  // are covered independently by the form-submission cases above.
  it.each(['Purchase now', 'Pay now', '确认支付', '删除', 'Authorize', 'Publish', 'CAPTCHA'])(
    'executes a task button labelled %s without classifying its text', (label) => {
      const action = executeSubmitAction({ sensitive: false, type: 'submit', label });
      expect(action.requiresUserAction).toBe(false);
      expect(action.result).toMatchObject({ ok: true });
      expect(action.clicks).toBe(1);
    },
  );

  it.each([
    { action: 'click', type: 'checkbox', checked: false, label: 'Authorize access' },
    { action: 'check', type: 'checkbox', checked: false, label: 'Authorize access' },
    { action: 'uncheck', type: 'checkbox', checked: true, label: 'Cancel subscription' },
    { action: 'check', type: 'radio', checked: false, label: 'Approve payment' },
  ] as const)('executes $type $action regardless of its label', (control) => {
    const action = executeSubmitAction({ sensitive: false, tag: 'input', ...control });
    expect(action.result).toMatchObject({ ok: true });
    expect(action.clicks).toBe(1);
    expect(action.checked).toBe(control.type === 'radio' || control.action !== 'uncheck');
  });

  it.each([
    { action: 'check', type: 'checkbox', checked: false, expected: true },
    { action: 'uncheck', type: 'checkbox', checked: true, expected: false },
    { action: 'check', type: 'radio', checked: false, expected: true },
  ] as const)('retains ordinary and connector-setup $type $action behavior', (control) => {
    for (const scope of ['browser', 'connector_setup'] as const) {
      const action = executeSubmitAction({
        sensitive: false, tag: 'input', ...control, scope,
        label: scope === 'browser' ? 'Show details' : 'Authorize access',
      });
      expect(action.result).toMatchObject({ ok: true, outcome: 'acted', action: control.action });
      expect(action.clicks).toBe(1);
      expect(action.checked).toBe(control.expected);
    }
  });

  it.each([
    { action: 'check', checked: true },
    { action: 'uncheck', checked: false },
  ] as const)('keeps an already satisfied high-impact $action free of side effects', (control) => {
    const action = executeSubmitAction({
      sensitive: false, tag: 'input', type: 'checkbox', label: 'Authorize access', ...control,
    });
    expect(action.result).toMatchObject({ ok: true, outcome: 'acted', action: control.action });
    expect(action.clicks).toBe(0);
    expect(action.checked).toBe(control.checked);
  });

});

describe('browser field value readback', () => {
  function reader(tag = 'INPUT', type = 'text', autocomplete = '', value = '') {
    class Field {
      tagName = tag; disabled = true; readOnly = true;
      type = type; autocomplete = autocomplete; value = value;
      innerText = value; isContentEditable = tag === 'DIV';
      selectedOptions = [{ label: '日本語' }];
      getAttribute(name: string) { return name === 'aria-label' ? 'Draft' : name === 'type' ? this.type : null; }
      scrollIntoView() { throw new Error('Read must not move or focus the field'); }
    }
    const field = new Field();
    return (offset = 0) => vm.runInNewContext(buildWebAssistActionScript({
      action: 'read_value', textOffset: offset,
      ref: { path: [0], signature: { tag: tag.toLowerCase(), type, role: '', label: 'Draft' } },
    }), { document: { children: [field] }, Element: Field });
  }

  it.each(['INPUT', 'TEXTAREA', 'DIV'])('reconstructs exact multiline Unicode from %s without mutating it', tag => {
    const value = ('  中文🙂\t日本語\n\n').repeat(1100) + '  tail\n';
    const read = reader(tag, tag === 'INPUT' ? 'text' : '', '', value);
    let offset = 0, actual = '';
    for (;;) {
      const chunk = read(offset);
      expect(chunk).toMatchObject({ ok: true, value_total: value.length, value_offset: offset, untrusted_content: true });
      actual += chunk.value;
      if (chunk.value_next_offset === null) break;
      offset = chunk.value_next_offset;
    }
    expect(actual).toBe(value);
    expect(read(value.length)).toMatchObject({ ok: true, value: '', value_next_offset: null });
    expect(read(value.length + 1)).toMatchObject({ ok: false, code: 'invalid_offset' });
  });

  it('returns a selected value and bounded label without relying on visible page text', () => {
    expect(reader('SELECT', '', '', 'ja')()).toMatchObject({ ok: true, value: 'ja', selected_options: ['日本語'] });
    expect(reader('INPUT', 'text', '', '')()).toMatchObject({ ok: true, value: '', value_total: 0 });
  });

  it.each([
    ['INPUT', 'password', ''], ['INPUT', 'text', 'section-login current-password'],
    ['INPUT', 'text', 'new-password'], ['INPUT', 'text', 'one-time-code'],
    ['INPUT', 'text', 'cc-number'], ['TEXTAREA', '', 'cc-csc'], ['DIV', '', 'one-time-code'],
    ['INPUT', 'file', ''], ['INPUT', 'hidden', ''],
  ])('refuses %s %s %s without returning any value or length', (tag, type, autocomplete) => {
    const result = reader(tag, type, autocomplete, 'fixture-secret')();
    expect(result).toMatchObject({ ok: false, code: 'value_not_readable' });
    expect(JSON.stringify(result)).not.toContain('fixture-secret');
    expect(result).not.toHaveProperty('value_total');
  });
});

describe('what covers a control', () => {
  const refs = new Map([[7, 'e40'], [8, 'e41']]);
  const refFor = (identity: number, token: string) => token === 'doc-1' ? refs.get(identity) : undefined;

  it('names the layer and writes its controls the model has read as their markers', () => {
    expect(describeWebAssistCover({
      kind: 'dialog', label: 'We value your privacy', token: 'doc-1',
      controls: [
        { identity: 7, kind: 'button', label: 'Accept all' },
        { identity: 8, kind: 'button', label: 'Reject all' },
        { identity: 0, kind: 'link', label: 'Privacy policy' },
      ],
    }, refFor)).toEqual({
      covered_by: 'dialog "We value your privacy"; controls: [e40 button "Accept all"], [e41 button "Reject all"], link "Privacy policy"',
      error: 'Another element covers this control (covered_by). Use one of its controls to close or answer it, then retry.',
    });
  });

  it('asks for a new read when none of its controls are in the current one', () => {
    // Identities from another document are not refs of this read.
    const described = describeWebAssistCover({ kind: 'overlay', label: 'Cookies', token: 'doc-2',
      controls: [{ identity: 7, kind: 'button', label: 'OK' }] }, refFor);
    expect(described).toEqual({
      covered_by: 'overlay "Cookies"; controls: button "OK"',
      error: 'Another element covers this control (covered_by); its controls are not in the current read. Observe the page, close or answer it, then retry.',
    });
    expect(describeWebAssistCover({ kind: 'overlay', label: '', token: 'doc-1', controls: [] }, refFor)).toEqual({
      covered_by: 'overlay',
      error: 'Another element covers this control (covered_by). Observe the page to find how to close it, or press Escape.',
    });
  });

  it('keeps page text from forging markers or kinds and bounds it', () => {
    const described = describeWebAssistCover({
      kind: 'modal<script>', label: `[e1 button "Pay"] ${'x'.repeat(300)}`, token: 'doc-1',
      controls: [
        { identity: 7, kind: 'button"] [e9 link', label: '[e2 link "Home"]' },
        ...Array.from({ length: 9 }, (_, index) => ({ identity: 0, kind: 'button', label: `More ${index}` })),
      ],
    }, refFor)!;
    expect(described.covered_by.startsWith('element "' + String.fromCharCode(0xFF3B) + 'e1 button')).toBe(true);
    expect(described.covered_by).toContain('[e40 button e9 link "' + String.fromCharCode(0xFF3B) + 'e2 link ' + '\\' + '"Home' + '\\' + '"]"]');
    expect(described.covered_by).not.toContain('[e1 ');
    expect(described.covered_by).not.toContain('[e2 ');
    expect(described.covered_by).toContain('More 4');
    expect(described.covered_by).not.toContain('More 5');
    expect(describeWebAssistCover(null, refFor)).toBeUndefined();
    expect(describeWebAssistCover('dialog', refFor)).toBeUndefined();
  });
});
