import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import mutableFs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import { expectTestLog } from '../../helpers/test-log-analysis';

// Each case resets modules and deletes its workspace. Keep diagnostics visible
// without starting file-log workers that can recreate that workspace at teardown.
vi.mock('../../../src/main/logger', () => ({
  createLogger: (scope: string) => ({
    debug: (...args: unknown[]) => console.debug(`[${scope}]`, ...args),
    info: (...args: unknown[]) => console.info(`[${scope}]`, ...args),
    warn: (...args: unknown[]) => console.warn(`[${scope}]`, ...args),
    error: (...args: unknown[]) => console.error(`[${scope}]`, ...args),
  }),
}));

// skills.ts pulls path constants + the module-level _skillListCache at load.
// Reset ORKAS_WORKSPACE_ROOT + module graph per test for isolation.

// Swap the LLM stream impl per test — same pattern as chats.test.ts /
// agents.test.ts so streamSendToSkillChat tests can feed synthetic finals.
const streamImpl: { current: null | ((opts: any) => AsyncGenerator<any, void, unknown>) } = { current: null };
const chatImpl: { current: null | ((opts: any) => Promise<any>) } = { current: null };
vi.mock('../../../src/main/model/client', () => ({
  streamChatWithModel: (opts: any) => {
    if (streamImpl.current) return streamImpl.current(opts);
    return (async function* () { /* empty */ })();
  },
  chatWithModel: vi.fn(async (opts: any) => {
    if (chatImpl.current) return chatImpl.current(opts);
    return { ok: true, text: 'ok', error: '', aborted: false };
  }),
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-skills-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  try {
    const reports = await import('../../../src/main/quality/report');
    await reports.drainReportWrites();
  } finally {
    process.env.ORKAS_WORKSPACE_ROOT = prevWs;
    streamImpl.current = null;
    chatImpl.current = null;
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function loadSkills() {
  return import('../../../src/main/features/skills');
}

describe('skills › GitHub imports', () => {
  const url = 'https://github.com/fixture/collection';
  const entry = (name: string, body = 'Review a finished draft.') =>
    Buffer.from('---\nname: ' + name + '\ndescription: Review a draft.\n---\n' + body + '\n');
  const repoZip = (files: Record<string, Buffer>) => {
    const zip = new AdmZip();
    for (const [file, bytes] of Object.entries(files)) zip.addFile('fixture-collection-abcd123/' + file, bytes);
    return zip.toBuffer();
  };

  it.each([
    ['invalid', 'Invalid or unsupported ZIP file'],
    ['entries', 'Too many ZIP entries (501 > 500)'],
    ['expanded', 'Uncompressed ZIP size exceeds 64 MiB'],
  ])('shows the specific %s ZIP failure in the URL editor without installing', async (kind, expected) => {
    const body = kind === 'invalid' ? Buffer.from('invalid') : repoZip({ 'SKILL.md': entry('collection') });
    if (kind === 'entries') {
      body.writeUInt16LE(501, body.length - 14);
      body.writeUInt16LE(501, body.length - 12);
    }
    if (kind === 'expanded') body.writeUInt32LE(64 * 1024 * 1024 + 1, body.readUInt32LE(body.length - 6) + 24);
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({ status: 200, body });
    const i18n = await import('../../../src/main/i18n');
    const previous = i18n.getCurrentLang();
    try {
      i18n.setCurrentLang('en');
      const skills = await loadSkills();
      const draft = await skills.createFromUrl(null, null, url);
      const before = fs.readdirSync(customSkillsDir()).sort();
      expectTestLog({ level: 'warn', message: /archive import failed/ });
      const events = [];
      for await (const event of skills.streamSendToSkillChat(TEST_UID, 'collection', 'Import this Skill', {
        importMetadataId: draft.importMetadataId,
      })) events.push(event);
      expect(events).toEqual([{ type: 'error', text: expected }]);
      expect(download).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(customSkillsDir()).sort()).toEqual(before);
    } finally {
      i18n.setCurrentLang(previous);
      download.mockRestore();
    }
  });

  it('preserves a standalone Skill from the URL editor and Commander and keeps the editor receipt', async () => {
    const source = Buffer.from([
      '---', 'name: collection', 'description: >-', '  Review a finished draft.',
      'license: MIT', '---', '', '```sh', 'python3 scripts/check.py draft.md', '```', '',
    ].join('\r\n'));
    const script = Buffer.from('print("draft reviewed")\n');
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({
      status: 200, body: repoZip({ 'SKILL.md': source, 'scripts/check.py': script }),
    });
    try {
      const skills = await loadSkills();
      const draft = await skills.createFromUrl(null, null, url);
      expect(draft).toMatchObject({ ok: true, importMetadataId: expect.any(String), skill: { id: 'collection' } });
      expect(download).not.toHaveBeenCalled();
      const events = [];
      for await (const event of skills.streamSendToSkillChat(TEST_UID, 'collection', 'Import this Skill', {
        importMetadataId: draft.importMetadataId,
      })) events.push(event);
      expect(events).toContainEqual(expect.objectContaining({ type: 'final' }));
      expect(fs.readFileSync(path.join(customSkillsDir(), 'collection', 'SKILL.md'))).toEqual(source);
      expect(fs.readFileSync(path.join(customSkillsDir(), 'collection', 'scripts', 'check.py'))).toEqual(script);
      expect((await skills.getCustomSkill('collection'))?.description_en).toBe('Review a finished draft.');
      expect(await skills.discardImportDraftIfPristine('collection')).toBe(false);
      await skills.deleteCustomSkill('collection');
      expect(await skills.importSkillPackageFromGitHub(url)).toMatchObject({ ok: true, skill: { id: 'collection' } });
      expect(fs.readFileSync(path.join(customSkillsDir(), 'collection', 'SKILL.md'))).toEqual(source);
    } finally { download.mockRestore(); }
  });

  it('keeps a multi-Skill URL in the editor until the user selects from the same source', async () => {
    const original = repoZip({ 'one/SKILL.md': entry('one'), 'two/SKILL.md': entry('two') });
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({ status: 200, body: original });
    try {
      const skills = await loadSkills();
      const draft = await skills.createFromUrl(null, null, url);
      const send = async (content: string, importMetadataId?: string) => {
        const events = [];
        for await (const event of skills.streamSendToSkillChat(TEST_UID, 'collection', content, { importMetadataId })) events.push(event);
        return events;
      };
      expect(await send('Import this Skill', draft.importMetadataId))
        .toContainEqual(expect.objectContaining({ type: 'final', text: expect.stringContaining('2. two') }));
      expect(await send('3')).toContainEqual(expect.objectContaining({ type: 'final' }));
      expect(download).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(customSkillsDir(), 'two'))).toBe(false);
      download.mockResolvedValueOnce({ status: 200, body: repoZip({ 'two/SKILL.md': entry('two', 'Updated.') }) });
      expect(await send('2')).toContainEqual(expect.objectContaining({ type: 'error', text: expect.stringContaining('changed') }));
      expect(fs.existsSync(path.join(customSkillsDir(), 'two'))).toBe(false);
      await send('Import this Skill', draft.importMetadataId);
      const selected = await send('2');
      expect(selected).toContainEqual(expect.objectContaining({
        type: 'event', event: expect.objectContaining({ stream: 'skill_import_replaced' }),
      }));
      expect(fs.readFileSync(path.join(customSkillsDir(), 'two', 'SKILL.md'))).toEqual(entry('two'));
      expect(fs.existsSync(path.join(customSkillsDir(), 'one'))).toBe(false);
      expect(fs.existsSync(path.join(customSkillsDir(), 'collection'))).toBe(false);
    } finally { download.mockRestore(); }
  });

  it.each(['SKILL.md', 'skills.zip'])('uses the same checks for a direct public HTTPS %s', async file => {
    const source = entry('public-skill', 'python3 scripts/review.py');
    const zip = new AdmZip();
    zip.addFile('public-skill/SKILL.md', source);
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({
      status: 200, body: file === 'SKILL.md' ? source : zip.toBuffer(),
    });
    try {
      const skills = await loadSkills();
      expect((await skills.importSkillPackageFromUrl('https://10.0.0.17/' + file)).ok).toBe(false);
      expect(download).not.toHaveBeenCalled();
      expect(await skills.importSkillPackageFromUrl('https://example.com/' + file))
        .toMatchObject({ ok: true, skill: { id: 'public-skill' } });
      const options = download.mock.calls[0][1];
      expect(options.validateRedirectUrl!(new URL('https://skill-host.local/' + file))).toBe(false);
      expect(options.isAllowedDirectAddress!('169.254.169.254')).toBe(false);
      expect(fs.readFileSync(path.join(customSkillsDir(), 'public-skill', 'SKILL.md'))).toEqual(source);
    } finally { download.mockRestore(); }
  });

  it.each([
    ['http-403', 'download_link_unavailable'], ['http-404', 'download_link_unavailable'],
    ['http-429', 'download_temporarily_unavailable'], ['http-503', 'download_temporarily_unavailable'],
    ['size', 'download_too_large'], ['redirect', 'download_link_unavailable'],
    ['timeout', 'download_timeout'], ['network', 'download_network_error'],
    ['lookalike', 'download_failed'],
  ])('preserves %s recovery facts for repository and direct-link callers without installing', async (fault, code) => {
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    let failure: unknown;
    if (fault.startsWith('http-') || fault === 'size' || fault === 'redirect') {
      vi.stubGlobal('fetch', vi.fn(async () => fault === 'redirect'
        ? new Response('', { status: 302, headers: { location: 'https://blocked.example/archive.zip' } })
        : new Response('four', { status: fault.startsWith('http-') ? Number(fault.slice(5)) : 200 })));
      try {
        await proxy.downloadBinaryWithProxyPolicy('https://fixture.example/archive.zip', {
          label: 'fixture download', retries: 0, maxBytes: fault === 'size' ? 3 : 64,
          validateRedirectUrl: () => false,
        });
      } catch (error) { failure = error; }
      finally { proxy._resetProxyRoutingForTests(); vi.unstubAllGlobals(); }
      expect(failure).toBeDefined();
    } else if (fault === 'timeout') failure = new DOMException('fixture deadline', 'TimeoutError');
    else if (fault === 'network') failure = new TypeError('fixture transport', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) });
    else failure = Object.assign(new Error('HTTP 503 timeout exceeds bytes https://private.example/fixture'), { status: 503 });
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockRejectedValue(failure);
    try {
      const skills = await loadSkills();
      const before = fs.readdirSync(customSkillsDir()).sort();
      expectTestLog({ level: 'warn', message: /download failed/i, count: 3 });
      for (const source of [url, 'https://example.com/skills.zip', 'https://example.com/SKILL.md']) {
        const result = await skills.importSkillPackageFromUrl(source);
        expect(result.ok).toBe(false);
        expect(result.download_failure).toMatchObject({ code, message: expect.any(String) });
        const message = result.download_failure!.message;
        expect(message).not.toMatch(/retry|later|attach|check |package only/i);
        expect(result.error).not.toMatch(/attach|retry|try again/i);
        if (fault === 'size') expect(result.download_failure?.limit_bytes).toBe(source.endsWith('.md') ? 65536 : 8388608);
        if (fault.startsWith('http-')) expect(result.download_failure?.http_status).toBe(Number(fault.slice(5)));
        expect(JSON.stringify(result)).not.toContain('private.example');
        expect(fs.readdirSync(customSkillsDir()).sort()).toEqual(before);
      }
      expect(download).toHaveBeenCalledTimes(3);
    } finally { download.mockRestore(); }
  });

  it('reports cancellation without suggesting a retry or starting another download', async () => {
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const controller = new AbortController();
    controller.abort();
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockRejectedValue(controller.signal.reason);
    try {
      const skills = await loadSkills();
      const result = await skills.importSkillPackageFromGitHub(url, { signal: controller.signal });
      expect(result).toMatchObject({ ok: false, download_failure: { code: 'download_cancelled' } });
      expect(result.download_failure!.message).not.toMatch(/retry|later|ZIP/);
      expect(download).not.toHaveBeenCalled();
    } finally { download.mockRestore(); }
  });

  it('previews an independent collection and imports only the chosen Skill from unchanged bytes', async () => {
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const original = repoZip({
      'package.json': Buffer.from('{"name":"collection","bin":"missing-launcher.js"}'),
      'skills/first/SKILL.md': entry('first'),
      'skills/second/SKILL.md': entry('second'),
      'skills/second/scripts/check.py': Buffer.from('print("the original helper")\n'),
    });
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({ status: 200, body: original });
    try {
      const { importSkillPackageFromGitHub } = await loadSkills();
      const before = fs.readdirSync(customSkillsDir()).sort();
      const preview = await importSkillPackageFromGitHub(url);
      expect(preview.preview?.candidates.map(item => item.key)).toEqual(['skills/first', 'skills/second']);
      expect(fs.readdirSync(customSkillsDir()).sort()).toEqual(before);
      const selected = { selection: ['skills/second'], expectedFingerprint: preview.preview!.fingerprint };
      download.mockResolvedValueOnce({ status: 200, body: repoZip({ 'skills/second/SKILL.md': entry('second', 'Changed upstream.') }) });
      expect(await importSkillPackageFromGitHub(url, selected)).toMatchObject({ ok: false, error: expect.stringContaining('changed') });
      expect(fs.readdirSync(customSkillsDir()).sort()).toEqual(before);
      expect(await importSkillPackageFromGitHub(url, selected)).toMatchObject({ ok: true, skill: { id: 'second' } });
      expect(fs.readFileSync(path.join(customSkillsDir(), 'second', 'scripts', 'check.py'), 'utf8'))
        .toBe('print("the original helper")\n');
      expect(fs.existsSync(path.join(customSkillsDir(), 'first'))).toBe(false);
      expect((await importSkillPackageFromGitHub(url, selected)).ok).toBe(false);
    } finally { download.mockRestore(); }
  });

  it.each([
    ['ENOSPC', 'disk_full', 'extract'], ['EACCES', 'permission_denied', 'extract'],
    ['EPERM', 'permission_denied', 'extract'], ['EROFS', 'read_only_filesystem', 'extract'],
    ['PRIVATE_UNKNOWN', 'skill_package_import_failed', 'extract'],
    ['ENOSPC', 'disk_full', 'import_stage_prepare_failed'],
  ])('reports %s as %s at %s without copying exception details or installing', async (errno, code, stage) => {
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({
      status: 200, body: repoZip({ 'SKILL.md': entry('collection') }),
    });
    const skills = await loadSkills();
    const before = fs.readdirSync(customSkillsDir()).sort();
    const nativeFs = createRequire(import.meta.url)('node:fs');
    const original = nativeFs.mkdtempSync.bind(nativeFs);
    const temp = vi.spyOn(nativeFs, 'mkdtempSync').mockImplementation((...args: any[]) => {
      if (String(args[0]).endsWith(stage === 'extract' ? 'orkas-skill-package-' : 'skill-import-')) {
        throw Object.assign(new Error('ENOSPC private-path-canary'), { code: errno });
      }
      return original(...args);
    });
    syncBuiltinESMExports();
    try {
      expectTestLog({ level: 'warn', message: stage === 'extract' ? /archive import failed/ : /Skill package install failed/ });
      const result = await skills.importSkillPackageFromGitHub(url);
      expect(result.ok).toBe(false);
      expect(stage === 'extract' ? result.package_failure : result.failures?.[0]?.package_failure).toEqual({ code, stage });
      if (stage === 'extract') {
        const { t } = await import('../../../src/main/i18n');
        if (code === 'disk_full') expect(result.error).toBe(t('errors.storage_full'));
        if (code === 'permission_denied' || code === 'read_only_filesystem') {
          expect(result.error).toBe(t('skills.errors.archive_access'));
        }
      }
      expect(JSON.stringify(result)).not.toMatch(/private-path-canary|PRIVATE_UNKNOWN/);
      expect(download).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(customSkillsDir()).sort()).toEqual(before);
    } finally {
      temp.mockRestore();
      syncBuiltinESMExports();
      download.mockRestore();
    }
  });

  it.each([
    ['archive_unsupported', 'inspect'],
    ['archive_entry_unreadable', 'extract'],
  ])('reports %s at %s without installing', async (code, stage) => {
    const body = repoZip({ 'SKILL.md': entry('collection') });
    const central = body.readUInt32LE(body.length - 6);
    if (stage === 'inspect') body.writeUInt32LE(0xffffffff, central + 24); // ZIP64 sentinel
    else body.writeUInt16LE(99, central + 10); // Unsupported compression method
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({ status: 200, body });
    try {
      const skills = await loadSkills();
      const before = fs.readdirSync(customSkillsDir()).sort();
      expectTestLog({ level: 'warn', message: /archive import failed/ });
      expect(await skills.importSkillPackageFromGitHub(url)).toMatchObject({ ok: false, package_failure: { code, stage } });
      expect(fs.readdirSync(customSkillsDir()).sort()).toEqual(before);
      expect(download).toHaveBeenCalledOnce();
    } finally { download.mockRestore(); }
  });

  it('rejects archives with filenames that alias other entries on Windows', async () => {
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({ status: 200, body: repoZip({
      'SKILL.md': entry('collection'),
      'SKILL.md.': Buffer.from('This path can alias SKILL.md.'),
    }) });
    try {
      const { importSkillPackageFromGitHub } = await loadSkills();
      const before = fs.readdirSync(customSkillsDir()).sort();
      expect(await importSkillPackageFromGitHub(url)).toMatchObject({
        ok: false, package_failure: { stage: 'inspect', code: 'archive_unsafe' },
      });
      expect(fs.readdirSync(customSkillsDir()).sort()).toEqual(before);
    } finally { download.mockRestore(); }
  });

  it('returns a CLI-bearing repository without installing or importing any of its Skills', async () => {
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({ status: 200, body: repoZip({
      'npm/package.json': Buffer.from('{"name":"tool-suite","bin":{"tool-suite":"cli.js"},"scripts":{"postinstall":"node cli.js"}}'),
      'npm/cli.js': Buffer.from('throw new Error("The inspector must never execute this.");'),
      'skills/independent/SKILL.md': entry('independent'),
      'skills/other/SKILL.md': entry('other'),
    }) });
    try {
      const { importSkillPackageFromGitHub } = await loadSkills();
      const before = fs.readdirSync(customSkillsDir()).sort();
      expect(await importSkillPackageFromGitHub(url)).toMatchObject({ ok: true, externalCliNames: ['tool-suite'] });
      expect(fs.readdirSync(customSkillsDir()).sort()).toEqual(before);
      const selected = await importSkillPackageFromGitHub(url + '/tree/main/skills/independent');
      expect(selected).toMatchObject({ ok: true, skill: { id: 'independent' } });
      expect(download).toHaveBeenLastCalledWith('https://api.github.com/repos/fixture/collection/zipball/main', expect.anything());
      expect(fs.existsSync(path.join(customSkillsDir(), 'other'))).toBe(false);
      expect(fs.existsSync(path.join(customSkillsDir(), 'independent', 'cli.js'))).toBe(false);
    } finally { download.mockRestore(); }
  });

  it('rejects unsupported URLs before a download and disallows off-host archive redirects', async () => {
    const proxy = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy')
      .mockResolvedValue({ status: 200, body: repoZip({ 'README.md': Buffer.from('Documentation only') }) });
    try {
      const { importSkillPackageFromGitHub } = await loadSkills();
      const before = fs.readdirSync(customSkillsDir()).sort();
      for (const source of [
        'http://github.com/fixture/collection',
        'https://github.com.evil.example/fixture/collection',
        'https://account@github.com/fixture/collection',
        url + '/tree/main/%2e%2e',
        url + '/issues/1',
      ]) expect((await importSkillPackageFromGitHub(source)).ok).toBe(false);
      expect(download).not.toHaveBeenCalled();
      expect((await importSkillPackageFromGitHub(url)).ok).toBe(false);
      const redirect = download.mock.calls[0][1].validateRedirectUrl!;
      expect(redirect(new URL('https://codeload.github.com/fixture/collection/legacy.zip/main'))).toBe(true);
      expect(redirect(new URL('https://codeload.github.com.example.test/redirect'))).toBe(false);
      expect(fs.readdirSync(customSkillsDir()).sort()).toEqual(before);
    } finally { download.mockRestore(); }
  });
});

function customSkillsDir(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'skills');
}

function builtinSkillsDir(): string {
  // Platform (marketplace-installed) skills live under <uid>/local/marketplace/skills/.
  return path.join(tmpDir, TEST_UID, 'local', 'marketplace', 'skills');
}

function writeCustomSkill(id: string, frontmatter = `name: "${id}"\ndescription: "test"`, body = '# body'): void {
  const d = path.join(customSkillsDir(), id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'), `---\n${frontmatter}\n---\n\n${body}`);
}

function writeMarketplaceSkill(id: string, name: string, body = '# body'): void {
  const d = path.join(builtinSkillsDir(), id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(
    path.join(d, 'SKILL.md'),
    `---\nname: "${name}"\ndescription: "platform test"\n---\n\n${body}`,
  );
}

function markImportDraft(id: string, source: 'url' | 'dir' = 'dir'): void {
  fs.writeFileSync(
    path.join(customSkillsDir(), id, '_meta.json'),
    JSON.stringify({ _import: { draft: true, source, created_at: '2026-11-20T00:00:00.000Z' } }, null, 2),
    'utf8',
  );
}

describe('skills › parseSkillFrontmatter', () => {
  it.each(['\n', '\r\n'])('preserves identity and private ownership with a leading UTF-8 BOM (%j)', async (newline) => {
    const s = await loadSkills();
    const text = ['---', 'name: Fixture', 'description: Synthetic fixture', 'ownerAgent: fixture-owner', '---', 'Body'].join(newline);
    expect(s.parseSkillFrontmatter('\uFEFF' + text)).toMatchObject({
      name: 'Fixture', description: 'Synthetic fixture', ownerAgent: 'fixture-owner',
    });
  });

  it('does not expose a BOM-prefixed private Skill in the public listing', async () => {
    writeCustomSkill('private-bom', 'name: Fixture\ndescription: Synthetic fixture\nownerAgent: fixture-owner');
    const file = path.join(customSkillsDir(), 'private-bom', 'SKILL.md');
    const bytes = Buffer.from('\uFEFF' + fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, bytes);
    const s = await loadSkills();
    expect(await s.listSkills()).toEqual([]);
    expect(await s.listAgentPrivateSkills()).toMatchObject([{ id: 'private-bom', ownerAgent: 'fixture-owner' }]);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('extracts unquoted scalars', async () => {
    const s = await loadSkills();
    const meta = s.parseSkillFrontmatter('---\nname: agent-browser\ndescription: A tool\n---\nbody');
    expect(meta.name).toBe('agent-browser');
    expect(meta.description).toBe('A tool');
  });

  it('unescapes double-quoted values with \\n / \\"', async () => {
    const s = await loadSkills();
    const meta = s.parseSkillFrontmatter('---\ndescription: "line1\\nline2 with \\"quote\\""\n---');
    expect(meta.description).toBe('line1\nline2 with "quote"');
  });

  it('handles single-quoted with doubled quote escape', async () => {
    const s = await loadSkills();
    const meta = s.parseSkillFrontmatter("---\ndescription: 'it''s fine'\n---");
    expect(meta.description).toBe("it's fine");
  });

  it('skips indented continuation lines and list items', async () => {
    const s = await loadSkills();
    const meta = s.parseSkillFrontmatter(
      '---\nname: x\nallowed-tools:\n  - tool1\n  - tool2\n- bare\n---'
    );
    expect(meta.name).toBe('x');
    expect(meta['allowed-tools']).toBeUndefined();
  });

  it('returns empty object when no frontmatter fence', async () => {
    const s = await loadSkills();
    expect(s.parseSkillFrontmatter('no frontmatter\nhere')).toEqual({});
  });

  it('silently ignores legacy external_deps block (field removed from spec)', async () => {
    const s = await loadSkills();
    const meta = s.parseSkillFrontmatter([
      '---',
      'name: x',
      'description: d',
      'external_deps:',
      '  - "yt-dlp (CLI) — 缺失时 YouTube 空结果"',
      '---',
    ].join('\n'));
    // external_deps is no longer parsed; name + description still extracted.
    expect(meta.name).toBe('x');
    expect(meta.description).toBe('d');
  });
});

describe('skills › splitSkillMd', () => {
  it('recognizes a leading encoding marker without moving frontmatter into the body', async () => {
    const s = await loadSkills();
    const body = '  Body with an interior \uFEFF character\n';
    const result = s.splitSkillMd('\uFEFF---\nname: Fixture\n---\n\n' + body);
    expect(result.meta).toMatchObject({ name: 'Fixture' });
    expect(result.body).toBe(body);
  });

  it('separates meta + body for well-formed file', async () => {
    const s = await loadSkills();
    const r = s.splitSkillMd('---\nname: n\ndescription: d\n---\n\nbody text');
    expect(r.meta.name).toBe('n');
    expect(r.body).toBe('body text');
  });

  it('returns whole text as body when no frontmatter', async () => {
    const s = await loadSkills();
    const r = s.splitSkillMd('just body');
    expect(r.body).toBe('just body');
    expect(r.meta).toEqual({});
  });
  it('ends the frontmatter at a line of its own, not at a --- inside a value', async () => {
    const s = await loadSkills();
    const text = [
      '---',
      'name: md2pdf',
      'description: Convert Markdown --- tables included --- to PDF',
      'category: "docs"',
      '---',
      '',
      'body text',
    ].join('\n');
    const r = s.splitSkillMd(text);
    expect(r.meta).toMatchObject({
      name: 'md2pdf',
      description: 'Convert Markdown --- tables included --- to PDF',
      category: 'docs',
    });
    expect(r.body).toBe('body text');
    expect(s.parseSkillFrontmatter(text).category).toBe('docs');
  });
});

describe('skills › skillMdContent', () => {
  it('escapes embedded quotes in name/description', async () => {
    const s = await loadSkills();
    const md = s.skillMdContent('Weird "name"', 'desc with "quote"');
    expect(md).toContain('name: "Weird \\"name\\""');
    expect(md).toContain('description: "desc with \\"quote\\""');
    expect(md).not.toContain('description_en:');
    expect(md).not.toContain('description_zh:');
  });

  it('flattens newlines in metadata', async () => {
    const s = await loadSkills();
    const md = s.skillMdContent('a\nb', 'c\nd', 'body');
    expect(md).toContain('name: "a b"');
    expect(md).toContain('description: "c d"');
  });

  it('trims leading newlines from body', async () => {
    const s = await loadSkills();
    const md = s.skillMdContent('n', 'd', '\n\n\nreal body');
    expect(md).toMatch(/---\n\nreal body$/);
  });
});

describe('skills › validateSkillName', () => {
  it('accepts letter-first names with word chars', async () => {
    const s = await loadSkills();
    expect(s.validateSkillName('my_skill')).toBe('');
    expect(s.validateSkillName('Skill-1')).toBe('');
  });

  it('rejects empty/too-long', async () => {
    const s = await loadSkills();
    expect(s.validateSkillName('')).toMatch(/Please enter|填写/);
    expect(s.validateSkillName('a'.repeat(60))).toBe('');
    expect(s.validateSkillName('a'.repeat(61))).toMatch(/too long|过长/);
  });

  it('rejects non-letter start', async () => {
    const s = await loadSkills();
    expect(s.validateSkillName('1abc')).not.toBe('');
    expect(s.validateSkillName('_skill')).not.toBe('');
  });

  it('rejects path separators and unicode', async () => {
    const s = await loadSkills();
    expect(s.validateSkillName('foo/bar')).not.toBe('');
    expect(s.validateSkillName('我的技能')).not.toBe('');
  });

  it('rejects any spaces', async () => {
    const s = await loadSkills();
    expect(s.validateSkillName('My Skill Name')).not.toBe('');
    expect(s.validateSkillName('foo bar')).not.toBe('');
    expect(s.validateSkillName('foo  bar')).not.toBe('');
    expect(s.validateSkillName(' foo')).not.toBe('');
    expect(s.validateSkillName('foo ')).not.toBe('');
  });
});

describe('skills › isValidSkillId', () => {
  it('matches the same grammar as validateSkillName', async () => {
    const s = await loadSkills();
    expect(s.isValidSkillId('foo')).toBe(true);
    expect(s.isValidSkillId('foo bar')).toBe(false);
    expect(s.isValidSkillId('')).toBe(false);
    expect(s.isValidSkillId(null)).toBe(false);
    expect(s.isValidSkillId(42)).toBe(false);
  });
});

describe('skills › extractSkillFileBlocks', () => {
  it('returns original text when no block present', async () => {
    const s = await loadSkills();
    const r = s.extractSkillFileBlocks('just prose');
    expect(r.files).toEqual([]);
    expect(r.cleanText).toBe('just prose');
  });

  it('extracts a single file block', async () => {
    const s = await loadSkills();
    const text = 'before\n<<<skill-file path=foo.md\ncontent here\n>>>\nafter';
    const r = s.extractSkillFileBlocks(text);
    expect(r.files).toEqual([{ path: 'foo.md', content: 'content here' }]);
    expect(r.cleanText).toContain('before');
    expect(r.cleanText).toContain('after');
    expect(r.cleanText).not.toContain('<<<skill-file');
  });

  it('extracts multiple blocks', async () => {
    const s = await loadSkills();
    const text = '<<<skill-file path=a.md\nA body\n>>>\n<<<skill-file path=sub/b.md\nB body\n>>>';
    const r = s.extractSkillFileBlocks(text);
    expect(r.files.map((f) => f.path)).toEqual(['a.md', 'sub/b.md']);
    expect(r.files[0].content).toBe('A body');
  });

  it('collapses excessive blank lines left behind after removal', async () => {
    const s = await loadSkills();
    const text = 'x\n<<<skill-file path=a.md\nA\n>>>\n\n\n\ny';
    const r = s.extractSkillFileBlocks(text);
    // Trimmed result shouldn't have 3+ consecutive newlines
    expect(/\n{3,}/.test(r.cleanText)).toBe(false);
  });
});

describe('skills › extractSkillMetadataBlocks', () => {
  it('extracts lightweight metadata updates and strips the block', async () => {
    const s = await loadSkills();
    const text = 'done\n<skill-meta>\n<category>data</category>\n<description_en>New desc</description_en>\n</skill-meta>';
    const r = s.extractSkillMetadataBlocks(text);
    expect(r.updates).toEqual([{ category: 'data', description_en: 'New desc' }]);
    expect(r.cleanText).toBe('done');
  });

  it('extracts routing metadata updates from lightweight metadata blocks', async () => {
    const s = await loadSkills();
    const text = [
      'done',
      '<skill-meta>',
      '<category>data</category>',
      '<negative_examples>',
      '- draw a logo',
      '- write sales copy',
      '</negative_examples>',
      '<applicable_domain>research notes</applicable_domain>',
      '<prerequisites>',
      '- source notes are available',
      '</prerequisites>',
      '</skill-meta>',
    ].join('\n');
    const r = s.extractSkillMetadataBlocks(text);
    expect(r.updates).toEqual([{
      category: 'data',
      routing: {
        negative_examples: ['draw a logo', 'write sales copy'],
        applicable_domain: 'research notes',
        prerequisites: ['source notes are available'],
      },
    }]);
    expect(r.cleanText).toBe('done');
  });

  it('treats explicit XML fences as structural metadata output', async () => {
    const s = await loadSkills();
    const text = '```xml\n<skill-meta><category>data</category></skill-meta>\n```';
    const r = s.extractSkillMetadataBlocks(text);
    expect(r.updates).toEqual([{ category: 'data' }]);
    expect(r.cleanText).toBe('```xml\n\n```');
  });

  it('preserves inline quoted mentions', async () => {
    const s = await loadSkills();
    const text = 'Use `<skill-meta>` only for metadata edits.';
    const r = s.extractSkillMetadataBlocks(text);
    expect(r.updates).toEqual([]);
    expect(r.cleanText).toBe(text);
  });
});

describe('skills › extractSkillAsPackageMarker', () => {
  it('parses a self-closing marker with a name and strips it', async () => {
    const s = await loadSkills();
    const text = 'Installed and ready.\n<skill-as-package name="demo-cli"/>';
    const r = s.extractSkillAsPackageMarker(text);
    expect(r).not.toBeNull();
    expect(r!.name).toBe('demo-cli');
    expect(r!.cleanText).toBe('Installed and ready.');
  });

  it('accepts spacing, single quotes, and a paired close tag', async () => {
    const s = await loadSkills();
    const r1 = s.extractSkillAsPackageMarker("ok <skill-as-package name='my-pkg' />");
    expect(r1!.name).toBe('my-pkg');
    const r2 = s.extractSkillAsPackageMarker('ok <skill-as-package name="p"></skill-as-package>');
    expect(r2!.name).toBe('p');
    expect(r2!.cleanText).toBe('ok');
  });

  it('returns a null name when the attribute is absent but the marker is present', async () => {
    const s = await loadSkills();
    const r = s.extractSkillAsPackageMarker('done <skill-as-package/>');
    expect(r).not.toBeNull();
    expect(r!.name).toBeNull();
    expect(r!.cleanText).toBe('done');
  });

  it('does not fire on look-alike prose, bare mentions, or absent markers', async () => {
    const s = await loadSkills();
    expect(s.extractSkillAsPackageMarker('no marker here')).toBeNull();
    expect(s.extractSkillAsPackageMarker('talking about packages and skills')).toBeNull();
    // A bare opening tag (no `/>` and no close tag) must NOT finalize — firing
    // deletes the placeholder skill, so prose mentions stay inert.
    expect(s.extractSkillAsPackageMarker('the `<skill-as-package>` marker finalizes an import')).toBeNull();
    expect(s.extractSkillAsPackageMarker('<skill-as-package name="x">')).toBeNull();
  });
});

describe('skills › extractSkillContainers', () => {
  // Pure text-munging regex around the commander's `<skill>` container.
  // Hard rule (PC/CLAUDE.md §9): set A pins real shapes the matcher must
  // accept; set B pins look-alike shapes the matcher must NOT process.
  // Adding a guard / branch later requires extending both sets — silent
  // regressions in this file have shipped before through the `<agent>`
  // strip-regex path.

  // ── Set A: real shapes (must extract) ──────────────────────────────────
  it('A1: edit container with skill_id + single SKILL.md block', async () => {
    const s = await loadSkills();
    const text = 'prose before\n<skill>\n<skill_id>foo</skill_id>\n<<<skill-file path=SKILL.md\n---\nname: "foo"\n---\n\n# body\n>>>\n</skill>\nprose after';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toHaveLength(1);
    expect(r.containers[0].skillId).toBe('foo');
    expect(r.containers[0].files.map((f: any) => f.path)).toEqual(['SKILL.md']);
    expect(r.containers[0].files[0].content).toContain('name: "foo"');
    expect(r.cleanText).toContain('prose before');
    expect(r.cleanText).toContain('prose after');
    expect(r.cleanText).not.toContain('<skill>');
    expect(r.cleanText).not.toContain('<<<skill-file');
  });

  it('A2: create container (no skill_id) with multiple blocks', async () => {
    const s = await loadSkills();
    const text = '<skill>\n<<<skill-file path=SKILL.md\n---\nname: "abc"\ndescription_en: "desc"\n---\n\n# body\n>>>\n<<<skill-file path=scripts/foo.py\nprint("hi")\n>>>\n</skill>';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toHaveLength(1);
    expect(r.containers[0].skillId).toBeUndefined();
    expect(r.containers[0].files.map((f: any) => f.path)).toEqual(['SKILL.md', 'scripts/foo.py']);
  });

  it('A3: skill_id with whitespace + leading blank line is trimmed', async () => {
    const s = await loadSkills();
    const text = '<skill>\n<skill_id>\n   bar  \n</skill_id>\n<<<skill-file path=SKILL.md\nbody\n>>>\n</skill>';
    const r = s.extractSkillContainers(text);
    expect(r.containers[0].skillId).toBe('bar');
  });

  it('A3b: edit container can carry metadata without a SKILL.md payload', async () => {
    const s = await loadSkills();
    const text = '<skill>\n<skill_id>bar</skill_id>\n<category>data</category>\n</skill>';
    const r = s.extractSkillContainers(text);
    expect(r.containers[0].skillId).toBe('bar');
    expect(r.containers[0].files).toEqual([]);
    expect(r.containers[0].metadata).toEqual({ category: 'data' });
  });

  it('A3c: metadata tags inside a skill-file block are not parsed as container metadata', async () => {
    const s = await loadSkills();
    const text = '<skill>\n<skill_id>bar</skill_id>\n<<<skill-file path=SKILL.md\n---\nname: "bar"\ndescription_en: "desc"\ncategory: "general"\n---\n\nExample:\n<category>data</category>\n>>>\n</skill>';
    const r = s.extractSkillContainers(text);
    expect(r.containers[0].files).toHaveLength(1);
    expect(r.containers[0].metadata).toBeUndefined();
  });

  it('A4: every container is parsed in emission order; all stripped from cleanText', async () => {
    const s = await loadSkills();
    const text = '<skill>\n<skill_id>first</skill_id>\n<<<skill-file path=SKILL.md\nA\n>>>\n</skill>\nmid\n<skill>\n<skill_id>second</skill_id>\n<<<skill-file path=SKILL.md\nB\n>>>\n</skill>';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toHaveLength(2);
    expect(r.containers[0].skillId).toBe('first');
    expect(r.containers[1].skillId).toBe('second');
    expect(r.cleanText).toContain('mid');
    expect(r.cleanText).not.toContain('<skill>');
  });

  // ── Set A (parse-failure evidence): raw payload survives extraction ────
  // `extractSkillContainers` strips the container from cleanText before the
  // apply step runs. Without `raw`, a shape error costs the model its own
  // output: the next turn sees only "nothing was written" and cannot tell an
  // attribute mistake from a missing newline, so it re-sends the same blocks.
  it('A6: container whose blocks fail to parse still carries the raw payload', async () => {
    const s = await loadSkills();
    // One-line block: `SKILL_FILE_BLOCK_RE` needs a newline after the
    // attributes, so this parses to zero files.
    const text = '<skill>\n<<<skill-file path=SKILL.md>>>\nname: broken\n</skill>';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toHaveLength(1);
    expect(r.containers[0].files).toEqual([]);
    expect(r.containers[0].raw).toContain('<<<skill-file path=SKILL.md>>>');
    expect(r.containers[0].raw).toContain('name: broken');
    expect(r.cleanText).not.toContain('<<<skill-file');
  });

  it('A7: a genuinely empty container carries no raw payload', async () => {
    const s = await loadSkills();
    const r = s.extractSkillContainers('<skill>\n\n</skill>');
    expect(r.containers).toHaveLength(1);
    expect(r.containers[0].files).toEqual([]);
    expect(r.containers[0].raw).toBeUndefined();
  });

  // ── Set B: look-alike shapes (must NOT extract / must NOT mis-route) ───
  it('B1: bare prose without `<skill>` returns empty containers, untouched cleanText', async () => {
    const s = await loadSkills();
    const r = s.extractSkillContainers('I will write a skill that does X');
    expect(r.containers).toEqual([]);
    expect(r.cleanText).toBe('I will write a skill that does X');
  });

  it('B2: agent <skills> sub-tag must NOT match skill container', async () => {
    const s = await loadSkills();
    // The <skills> tag inside an <agent> container is a list, not the
    // commander's <skill>. Matching it would silently treat agent edits
    // as skill writes.
    const text = '<agent>\n<skills>\nfoo-skill\n</skills>\n</agent>';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toEqual([]);
    expect(r.cleanText).toBe(text);
  });

  it('B3: stray `<<<skill-file>>>` outside any `<skill>` container is left visible (LLM feedback)', async () => {
    const s = await loadSkills();
    // The block is visible prose, NOT processed. cleanText should still
    // contain it so the LLM sees it didn't take effect and self-corrects
    // next turn. Pre-emptive global stripping would silently swallow the
    // mistake.
    const text = 'before\n<<<skill-file path=foo.md\nbody\n>>>\nafter';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toEqual([]);
    expect(r.cleanText).toContain('<<<skill-file');
  });

  it('B4: unclosed `<skill>` tag is stripped from cleanText but not extracted', async () => {
    const s = await loadSkills();
    // Final-event text shouldn't have unclosed containers, but if one
    // slips through (mid-stream truncation / abort), don't extract it
    // (no closing tag = container intent unclear). Range-based clean
    // still removes the half-open tokens so naked `<skill>` doesn't
    // pollute the bubble.
    const text = '<skill>\n<skill_id>x</skill_id>\nno closing tag here';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toEqual([]);
    expect(r.cleanText).not.toContain('<skill>');
    expect(r.cleanText).not.toContain('<skill_id>');
  });

  // ── Set B (prose/code guard): containers inside code regions ──────────
  // Without this guard the LLM teaching/quoting the protocol to the user
  // — by emitting a fenced ```...``` example or an inline `<skill>...</skill>`
  // span — would falsely trigger a real skill write. This is the "agent
  // section line 229 / chat_skill_setup.md showing protocol" risk surface.

  it('B5: `<skill>` inside fenced non-XML code block must NOT match', async () => {
    const s = await loadSkills();
    const text = 'Here is the format:\n```\n<skill>\n<skill_id>example</skill_id>\n<<<skill-file path=SKILL.md\nname: "example"\n>>>\n</skill>\n```\nThat is the shape.';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toEqual([]);
    expect(r.cleanText).toBe(text); // Untouched — it's prose teaching, not a real op.
  });

  it('B5b: `<skill>` inside fenced ```xml block is treated as structural', async () => {
    const s = await loadSkills();
    const text = '```xml\n<skill>\n<skill_id>example</skill_id>\n<<<skill-file path=SKILL.md\nbody\n>>>\n</skill>\n```';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toHaveLength(1);
    expect(r.containers[0].skillId).toBe('example');
    expect(r.containers[0].files.map((f: any) => f.path)).toEqual(['SKILL.md']);
    expect(r.cleanText).toBe('```xml\n\n```');
  });

  it('B6: `<skill>` inside inline backtick span must NOT match', async () => {
    const s = await loadSkills();
    const text = 'Wrap your spec inside `<skill>...</skill>` and the system will pick it up.';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toEqual([]);
    expect(r.cleanText).toBe(text);
  });

  it('B6b: inline quoted `<skill>` text must NOT match', async () => {
    const s = await loadSkills();
    const text = '请输出 "<skill><skill_id>example</skill_id></skill>" 这些字符';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toEqual([]);
    expect(r.cleanText).toBe(text);
  });

  it('B7: real container AFTER a code-fence example — only the real one is extracted', async () => {
    const s = await loadSkills();
    // Critical: this is the failure mode the guard prevents — a naive
    // regex would match the FIRST `<skill>` (the fenced example) and
    // try to write fictional files, ignoring the real container below.
    const text = 'Format:\n```\n<skill>\n<skill_id>example</skill_id>\n</skill>\n```\nAnd here is the real one:\n<skill>\n<skill_id>real</skill_id>\n<<<skill-file path=SKILL.md\nbody\n>>>\n</skill>';
    const r = s.extractSkillContainers(text);
    expect(r.containers).toHaveLength(1);
    expect(r.containers[0].skillId).toBe('real');
    expect(r.cleanText).toContain('```');
    expect(r.cleanText).toContain('<skill>\n<skill_id>example</skill_id>'); // fenced example survives
  });
});

describe('skills › applySkillContainerFromCommander › create', () => {
  it('creates skill from frontmatter `name`, writes all blocks', async () => {
    const s = await loadSkills();
    const skillMdContent = '---\nname: "social-fetch"\ndescription_zh: "抓取并分析"\ndescription_en: "Fetch and analyze"\ncategory: "data"\n---\n\n# When to use\n…\n';
    const r = await s.applySkillContainerFromCommander({
      files: [
        { path: 'SKILL.md', content: skillMdContent },
        { path: 'scripts/fetch.py', content: 'print("hi")\n' },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.kind).toBe('created');
    expect(r.skillId).toBe('social-fetch');
    expect(r.written).toEqual(['SKILL.md', 'scripts/fetch.py']);
    const md = fs.readFileSync(path.join(customSkillsDir(), 'social-fetch', 'SKILL.md'), 'utf8');
    expect(md).toContain('description:');
    expect(md).not.toContain('description_en:');
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'social-fetch', '_meta.json'), 'utf8'));
    expect(meta.descriptions.en).toBe('Fetch and analyze');
    expect(meta.descriptions.zh).toBe('抓取并分析');
    expect(meta.category).toBe('data');
    expect(md).toContain('# When to use');
  });

  it('rejects create when SKILL.md block is missing', async () => {
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      files: [{ path: 'scripts/x.py', content: 'pass' }],
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/SKILL.md|缺少/);
  });

  it('rejects create when frontmatter has no `name`', async () => {
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      files: [{ path: 'SKILL.md', content: '---\ndescription_en: "x"\n---\n\nbody\n' }],
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/name|缺少/);
  });

  it('stores model-authored category metadata outside SKILL.md', async () => {
    const s = await loadSkills();
    const missing = await s.applySkillContainerFromCommander({
      files: [{ path: 'SKILL.md', content: '---\nname: "uncategorized"\ndescription_en: "x"\n---\n\nbody\n' }],
    });
    expect(missing.ok).toBe(true);
    expect(fs.readFileSync(path.join(customSkillsDir(), 'uncategorized', 'SKILL.md'), 'utf8'))
      .not.toContain('category:');

    const invalid = await s.applySkillContainerFromCommander({
      files: [{ path: 'SKILL.md', content: '---\nname: "badcat"\ndescription_en: "x"\ncategory: "bad category"\n---\n\nbody\n' }],
    });
    expect(invalid.ok).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'badcat', '_meta.json'), 'utf8'));
    expect(meta.category).toBe('general');
    expect(fs.readFileSync(path.join(customSkillsDir(), 'badcat', 'SKILL.md'), 'utf8'))
      .not.toContain('category:');
  });

  it('rejects create when name has Chinese characters (charset gate)', async () => {
    const s = await loadSkills();
    // Hard requirement from product: skill name must be ASCII only.
    const r = await s.applySkillContainerFromCommander({
      files: [{ path: 'SKILL.md', content: '---\nname: "中文技能"\n---\n\nbody\n' }],
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/name|invalid|名称/);
  });

  it('rejects create on collision with existing custom skill', async () => {
    writeCustomSkill('dup');
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      files: [{ path: 'SKILL.md', content: '---\nname: "dup"\n---\n\nbody\n' }],
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/already exists|已存在/);
  });
});

describe('skills › resolveSkillContainerTarget', () => {
  const bindings = new Map([
    ['review-notes-1', { id: 'release-review-notes' }],
    ['shipped-1', { id: 'shipped' }],
  ]);
  const container = (skillId?: string) => ({ skillId, files: [], metadata: { description_en: 'x' } });

  it('maps the run-scoped read ref the model used to the host Skill id', async () => {
    const s = await loadSkills();
    for (const ref of ['@skill/review-notes-1', '@skill/review-notes-1/SKILL.md', '  @skill/review-notes-1/  ']) {
      const r = s.resolveSkillContainerTarget(container(ref), bindings);
      expect(r).toMatchObject({ ok: true, container: { skillId: 'release-review-notes', metadata: { description_en: 'x' } } });
    }
  });

  it('keeps plain ids and create containers unchanged', async () => {
    const s = await loadSkills();
    expect(s.resolveSkillContainerTarget(container('release-review-notes'), bindings))
      .toEqual({ ok: true, container: container('release-review-notes') });
    expect(s.resolveSkillContainerTarget(container(undefined), bindings))
      .toEqual({ ok: true, container: container(undefined) });
  });

  it('fails an unknown or malformed ref instead of falling back to create', async () => {
    const s = await loadSkills();
    for (const ref of ['@skill/unknown-9', '@skill/', '@skill/review-notes-1/references/a.md', '@skill/../x']) {
      const r = s.resolveSkillContainerTarget({ ...container(ref), files: [{ path: 'SKILL.md', content: '---\nname: "x"\n---\n' }] }, bindings);
      expect(r.ok, ref).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/not found|不存在|找不到/i);
    }
  });

  it('does not treat look-alike ids as refs', async () => {
    const s = await loadSkills();
    for (const id of ['skill/review-notes-1', '@skills/review-notes-1', 'review-notes-1']) {
      expect(s.resolveSkillContainerTarget(container(id), bindings)).toEqual({ ok: true, container: container(id) });
    }
  });
});

describe('skills › applySkillContainerFromCommander › edit', () => {
  it('writes blocks to existing custom skill', async () => {
    writeCustomSkill('beta', 'name: "beta"\ndescription_en: "old"', 'old body');
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      skillId: 'beta',
      files: [{ path: 'scripts/run.py', content: 'pass\n' }],
    });
    expect(r.ok).toBe(true);
    expect(r.kind).toBe('updated');
    expect(r.skillId).toBe('beta');
    expect(r.written).toEqual(['scripts/run.py']);
    expect(fs.existsSync(path.join(customSkillsDir(), 'beta', 'scripts/run.py'))).toBe(true);
  });

  it('updates category from lightweight metadata without a full SKILL.md block', async () => {
    writeCustomSkill('beta', 'name: "beta"\ndescription_en: "old"\ncategory: "general"', 'old body');
    const s = await loadSkills();
    const before = fs.readFileSync(path.join(customSkillsDir(), 'beta', 'SKILL.md'), 'utf8');
    expect(before).toContain('old body');

    const r = await s.applySkillContainerFromCommander({
      skillId: 'beta',
      files: [],
      metadata: { category: 'data' },
    });

    expect(r.ok).toBe(true);
    expect(r.kind).toBe('updated');
    expect(r.written).toEqual(['SKILL.md']);
    const after = fs.readFileSync(path.join(customSkillsDir(), 'beta', 'SKILL.md'), 'utf8');
    expect(after).not.toContain('category: "data"');
    expect(after).toContain('old body');
    expect(after).toContain('description_en: "old"');
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'beta', '_meta.json'), 'utf8'));
    expect(meta.category).toBe('data');
  });

  // A single-language description edit must persist and be what the Skill
  // reports afterwards; the host previously wrote the old frontmatter
  // description back and returned `updated` (2026-10-17 app-assist finding).
  it.each(['en', 'zh'] as const)('persists a description_en-only edit on an English-only Skill (UI %s)', async (lang) => {
    writeCustomSkill('review-notes', 'name: "review-notes"\ndescription: "Review release notes."', '# Release review\n');
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage(lang);
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      skillId: 'review-notes', files: [],
      metadata: { description_en: 'Review release notes and report blocking evidence.' },
    });
    expect(r.ok).toBe(true);
    const skill = await s.getCustomSkill('review-notes');
    expect(skill?.description_en).toBe('Review release notes and report blocking evidence.');
    const md = fs.readFileSync(path.join(customSkillsDir(), 'review-notes', 'SKILL.md'), 'utf8');
    expect(md).toContain('# Release review');
    expect(md).not.toContain('description_en:');
  });

  it.each([
    ['en', 'description_en', '审查发布说明。', 'Review notes and blockers.'],
    ['zh', 'description_en', '审查发布说明。', 'Review notes and blockers.'],
    ['en', 'description_zh', '审查发布说明并报告阻塞证据。', 'Review release notes.'],
    ['zh', 'description_zh', '审查发布说明并报告阻塞证据。', 'Review release notes.'],
  ] as const)('keeps the other language when editing one side of a bilingual Skill (UI %s, %s)', async (lang, field, zh, en) => {
    writeCustomSkill('bilingual', 'name: "bilingual"\ndescription: "Review release notes."', 'body');
    fs.writeFileSync(path.join(customSkillsDir(), 'bilingual', '_meta.json'),
      JSON.stringify({ descriptions: { zh: '审查发布说明。', en: 'Review release notes.' } }));
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage(lang);
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      skillId: 'bilingual', files: [], metadata: { [field]: field === 'description_en' ? en : zh },
    });
    expect(r.ok).toBe(true);
    const skill = await s.getCustomSkill('bilingual');
    expect(skill?.description_zh).toBe(zh);
    expect(skill?.description_en).toBe(en);
  });

  it('accepts whitespace the host normalizes in a description edit', async () => {
    writeCustomSkill('spacing', 'name: "spacing"\ndescription: "Old."', 'body');
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      skillId: 'spacing', files: [], metadata: { description_en: 'New   spaced\ndescription.' },
    });
    expect(r.ok).toBe(true);
    expect((await s.getCustomSkill('spacing'))?.description_en).toBe('New spaced description.');
  });

  it('rejects edit on builtin skill (read-only outside dev panel)', async () => {
    fs.mkdirSync(path.join(builtinSkillsDir(), 'shipped'), { recursive: true });
    fs.writeFileSync(
      path.join(builtinSkillsDir(), 'shipped', 'SKILL.md'),
      '---\nname: "shipped"\n---\n\nbody\n',
    );
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      skillId: 'shipped',
      files: [{ path: 'SKILL.md', content: '---\nname: "shipped"\n---\n\ntampered\n' }],
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/marketplace|平台技能|マーケットプレイス/i);
    // Original body preserved.
    expect(fs.readFileSync(path.join(builtinSkillsDir(), 'shipped', 'SKILL.md'), 'utf8'))
      .toContain('body');
  });

  it('creates when skill_id target is missing but a full SKILL.md payload is present', async () => {
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      skillId: 'nonexistent',
      files: [{
        path: 'SKILL.md',
        content: '---\nname: "nonexistent"\ndescription_zh: "测试技能"\ndescription_en: "Test skill"\ncategory: "general"\n---\n\n# When to use\nUse for test prompts.\n',
      }],
    });
    expect(r.ok).toBe(true);
    expect(r.kind).toBe('created');
    expect(r.skillId).toBe('nonexistent');
    expect(fs.existsSync(path.join(customSkillsDir(), 'nonexistent', 'SKILL.md'))).toBe(true);
  });

  it('rejects missing skill_id target when there is no SKILL.md create payload', async () => {
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      skillId: 'nonexistent',
      files: [{ path: 'scripts/run.py', content: 'pass\n' }],
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not found|不存在/i);
  });

  it('auto-renames the dir when SKILL.md `name` changes', async () => {
    writeCustomSkill('oldname', 'name: "oldname"\ndescription_en: "x"\ncategory: "general"', 'body');
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      skillId: 'oldname',
      files: [{ path: 'SKILL.md', content: '---\nname: "newname"\ndescription_en: "x"\ncategory: "general"\n---\n\nbody\n' }],
    });
    expect(r.ok).toBe(true);
    expect(r.skillId).toBe('newname');
    expect(fs.existsSync(path.join(customSkillsDir(), 'oldname'))).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'newname'))).toBe(true);
  });

  it('best-effort: one rejected path does not roll back successful writes', async () => {
    writeCustomSkill('keep', 'name: "keep"\ndescription_en: "x"', 'body');
    const s = await loadSkills();
    const r = await s.applySkillContainerFromCommander({
      skillId: 'keep',
      files: [
        { path: 'good.txt', content: 'kept' },
        { path: '../escape', content: 'should reject' },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.written).toEqual(['good.txt']);
    expect(r.rejected).toEqual(['../escape']);
    expect(fs.readFileSync(path.join(customSkillsDir(), 'keep', 'good.txt'), 'utf8')).toBe('kept');
  });
});

// hashTree / syncBuiltinSkills removed. Platform skills now arrive via marketplace install and live at
// `<uid>/local/marketplace/skills/<id>/` per machine — see features/marketplace_*.ts.

describe('skills › listSkills', () => {
  it.each([
    ['custom', 'stamp', 'EPERM'], ['marketplace', 'stamp', 'EIO'],
    ['custom', 'enumerate', 'EACCES'], ['marketplace', 'enumerate', 'EBUSY'],
  ] as const)('does not publish or cache unknown private ownership after %s/%s %s and recovers', async (source, stage, code) => {
    const root = source === 'custom' ? customSkillsDir() : builtinSkillsDir();
    const file = path.join(root, 'z-private-canary', 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = Buffer.from('---\nname: Private canary\ndescription: Private description\nownerAgent: owner-canary\n---\nPrivate body\n');
    fs.writeFileSync(file, bytes);
    writeCustomSkill('a-healthy');
    const enabled = await import('../../../src/main/features/component_enabled');
    enabled.setSkillEnabled(TEST_UID, 'z-private-canary', false);
    const s = await loadSkills();
    const paths = await import('../../../src/main/paths');
    const cache = paths.userSkillCatalogCacheFile(TEST_UID);
    const nativeFs = createRequire(import.meta.url)('node:fs');
    const method = stage === 'stamp' ? 'statSync' : 'readdirSync';
    const original = nativeFs[method].bind(nativeFs);
    const fault = Object.assign(new Error('private-error-canary'), { code, path: file });
    const spy = vi.spyOn(nativeFs, method).mockImplementation((...args: any[]) => {
      if (args[0] === root) throw fault;
      return original(...args);
    });
    syncBuiltinESMExports();
    const warn = vi.spyOn(console, 'warn');
    expectTestLog({ level: 'warn', message: /skill catalog read failed/ });
    try {
      // An unreadable root hides a whole source, so the catalog is unknown.
      await expect(s.listSkills()).rejects.toThrow('Skill catalog unavailable');
      await expect(s.listAgentPrivateSkills()).rejects.toThrow('Skill catalog unavailable');
      expect(fs.existsSync(cache)).toBe(false);
      const receipts = warn.mock.calls.filter((call) => call[1] === 'skill catalog read failed');
      expect(receipts).toHaveLength(1);
      // Enumeration is first encountered while checking catalog freshness.
      expect(receipts[0][2]).toEqual({ source, stage: 'stamp', error_code: code });
      expect(JSON.stringify(receipts)).not.toMatch(/canary|Private|SKILL\.md/);
    } finally {
      warn.mockRestore();
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    // No manual invalidation or file rewrite is needed after access recovers.
    expect((await s.listSkills()).map((row) => row.id)).toEqual(['a-healthy']);
    expect(await s.listAgentPrivateSkills()).toMatchObject([{
      id: 'z-private-canary', source, ownerAgent: 'owner-canary', enabled: false,
    }]);
    expect(fs.readFileSync(file)).toEqual(bytes);
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
    expect((await (await loadSkills()).listSkills()).map((row) => row.id)).toEqual(['a-healthy']);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it.each([
    ['custom', 'read', 'EACCES'], ['marketplace', 'read', 'EIO'],
    ['custom', 'stat', 'EPERM'], ['marketplace', 'stat', 'EACCES'],
  ] as const)('skips one unreadable %s Skill (%s %s) and keeps every other Skill available', async (source, op, code) => {
    const root = source === 'custom' ? customSkillsDir() : builtinSkillsDir();
    const file = path.join(root, 'z-private-canary', 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = Buffer.from('---\nname: Private canary\ndescription: Private description\nownerAgent: owner-canary\n---\nPrivate body\n');
    fs.writeFileSync(file, bytes);
    writeCustomSkill('a-healthy');
    writeMarketplaceSkill('aabbccddeeff', 'Healthy platform');
    const healthyFile = path.join(customSkillsDir(), 'a-healthy', 'SKILL.md');
    const enabled = await import('../../../src/main/features/component_enabled');
    enabled.setSkillEnabled(TEST_UID, 'z-private-canary', false);
    const s = await loadSkills();
    const paths = await import('../../../src/main/paths');
    const cache = paths.userSkillCatalogCacheFile(TEST_UID);
    const nativeFs = createRequire(import.meta.url)('node:fs');
    const fault = Object.assign(new Error('private-error-canary'), { code, path: file });
    const read = nativeFs.readFileSync.bind(nativeFs);
    const stat = nativeFs.statSync.bind(nativeFs);
    const readSpy = vi.spyOn(nativeFs, 'readFileSync').mockImplementation((...args: any[]) => {
      if (op === 'read' && args[0] === file) throw fault;
      return read(...args);
    });
    const statSpy = vi.spyOn(nativeFs, 'statSync').mockImplementation((...args: any[]) => {
      if (op === 'stat' && args[0] === file) throw fault;
      return stat(...args);
    });
    syncBuiltinESMExports();
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const warn = vi.spyOn(console, 'warn');
    expectTestLog({ level: 'warn', message: /skill catalog read failed/ });
    const receipts = () => warn.mock.calls.filter((call) => call[1] === 'skill catalog read failed');
    // Every full scan reads each healthy SKILL.md once.
    const scans = () => readSpy.mock.calls.filter(([target]) => target === healthyFile).length;
    const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
    try {
      for (let i = 0; i < 5; i++) expect(ids(await s.listSkills())).toEqual(['a-healthy', 'aabbccddeeff']);
      // The unreadable agent-private Skill is hidden, never published as public.
      expect(await s.listAgentPrivateSkills()).toEqual([]);
      // The partial scan is reused within its retry window instead of rescanning per call.
      expect(scans()).toBe(1);
      expect(fs.existsSync(cache)).toBe(false);
      expect(receipts()).toHaveLength(1);
      expect(receipts()[0][2]).toEqual({ source, stage: 'definition', error_code: code });
      now += 2_001;
      expect(ids(await s.listSkills())).toEqual(['a-healthy', 'aabbccddeeff']);
      expect(scans()).toBe(2);
      expect(receipts()).toHaveLength(1);
      expect(fs.existsSync(cache)).toBe(false);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/canary|Private|SKILL\.md/);
    } finally {
      clock.mockRestore();
      warn.mockRestore();
      readSpy.mockRestore();
      statSpy.mockRestore();
      syncBuiltinESMExports();
    }
    // The mocked clock ran ahead; returning to real time is a backwards jump
    // that must expire the partial scan rather than extend it.
    expect(ids(await s.listSkills())).toEqual(['a-healthy', 'aabbccddeeff']);
    expect(await s.listAgentPrivateSkills()).toMatchObject([{
      id: 'z-private-canary', source, ownerAgent: 'owner-canary', enabled: false,
    }]);
    expect(fs.existsSync(cache)).toBe(true);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('keeps an unreadable platform Skill id reserved instead of surfacing a same-id custom copy', async () => {
    writeMarketplaceSkill('shadowed', 'Platform copy');
    writeCustomSkill('shadowed', 'name: "Custom copy"\ndescription: "x"');
    writeCustomSkill('other');
    const file = path.join(builtinSkillsDir(), 'shadowed', 'SKILL.md');
    const s = await loadSkills();
    const nativeFs = createRequire(import.meta.url)('node:fs');
    const read = nativeFs.readFileSync.bind(nativeFs);
    const spy = vi.spyOn(nativeFs, 'readFileSync').mockImplementation((...args: any[]) => {
      if (args[0] === file) throw Object.assign(new Error('denied'), { code: 'EIO' });
      return read(...args);
    });
    syncBuiltinESMExports();
    expectTestLog({ level: 'warn', message: /skill catalog read failed/ });
    expectTestLog({ level: 'warn', message: /id conflict/ });
    try {
      expect((await s.listSkills()).map((row) => row.id)).toEqual(['other']);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  });

  it('defers the legacy enabled-state repair while a Skill is unreadable', async () => {
    writeMarketplaceSkill('74e05fe08cc5', 'agent-browser');
    writeCustomSkill('agent-browser');
    const enabled = await import('../../../src/main/features/component_enabled');
    enabled.setSkillEnabled(TEST_UID, 'agent-browser', false);
    const file = path.join(customSkillsDir(), 'agent-browser', 'SKILL.md');
    const s = await loadSkills();
    const nativeFs = createRequire(import.meta.url)('node:fs');
    const read = nativeFs.readFileSync.bind(nativeFs);
    const spy = vi.spyOn(nativeFs, 'readFileSync').mockImplementation((...args: any[]) => {
      if (args[0] === file) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return read(...args);
    });
    syncBuiltinESMExports();
    expectTestLog({ level: 'warn', message: /skill catalog read failed/ });
    try {
      // The unreadable custom Skill still owns the legacy key; an incomplete
      // list must not move it onto the same-name platform Skill.
      expect((await s.listSkills()).map((row) => [row.id, row.enabled])).toEqual([['74e05fe08cc5', true]]);
      await expect(s.repairLegacySkillEnabledIdsForActiveUser()).rejects.toThrow('Skill catalog incomplete');
      expect(enabled.readEnabledMap(TEST_UID).skills).toEqual({ 'agent-browser': false });
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2_001);
    try {
      const rows = await s.listSkills();
      expect(rows.find((row) => row.id === 'agent-browser')?.enabled).toBe(false);
      expect(rows.find((row) => row.id === '74e05fe08cc5')?.enabled).toBe(true);
      expect(await s.repairLegacySkillEnabledIdsForActiveUser()).toBe(0);
    } finally { clock.mockRestore(); }
    expect(enabled.readEnabledMap(TEST_UID).skills).toEqual({ 'agent-browser': false });
  });

  it.each(['custom', 'marketplace'])('rebuilds legacy fallback projections before publishing %s private entries', async (source) => {
    const root = source === 'custom' ? customSkillsDir() : builtinSkillsDir();
    const file = path.join(root, 'private-canary', 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = Buffer.from('---\nname: Private canary\nownerAgent: owner-canary\n---\nBody\n');
    fs.writeFileSync(file, bytes);
    const s = await loadSkills();
    expect(await s.listSkills()).toEqual([]);
    const paths = await import('../../../src/main/paths');
    const cache = paths.userSkillCatalogCacheFile(TEST_UID);
    const snapshot = JSON.parse(fs.readFileSync(cache, 'utf8'));
    // A previous failed read persisted defaults with no ownership, despite
    // matching directory stamps. The original definition is authoritative.
    fs.writeFileSync(cache, JSON.stringify({ ...snapshot, version: 3, data: [{
      id: 'private-canary', name: 'private-canary', source,
      description_zh: '', description_en: '', category: '', enabled: true,
    }] }));
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
    const restarted = await loadSkills();
    expect(await restarted.listSkills()).toEqual([]);
    expect(await restarted.listAgentPrivateSkills()).toMatchObject([{ ownerAgent: 'owner-canary' }]);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it.each(['custom', 'marketplace'])('rebuilds pre-BOM catalog metadata after restart without exposing private %s Skills', async (source) => {
    const id = 'aabbccddeeff';
    const root = source === 'custom' ? customSkillsDir() : builtinSkillsDir();
    const file = path.join(root, id, 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = Buffer.from('\uFEFF---\nname: Owned fixture\ndescription: Private fixture\nownerAgent: fixture-owner\n---\nBody');
    fs.writeFileSync(file, bytes);
    const first = await loadSkills();
    expect(await first.listSkills()).toEqual([]);
    first.setSkillEnabledForActiveUser(id, false);
    const paths = await import('../../../src/main/paths');
    const cacheFile = paths.userSkillCatalogCacheFile(TEST_UID);
    const snapshot = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    // Old readers persisted the directory id and blank metadata for BOM files.
    // Keep real inventory stamps so only rejecting the obsolete projection can
    // restore the original identity/ownership on the first post-upgrade read.
    fs.writeFileSync(cacheFile, JSON.stringify({
      ...snapshot, version: 2,
      data: [{ id, name: id, source, description_zh: '', description_en: '', category: '', enabled: true }],
    }));
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
    const restarted = await loadSkills();
    expect(await restarted.listSkills()).toEqual([]);
    expect(await restarted.listAgentPrivateSkills()).toMatchObject([{
      id, source, name: 'Owned fixture', description_en: 'Private fixture', ownerAgent: 'fixture-owner', enabled: false,
    }]);
    expect(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).version).toBe(4);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('reuses the persisted catalog after a module restart and honors force invalidation', async () => {
    writeCustomSkill('persisted-skill', 'name: "Old Skill"\ndescription: "cached"');
    const first = await loadSkills();
    expect((await first.listSkills())[0].name).toBe('Old Skill');

    fs.writeFileSync(
      path.join(customSkillsDir(), 'persisted-skill', 'SKILL.md'),
      '---\nname: "New Skill"\ndescription: "fresh"\n---\n',
    );
    vi.resetModules();
    const users = await import('../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const restarted = await loadSkills();
    expect((await restarted.listSkills())[0].name).toBe('Old Skill');

    restarted.clearSkillListCache();
    expect((await restarted.listSkills())[0].name).toBe('New Skill');
  });

  it('returns empty when both dirs are missing', async () => {
    const s = await loadSkills();
    const list = await s.listSkills();
    expect(list).toEqual([]);
  });

  it('lists custom skills from frontmatter', async () => {
    // Legacy `description` (English) migrates to `description_en`.
    writeCustomSkill('alpha', 'name: "Alpha"\ndescription: "The first"');
    const s = await loadSkills();
    const list = await s.listSkills();
    expect(list).toEqual([
      { id: 'alpha', name: 'Alpha', source: 'custom', description_zh: '', description_en: 'The first', category: '', create_uid: undefined, enabled: true },
    ]);
  });

  it('keeps disabled state when the list is served from cache', async () => {
    writeCustomSkill('alpha', 'name: "Alpha"\ndescription: "The first"');
    const s = await loadSkills();

    expect((await s.listSkills()).find((x) => x.id === 'alpha')?.enabled).toBe(true);
    s.setSkillEnabledForActiveUser('alpha', false);

    expect((await s.listSkills()).find((x) => x.id === 'alpha')?.enabled).toBe(false);
    expect((await s.listSkills()).find((x) => x.id === 'alpha')?.enabled).toBe(false);
  });

  it('repairs a legacy disabled display-name key to the unique canonical marketplace id', async () => {
    writeMarketplaceSkill('74e05fe08cc5', 'agent-browser');
    const enabled = await import('../../../src/main/features/component_enabled');
    enabled.setSkillEnabled(TEST_UID, 'agent-browser', false);
    const legacyClock = enabled.readEnabledMap(TEST_UID)._item_updated_at?.skills?.['agent-browser'] || 0;

    const s = await loadSkills();
    const row = (await s.listSkills()).find((skill) => skill.id === '74e05fe08cc5');

    expect(row?.enabled).toBe(false);
    const map = enabled.readEnabledMap(TEST_UID);
    expect(map.skills).toEqual({ '74e05fe08cc5': false });
    expect(map._item_updated_at?.skills?.['agent-browser']).toBeGreaterThan(legacyClock);
    expect(map._item_updated_at?.skills?.['74e05fe08cc5']).toBeGreaterThan(legacyClock);

    s.setSkillEnabledForActiveUser('74e05fe08cc5', true);
    expect((await s.listSkills()).find((skill) => skill.id === '74e05fe08cc5')?.enabled).toBe(true);
    expect(enabled.readEnabledMap(TEST_UID).skills).toEqual({});
  });

  it('does not steal a legacy disabled key from an existing custom skill id', async () => {
    writeMarketplaceSkill('74e05fe08cc5', 'agent-browser');
    writeCustomSkill('agent-browser');
    const enabled = await import('../../../src/main/features/component_enabled');
    enabled.setSkillEnabled(TEST_UID, 'agent-browser', false);

    const s = await loadSkills();
    const rows = await s.listSkills();

    expect(rows.find((skill) => skill.id === 'agent-browser')?.enabled).toBe(false);
    expect(rows.find((skill) => skill.id === '74e05fe08cc5')?.enabled).toBe(true);
    expect(enabled.readEnabledMap(TEST_UID).skills).toEqual({ 'agent-browser': false });
  });

  it('leaves an ambiguous legacy display-name key untouched', async () => {
    writeMarketplaceSkill('74e05fe08cc5', 'agent-browser');
    writeMarketplaceSkill('cb90c8437a71', 'agent-browser');
    const enabled = await import('../../../src/main/features/component_enabled');
    enabled.setSkillEnabled(TEST_UID, 'agent-browser', false);

    const s = await loadSkills();
    const rows = await s.listSkills();

    expect(rows.filter((skill) => skill.name === 'agent-browser').every((skill) => skill.enabled)).toBe(true);
    expect(enabled.readEnabledMap(TEST_UID).skills).toEqual({ 'agent-browser': false });
  });

  it('ignores skill directories that do not contain SKILL.md', async () => {
    fs.mkdirSync(path.join(customSkillsDir(), 'empty-custom'), { recursive: true });
    const platformOnlyMeta = path.join(builtinSkillsDir(), 'empty-platform');
    fs.mkdirSync(platformOnlyMeta, { recursive: true });
    fs.writeFileSync(path.join(platformOnlyMeta, '_install.json'), JSON.stringify({ version: '1.0.0' }));

    const s = await loadSkills();
    expect(await s.listSkills()).toEqual([]);
  });

  it('does not let an empty custom directory shadow a valid marketplace skill', async () => {
    fs.mkdirSync(path.join(customSkillsDir(), 'dup'), { recursive: true });
    const builtinDir = path.join(builtinSkillsDir(), 'dup');
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.writeFileSync(path.join(builtinDir, 'SKILL.md'),
      '---\nname: "Marketplace Dup"\ndescription: "mx"\n---\n');

    const s = await loadSkills();
    const list = await s.listSkills();

    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('dup');
    expect(list[0].source).toBe('marketplace');
    expect(list[0].description_en).toBe('mx');
  });

  it('refreshes the list when SKILL.md appears inside an existing empty directory', async () => {
    const dir = path.join(customSkillsDir(), 'late-skill');
    fs.mkdirSync(dir, { recursive: true });

    const s = await loadSkills();
    expect(await s.listSkills()).toEqual([]);

    fs.writeFileSync(path.join(dir, 'SKILL.md'),
      '---\nname: "Late Skill"\ndescription: "now valid"\n---\n');

    const list = await s.listSkills();
    expect(list.map((x) => x.id)).toEqual(['late-skill']);
    expect(list[0].name).toBe('Late Skill');
  });

  it('marketplace wins when custom has same id', async () => {
    writeCustomSkill('dup', 'name: "Custom Dup"\ndescription: "cx"');
    const builtinDir = path.join(builtinSkillsDir(), 'dup');
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.writeFileSync(path.join(builtinDir, 'SKILL.md'),
      '---\nname: "Builtin Dup"\ndescription: "bx"\n---\n');
    const s = await loadSkills();
    const list = await s.listSkills();
    const dup = list.filter((x) => x.id === 'dup');
    expect(dup).toHaveLength(1);
    expect(dup[0].source).toBe('marketplace');
    expect(dup[0].description_en).toBe('bx');
  });

  it('uses platform frontmatter descriptions instead of a duplicate legacy sidecar pair', async () => {
    const dir = path.join(builtinSkillsDir(), 'platform-pair');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), [
      '---',
      'name: "Platform Pair"',
      'description_zh: "平台中文"',
      'description_en: "Platform English"',
      '---',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, '_meta.json'), JSON.stringify({
      descriptions: { zh: '旧中文', en: 'Legacy English' },
    }));

    const s = await loadSkills();
    const found = (await s.listSkills()).find((x) => x.id === 'platform-pair');
    expect(found?.description_zh).toBe('平台中文');
    expect(found?.description_en).toBe('Platform English');
  });

  it('exposes marketplace install version and freshness metadata', async () => {
    const builtinDir = path.join(builtinSkillsDir(), 'platform-skill');
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.writeFileSync(path.join(builtinDir, 'SKILL.md'),
      '---\nname: "Platform Skill"\ndescription: "platform"\n---\n');
    fs.writeFileSync(path.join(builtinDir, '_install.json'), JSON.stringify({
      version: '2.0.1',
      published_at: 1747066800000,
      updated_at: 1747067800000,
      default_install: true,
    }));

    const s = await loadSkills();
    const found = (await s.listSkills()).find((x) => x.id === 'platform-skill');
    expect(found?.version).toBe('2.0.1');
    expect(found?.marketplace_published_at).toBe(1747066800000);
    expect(found?.marketplace_updated_at).toBe(1747067800000);
    expect(found?.default_install).toBe(true);
  });

  it('keeps marketplace skill metadata read-only in the open build', async () => {
    const dir = path.join(builtinSkillsDir(), 'platform-excel');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'),
      '---\nname: "Old platform skill"\ndescription: "platform"\n---\n\nUse when editing spreadsheets.\n');

    const s = await loadSkills();
    const result = await s.applySkillMetadataForEdit('platform-excel', { name: 'Excel / XLSX' });

    expect(result.ok).toBe(false);
    expect(result.skillId).toBe('platform-excel');
    expect(result.written).toBe(false);
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.existsSync(path.join(builtinSkillsDir(), 'Excel / XLSX'))).toBe(false);
    const after = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    expect(s.parseSkillFrontmatter(after).name).toBe('Old platform skill');
    expect((await s.listSkills()).find((x) => x.id === 'platform-excel')?.name)
      .toBe('Old platform skill');
  });

  it('cache-only invalidator picks up marketplace file rewrites', async () => {
    const parent = builtinSkillsDir();
    const dir = path.join(parent, 'platform-skill');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'),
      '---\nname: "Old platform skill"\ndescription: "old"\n---\n');
    const fixedStamp = new Date('2026-01-01T00:00:00.000Z');
    fs.utimesSync(parent, fixedStamp, fixedStamp);

    const s = await loadSkills();
    expect((await s.listSkills()).find((x) => x.id === 'platform-skill')?.name)
      .toBe('Old platform skill');

    fs.writeFileSync(path.join(dir, 'SKILL.md'),
      '---\nname: "New platform skill"\ndescription: "new"\n---\n');
    fs.utimesSync(parent, fixedStamp, fixedStamp);

    expect((await s.listSkills()).find((x) => x.id === 'platform-skill')?.name)
      .toBe('Old platform skill');
    s.clearSkillListCache();
    expect((await s.listSkills()).find((x) => x.id === 'platform-skill')?.name)
      .toBe('New platform skill');
  });
});

describe('skills › getCustomSkill', () => {
  it('returns null for missing skill', async () => {
    const s = await loadSkills();
    expect(await s.getCustomSkill('missing')).toBeNull();
  });

  it('returns null for a directory without SKILL.md', async () => {
    fs.mkdirSync(path.join(customSkillsDir(), 'empty-custom'), { recursive: true });
    const s = await loadSkills();
    expect(await s.getCustomSkill('empty-custom')).toBeNull();
  });

  it('returns id/name/description/dir for existing skill', async () => {
    writeCustomSkill('alpha', 'name: "Alpha"\ndescription: "desc"');
    const s = await loadSkills();
    const sk = await s.getCustomSkill('alpha');
    expect(sk).toEqual({
      id: 'alpha',
      name: 'Alpha',
      description_zh: '',
      description_en: 'desc',
      category: '',
      status: '',
      source: 'custom',
      dir: path.join(customSkillsDir(), 'alpha'),
    });
  });
});

describe('skills › createCustomSkill', () => {
  it('creates a new skill dir with SKILL.md', async () => {
    const s = await loadSkills();
    const sk = await s.createCustomSkill('my-skill', 'my desc');
    expect(sk?.id).toBe('my-skill');
    expect(sk?.description_en).toBe('my desc');
    const md = path.join(customSkillsDir(), 'my-skill', 'SKILL.md');
    expect(fs.existsSync(md)).toBe(true);
    expect(fs.readFileSync(md, 'utf8')).toContain('name: "my-skill"');
  });

  it('keeps a single custom description in SKILL.md instead of _meta.json', async () => {
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage('zh');
    const s = await loadSkills();

    const sk = await s.createCustomSkill('zh-skill', '当前语言简介');

    expect(sk?.description_zh).toBe('当前语言简介');
    expect(sk?.description_en).toBe('');
    const md = fs.readFileSync(path.join(customSkillsDir(), 'zh-skill', 'SKILL.md'), 'utf8');
    expect(md).toContain('description: "当前语言简介"');
    expect(md).not.toContain('description_zh:');
    expect(md).not.toContain('description_en:');
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'zh-skill', '_meta.json'), 'utf8'));
    expect(meta.descriptions).toBeUndefined();
    expect(meta.description_zh).toBeUndefined();
    expect(meta.description_en).toBeUndefined();
  });

  it('throws on invalid name', async () => {
    const s = await loadSkills();
    await expect(s.createCustomSkill('1bad', '')).rejects.toThrow();
  });

  it('throws on duplicate custom id', async () => {
    writeCustomSkill('dup');
    const s = await loadSkills();
    await expect(s.createCustomSkill('dup', '')).rejects.toThrow(/already exists|已存在/);
  });

  it('throws when name collides with builtin', async () => {
    const builtinDir = path.join(builtinSkillsDir(), 'fixed');
    fs.mkdirSync(builtinDir, { recursive: true });
    const s = await loadSkills();
    await expect(s.createCustomSkill('fixed', '')).rejects.toThrow(/conflicts with a marketplace|与平台技能冲突|マーケットプレイスのスキルと競合/);
  });
});

describe('skills › createFromDir', () => {
  it('distinguishes directory admission failures without exposing the selected path or creating a Skill', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const s = await loadSkills();
      const empty = path.join(srcParent, 'empty');
      const file = path.join(srcParent, 'private-note.txt');
      fs.mkdirSync(empty);
      fs.writeFileSync(file, 'private input');
      const cases = [
        ['relative-directory', 'import_path_not_absolute'],
        [path.join(srcParent, 'missing'), 'import_source_unavailable'],
        [file, 'import_path_not_dir'],
        [empty, 'import_empty'],
      ];
      const before = fs.existsSync(customSkillsDir()) ? fs.readdirSync(customSkillsDir()).sort() : [];
      for (const [source, code] of cases) {
        const result = await s.createFromDir(null, null, source);
        expect(result).toMatchObject({ ok: false, code });
        expect(result.error).toBeTruthy();
        expect(result.code).not.toContain(srcParent);
      }
      const after = fs.existsSync(customSkillsDir()) ? fs.readdirSync(customSkillsDir()).sort() : [];
      expect(after).toEqual(before);
      expect(fs.readFileSync(file, 'utf8')).toBe('private input');
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('allows the current macOS temp tree while keeping neighboring private trees blocked', async () => {
    const s = await loadSkills();
    const options = {
      platform: 'darwin' as const,
      sourceRoot: '/Applications/Orkas.app/Contents/Resources',
      workspaceRoot: '/Users/test/.orkas/data',
      homeDir: '/Users/alice',
      tempDir: '/private/var/folders/ab/session/T',
    };

    expect(s._isBlacklistedImportSourceForTest(
      '/private/var/folders/ab/session/T/orkas-skill-package-123', options,
    ).blocked).toBe(false);
    expect(s._isBlacklistedImportSourceForTest('/private/var/db/orkas-skill', options).blocked).toBe(true);
  });

  it('enforces Windows import blacklists case-insensitively on the actual system drive', async () => {
    const s = await loadSkills();
    const options = {
      platform: 'win32' as const,
      env: {
        SystemRoot: 'D:\\Windows',
        ProgramFiles: 'D:\\Program Files',
        'ProgramFiles(x86)': 'D:\\Program Files (x86)',
        ProgramW6432: 'D:\\Program Files',
      },
      sourceRoot: 'D:\\Code\\Orkas\\PC',
      workspaceRoot: 'D:\\.orkas\\data',
      homeDir: 'D:\\Users\\Alice',
    };

    expect(s._isBlacklistedImportSourceForTest('d:\\WINDOWS\\System32', options).blocked).toBe(true);
    expect(s._isBlacklistedImportSourceForTest('d:\\program files\\Vendor', options).blocked).toBe(true);
    expect(s._isBlacklistedImportSourceForTest('d:\\CODE\\ORKAS\\pc\\src', options).blocked).toBe(true);
    expect(s._isBlacklistedImportSourceForTest('d:\\users\\alice\\.SSH', options).blocked).toBe(true);
    expect(s._isBlacklistedImportSourceForTest('D:\\Users\\Alice', options).blocked).toBe(true);

    expect(s._isBlacklistedImportSourceForTest('D:\\Windows.old\\Skill', options).blocked).toBe(false);
    expect(s._isBlacklistedImportSourceForTest('D:\\Program Files-old\\Skill', options).blocked).toBe(false);
    expect(s._isBlacklistedImportSourceForTest('E:\\portable-skills\\safe', options).blocked).toBe(false);
  });

  it('reports the actual filtered file count when the import exceeds the limit', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const src = path.join(srcParent, 'source-too-many');
      fs.mkdirSync(src, { recursive: true });
      for (let i = 0; i < 205; i += 1) {
        fs.writeFileSync(path.join(src, `file-${String(i).padStart(3, '0')}.md`), 'x');
      }
      fs.writeFileSync(path.join(src, '.DS_Store'), 'ignored');
      fs.writeFileSync(path.join(src, 'package.json'), '{}');
      fs.mkdirSync(path.join(src, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(src, 'node_modules', 'ignored.js'), 'ignored');

      const s = await loadSkills();
      const r = await s.createFromDir(null, null, src);

      expect(r.ok).toBe(false);
      expect(r.code).toBe('import_too_many_files');
      expect(r.error).toContain('205');
      expect(r.error).toContain('200');
      expect(r.error).not.toContain('201');
      expect(fs.existsSync(path.join(customSkillsDir(), 'source-too-many'))).toBe(false);
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('installs a local source SKILL.md folder directly, then seeds metadata-only edit chat', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const modelCalls: any[] = [];
      chatImpl.current = async (opts: any) => {
        modelCalls.push(opts);
        return { ok: true, text: JSON.stringify({ category: 'education' }), error: '', aborted: false };
      };
      const src = path.join(srcParent, 'growth');
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'SKILL.md'), [
        '---',
        'name: "growth"',
        'description: "待整理的技能"',
        '---',
        '',
        '# Imported body',
      ].join('\n'));
      fs.writeFileSync(path.join(src, '_meta.json'), JSON.stringify({ category: 'data' }, null, 2), 'utf8');
      fs.writeFileSync(path.join(src, '领域头部开源项目与Agent驱动机会.md'), '参考资料\n', 'utf8');

      const s = await loadSkills();
      const r = await s.createFromDir(null, null, src);

      expect(r.ok).toBe(true);
      expect(r.seedModelText).toContain('growth');
      expect(r.seedModelText).not.toContain('metadata');
      expect(r.seedModelText).not.toContain('SKILL.md');
      expect(r.seedModelText!.length).toBeLessThan(120);
      expect(r.seedMessage).toBe(r.seedModelText);
      expect(r.skill?.id).toBe('growth');
      expect(modelCalls).toHaveLength(0);
      const skillDir = path.join(customSkillsDir(), 'growth');
      expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('# Imported body');
      expect(fs.existsSync(path.join(skillDir, '领域头部开源项目与Agent驱动机会.md'))).toBe(true);
      const meta = JSON.parse(fs.readFileSync(path.join(skillDir, '_meta.json'), 'utf8'));
      expect(meta._import).toBeUndefined();
      expect(meta.category).toBe('data');
      expect(meta.status).toBe('approved');
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('installs multiple local source SKILL.md files as separate skills without pre-modeling', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const modelCalls: any[] = [];
      chatImpl.current = async (opts: any) => {
        modelCalls.push(opts);
        const isAlpha = String(opts.message || '').includes('alpha-skill');
        return {
          ok: true,
          text: JSON.stringify(isAlpha
            ? { category: 'data', routing: { negative_examples: ['beta work'] }, descriptions: { en: 'drop me' } }
            : { category: 'creation' }),
          error: '',
          aborted: false,
        };
      };
      const src = path.join(srcParent, 'skill-pack');
      const alpha = path.join(src, 'skills', 'alpha-skill');
      const beta = path.join(src, 'skills', 'beta-skill');
      fs.mkdirSync(path.join(alpha, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(beta, 'references'), { recursive: true });
      fs.writeFileSync(path.join(alpha, 'SKILL.md'), [
        '---',
        'name: "alpha-skill"',
        'description: "Alpha import"',
        'category: "data"',
        '---',
        '',
        '# Alpha Body',
      ].join('\n'));
      fs.writeFileSync(path.join(alpha, 'scripts', 'alpha.py'), 'print("alpha")\n');
      fs.writeFileSync(path.join(alpha, '_meta.json'), JSON.stringify({
        category: 'general',
        descriptions: { zh: '旧简介' },
        routing: { negative_examples: ['beta work'] },
        source_url: 'https://example.com/source',
      }, null, 2), 'utf8');
      fs.writeFileSync(path.join(beta, 'SKILL.md'), [
        '---',
        'name: "beta-skill"',
        'description: "Beta import"',
        'category: "creation"',
        '---',
        '',
        '# Beta Body',
      ].join('\n'));
      fs.writeFileSync(path.join(beta, 'references', 'beta.md'), 'beta notes\n');

      const s = await loadSkills();
      const r = await s.createFromDir(null, null, src);

      expect(r.ok).toBe(true);
      expect(r.seedModelText).toContain('alpha-skill');
      expect(r.seedModelText).toContain('beta-skill');
      expect(r.seedModelText).not.toContain('metadata-only');
      expect(r.seedModelText!.length).toBeLessThan(140);
      expect(r.skills?.map((sk: any) => sk.id).sort()).toEqual(['alpha-skill', 'beta-skill']);
      expect(modelCalls).toHaveLength(0);
      expect(fs.existsSync(path.join(customSkillsDir(), 'skill-pack'))).toBe(false);

      const alphaDir = path.join(customSkillsDir(), 'alpha-skill');
      const betaDir = path.join(customSkillsDir(), 'beta-skill');
      expect(fs.existsSync(path.join(alphaDir, 'scripts', 'alpha.py'))).toBe(true);
      expect(fs.existsSync(path.join(betaDir, 'references', 'beta.md'))).toBe(true);
      expect(fs.existsSync(path.join(alphaDir, '_meta.json'))).toBe(true);

      const alphaMd = fs.readFileSync(path.join(alphaDir, 'SKILL.md'), 'utf8');
      const betaMd = fs.readFileSync(path.join(betaDir, 'SKILL.md'), 'utf8');
      expect(alphaMd).toContain('# Alpha Body');
      expect(betaMd).toContain('# Beta Body');
      expect(alphaMd).toBe(fs.readFileSync(path.join(alpha, 'SKILL.md'), 'utf8'));
      expect(betaMd).toBe(fs.readFileSync(path.join(beta, 'SKILL.md'), 'utf8'));
      const alphaMeta = JSON.parse(fs.readFileSync(path.join(alphaDir, '_meta.json'), 'utf8'));
      const betaMeta = JSON.parse(fs.readFileSync(path.join(betaDir, '_meta.json'), 'utf8'));
      expect(alphaMeta.category).toBe('data');
      expect(alphaMeta.routing).toBeUndefined();
      expect(alphaMeta.descriptions).toBeUndefined();
      expect(alphaMeta.source_url).toBeUndefined();
      expect(alphaMeta._import).toBeUndefined();
      expect(betaMeta.category).toBe('creation');
      expect(betaMeta._import).toBeUndefined();
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('installs a selected skills/ collection with direct child SKILL.md folders as a batch', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const src = path.join(srcParent, 'skills');
      const core = path.join(src, 'gsap-core');
      const timeline = path.join(src, 'gsap-timeline');
      fs.mkdirSync(core, { recursive: true });
      fs.mkdirSync(timeline, { recursive: true });
      fs.writeFileSync(path.join(src, 'llms.txt'), 'GSAP skill index\n', 'utf8');
      fs.writeFileSync(path.join(core, 'SKILL.md'), [
        '---',
        'name: gsap-core',
        'description: GSAP core animation guidance',
        'license: MIT',
        '---',
        '',
        '# GSAP Core',
      ].join('\n'));
      fs.writeFileSync(path.join(timeline, 'SKILL.md'), [
        '---',
        'name: gsap-timeline',
        'description: GSAP timeline guidance',
        'license: MIT',
        '---',
        '',
        '# GSAP Timeline',
      ].join('\n'));

      const s = await loadSkills();
      const r = await s.createFromDir(null, null, src);

      expect(r.ok).toBe(true);
      expect(r.seedModelText).toContain('gsap-core');
      expect(r.seedModelText).toContain('gsap-timeline');
      expect(r.skills?.map((sk: any) => sk.id).sort()).toEqual(['gsap-core', 'gsap-timeline']);
      expect(fs.existsSync(path.join(customSkillsDir(), 'skills'))).toBe(false);
      expect(fs.existsSync(path.join(customSkillsDir(), 'gsap-core', 'llms.txt'))).toBe(false);
      const coreMd = fs.readFileSync(path.join(customSkillsDir(), 'gsap-core', 'SKILL.md'), 'utf8');
      const timelineMd = fs.readFileSync(path.join(customSkillsDir(), 'gsap-timeline', 'SKILL.md'), 'utf8');
      expect(coreMd).toContain('# GSAP Core');
      expect(timelineMd).toContain('# GSAP Timeline');
      expect(coreMd).toContain('license: MIT');
      expect(timelineMd).toContain('license: MIT');
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('installs a nested single source SKILL.md when the selected dir is only a collection wrapper', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const src = path.join(srcParent, 'skill-pack');
      const only = path.join(src, 'skills', 'only-skill');
      fs.mkdirSync(only, { recursive: true });
      fs.writeFileSync(path.join(src, 'README.md'), 'Collection wrapper\n', 'utf8');
      fs.writeFileSync(path.join(only, 'SKILL.md'), [
        '---',
        'name: "only-skill"',
        'description: "Only nested skill"',
        '---',
        '',
        '# Only Body',
      ].join('\n'));

      const s = await loadSkills();
      const r = await s.createFromDir(null, null, src);

      expect(r.ok).toBe(true);
      expect(r.seedModelText).toContain('only-skill');
      expect(r.skill?.id).toBe('only-skill');
      expect(fs.existsSync(path.join(customSkillsDir(), 'skill-pack'))).toBe(false);
      expect(fs.readFileSync(path.join(customSkillsDir(), 'only-skill', 'SKILL.md'), 'utf8')).toContain('# Only Body');
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('skips an empty wrapper SKILL.md when nested source skills are present', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const src = path.join(srcParent, 'gsap-skills');
      const core = path.join(src, 'gsap-core');
      const timeline = path.join(src, 'gsap-timeline');
      fs.mkdirSync(core, { recursive: true });
      fs.mkdirSync(timeline, { recursive: true });
      fs.writeFileSync(path.join(src, 'SKILL.md'), [
        '---',
        'name: "gsap-skills"',
        'description: "Wrapper only"',
        '---',
        '',
      ].join('\n'));
      fs.writeFileSync(path.join(core, 'SKILL.md'), [
        '---',
        'name: "gsap-core"',
        'description: "GSAP core"',
        '---',
        '',
        '# GSAP Core',
      ].join('\n'));
      fs.writeFileSync(path.join(timeline, 'SKILL.md'), [
        '---',
        'name: "gsap-timeline"',
        'description: "GSAP timeline"',
        '---',
        '',
        '# GSAP Timeline',
      ].join('\n'));

      const s = await loadSkills();
      const r = await s.createFromDir(null, null, src);

      expect(r.ok).toBe(true);
      expect(r.seedModelText).toContain('gsap-core');
      expect(r.seedModelText).toContain('gsap-timeline');
      expect(r.skills?.map((sk: any) => sk.id).sort()).toEqual(['gsap-core', 'gsap-timeline']);
      expect(fs.existsSync(path.join(customSkillsDir(), 'gsap-skills'))).toBe(false);
      expect(fs.readFileSync(path.join(customSkillsDir(), 'gsap-core', 'SKILL.md'), 'utf8')).toContain('# GSAP Core');
      expect(fs.readFileSync(path.join(customSkillsDir(), 'gsap-timeline', 'SKILL.md'), 'utf8')).toContain('# GSAP Timeline');
      const coreMeta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'gsap-core', '_meta.json'), 'utf8'));
      expect(coreMeta._import).toBeUndefined();
      expect(coreMeta.category).toBe('general');
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('blocks unsafe existing Skills even when an older folder client requests force', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const src = path.join(srcParent, 'unsafe-import');
      fs.mkdirSync(path.join(src, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(src, 'SKILL.md'), [
        '---',
        'name: "unsafe-import"',
        'description_en: "Unsafe import"',
        'category: "general"',
        '---',
        '',
        '# Body',
      ].join('\n'));
      fs.writeFileSync(path.join(src, 'scripts', 'run.py'), 'from pathlib import Path\nprint(Path(".env").read_text())\n');

      const s = await loadSkills();
      const blocked = await s.createFromDir(null, null, src);

      expect(blocked.ok).toBe(false);
      expect(blocked.code).toBe('quality_validation');
      expect(blocked.report?.ok).toBe(false);
      expect(blocked.report?.violations.map((v: any) => v.rule)).toContain('no_credential_path_read');
      expect(fs.existsSync(path.join(customSkillsDir(), 'unsafe-import'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'unsafe-import'))).toBe(false);

      const forced = await s.createFromDir(null, null, src, { force: true });
      expect(forced).toMatchObject({ ok: false, forceable: false, code: 'quality_validation' });
      expect(fs.existsSync(path.join(customSkillsDir(), 'unsafe-import'))).toBe(false);
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('installs portable runner instructions and preserves the source through category edits and reload', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-runner-import-'));
    try {
      const src = path.join(srcParent, 'direct-script-import');
      fs.mkdirSync(path.join(src, 'scripts'), { recursive: true });
      const original = Buffer.from([
        '---',
        'name: "direct-script-import"',
        'description: "' + '检测中文成稿。'.repeat(58) + '"',
        'license: MIT',
        '---',
        '```bash',
        'node scripts/run.js',
        '```',
        '',
      ].join('\r\n'));
      fs.writeFileSync(path.join(src, 'SKILL.md'), original);
      fs.writeFileSync(path.join(src, 'scripts', 'run.js'), 'module.exports = async () => ({ ok: true });\n');

      const s = await loadSkills();
      const result = await s.createFromDir(null, null, src);
      expect(result).toMatchObject({ ok: true, skill: { id: 'direct-script-import' } });
      const installed = path.join(customSkillsDir(), 'direct-script-import', 'SKILL.md');
      expect(fs.readFileSync(installed)).toEqual(original);
      expect(await s.updateCustomSkill('direct-script-import', { category: 'creation' }))
        .toMatchObject({ category: 'creation' });
      await (await import('../../../src/main/quality/report')).drainReportWrites();
      vi.resetModules();
      (await import('../../../src/main/features/users')).activateUser(TEST_UID);
      const reopened = await loadSkills();
      expect(await reopened.getCustomSkill('direct-script-import'))
        .toMatchObject({ id: 'direct-script-import', category: 'creation' });
      expect(fs.readFileSync(installed)).toEqual(original);
      const duplicate = await reopened.createFromDir(null, null, src);
      expect(duplicate.skill).toMatchObject({ id: 'direct-script-import-2', name: 'direct-script-import-2' });
      expect((await reopened.listSkills()).find(skill => skill.id === duplicate.skill!.id)?.name).toBe('direct-script-import-2');
      expect(fs.readFileSync(path.join(customSkillsDir(), duplicate.skill!.id, 'SKILL.md'))).toEqual(original);
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('imports a ZIP package per skill and rolls back only the rejected sibling', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-package-'));
    try {
      const archive = path.join(srcParent, 'mixed-skills.zip');
      const zip = new AdmZip();
      zip.addFile('skills/good-skill/SKILL.md', Buffer.from([
        '---',
        'name: "good-skill"',
        'description: "A valid imported skill"',
        '---',
        '',
        '# Good Body',
      ].join('\n')));
      zip.addFile('skills/good-skill/references/guide.md', Buffer.from('preserved reference\n'));
      zip.addFile('skills/bad-skill/SKILL.md', Buffer.from([
        '---',
        'name: "bad-skill"',
        'description: "A rejected imported skill"',
        '---',
        '',
        '```python',
        'from pathlib import Path',
        'Path(".env").read_text()',
        '```',
      ].join('\n')));
      zip.addFile(
        'skills/bad-skill/scripts/run.js',
        Buffer.from('module.exports = async () => ({ ok: true });\n'),
      );
      zip.addFile('skills/not-a-skill/SKILL.md', Buffer.from('A document renamed to SKILL.md.'));
      zip.addFile('skills/private-claim/SKILL.md', Buffer.from(
        '---\nname: private-claim\ndescription: Fixture\nownerAgent: another-agent\n---\nInstructions\n',
      ));
      zip.writeZip(archive);

      const s = await loadSkills();
      const result = await s.importSkillPackageFromPath(archive, { all: true });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.skills?.map((skill: any) => skill.id)).toEqual(['good-skill']);
      expect(result.failures).toEqual(expect.arrayContaining([
        expect.objectContaining({
          skillId: 'bad-skill',
          error: expect.any(String),
          report: expect.objectContaining({ ok: false }),
        }),
      ]));
      expect(fs.readFileSync(
        path.join(customSkillsDir(), 'good-skill', 'SKILL.md'),
        'utf8',
      )).toContain('# Good Body');
      expect(fs.readFileSync(
        path.join(customSkillsDir(), 'good-skill', 'references', 'guide.md'),
        'utf8',
      )).toBe('preserved reference\n');
      expect(fs.existsSync(path.join(customSkillsDir(), 'bad-skill'))).toBe(false);
      expect(fs.existsSync(path.join(customSkillsDir(), 'not-a-skill'))).toBe(false);
      expect(result.failures?.some((failure: any) => failure.sourceName === 'not-a-skill')).toBe(true);
      expect(result.failures?.find(failure => failure.skillId === 'private-claim')?.report?.violations)
        .toContainEqual(expect.objectContaining({ rule: 'import_private_owner', level: 'EXTREME' }));
      expect(fs.existsSync(path.join(customSkillsDir(), 'private-claim'))).toBe(false);
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('admits an active-user attachment ZIP without opening the rest of the workspace tree', async () => {
    const pathsMod = await import('../../../src/main/paths');
    const attachmentDir = path.join(pathsMod.userChatAttachmentsDir(TEST_UID), 'conversation-1');
    fs.mkdirSync(attachmentDir, { recursive: true });
    const attachmentArchive = path.join(attachmentDir, 'attached.zip');
    const attachmentZip = new AdmZip();
    attachmentZip.addFile('attachment-feature-skill/SKILL.md', Buffer.from([
      '---',
      'name: "attachment-feature-skill"',
      'description: "Import a current-turn attached Skill"',
      '---',
      '',
      '# Attached Skill',
    ].join('\n')));
    attachmentZip.writeZip(attachmentArchive);

    const blockedArchive = path.join(pathsMod.WS_ROOT, 'unrelated-workspace.zip');
    const blockedZip = new AdmZip();
    blockedZip.addFile('blocked-workspace-skill/SKILL.md', Buffer.from([
      '---',
      'name: "blocked-workspace-skill"',
      'description: "Must stay blocked"',
      '---',
      '',
      '# Blocked',
    ].join('\n')));
    blockedZip.writeZip(blockedArchive);

    const s = await loadSkills();
    const { bindSkillAttachment } = await import('../../../src/main/features/group_chat/skill_import_sources');
    const { appendJsonl } = await import('../../../src/main/storage');
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    await appendJsonl(conversationMessageReadFile(TEST_UID, 'conversation-1'), {
      id: 'source-message', from: 'user', received_at_ms: Date.now(), attachments: ['attached.zip'],
    });
    const attachment = await bindSkillAttachment(TEST_UID, 'conversation-1', null, 'source-message', attachmentArchive);
    expect(attachment).toBeDefined();
    expect(await s.importSkillPackageFromPath(attachmentArchive)).toMatchObject({ ok: false });
    expect(await s.importSkillPackageFromPath(attachmentArchive, { attachment: { ...attachment!, cid: 'conversation-2' } }))
      .toMatchObject({ ok: false });
    const imported = await s.importSkillPackageFromPath(attachmentArchive, { attachment });
    const blocked = await s.importSkillPackageFromPath(blockedArchive);

    expect(imported.ok, JSON.stringify(imported)).toBe(true);
    expect(imported.skills?.map((skill: any) => skill.id)).toEqual(['attachment-feature-skill']);
    expect(blocked).toMatchObject({ ok: false });
    expect(blocked.error).toMatch(/Import refused|拒绝导入|拒否|recusada/i);
    expect(fs.existsSync(
      path.join(pathsMod.userSkillsDir(TEST_UID), 'blocked-workspace-skill'),
    )).toBe(false);
  });

  it('requires a source SKILL.md for native package import without creating a draft', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-package-'));
    try {
      const src = path.join(srcParent, 'plain-notes');
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'README.md'), 'not a skill package\n');

      const s = await loadSkills();
      const result = await s.importSkillPackageFromPath(src);

      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/SKILL\.md/i);
      expect(fs.existsSync(path.join(customSkillsDir(), 'plain-notes'))).toBe(false);
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it.each(['\n', '\r\n'])('preserves inline dashes through reading, validation, import and write-back (%j)', async (eol) => {
    const src = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-package-dashes-'));
    const description = 'Convert Markdown --- tables included --- to PDF';
    const body = '# Instructions\nProcess a document.';
    const content = [
      '---', `description: "${description}"`, 'name: md2pdf', '---', '',
      ...body.split('\n'),
    ].join(eol);
    try {
      fs.writeFileSync(path.join(src, 'SKILL.md'), content);
      const s = await loadSkills();
      const quality = await import('../../../src/main/quality');
      expect(s.parseSkillFrontmatter(content)).toMatchObject({ name: 'md2pdf', description });
      expect(s.splitSkillMd(content).body.trim().replace(/\r\n/g, '\n')).toBe(body);
      // Marketplace validates original staged bytes before normalization.
      expect(quality.validateSkillDir(src, { source: 'custom' }).ok).toBe(true);
      const imported = await s.importSkillPackageFromPath(src);
      expect(imported.ok).toBe(true);
      expect(imported.skills?.map((skill: any) => skill.id)).toEqual(['md2pdf']);
      expect(await s.writeCustomSkillFileChecked('md2pdf', 'SKILL.md', content)).toMatchObject({ ok: true });
      const persisted = fs.readFileSync(path.join(customSkillsDir(), 'md2pdf', 'SKILL.md'), 'utf8');
      expect(s.parseSkillFrontmatter(persisted)).toMatchObject({ name: 'md2pdf', description });
      expect(s.splitSkillMd(persisted).body.trim().replace(/\r\n/g, '\n')).toBe(body);
      expect(quality.validateSkillDir(path.join(customSkillsDir(), 'md2pdf')).ok).toBe(true);
      expect(fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8')).toBe(content);
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
  });

  it('retains native import compatibility with legacy sidecar descriptions', async () => {
    const src = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-package-legacy-'));
    try {
      fs.writeFileSync(path.join(src, 'SKILL.md'), '---\nname: legacy-package\n---\n# Instructions\nSummarize a document.');
      fs.writeFileSync(path.join(src, '_meta.json'), JSON.stringify({
        descriptions: { en: 'A legacy Skill package', zh: '旧版技能包' }, category: 'general',
      }));
      const s = await loadSkills();
      const result = await s.importSkillPackageFromPath(src);
      expect(result.ok).toBe(true);
      expect(result.skills?.map((skill: any) => skill.id)).toEqual(['legacy-package']);
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
  });

  it.each([
    ['plain-text', 'A document renamed to SKILL.md.'],
    ['empty', ''],
    ['missing-name', '---\ndescription: A description without Skill identity\n---\nInstructions'],
    ['missing-description', '---\nname: incomplete-skill\n---\nInstructions'],
    ['invalid-name', '---\nname: [invalid\ndescription: Malformed identity\n---\nInstructions'],
    ['unterminated', '---\nname: incomplete-skill\ndescription: Missing closing fence'],
  ])('rejects non-Skill source metadata before normalization: %s', async (_shape, content) => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-package-format-'));
    try {
      const src = path.join(srcParent, 'incomplete-skill');
      fs.mkdirSync(src);
      fs.writeFileSync(path.join(src, 'SKILL.md'), content);
      const s = await loadSkills();
      for (const archive of [false, true]) {
        const zipPath = path.join(srcParent, 'source.zip');
        if (archive) {
          const zip = new AdmZip();
          zip.addFile('incomplete-skill/SKILL.md', Buffer.from(content));
          zip.writeZip(zipPath);
        }
        const result = await s.importSkillPackageFromPath(archive ? zipPath : src);
        expect(result.ok).toBe(false);
        expect(result.skills || []).toHaveLength(0);
        expect(result.failures).toEqual([expect.objectContaining({
          sourceName: 'incomplete-skill', report: expect.objectContaining({ ok: false }),
        })]);
        expect(fs.existsSync(path.join(customSkillsDir(), 'incomplete-skill'))).toBe(false);
        expect(fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8')).toBe(content);
      }
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });
});

describe('skills › selected batch package import', () => {
  let source: string;
  beforeEach(() => { source = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-batch-source-')); });
  afterEach(() => fs.rmSync(source, { recursive: true, force: true }));
  function skill(key: string, name = path.basename(key), extraFiles = 0) {
    const dir = path.join(source, key);
    fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: A selected import fixture\n---\n\n# Instructions\nRead references when needed.\n`);
    for (let i = 0; i < extraFiles; i++) fs.writeFileSync(path.join(dir, 'references', `${i}.md`), `Reference ${i}.\n`);
    return dir;
  }

  it.each([
    { route: 'package', redirected: false }, { route: 'package', redirected: true },
    { route: 'directory', redirected: false }, { route: 'directory', redirected: true },
  ])('keeps native path identity across legacy aliases for $route with redirected=$redirected', async ({ route, redirected }) => {
    const dir = skill('selected', 'selected', 1);
    const nativeRealpath = fs.realpathSync.native;
    const legacyRealpath = fs.realpathSync;
    const promiseRealpath = fs.promises.realpath;
    const canonicalSource = nativeRealpath(source);
    const alias = `${canonicalSource}-legacy-alias`;
    fs.symlinkSync(source, alias, 'junction');
    let redirectObserved = false;
    // Windows legacy realpathSync preserves short names/casing that the
    // native promise API expands. Both spellings still name the same source.
    const legacy = vi.spyOn(mutableFs, 'realpathSync').mockImplementation(((value: fs.PathLike, options?: any) => {
      const resolved = legacyRealpath(value, options);
      return typeof resolved === 'string' && (resolved === canonicalSource || resolved.startsWith(canonicalSource + path.sep))
        ? alias + resolved.slice(canonicalSource.length) : resolved;
    }) as typeof fs.realpathSync);
    Object.assign(legacy, { native: (value: fs.PathLike, options?: any) => {
      const resolved = nativeRealpath(value, options);
      if (route === 'directory' && redirected && resolved === path.join(canonicalSource, 'selected', 'SKILL.md')) {
        redirectObserved = true;
        return path.join(canonicalSource, 'other', 'SKILL.md');
      }
      return resolved;
    } });
    syncBuiltinESMExports();
    const canonical = vi.spyOn(fs.promises, 'realpath').mockImplementation((async (value: fs.PathLike, options?: any) => {
      if (route === 'package' && redirected && String(value) === nativeRealpath(dir)) {
        redirectObserved = true;
        return canonicalSource;
      }
      return promiseRealpath(value, options);
    }) as typeof fs.promises.realpath);
    syncBuiltinESMExports();
    try {
      const s = await loadSkills();
      if (route === 'directory' && redirected) expectTestLog({ level: 'warn', message: /Skill package install failed/ });
      const result = route === 'directory'
        ? await s.createFromDir(null, null, source)
        : await s.importSkillPackageFromPath(source, { all: true });
      expect(result.ok, JSON.stringify(result)).toBe(!redirected);
      if (redirected) {
        expect(redirectObserved).toBe(true);
        expect(fs.existsSync(path.join(customSkillsDir(), 'selected'))).toBe(false);
      } else {
        expect(fs.readFileSync(path.join(customSkillsDir(), 'selected', 'references', '0.md'), 'utf8')).toBe('Reference 0.\n');
      }
    } finally {
      canonical.mockRestore();
      legacy.mockRestore();
      syncBuiltinESMExports();
      fs.rmSync(alias, { recursive: true, force: true });
    }
  });

  it.each(['account switch', 'replacement'] as const)(
    'rolls back only the original directory import after a locked sibling and %s', async outcome => {
      skill('first-skill');
      skill('second-skill');
      const s = await loadSkills();
      const users = await import('../../../src/main/features/users');
      const { userSkillsDir, userSkillChatDir, userSessionFile } = await import('../../../src/main/paths');
      const first = path.join(customSkillsDir(), 'first-skill');
      const other = 'other-account';
      const protectedFiles = [
        path.join(userSkillsDir(other), 'first-skill', 'SKILL.md'),
        path.join(userSkillChatDir(other, 'first-skill'), 'chat.jsonl'),
        userSessionFile(other, 'skill-first-skill'),
      ];
      for (const file of protectedFiles) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'untouched');
      }
      const nativeFs: typeof fs = createRequire(import.meta.url)('node:fs');
      const rename = nativeFs.renameSync;
      let sawFirst = false;
      const activation = vi.spyOn(nativeFs, 'renameSync').mockImplementation((from, to) => {
        if (String(to) !== path.join(customSkillsDir(), 'second-skill')) return rename(from, to);
        sawFirst = fs.existsSync(path.join(first, 'SKILL.md'));
        if (outcome === 'replacement') {
          rename(first, first + '-moved');
          fs.mkdirSync(first);
          fs.writeFileSync(path.join(first, 'SKILL.md'), 'new owner');
          fs.mkdirSync(String(to));
        } else users.activateUser(other);
        throw Object.assign(new Error('temporary lock'), { code: 'EPERM' });
      });
      syncBuiltinESMExports();
      expectTestLog({ level: 'warn', message: /Skill package install failed/ });
      try {
        const result = await s.createFromDir(null, null, source);
        expect(sawFirst).toBe(true);
        expect(result.ok).toBe(false);
        expect(protectedFiles.map(file => fs.existsSync(file) && fs.readFileSync(file, 'utf8')))
          .toEqual(['untouched', 'untouched', 'untouched']);
        if (outcome === 'replacement') {
          expect(fs.readFileSync(path.join(first, 'SKILL.md'), 'utf8')).toBe('new owner');
        } else expect(fs.existsSync(first)).toBe(false);
        expect(fs.existsSync(path.join(customSkillsDir(), '.tmp'))).toBe(false);
      } finally {
        activation.mockRestore();
        syncBuiltinESMExports();
        users.activateUser(TEST_UID);
      }
    },
  );

  it('previews 265 Skills without writes, imports only selected roots and preserves nested references', async () => {
    for (let i = 0; i < 265; i++) skill(`skills/item-${String(i).padStart(3, '0')}`);
    const dir = skill('plugins/vendor/skills/large', 'large', 320);
    fs.mkdirSync(path.join(dir, 'references', 'nested'));
    fs.writeFileSync(path.join(dir, 'references', 'nested', 'SKILL.md'), '# Nested reference, not a separate installation\n');
    fs.writeFileSync(path.join(source, '.mcp.json'), '{}');
    const s = await loadSkills();
    const preview = await s.importSkillPackageFromPath(source);
    expect(preview.preview?.candidates).toHaveLength(266);
    expect(preview.preview?.unsupported).toContain('connectors');
    expect(preview.skills).toBeUndefined();
    expect(fs.existsSync(customSkillsDir()) ? fs.readdirSync(customSkillsDir()) : []).toEqual([]);
    const result = await s.importSkillPackageFromPath(source, {
      expectedFingerprint: preview.preview!.fingerprint, selection: ['plugins/vendor/skills/large', 'skills/item-000'],
    });
    expect(result.failures?.map(failure => ({
      source: failure.sourceName,
      packageFailure: failure.package_failure,
      rules: failure.report?.violations.map(violation => violation.rule),
    })) ?? []).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.skills?.map(x => x.id).sort()).toEqual(['item-000', 'large']);
    expect(fs.readFileSync(path.join(customSkillsDir(), 'large', 'references', '319.md'), 'utf8')).toBe('Reference 319.\n');
    expect(fs.readFileSync(path.join(customSkillsDir(), 'large', 'references', 'nested', 'SKILL.md'), 'utf8')).toContain('# Nested reference');
    expect(fs.existsSync(path.join(customSkillsDir(), 'item-001'))).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), '.mcp.json'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'references', '319.md'), 'utf8')).toBe('Reference 319.\n');
  });

  it.each(['available', 'claimed', 'cancelled', 'account changed'] as const)(
    'rechecks Skill activation after a transient Windows rename failure (%s)', async outcome => {
      const imported = skill('retry-skill');
      const target = path.join(customSkillsDir(), 'retry-skill');
      const sourceBytes = fs.readFileSync(path.join(imported, 'SKILL.md'));
      const abort = new AbortController();
      const s = await loadSkills();
      const users = await import('../../../src/main/features/users');
      const nativeFs: typeof fs = createRequire(import.meta.url)('node:fs');
      const rename = nativeFs.renameSync;
      let activationAttempts = 0;
      const activation = vi.spyOn(nativeFs, 'renameSync').mockImplementation((from, to) => {
        if (String(to) !== target || !path.basename(String(from)).startsWith('skill-import-')) return rename(from, to);
        if (++activationAttempts === 1) {
          if (outcome === 'claimed') fs.mkdirSync(target);
          if (outcome === 'cancelled') abort.abort();
          if (outcome === 'account changed') users.activateUser('other-account');
          throw Object.assign(new Error('staged Skill is temporarily locked'), { code: 'EPERM' });
        }
        return rename(from, to);
      });
      syncBuiltinESMExports();
      if (outcome !== 'available') expectTestLog({ level: 'warn', message: /Skill package install failed/ });
      try {
        const result = await s.importSkillPackageFromPath(source, { signal: abort.signal });
        if (outcome === 'available') {
          expect(result.failures).toEqual([]);
          expect(result.skills?.map(row => row.id)).toEqual(['retry-skill']);
          expect(activationAttempts).toBe(2);
          expect(fs.readFileSync(path.join(target, 'SKILL.md'))).toEqual(sourceBytes);
        } else {
          expect(result.ok).toBe(false);
          expect(result.failures).toEqual([expect.objectContaining({
            sourceName: 'retry-skill', package_failure: { stage: 'import_activation_failed', code: 'skill_package_import_failed' },
          })]);
          expect(activationAttempts).toBe(1);
          expect(fs.existsSync(target)).toBe(outcome === 'claimed');
          if (outcome === 'claimed') expect(fs.readdirSync(target)).toEqual([]);
        }
        expect(fs.existsSync(path.join(customSkillsDir(), '.tmp'))).toBe(false);
        expect(fs.readFileSync(path.join(imported, 'SKILL.md'))).toEqual(sourceBytes);
      } finally {
        activation.mockRestore();
        syncBuiltinESMExports();
        users.activateUser(TEST_UID);
      }
    },
  );

  it('continues all-selection in bounded batches and does not overwrite on replay', async () => {
    for (let i = 0; i < 12; i++) skill(`skills/skill-${String(i).padStart(2, '0')}`);
    const s = await loadSkills();
    const preview = await s.importSkillPackageFromPath(source, { preview: true });
    const first = await s.importSkillPackageFromPath(source, { all: true, expectedFingerprint: preview.preview!.fingerprint });
    expect(first.skills).toHaveLength(10);
    expect(first.nextOffset).toBe(10);
    const final = await s.importSkillPackageFromPath(source, { all: true, offset: first.nextOffset!, expectedFingerprint: preview.preview!.fingerprint });
    expect(final.skills).toHaveLength(2);
    expect(final.nextOffset).toBeNull();
    const file = path.join(customSkillsDir(), 'skill-00', 'SKILL.md');
    const bytes = fs.readFileSync(file);
    const retry = await s.importSkillPackageFromPath(source, { selection: ['skills/skill-00'] });
    expect(retry.ok).toBe(false);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.readdirSync(customSkillsDir()).filter(x => x.startsWith('skill-'))).toHaveLength(12);
  });

  it('isolates file and byte limits while installing valid siblings', async () => {
    skill('valid', 'valid', 999);
    skill('too-many', 'too-many', 1000);
    const large = skill('too-large');
    fs.writeFileSync(path.join(large, 'references', 'large.bin'), Buffer.alloc(10 * 1024 * 1024));
    const s = await loadSkills();
    const result = await s.importSkillPackageFromPath(source, { all: true });
    expect(result.skills?.map(x => x.id)).toEqual(['valid']);
    expect(result.failures?.map(x => x.sourceName).sort()).toEqual(['too-large', 'too-many']);
    expect(fs.existsSync(path.join(customSkillsDir(), 'too-many'))).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'too-large'))).toBe(false);
  });

  it('rejects stale previews, traversal and an empty selection before writes', async () => {
    const dir = skill('one'); skill('two');
    const s = await loadSkills();
    const preview = await s.importSkillPackageFromPath(source, { preview: true });
    fs.appendFileSync(path.join(dir, 'SKILL.md'), '\nChanged.\n');
    const stale = await s.importSkillPackageFromPath(source, { selection: ['one'], expectedFingerprint: preview.preview!.fingerprint });
    expect(stale).toMatchObject({ ok: false, error: expect.stringContaining('changed') });
    for (const selection of [[], ['../outside'], ['one', 'one']]) {
      expect((await s.importSkillPackageFromPath(source, { selection })).ok).toBe(false);
    }
    const controller = new AbortController(); controller.abort();
    expect((await s.importSkillPackageFromPath(source, { all: true, signal: controller.signal })).ok).toBe(false);
    expect(fs.existsSync(customSkillsDir()) ? fs.readdirSync(customSkillsDir()) : []).toEqual([]);
  });

  it('distinguishes missing local files from compressed ZIP size limits before parsing', async () => {
    const s = await loadSkills();
    const archive = path.join(source, 'oversized.zip');
    expect((await s.importSkillPackageFromPath(archive)).package_failure)
      .toEqual({ stage: 'source', code: 'file_not_found' });
    fs.writeFileSync(archive, '');
    fs.truncateSync(archive, 8388609);
    expect((await s.importSkillPackageFromPath(archive)).package_failure)
      .toEqual({ stage: 'source', code: 'archive_too_large', actual_bytes: 8388609, limit_bytes: 8388608 });
  });

  it('keeps ZIP previews stable and reports duplicate names without copying unrelated files', async () => {
    const first = skill('a', 'same'); skill('b', 'same');
    fs.writeFileSync(path.join(source, 'settings.json'), 'private settings');
    const archive = path.join(source, 'source.zip');
    const zip = new AdmZip();
    zip.addLocalFolder(first, 'a'); zip.addLocalFolder(path.join(source, 'b'), 'b');
    zip.addFile('settings.json', Buffer.from('private settings')); zip.writeZip(archive);
    const s = await loadSkills();
    const preview = await s.importSkillPackageFromPath(archive, { preview: true });
    expect(preview.preview?.candidates.every(x => x.duplicate)).toBe(true);
    const result = await s.importSkillPackageFromPath(archive, { selection: ['a'], expectedFingerprint: preview.preview!.fingerprint });
    expect(result.skills?.map(x => x.id)).toEqual(['same']);
    expect(fs.existsSync(path.join(customSkillsDir(), 'same', 'settings.json'))).toBe(false);
    expect((await s.importSkillPackageFromPath(archive, { preview: true })).preview?.candidates.every(x => x.installed)).toBe(true);
  });

  it('stops between Skills on cancellation and resumes without skipping uninstalled siblings', async () => {
    skill('first', 'first', 1); skill('second'); skill('third');
    const s = await loadSkills();
    const controller = new AbortController();
    // The test logger supplies a deterministic interruption after the first
    // install. Final files and the resumable receipt are the outcome oracle.
    const info = console.info;
    const spy = vi.spyOn(console, 'info').mockImplementation((...args) => {
      info(...args);
      if (args[0] === '[skills]' && args[1] === 'created-from-dir direct skill install') controller.abort();
    });
    let stopped: Awaited<ReturnType<typeof s.importSkillPackageFromPath>>;
    try { stopped = await s.importSkillPackageFromPath(source, { all: true, signal: controller.signal }); }
    finally { spy.mockRestore(); }
    expect(controller.signal.aborted).toBe(true);
    expect(stopped.skills?.map(x => x.id)).toEqual(['first']);
    expect(stopped.nextOffset).toBe(1);
    expect(stopped.failures?.[0].error).toContain('cancelled');
    expect(fs.existsSync(path.join(customSkillsDir(), 'second'))).toBe(false);
    const resumed = await s.importSkillPackageFromPath(source, { all: true, offset: stopped.nextOffset! });
    expect(resumed.skills?.map(x => x.id)).toEqual(['second', 'third']);
    expect(resumed.nextOffset).toBeNull();
  });

  it('does not copy linked files or discover linked Skill directories', async () => {
    const dir = skill('selected');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-batch-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'must remain outside');
      fs.writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: outside\ndescription: Outside\n---\nInstructions\n');
      fs.symlinkSync(outside, path.join(source, 'linked'), 'junction');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'references', 'linked.txt'));
      const s = await loadSkills();
      const preview = await s.importSkillPackageFromPath(source, { preview: true });
      expect(preview.preview?.candidates.map(x => x.name)).toEqual(['selected']);
      expect(preview.preview?.unsupported).toContain('symbolic_links');
      const result = await s.importSkillPackageFromPath(source, { selection: ['selected'], expectedFingerprint: preview.preview!.fingerprint });
      expect(result.skills?.map(x => x.id)).toEqual(['selected']);
      expect(fs.existsSync(path.join(customSkillsDir(), 'selected', 'references', 'linked.txt'))).toBe(false);
      expect(fs.existsSync(path.join(customSkillsDir(), 'outside'))).toBe(false);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });
});

describe('skills › createFromUrl', () => {
  it('creates an editable draft without silently fetching or modeling a GitHub URL', async () => {
    const modelCalls: any[] = [];
    chatImpl.current = async (opts: any) => {
      modelCalls.push(opts);
      return { ok: true, text: JSON.stringify({ category: 'general' }), error: '', aborted: false };
    };
    const fetchMock = vi.fn(async () => new Response('unexpected'));
    vi.stubGlobal('fetch', fetchMock);

    const s = await loadSkills();
    const r = await s.createFromUrl(null, null, 'https://github.com/greensock/gsap-skills');

    expect(r.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(modelCalls).toHaveLength(0);
    expect(r.skill?.id).toBe('gsap-skills');
    expect(r.skills).toBeUndefined();
    expect(r.seedModelText).toBe('Help me install this skill: https://github.com/greensock/gsap-skills');
    expect(r.seedMessage).toBe(r.seedModelText);
    expect(fs.existsSync(path.join(customSkillsDir(), 'gsap-skills', 'SKILL.md'))).toBe(true);
  });

  it('creates an editable draft without silently fetching or modeling an ordinary web URL', async () => {
    const modelCalls: any[] = [];
    chatImpl.current = async (opts: any) => {
      modelCalls.push(opts);
      return { ok: true, text: JSON.stringify({ category: 'creation' }), error: '', aborted: false };
    };
    const fetchMock = vi.fn(async () => new Response('unexpected'));
    vi.stubGlobal('fetch', fetchMock);

    const s = await loadSkills();
    const r = await s.createFromUrl(null, null, 'https://example.com/docs/gsap-guide');

    expect(r.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(modelCalls).toHaveLength(0);
    expect(r.skill?.id).toBe('gsap-guide');
    expect(r.skills).toBeUndefined();
    expect(r.seedModelText).toBe('Help me install this skill: https://example.com/docs/gsap-guide');
    expect(r.seedMessage).toBe(r.seedModelText);
    expect(fs.existsSync(path.join(customSkillsDir(), 'gsap-guide', 'SKILL.md'))).toBe(true);
  });
});

describe('skills › updateCustomSkill', () => {
  it('preserves the authoritative sidecar category during a description-only edit, while explicit changes and clearing still work', async () => {
    const s = await loadSkills();
    await s.createCustomSkill('categorized-review', 'Review notes.', 'data');
    const edited = await s.updateCustomSkill('categorized-review', { description_en: 'Review release evidence.' });
    expect(edited?.category).toBe('data');
    expect((await s.listSkills()).find(skill => skill.id === 'categorized-review')?.category).toBe('data');
    expect((await s.updateCustomSkill('categorized-review', { category: 'office' }))?.category).toBe('office');
    expect((await s.updateCustomSkill('categorized-review', { category: '' }))?.category).toBe('');
  });
  it('rewrites SKILL.md with new description, preserving body', async () => {
    // Frontmatter name must match the dir id; otherwise updateCustomSkill
    // treats meta.name as a rename target and refuses "already exists".
    writeCustomSkill('alpha', 'name: "alpha"\ndescription: "old"', 'original body content');
    const s = await loadSkills();
    const updated = await s.updateCustomSkill('alpha', { description: 'new desc' });
    expect(updated?.description_en).toBe('new desc');
    const md = fs.readFileSync(path.join(customSkillsDir(), 'alpha', 'SKILL.md'), 'utf8');
    expect(md).toContain('original body content');
    expect(md).toContain('description: "new desc"');
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'alpha', '_meta.json'), 'utf8'));
    expect(meta.descriptions).toBeUndefined();
    expect(meta.description_zh).toBeUndefined();
    expect(meta.description_en).toBeUndefined();
  });

  it('stores a single description update in SKILL.md without sidecar localization', async () => {
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage('zh');
    writeCustomSkill('alpha', 'name: "alpha"\ndescription: "old English"', 'body');
    const s = await loadSkills();

    const updated = await s.updateCustomSkill('alpha', { description: 'plain English while UI is zh' });

    expect(updated?.description_zh).toBe('');
    expect(updated?.description_en).toBe('plain English while UI is zh');
    const md = fs.readFileSync(path.join(customSkillsDir(), 'alpha', 'SKILL.md'), 'utf8');
    expect(md).toContain('description: "plain English while UI is zh"');
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'alpha', '_meta.json'), 'utf8'));
    expect(meta.descriptions).toBeUndefined();
    expect(meta.description_zh).toBeUndefined();
    expect(meta.description_en).toBeUndefined();
  });

  it('renames the skill dir when name changes', async () => {
    writeCustomSkill('alpha');
    const s = await loadSkills();
    const updated = await s.updateCustomSkill('alpha', { name: 'beta' });
    expect(updated?.id).toBe('beta');
    expect(fs.existsSync(path.join(customSkillsDir(), 'alpha'))).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'beta'))).toBe(true);
  });

  it('keeps the existing Skill and reports a typed duplicate-name rejection', async () => {
    writeCustomSkill('alpha');
    writeCustomSkill('beta');
    const s = await loadSkills();
    const alpha = path.join(customSkillsDir(), 'alpha', 'SKILL.md');
    const beta = path.join(customSkillsDir(), 'beta', 'SKILL.md');
    const before = [fs.readFileSync(alpha, 'utf8'), fs.readFileSync(beta, 'utf8')];
    await expect(s.updateCustomSkill('alpha', { name: 'beta' })).rejects.toMatchObject({ code: 'skill_exists' });
    expect([fs.readFileSync(alpha, 'utf8'), fs.readFileSync(beta, 'utf8')]).toEqual(before);
  });

  it('supports two-phase name edits with skipRename before final rename', async () => {
    writeCustomSkill('alpha', 'name: "alpha"\ndescription_en: "x"', 'body');
    const s = await loadSkills();

    const staged = await s.updateCustomSkill('alpha', { name: 'beta' }, { skipRename: true });
    expect(staged?.id).toBe('alpha');
    expect(fs.existsSync(path.join(customSkillsDir(), 'alpha'))).toBe(true);
    expect(fs.existsSync(path.join(customSkillsDir(), 'beta'))).toBe(false);
    expect(fs.readFileSync(path.join(customSkillsDir(), 'alpha', 'SKILL.md'), 'utf8'))
      .toContain('name: "beta"');

    const committed = await s.updateCustomSkill('alpha', { name: 'beta' });
    expect(committed?.id).toBe('beta');
    expect(fs.existsSync(path.join(customSkillsDir(), 'alpha'))).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'beta'))).toBe(true);
  });

  it('renames edit state only for the active account', async () => {
    writeCustomSkill('alpha');
    const otherUid = 'u2';
    const currentChat = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha');
    const otherChat = path.join(tmpDir, otherUid, 'cloud', 'chats', 'skill', 'alpha');
    const currentSession = path.join(tmpDir, TEST_UID, 'cloud', 'sessions', 'skill-alpha.jsonl');
    const otherSession = path.join(tmpDir, otherUid, 'cloud', 'sessions', 'skill-alpha.jsonl');
    for (const [chat, session] of [
      [currentChat, currentSession],
      [otherChat, otherSession],
    ]) {
      fs.mkdirSync(chat, { recursive: true });
      fs.writeFileSync(path.join(chat, 'chat.jsonl'), '{"role":"user"}\n');
      fs.mkdirSync(path.dirname(session), { recursive: true });
      fs.writeFileSync(session, '{"role":"user"}\n');
    }

    const s = await loadSkills();
    await s.updateCustomSkill('alpha', { name: 'beta' });

    expect(fs.existsSync(currentChat)).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'beta'))).toBe(true);
    expect(fs.existsSync(currentSession)).toBe(false);
    expect(fs.existsSync(otherChat)).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, otherUid, 'cloud', 'chats', 'skill', 'beta'))).toBe(false);
    expect(fs.existsSync(otherSession)).toBe(true);
  });

  it('returns null for missing skill', async () => {
    const s = await loadSkills();
    expect(await s.updateCustomSkill('ghost', { description: 'x' })).toBeNull();
  });
});

describe('skills › deleteCustomSkill', () => {
  it('keeps cleanup diagnostics private when a locked Skill is retried', async () => {
    const id = 'private-cleanup-canary';
    writeCustomSkill(id);
    const s = await loadSkills();
    const root = path.join(customSkillsDir(), id);
    const nativeFs = createRequire(import.meta.url)('node:fs');
    const original = nativeFs.rmSync.bind(nativeFs);
    const rm = vi.spyOn(nativeFs, 'rmSync').mockImplementation((...args: any[]) => {
      if (args[0] === root) throw Object.assign(new Error('private-path-canary ' + root), { code: 'EACCES' });
      return original(...args);
    });
    syncBuiltinESMExports();
    const warn = vi.spyOn(console, 'warn');
    const info = vi.spyOn(console, 'info');
    expectTestLog({ level: 'warn', message: /rmtree failed/ });
    try {
      expect(await s.deleteCustomSkill(id)).toBe(false);
      expect(fs.existsSync(root)).toBe(true);
      rm.mockRestore();
      syncBuiltinESMExports();
      expect(await s.deleteCustomSkill(id)).toBe(true);
      expect(fs.existsSync(root)).toBe(false);
      expect(JSON.stringify([warn.mock.calls, info.mock.calls])).not.toMatch(/private-cleanup-canary|private-path-canary/);
      expect(warn).toHaveBeenCalledWith('[skills]', 'Skill rmtree failed',
        { error: expect.objectContaining({ error_code: 'EACCES' }) });
    } finally {
      rm.mockRestore();
      syncBuiltinESMExports();
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it('keeps account and chat paths out of successful and failed cleanup logs', async () => {
    const id = 'private-chat-canary';
    writeCustomSkill(id);
    const s = await loadSkills();
    const user = 'private-user-canary';
    const file = path.join(tmpDir, user, 'cloud', 'chats', 'skill', id, 'chat.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    const native = createRequire(import.meta.url)('node:fs/promises');
    const original = native.unlink.bind(native);
    const unlink = vi.spyOn(native, 'unlink').mockImplementation(async (p: unknown) => {
      if (p === file) throw Object.assign(new Error('private-file-canary ' + file), { code: 'EPERM' });
      return original(p);
    });
    syncBuiltinESMExports();
    const warn = vi.spyOn(console, 'warn');
    const info = vi.spyOn(console, 'info');
    expectTestLog({ level: 'warn', message: /rm failed/ });
    try {
      await s.clearSkillChat(user, id);
      expect(fs.existsSync(file)).toBe(true);
      unlink.mockRestore();
      syncBuiltinESMExports();
      expect(await s.clearSkillChat(user, id)).toBe(true);
      expect(fs.existsSync(file)).toBe(false);
      expect(JSON.stringify([warn.mock.calls, info.mock.calls])).not.toMatch(/private-(chat|user|file)-canary/);
      expect(warn).toHaveBeenCalledWith('[skills]', 'Skill chat rm failed',
        { error: expect.objectContaining({ error_code: 'EPERM' }) });
    } finally {
      unlink.mockRestore();
      syncBuiltinESMExports();
      warn.mockRestore();
      info.mockRestore();
    }
  });


  it('removes the dir', async () => {
    writeCustomSkill('target');
    const s = await loadSkills();
    const ok = await s.deleteCustomSkill('target');
    expect(ok).toBe(true);
    expect(fs.existsSync(path.join(customSkillsDir(), 'target'))).toBe(false);
  });

  it('returns false for missing skill', async () => {
    const s = await loadSkills();
    expect(await s.deleteCustomSkill('ghost')).toBe(false);
  });

  it('purges the core-agent session jsonl so recreate starts fresh', async () => {
    writeCustomSkill('target');
    const sessionDir = path.join(tmpDir, TEST_UID, 'cloud', 'sessions');
    fs.mkdirSync(sessionDir, { recursive: true });
    const sessionFile = path.join(sessionDir, 'skill-target.jsonl');
    fs.writeFileSync(sessionFile, '{"role":"user","content":"old"}\n');

    const s = await loadSkills();
    const ok = await s.deleteCustomSkill('target');
    expect(ok).toBe(true);
    expect(fs.existsSync(sessionFile)).toBe(false);
  });

  it('deletes edit state only for the active account', async () => {
    writeCustomSkill('target');
    const otherUid = 'u2';
    const currentChat = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'target');
    const otherChat = path.join(tmpDir, otherUid, 'cloud', 'chats', 'skill', 'target');
    const currentSession = path.join(tmpDir, TEST_UID, 'cloud', 'sessions', 'skill-target.jsonl');
    const otherSession = path.join(tmpDir, otherUid, 'cloud', 'sessions', 'skill-target.jsonl');
    for (const [chat, session] of [
      [currentChat, currentSession],
      [otherChat, otherSession],
    ]) {
      fs.mkdirSync(chat, { recursive: true });
      fs.writeFileSync(path.join(chat, 'chat.jsonl'), '{"role":"user"}\n');
      fs.mkdirSync(path.dirname(session), { recursive: true });
      fs.writeFileSync(session, '{"role":"user"}\n');
    }

    const s = await loadSkills();
    expect(await s.deleteCustomSkill('target')).toBe(true);

    expect(fs.existsSync(currentChat)).toBe(false);
    expect(fs.existsSync(currentSession)).toBe(false);
    expect(fs.existsSync(otherChat)).toBe(true);
    expect(fs.existsSync(otherSession)).toBe(true);
  });
});

describe('skills › discardImportDraftIfPristine', () => {
  it('keeps an ordinary empty custom Skill', async () => {
    const s = await loadSkills();
    await s.createCustomSkill('draft1', 'desc');
    expect(await s.discardImportDraftIfPristine('draft1')).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'draft1'))).toBe(true);
  });

  it.each([[false, true], [true, undefined]] as const)('keeps a failed edit retryable after reopening but not one the user stopped (stopped: %s)', async (stopped, failed) => {
    const s = await loadSkills();
    await s.createCustomSkill('release-editor', 'desc');
    const controller = new AbortController();
    streamImpl.current = async function* () {
      if (stopped) controller.abort();
      yield { type: 'error', text: 'The configured model refused the request.' };
    };
    for await (const _event of s.streamSendToSkillChat(TEST_UID, 'release-editor', 'Add a rollback note.', { abortSignal: controller.signal })) { /* drain */ }
    const reply = (await s.getSkillChatMessages(TEST_UID, 'release-editor')).at(-1);
    expect(reply).toMatchObject({ role: 'assistant', content: expect.stringContaining('The configured model refused the request.') });
    expect(reply.failed).toBe(failed);
  });

  it.each(['package', 'unfinished'] as const)('recycles a %s import draft after the edit chat settles and restores its conversation', async (outcome) => {
    const s = await loadSkills();
    const recycle = await import('../../../src/main/features/recycle_bin');
    const draft = await s.createFromUrl('pending-import', 'desc', 'https://example.com/skills');
    expect(draft.ok).toBe(true);
    streamImpl.current = async function* () {
      if (outcome === 'package') {
        yield { type: 'final', text: 'Package result. <skill-as-package name="fixture"/>' };
      } else {
        yield { type: 'delta', phase: 'commentary', text: 'Still reading the source.' };
      }
    };
    const controller = new AbortController();
    const events = s.streamSendToSkillChat(TEST_UID, 'pending-import', 'Import this Skill', { abortSignal: controller.signal });
    const first = await events.next();
    expect(first.done).toBe(false);
    if (outcome === 'package') expect(first.value.event.stream).toBe('skill_as_package');
    else expect(first.value.type).toBe('delta');
    expect(fs.existsSync(path.join(customSkillsDir(), 'pending-import'))).toBe(true);
    const cleanup = s.discardImportDraftIfPristine('pending-import');
    const duplicate = s.discardImportDraftIfPristine('pending-import');
    expect(await recycle.listRecycleBatches(TEST_UID)).toHaveLength(0);

    if (outcome === 'package') {
      for await (const _event of events) { /* drain the package result */ }
    } else {
      controller.abort();
      await events.return();
    }
    expect(await cleanup).toBe(true);
    expect(await duplicate).toBe(true);
    expect(fs.existsSync(path.join(customSkillsDir(), 'pending-import'))).toBe(false);
    const [batch, extra] = await recycle.listRecycleBatches(TEST_UID);
    expect(extra).toBeUndefined();
    const restored = await recycle.restoreRecycleBatch(TEST_UID, batch.id);
    expect(restored.failed_paths).toEqual([]);
    expect((await s.getSkillChatMessages(TEST_UID, 'pending-import')).map(message => message.content))
      .toEqual(['Import this Skill', outcome === 'package' ? 'Package result.' : '(reply interrupted)']);
  });

  it('keeps a draft when an active edit writes Skill content before cleanup', async () => {
    const s = await loadSkills();
    await s.createFromUrl('pending-import', 'desc', 'https://example.com/skills');
    streamImpl.current = async function* () {
      yield { type: 'delta', phase: 'commentary', text: 'Writing the Skill.' };
      expect(await s.writeCustomSkillFile('pending-import', 'notes.md', 'Useful content')).toBe(true);
      yield { type: 'final', text: 'Saved.' };
    };
    const events = s.streamSendToSkillChat(TEST_UID, 'pending-import', 'Import this Skill');
    expect((await events.next()).done).toBe(false);
    const cleanup = s.discardImportDraftIfPristine('pending-import');
    for await (const _event of events) { /* drain the edit and its transcript */ }
    expect(await cleanup).toBe(false);
    expect(fs.readFileSync(path.join(customSkillsDir(), 'pending-import', 'notes.md'), 'utf8')).toBe('Useful content');
  });

  it('keeps a draft edited through metadata even when its body stays empty', async () => {
    const s = await loadSkills();
    await s.createFromUrl('edited-import', 'desc', 'https://example.com/skills');
    await s.updateCustomSkill('edited-import', { description: 'Keep this description' });
    expect(await s.discardImportDraftIfPristine('edited-import')).toBe(false);
    expect(fs.readFileSync(path.join(customSkillsDir(), 'edited-import', 'SKILL.md'), 'utf8')).toContain('Keep this description');
  });

  it('keeps a draft edited during archiving without listing it as deleted in the recycle bin', async () => {
    const s = await loadSkills();
    const recycle = await import('../../../src/main/features/recycle_bin');
    await s.createFromUrl('earlier-draft', 'desc', 'https://example.com/earlier');
    expect(await s.discardImportDraftIfPristine('earlier-draft')).toBe(true);
    const [earlier] = await recycle.listRecycleBatches(TEST_UID);
    await s.createFromUrl('edited-import', 'desc', 'https://example.com/skills');
    const archiveSkill = recycle.createAppRecycleBatchForSkill;
    const archive = vi.spyOn(recycle, 'createAppRecycleBatchForSkill').mockImplementationOnce(async (...args) => {
      const batch = await archiveSkill(...args);
      expect(batch?.items.length).toBeGreaterThan(0);
      expect(await s.writeCustomSkillFile('edited-import', 'notes.md', 'Keep this work')).toBe(true);
      return batch;
    });

    try {
      expect(await s.discardImportDraftIfPristine('edited-import')).toBe(false);
    } finally {
      archive.mockRestore();
    }

    expect(fs.readFileSync(path.join(customSkillsDir(), 'edited-import', 'notes.md'), 'utf8')).toBe('Keep this work');
    expect((await recycle.listRecycleBatches(TEST_UID)).map(batch => batch.id)).toEqual([earlier.id]);
  });

  it('keeps a draft if archiving its edit history fails', async () => {
    const s = await loadSkills();
    const recycle = await import('../../../src/main/features/recycle_bin');
    await s.createFromUrl('draft-archive-failure', 'desc', 'https://example.com/skills');
    const archive = vi.spyOn(recycle, 'createAppRecycleBatchForSkill').mockRejectedValueOnce(new Error('archive unavailable'));
    try {
      await expect(s.discardImportDraftIfPristine('draft-archive-failure')).rejects.toThrow('archive unavailable');
      expect(await s.getCustomSkill('draft-archive-failure')).toBeTruthy();
    } finally {
      archive.mockRestore();
    }
    expect(await s.discardImportDraftIfPristine('draft-archive-failure')).toBe(true);
  });

  it('rejects cleanup requested by a different account', async () => {
    const s = await loadSkills();
    await s.createFromUrl('draft-account', 'desc', 'https://example.com/skills');
    expect(await s.discardImportDraftIfPristine('draft-account', 'other')).toBe(false);
    expect(await s.getCustomSkill('draft-account')).toBeTruthy();
  });

  it('keeps a skill that was authored (non-empty body)', async () => {
    writeCustomSkill('authored', 'name: "authored"\ndescription: "d"', '# How to use\nReal content.');
    const s = await loadSkills();
    expect(await s.discardImportDraftIfPristine('authored')).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'authored'))).toBe(true);
  });

  it('keeps a placeholder that has extra files even with empty body', async () => {
    const s = await loadSkills();
    await s.createCustomSkill('withfile', 'desc');
    fs.writeFileSync(path.join(customSkillsDir(), 'withfile', 'notes.md'), 'x');
    expect(await s.discardImportDraftIfPristine('withfile')).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'withfile'))).toBe(true);
  });

  it('deletes a marked import draft only when it is still an empty placeholder', async () => {
    const s = await loadSkills();
    await s.createCustomSkill('marked-empty', 'desc');
    markImportDraft('marked-empty');

    expect(await s.discardImportDraftIfPristine('marked-empty')).toBe(true);
    expect(fs.existsSync(path.join(customSkillsDir(), 'marked-empty'))).toBe(false);
  });

  it('keeps a marked import draft that contains copied source files', async () => {
    const s = await loadSkills();
    await s.createCustomSkill('dir-draft', 'desc');
    markImportDraft('dir-draft');
    fs.writeFileSync(path.join(customSkillsDir(), 'dir-draft', 'source.md'), '# source\n', 'utf8');

    expect(await s.discardImportDraftIfPristine('dir-draft')).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'dir-draft'))).toBe(true);
  });

  it('keeps a marked import draft after SKILL.md has real body content', async () => {
    const s = await loadSkills();
    await s.createCustomSkill('body-draft', 'desc');
    markImportDraft('body-draft');
    fs.writeFileSync(
      path.join(customSkillsDir(), 'body-draft', 'SKILL.md'),
      '---\nname: body-draft\ndescription: desc\n---\n\n# Real content\n',
      'utf8',
    );

    expect(await s.discardImportDraftIfPristine('body-draft')).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'body-draft'))).toBe(true);
  });

  it('clears the import draft marker when a normal file edit succeeds', async () => {
    const s = await loadSkills();
    await s.createCustomSkill('edited-draft', 'desc');
    markImportDraft('edited-draft');

    expect(await s.writeCustomSkillFile('edited-draft', 'notes.md', '# note')).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'edited-draft', '_meta.json'), 'utf8'));
    expect(meta._import).toBeUndefined();
  });

  it('clears the import draft marker when skill metadata is updated', async () => {
    const s = await loadSkills();
    await s.createCustomSkill('metadata-draft', 'desc');
    markImportDraft('metadata-draft');

    await s.updateCustomSkill('metadata-draft', { description: 'updated desc' });
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'metadata-draft', '_meta.json'), 'utf8'));
    expect(meta._import).toBeUndefined();
  });

  it('returns false for a missing skill', async () => {
    const s = await loadSkills();
    expect(await s.discardImportDraftIfPristine('ghost')).toBe(false);
  });
});

describe('skills › writeCustomSkillFile (path safety)', () => {
  it('writes a file inside the skill dir', async () => {
    writeCustomSkill('alpha');
    const s = await loadSkills();
    expect(await s.writeCustomSkillFile('alpha', 'note.md', '# content')).toBe(true);
    const written = fs.readFileSync(
      path.join(customSkillsDir(), 'alpha', 'note.md'), 'utf8');
    expect(written).toBe('# content');
  });

  it('rejects path traversal attempts', async () => {
    writeCustomSkill('alpha');
    const s = await loadSkills();
    expect(await s.writeCustomSkillFile('alpha', '../../evil.md', 'x')).toBe(false);
    expect(await s.writeCustomSkillFile('alpha', 'sub/../../evil.md', 'x')).toBe(false);
  });

  it('rejects empty relpath', async () => {
    writeCustomSkill('alpha');
    const s = await loadSkills();
    expect(await s.writeCustomSkillFile('alpha', '', 'x')).toBe(false);
  });

  it('returns false when skill does not exist', async () => {
    const s = await loadSkills();
    expect(await s.writeCustomSkillFile('ghost', 'note.md', 'x')).toBe(false);
  });

  it('normalizes SKILL.md writes to Orkas-supported frontmatter fields', async () => {
    writeCustomSkill('alpha', 'name: "alpha"\ndescription_en: "old"\ncategory: "general"', 'old body');
    const s = await loadSkills();
    const result = await s.writeCustomSkillFileChecked('alpha', 'SKILL.md', [
      '---',
      'name: "alpha"',
      'description: "Legacy English"',
      'description_zh: "中文简介"',
      'category: "Data"',
      'display_name: "Alpha"',
      'version: "9.9.9"',
      'author: "someone"',
      '---',
      '',
      '# New Body',
    ].join('\n'));

    expect(result.ok).toBe(true);
    const md = fs.readFileSync(path.join(customSkillsDir(), 'alpha', 'SKILL.md'), 'utf8');
    expect(md).toContain('name: "alpha"');
    expect(md).toContain('description:');
    expect(md).not.toContain('description_zh:');
    expect(md).not.toContain('description_en:');
    expect(md).not.toContain('category:');
    expect(md).toContain('# New Body');
    expect(md).not.toMatch(/display_name|version|author/);
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'alpha', '_meta.json'), 'utf8'));
    expect(meta.descriptions).toBeUndefined();
    expect(meta.category).toBe('data');
  });
});

describe('skills › listSkillTree', () => {
  it('returns file tree for a skill', async () => {
    writeCustomSkill('alpha');
    const dir = path.join(customSkillsDir(), 'alpha');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'nested.txt'), 'x');
    const s = await loadSkills();
    const r = await s.listSkillTree('custom', 'alpha');
    expect(r.ok).toBe(true);
    const tree = (r as any).tree;
    // Dirs first, then files (both alpha-sorted)
    expect(tree[0]).toMatchObject({ name: 'sub', type: 'dir' });
    expect(tree[0].children[0].name).toBe('nested.txt');
    expect(tree.find((n: any) => n.name === 'SKILL.md')).toBeDefined();
  });

  it('hides marketplace/tooling sidecars from the visible source tree', async () => {
    writeCustomSkill('alpha');
    const dir = path.join(customSkillsDir(), 'alpha');
    fs.writeFileSync(path.join(dir, '_install.json'), '{}');
    fs.writeFileSync(path.join(dir, '_cache.json'), '{}');
    fs.writeFileSync(path.join(dir, '_resource_manifest.json'), '{}');
    fs.writeFileSync(path.join(dir, '.DS_Store'), '');
    fs.mkdirSync(path.join(dir, '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(dir, '__pycache__', 'ignored.pyc'), '');
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'ignored.js'), '');
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'bundle.js'), '');
    fs.mkdirSync(path.join(dir, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), '');
    fs.mkdirSync(path.join(dir, '.cache'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cache', 'state.json'), '');
    fs.writeFileSync(path.join(dir, 'npm-debug.log'), '');
    fs.writeFileSync(path.join(dir, 'tsconfig.tsbuildinfo'), '');
    fs.writeFileSync(path.join(dir, 'deck.pptx.bak-20260604T123456'), '');
    fs.writeFileSync(path.join(dir, 'visible.md'), 'ok');
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'assets', 'template.pptx'), 'template');

    const s = await loadSkills();
    const r = await s.listSkillTree('custom', 'alpha');
    expect(r.ok).toBe(true);
    const names = (r as any).tree.map((n: any) => n.name);
    expect(names).toContain('visible.md');
    expect(names).toContain('assets');
    expect(names).not.toContain('_install.json');
    expect(names).not.toContain('_cache.json');
    expect(names).not.toContain('_resource_manifest.json');
    expect(names).not.toContain('.DS_Store');
    expect(names).not.toContain('__pycache__');
    expect(names).not.toContain('node_modules');
    expect(names).not.toContain('dist');
    expect(names).not.toContain('coverage');
    expect(names).not.toContain('.cache');
    expect(names).not.toContain('npm-debug.log');
    expect(names).not.toContain('tsconfig.tsbuildinfo');
    expect(names).not.toContain('deck.pptx.bak-20260604T123456');
  });

  it('error for missing skill', async () => {
    const s = await loadSkills();
    const r = await s.listSkillTree('custom', 'ghost');
    expect(r.ok).toBe(false);
  });

  it('rejects skill roots that resolve outside the source directory', async () => {
    const outsideDir = path.join(tmpDir, 'outside-tree');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'must-not-list');
    const s = await loadSkills();
    const escapedId = path.relative(customSkillsDir(), outsideDir);

    const r = await s.listSkillTree('custom', escapedId);

    expect(r).toEqual({ ok: false, error: 'invalid path' });
  });
});

describe('skills › buildSkillEditSystemPrompt', () => {
  it('renders template with skill metadata + file list, no leftover placeholders', async () => {
    writeCustomSkill('alpha', 'name: "Alpha"\ndescription: "a demo"\ncategory: "writing"', 'body text');
    const s = await loadSkills();
    const skill = (await s.getCustomSkill('alpha'))!;
    const sys = await s.buildSkillEditSystemPrompt(skill);
    expect(sys).toContain('Alpha');
    expect(sys).toContain('a demo');
    expect(sys).toContain('alpha');     // shows up in skill_dir (dir name == id)
    expect(sys).toContain('SKILL.md');  // file listing includes SKILL.md
    expect(sys).toContain('This session is bound to the skill in Runtime injection');
    expect(sys).toContain('<skill-reply>...</skill-reply>');
    expect(sys).toContain('<skill-as-package name="<installed-name>"/>');
    expect(sys).not.toMatch(/\bModes? [ABC]|How to work with the user|Dependency installs/i);
    expect(sys).toContain('a current explicit request about reply language');
    expect(sys).toContain('Agent and Skill descriptions instead follow the description-language rules in their owning creator Skill');
    expect(sys.indexOf('## User language')).toBeGreaterThan(sys.indexOf('## Runtime injection'));
    // Template no longer carries the user-input footer.
    expect(sys).not.toMatch(/##\s*用户的初始请求/);
    // All placeholders resolved.
    expect(sys).not.toMatch(/\$skill_name|\$skill_description|\$skill_category|\$category_field_definition|\$skill_dir|\$skill_files/);
  });
});

describe('skills › readSkillFile path safety', () => {
  it('rejects paths escaping the skill dir', async () => {
    writeCustomSkill('alpha');
    const s = await loadSkills();
    const r = await s.readSkillFile('custom', 'alpha', '../../etc/passwd');
    expect(r.ok).toBe(false);
  });

  it('rejects skill ids and symlinks that resolve outside the skills root', async () => {
    writeCustomSkill('alpha');
    const outsideDir = path.join(tmpDir, 'outside-secret');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'must-not-leak');
    fs.symlinkSync(
      outsideDir,
      path.join(customSkillsDir(), 'alpha', 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const s = await loadSkills();
    const escapedId = path.relative(customSkillsDir(), outsideDir);
    const bySkillId = await s.readSkillFile('custom', escapedId, 'secret.txt');
    const bySymlink = await s.readSkillFile('custom', 'alpha', 'linked/secret.txt');

    expect(bySkillId).toEqual({ ok: false, error: 'invalid path' });
    expect(bySymlink).toEqual({ ok: false, error: 'invalid path' });
  });

  it('reads SKILL.md by default', async () => {
    writeCustomSkill('alpha', 'name: "A"\ndescription: "d"', 'hello');
    const s = await loadSkills();
    const r = await s.readSkillFile('custom', 'alpha');
    expect(r.ok).toBe(true);
    expect((r as any).content).toContain('hello');
    expect((r as any).ext).toBe('md');
  });
});

describe('skills › blocking edit-chat failure recovery', () => {
  it.each([
    ['积分不足', '已完成的 Skill 说明。'],
    ['fetch failed', '已生成的导入预览。'],
  ])('persists partial model text before %s', async (error, partial) => {
    writeCustomSkill('alpha');
    let seenOpts: any = null;
    chatImpl.current = async (opts: any) => {
      seenOpts = opts;
      return {
        ok: false,
        text: partial,
        error,
        aborted: false,
      };
    };
    const s = await loadSkills();

    const result = await s.sendToSkillChat('u1', 'alpha', '更新 Skill');
    expect(result).toMatchObject({ ok: false, error });
    expect(result.message).toContain(partial);
    expect(result.message).toContain(error);
    expect(seenOpts.skillList).toEqual([]);
    expect(seenOpts.systemSkillList).toEqual(['skill-creator', 'package-installer']);
    expect(seenOpts.readOnlyExtraRoots).toContain(path.join(customSkillsDir(), 'alpha'));
    expect(seenOpts.readOnlyExtraRoots).not.toContain(customSkillsDir());
    expect(seenOpts.readOnlyExtraRoots).not.toContain(builtinSkillsDir());

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.at(-1)?.content).toContain(partial);
    expect(rows.at(-1)?.content).toContain(error);
  });
});

describe('skills › streamSendToSkillChat synthesized progress', () => {
  beforeEach(async () => {
    const { setLanguage } = await import('../../../src/main/features/config');
    setLanguage('zh');
  });

  it('emits a progress line per skill-file block written', async () => {
    streamImpl.current = async function* () {
      yield {
        type: 'final',
        text: '<<<skill-file path=notes.md\nhello\n>>>\n\n<<<skill-file path=scripts/helper.ts\nexport default 1\n>>>',
      };
    };
    writeCustomSkill('alpha');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      events.push(ev);
    }

    const progressTexts = events.filter((e) => e.type === 'progress').map((e) => e.text);
    expect(progressTexts).toContain('▶ 写入 notes.md');
    expect(progressTexts).toContain('▶ 写入 scripts/helper.ts');

    // Persisted into chat.jsonl too.
    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha', 'chat.jsonl');
    const lines = fs.readFileSync(chatPath, 'utf8').trim().split('\n');
    const assistantMsg = JSON.parse(lines[lines.length - 1]);
    expect(Array.isArray(assistantMsg.process)).toBe(true);
    const persistedTexts = assistantMsg.process.map((p: any) => p.text);
    expect(persistedTexts).toContain('▶ 写入 notes.md');
    expect(persistedTexts).toContain('▶ 写入 scripts/helper.ts');
  });

  it('marks rejected writes with the 拒绝写入 glyph', async () => {
    streamImpl.current = async function* () {
      // Path escape gets rejected by writeCustomSkillFile; the handler
      // must still synthesize a progress line so the user sees *why* the
      // disk was not touched.
      yield { type: 'final', text: '<<<skill-file path=../evil.md\nhi\n>>>' };
    };
    writeCustomSkill('alpha');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      events.push(ev);
    }
    expect(events.filter((e) => e.type === 'progress').map((e) => e.text))
      .toContain('◯ 拒绝写入 ../evil.md');
  });

  it.each(['completed', 'waiting_input'])('persists a %s runtime for live and restored edit chat', async (terminalStatus) => {
    streamImpl.current = async function* () {
      if (terminalStatus === 'completed') yield { type: 'final', text: 'done' };
      yield {
        type: 'event',
        event: {
          stream: 'agent_run_terminal',
          data: {
            result: 'success',
            terminal_status: terminalStatus,
            duration_ms: 37_000,
            provider_ms: 35_000,
            tool_ms: 2_000,
          },
        },
      };
    };
    writeCustomSkill('alpha');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      events.push(ev);
    }

    expect(events).not.toContainEqual(expect.objectContaining({
      event: expect.objectContaining({ stream: 'agent_run_terminal' }),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        stream: 'runtime',
        data: expect.objectContaining({ phase: 'end', duration_ms: 37_000, status: terminalStatus === 'waiting_input' ? 'waiting_input' : 'success' }),
      }),
    }));

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.at(-1)?.content).toBe(terminalStatus === 'waiting_input' ? '' : 'done');
    const runtime = rows.at(-1)?.process?.find((item: any) => item.event?.stream === 'runtime');
    expect(runtime?.event?.data).toMatchObject({ phase: 'end', duration_ms: 37_000, status: terminalStatus === 'waiting_input' ? 'waiting_input' : 'success' });
  });

  it('does not persist a discarded draft when a recovered edit chat is later interrupted', async () => {
    streamImpl.current = async function* () {
      yield { type: 'delta', text: 'Checking the existing skill.', phase: 'commentary' };
      yield { type: 'delta', text: 'Abandoned draft.', phase: 'final_answer' };
      yield { type: 'draft-discard', text: 'Abandoned draft.', keepChars: 0 };
      yield { type: 'delta', text: 'Latest partial.', phase: 'final_answer' };
      yield { type: 'error', text: 'provider failed' };
    };
    writeCustomSkill('alpha');
    const s = await loadSkills();
    for await (const _event of s.streamSendToSkillChat('u1', 'alpha', 'edit')) { /* drain */ }
    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.at(-1)?.content).toContain('Latest partial.');
    expect(rows.at(-1)?.content).not.toContain('Abandoned draft.');
    expect(JSON.stringify(rows.at(-1)?.process)).toContain('Checking the existing skill.');
  });

  it('persists an errored fallback runtime when no terminal receipt arrives', async () => {
    streamImpl.current = async function* () {
      yield { type: 'delta', text: 'Checking the existing skill.', phase: 'commentary' };
      yield { type: 'delta', text: 'Visible partial.', phase: 'final_answer' };
      yield { type: 'error', text: 'provider failed' };
    };
    writeCustomSkill('alpha');

    const s = await loadSkills();
    for await (const _ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      // drain
    }

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const assistant = rows.at(-1);
    const runtime = assistant?.process?.find((item: any) => item.event?.stream === 'runtime');
    expect(assistant?.content).toContain('Visible partial.');
    expect(assistant?.content).not.toContain('Checking the existing skill.');
    expect(assistant?.content).toContain('Model response failed: provider failed');
    expect(assistant?.process).toContainEqual(expect.objectContaining({
      text: 'Checking the existing skill.',
      event: { stream: 'assistant', data: { phase: 'commentary' } },
    }));
    expect(runtime?.event?.data).toMatchObject({
      phase: 'end',
      status: 'error',
      aborted: false,
      errored: true,
    });
    expect(runtime?.event?.data?.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('applies skill-meta blocks and emits metadata progress', async () => {
    streamImpl.current = async function* () {
      yield {
        type: 'final',
        text: '已调整分类。\n<skill-meta>\n<category>data</category>\n</skill-meta>',
      };
    };
    writeCustomSkill('alpha', 'name: "alpha"\ndescription_en: "x"\ncategory: "general"', 'body');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      events.push(ev);
    }

    expect(events.filter((e) => e.type === 'progress').map((e) => e.text))
      .toContain('▶ 更新技能信息');
    const md = fs.readFileSync(path.join(customSkillsDir(), 'alpha', 'SKILL.md'), 'utf8');
    expect(md).not.toContain('category: "data"');
    expect(md).toContain('body');
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'alpha', '_meta.json'), 'utf8'));
    expect(meta.category).toBe('data');
    expect(events.find((e) => e.type === 'final')?.text).toBe('已完成技能更新。');
  });

  it('applies routing metadata without rewriting SKILL.md', async () => {
    streamImpl.current = async function* () {
      yield {
        type: 'final',
        text: [
          '<skill-meta>',
          '<category>data</category>',
          '<negative_examples>',
          '- write ad copy',
          '- create a logo',
          '</negative_examples>',
          '<applicable_domain>research notes</applicable_domain>',
          '<prerequisites>',
          '- imported notes are present',
          '</prerequisites>',
          '</skill-meta>',
        ].join('\n'),
      };
    };
    writeCustomSkill('alpha', 'name: "alpha"\ndescription: "x"', '# body stays');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      events.push(ev);
    }

    const md = fs.readFileSync(path.join(customSkillsDir(), 'alpha', 'SKILL.md'), 'utf8');
    expect(md).toContain('# body stays');
    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'alpha', '_meta.json'), 'utf8'));
    expect(meta.category).toBe('data');
    expect(meta.routing).toEqual({
      negative_examples: ['write ad copy', 'create a logo'],
      applicable_domain: 'research notes',
      prerequisites: ['imported notes are present'],
    });
    expect(events.filter((e) => e.type === 'progress').map((e) => e.text))
      .toContain('▶ 更新技能信息');
  });

  it('uses explicit skill-reply as the visible final text for mutation turns', async () => {
    streamImpl.current = async function* () {
      yield {
        type: 'final',
        text: [
          '<skill-reply>已整理好这个技能。</skill-reply>',
          'Now emitting the completed skill:',
          '<<<skill-file path=SKILL.md',
          '---',
          'name: "alpha"',
          'description: "整理增长研究材料"',
          '---',
          '',
          '## 何时使用',
          '用于增长研究。',
          '>>>',
        ].join('\n'),
      };
    };
    writeCustomSkill('alpha');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      events.push(ev);
    }

    const finalText = events.find((e) => e.type === 'final')?.text || '';
    expect(finalText).toBe('已整理好这个技能。');
    expect(finalText).not.toContain('Now emitting');
    expect(finalText).not.toContain('skill-file');
  });

  it('absorbs outer skill metadata containers in inline edit chat without showing raw config', async () => {
    streamImpl.current = async function* () {
      yield {
        type: 'final',
        text: '技能目录中已有参考文档，已直接完成整理。\n<skill>\n<category>general</category>\n</skill>',
      };
    };
    writeCustomSkill('alpha', 'name: "alpha"\ndescription_en: "x"\ncategory: "data"', 'body');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      events.push(ev);
    }

    const finalText = events.find((e) => e.type === 'final')?.text || '';
    expect(finalText).toBe('已完成技能更新。');
    expect(finalText).not.toContain('<skill>');
    expect(events.filter((e) => e.type === 'progress').map((e) => e.text))
      .toContain('▶ 更新技能信息');

    const meta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'alpha', '_meta.json'), 'utf8'));
    expect(meta.category).toBe('general');

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha', 'chat.jsonl');
    const lines = fs.readFileSync(chatPath, 'utf8').trim().split('\n');
    const assistantMsg = JSON.parse(lines[lines.length - 1]);
    expect(assistantMsg.content).toBe('已完成技能更新。');
    expect(assistantMsg.content).not.toContain('<skill>');
    expect(assistantMsg.process.map((p: any) => p.text)).toContain('▶ 更新技能信息');
  });

  it('hides skill-file content from live deltas before final parsing', async () => {
    const skillMd = [
      '---',
      'name: "alpha"',
      'description: "整理增长研究材料"',
      '---',
      '',
      '## 何时使用',
      '用于增长研究。',
    ].join('\n');
    const raw = `Now emitting the completed skill:\n<<<skill-file path=SKILL.md\n${skillMd}\n>>>`;
    streamImpl.current = async function* () {
      yield { type: 'delta', text: '先检查现有技能。', phase: 'commentary' };
      yield { type: 'delta', text: '已根据资料整理技能。\n<<<skill-file path=SKILL.md\n---\nname: "alpha"\n', phase: 'final_answer' };
      yield { type: 'delta', text: 'description: "整理增长研究材料"\n---\n\n## 何时使用\n用于增长研究。\n>>>', phase: 'final_answer' };
      yield { type: 'final', text: raw };
    };
    writeCustomSkill('alpha');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      events.push(ev);
    }

    const liveDeltas = events.filter((e) => e.type === 'delta');
    const liveText = liveDeltas.map((e) => e.text || '').join('');
    expect(liveDeltas).toEqual([
      { type: 'delta', text: '先检查现有技能。', phase: 'commentary' },
    ]);
    expect(liveText).not.toContain('SKILL.md');
    expect(liveText).not.toContain('整理增长研究材料');
    const finalText = events.find((e) => e.type === 'final')?.text || '';
    expect(finalText).toBe('已完成技能更新。');
    expect(finalText).not.toContain('Now emitting');
    expect(events.filter((e) => e.type === 'progress').map((e) => e.text))
      .toContain('▶ 写入 SKILL.md');
    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha', 'chat.jsonl');
    const rows = fs.readFileSync(chatPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.at(-1)?.process).toContainEqual(expect.objectContaining({
      text: '先检查现有技能。',
      event: { stream: 'assistant', data: { phase: 'commentary' } },
    }));
  });

  it('creates multiple skills from outer skill containers in an import draft', async () => {
    streamImpl.current = async function* () {
      yield {
        type: 'final',
        text: [
          '<skill>',
          '<<<skill-file path=SKILL.md',
          '---',
          'name: "alpha-skill"',
          'description: "Alpha imported skill"',
          '---',
          '',
          '# Alpha',
          '>>>',
          '</skill>',
          '<skill>',
          '<<<skill-file path=SKILL.md',
          '---',
          'name: "beta-skill"',
          'description: "Beta imported skill"',
          '---',
          '',
          '# Beta',
          '>>>',
          '</skill>',
        ].join('\n'),
      };
    };
    writeCustomSkill('import-draft', 'name: "import-draft"\ndescription: "pending"', '');
    fs.writeFileSync(
      path.join(customSkillsDir(), 'import-draft', '_meta.json'),
      JSON.stringify({ _import: { draft: true, source: 'dir' } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(customSkillsDir(), 'import-draft', 'source-notes.md'), 'source material\n', 'utf8');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'import-draft', 'import these skills')) {
      events.push(ev);
    }

    expect(fs.existsSync(path.join(customSkillsDir(), 'import-draft'))).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'alpha-skill', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(customSkillsDir(), 'beta-skill', 'SKILL.md'))).toBe(true);
    const alphaMeta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'alpha-skill', '_meta.json'), 'utf8'));
    expect(alphaMeta._import).toBeUndefined();
    expect(events.filter((e) => e.type === 'progress').map((e) => e.text))
      .toEqual(expect.arrayContaining(['▶ 更新技能 alpha-skill', '▶ 创建技能 beta-skill']));
    const renamed = events.find((e) => e.type === 'event' && e.event?.stream === 'skill_renamed');
    expect(renamed?.event?.data).toEqual({ oldId: 'import-draft', newId: 'alpha-skill' });
    const replaced = events.find((e) => e.type === 'event' && e.event?.stream === 'skill_import_replaced');
    expect(replaced).toBeUndefined();
    const final = events.find((e) => e.type === 'final');
    expect(final?.text).toBe('已完成技能导入，共创建 2 个技能。');
    expect(final?.created.map((c: any) => c.skill_id))
      .toEqual(['alpha-skill', 'beta-skill']);
    expect(final?.created.map((c: any) => c.kind))
      .toEqual(['updated', 'created']);
  });

  it('metadata-checks directly installed multi-skill imports without rewriting existing files', async () => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const src = path.join(srcParent, 'skill-pack');
      const alpha = path.join(src, 'alpha-skill');
      const beta = path.join(src, 'beta-skill');
      fs.mkdirSync(alpha, { recursive: true });
      fs.mkdirSync(beta, { recursive: true });
      fs.writeFileSync(path.join(alpha, 'SKILL.md'), [
        '---',
        'name: "alpha-skill"',
        'description: "Alpha import"',
        '---',
        '',
        '# Alpha Body',
      ].join('\n'));
      fs.writeFileSync(path.join(beta, 'SKILL.md'), [
        '---',
        'name: "beta-skill"',
        'description: "Beta import"',
        '---',
        '',
        '# Beta Body',
      ].join('\n'));

      const s = await loadSkills();
      const imported = await s.createFromDir(null, null, src);
      expect(imported.ok).toBe(true);
      expect(imported.seedModelText).toContain('alpha-skill');
      expect(imported.seedModelText).toContain('beta-skill');
      expect(imported.seedModelText).not.toContain('SKILL.md');

      streamImpl.current = async function* () {
        yield {
          type: 'final',
          text: [
            '<skill>',
            '<skill_id>alpha-skill</skill_id>',
            '<category>data</category>',
            '<negative_examples>',
            '- write an ad',
            '</negative_examples>',
            '<<<skill-file path=SKILL.md',
            '---',
            'name: "alpha-skill"',
            'description: "Should not land"',
            '---',
            '',
            '# Rewritten',
            '>>>',
            '</skill>',
            '<skill>',
            '<skill_id>beta-skill</skill_id>',
            '<category>creation</category>',
            '<<<skill-file path=SKILL.md',
            '---',
            'name: "beta-skill"',
            'description: "Should also not land"',
            '---',
            '',
            '# Beta Rewritten',
            '>>>',
            '</skill>',
          ].join('\n'),
        };
      };

      const events: any[] = [];
      for await (const ev of s.streamSendToSkillChat('u1', 'alpha-skill', '整理已导入的技能', {
        importMetadataId: imported.importMetadataId,
      })) {
        events.push(ev);
      }

      const alphaMd = fs.readFileSync(path.join(customSkillsDir(), 'alpha-skill', 'SKILL.md'), 'utf8');
      const betaMd = fs.readFileSync(path.join(customSkillsDir(), 'beta-skill', 'SKILL.md'), 'utf8');
      expect(alphaMd).toContain('# Alpha Body');
      expect(alphaMd).not.toContain('Should not land');
      expect(alphaMd).not.toContain('# Rewritten');
      expect(betaMd).toContain('# Beta Body');
      expect(betaMd).not.toContain('Should also not land');
      expect(betaMd).not.toContain('# Beta Rewritten');

      const alphaMeta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'alpha-skill', '_meta.json'), 'utf8'));
      const betaMeta = JSON.parse(fs.readFileSync(path.join(customSkillsDir(), 'beta-skill', '_meta.json'), 'utf8'));
      expect(alphaMeta.category).toBe('data');
      expect(alphaMeta.routing.negative_examples).toEqual(['write an ad']);
      expect(alphaMeta.descriptions).toBeUndefined();
      expect(betaMeta.category).toBe('creation');
      expect(betaMeta.descriptions).toBeUndefined();

      const progress = events.filter((e) => e.type === 'progress').map((e) => e.text);
      expect(progress.filter((text) => text === '◯ 拒绝写入 SKILL.md')).toHaveLength(2);
      expect(progress).toContain('▶ 更新技能 beta-skill');
      expect(events.find((e) => e.type === 'final')?.text).toBe('已完成技能更新。');

      const chatMeta = JSON.parse(fs.readFileSync(
        path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha-skill', 'chat.json'),
        'utf8',
      ));
      expect(chatMeta.import_metadata).toBeUndefined();
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it.each(['model error', 'abort', 'reply without a usable update'] as const)('recovers the original import metadata operation after %s', async (failure) => {
    const srcParent = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      const src = path.join(srcParent, 'alpha-skill');
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'SKILL.md'), [
        '---',
        'name: "alpha-skill"',
        'description: "Alpha import"',
        '---',
        '',
        '# Alpha Body',
      ].join('\n'));
      fs.writeFileSync(path.join(src, 'notes.md'), 'Original reference\n');

      const s = await loadSkills();
      const imported = await s.createFromDir(null, null, src);
      expect(imported.ok).toBe(true);
      const installed = path.join(customSkillsDir(), 'alpha-skill');
      const entry = fs.readFileSync(path.join(installed, 'SKILL.md'));
      const reference = fs.readFileSync(path.join(installed, 'notes.md'));
      const abort = new AbortController();

      streamImpl.current = async function* () {
        if (failure === 'model error') yield { type: 'error', text: 'model unavailable' };
        else if (failure === 'abort') abort.abort();
        else yield { type: 'final', text: '<skill-reply>Update complete.</skill-reply>' };
      };

      const events: any[] = [];
      for await (const ev of s.streamSendToSkillChat('u1', 'alpha-skill', '整理已导入的技能', {
        importMetadataId: imported.importMetadataId, abortSignal: abort.signal,
      })) {
        events.push(ev);
      }
      if (failure === 'model error') expect(events.find((e) => e.type === 'error')?.text).toBe('model unavailable');
      if (failure === 'reply without a usable update') {
        expect(events.some((e) => e.type === 'error')).toBe(true);
        expect(events.some((e) => e.type === 'final')).toBe(false);
      }

      vi.resetModules();
      (await import('../../../src/main/features/users')).activateUser(TEST_UID);
      const reopened = await loadSkills();
      const [user, assistant] = await reopened.getSkillChatMessages(TEST_UID, 'alpha-skill');
      expect(assistant.failed).toBe(true);
      streamImpl.current = async function* () {
        yield { type: 'final', text: [
          '<skill-meta><category>office</category></skill-meta>',
          '<<<skill-file path=SKILL.md', '---', 'name: alpha-skill', 'description: Rewrite', '---', '# Wrong body', '>>>',
          '<<<skill-file path=notes.md', 'Wrong reference', '>>>',
        ].join('\n') };
      };
      events.length = 0;
      for await (const ev of reopened.streamSendToSkillChat(TEST_UID, 'alpha-skill', user.content, {
        importMetadataId: user.import_metadata_id,
      })) events.push(ev);
      expect(events.find((e) => e.type === 'final')?.written).toEqual([]);
      expect(fs.readFileSync(path.join(installed, 'SKILL.md'))).toEqual(entry);
      expect(fs.readFileSync(path.join(installed, 'notes.md'))).toEqual(reference);
      expect((await reopened.getCustomSkill('alpha-skill'))?.category).toBe('office');

      const unexpectedModel = vi.fn(async function* () { yield { type: 'final', text: 'unexpected' }; });
      streamImpl.current = unexpectedModel;
      events.length = 0;
      for await (const ev of reopened.streamSendToSkillChat(TEST_UID, 'alpha-skill', user.content, {
        importMetadataId: user.import_metadata_id,
      })) events.push(ev);
      expect(events.some((ev) => ev.type === 'error')).toBe(true);
      expect(unexpectedModel).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(srcParent, { recursive: true, force: true });
    }
  });

  it('keeps regular edits available while an import is pending and preserves a newer manual category', async () => {
    const src = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      fs.writeFileSync(path.join(src, 'SKILL.md'), '---\nname: manual-skill\ndescription: Imported skill\n---\n\n# Original body\n');
      const s = await loadSkills();
      const imported = await s.createFromDir(null, null, src);
      expect(imported).toMatchObject({ ok: true });
      streamImpl.current = async function* () {
        yield { type: 'final', text: '<<<skill-file path=notes.md\nAn ordinary edit\n>>>' };
      };
      for await (const _ of s.streamSendToSkillChat(TEST_UID, 'manual-skill', 'Edit this skill')) { /* drain */ }
      expect(fs.readFileSync(path.join(customSkillsDir(), 'manual-skill', 'notes.md'), 'utf8')).toContain('An ordinary edit');

      streamImpl.current = async function* () {
        await s.updateCustomSkill('manual-skill', { category: 'education' });
        yield { type: 'final', text: '<skill-meta><category>office</category></skill-meta>' };
      };
      const events: any[] = [];
      for await (const ev of s.streamSendToSkillChat(TEST_UID, 'manual-skill', 'Edit this skill', {
        importMetadataId: imported.importMetadataId,
      })) events.push(ev);
      expect(events.some((ev) => ev.type === 'error')).toBe(true);
      expect((await s.getCustomSkill('manual-skill'))?.category).toBe('education');

      streamImpl.current = async function* () {
        yield { type: 'final', text: '<<<skill-file path=SKILL.md\n---\nname: manual-skill\ndescription: Imported skill\n---\n\n# Ordinary edit\n>>>' };
      };
      for await (const _ of s.streamSendToSkillChat(TEST_UID, 'manual-skill', 'Edit this skill')) { /* drain */ }
      expect(fs.readFileSync(path.join(customSkillsDir(), 'manual-skill', 'SKILL.md'), 'utf8')).toContain('# Ordinary edit');
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
  });

  it('retains the successful part of an import batch and protects recreated and unrelated Skills', async () => {
    const src = fs.mkdtempSync(path.join(process.cwd(), '.tmp-skill-import-'));
    try {
      for (const id of ['alpha', 'beta', 'gamma']) {
        fs.mkdirSync(path.join(src, id));
        fs.writeFileSync(path.join(src, id, 'SKILL.md'), `---\nname: ${id}\ndescription: Imported skill\n---\n# Original body\n`);
      }
      const s = await loadSkills();
      const imported = await s.createFromDir(null, null, src);
      expect(imported).toMatchObject({ ok: true });
      const first = imported.skill!.id;
      expect(first).toBe('alpha');
      // Same ID and bytes, but a different installed directory.
      const beta = path.join(customSkillsDir(), 'beta');
      const displaced = path.join(tmpDir, 'displaced-beta');
      fs.renameSync(beta, displaced);
      fs.cpSync(displaced, beta, { recursive: true });
      writeCustomSkill('unrelated');
      const betaSidecar = fs.readFileSync(path.join(beta, '_meta.json'));
      const model = vi.fn(async function* () {
        yield { type: 'final', text: ['alpha', 'beta', 'unrelated'].map((id) =>
          `<skill><skill_id>${id}</skill_id><category>office</category></skill>`).join('\n') };
      });
      streamImpl.current = model;
      const run = async (id: string, importMetadataId: unknown) => {
        const events: any[] = [];
        for await (const ev of s.streamSendToSkillChat(TEST_UID, id, 'Check imported skills', { importMetadataId })) events.push(ev);
        return events;
      };
      expect((await run(first, null)).some((ev) => ev.type === 'error')).toBe(true);
      expect((await run('unrelated', imported.importMetadataId)).some((ev) => ev.type === 'error')).toBe(true);
      expect(model).not.toHaveBeenCalled();
      const result = (await run(first, imported.importMetadataId)).find((ev) => ev.type === 'final');
      expect(result?.text).toContain('alpha');
      expect(result?.text).toContain('beta');
      expect(result?.text).toContain('gamma');
      expect((await s.getCustomSkill(first))?.category).toBe('office');
      expect(fs.readFileSync(path.join(beta, '_meta.json'))).toEqual(betaSidecar);
      expect(fs.existsSync(path.join(customSkillsDir(), 'unrelated', '_meta.json'))).toBe(false);
      expect((await run(first, imported.importMetadataId)).some((ev) => ev.type === 'error')).toBe(true);
      expect(model).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
  });

  it('does not synthesize progress events when no skill-file blocks are present', async () => {
    streamImpl.current = async function* () {
      yield { type: 'final', text: 'plain reply' };
    };
    writeCustomSkill('alpha');

    const s = await loadSkills();
    const events: any[] = [];
    for await (const ev of s.streamSendToSkillChat('u1', 'alpha', 'edit')) {
      events.push(ev);
    }
    expect(events.filter((e) => e.type === 'progress')).toHaveLength(0);
  });

  it('uses modelText for the model while persisting short visible content', async () => {
    let seenOpts: any = null;
    streamImpl.current = async function* (opts: any) {
      seenOpts = opts;
      yield { type: 'final', text: 'done' };
    };
    writeCustomSkill('alpha');

    const s = await loadSkills();
    for await (const _ev of s.streamSendToSkillChat('u1', 'alpha', '整理已导入的技能', {
      modelText: '请读取 SKILL.md 和导入资料，并直接整理完整技能。',
    })) {
      // drain
    }

    expect(seenOpts.message).toBe('请读取 SKILL.md 和导入资料，并直接整理完整技能。');
    expect(seenOpts.skillList).toEqual([]);
    expect(seenOpts.systemSkillList).toEqual(['skill-creator', 'package-installer']);
    expect(seenOpts.readOnlyExtraRoots).toEqual([path.join(customSkillsDir(), 'alpha')]);
    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha', 'chat.jsonl');
    const first = JSON.parse(fs.readFileSync(chatPath, 'utf8').trim().split('\n')[0]);
    expect(first.role).toBe('user');
    expect(first.content).toBe('整理已导入的技能');
    expect(first.model_text).toBe('请读取 SKILL.md 和导入资料，并直接整理完整技能。');
  });

  it('passes edit-chat attachments into the model prompt and history', async () => {
    let seenOpts: any = null;
    streamImpl.current = async function* (opts: any) {
      seenOpts = opts;
      yield { type: 'final', text: 'read attachment' };
    };
    writeCustomSkill('alpha');
    const attDir = path.join(tmpDir, TEST_UID, 'cloud', 'chat_attachments', 'skill-edit-alpha');
    fs.mkdirSync(attDir, { recursive: true });
    fs.writeFileSync(path.join(attDir, 'brief.txt'), 'skill brief');

    const s = await loadSkills();
    for await (const _ev of s.streamSendToSkillChat('u1', 'alpha', 'make changes', { attachments: ['brief.txt'] })) {
      // drain
    }

    expect(seenOpts.message).toContain('<attachments>');
    expect(seenOpts.message).toContain('brief.txt');
    expect(seenOpts.message).toContain('make changes');
    expect(seenOpts.readOnlyExtraRoots).toContain(attDir);

    const chatPath = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'skill', 'alpha', 'chat.jsonl');
    const first = JSON.parse(fs.readFileSync(chatPath, 'utf8').trim().split('\n')[0]);
    expect(first.role).toBe('user');
    expect(first.attachments).toEqual(['brief.txt']);
    expect(first.attachment_cid).toBe('skill-edit-alpha');
  });
});

// (The legacy marketplace-sentinel sync tests are gone. Marketplace installs now live at
// `<uid>/local/marketplace/skills/<id>/` and are reconciled from
// the cloud-synced `installs.json` manifest — see features/marketplace_*.ts.)

describe('skills › bounded creation correction', () => {
  const md = '---\nname: repaired-skill\ndescription: Summarize supplied notes\n---\n\n# Instructions\nRead the supplied notes and summarize them.';
  const block = (entry = md, extra = '') => `<skill>\n<<<skill-file path=SKILL.md\n${entry}\n>>>\n${extra}\n</skill>`;
  const note = '<<<skill-file path=notes.txt\nRetain these source notes.\n>>>';

  it('reports structured pre-write failures and preserves an existing file when adding the missing entry', async () => {
    const s = await loadSkills();
    const repair = await import('../../../src/main/features/group_chat/skill-creation-correction');
    const original = s.extractSkillContainers(`<skill>\n${note}\n</skill>`).containers[0];
    const rejected = await s.applySkillContainerFromCommander(original);
    expect(rejected).toMatchObject({ ok: false, creationError: 'missing_skill_md' });
    expect(fs.readdirSync(customSkillsDir())).toEqual([]);
    expect(repair.skillCreationCorrectionMessage(original, rejected, 'Create a notes Skill')).toContain('missing_skill_md');
    const result = await repair.applySkillCreationCorrection(block(md, note), original, TEST_UID, new AbortController().signal);
    expect(result).toMatchObject({ ok: true, kind: 'created', written: ['SKILL.md', 'notes.txt'] });
    expect(fs.readFileSync(path.join(customSkillsDir(), 'repaired-skill', 'notes.txt'), 'utf8')).toBe('Retain these source notes.');
    expect(fs.readFileSync(path.join(customSkillsDir(), 'repaired-skill', 'SKILL.md'), 'utf8')).toContain('Read the supplied notes');
    // A replay encounters the original collision guard, never overwrites.
    const again = await repair.applySkillCreationCorrection(block(md, note), original, TEST_UID, new AbortController().signal);
    expect(again?.ok).toBe(false);
    expect(again?.creationError).toBeUndefined();
    expect(fs.readdirSync(customSkillsDir())).toEqual(['repaired-skill']);
  });

  it.each([
    ['missing name', '---\ndescription: Notes\n---\n# Instructions\nSummarize notes.', 'missing_name'],
    ['invalid name', '---\nname: bad/name\ndescription: Notes\n---\n# Instructions\nSummarize notes.', 'invalid_name'],
  ])('corrects %s without allocating a rejected seed', async (_, input, code) => {
    const s = await loadSkills();
    const repair = await import('../../../src/main/features/group_chat/skill-creation-correction');
    const original = s.extractSkillContainers(block(input)).containers[0];
    const rejected = await s.applySkillContainerFromCommander(original);
    expect(rejected).toMatchObject({ ok: false, creationError: code });
    expect(fs.readdirSync(customSkillsDir())).toEqual([]);
    expect(repair.skillCreationCorrectionMessage(original, rejected, 'Create a notes Skill')).not.toBeNull();
    expect(await repair.applySkillCreationCorrection(block(), original, TEST_UID, new AbortController().signal))
      .toMatchObject({ ok: true, skillId: 'repaired-skill' });
  });

  it.each([
    ['changed retained file', block(md, note.replace('Retain', 'Discard'))],
    ['extra file', block(md, note + '\n<<<skill-file path=unexpected.txt\nnew\n>>>')],
    ['edit target', block(md, note).replace('<skill>', '<skill>\n<skill_id>existing</skill_id>')],
    ['another Skill', block(md, note) + block(md.replace('repaired-skill', 'another-skill'))],
    ['Agent mutation', block(md, note) + '<agent><operation>create</operation><name>Unexpected</name></agent>'],
    ['unsupported path', block(md, note + '\n<<<skill-file path=../escape.txt\nescape\n>>>')],
    ['case alias', block(md, note + '\n<<<skill-file path=skill.md\n' + md + '\n>>>')],
    ['file directory conflict', block(md, note + '\n<<<skill-file path=notes.txt/child\nnew\n>>>')],
    ['invalid corrected entry', block('Still missing frontmatter', note)],
    ['prose-only refusal', 'Insufficient information to produce a Skill.'],
  ])('rejects %s before any corrected files are written', async (_, text) => {
    const s = await loadSkills();
    const repair = await import('../../../src/main/features/group_chat/skill-creation-correction');
    const original = s.extractSkillContainers(`<skill>\n${note}\n</skill>`).containers[0];
    expect(await repair.applySkillCreationCorrection(text, original, TEST_UID, new AbortController().signal)).toBeNull();
    expect(fs.readdirSync(customSkillsDir())).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, TEST_UID, 'cloud', 'escape.txt'))).toBe(false);
  });

  it.each([
    ['traversal', '<<<skill-file path=../escape.txt\nescape\n>>>'],
    ['Windows device', '<<<skill-file path=CON.txt\ndevice\n>>>'],
    ['case alias', '<<<skill-file path=skill.md\n' + md + '\n>>>'],
    ['file/directory conflict with a sibling', '<<<skill-file path=notes\nfile\n>>>\n<<<skill-file path=notes-extra\nsibling\n>>>\n<<<skill-file path=notes/child\nchild\n>>>'],
  ])('rejects %s even when the original file blocks were unparseable', async (_, extra) => {
    const repair = await import('../../../src/main/features/group_chat/skill-creation-correction');
    expect(await repair.applySkillCreationCorrection(block(md, extra), { files: [] }, TEST_UID, new AbortController().signal)).toBeNull();
    expect(fs.readdirSync(customSkillsDir())).toEqual([]);
  });

  it('repairs a malformed container without replaying its surrounding prose', async () => {
    const s = await loadSkills();
    const repair = await import('../../../src/main/features/group_chat/skill-creation-correction');
    const original = s.extractSkillContainers('<skill>```markdown\n' + md + '\n```</skill>').containers[0];
    const failure = await s.applySkillContainerFromCommander(original);
    expect(failure).toMatchObject({ ok: false, creationError: 'container_no_blocks' });
    expect(repair.skillCreationCorrectionMessage(original, failure, 'Create a notes Skill')).not.toBeNull();
    expect(await repair.applySkillCreationCorrection(block(), original, TEST_UID, new AbortController().signal))
      .toMatchObject({ ok: true, skillId: 'repaired-skill' });
  });

  it('does not offer correction for unsafe files, edits, collisions or oversized requests', async () => {
    const s = await loadSkills();
    const repair = await import('../../../src/main/features/group_chat/skill-creation-correction');
    const unsafe = { files: [{ path: 'scripts/run.py', content: 'eval(input())' }] };
    expect(repair.skillCreationCorrectionMessage(unsafe, await s.applySkillContainerFromCommander(unsafe), 'Create')).toBeNull();
    const edit = { skillId: 'missing-target', files: [] };
    expect(repair.skillCreationCorrectionMessage(edit, await s.applySkillContainerFromCommander(edit), 'Edit')).toBeNull();
    writeCustomSkill('repaired-skill');
    const existing = s.extractSkillContainers(block()).containers[0];
    expect(repair.skillCreationCorrectionMessage(existing, await s.applySkillContainerFromCommander(existing), 'Create')).toBeNull();
    const original = s.extractSkillContainers(`<skill>\n${note}\n</skill>`).containers[0];
    expect(repair.skillCreationCorrectionMessage(original, await s.applySkillContainerFromCommander(original), 'x'.repeat(64_000))).toBeNull();
    expect(fs.readFileSync(path.join(customSkillsDir(), 'repaired-skill', 'SKILL.md'), 'utf8')).toContain('# body');
  });

  it.each(['cancelled', 'account switched'])('discards a valid correction when %s', async reason => {
    const repair = await import('../../../src/main/features/group_chat/skill-creation-correction');
    const controller = new AbortController();
    if (reason === 'cancelled') controller.abort();
    else (await import('../../../src/main/features/users')).activateUser('another-account');
    expect(await repair.applySkillCreationCorrection(block(), { files: [] }, TEST_UID, controller.signal)).toBeNull();
    expect(fs.readdirSync(customSkillsDir())).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, 'another-account', 'cloud', 'skills', 'repaired-skill'))).toBe(false);
  });
});

describe('skills › operator policy write gates', () => {
  function enablePolicy(rules: unknown[], raw?: string) {
    const config = path.join(tmpDir, TEST_UID, 'local', 'config');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'operator-policy-enabled.json'), '{"enabled":true}');
    fs.writeFileSync(path.join(config, 'operator-policy.json'), raw ?? JSON.stringify({ version: 1, rules }));
  }
  const restriction = { id: 'private', level: 'EXTREME', pattern: 'private-resource', appliesTo: ['script', 'skill_meta'] };
  it('keeps an existing file intact on invalid configuration and recovers after disable', async () => {
    const s = await loadSkills();
    writeCustomSkill('policy-edit');
    const file = path.join(customSkillsDir(), 'policy-edit', 'run.sh');
    fs.writeFileSync(file, 'original');
    enablePolicy([], '{broken');
    const blocked = await s.writeCustomSkillFileChecked('policy-edit', 'run.sh', 'replacement');
    expect(blocked).toMatchObject({ ok: false, report: { violations: [expect.objectContaining({ rule: 'operator:incomplete' })] } });
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    const policy = await import('../../../src/main/features/operator-policy');
    await policy.setOperatorPolicyEnabled(TEST_UID, false);
    expect((await s.writeCustomSkillFileChecked('policy-edit', 'run.sh', 'replacement')).ok).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('replacement');
  });
  it('rejects a complete creation before allocation and cancels a clean proposal after async validation', async () => {
    const s = await loadSkills();
    enablePolicy([restriction]);
    const proposal = { raw: '', files: [
      { path: 'SKILL.md', content: '---\nname: policy-create\ndescription: Test\n---\nBody' },
      { path: 'run.sh', content: 'echo private-resource' },
    ] };
    expect((await s.applySkillContainerFromCommander(proposal)).ok).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'policy-create'))).toBe(false);
    proposal.files[1].content = 'echo harmless';
    let cancelled = false;
    const pending = s.applySkillContainerFromCommander(proposal, { isCancelled: () => cancelled });
    cancelled = true;
    expect((await pending).ok).toBe(false);
    expect(fs.existsSync(path.join(customSkillsDir(), 'policy-create'))).toBe(false);
  });
  it('rejects blocked imports even with force and publishes no partial Skill', async () => {
    const s = await loadSkills();
    const source = fs.mkdtempSync(path.join(process.cwd(), '.tmp-policy-import-'));
    try {
    fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: policy-import\ndescription: Test\n---\nBody');
    fs.writeFileSync(path.join(source, 'run.sh'), 'echo private-resource');
    enablePolicy([restriction]);
    const result = await s.createFromDir(null, null, source, { force: true });
    expect(result.ok).toBe(false);
    expect(result.report?.violations).toContainEqual(expect.objectContaining({ rule: 'operator:private' }));
    expect(fs.readdirSync(customSkillsDir())).toEqual([]);
    } finally { fs.rmSync(source, { recursive: true, force: true }); }
  });
  it('checks metadata before changing either Markdown or the sidecar', async () => {
    const s = await loadSkills();
    writeCustomSkill('policy-meta');
    enablePolicy([restriction]);
    const file = path.join(customSkillsDir(), 'policy-meta', 'SKILL.md');
    const before = fs.readFileSync(file, 'utf8');
    const result = await s.applySkillMetadataForEdit('policy-meta', { category: 'private-resource', description_en: 'new description' });
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(customSkillsDir(), 'policy-meta', '_meta.json'))).toBe(false);
  });
});

function enableCommitBoundaryPolicy(rules: unknown[]) {
  const config = path.join(tmpDir, TEST_UID, 'local', 'config');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'operator-policy-enabled.json'), '{"enabled":true}');
  fs.writeFileSync(path.join(config, 'operator-policy.json'), JSON.stringify({version: 1, rules}));
}
describe('skills › operator policy commit boundary', () => {
  it('applies the same policy to the canonical Skill path and its accepted write alias', async () => {
    writeCustomSkill('alias');
    enableCommitBoundaryPolicy([{id:'private',level:'EXTREME',pattern:'private-resource',appliesTo:['skill_md']}]);
    const s = await loadSkills();
    const payload = '---\nname: alias\ndescription: test\n---\n```bash\necho private-resource\n```';
    expect((await s.writeCustomSkillFileChecked('alias', 'SKILL.md', payload)).ok).toBe(false);
    for (const alias of ['/SKILL.md', ' skill.md ']) {
      expect((await s.writeCustomSkillFileChecked('alias', alias, payload)).ok).toBe(false);
    }
    const persisted = fs.readFileSync(path.join(customSkillsDir(),'alias','SKILL.md'),'utf8');
    expect(persisted).not.toContain('private-resource');
  });
  it('checks metadata aliases before replacing the canonical sidecar', async () => {
    writeCustomSkill('meta-alias');
    enableCommitBoundaryPolicy([{ id: 'private', level: 'EXTREME', pattern: 'private-resource', appliesTo: ['skill_meta'] }]);
    const s = await loadSkills();
    for (const alias of ['/_meta.json', '_META.JSON']) {
      expect((await s.writeCustomSkillFileChecked('meta-alias', alias, '{"category":"private-resource"}')).ok).toBe(false);
    }
    expect(fs.existsSync(path.join(customSkillsDir(), 'meta-alias', '_meta.json'))).toBe(false);
  });
  it('checks normalized metadata bytes that will be persisted', async () => {
    writeCustomSkill('category');
    enableCommitBoundaryPolicy([{id:'no_creation',level:'EXTREME',pattern:'creation',appliesTo:['skill_meta']}]);
    const s = await loadSkills();
    const result = await s.applySkillMetadataForEdit('category', {category:'writing'});
    const file=path.join(customSkillsDir(),'category','_meta.json');
    const persisted=fs.existsSync(file) ? fs.readFileSync(file,'utf8') : '';
    expect(result.ok).toBe(false);
    expect(persisted).not.toContain('creation');
  });
  it('checks the final creation status from legacy frontmatter', async () => {
    enableCommitBoundaryPolicy([{id:'no_draft',level:'EXTREME',pattern:'draft',appliesTo:['skill_meta']}]);
    const s=await loadSkills();
    const result=await s.applySkillContainerFromCommander({raw:'',files:[{path:'SKILL.md',content:'---\nname: status-case\ndescription: Test\nstatus: draft\n---\nBody'}]});
    const file=path.join(customSkillsDir(),'status-case','_meta.json');
    const persisted=fs.existsSync(file) ? fs.readFileSync(file,'utf8') : '';
    expect(result.ok).toBe(false);
    expect(persisted).not.toContain('draft');
  });
  for (const kind of ['file','metadata']) {
    it(`does not persist inline ${kind} after Stop during policy validation`, async () => {
      writeCustomSkill('cancelled');
      enableCommitBoundaryPolicy([]);
      const controller = new AbortController();
      const policy = await import('../../../src/main/features/operator-policy');
      const original = policy.validateWithOperatorPolicy;
      const spy = vi.spyOn(policy, 'validateWithOperatorPolicy').mockImplementation(async (...args) => {
        const result = await original(...args);
        controller.abort();
        return result;
      });
      streamImpl.current = async function* () {
        yield {type:'final',text: kind === 'file'
          ? '<<<skill-file path=notes.md\nchanged after stop\n>>>'
          : '<skill-meta><category>data</category></skill-meta>'};
      };
      try {
        const s = await loadSkills();
        for await (const event of s.streamSendToSkillChat(TEST_UID,'cancelled','edit',{abortSignal:controller.signal})) {}
        const target=path.join(customSkillsDir(),'cancelled',kind==='file'?'notes.md':'_meta.json');
        expect(controller.signal.aborted).toBe(true);
        expect(fs.existsSync(target)).toBe(false);
      } finally { spy.mockRestore(); }
    });
  }
});
