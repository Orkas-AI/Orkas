import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProxyAgent, fetch } from 'undici';
import { availableReplaySites, selectionNeedsSiteReplay, startSiteReplay } from '../../scripts/model-eval-site-replay.mjs';
import { bundledRuntimeEnv, bundledRuntimePathEntries } from '../../src/main/util/bundled-runtime';
import { buildSandboxEnv } from '../../src/core-agent/src/sandbox/executor';

const hasOpenssl = (() => {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();
const PC_ROOT = path.resolve(__dirname, '..', '..');

describe('site replay selection', () => {
  it('starts for SeoGeoAgent site cases, the seo-geo agent or a full run, never for validation', () => {
    expect(selectionNeedsSiteReplay([])).toBe(true);
    expect(selectionNeedsSiteReplay(['--scenario', 'seo-site-lenovo-cn'])).toBe(true);
    expect(selectionNeedsSiteReplay(['--scenario=quick-start-seo-ai-tool-site,seo-site-apple'])).toBe(true);
    expect(selectionNeedsSiteReplay(['--agent', 'seo-geo'])).toBe(true);
    expect(selectionNeedsSiteReplay(['--scenario', 'research-resume-durable-ledger'])).toBe(false);
    expect(selectionNeedsSiteReplay(['--agent', 'deep-researcher'])).toBe(false);
    expect(selectionNeedsSiteReplay(['--validate'])).toBe(false);
  });

  it('lists only site directories that hold a snapshot', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-replay-list-'));
    try {
      fs.mkdirSync(path.join(root, 'with'), { recursive: true });
      fs.writeFileSync(path.join(root, 'with', 'snapshot.json'), '{}');
      fs.mkdirSync(path.join(root, 'without'), { recursive: true });
      expect(availableReplaySites(root)).toEqual(['with']);
      expect(availableReplaySites(path.join(root, 'missing'))).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not start catalog site replay for a single custom product-runtime task', () => {
    expect(selectionNeedsSiteReplay(['--product-runtime-spec', '/tmp/local-file-task.json'])).toBe(false);
    expect(selectionNeedsSiteReplay(['--product-runtime-spec=/tmp/local-file-task.json'])).toBe(false);
    expect(selectionNeedsSiteReplay(['--product-runtime-spec', '/tmp/local-file-task.json', '--agent', 'seo-geo'])).toBe(false);
    expect(selectionNeedsSiteReplay(['--scenario', 'seo-site-lenovo-cn'])).toBe(true);
  });
});

describe.runIf(hasOpenssl && process.platform !== 'win32')('site replay proxy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-replay-proxy-'));
  let liveOrigin = '';
  let liveServer: http.Server;
  let tlsServer: https.Server;
  let tlsPort = 0;
  let tlsCa = Buffer.alloc(0);
  let replay: Awaited<ReturnType<typeof startSiteReplay>>;

  beforeAll(async () => {
    liveServer = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`live ${req.url}`); });
    await new Promise<void>(resolve => liveServer.listen(0, '127.0.0.1', resolve));
    liveOrigin = `http://127.0.0.1:${(liveServer.address() as { port: number }).port}`;
    // A local HTTPS origin the snapshot does not hold, reached by tunnel.
    const key = path.join(root, 'local.key');
    const cert = path.join(root, 'local.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
    tlsCa = fs.readFileSync(cert);
    tlsServer = https.createServer({ key: fs.readFileSync(key), cert: tlsCa }, (_req, res) => { res.end('tunneled'); });
    await new Promise<void>(resolve => tlsServer.listen(0, '127.0.0.1', resolve));
    tlsPort = (tlsServer.address() as { port: number }).port;

    const site = path.join(root, 'snapshots', 'demo');
    fs.mkdirSync(path.join(site, 'bodies'), { recursive: true });
    const body = (name: string, text: string) => {
      fs.writeFileSync(path.join(site, 'bodies', name), zlib.gzipSync(Buffer.from(text)));
      return `bodies/${name}`;
    };
    fs.writeFileSync(path.join(site, 'snapshot.json'), JSON.stringify({
      siteId: 'demo',
      origins: {
        'https://demo.replay-test.example': {
          '/': { status: 301, headers: { location: 'https://demo.replay-test.example/home' }, body: null, bytes: 0 },
          '/home': { status: 200, headers: { 'content-type': 'text/html' }, body: body('home.gz', '<title>Recorded home</title>'), bytes: 28 },
        },
        [liveOrigin]: {
          '/recorded': { status: 200, headers: { 'content-type': 'text/plain' }, body: body('recorded.gz', 'from snapshot'), bytes: 13 },
        },
      },
    }));
    replay = await startSiteReplay({ snapshotRoot: path.join(root, 'snapshots'), siteIds: ['demo'], upstreamProxy: undefined, pcRoot: PC_ROOT });
  });

  afterAll(async () => {
    await replay?.stop();
    await new Promise<void>(resolve => liveServer.close(() => resolve()));
    await new Promise<void>(resolve => tlsServer.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('answers a recorded HTTPS origin with its recorded hops under the run CA', async () => {
    const ca = fs.readFileSync(replay.env.NODE_EXTRA_CA_CERTS);
    const dispatcher = new ProxyAgent({ uri: replay.proxyUrl, requestTls: { ca } });
    const first = await fetch('https://demo.replay-test.example/', { dispatcher, redirect: 'manual' });
    expect(first.status).toBe(301);
    expect(first.headers.get('location')).toBe('https://demo.replay-test.example/home');
    const home = await fetch('https://demo.replay-test.example/home', { dispatcher });
    expect(home.status).toBe(200);
    expect(await home.text()).toBe('<title>Recorded home</title>');
    // Without the run CA the recorded origin is not trusted.
    await expect(fetch('https://demo.replay-test.example/home', { dispatcher: new ProxyAgent(replay.proxyUrl) })).rejects.toThrow();
    await dispatcher.close();
  });

  it('replays recorded plain-HTTP paths and fetches unrecorded ones live, logging each', async () => {
    const dispatcher = new ProxyAgent(replay.proxyUrl);
    expect(await (await fetch(`${liveOrigin}/recorded`, { dispatcher })).text()).toBe('from snapshot');
    expect(await (await fetch(`${liveOrigin}/not-recorded`, { dispatcher })).text()).toBe('live /not-recorded');
    await dispatcher.close();
    const served = fs.readFileSync(replay.servedLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(served).toEqual(expect.arrayContaining([
      expect.objectContaining({ origin: liveOrigin, path: '/recorded', mode: 'replay', status: 200 }),
      expect.objectContaining({ origin: liveOrigin, path: '/not-recorded', mode: 'live', status: 200 }),
      expect.objectContaining({ origin: 'https://demo.replay-test.example', path: '/', mode: 'replay', status: 301 }),
    ]));
  });

  it('tunnels an HTTPS host the snapshot does not hold', async () => {
    const dispatcher = new ProxyAgent({ uri: replay.proxyUrl, requestTls: { ca: tlsCa } });
    const res = await fetch(`https://127.0.0.1:${tlsPort}/`, { dispatcher });
    expect(await res.text()).toBe('tunneled');
    await dispatcher.close();
  });

  it('hands the evaluated process the proxy, the CA and a Python wrapper that trusts it', () => {
    expect(replay.env).toMatchObject({ HTTP_PROXY: replay.proxyUrl, HTTPS_PROXY: replay.proxyUrl, ORKAS_PROXY_MODE: 'env' });
    expect(fs.readFileSync(replay.env.NODE_EXTRA_CA_CERTS, 'utf8')).toContain('BEGIN CERTIFICATE');
    if (replay.env.ORKAS_BUNDLED_PYTHON) {
      const wrapper = fs.readFileSync(replay.env.ORKAS_BUNDLED_PYTHON, 'utf8');
      expect(wrapper).toMatch(/SSL_CERT_FILE=/);
      // The Skill sandbox passes no proxy variables; seo-crawl would fall back
      // to the OS proxy and fetch the live site.
      expect(wrapper).toContain(`HTTPS_PROXY='${replay.proxyUrl}'`);
      expect(wrapper).toMatch(/exec '.+python3?' "\$@"/);
    }
  });

  it('keeps both Python command names on the real sandbox PATH with replay enabled', async () => {
    const fixtureBin = path.join(root, 'fixture-python');
    fs.mkdirSync(fixtureBin);
    const interpreter = path.join(fixtureBin, 'python3');
    fs.writeFileSync(interpreter, '#!/bin/sh\n[ -n "$SSL_CERT_FILE" ] && [ -n "$HTTPS_PROXY" ] || exit 9\nprintf "%s\\n" "$1"\n', { mode: 0o755 });
    const instance = await startSiteReplay({
      snapshotRoot: path.join(root, 'snapshots'),
      siteIds: ['demo'],
      pcRoot: PC_ROOT,
      env: { ORKAS_BUNDLED_PYTHON: interpreter },
    });
    const previous = process.env.ORKAS_BUNDLED_PYTHON;
    try {
      process.env.ORKAS_BUNDLED_PYTHON = instance.env.ORKAS_BUNDLED_PYTHON!;
      const entries = bundledRuntimePathEntries();
      const env = buildSandboxEnv({ ...bundledRuntimeEnv(), PATH: '/usr/bin:/bin', ORKAS_PATH_PREPEND: entries.join(path.delimiter) });
      for (const command of ['python', 'python3']) {
        expect(fs.existsSync(path.join(path.dirname(instance.env.ORKAS_BUNDLED_PYTHON!), command))).toBe(true);
        expect(execFileSync('/bin/sh', ['-c', command + ' local-zip-task'], { env, encoding: 'utf8' }).trim()).toBe('local-zip-task');
      }
    } finally {
      if (previous === undefined) delete process.env.ORKAS_BUNDLED_PYTHON;
      else process.env.ORKAS_BUNDLED_PYTHON = previous;
      await instance.stop();
    }
  });
});
