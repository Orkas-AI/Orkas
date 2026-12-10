import { describe, expect, it, vi } from 'vitest';

import { safeExternalUserActionUrl } from '../../src/main/util/window-security';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { _safeHref, _opensInTaskBrowser, _openUserLink } = require('../../src/renderer/modules/utils.js') as {
  _safeHref: (value: string) => string;
  _opensInTaskBrowser: (event: object, anchor: object, href: string) => boolean;
  _openUserLink: (event: object, anchor: object, href: string) => Promise<unknown>;
};

describe('cross-layer external link policy', () => {
  it('keeps renderer and main allow-lists aligned for valid user-clicked links', () => {
    for (const value of [
      'https://example.com/path',
      'http://example.com/path',
      'mailto:alice@example.com',
      'tel:+8613800138000',
      'sms:+8613800138000',
      'callto:+1-555-0100',
      'xmpp:alice@example.com',
    ]) {
      expect(_safeHref(value), value).toBe(value);
      expect(safeExternalUserActionUrl(value), value).toBe(value);
    }
  });

  it('keeps private resources and ambiguous paths out of top-level links', () => {
    for (const value of [
      'chat-media://local/Users/test/note.txt',
      'chat-app://cid/a/b/index.html',
      'kb-file://kb/private.pdf',
      'blob:https://example.com/id',
      'file:///etc/passwd',
      './relative/path',
      '../relative/path',
      '/absolute/path',
    ]) {
      expect(_safeHref(value), value).toBe('');
      expect(safeExternalUserActionUrl(value), value).toBeNull();
    }
  });

  it('reserves hash anchors for renderer-local handling', () => {
    expect(_safeHref('#details')).toBe('#details');
    expect(safeExternalUserActionUrl('#details')).toBeNull();
  });
});

// 2026-11-27 (browser proposal D4). The real DOM selector is exercised by the
// chat-link E2E; here the anchor reports whether it sits in a task message.
function anchor(inTranscript: boolean) {
  return { closest: (selector: string) => (inTranscript && selector === '#chat-history .markdown-body' ? {} : null) };
}
const click = (extra: Record<string, unknown> = {}) => ({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...extra });

describe('transcript links in the task browser', () => {
  it('sends only plain primary clicks on web links in a task message to the task browser', () => {
    for (const href of ['https://example.com/a', 'http://localhost:5173/', 'HTTPS://EXAMPLE.COM/']) {
      expect(_opensInTaskBrowser(click(), anchor(true), href), href).toBe(true);
    }
    for (const extra of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }]) {
      expect(_opensInTaskBrowser(click(extra), anchor(true), 'https://example.com/'), JSON.stringify(extra)).toBe(false);
    }
    for (const href of ['mailto:alice@example.com', 'tel:+8613800138000', 'javascript:alert(1)', 'data:text/html,x',
      'file:///etc/passwd', 'https:example.com', '//example.com/a', 'chat-app://cid/a/index.html', '#details']) {
      expect(_opensInTaskBrowser(click(), anchor(true), href), href).toBe(false);
    }
    expect(_opensInTaskBrowser(click(), anchor(false), 'https://example.com/')).toBe(false);
  });

  it('uses the default browser whenever the task browser does not take the link', async () => {
    const original = (globalThis as any).window;
    const run = async (openChatLink: unknown, event = click(), inTranscript = true) => {
      const invoke = vi.fn(async () => ({ ok: true }));
      (globalThis as any).window = { orkas: { invoke }, ...(openChatLink ? { WebAssist: { openChatLink } } : {}) };
      await _openUserLink(event, anchor(inTranscript), 'https://example.com/docs');
      return invoke.mock.calls.filter(([channel]) => channel === 'auth.openExternal').map(([, payload]) => payload);
    };
    try {
      expect(await run(async () => true)).toEqual([]);
      for (const outcome of [async () => false, async () => { throw new Error('open failed'); }, () => { throw new Error('sync failure'); }]) {
        expect(await run(outcome)).toEqual([{ url: 'https://example.com/docs' }]);
      }
      const unused = vi.fn(async () => true);
      expect(await run(unused, click({ shiftKey: true }))).toEqual([{ url: 'https://example.com/docs' }]);
      expect(await run(unused, click(), false)).toEqual([{ url: 'https://example.com/docs' }]);
      expect(unused).not.toHaveBeenCalled();
      expect(await run(null)).toEqual([{ url: 'https://example.com/docs' }]);
    } finally {
      (globalThis as any).window = original;
    }
  });
});
