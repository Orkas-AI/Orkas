import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  attachWebAssistPageErrors, configureWebAssistPageErrorRequests, sameWebAssistSite, takeWebAssistPageErrors,
  PAGE_ERROR_BUFFER, PAGE_ERRORS_PER_OBSERVE,
} from '../../../src/main/features/web_assist_page_errors';

let nextId = 1000;
function tab(url: string) {
  let current = url;
  let destroyed = false;
  const contents = Object.assign(new EventEmitter(), {
    id: nextId++, getURL: () => current, isDestroyed: () => destroyed,
  });
  attachWebAssistPageErrors(contents as never);
  return {
    contents,
    console: (message: string, sourceId = '', level = 'error', lineNumber = 0) =>
      contents.emit('console-message', { level, message, sourceId, lineNumber }),
    navigate: (next: string) => { current = next; contents.emit('did-start-navigation', {}, next, false, true); },
    destroy: () => { destroyed = true; contents.emit('destroyed'); },
    take: () => takeWebAssistPageErrors(contents as never),
  };
}
function session() {
  const handlers: Record<string, (details: any) => void> = {};
  const ses = { webRequest: {
    onErrorOccurred: (_filter: unknown, fn: any) => { handlers.error = fn; },
    onCompleted: (_filter: unknown, fn: any) => { handlers.completed = fn; },
  } };
  configureWebAssistPageErrorRequests(ses as never);
  return handlers;
}

// The caller needs the failures that break this page, not every log line or
// third-party tracker; the oracle is what an observe would report.
describe('task browser page errors', () => {
  it('keeps error reports within the tenant on a shared hosting suffix', () => {
    const page = tab('https://one.github.io/');
    page.console('Other site', 'https://two.github.io/script.js');
    page.console('Own site', 'https://assets.one.github.io/script.js');
    expect(page.take().page_errors?.map(error => error.type === 'console' && error.message)).toEqual(['Own site']);
  });

  it('reports own-site console errors and failed requests once, newest first', () => {
    const page = tab('http://localhost:5173/settings');
    const requests = session();
    page.console('debug detail', 'http://localhost:5173/app.js', 'info');
    page.console('Uncaught TypeError: price is undefined', 'http://localhost:5173/src/app.js', 'error', 42);
    page.console('ad slot failed', 'https://ads.example-cdn.net/tag.js');
    // Completed requests carry error 'net::OK' in Electron 42 (2026-11-27 Electron run).
    requests.completed({ webContentsId: page.contents.id, url: 'http://localhost:8080/api/items', method: 'GET', resourceType: 'xhr', statusCode: 500, error: 'net::OK' });
    requests.completed({ webContentsId: page.contents.id, url: 'http://localhost:5173/logo.png', method: 'GET', resourceType: 'image', statusCode: 200 });
    requests.completed({ webContentsId: page.contents.id, url: 'https://tracker.example.net/p.gif', method: 'GET', resourceType: 'image', statusCode: 404 });
    requests.completed({ webContentsId: page.contents.id, url: 'http://localhost:5173/beacon', method: 'POST', resourceType: 'ping', statusCode: 404 });
    requests.error({ webContentsId: page.contents.id, url: 'http://localhost:5173/old', method: 'GET', resourceType: 'xhr', error: 'net::ERR_ABORTED' });
    requests.error({ webContentsId: page.contents.id, url: 'http://localhost:5173/bg.jpg', method: 'GET', resourceType: 'image', error: 'net::ERR_CONNECTION_REFUSED' });
    requests.completed({ webContentsId: 999_999, url: 'http://localhost:5173/x', method: 'GET', resourceType: 'xhr', statusCode: 500 });

    expect(page.take()).toEqual({ page_errors: [
      { type: 'request', status: 'ERR_CONNECTION_REFUSED', method: 'GET', url: 'http://localhost:5173/bg.jpg', resource: 'image' },
      { type: 'request', status: 500, method: 'GET', url: 'http://localhost:8080/api/items', resource: 'xhr' },
      { type: 'console', message: 'Uncaught TypeError: price is undefined', source: 'http://localhost:5173/src/app.js:42' },
    ] });
    // Already reported errors are not repeated; a recurrence is new again, counted.
    expect(page.take()).toEqual({});
    page.console('Uncaught TypeError: price is undefined', 'http://localhost:5173/src/app.js', 'error', 42);
    expect(page.take()).toEqual({ page_errors: [
      { type: 'console', message: 'Uncaught TypeError: price is undefined', source: 'http://localhost:5173/src/app.js:42', count: 2 },
    ] });
  });

  it('bounds what it keeps and reports, and redacts URLs', () => {
    const page = tab('https://shop.example.com/admin');
    const requests = session();
    for (let i = 0; i < PAGE_ERROR_BUFFER + 7; i++) page.console(`error ${i} ${'x'.repeat(400)}`);
    requests.completed({ webContentsId: page.contents.id, url: 'https://api.example.com/v1?token=abc123&item=7', method: 'GET', resourceType: 'xhr', statusCode: 401 });
    const result = page.take();
    expect(result.page_errors).toHaveLength(PAGE_ERRORS_PER_OBSERVE);
    expect(result.page_errors_more).toBe(PAGE_ERROR_BUFFER - PAGE_ERRORS_PER_OBSERVE);
    expect(result.page_errors![0]).toEqual({ type: 'request', status: 401, method: 'GET',
      url: 'https://api.example.com/v1?token=%5Bredacted%5D&item=7', resource: 'xhr' });
    for (const entry of result.page_errors!.slice(1)) expect((entry as any).message.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(result)).not.toContain('abc123');
  });

  it('starts a new list for a new document but keeps its own load failure', () => {
    const page = tab('http://localhost:3000/a');
    const requests = session();
    page.console('old page error');
    page.navigate('http://localhost:3000/b');
    requests.completed({ webContentsId: page.contents.id, url: 'http://localhost:3000/b', method: 'GET', resourceType: 'mainFrame', statusCode: 404 });
    expect(page.take()).toEqual({ page_errors: [
      { type: 'request', status: 404, method: 'GET', url: 'http://localhost:3000/b', resource: 'mainFrame' },
    ] });
    page.destroy();
    requests.completed({ webContentsId: page.contents.id, url: 'http://localhost:3000/c', method: 'GET', resourceType: 'xhr', statusCode: 500 });
    expect(page.take()).toEqual({});
  });

  // 2026-11-28: a task page carries about ten module teardown listeners; one
  // more from this module logged MaxListenersExceededWarning in the dialogs E2E.
  it('adds no teardown listener and keeps ignoring a destroyed page after others attach', () => {
    const page = tab('http://localhost:3000/a');
    const requests = session();
    expect(page.contents.listenerCount('destroyed')).toBe(0);
    page.destroy();
    const next = tab('http://localhost:3000/b');
    requests.completed({ webContentsId: page.contents.id, url: 'http://localhost:3000/a', method: 'GET', resourceType: 'xhr', statusCode: 500 });
    requests.completed({ webContentsId: next.contents.id, url: 'http://localhost:3000/b', method: 'GET', resourceType: 'xhr', statusCode: 503 });
    expect(page.take()).toEqual({});
    expect(next.take()).toEqual({ page_errors: [
      { type: 'request', status: 503, method: 'GET', url: 'http://localhost:3000/b', resource: 'xhr' },
    ] });
  });

  it('treats subdomains, ports and common second-level suffixes as one site', () => {
    expect(sameWebAssistSite('https://shop.example.com/', 'https://api.example.com/x')).toBe(true);
    expect(sameWebAssistSite('http://localhost:5173/', 'http://localhost:8080/api')).toBe(true);
    expect(sameWebAssistSite('https://www.example.co.uk/', 'https://cdn.example.co.uk/a.js')).toBe(true);
    expect(sameWebAssistSite('https://www.example.co.uk/', 'https://www.other.co.uk/a.js')).toBe(false);
    expect(sameWebAssistSite('http://192.168.1.5:3000/', 'http://192.168.1.6:3000/')).toBe(false);
    expect(sameWebAssistSite('https://example.com/', 'https://example.org/')).toBe(false);
    expect(sameWebAssistSite('https://example.com/', 'chrome-extension://abc/x.js')).toBe(false);
    expect(sameWebAssistSite('about:blank', 'https://example.com/')).toBe(false);
  });
});
