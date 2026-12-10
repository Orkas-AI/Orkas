import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  forgetLocalPages,
  grantLocalPage,
  localPageFilePath,
  localPageUrl,
  localPageUrlInGrant,
  serveLocalPage,
} from '../../../src/main/features/web_assist_local_page';

// 2026-11-30 (requester-confirmed boundary): a local HTML page opened from its
// preview in the task browser reaches only its own folder, under the preview's
// sandbox. These cases read real files through the real handler.
let base: string;
let site: string;
// Node gives custom schemes an opaque `origin`; Chromium's standard scheme uses scheme://host.
const origin = (url: string) => `orkas-page://${new URL(url).host}`;
const get = (userId: string, url: string, init?: RequestInit) => serveLocalPage(userId, new Request(url, init));

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-local-page-')));
  site = path.join(base, 'design');
  fs.mkdirSync(path.join(site, 'css'), { recursive: true });
  fs.mkdirSync(path.join(site, '.git'));
  fs.writeFileSync(path.join(site, 'index.html'), '<!doctype html><link rel="stylesheet" href="css/site.css"><h1>首页</h1>');
  fs.writeFileSync(path.join(site, 'pricing.htm'), '<h1>Pricing</h1>');
  fs.writeFileSync(path.join(site, 'css', 'site.css'), 'h1 { color: rgb(1, 2, 3); }');
  fs.writeFileSync(path.join(site, 'app.mjs'), 'export const ready = true;');
  fs.writeFileSync(path.join(site, 'data.json'), '{"plans":3}');
  fs.writeFileSync(path.join(site, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(site, 'notes.txt'), 'not a web asset');
  fs.writeFileSync(path.join(site, '.env'), 'TOKEN=secret');
  fs.writeFileSync(path.join(site, '.git', 'config'), '[core]');
  fs.mkdirSync(path.join(site, '.drafts'));
  fs.writeFileSync(path.join(site, '.drafts', 'old.css'), 'draft');
  fs.writeFileSync(path.join(site, '.config.json'), '{"key":"secret"}');
  fs.writeFileSync(path.join(base, 'secret.css'), 'outside the folder');
  fs.writeFileSync(path.join(base, 'other.html'), '<h1>Other</h1>');
  fs.symlinkSync(path.join(base, 'secret.css'), path.join(site, 'escape.css'));
});

afterEach(forgetLocalPages);
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe('local pages in the task browser', () => {
  it('serves the page and its folder under the preview sandbox, scoped to its own origin', async () => {
    const granted = grantLocalPage('user-a', path.join(site, 'index.html'));
    expect(granted).toMatchObject({ ok: true, path: path.join(site, 'index.html') });
    const url = (granted as { url: string }).url;
    expect(url).toMatch(/^orkas-page:\/\/[0-9a-f]{32}\/index\.html$/);

    const page = await get('user-a', url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<h1>首页</h1>');
    const csp = page.headers.get('content-security-policy')!;
    expect(csp).toContain('sandbox allow-scripts allow-forms allow-downloads allow-popups allow-modals');
    expect(csp).not.toContain('allow-same-origin');
    // Local loads name only this page's origin, never the preview's or another grant's.
    expect(csp).toContain(`script-src ${origin(url)} `);
    expect(csp).not.toContain('chat-media');
    expect(page.headers.get('content-type')).toBe('text/html');

    const asset = (name: string) => new URL(name, url).href;
    const css = await get('user-a', asset('css/site.css'));
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8');
    // The sandboxed page has an opaque origin: module scripts and fetch() need CORS.
    expect(css.headers.get('access-control-allow-origin')).toBe('*');
    expect(css.headers.get('content-security-policy')).toBeNull();
    await css.text();
    const script = await get('user-a', asset('app.mjs'));
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    await script.text();
    expect(await (await get('user-a', asset('data.json'))).json()).toEqual({ plans: 3 });
    const logo = await get('user-a', asset('logo.svg'));
    expect(logo.headers.get('content-security-policy')).toContain('sandbox');
    await logo.text();
    const pricing = await get('user-a', asset('pricing.htm'));
    expect(pricing.status).toBe(200);
    await pricing.text();
  });

  it('refuses everything outside the folder, hidden entries and non-web files, without reading them', async () => {
    const url = (grantLocalPage('user-a', path.join(site, 'index.html')) as { url: string }).url;
    const token = new URL(url).host;
    const cases: Array<[string, number]> = [
      [`orkas-page://${token}/../secret.css`, 404],
      [`orkas-page://${token}/%2e%2e/secret.css`, 404],
      [`orkas-page://${token}/..%2Fsecret.css`, 404],
      [`orkas-page://${token}/css/..%2F..%2Fother.html`, 404],
      [`orkas-page://${token}/escape.css`, 403],
      [`orkas-page://${token}/.env`, 403],
      [`orkas-page://${token}/.git/config`, 403],
      // Hidden entries are refused even with a web file type.
      [`orkas-page://${token}/.drafts/old.css`, 403],
      [`orkas-page://${token}/.config.json`, 403],
      [`orkas-page://${token}/notes.txt`, 403],
      [`orkas-page://${token}/missing.css`, 404],
      [`orkas-page://${token}/`, 403],
      [`orkas-page://${'0'.repeat(32)}/index.html`, 404],
      [`orkas-page://${token.toUpperCase()}x/index.html`, 404],
    ];
    for (const [target, status] of cases) {
      const response = await get('user-a', target);
      expect(response.status, target).toBe(status);
      expect(await response.text(), target).toBe('');
    }
    expect((await get('user-a', url, { method: 'POST', body: 'x' })).status).toBe(405);
    // Another account's session never resolves this grant.
    expect((await get('user-b', url)).status).toBe(404);
  });

  it('maps addresses to files lexically and keeps the address bar inside the folder', () => {
    const url = (grantLocalPage('user-a', path.join(site, 'index.html')) as { url: string }).url;
    expect(localPageFilePath(url)).toBe(path.join(site, 'index.html'));
    expect(localPageFilePath(new URL('css/site.css?v=2#top', url).href)).toBe(path.join(site, 'css', 'site.css'));
    expect(localPageUrl(`${url}#plans`)).toBe(`${url}#plans`);
    expect(localPageUrlInGrant(url, path.join(site, 'pricing.htm'))).toBe(new URL('pricing.htm', url).href);
    expect(localPageUrlInGrant(url, path.join(site, 'docs', '使用 说明.html')))
      .toBe(new URL(`docs/${encodeURIComponent('使用 说明.html')}`, url).href);
    for (const outside of [path.join(base, 'other.html'), path.join(site, '..', 'other.html'), 'pricing.htm', `${site}\0/x.html`]) {
      expect(localPageUrlInGrant(url, outside), outside).toBeNull();
    }
    for (const raw of ['https://example.com/', 'file:///etc/hosts', 'chat-media://local/tmp/a.html',
      url.replace('orkas-page://', 'orkas-page://user:pass@'), url.replace(/\/index\.html$/, ':8080/index.html'), '', null]) {
      expect(localPageFilePath(raw), String(raw)).toBeNull();
      expect(localPageUrlInGrant(raw, path.join(site, 'index.html')), String(raw)).toBeNull();
    }
  });

  it('reuses one origin per folder and account, evicts the least recently opened, and forgets an account', async () => {
    const first = (grantLocalPage('user-a', path.join(site, 'index.html')) as { url: string }).url;
    const again = (grantLocalPage('user-a', path.join(site, 'pricing.htm')) as { url: string }).url;
    expect(origin(again)).toBe(origin(first));
    const otherUser = (grantLocalPage('user-b', path.join(site, 'index.html')) as { url: string }).url;
    expect(origin(otherUser)).not.toBe(origin(first));
    const folders = Array.from({ length: 64 }, (_, index) => {
      const dir = path.join(base, 'many', String(index));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'page.html'), String(index));
      return (grantLocalPage('user-c', path.join(dir, 'page.html')) as { url: string }).url;
    });
    // 64 newer grants push out the two oldest (user-a, then user-b).
    expect(localPageFilePath(first)).toBeNull();
    expect((await get('user-a', first)).status).toBe(404);
    expect(localPageFilePath(otherUser)).toBeNull();
    expect(localPageFilePath(folders[0])).toBe(path.join(base, 'many', '0', 'page.html'));
    forgetLocalPages('user-c');
    expect(localPageFilePath(folders[63])).toBeNull();
  });

  it('shares only the page itself when it sits directly in the home folder', async () => {
    const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const previousHome = process.env[homeVariable];
    process.env[homeVariable] = site;
    try {
      const granted = grantLocalPage('user-a', path.join(site, 'index.html'));
      const url = (granted as { url: string }).url;
      const page = await get('user-a', url);
      expect(page.status).toBe(200);
      await page.text();
      expect((await get('user-a', new URL('css/site.css', url).href)).status).toBe(404);
      expect(localPageUrlInGrant(url, path.join(site, 'pricing.htm'))).toBeNull();
      // A normal folder below home is shared as a whole.
      fs.mkdirSync(path.join(site, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(site, 'nested', 'a.html'), 'a');
      fs.writeFileSync(path.join(site, 'nested', 'a.css'), 'a');
      const nested = (grantLocalPage('user-a', path.join(site, 'nested', 'a.html')) as { url: string }).url;
      const asset = await get('user-a', new URL('a.css', nested).href);
      expect(asset.status).toBe(200);
      await asset.text();
    } finally {
      if (previousHome === undefined) delete process.env[homeVariable];
      else process.env[homeVariable] = previousHome;
    }
  });

  it('opens only existing HTML files named by an absolute path', () => {
    for (const [input, code] of [
      ['index.html', 'bad_input'], [path.join(site, 'notes.txt'), 'bad_input'], [path.join(site, 'missing.html'), 'not_found'],
      [site + path.sep, 'bad_input'], [`${path.join(site, 'index.html')}\0`, 'bad_input'], [42, 'bad_input'],
    ] as const) {
      expect(grantLocalPage('user-a', input), String(input)).toMatchObject({ ok: false, code });
    }
    fs.symlinkSync(path.join(site, 'notes.txt'), path.join(base, 'disguised.html'));
    expect(grantLocalPage('user-a', path.join(base, 'disguised.html'))).toMatchObject({ ok: false, code: 'bad_input' });
  });
});
