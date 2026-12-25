import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import mutableFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import AdmZip from 'adm-zip';

import { makeMinimalPdf } from '../../fixtures/make-minimal-pdf';
import { makeMinimalDocx } from '../../fixtures/make-minimal-docx';
import { makeMinimalXlsx, makeMinimalPptx } from '../../fixtures/make-minimal-office';

const UID = 'u-attach-001';
const CID = 'conv-123';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6nKsAAAAASUVORK5CYII=',
  'base64',
);
const MP4_FTYP = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');

let tmpDir: string;
let prevWs: string | undefined;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-chatattach-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.useRealTimers();
  if (prevWs === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function attDir(): string {
  return path.join(tmpDir, UID, 'cloud', 'chat_attachments', CID);
}

function cloudAttDir(cid: string): string {
  return path.join(tmpDir, UID, 'cloud', 'chat_attachments', cid);
}

function draftAttDir(cid: string): string {
  return path.join(tmpDir, UID, 'local', 'chat_attachment_drafts', cid);
}

describe('cleanup attachment draft protection', () => {
  it('keeps an unsent attachment across restart and admits only fully committed files', async () => {
    const m = await loadMod();
    fs.mkdirSync(attDir(), { recursive: true });
    fs.writeFileSync(path.join(attDir(), 'draft.txt'), 'unsent');
    const chats = path.join(tmpDir, UID, 'cloud', 'chats');
    fs.mkdirSync(chats, { recursive: true });
    fs.writeFileSync(path.join(chats, `${CID}.jsonl`), JSON.stringify({ attachments: ['different.txt'] }) + '\n');
    expect(await m.hasPendingAttachmentsForCleanup(UID, CID)).toBe(true);
    fs.appendFileSync(path.join(chats, `${CID}.jsonl`), JSON.stringify({ attachments: ['draft.txt'] }) + '\n');
    expect(await m.hasPendingAttachmentsForCleanup(UID, CID)).toBe(false);
  });
  it('retains unknown large histories without reading them and accepts generated media references', async () => {
    const m = await loadMod();
    fs.mkdirSync(attDir(), { recursive: true });
    fs.writeFileSync(path.join(attDir(), 'result.png'), PNG_1X1);
    const chats = path.join(tmpDir, UID, 'cloud', 'chats');
    fs.mkdirSync(chats, { recursive: true });
    const history = path.join(chats, `${CID}.jsonl`);
    fs.writeFileSync(history, JSON.stringify({ text: `![result](chat-media://cid/${CID}/result.png)` }) + '\n');
    expect(await m.hasPendingAttachmentsForCleanup(UID, CID)).toBe(false);
    fs.writeFileSync(history, ' '.repeat(4 * 1024 * 1024 + 1));
    expect(await m.hasPendingAttachmentsForCleanup(UID, CID)).toBe(true);
  });
});

async function loadMod() {
  return import('../../../src/main/features/chat_attachments');
}

it('keeps a sent attachment out of the composer when a local task is reopened', async () => {
  const attachments = await loadMod();
  await attachments.uploadAttachment(UID, CID, 'sent.png', PNG_1X1);
  await attachments.uploadAttachment(UID, CID, 'draft.txt', Buffer.from('Still editing'));
  const chats = path.join(tmpDir, UID, 'cloud', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  fs.writeFileSync(path.join(chats, `${CID}.jsonl`), JSON.stringify({
    from: 'user', attachments: ['sent.png'],
  }) + '\n');

  expect((await attachments.readComposerAttachmentInventory(UID, CID)).items.map(item => item.name))
    .toEqual(['draft.txt']);
  expect(attachments.resolveAttachmentAbsPath(UID, CID, 'sent.png')).toMatchObject({ ok: true });
  const selectedAgain = await attachments.uploadAttachment(UID, CID, 'sent.png', PNG_1X1);
  expect(selectedAgain).toMatchObject({ ok: true });
  expect(selectedAgain.ok && selectedAgain.info.name).not.toBe('sent.png');
});

describe('historical attachment identity', () => {
  it.each(['upload', 'import', 'adopt'] as const)('preserves the old reference when %s adds a replacement at its former name', async action => {
    const m = await loadMod();
    const name = 'report.txt';
    const original = await m.uploadAttachment(UID, CID, name, Buffer.from('historical report'));
    expect(original).toMatchObject({ ok: true, info: { name } });
    const history = path.join(tmpDir, UID, 'cloud', 'chats', `${CID}.jsonl`);
    fs.mkdirSync(path.dirname(history), { recursive: true });
    fs.writeFileSync(history, JSON.stringify({ from: 'user', attachments: [name] }) + '\n');
    fs.unlinkSync(path.join(attDir(), name));
    if (action === 'adopt') {
      await m.uploadAttachment(UID, 'main_chat', name, Buffer.from('replacement report'));
      expect(await m.adoptDraftAttachments(UID, 'main_chat', CID)).toMatchObject({ ok: true, count: 1 });
    } else if (action === 'import') {
      const source = path.join(tmpDir, name);
      fs.writeFileSync(source, 'replacement report');
      expect(await m.importAttachmentFromPath(UID, CID, source)).toMatchObject({ ok: true });
    } else {
      expect(await m.uploadAttachment(UID, CID, name, Buffer.from('replacement report'))).toMatchObject({ ok: true });
    }
    expect(m.resolveAttachmentAbsPath(UID, CID, name)).toMatchObject({ ok: false, code: 'not_found' });
    const pending = m.listPendingAttachments(UID, CID);
    expect(pending).toHaveLength(1);
    expect(pending[0].name).not.toBe(name);
    expect(fs.readFileSync(path.join(attDir(), pending[0].name), 'utf8')).toBe('replacement report');
    expect(await m.uploadAttachment(UID, 'other-task', name, Buffer.from('independent report')))
      .toMatchObject({ ok: true, info: { name } });
  });

  it('reserves a missing filename referenced by an existing quote in its source task', async () => {
    const m = await loadMod();
    const name = 'quoted.txt';
    const history = path.join(tmpDir, UID, 'cloud', 'chats', `${CID}.jsonl`);
    fs.mkdirSync(path.dirname(history), { recursive: true });
    fs.writeFileSync(history, JSON.stringify({ references: [
      { source_cid: CID, attachments: [{ name }] },
      { source_cid: 'another-task', attachments: [{ name: 'unrelated.txt' }] },
    ] }) + '\n');
    expect(await m.uploadAttachment(UID, CID, name, Buffer.from('new content'))).toMatchObject({ ok: true });
    expect(m.resolveAttachmentAbsPath(UID, CID, name)).toMatchObject({ ok: false, code: 'not_found' });
    expect(await m.uploadAttachment(UID, CID, 'unrelated.txt', Buffer.from('independent content')))
      .toMatchObject({ ok: true, info: { name: 'unrelated.txt' } });
  });
});

describe('attachment inventory status', () => {
  it('distinguishes a missing directory, a temporary read failure and a partial inventory', async () => {
    const m = await loadMod();
    expect(m.readAttachmentInventory(UID, CID)).toEqual({ items: [] });
    await m.uploadAttachment(UID, CID, 'readable.txt', Buffer.from('first file'));
    await m.uploadAttachment(UID, CID, 'busy.txt', Buffer.from('second file'));
    const directoryRead = mutableFs.readdirSync;
    const failDirectory = vi.spyOn(mutableFs, 'readdirSync').mockImplementation(((target, ...args) => {
      if (target === attDir()) throw Object.assign(new Error('Temporary directory failure'), { code: 'EIO' });
      return Reflect.apply(directoryRead, mutableFs, [target, ...args]);
    }) as typeof fs.readdirSync);
    syncBuiltinESMExports();
    expect(m.readAttachmentInventory(UID, CID)).toEqual({ items: [], readIncomplete: true });
    expect(await m.readComposerAttachmentInventory(UID, CID)).toEqual({ items: [], readIncomplete: true });
    failDirectory.mockRestore();

    const stat = mutableFs.statSync;
    vi.spyOn(mutableFs, 'statSync').mockImplementation(((target, ...args) => {
      if (target === path.join(attDir(), 'busy.txt')) throw Object.assign(new Error('Temporary file failure'), { code: 'EIO' });
      return Reflect.apply(stat, mutableFs, [target, ...args]);
    }) as typeof fs.statSync);
    syncBuiltinESMExports();
    expect(m.readAttachmentInventory(UID, CID)).toMatchObject({ items: [{ name: 'readable.txt' }], readIncomplete: true });
  });
});

async function makePng(color = 0xAACCEEFF): Promise<Buffer> {
  const { Jimp } = await import('jimp' as any);
  const img: any = new Jimp({ width: 200, height: 200, color });
  return await img.getBuffer('image/png');
}

describe('chat_attachments › legacy spreadsheet input', () => {
  it('uploads XLS unchanged, exposes it to the model, and lazily reads both sheets', async () => {
    const bytes = fs.readFileSync(path.join(__dirname, '../../fixtures/xls/inventory.xls'));
    const m = await loadMod();
    expect(await m.uploadAttachment(UID, CID, 'inventory.XLS', bytes)).toMatchObject({ ok: true, info: { kind: 'spreadsheet' } });
    const manifest = await m.buildAttachmentManifest(UID, CID, ['inventory.XLS']);
    expect(manifest.manifest).toContain('kind="spreadsheet"');
    expect(manifest.manifest).not.toContain('model_readable="false"');
    const indexer = await import('../../../src/main/features/file_indexer');
    const file = path.join(attDir(), 'inventory.XLS');
    expect(indexer.getCachedMeta(UID, file)).toBeNull();
    await indexer.statFile(UID, file);
    const result = await indexer.readRange(UID, file);
    expect(result.content).toContain('冷却泵');
    expect(result.content).toContain('Inventory sentinel 8384');
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect((await indexer.readRange(UID, file)).content).toBe(result.content);
  });
});

describe('chat_attachments › common text inputs', () => {
  it.each(['csv', 'tsv', 'html', 'xml', 'jsonl', 'ndjson', 'toml', 'py', 'js', 'css', 'rst', 'tex', 'srt', 'vtt'])(
    'imports and reads %s as literal UTF-8 without modifying the source', async (ext) => {
      const m = await loadMod();
      const name = `input.${ext}`;
      const text = '<b>中文 & literal</b>\n001,"a,b",0\n';
      const source = path.join(tmpDir, name);
      fs.writeFileSync(source, text);
      expect(await m.importAttachmentFromPath(UID, CID, source)).toMatchObject({ ok: true, info: { kind: 'text' } });
      const indexer = await import('../../../src/main/features/file_indexer');
      expect((await indexer.readRange(UID, path.join(attDir(), name))).content).toBe(text);
      expect(fs.readFileSync(source, 'utf8')).toBe(text);
      expect(m.resolveAttachmentAbsPath(UID, CID, name).ok).toBe(true);
    },
  );
  it('stores a binary file disguised as a text format byte for byte so the reader can report it', async () => {
    const m = await loadMod();
    const bytes = Buffer.from([0xff, 0xfe, 0]);
    expect(await m.uploadAttachment(UID, CID, 'input.jsonl', bytes)).toMatchObject({ ok: true, info: { name: 'input.jsonl', kind: 'text' } });
    expect(fs.readFileSync(path.join(attDir(), 'input.jsonl'))).toEqual(bytes);
  });
});

describe('chat_attachments › diagnostic privacy', () => {
  async function captureDiagnostics(): Promise<unknown[][]> {
    const logger = await import('../../../src/main/logger');
    const original = logger.createLogger;
    const records: unknown[][] = [];
    vi.spyOn(logger, 'createLogger').mockImplementation((scope) => {
      if (scope !== 'chat_attachments') return original(scope);
      const capture = (message: string, ...args: unknown[]) => {
        records.push([message, ...args].map((value) => logger.redact(value)));
      };
      return { info: capture, warn: capture, error: capture, debug: capture };
    });
    return records;
  }

  it('keeps upload, import and duplicate filenames out of diagnostics while preserving files', async () => {
    const records = await captureDiagnostics();
    const m = await loadMod();
    const uploadedName = 'Confidential merger notes.txt';
    const importedName = 'Private diligence report.md';
    const source = path.join(tmpDir, importedName);
    fs.writeFileSync(source, 'imported source');
    expect(await m.uploadAttachment(UID, CID, uploadedName, Buffer.from('uploaded source')))
      .toMatchObject({ ok: true, info: { name: uploadedName } });
    expect(await m.uploadAttachment(UID, CID, 'copy.txt', Buffer.from('uploaded source')))
      .toMatchObject({ ok: true, reused: true, info: { name: uploadedName } });
    expect(await m.importAttachmentFromPath(UID, CID, source))
      .toMatchObject({ ok: true, info: { name: importedName } });
    expect(await m.importAttachmentFromPath(UID, CID, source))
      .toMatchObject({ ok: true, reused: true, info: { name: importedName } });
    expect(fs.readFileSync(path.join(attDir(), uploadedName), 'utf8')).toBe('uploaded source');
    expect(fs.readFileSync(path.join(attDir(), importedName), 'utf8')).toBe('imported source');
    expect(fs.readFileSync(source, 'utf8')).toBe('imported source');
    expect(records).toHaveLength(4);
    for (const privateValue of [uploadedName, importedName, UID, CID, tmpDir]) {
      expect(JSON.stringify(records)).not.toContain(privateValue);
    }
  });

  it('keeps metadata and cache failure diagnostics private while leaving attachments usable', async () => {
    const records = await captureDiagnostics();
    const indexer = await import('../../../src/main/features/file_indexer');
    const privateError = 'Confidential contract excerpt';
    vi.spyOn(indexer, 'statFile').mockRejectedValue(new Error(privateError));
    vi.spyOn(indexer, 'invalidateFileCache').mockImplementation(() => { throw new Error(privateError); });
    const m = await loadMod();
    const name = 'Private contract.txt';
    expect((await m.uploadAttachment(UID, CID, name, Buffer.from('retained bytes'))).ok).toBe(true);
    records.length = 0;
    const manifest = await m.buildAttachmentManifest(UID, CID, [name]);
    expect(manifest.skipped).toEqual([]);
    expect(manifest.manifest).toContain(name);
    expect(manifest.manifest).not.toContain('total_chars=');
    await recordSentAttachments([name]);
    expect(await m.buildConversationAttachmentIndex(UID, CID)).toContain(name);
    expect(fs.readFileSync(path.join(attDir(), name), 'utf8')).toBe('retained bytes');
    expect(m.deleteAttachment(UID, CID, name)).toEqual({ ok: true });
    expect(m.listAttachments(UID, CID)).toEqual([]);
    expect(records).toHaveLength(3);
    for (const privateValue of [name, privateError, UID, CID, tmpDir]) {
      expect(JSON.stringify(records)).not.toContain(privateValue);
    }
  });
});

describe('chat_attachments › uploadAttachment', () => {
  it('accepts and stores a text file without any sibling cache', async () => {
    const m = await loadMod();
    const r = await m.uploadAttachment(UID, CID, 'hello.txt', Buffer.from('hi there', 'utf8'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info.name).toBe('hello.txt');
    expect(r.info.kind).toBe('text');
    expect(fs.existsSync(path.join(attDir(), 'hello.txt'))).toBe(true);
    const siblings = fs.readdirSync(attDir()).filter((n) => n.startsWith('.') && n !== '.selected-attachments.json');
    expect(siblings).toEqual([]);
  });

  it('stores commander draft attachments in local-only storage', async () => {
    const m = await loadMod();
    const r = await m.uploadAttachment(UID, 'main_chat', 'draft.txt', Buffer.from('hi', 'utf8'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(fs.existsSync(path.join(draftAttDir('main_chat'), 'draft.txt'))).toBe(true);
    expect(fs.existsSync(path.join(cloudAttDir('main_chat'), 'draft.txt'))).toBe(false);
    expect(m.listPendingAttachments(UID, 'main_chat').map((i) => i.name)).toEqual(['draft.txt']);
  });

  it('does not charge displaced pending files against the edited message limit', async () => {
    const m = await loadMod();
    const previous = ['draft.txt'];
    expect(await m.uploadAttachment(UID, CID, previous[0], Buffer.from('draft'))).toMatchObject({ ok: true });
    for (let i = 0; i < m.MAX_PENDING_ATTACHMENTS_PER_MESSAGE; i++) {
      expect(await m.uploadAttachment(UID, CID, 'queued-' + i + '.txt', Buffer.from(String(i)), previous))
        .toMatchObject({ ok: true });
    }
    expect(await m.uploadAttachment(UID, CID, 'extra.txt', Buffer.from('extra'), previous))
      .toMatchObject({ ok: false, error_code: 'too_many_attachments' });
    expect(fs.readFileSync(path.join(attDir(), previous[0]), 'utf8')).toBe('draft');
  });

  it('caps distinct pending attachments per message and still reuses duplicates', async () => {
    const m = await loadMod();
    for (let i = 0; i < m.MAX_PENDING_ATTACHMENTS_PER_MESSAGE; i++) {
      const uploaded = await m.uploadAttachment(
        UID,
        CID,
        `file-${i}.txt`,
        Buffer.from(`body-${i}`, 'utf8'),
      );
      expect(uploaded.ok).toBe(true);
    }

    const overflow = await m.uploadAttachment(
      UID,
      CID,
      'overflow.txt',
      Buffer.from('overflow', 'utf8'),
    );
    expect(overflow).toMatchObject({ ok: false });
    if (!overflow.ok) expect(overflow.error).toMatch(/20/);
    expect(m.listPendingAttachments(UID, CID)).toHaveLength(m.MAX_PENDING_ATTACHMENTS_PER_MESSAGE);

    const duplicate = await m.uploadAttachment(
      UID,
      CID,
      'duplicate-name.txt',
      Buffer.from('body-0', 'utf8'),
    );
    expect(duplicate).toMatchObject({ ok: true, reused: true });
    expect(m.listPendingAttachments(UID, CID)).toHaveLength(m.MAX_PENDING_ATTACHMENTS_PER_MESSAGE);

    const importedSource = path.join(tmpDir, 'overflow-import.txt');
    fs.writeFileSync(importedSource, 'unique imported overflow', 'utf8');
    const importedOverflow = await m.importAttachmentFromPath(UID, CID, importedSource);
    expect(importedOverflow).toMatchObject({ ok: false });
    if (!importedOverflow.ok) expect(importedOverflow.error).toMatch(/20/);
    expect(m.listPendingAttachments(UID, CID)).toHaveLength(m.MAX_PENDING_ATTACHMENTS_PER_MESSAGE);
  });

  it('stores PDF without pre-extracting (no sibling cache files)', async () => {
    const m = await loadMod();
    const r = await m.uploadAttachment(UID, CID, 'report.pdf', makeMinimalPdf(['Page One', 'Page Two']));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info.kind).toBe('pdf');
    const siblings = fs.readdirSync(attDir()).filter((n) => n.startsWith('.') && n !== '.selected-attachments.json');
    expect(siblings).toEqual([]);
  });

  it('stores docx without pre-extracting', async () => {
    const m = await loadMod();
    const r = await m.uploadAttachment(UID, CID, 'notes.docx', makeMinimalDocx({ heading: 'Title', paragraphs: ['Body.'] }));
    expect(r.ok).toBe(true);
    const siblings = fs.readdirSync(attDir()).filter((n) => n.startsWith('.') && n !== '.selected-attachments.json');
    expect(siblings).toEqual([]);
  });

  it('stores modern Office files without pre-extracting', async () => {
    const m = await loadMod();
    const docm = await m.uploadAttachment(UID, CID, 'macro.docm', makeMinimalDocx({ heading: 'Macro', paragraphs: ['Docm body.'] }));
    const sheet = await m.uploadAttachment(UID, CID, 'scores.xlsx', makeMinimalXlsx());
    const deck = await m.uploadAttachment(UID, CID, 'slides.pptx', makeMinimalPptx());
    const macroSheet = await m.uploadAttachment(UID, CID, 'scores.xlsm', makeMinimalXlsx({ rows: [['Kind'], ['Macro sheet']] }));
    const macroDeck = await m.uploadAttachment(UID, CID, 'slides.pptm', makeMinimalPptx({ slides: [['Macro deck']] }));

    expect(docm.ok && sheet.ok && deck.ok && macroSheet.ok && macroDeck.ok).toBe(true);
    if (!(docm.ok && sheet.ok && deck.ok && macroSheet.ok && macroDeck.ok)) return;
    expect(docm.info.kind).toBe('docx');
    expect(sheet.info.kind).toBe('spreadsheet');
    expect(deck.info.kind).toBe('presentation');
    expect(macroSheet.info.kind).toBe('spreadsheet');
    expect(macroDeck.info.kind).toBe('presentation');
    const siblings = fs.readdirSync(attDir()).filter((n) => n.startsWith('.') && n !== '.selected-attachments.json');
    expect(siblings).toEqual([]);
  });

  it('keeps supported 3D attachments by exact path in this turn and after reopening', async () => {
    const m = await loadMod();
    const names = ['blend', 'GLB', 'gltf', 'obj', 'fbx', 'stl', 'ply', 'usd', 'usda', 'usdc', 'usdz'].map(ext => 'vase.' + ext);
    for (const name of names) {
      const body = Buffer.from('private-mesh-' + name);
      expect(await m.uploadAttachment(UID, CID, name, body)).toMatchObject({ ok: true, info: { kind: 'model' } });
      expect(fs.readFileSync(path.join(attDir(), name))).toEqual(body);
    }
    const current = await m.buildAttachmentManifest(UID, CID, names);
    expect(current.metadata.attachmentTypes).toEqual(['model']);
    expect(current.images).toEqual([]);
    await recordSentAttachments(names);
    for (const listing of [current.manifest, await m.buildConversationAttachmentIndex(UID, CID)]) {
      expect(listing).not.toContain('private-mesh');
      expect(listing.match(/kind="model"[^>]*model_readable="false"/g)).toHaveLength(names.length);
      for (const name of names) expect(listing).toContain(path.join(attDir(), name));
    }
  });

  it('admits large model bundles through both routes, keeping ordinary ZIPs at 8 MiB', async () => {
    const m = await loadMod();
    const zip = new AdmZip();
    zip.addFile('mesh/data.bin', crypto.randomBytes(8 * 1024 * 1024));
    zip.addFile('mesh/scene.gltf', Buffer.from('{"asset":{"version":"2.0"}}'));
    const bytes = zip.toBuffer();
    expect(bytes.length).toBeGreaterThan(8 * 1024 * 1024);
    const source = path.join(tmpDir, 'product.zip');
    fs.writeFileSync(source, bytes);
    expect(await m.importAttachmentFromPath(UID, CID, source)).toMatchObject({ ok: true, info: { kind: 'archive' } });
    expect(await m.uploadAttachment(UID, CID, 'same.zip', bytes)).toMatchObject({ ok: true, reused: true });
    expect(fs.existsSync(path.join(attDir(), 'mesh'))).toBe(false);
    // Reject unsafe or malformed directory metadata without extracting entries.
    const bad = Buffer.from(bytes);
    const modelName = bad.lastIndexOf('mesh/scene.gltf');
    expect(modelName).toBeGreaterThan(0);
    bad.write('../x/scene.gltf', modelName);
    expect(await m.uploadAttachment(UID, CID, 'escape.zip', bad)).toMatchObject({ ok: false, error_code: 'file_too_large' });
    bad.write('mesh/scene.gltf', modelName);
    bad.writeUInt32LE(0xffffffff, modelName - 46 + 24);
    expect(await m.uploadAttachment(UID, CID, 'expanded.zip', bad)).toMatchObject({ ok: false, error_code: 'file_too_large' });
    expect(await m.uploadAttachment(UID, CID, 'cut.zip', bytes.subarray(0, -1)))
      .toMatchObject({ ok: false, error_code: 'file_too_large' });
    zip.deleteFile('mesh/scene.gltf');
    expect(await m.uploadAttachment(UID, CID, 'decoy.blend.zip', zip.toBuffer()))
      .toMatchObject({ ok: false, error_code: 'file_too_large' });
  });

  it('rejects model files and bundles over the 200 MiB sync ceiling before copying', async () => {
    const m = await loadMod();
    for (const name of ['oversize.blend', 'oversize.zip']) {
      const source = path.join(tmpDir, name);
      fs.writeFileSync(source, '');
      fs.truncateSync(source, 200 * 1024 * 1024 + 1);
      expect(await m.importAttachmentFromPath(UID, CID, source)).toMatchObject({ ok: false, error_code: 'file_too_large' });
      expect(fs.existsSync(path.join(attDir(), name))).toBe(false);
    }
  });

  it('stores ZIP archives as opaque path-only attachments', async () => {
    const m = await loadMod();
    const r = await m.uploadAttachment(UID, CID, 'skills.zip', Buffer.from('PK\u0003\u0004fixture'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info.kind).toBe('archive');
    expect(r.info.bytes).toBeGreaterThan(0);
  });

  it('rejects a Skill ZIP above the native importer limit without leaving a file', async () => {
    const m = await loadMod();
    const r = await m.uploadAttachment(
      UID,
      CID,
      'oversized-skills.zip',
      Buffer.alloc(8 * 1024 * 1024 + 1, 0x61),
    );

    expect(r.ok).toBe(false);
    expect(fs.existsSync(path.join(attDir(), 'oversized-skills.zip'))).toBe(false);
  });

  it('rejects legacy Word and PowerPoint before they enter the attachment pool', async () => {
    const m = await loadMod();
    const doc = await m.uploadAttachment(UID, CID, 'old.doc', Buffer.from('legacy'));
    const ppt = await m.uploadAttachment(UID, CID, 'old.ppt', Buffer.from('legacy'));

    expect(doc.ok).toBe(false);
    expect(ppt.ok).toBe(false);
    expect(fs.existsSync(path.join(attDir(), 'old.doc'))).toBe(false);
    expect(fs.existsSync(path.join(attDir(), 'old.ppt'))).toBe(false);
  });

  it('stores image without any sibling cache (preview generated on read)', async () => {
    const m = await loadMod();
    const png = await makePng();
    const r = await m.uploadAttachment(UID, CID, 'chart.png', png);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info.kind).toBe('image');
    const siblings = fs.readdirSync(attDir()).filter((n) => n.startsWith('.') && n !== '.selected-attachments.json');
    expect(siblings).toEqual([]);
  });

  it('accepts a video file without preprocessing and no sibling caches', async () => {
    const m = await loadMod();
    // Bytes don't need to be a real mp4 — uploadAttachment doesn't decode
    // videos at all (no transcoding, no poster frame). Any buffer under the
    // size cap should land on disk as-is.
    const fakeMp4 = Buffer.from('not-really-an-mp4-but-thats-fine');
    const r = await m.uploadAttachment(UID, CID, 'clip.mp4', fakeMp4);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info.kind).toBe('video');
    expect(r.info.bytes).toBe(fakeMp4.length);
    // Video path must NOT generate extract/preview siblings — those are
    // for text/pdf/docx/image. Ownership metadata is not a preview cache.
    const siblings = fs.readdirSync(attDir()).filter((n) => n.startsWith('.') && n !== '.selected-attachments.json');
    expect(siblings.filter((n) => n.startsWith('.clip.mp4.'))).toEqual([]);
  });

  it('recognises every whitelisted video extension', async () => {
    const m = await loadMod();
    const exts = ['.mp4', '.webm', '.mov', '.m4v', '.ogv'];
    for (const ext of exts) {
      const name = `v${ext.replace('.', '_')}${ext}`;
      const r = await m.uploadAttachment(UID, CID, name, Buffer.from(`video-${ext}`));
      expect(r.ok, `expected ${ext} to be accepted`).toBe(true);
      if (r.ok) {
        expect(r.info.name).toBe(name);
        expect(r.info.kind).toBe('video');
      }
    }
  });

  it('admits 200 MiB images without decoding them inline and rejects the next byte before copying', async () => {
    const m = await loadMod();
    const source = path.join(tmpDir, 'photo.png');
    fs.writeFileSync(source, '');
    fs.truncateSync(source, 200 * 1024 ** 2);
    expect(await m.importAttachmentFromPath(UID, CID, source)).toMatchObject({ ok: true });
    const result = await m.buildAttachmentManifest(UID, CID, ['photo.png']);
    expect(result.manifest).toContain('attached="deferred"');
    expect(result.images).toEqual([]);
    expect(result.skipped).toEqual([]);
    fs.truncateSync(source, 200 * 1024 ** 2 + 1);
    const copy = vi.spyOn(fs.promises, 'copyFile');
    for (const name of ['photo.png', 'voice.wav', 'slides.pptx', 'sales.xlsx', 'paper.pdf', 'doc.docx']) {
      expect(await m.importAttachmentFromPath(UID, CID, source, name)).toMatchObject({ error_code: 'file_too_large' });
    }
    expect(copy).not.toHaveBeenCalled();
  }, 90_000); // Real copy and hash at the file size limit.

  it('rejects videos over 200MB that arrive as bytes', async () => {
    const m = await loadMod();
    // Allocate just over the cap — Buffer.alloc is cheap (sparse zero bytes).
    const oversized = Buffer.alloc(200 * 1024 * 1024 + 1);
    const r = await m.uploadAttachment(UID, CID, 'huge.mp4', oversized);
    expect(r).toMatchObject({ ok: false, error_code: 'file_too_large' });
    // Source file must not land on disk after a rejected upload.
    expect(fs.existsSync(path.join(attDir(), 'huge.mp4'))).toBe(false);
    // Generated media is already in memory too and keeps the same cap.
    expect(m.saveGeneratedMediaAttachment(UID, CID, oversized, 'generated.mp4', 'video').ok).toBe(false);
    expect(fs.existsSync(attDir()) ? fs.readdirSync(attDir()).filter(name => name.endsWith('.mp4')) : []).toEqual([]);
  });

  it('imports a video over 200MB from a path and rejects one over 2GB before copying', async () => {
    const m = await loadMod();
    const sparse = (name: string, bytes: number) => {
      const p = path.join(tmpDir, name);
      fs.closeSync(fs.openSync(p, 'w'));
      fs.truncateSync(p, bytes);
      return p;
    };
    const footage = sparse('footage.mp4', 200 * 1024 * 1024 + 1);
    const imported = await m.importAttachmentFromPath(UID, CID, footage);
    expect(imported).toMatchObject({ ok: true, info: { name: 'footage.mp4', kind: 'video', bytes: 200 * 1024 * 1024 + 1 } });
    expect(fs.statSync(path.join(attDir(), 'footage.mp4')).size).toBe(200 * 1024 * 1024 + 1);

    const copy = vi.spyOn(fs.promises, 'copyFile');
    const tooLong = sparse('too-long.mov', 2 * 1024 * 1024 * 1024 + 1);
    const rejected = await m.importAttachmentFromPath(UID, CID, tooLong);
    expect(rejected).toMatchObject({ ok: false, error_code: 'file_too_large' });
    if (!rejected.ok) expect(rejected.error).toContain('2048');
    expect(copy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(attDir(), 'too-long.mov'))).toBe(false);
  }, 90_000); // Includes a real large-file copy and hashing on Windows.

  it.each([
    { label: 'GBK CSV', name: 'orders.csv', bytes: [0xD6, 0xD0, 0xCE, 0xC4, 0x2C, 0x31, 0x0A] },
    { label: 'Big5 text', name: 'notes.txt', bytes: [0xA4, 0xA4, 0xA4, 0xE5] },
    { label: 'UTF-16 with a byte-order mark', name: 'export.txt', bytes: [0xFF, 0xFE, 0x2D, 0x4E, 0x87, 0x65] },
    { label: 'truncated four-byte character', name: 'cut.txt', bytes: [0xF0, 0x9F, 0x92] },
    { label: 'interrupted four-byte character', name: 'cut.txt', bytes: [0xF0, 0x90, 0x80, 0x41] },
    { label: 'surrogate encoding', name: 'cut.txt', bytes: [0xED, 0xA0, 0x80] },
  ])('stores non-UTF-8 text byte for byte through both entry points: $label', async ({ name, bytes }) => {
    const m = await loadMod();
    const buffer = Buffer.from(bytes);
    const uploaded = await m.uploadAttachment(UID, CID, name, buffer);
    expect(uploaded).toMatchObject({ ok: true, info: { name, kind: 'text', bytes: buffer.length } });
    expect(fs.readFileSync(path.join(attDir(), name))).toEqual(buffer);
    expect(m.listPendingAttachments(UID, CID).map(file => file.name)).toEqual([name]);

    const importedCid = `${CID}-imported`;
    const source = path.join(tmpDir, name);
    fs.writeFileSync(source, buffer);
    const imported = await m.importAttachmentFromPath(UID, importedCid, source);
    expect(imported).toMatchObject({
      ok: true,
      info: { name, kind: 'text', bytes: buffer.length },
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    });
    expect(fs.readFileSync(source)).toEqual(buffer);
    const stored = m.resolveAttachmentAbsPath(UID, importedCid, name);
    expect(stored.ok && fs.readFileSync(stored.absPath)).toEqual(buffer);
  });

  it('reuses a pending non-UTF-8 attachment when the same bytes are selected again', async () => {
    const m = await loadMod();
    const buffer = Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]);
    const source = path.join(tmpDir, 'again.csv');
    fs.writeFileSync(source, buffer);
    expect(await m.importAttachmentFromPath(UID, CID, source)).toMatchObject({ ok: true, info: { name: 'again.csv' } });
    expect(await m.importAttachmentFromPath(UID, CID, source)).toMatchObject({ ok: true, reused: true, info: { name: 'again.csv' } });
    expect(fs.readdirSync(attDir()).filter(file => !file.startsWith('.'))).toEqual(['again.csv']);
  });

  it('keeps the extension and size gates for non-UTF-8 bytes', async () => {
    const m = await loadMod();
    const bytes = Buffer.from([0xD6, 0xD0]);
    expect(await m.uploadAttachment(UID, CID, 'orders.exe', bytes)).toMatchObject({ ok: false, error_code: 'invalid_attachment' });
    const source = path.join(tmpDir, 'oversized.csv');
    fs.closeSync(fs.openSync(source, 'w'));
    fs.truncateSync(source, 200 * 1024 * 1024 + 1);
    expect(await m.importAttachmentFromPath(UID, CID, source)).toMatchObject({ ok: false, error_code: 'file_too_large' });
    expect(m.listAttachments(UID, CID)).toEqual([]);
  });

  it('preserves valid Unicode and an authored replacement character byte for byte', async () => {
    const m = await loadMod();
    const buffer = Buffer.from('\uFEFF中文 📝 \uFFFD');
    expect((await m.uploadAttachment(UID, CID, 'unicode.txt', buffer)).ok).toBe(true);
    expect(fs.readFileSync(path.join(attDir(), 'unicode.txt'))).toEqual(buffer);
  });

  it('rejects unknown extensions', async () => {
    const m = await loadMod();
    const r = await m.uploadAttachment(UID, CID, 'malware.exe', Buffer.from('x'));
    expect(r.ok).toBe(false);
  });

  it('keeps local-display SVG out of conversation attachment uploads', async () => {
    const m = await loadMod();
    const r = await m.uploadAttachment(
      UID,
      CID,
      'contact-sheet.svg',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    );
    expect(r.ok).toBe(false);
    expect(m.ALLOWED_EXTENSIONS.has('.svg')).toBe(false);
    expect(fs.existsSync(path.join(attDir(), 'contact-sheet.svg'))).toBe(false);
  });

  it('renames on name collision rather than overwrite', async () => {
    const m = await loadMod();
    const r1 = await m.uploadAttachment(UID, CID, 'dup.txt', Buffer.from('v1'));
    const r2 = await m.uploadAttachment(UID, CID, 'dup.txt', Buffer.from('v2'));
    expect(r1.ok && r2.ok).toBe(true);
    if (!(r1.ok && r2.ok)) return;
    expect(r1.info.name).toBe('dup.txt');
    expect(r2.info.name).not.toBe('dup.txt');
    expect(r2.info.name.endsWith('.txt')).toBe(true);
  });

  it('preserves every file across three same-name uploads within one timestamp', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-24T11:00:00.000Z'));
    const m = await loadMod();
    const r1 = await m.uploadAttachment(UID, CID, 'rapid.txt', Buffer.from('first'));
    const r2 = await m.uploadAttachment(UID, CID, 'rapid.txt', Buffer.from('second'));
    const r3 = await m.uploadAttachment(UID, CID, 'rapid.txt', Buffer.from('third'));

    expect(r1.ok && r2.ok && r3.ok).toBe(true);
    if (!(r1.ok && r2.ok && r3.ok)) return;
    expect(new Set([r1.info.name, r2.info.name, r3.info.name]).size).toBe(3);
    const storedBodies = fs.readdirSync(attDir())
      .filter((name) => !name.startsWith('.'))
      .map((name) => fs.readFileSync(path.join(attDir(), name), 'utf8'))
      .sort();
    expect(storedBodies).toEqual(['first', 'second', 'third']);
  });

  it('reuses an existing attachment when upload content hash matches', async () => {
    const m = await loadMod();
    const r1 = await m.uploadAttachment(UID, CID, 'first.txt', Buffer.from('same bytes'));
    const r2 = await m.uploadAttachment(UID, CID, 'second.txt', Buffer.from('same bytes'));

    expect(r1.ok && r2.ok).toBe(true);
    if (!(r1.ok && r2.ok)) return;
    expect(r2.info.name).toBe(r1.info.name);
    expect(r2.reused).toBe(true);
    expect(fs.readdirSync(attDir()).filter((n) => !n.startsWith('.'))).toEqual(['first.txt']);
  });

  it('keeps a re-selected copy pending when its bytes match a previously sent attachment', async () => {
    const m = await loadMod();
    const body = Buffer.from('send these bytes again');
    const sent = await m.uploadAttachment(UID, CID, 'sent.txt', body);
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;

    const chatsDir = path.join(tmpDir, UID, 'cloud', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.writeFileSync(
      path.join(chatsDir, `${CID}.jsonl`),
      `${JSON.stringify({ role: 'user', content: 'first send', attachments: [sent.info.name] })}\n`,
    );

    const selectedAgain = await m.uploadAttachment(UID, CID, 'selected-again.txt', body);

    expect(selectedAgain.ok).toBe(true);
    if (!selectedAgain.ok) return;
    expect(selectedAgain.info.name).not.toBe(sent.info.name);
    expect(m.listPendingAttachments(UID, CID).map((item) => item.name))
      .toEqual([selectedAgain.info.name]);
  });

  it('reuses a single attachment when matching uploads arrive concurrently', async () => {
    const m = await loadMod();
    const results = await Promise.all([
      m.uploadAttachment(UID, CID, 'parallel-a.txt', Buffer.from('same parallel bytes')),
      m.uploadAttachment(UID, CID, 'parallel-b.txt', Buffer.from('same parallel bytes')),
      m.uploadAttachment(UID, CID, 'parallel-c.txt', Buffer.from('same parallel bytes')),
    ]);

    expect(results.every((r) => r.ok)).toBe(true);
    if (!results.every((r) => r.ok)) return;
    expect(new Set(results.map((r) => r.info.name)).size).toBe(1);
    expect(results.filter((r) => r.reused).length).toBe(2);
    expect(fs.readdirSync(attDir()).filter((n) => !n.startsWith('.'))).toEqual(['parallel-a.txt']);
  });

  it('imports a workspace file by path into the attachment pool', async () => {
    const m = await loadMod();
    const source = path.join(tmpDir, 'workspace-note.md');
    fs.writeFileSync(source, '# hello\n', 'utf8');

    const r = await m.importAttachmentFromPath(UID, CID, source);

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info.name).toBe('workspace-note.md');
    expect(r.info.kind).toBe('text');
    expect(fs.readFileSync(path.join(attDir(), 'workspace-note.md'), 'utf8')).toBe('# hello\n');
  });

  it('returns the content hash for a path import so its composer chip dedupes like a byte upload', async () => {
    const m = await loadMod();
    const body = Buffer.from('hash me\n');
    const source = path.join(tmpDir, 'hashed.txt');
    fs.writeFileSync(source, body);
    const expected = crypto.createHash('sha256').update(body).digest('hex');

    const first = await m.importAttachmentFromPath(UID, CID, source);
    const again = await m.importAttachmentFromPath(UID, CID, source);

    expect(first).toMatchObject({ ok: true, sha256: expected });
    expect(again).toMatchObject({ ok: true, reused: true, sha256: expected });
    // A byte upload of the same content is the same pending attachment.
    expect(await m.uploadAttachment(UID, CID, 'copy.txt', body)).toMatchObject({
      ok: true, reused: true, info: expect.objectContaining({ name: 'hashed.txt' }),
    });
    expect(m.listAttachments(UID, CID).map((item) => item.name)).toEqual(['hashed.txt']);
  });

  it('applies the same per-kind cap and reason on the path route as on the byte route', async () => {
    const m = await loadMod();
    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 0x61);
    const source = path.join(tmpDir, 'oversized.zip');
    fs.writeFileSync(source, oversized);

    const viaBytes = await m.uploadAttachment(UID, CID, 'oversized.zip', oversized);
    const viaPath = await m.importAttachmentFromPath(UID, CID, source);

    expect(viaBytes.ok).toBe(false);
    expect(viaPath.ok).toBe(false);
    if (viaBytes.ok || viaPath.ok) return;
    expect(viaPath.error).toBe(viaBytes.error);
    expect(viaBytes).toMatchObject({ error_code: 'file_too_large' });
    expect(viaPath).toMatchObject({ error_code: 'file_too_large' });
    expect(viaPath.error).toContain('8');
    expect(fs.existsSync(path.join(attDir(), 'oversized.zip'))).toBe(false);
  });

  it.each([
    ['docx', true], ['zip', false], ['pdf', true], ['xlsx', true], ['txt', true],
  ])('diagnoses a 47,332,414-byte %s on both import routes without changing stored bytes', async (ext, admitted) => {
    // Match the observed byte size, not a private production file. Size alone
    // cannot establish rejection: the accepted per-kind limits are different.
    const m = await loadMod();
    const bytes = Buffer.alloc(47_332_414, 0x61);
    const source = path.join(tmpDir, `size-fixture.${ext}`);
    fs.writeFileSync(source, bytes);
    const viaBytes = await m.uploadAttachment(UID, 'size-bytes', `size-fixture.${ext}`, bytes);
    const viaPath = await m.importAttachmentFromPath(UID, 'size-path', source);
    for (const [cid, result] of [['size-bytes', viaBytes], ['size-path', viaPath]] as const) {
      expect(result.ok).toBe(admitted);
      if (result.ok) {
        expect(fs.readFileSync(path.join(cloudAttDir(cid), result.info.name)).equals(bytes)).toBe(true);
      } else {
        expect(result).toMatchObject({ error_code: 'file_too_large' });
        expect(m.listAttachments(UID, cid)).toEqual([]);
      }
    }
    expect(fs.readFileSync(source).equals(bytes)).toBe(true);
  });

  it('preserves structured filesystem causes without putting private exceptions in the cause code', async () => {
    const m = await loadMod();
    const source = path.join(tmpDir, 'private-source.md');
    fs.writeFileSync(source, 'retained source');
    vi.spyOn(fs.promises, 'copyFile').mockRejectedValue(Object.assign(new Error('Private filesystem detail'), { code: 'ENOSPC' }));
    const result = await m.importAttachmentFromPath(UID, CID, source);
    expect(result).toMatchObject({ ok: false, error_code: 'copy_failed', failure_kind: 'disk_full' });
    expect(m.listAttachments(UID, CID)).toEqual([]);
    expect(fs.readFileSync(source, 'utf8')).toBe('retained source');
  });

  it.each(['bytes', 'path'] as const)('does not restore a partially written %s attachment after a failed add', async route => {
    const m = await loadMod();
    const existing = Buffer.from('previous complete attachment');
    await m.uploadAttachment(UID, CID, 'existing.txt', existing);
    const body = Buffer.from('new complete attachment with different bytes');
    const source = path.join(tmpDir, 'new.txt');
    fs.writeFileSync(source, body);
    const originalWrite = fs.writeFileSync;
    const failure = () => Object.assign(new Error('Controlled partial IO failure'), { code: 'ENOSPC' });
    if (route === 'bytes') {
      // Both sync and async byte writers can fail after creating a short file.
      vi.spyOn(mutableFs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, data: any, ...args: any[]) => {
        if (typeof target === 'string' && path.dirname(target) === attDir()) {
          originalWrite(target, body.subarray(0, 4)); throw failure();
        }
        return (originalWrite as any)(target, data, ...args);
      }) as any);
      syncBuiltinESMExports();
      vi.spyOn(fs.promises, 'writeFile').mockImplementation(async target => {
        originalWrite(target, body.subarray(0, 4)); throw failure();
      });
      syncBuiltinESMExports();
    } else {
      vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (_from, target) => {
        originalWrite(target, body.subarray(0, 4)); throw failure();
      });
    }
    const result = route === 'bytes' ? await m.uploadAttachment(UID, CID, 'new.txt', body)
      : await m.importAttachmentFromPath(UID, CID, source);
    expect(result).toMatchObject({ ok: false, failure_kind: 'disk_full' });
    expect(m.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
    expect(fs.readdirSync(attDir())).toEqual(['.selected-attachments.json', 'existing.txt']);
    expect(fs.readFileSync(path.join(attDir(), 'existing.txt'))).toEqual(existing);
    expect(fs.readFileSync(source)).toEqual(body);
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    // A later retry must publish the full bytes without reviving a short file.
    const retried = route === 'bytes' ? await m.uploadAttachment(UID, CID, 'new.txt', body)
      : await m.importAttachmentFromPath(UID, CID, source);
    expect(retried).toMatchObject({ ok: true, info: { name: 'new.txt', bytes: body.length } });
    expect(fs.readFileSync(path.join(attDir(), 'new.txt'))).toEqual(body);
  });

  it('keeps a path import invisible to pending recovery until its complete copy is published', async () => {
    const m = await loadMod();
    const source = path.join(tmpDir, 'selected.txt');
    const body = Buffer.from('complete selected bytes');
    fs.writeFileSync(source, body);
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (_from, target) => {
      fs.writeFileSync(target, body.subarray(0, 4)); entered();
      await blocked; fs.writeFileSync(target, body);
    });
    const adding = m.importAttachmentFromPath(UID, CID, source);
    try {
      await ready;
      expect(m.listPendingAttachments(UID, CID)).toEqual([]);
      expect(m.listAttachments(UID, CID)).toEqual([]);
    } finally { release(); await adding; }
    expect(await adding).toMatchObject({ ok: true, info: { bytes: body.length } });
    expect(m.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['selected.txt']);
    expect(fs.readFileSync(path.join(attDir(), 'selected.txt'))).toEqual(body);
  });

  it.each(['bytes', 'path'] as const)('keeps a %s publication failure recoverable without exposing staged data', async route => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'existing.txt', Buffer.from('previous attachment'));
    const body = Buffer.from('selected complete attachment');
    const source = path.join(tmpDir, 'selected.txt');
    fs.writeFileSync(source, body);
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('Controlled publish failure'), { code: 'ENOSPC' }));
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('Controlled publish failure'), { code: 'ENOSPC' }));
    vi.spyOn(mutableFs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('Controlled publish failure'), { code: 'ENOSPC' }); });
    syncBuiltinESMExports();
    const result = route === 'bytes' ? await m.uploadAttachment(UID, CID, 'selected.txt', body)
      : await m.importAttachmentFromPath(UID, CID, source);
    expect(result).toMatchObject({ ok: false, failure_kind: 'disk_full' });
    expect(m.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
    expect(fs.readdirSync(attDir())).toEqual(['.selected-attachments.json', 'existing.txt']);
    expect(fs.readFileSync(source)).toEqual(body);
    vi.restoreAllMocks(); syncBuiltinESMExports();
    const retry = await m.importAttachmentFromPath(UID, CID, source);
    expect(retry).toMatchObject({ ok: true, info: { name: 'selected.txt', bytes: body.length } });
    expect(fs.readFileSync(path.join(attDir(), 'selected.txt'))).toEqual(body);
  });

  it.each(['bytes', 'path'] as const)('publishes a valid near-limit Unicode filename through the %s route', async route => {
    const m = await loadMod();
    const name = '文'.repeat(80) + '.txt';
    const body = Buffer.from('complete selected content');
    const source = path.join(tmpDir, name); fs.writeFileSync(source, body);
    const result = route === 'bytes' ? await m.uploadAttachment(UID, CID, name, body)
      : await m.importAttachmentFromPath(UID, CID, source);
    expect(result).toMatchObject({ ok: true, info: { name, bytes: body.length } });
    expect(fs.readdirSync(attDir())).toEqual(['.selected-attachments.json', name]);
    expect(fs.readFileSync(path.join(attDir(), name))).toEqual(body);
  });

  it('preserves the original copy failure when staging cleanup also fails', async () => {
    const logger = await import('../../../src/main/logger');
    const original = logger.createLogger;
    const warnings: unknown[][] = [];
    vi.spyOn(logger, 'createLogger').mockImplementation(scope => scope === 'chat_attachments'
      ? { info() {}, debug() {}, error() {}, warn: (...args: unknown[]) => { warnings.push(args); } }
      : original(scope));
    const m = await loadMod();
    const source = path.join(tmpDir, 'selected.txt'); fs.writeFileSync(source, 'complete source');
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (_from, target) => {
      fs.writeFileSync(target, 'part');
      throw Object.assign(new Error('Private copy detail'), { code: 'ENOSPC' });
    });
    vi.spyOn(fs.promises, 'rm').mockRejectedValue(Object.assign(new Error('Private cleanup detail'), { code: 'EACCES' }));
    await expect(m.importAttachmentFromPath(UID, CID, source)).resolves.toMatchObject({
      ok: false, error_code: 'copy_failed', failure_kind: 'disk_full',
    });
    expect(m.listPendingAttachments(UID, CID)).toEqual([]);
    expect(fs.readFileSync(source, 'utf8')).toBe('complete source');
    expect(warnings).toEqual([['attachment import staging cleanup failed', { error: expect.objectContaining({ code: 'EACCES' }) }]]);
    expect(JSON.stringify(warnings)).not.toContain('Private');
    const leftovers = fs.readdirSync(attDir());
    expect(leftovers).toHaveLength(1);
    expect(leftovers[0]).toMatch(/^\.attachment-import-[a-f0-9-]{36}\.tmp$/);
  });

  it.each(['valid-edit', 'changed-to-pending', 'non-utf8-edit', 'over-limit'] as const)('binds a mutable-source path import to the actually copied bytes: %s', async change => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'existing.txt', Buffer.from('prior selection'));
    const name = change === 'over-limit' ? 'edited.zip' : 'edited.txt';
    const source = path.join(tmpDir, name);
    fs.writeFileSync(source, 'original valid source');
    const updated = change === 'valid-edit' ? Buffer.from('current edited document')
      : change === 'changed-to-pending' ? Buffer.from('prior selection')
      : change === 'non-utf8-edit' ? Buffer.from([0xff, 0xfe, 0xfd]) : Buffer.alloc(8 * 1024 * 1024 + 1, 0x61);
    const originalCopy = fs.promises.copyFile;
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
      fs.writeFileSync(source, updated);
      await originalCopy(from, to, mode);
    });
    const imported = await m.importAttachmentFromPath(UID, CID, source);
    if (change !== 'over-limit') {
      expect(imported.ok).toBe(true);
      if (!imported.ok) return;
      const stored = fs.readFileSync(path.join(attDir(), imported.info.name));
      expect(stored).toEqual(updated);
      expect(imported.sha256).toBe(crypto.createHash('sha256').update(stored).digest('hex'));
      if (change === 'changed-to-pending') {
        expect(imported).toMatchObject({ reused: true, info: { name: 'existing.txt' } });
        expect(m.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
      }
    } else {
      expect(imported).toMatchObject({ ok: false, error_code: 'file_too_large' });
      expect(m.listAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
      expect(m.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
    }
    expect(fs.readFileSync(path.join(attDir(), 'existing.txt'), 'utf8')).toBe('prior selection');
    expect(fs.readFileSync(source).equals(updated)).toBe(true);
  });

  it('imports text files above the legacy 5 MiB cap by path', async () => {
    const m = await loadMod();
    const source = path.join(tmpDir, 'large-events.csv');
    const bytes = 6 * 1024 * 1024;
    fs.writeFileSync(source, Buffer.alloc(bytes, 0x61));

    const r = await m.importAttachmentFromPath(UID, CID, source);

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info).toMatchObject({
      name: 'large-events.csv',
      kind: 'text',
      bytes,
    });
    expect(fs.statSync(path.join(attDir(), 'large-events.csv')).size).toBe(bytes);
  });

  it('keeps the text attachment boundary at 200 MiB', async () => {
    const m = await loadMod();
    const source = path.join(tmpDir, 'too-large.csv');
    fs.closeSync(fs.openSync(source, 'w'));
    fs.truncateSync(source, 200 * 1024 * 1024 + 1);

    const r = await m.importAttachmentFromPath(UID, CID, source);

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain('200');
    expect(fs.existsSync(path.join(attDir(), 'too-large.csv'))).toBe(false);
  });

  it('reuses an existing attachment when imported file hash matches', async () => {
    const m = await loadMod();
    const r1 = await m.uploadAttachment(UID, CID, 'kept.md', Buffer.from('same body'));
    const source = path.join(tmpDir, 'copy.md');
    fs.writeFileSync(source, 'same body', 'utf8');

    const r2 = await m.importAttachmentFromPath(UID, CID, source);

    expect(r1.ok && r2.ok).toBe(true);
    if (!(r1.ok && r2.ok)) return;
    expect(r2.info.name).toBe('kept.md');
    expect(r2.reused).toBe(true);
    expect(fs.readdirSync(attDir()).filter((n) => !n.startsWith('.'))).toEqual(['kept.md']);
  });

  it('keeps an imported copy pending when it matches a previously sent attachment', async () => {
    const m = await loadMod();
    const body = Buffer.from('workspace file selected again');
    const sent = await m.uploadAttachment(UID, CID, 'sent.md', body);
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;

    const chatsDir = path.join(tmpDir, UID, 'cloud', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.writeFileSync(
      path.join(chatsDir, `${CID}.jsonl`),
      `${JSON.stringify({ role: 'user', content: 'first send', attachments: [sent.info.name] })}\n`,
    );
    const source = path.join(tmpDir, 'workspace-copy.md');
    fs.writeFileSync(source, body);

    const selectedAgain = await m.importAttachmentFromPath(UID, CID, source);

    expect(selectedAgain.ok).toBe(true);
    if (!selectedAgain.ok) return;
    expect(selectedAgain.info.name).not.toBe(sent.info.name);
    expect(m.listPendingAttachments(UID, CID).map((item) => item.name))
      .toEqual([selectedAgain.info.name]);
  });

  it('reuses a single attachment when matching imports arrive concurrently', async () => {
    const m = await loadMod();
    const sourceA = path.join(tmpDir, 'source-a.md');
    const sourceB = path.join(tmpDir, 'source-b.md');
    fs.writeFileSync(sourceA, 'same imported body', 'utf8');
    fs.writeFileSync(sourceB, 'same imported body', 'utf8');

    const results = await Promise.all([
      m.importAttachmentFromPath(UID, CID, sourceA),
      m.importAttachmentFromPath(UID, CID, sourceB),
    ]);

    expect(results.every((r) => r.ok)).toBe(true);
    if (!results.every((r) => r.ok)) return;
    expect(new Set(results.map((r) => r.info.name)).size).toBe(1);
    expect(results.filter((r) => r.reused).length).toBe(1);
    const canonicalName = results[0].info.name;
    expect(['source-a.md', 'source-b.md']).toContain(canonicalName);
    expect(fs.readdirSync(attDir()).filter((n) => !n.startsWith('.'))).toEqual([canonicalName]);
    expect(fs.readFileSync(path.join(attDir(), canonicalName), 'utf8')).toBe('same imported body');
  });

  it('stores a non-UTF-8 byte beyond the legacy 5 MiB boundary unchanged', async () => {
    const m = await loadMod();
    const source = path.join(tmpDir, 'large-invalid.txt');
    const body = Buffer.alloc(6 * 1024 * 1024, 0x61);
    body[body.length - 1] = 0xFF;
    fs.writeFileSync(source, body);

    const r = await m.importAttachmentFromPath(UID, CID, source);

    expect(r).toMatchObject({ ok: true, sha256: crypto.createHash('sha256').update(body).digest('hex') });
    expect(fs.readFileSync(path.join(attDir(), 'large-invalid.txt')).equals(body)).toBe(true);
  });
});

describe('chat_attachments › listAttachments', () => {
  it('lists uploaded files', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'a.txt', Buffer.from('x'));
    await m.uploadAttachment(UID, CID, 'b.pdf', makeMinimalPdf(['P']));
    const items = m.listAttachments(UID, CID);
    expect(items.map((i) => i.name).sort()).toEqual(['a.txt', 'b.pdf']);
    expect(items.find((i) => i.name === 'a.txt')?.kind).toBe('text');
    expect(items.find((i) => i.name === 'b.pdf')?.kind).toBe('pdf');
  });

  it('returns [] for unknown cid', async () => {
    const m = await loadMod();
    expect(m.listAttachments(UID, 'nope')).toEqual([]);
  });
});

describe('chat_attachments › listPendingAttachments', () => {
  it('restores only explicit selections, retaining unowned browser files across restart and later selection', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'my-draft.txt', Buffer.from('authored input'));
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(attDir(), `download-${i}.csv`), `row,${i}`);
    expect.soft(m.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['my-draft.txt']);
    vi.resetModules();
    const restored = await loadMod();
    expect.soft(restored.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['my-draft.txt']);
    expect(restored.listAttachments(UID, CID)).toHaveLength(7);
    const selected = await restored.importAttachmentFromPath(UID, CID, path.join(attDir(), 'download-0.csv'));
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.info.name).not.toBe('download-0.csv');
    expect(restored.listPendingAttachments(UID, CID).map(item => item.name).sort())
      .toEqual(['my-draft.txt', selected.info.name].sort());
    expect(fs.readFileSync(path.join(attDir(), 'download-0.csv'), 'utf8')).toBe('row,0');
  });

  it('retains legacy mixed-pool files without guessing user selection, but recovers dedicated legacy drafts on adoption', async () => {
    const m = await loadMod();
    fs.mkdirSync(attDir(), { recursive: true });
    fs.writeFileSync(path.join(attDir(), 'legacy-export.csv'), 'downloaded');
    expect.soft(m.listPendingAttachments(UID, CID)).toEqual([]);
    expect(m.resolveAttachmentAbsPath(UID, CID, 'legacy-export.csv').ok).toBe(true);
    fs.mkdirSync(draftAttDir('main_chat'), { recursive: true });
    fs.writeFileSync(path.join(draftAttDir('main_chat'), 'legacy-input.txt'), 'user draft');
    expect(m.listPendingAttachments(UID, 'main_chat').map(item => item.name)).toEqual(['legacy-input.txt']);
    const adopted = await m.adoptDraftAttachments(UID, 'main_chat', CID);
    expect(adopted.ok).toBe(true);
    vi.resetModules();
    const restored = await loadMod();
    expect(restored.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['legacy-input.txt']);
    expect(restored.listAttachments(UID, CID)).toHaveLength(2);
  });

  it.each(['upload', 'path'] as const)('rolls back a new %s when selection ownership cannot commit, leaving a retry possible', async route => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'kept.txt', Buffer.from('existing draft'));
    const source = path.join(tmpDir, 'new.txt');
    fs.writeFileSync(source, 'new input');
    const write = mutableFs.writeFileSync;
    const fault = vi.spyOn(mutableFs, 'writeFileSync').mockImplementation((target, ...args: any[]) => {
      if (typeof target === 'string' && path.basename(target).startsWith('.selected-attachments.json.')) {
        throw Object.assign(new Error('Controlled selection ownership failure'), { code: 'ENOSPC' });
      }
      return (write as any)(target, ...args);
    });
    syncBuiltinESMExports();
    const select = () => route === 'upload'
      ? m.uploadAttachment(UID, CID, 'new.txt', Buffer.from('new input'))
      : m.importAttachmentFromPath(UID, CID, source);
    try {
      expect.soft(await select()).toMatchObject({ ok: false });
      expect.soft(m.listAttachments(UID, CID).map(item => item.name)).toEqual(['kept.txt']);
      expect.soft(m.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['kept.txt']);
    } finally { fault.mockRestore(); syncBuiltinESMExports(); }
    expect(await select()).toMatchObject({ ok: true, info: { name: 'new.txt' } });
    vi.resetModules();
    expect((await loadMod()).listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['kept.txt', 'new.txt']);
  });

  it('fails closed for damaged selection metadata without deleting the selected file or adopting unknown files', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'chosen.txt', Buffer.from('intact input'));
    fs.writeFileSync(path.join(attDir(), 'export.csv'), 'unowned bytes');
    const ledger = path.join(attDir(), '.selected-attachments.json');
    const intact = fs.readFileSync(ledger);
    fs.writeFileSync(ledger, '{partial');
    vi.resetModules();
    const restored = await loadMod();
    expect(restored.listPendingAttachments(UID, CID)).toEqual([]);
    expect(restored.listAttachments(UID, CID)).toHaveLength(2);
    expect(fs.readFileSync(path.join(attDir(), 'chosen.txt'), 'utf8')).toBe('intact input');
    fs.writeFileSync(ledger, intact);
    expect(restored.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['chosen.txt']);
  });

  it('preserves a selection failure and keeps an undeletable orphan out of subsequent drafts', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'kept.txt', Buffer.from('existing draft'));
    const write = mutableFs.writeFileSync;
    const remove = mutableFs.rmSync;
    vi.spyOn(mutableFs, 'writeFileSync').mockImplementation((target, ...args: any[]) => {
      if (typeof target === 'string' && path.basename(target).startsWith('.selected-attachments.json.')) {
        throw Object.assign(new Error('Controlled ownership disk failure'), { code: 'ENOSPC' });
      }
      return (write as any)(target, ...args);
    });
    vi.spyOn(mutableFs, 'rmSync').mockImplementation((target, options) => {
      if (String(target) === path.join(attDir(), 'orphan.txt')) throw Object.assign(new Error('Controlled cleanup lock'), { code: 'EPERM' });
      return remove(target, options);
    });
    syncBuiltinESMExports();
    try {
      expect(await m.uploadAttachment(UID, CID, 'orphan.txt', Buffer.from('complete but unselected')))
        .toMatchObject({ ok: false, error_code: 'write_failed', failure_kind: 'disk_full' });
      expect(m.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['kept.txt']);
      expect(m.listAttachments(UID, CID)).toHaveLength(2);
    } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); }
    vi.resetModules();
    const restored = await loadMod();
    expect(restored.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['kept.txt']);
    expect(restored.deleteAttachment(UID, CID, 'orphan.txt')).toMatchObject({ ok: true });
    expect(await restored.uploadAttachment(UID, CID, 'orphan.txt', Buffer.from('explicit retry'))).toMatchObject({ ok: true });
  });

  it('releases only queue selections without deleting files or losing a concurrent upload', async () => {
    const m = await loadMod();
    for (const name of ['draft.txt', 'queued.txt']) {
      expect(await m.uploadAttachment(UID, CID, name, Buffer.from(name))).toMatchObject({ ok: true });
    }
    await Promise.all([
      m.uploadAttachment(UID, CID, 'new.txt', Buffer.from('new')),
      m.releaseAttachmentSelections(UID, CID, ['queued.txt', 'queued.txt', 'missing.txt']),
    ]);
    vi.resetModules();
    const restored = await loadMod();
    expect((await restored.readComposerAttachmentInventory(UID, CID)).items.map(item => item.name).sort())
      .toEqual(['draft.txt', 'new.txt']);
    expect(fs.readFileSync(path.join(attDir(), 'queued.txt'), 'utf8')).toBe('queued.txt');
  });

  it('keeps queued and blocked message files out of drafts across edits and sync, without losing independent drafts or cancellation recovery', async () => {
    const m = await loadMod();
    const tb = await import('../../../src/main/features/group_chat/task_board');
    tb._resetForTest();
    try {
      for (const name of ['draft.txt', 'queued.txt', 'added.txt']) {
        expect(await m.uploadAttachment(UID, CID, name, Buffer.from(name))).toMatchObject({ ok: true });
      }
      const queued = await tb.createTask(UID, CID, {
        assignee: 'commander', instruction: 'original', createdBy: 'user', attachments: ['queued.txt'],
      });
      const pending = () => m.listPendingAttachments(UID, CID).map(item => item.name).sort();
      expect.soft(pending()).toEqual(['added.txt', 'draft.txt']);
      expect(await tb.editQueued(UID, CID, queued.task_id, 'with new attachment', 'original',
        () => ({ attachments: ['queued.txt', 'added.txt'] }))).toHaveProperty('task');
      expect.soft(pending()).toEqual(['draft.txt']);

      // Sync invalidates the board cache, but these local tasks still own
      // their files. Attachment refresh may be the first reader afterwards.
      await tb.flushBoards();
      tb.dropBoard(UID, CID, { persistPending: false });
      expect.soft(pending()).toEqual(['draft.txt']);
      const sibling = await tb.createTask(UID, CID, {
        assignee: 'agent', instruction: 'shared attachment', createdBy: 'user', attachments: ['queued.txt'],
      });
      await tb.editQueued(UID, CID, queued.task_id, 'only added attachment', 'with new attachment',
        () => ({ attachments: ['added.txt'] }));
      expect.soft(pending()).toEqual(['draft.txt']);
      await tb.cancelPending(UID, CID, sibling.task_id);
      expect.soft(pending()).toEqual(['draft.txt', 'queued.txt']);
      await tb.markBlocked(UID, CID, queued.task_id);
      expect.soft(pending()).toEqual(['draft.txt', 'queued.txt']);
      await tb.requeueBlocked(UID, CID, queued.task_id);
      await tb.claimTask(UID, CID, queued.task_id);
      expect.soft(pending()).toEqual(['draft.txt', 'queued.txt']);

      // Once execution has a history record, ownership must survive runtime
      // teardown rather than depending on a retained in-memory board.
      const chatsDir = path.join(tmpDir, UID, 'cloud', 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(path.join(chatsDir, `${CID}.jsonl`), JSON.stringify({ attachments: ['added.txt'] }) + '\n');
      await tb.finishTask(UID, CID, queued.task_id, 'done');
      await tb.flushBoards();
      tb._resetForTest();
      expect(pending()).toEqual(['draft.txt', 'queued.txt']);
      expect(m.listAttachments(UID, CID)).toHaveLength(3);
    } finally { await tb.flushBoards(); tb._resetForTest(); }
  });

  it.each(['upload', 'path'])('admits a fresh %s selection after a full message was queued, with its own recoverable file', async (route) => {
    const m = await loadMod();
    const tb = await import('../../../src/main/features/group_chat/task_board');
    tb._resetForTest();
    try {
      const names: string[] = [];
      for (let index = 0; index < m.MAX_PENDING_ATTACHMENTS_PER_MESSAGE; index += 1) {
        const name = `queued-${index}.txt`;
        expect(await m.uploadAttachment(UID, CID, name, Buffer.from(`queued bytes ${index}`))).toMatchObject({ ok: true });
        names.push(name);
      }
      await tb.createTask(UID, CID, { assignee: 'commander', instruction: 'full queued message', createdBy: 'user', attachments: names });
      const select = async (name: string, content: string) => {
        if (route === 'upload') return m.uploadAttachment(UID, CID, name, Buffer.from(content));
        const source = path.join(tmpDir, name);
        fs.writeFileSync(source, content);
        return m.importAttachmentFromPath(UID, CID, source);
      };
      // A queued message must not consume the next composer's attachment cap.
      const fresh = await select('fresh.txt', 'independent draft');
      expect.soft(fresh).toMatchObject({ ok: true });
      const selected = await select(names[0], 'queued bytes 0');
      expect(selected.ok).toBe(true);
      if (!selected.ok) return;
      expect.soft(selected.info.name).not.toBe(names[0]);
      expect.soft(m.listPendingAttachments(UID, CID).map(item => item.name).sort())
        .toEqual(['fresh.txt', selected.info.name].sort());
      // Same cid on another account and the same filename on another task
      // remain independent; a process restart cancels the volatile queue and
      // preserves its files for the existing unsent recovery path.
      expect(await m.uploadAttachment('another-user', CID, names[0], Buffer.from('other account'))).toMatchObject({ ok: true });
      expect(m.listPendingAttachments('another-user', CID).map(item => item.name)).toEqual([names[0]]);
      expect(await m.uploadAttachment(UID, 'another-conv', names[0], Buffer.from('other task'))).toMatchObject({ ok: true });
      expect(m.listPendingAttachments(UID, 'another-conv').map(item => item.name)).toEqual([names[0]]);
      await tb.flushBoards();
      tb._resetForTest();
      expect(m.listPendingAttachments(UID, CID)).toHaveLength(names.length + 2);
    } finally { await tb.flushBoards(); tb._resetForTest(); }
  });

  it('never restores generated media as composer uploads before the assistant finishes or after restart', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'my-notes.txt', Buffer.from('user draft'));
    const generated = m.saveGeneratedMediaAttachment(UID, CID, MP4_FTYP, 'preview.mp4', 'video');
    expect(generated.ok).toBe(true);
    // No terminal assistant row exists yet. Reloading the composer must keep
    // the user's draft, without implicitly selecting the live output.
    expect(m.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['my-notes.txt']);
    vi.resetModules();
    const restored = await loadMod();
    expect(restored.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['my-notes.txt']);
    expect(restored.listAttachments(UID, CID).map(item => item.name)).toEqual(['my-notes.txt', 'preview.mp4']);
    // Explicitly attaching the generated bytes is still a user choice, and
    // must survive another composer restore with a distinct attachment name.
    const selected = await restored.importAttachmentFromPath(UID, CID, path.join(attDir(), 'preview.mp4'));
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.info.name).not.toBe('preview.mp4');
    expect(restored.listPendingAttachments(UID, CID).map(item => item.name).sort())
      .toEqual(['my-notes.txt', selected.info.name].sort());
  });

  it('returns all files when the conversation has no jsonl yet (new conv)', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'a.txt', Buffer.from('x'));
    await m.uploadAttachment(UID, CID, 'b.pdf', makeMinimalPdf(['P']));
    const items = m.listPendingAttachments(UID, CID);
    expect(items.map((i) => i.name).sort()).toEqual(['a.txt', 'b.pdf']);
  });

  it('keeps unknown audio unselected, scopes generated ownership, and permits explicit upload after deletion', async () => {
    const m = await loadMod();
    fs.mkdirSync(attDir(), { recursive: true });
    const audio = path.join(attDir(), 'voice.mp3');
    fs.writeFileSync(audio, 'generated');
    m.recordGeneratedAttachment(UID, 'another-conversation', audio);
    expect(m.listPendingAttachments(UID, CID)).toEqual([]);
    expect(fs.existsSync(path.join(attDir(), '.generated-attachments.json'))).toBe(false);
    m.recordGeneratedAttachment(UID, CID, audio);
    expect(m.listPendingAttachments(UID, CID)).toEqual([]);
    expect(m.deleteAttachment(UID, CID, 'voice.mp3')).toEqual({ ok: true });
    expect(fs.existsSync(attDir())).toBe(false);
    await m.uploadAttachment(UID, CID, 'voice.mp3', Buffer.from('user selection'));
    expect(m.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['voice.mp3']);
  });

  it('preserves output ownership when adopting a draft pool with filename collisions', async () => {
    const m = await loadMod();
    const saved = m.saveGeneratedMediaAttachment(UID, 'main_chat', MP4_FTYP, 'preview.mp4', 'video');
    expect(saved.ok).toBe(true);
    await m.uploadAttachment(UID, 'main_chat', 'notes.txt', Buffer.from('user notes'));
    await m.uploadAttachment(UID, CID, 'preview.mp4', Buffer.from('user video'));
    const adopted = await m.adoptDraftAttachments(UID, 'main_chat', CID);
    expect(adopted.ok).toBe(true);
    expect(m.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['notes.txt', 'preview.mp4']);
    expect(m.listAttachments(UID, CID)).toHaveLength(3);
    expect(fs.existsSync(draftAttDir('main_chat'))).toBe(false);
  });

  it('filters out files already referenced by any user message in the jsonl', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'sent.txt', Buffer.from('old'));
    await m.uploadAttachment(UID, CID, 'pending.pdf', makeMinimalPdf(['P']));

    // Simulate the chat jsonl left behind by a prior send: one user message
    // committed `sent.txt` to its attachments array.
    const chatsDir = path.join(tmpDir, UID, 'cloud', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const rec = { time: '2026-04-24T00:00:00Z', role: 'user', content: 'hi', attachments: ['sent.txt'] };
    fs.writeFileSync(path.join(chatsDir, `${CID}.jsonl`), JSON.stringify(rec) + '\n');

    const items = m.listPendingAttachments(UID, CID);
    expect(items.map((i) => i.name)).toEqual(['pending.pdf']);
  });

  it('survives malformed jsonl lines — falls back to listAttachments-equivalent set minus parseable refs', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'a.txt', Buffer.from('x'));
    await m.uploadAttachment(UID, CID, 'b.txt', Buffer.from('y'));

    const chatsDir = path.join(tmpDir, UID, 'cloud', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const mixed = [
      '{not valid json',
      JSON.stringify({ role: 'user', attachments: ['a.txt'] }),
      '',
      'garbage-again',
    ].join('\n');
    fs.writeFileSync(path.join(chatsDir, `${CID}.jsonl`), mixed);

    const items = m.listPendingAttachments(UID, CID);
    expect(items.map((i) => i.name)).toEqual(['b.txt']);
  });

  it('keeps generated assistant images committed across filename collisions and device-local path changes', async () => {
    const m = await loadMod();
    const first = m.saveGeneratedImageAttachment(UID, CID, PNG_1X1);
    const second = m.saveGeneratedImageAttachment(UID, CID, PNG_1X1);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!(first.ok && second.ok)) return;
    expect(second.info.name).not.toBe(first.info.name);
    expect(fs.readFileSync(first.absPath)).toEqual(PNG_1X1);
    expect(fs.readFileSync(second.absPath)).toEqual(PNG_1X1);

    const chatsDir = path.join(tmpDir, UID, 'cloud', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const rows = [first.info.name, second.info.name].map((name) => ({
      role: 'assistant',
      produced: [`/old-device/cloud/chat_attachments/${CID}/${name}`],
      text: `![generated image](chat-media://cid/${CID}/${encodeURIComponent(name)})`,
    }));
    fs.writeFileSync(
      path.join(chatsDir, `${CID}.jsonl`),
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
    );

    expect(m.listPendingAttachments(UID, CID)).toEqual([]);
  });

  it('stores validated generated video bytes with the normal attachment size and sync boundary', async () => {
    const m = await loadMod();
    const saved = m.saveGeneratedMediaAttachment(UID, CID, MP4_FTYP, 'generated-clip.mp4', 'video');
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.info).toMatchObject({ name: 'generated-clip.mp4', kind: 'video', bytes: MP4_FTYP.length });
    expect(fs.readFileSync(saved.absPath)).toEqual(MP4_FTYP);
    expect(m.saveGeneratedMediaAttachment(UID, CID, MP4_FTYP, 'generated-clip.txt', 'video')).toMatchObject({
      ok: false,
      error: 'generated output must use a supported video extension',
    });
  });

  it.each(['bytes', 'path'] as const)('preserves selected and generated same-name images during an in-flight %s import', async route => {
    const m = await loadMod();
    const selected = Buffer.from('a distinct user-selected image payload');
    const source = path.join(tmpDir, 'result.png');
    fs.writeFileSync(source, selected);
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const originalWrite = fs.promises.writeFile;
    const originalCopy = fs.promises.copyFile;
    if (route === 'bytes') {
      vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args: Parameters<typeof fs.promises.writeFile>) => {
        await originalWrite(...args); entered(); await blocked;
      });
    } else {
      vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (...args: Parameters<typeof fs.promises.copyFile>) => {
        await originalCopy(...args); entered(); await blocked;
      });
    }
    const adding = route === 'bytes' ? m.uploadAttachment(UID, CID, 'result.png', selected)
      : m.importAttachmentFromPath(UID, CID, source);
    let generated: ReturnType<typeof m.saveGeneratedImageAttachment> | undefined;
    try {
      await ready;
      expect(m.listPendingAttachments(UID, CID)).toEqual([]);
      generated = m.saveGeneratedImageAttachment(UID, CID, PNG_1X1, 'result.png');
      expect(generated.ok).toBe(true);
    } finally { release(); await adding; }
    const imported = await adding;
    expect(imported.ok).toBe(true);
    if (!(imported.ok && generated?.ok)) return;
    expect(imported.info.name).not.toBe(generated.info.name);
    expect(fs.readFileSync(generated.absPath)).toEqual(PNG_1X1);
    expect(fs.readFileSync(path.join(attDir(), imported.info.name))).toEqual(selected);
    expect(fs.readFileSync(source)).toEqual(selected);
    vi.restoreAllMocks(); syncBuiltinESMExports(); vi.resetModules();
    const reopened = await loadMod();
    expect(reopened.listAttachments(UID, CID)).toHaveLength(2);
    expect(reopened.listPendingAttachments(UID, CID).map(file => file.name)).toEqual([imported.info.name]);
  });

  it('preserves a competing filesystem writer that claims a selected name at publication', async () => {
    const m = await loadMod();
    const selected = Buffer.from('selected complete bytes');
    const winner = Buffer.from('independently completed winner');
    const originalLink = fs.promises.link;
    let competingWrite = false;
    vi.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => {
      if (!competingWrite && path.basename(String(to)) === 'shared.txt') {
        competingWrite = true;
        fs.writeFileSync(to, winner, { flag: 'wx' });
      }
      await originalLink(from, to);
    });
    syncBuiltinESMExports();
    const result = await m.uploadAttachment(UID, CID, 'shared.txt', selected);
    expect(competingWrite).toBe(true);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.info.name).not.toBe('shared.txt');
    expect(fs.readFileSync(path.join(attDir(), 'shared.txt'))).toEqual(winner);
    expect(fs.readFileSync(path.join(attDir(), result.info.name))).toEqual(selected);
    expect(m.listPendingAttachments(UID, CID).map(item => item.name)).toEqual([result.info.name]);
    expect(fs.readdirSync(attDir()).filter(name => name.startsWith('.'))).toEqual(['.selected-attachments.json']);
  });

  it('retains a generated image that takes a selected filename during a Windows publication retry', async () => {
    const m = await loadMod();
    const selected = Buffer.from('selected bytes retained across rename retry');
    const originalLink = fs.promises.link;
    let blocked = false;
    let generated: ReturnType<typeof m.saveGeneratedImageAttachment> | undefined;
    vi.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => {
      if (!blocked && path.basename(String(to)) === 'retry.png') {
        blocked = true;
        setTimeout(() => { generated = m.saveGeneratedImageAttachment(UID, CID, PNG_1X1, 'retry.png'); }, 0);
        throw Object.assign(new Error('Controlled Windows publication lock'), { code: 'EBUSY' });
      }
      await originalLink(from, to);
    });
    syncBuiltinESMExports();
    const imported = await m.uploadAttachment(UID, CID, 'retry.png', selected);
    expect(imported.ok).toBe(true);
    expect(generated?.ok).toBe(true);
    if (!(imported.ok && generated?.ok)) return;
    expect(imported.info.name).not.toBe(generated.info.name);
    expect(fs.readFileSync(generated.absPath)).toEqual(PNG_1X1);
    expect(fs.readFileSync(path.join(attDir(), imported.info.name))).toEqual(selected);
    expect(m.listPendingAttachments(UID, CID).map(file => file.name)).toEqual([imported.info.name]);
  });

  it('keeps a failed generated-media publication recoverable and supports a near-limit Unicode retry name', async () => {
    const m = await loadMod();
    const name = '文'.repeat(80) + '.png';
    const originalLink = fs.linkSync;
    vi.spyOn(mutableFs, 'linkSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === name) throw Object.assign(new Error('Controlled publication failure'), { code: 'ENOSPC' });
      originalLink(from, to);
    });
    syncBuiltinESMExports();
    expect(m.saveGeneratedImageAttachment(UID, CID, PNG_1X1, name)).toMatchObject({ ok: false });
    expect(m.listAttachments(UID, CID)).toEqual([]);
    expect(m.listPendingAttachments(UID, CID)).toEqual([]);
    vi.restoreAllMocks(); syncBuiltinESMExports();
    const retried = m.saveGeneratedImageAttachment(UID, CID, PNG_1X1, name);
    expect(retried).toMatchObject({ ok: true, info: { name, bytes: PNG_1X1.length } });
    if (!retried.ok) return;
    expect(fs.readFileSync(retried.absPath)).toEqual(PNG_1X1);
    expect(m.listPendingAttachments(UID, CID)).toEqual([]);
  });

  it.each(['image', 'video'] as const)('does not restore a failed generated %s as a pending user attachment', async kind => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'existing.txt', Buffer.from('previous complete user selection'));
    const bytes = kind === 'image' ? PNG_1X1 : MP4_FTYP;
    const name = kind === 'image' ? 'generated.png' : 'generated.mp4';
    const save = (api: typeof m) => kind === 'image'
      ? api.saveGeneratedImageAttachment(UID, CID, bytes, name)
      : api.saveGeneratedMediaAttachment(UID, CID, bytes, name, kind);
    const originalWrite = fs.writeFileSync;
    vi.spyOn(mutableFs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, data: any, ...args: any[]) => {
      if (typeof target === 'string' && path.dirname(target) === attDir() && Buffer.isBuffer(data) && data.equals(bytes)) {
        originalWrite(target, bytes.subarray(0, 4));
        throw Object.assign(new Error('Controlled partial generated-media write'), { code: 'ENOSPC' });
      }
      return (originalWrite as any)(target, data, ...args);
    }) as any);
    syncBuiltinESMExports();
    expect(save(m)).toMatchObject({ ok: false });
    expect(fs.readFileSync(path.join(attDir(), 'existing.txt'), 'utf8')).toBe('previous complete user selection');
    expect(m.listAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.resetModules();
    const reopened = await loadMod();
    expect(reopened.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
    const retried = save(reopened);
    expect(retried).toMatchObject({ ok: true, info: { name, bytes: bytes.length } });
    if (!retried.ok) return;
    expect(fs.readFileSync(retried.absPath)).toEqual(bytes);
    expect(reopened.listAttachments(UID, CID).map(file => file.name).sort()).toEqual(['existing.txt', name].sort());
    expect(reopened.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
  });

  it.each(['generated', 'cache'] as const)('rolls back a new %s image when durable output ownership cannot commit', async route => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'existing.txt', Buffer.from('prior user selection'));
    const prior = m.saveGeneratedImageAttachment(UID, CID, PNG_1X1, 'prior.png');
    expect(prior.ok).toBe(true);
    if (!prior.ok) return;
    const messages = path.join(tmpDir, UID, 'cloud', 'chats');
    fs.mkdirSync(messages, { recursive: true });
    fs.writeFileSync(path.join(messages, CID + '.jsonl'), '{}\n');
    const save = (api: typeof m) => route === 'generated'
      ? Promise.resolve(api.saveGeneratedImageAttachment(UID, CID, PNG_1X1, 'new.png'))
      : api.saveGeneratedMediaCacheAttachment(UID, CID, PNG_1X1, 'new.png', 'image');
    const ledger = fs.readFileSync(path.join(attDir(), '.generated-attachments.json'));
    const originalWrite = fs.writeFileSync;
    vi.spyOn(mutableFs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, data: any, ...args: any[]) => {
      if (typeof target === 'string' && path.dirname(target) === attDir() && path.basename(target).startsWith('.generated-attachments.json.')) {
        originalWrite(target, '[');
        throw Object.assign(new Error('Controlled generated ownership commit failure'), { code: 'ENOSPC' });
      }
      return (originalWrite as any)(target, data, ...args);
    }) as any);
    syncBuiltinESMExports();
    let result: Awaited<ReturnType<typeof m.saveGeneratedMediaCacheAttachment>> | undefined;
    let thrown: unknown;
    try { result = await save(m); } catch (error) { thrown = error; }
    expect.soft(thrown).toBeUndefined();
    expect.soft(result).toMatchObject({ ok: false });
    expect.soft(m.listAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt', 'prior.png']);
    expect(fs.readFileSync(prior.absPath)).toEqual(PNG_1X1);
    expect(fs.readFileSync(path.join(attDir(), '.generated-attachments.json'))).toEqual(ledger);
    vi.restoreAllMocks(); syncBuiltinESMExports(); vi.resetModules();
    const reopened = await loadMod();
    expect.soft(reopened.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
    const retry = await save(reopened);
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(fs.readFileSync(retry.absPath)).toEqual(PNG_1X1);
    expect.soft(reopened.listAttachments(UID, CID)).toHaveLength(3);
    expect.soft(reopened.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['existing.txt']);
  });

  it('preserves an existing cache target when recovering its output ownership fails', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'existing.png', PNG_1X1);
    const messages = path.join(tmpDir, UID, 'cloud', 'chats');
    fs.mkdirSync(messages, { recursive: true });
    fs.writeFileSync(path.join(messages, CID + '.jsonl'), '{}\n');
    const originalWrite = fs.writeFileSync;
    vi.spyOn(mutableFs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, data: any, ...args: any[]) => {
      if (typeof target === 'string' && path.basename(target).startsWith('.generated-attachments.json.')) {
        throw Object.assign(new Error('Controlled ownership recovery failure'), { code: 'ENOSPC' });
      }
      return (originalWrite as any)(target, data, ...args);
    }) as any);
    syncBuiltinESMExports();
    await expect(m.saveGeneratedMediaCacheAttachment(UID, CID, PNG_1X1, 'existing.png', 'image')).resolves.toMatchObject({ ok: false });
    expect(fs.readFileSync(path.join(attDir(), 'existing.png'))).toEqual(PNG_1X1);
    expect(m.listPendingAttachments(UID, CID).map(file => file.name)).toEqual(['existing.png']);
  });

  it('keeps a background media cache name stable and refuses to recreate a deleted conversation pool', async () => {
    const m = await loadMod();
    const chatsDir = path.join(tmpDir, UID, 'cloud', 'chats');
    const messageFile = path.join(chatsDir, `${CID}.jsonl`);
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.writeFileSync(messageFile, '{}\n');

    const stableName = 'cli-remote-aabbccddeeff001122334455.png';
    const first = await m.saveGeneratedMediaCacheAttachment(UID, CID, PNG_1X1, stableName, 'image');
    const second = await m.saveGeneratedMediaCacheAttachment(UID, CID, PNG_1X1, stableName, 'image');

    expect(first).toMatchObject({ ok: true, info: { name: stableName } });
    if (first.ok) expect(first.reused).toBeUndefined();
    expect(second).toMatchObject({ ok: true, info: { name: stableName }, reused: true });
    expect(fs.readFileSync(path.join(attDir(), stableName))).toEqual(PNG_1X1);
    // Ownership metadata is durable; temporary download files must still be removed.
    expect(fs.readdirSync(attDir()).filter(name => name.endsWith('.tmp'))).toEqual([]);
    expect(m.listPendingAttachments(UID, CID)).toEqual([]);

    fs.unlinkSync(messageFile);
    await m.purgeByCid(UID, CID);
    const late = await m.saveGeneratedMediaCacheAttachment(
      UID,
      CID,
      PNG_1X1,
      'cli-remote-ffeeddccbbaa009988776655.png',
      'image',
    );
    expect(late).toMatchObject({ ok: false, error: 'conversation no longer exists' });
    expect(fs.existsSync(attDir())).toBe(false);
  });
});

describe('chat_attachments › deleteAttachment', () => {
  it('removes the original file', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'report.pdf', makeMinimalPdf(['P']));
    expect(fs.existsSync(path.join(attDir(), 'report.pdf'))).toBe(true);
    const r = m.deleteAttachment(UID, CID, 'report.pdf');
    expect(r.ok).toBe(true);
    expect(fs.existsSync(path.join(attDir(), 'report.pdf'))).toBe(false);
  });
});

describe('chat_attachments › purgeByCid', () => {
  it('removes nested files and empty directories without following symlinks', async () => {
    const m = await loadMod();
    const nested = path.join(attDir(), 'folder', 'inner');
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(path.join(nested, 'empty'));
    fs.writeFileSync(path.join(nested, 'draft.txt'), 'Nested attachment');
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'keep.txt'), 'Keep');
    fs.symlinkSync(outside, path.join(attDir(), 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await m.purgeByCid(UID, CID)).toBeGreaterThan(0);
    expect(fs.existsSync(attDir())).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('Keep');
  });
  it('wipes the entire <cid>/ dir', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'a.txt', Buffer.from('x'));
    await m.uploadAttachment(UID, CID, 'b.pdf', makeMinimalPdf(['P']));
    expect(fs.existsSync(attDir())).toBe(true);
    const n = await m.purgeByCid(UID, CID);
    expect(n).toBeGreaterThan(0);
    expect(fs.existsSync(attDir())).toBe(false);
  });

  it('does not touch other cids', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, 'other-cid', 'x.txt', Buffer.from('x'));
    await m.uploadAttachment(UID, CID, 'a.txt', Buffer.from('y'));
    await m.purgeByCid(UID, CID);
    expect(fs.existsSync(path.join(tmpDir, UID, 'cloud', 'chat_attachments', 'other-cid', 'x.txt'))).toBe(true);
  });
});

describe('chat_attachments › adoptDraftAttachments', () => {
  const DRAFT = 'main_chat';

  it.each(['new conversation', 'existing attachment pool'])(
    'keeps a draft PDF retryable when its inventory cannot be read before adoption (%s)',
    async (destination) => {
      const m = await loadMod();
      const pdf = makeMinimalPdf(['Draft attachment']);
      expect((await m.uploadAttachment(UID, DRAFT, 'brief.pdf', pdf)).ok).toBe(true);
      if (destination === 'existing attachment pool') {
        expect((await m.uploadAttachment(UID, CID, 'kept.txt', Buffer.from('existing file'))).ok).toBe(true);
      }

      const original = mutableFs.readdirSync;
      let failedRead = false;
      const fault = vi.spyOn(mutableFs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
        if (!failedRead && String(target) === draftAttDir(DRAFT)) {
          failedRead = true;
          throw Object.assign(new Error('Controlled draft inventory failure'), { code: 'EIO' });
        }
        return (original as (target: fs.PathLike, options?: unknown) => unknown)(target, options);
      }) as typeof fs.readdirSync);
      syncBuiltinESMExports();
      try {
        expect(await m.adoptDraftAttachments(UID, DRAFT, CID)).toMatchObject({ ok: false });
      } finally {
        fault.mockRestore();
        syncBuiltinESMExports();
      }

      expect(failedRead).toBe(true);
      expect(m.listPendingAttachments(UID, DRAFT).map((item) => item.name)).toEqual(['brief.pdf']);
      expect(fs.readFileSync(path.join(draftAttDir(DRAFT), 'brief.pdf'))).toEqual(pdf);
      expect(fs.existsSync(path.join(cloudAttDir(CID), 'brief.pdf'))).toBe(false);
      expect(await m.adoptDraftAttachments(UID, DRAFT, CID)).toEqual({
        ok: true, count: 1, items: [{ sourceName: 'brief.pdf', targetName: 'brief.pdf' }],
      });
      expect(fs.readFileSync(path.join(cloudAttDir(CID), 'brief.pdf'))).toEqual(pdf);
      expect(fs.existsSync(draftAttDir(DRAFT))).toBe(false);
      if (destination === 'existing attachment pool') {
        expect(fs.readFileSync(path.join(cloudAttDir(CID), 'kept.txt'), 'utf8')).toBe('existing file');
      }
    },
  );

  it('keeps both drafts retryable when selection publication fails after files were moved', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'same.txt', Buffer.from('existing draft'));
    await m.uploadAttachment(UID, DRAFT, 'same.txt', Buffer.from('new draft'));
    expect(m.saveGeneratedMediaAttachment(UID, DRAFT, MP4_FTYP, 'preview.mp4', 'video').ok).toBe(true);
    const original = mutableFs.writeFileSync;
    const fault = vi.spyOn(mutableFs, 'writeFileSync').mockImplementation((target, ...args: any[]) => {
      if (typeof target === 'string' && path.dirname(target) === attDir()
          && path.basename(target).startsWith('.selected-attachments.json.')) {
        throw Object.assign(new Error('Controlled adoption ownership failure'), { code: 'ENOSPC' });
      }
      return (original as any)(target, ...args);
    });
    syncBuiltinESMExports();
    try {
      expect(await m.adoptDraftAttachments(UID, DRAFT, CID)).toMatchObject({ ok: false });
      expect(m.listPendingAttachments(UID, CID).map(item => item.name)).toEqual(['same.txt']);
      expect(m.listPendingAttachments(UID, DRAFT).map(item => item.name)).toEqual(['same.txt']);
      expect(fs.readFileSync(path.join(attDir(), 'same.txt'), 'utf8')).toBe('existing draft');
      expect(fs.readFileSync(path.join(draftAttDir(DRAFT), 'same.txt'), 'utf8')).toBe('new draft');
      expect(fs.readFileSync(path.join(draftAttDir(DRAFT), 'preview.mp4'))).toEqual(MP4_FTYP);
      expect(m.listAttachments(UID, CID).map(item => item.name)).toEqual(['same.txt']);
      expect(fs.existsSync(path.join(attDir(), '.generated-attachments.json'))).toBe(false);
    } finally { fault.mockRestore(); syncBuiltinESMExports(); }
    const retry = await m.adoptDraftAttachments(UID, DRAFT, CID);
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(m.listPendingAttachments(UID, CID).map(item => item.name).sort())
      .toEqual(['same.txt', retry.items.find(item => item.sourceName === 'same.txt')!.targetName].sort());
  });

  it('adopts the intact draft after a transient Windows lock releases on the event loop', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, DRAFT, 'note.txt', Buffer.from('draft survives the lock'));
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const actualPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let locked = true;
    let attempts = 0;
    const checkLock = (from: fs.PathLike) => {
      if (String(from) !== draftAttDir(DRAFT)) return;
      attempts += 1;
      if (locked) {
        setTimeout(() => { locked = false; }, 0);
        throw Object.assign(new Error('transient Windows directory lock'), { code: 'EPERM' });
      }
    };
    vi.resetModules();
    vi.doMock('node:fs', () => ({ ...actualFs, renameSync: (from, to) => {
      checkLock(from);
      return actualFs.renameSync(from, to);
    } }));
    vi.doMock('node:fs/promises', () => ({ ...actualPromises, rename: async (from, to) => {
      checkLock(from);
      return actualPromises.rename(from, to);
    } }));
    try {
      const lockedModule = await loadMod();
      const result = await lockedModule.adoptDraftAttachments(UID, DRAFT, CID);
      expect(result).toMatchObject({ ok: true, count: 1, items: [{ sourceName: 'note.txt', targetName: 'note.txt' }] });
      expect(attempts).toBeGreaterThan(1);
      expect(locked).toBe(false);
      expect(fs.readFileSync(path.join(cloudAttDir(CID), 'note.txt'), 'utf8')).toBe('draft survives the lock');
      expect(fs.existsSync(draftAttDir(DRAFT))).toBe(false);
    } finally {
      vi.doUnmock('node:fs');
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it('leaves the complete draft recoverable when the Windows lock persists', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, DRAFT, 'note.txt', Buffer.from('recoverable draft'));
    const actualPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let attempts = 0;
    vi.resetModules();
    vi.doMock('node:fs/promises', () => ({ ...actualPromises, rename: async (from, to) => {
      if (String(from) === draftAttDir(DRAFT)) {
        attempts += 1;
        throw Object.assign(new Error('persistent Windows directory lock'), { code: 'EPERM' });
      }
      return actualPromises.rename(from, to);
    } }));
    try {
      const lockedModule = await loadMod();
      expect(await lockedModule.adoptDraftAttachments(UID, DRAFT, CID)).toMatchObject({ ok: false });
      expect(attempts).toBeGreaterThan(1);
      expect(fs.readdirSync(draftAttDir(DRAFT))).toEqual(['.selected-attachments.json', 'note.txt']);
      expect(fs.readFileSync(path.join(draftAttDir(DRAFT), 'note.txt'), 'utf8')).toBe('recoverable draft');
      expect(fs.existsSync(cloudAttDir(CID))).toBe(false);
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it('consumes a shared draft only once across concurrent adoptions', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, DRAFT, 'note.txt', Buffer.from('one complete attachment'));
    const results = await Promise.all([
      m.adoptDraftAttachments(UID, DRAFT, CID),
      m.adoptDraftAttachments(UID, DRAFT, 'other-conversation'),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(results.map((result) => result.ok ? result.count : -1).sort()).toEqual([0, 1]);
    const destinations = [CID, 'other-conversation'].filter((cid) => fs.existsSync(cloudAttDir(cid)));
    expect(destinations).toHaveLength(1);
    expect(fs.readFileSync(path.join(cloudAttDir(destinations[0]), 'note.txt'), 'utf8')).toBe('one complete attachment');
    expect(fs.existsSync(draftAttDir(DRAFT))).toBe(false);
  });

  it('renames draft dir to target cid when target does not exist', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, DRAFT, 'note.txt', Buffer.from('hi'));
    await m.uploadAttachment(UID, DRAFT, 'doc.pdf', makeMinimalPdf(['p1']));
    expect(fs.existsSync(draftAttDir(DRAFT))).toBe(true);
    expect(fs.existsSync(cloudAttDir(DRAFT))).toBe(false);

    const r = await m.adoptDraftAttachments(UID, DRAFT, CID);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.count).toBe(2);
    expect(fs.existsSync(draftAttDir(DRAFT))).toBe(false);
    expect(fs.existsSync(path.join(cloudAttDir(CID), 'note.txt'))).toBe(true);
    expect(fs.existsSync(path.join(cloudAttDir(CID), 'doc.pdf'))).toBe(true);
  });

  it('returns count=0 without error when draft dir is absent', async () => {
    const m = await loadMod();
    const r = await m.adoptDraftAttachments(UID, DRAFT, CID);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.count).toBe(0);
  });

  it('rejects same src == dst', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, DRAFT, 'a.txt', Buffer.from('x'));
    const r = await m.adoptDraftAttachments(UID, DRAFT, DRAFT);
    expect(r.ok).toBe(false);
  });

  it('merges into existing target dir without overwriting unrelated files', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'kept.txt', Buffer.from('kept'));
    await m.uploadAttachment(UID, DRAFT, 'new.txt', Buffer.from('fresh'));
    const r = await m.adoptDraftAttachments(UID, DRAFT, CID);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(fs.existsSync(path.join(cloudAttDir(CID), 'kept.txt'))).toBe(true);
    expect(fs.existsSync(path.join(cloudAttDir(CID), 'new.txt'))).toBe(true);
    expect(fs.existsSync(draftAttDir(DRAFT))).toBe(false);
  });

  it('rolls back earlier moves when merging the whole draft fails midway', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'kept.txt', Buffer.from('kept'));
    await m.uploadAttachment(UID, DRAFT, 'first.txt', Buffer.from('first'));
    await m.uploadAttachment(UID, DRAFT, 'second.txt', Buffer.from('second'));

    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    let forwardMove = 0;
    const isForwardMove = (from: fs.PathLike, to: fs.PathLike) => (
      String(from).startsWith(draftAttDir(DRAFT) + path.sep)
      && String(to).startsWith(cloudAttDir(CID) + path.sep)
    );
    const actualPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const rename = vi.fn(async (from: fs.PathLike, to: fs.PathLike) => {
      if (isForwardMove(from, to)) {
        forwardMove += 1;
        if (forwardMove === 2) throw Object.assign(new Error('forced cross-device move'), { code: 'EXDEV' });
      }
      return actualPromises.rename(from, to);
    });
    const copyFileSync = vi.fn((from: fs.PathLike, to: fs.PathLike, mode?: number) => {
      if (isForwardMove(from, to) && forwardMove === 2) {
        throw new Error('forced copy failure');
      }
      return actualFs.copyFileSync(from, to, mode);
    });
    vi.resetModules();
    vi.doMock('node:fs', () => ({ ...actualFs, copyFileSync }));
    vi.doMock('node:fs/promises', () => ({ ...actualPromises, rename }));

    try {
      const moduleWithFailingMove = await loadMod();
      const result = await moduleWithFailingMove.adoptDraftAttachments(UID, DRAFT, CID);

      expect(result.ok).toBe(false);
      expect(fs.readdirSync(draftAttDir(DRAFT)).sort()).toEqual(['.selected-attachments.json', 'first.txt', 'second.txt']);
      expect(fs.readdirSync(cloudAttDir(CID))).toEqual(['.selected-attachments.json', 'kept.txt']);
    } finally {
      vi.doUnmock('node:fs');
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it('preserves both files when a draft name collides with the target conversation', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'same-name.txt', Buffer.from('existing conversation file'));
    await m.uploadAttachment(UID, DRAFT, 'same-name.txt', Buffer.from('new draft file'));

    const r = await m.adoptDraftAttachments(UID, DRAFT, CID);

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.count).toBe(1);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].sourceName).toBe('same-name.txt');
    expect(r.items[0].targetName).not.toBe('same-name.txt');
    const names = fs.readdirSync(cloudAttDir(CID)).filter((name) => !name.startsWith('.'));
    expect(names).toHaveLength(2);
    expect(fs.readFileSync(path.join(cloudAttDir(CID), 'same-name.txt'), 'utf8'))
      .toBe('existing conversation file');
    expect(fs.readFileSync(path.join(cloudAttDir(CID), r.items[0].targetName), 'utf8'))
      .toBe('new draft file');
    expect(names.map((name) => fs.readFileSync(path.join(cloudAttDir(CID), name), 'utf8')).sort())
      .toEqual(['existing conversation file', 'new draft file']);
    expect(fs.existsSync(draftAttDir(DRAFT))).toBe(false);
  });

  it('migrates legacy cloud draft attachments back to local storage on access', async () => {
    const m = await loadMod();
    fs.mkdirSync(cloudAttDir(DRAFT), { recursive: true });
    fs.writeFileSync(path.join(cloudAttDir(DRAFT), 'legacy.txt'), 'old draft');

    const items = m.listPendingAttachments(UID, DRAFT);
    expect(items.map((i) => i.name)).toEqual(['legacy.txt']);
    expect(fs.existsSync(path.join(draftAttDir(DRAFT), 'legacy.txt'))).toBe(true);
    expect(fs.existsSync(cloudAttDir(DRAFT))).toBe(false);
  });

  it('preserves legacy dedicated drafts when they merge into a newer local selection with a filename collision', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, DRAFT, 'same.txt', Buffer.from('local draft'));
    fs.mkdirSync(cloudAttDir(DRAFT), { recursive: true });
    fs.writeFileSync(path.join(cloudAttDir(DRAFT), 'same.txt'), 'legacy draft');
    const pending = m.listPendingAttachments(UID, DRAFT);
    expect(pending).toHaveLength(2);
    expect(pending.map(item => fs.readFileSync(path.join(draftAttDir(DRAFT), item.name), 'utf8')).sort())
      .toEqual(['legacy draft', 'local draft']);
    vi.resetModules();
    const restored = await loadMod();
    expect(restored.listPendingAttachments(UID, DRAFT)).toHaveLength(2);
    expect(await restored.adoptDraftAttachments(UID, DRAFT, CID)).toMatchObject({ ok: true, count: 2 });
    expect(restored.listPendingAttachments(UID, CID)).toHaveLength(2);
  });
});

describe('chat_attachments › resolveAttachmentAbsPath', () => {
  it('returns absolute path + kind for a well-formed lookup', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'chart.png', await makePng());
    const r = m.resolveAttachmentAbsPath(UID, CID, 'chart.png');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('image');
    // Absolute path must live under the <cid>/ dir. An attacker who
    // passed `../other/file.png` would slip above it; `path.relative`
    // below would start with `..`.
    expect(path.isAbsolute(r.absPath)).toBe(true);
    expect(r.absPath).toBe(path.join(attDir(), 'chart.png'));
  });

  it('blocks path separators in the name (surface layer catches traversal)', async () => {
    const m = await loadMod();
    const r = m.resolveAttachmentAbsPath(UID, CID, '../escape.png');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
  });

  it('rejects names that start with a dot (hides cache/preview siblings)', async () => {
    const m = await loadMod();
    const r = m.resolveAttachmentAbsPath(UID, CID, '.chart.png.preview.jpg');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
  });

  it('refuses non-whitelisted extensions', async () => {
    const m = await loadMod();
    const r = m.resolveAttachmentAbsPath(UID, CID, 'program.exe');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
  });

  it('returns not_found when the file is absent on disk', async () => {
    const m = await loadMod();
    const r = m.resolveAttachmentAbsPath(UID, CID, 'ghost.png');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('not_found');
  });

  it('refuses invalid cids', async () => {
    const m = await loadMod();
    const r = m.resolveAttachmentAbsPath(UID, '../other', 'a.png');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
  });
});

describe('chat_attachments › mediaMimeFor', () => {
  it('maps image + video + audio extensions to standard MIME types', async () => {
    const m = await loadMod();
    expect(m.mediaMimeFor('a.png')).toBe('image/png');
    expect(m.mediaMimeFor('a.jpg')).toBe('image/jpeg');
    expect(m.mediaMimeFor('a.jpeg')).toBe('image/jpeg');
    expect(m.mediaMimeFor('a.webp')).toBe('image/webp');
    expect(m.mediaMimeFor('a.gif')).toBe('image/gif');
    expect(m.mediaMimeFor('clip.mp4')).toBe('video/mp4');
    expect(m.mediaMimeFor('clip.webm')).toBe('video/webm');
    expect(m.mediaMimeFor('clip.mov')).toBe('video/quicktime');
    expect(m.mediaMimeFor('clip.m4v')).toBe('video/x-m4v');
    expect(m.mediaMimeFor('clip.ogv')).toBe('video/ogg');
    expect(m.mediaMimeFor('voice.mp3')).toBe('audio/mpeg');
    expect(m.mediaMimeFor('voice.wav')).toBe('audio/wav');
    expect(m.mediaMimeFor('voice.ogg')).toBe('audio/ogg');
    expect(m.mediaMimeFor('voice.opus')).toBe('audio/ogg');
    expect(m.mediaMimeFor('voice.m4a')).toBe('audio/mp4');
    expect(m.mediaMimeFor('voice.aac')).toBe('audio/aac');
    expect(m.mediaMimeFor('voice.flac')).toBe('audio/flac');
  });

  it('falls back to octet-stream for unknown extensions', async () => {
    const m = await loadMod();
    // NB: caller is expected to gate on the whitelist before calling — this
    // is the end-of-line safety net, not the first check.
    expect(m.mediaMimeFor('weird.bin')).toBe('application/octet-stream');
  });

  it('keeps SVG MIME support local-display-only', async () => {
    const m = await loadMod();
    expect(m.ALLOWED_EXTENSIONS.has('.svg')).toBe(false);
    expect(m.mediaMimeFor('contact-sheet.svg')).toBe('application/octet-stream');
    expect(m.localMediaMimeFor('contact-sheet.svg')).toBe('image/svg+xml');
  });
});

describe('chat_attachments › resolveLocalMediaPath', () => {
  // Unlike resolveAttachmentAbsPath (per-cid, strict filename validation),
  // this variant serves the `chat-media://local/…` route: any abs path on
  // the user's machine, gated only by extension whitelist + existence +
  // size. The threat model assumes the user trusts their own LLM — there
  // is no directory whitelist.
  async function setup() {
    const mod = await loadMod();
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-localmedia-'));
    return { mod, sandbox };
  }

  it('accepts an existing image at an arbitrary abs path', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'shot.png');
    fs.writeFileSync(p, await makePng());
    const r = mod.resolveLocalMediaPath(p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('image');
    expect(r.absPath).toBe(path.resolve(p));
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('accepts a passive local SVG for display without adding SVG to attachment uploads', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'contact-sheet.svg');
    fs.writeFileSync(p, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/><image href="01-frame.png"/></svg>');
    const r = mod.resolveLocalMediaPath(p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('image');
    expect(r.absPath).toBe(path.resolve(p));
    expect(mod.ALLOWED_EXTENSIONS.has('.svg')).toBe(false);
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it.each([
    ['apng', 'image', 'image/apng'], ['jpe', 'image', 'image/jpeg'],
    ['jfif', 'image', 'image/jpeg'], ['avif', 'image', 'image/avif'],
    ['bmp', 'image', 'image/bmp'], ['ico', 'image', 'image/x-icon'],
    ['oga', 'audio', 'audio/ogg'], ['weba', 'audio', 'audio/webm'],
  ])('serves local .%s previews with the correct kind, MIME and size limit', async (ext, kind, mime) => {
    const { mod, sandbox } = await setup();
    try {
      const p = path.join(sandbox, `preview.${ext}`);
      fs.writeFileSync(p, 'fixture');
      expect(mod.resolveLocalMediaPath(p)).toMatchObject({ ok: true, kind });
      expect(mod.localMediaMimeFor(p)).toBe(mime);
      // Sparse files exercise admission without allocating large payloads.
      // Images are decoded whole and keep their cap; audio streams in ranges.
      fs.truncateSync(p, (kind === 'image' ? 20 : 50) * 1024 * 1024 + 1);
      expect(mod.resolveLocalMediaPath(p).ok).toBe(kind !== 'image');
    } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
  });

  it('inlines relative raster references when serving a legacy local SVG', async () => {
    const { mod, sandbox } = await setup();
    const frame = path.join(sandbox, '01-frame.png');
    fs.writeFileSync(frame, await makePng());
    const p = path.join(sandbox, 'contact-sheet.svg');
    fs.writeFileSync(p, '<svg xmlns="http://www.w3.org/2000/svg"><image href="01-frame.png"/></svg>');
    const r = mod.materializeLocalDisplaySvg(p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body).toContain('href="data:image/png;base64,');
    expect(r.body).not.toContain('href="01-frame.png"');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('rejects a legacy SVG raster symlink escape and recovers with a local image', async () => {
    const { mod, sandbox } = await setup();
    try {
      const folder = path.join(sandbox, 'sheet');
      fs.mkdirSync(folder);
      const outside = path.join(sandbox, 'outside.png');
      const bytes = await makePng();
      fs.writeFileSync(outside, bytes);
      const linked = path.join(folder, 'frame.png');
      fs.symlinkSync(outside, linked);
      const svg = path.join(folder, 'contact-sheet.svg');
      fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"><image href="frame.png"/></svg>');
      expect(mod.materializeLocalDisplaySvg(svg)).toEqual({
        ok: false, code: 'bad_input', error: 'SVG image reference escapes its directory',
      });
      expect(fs.readFileSync(outside)).toEqual(bytes);
      fs.unlinkSync(linked);
      fs.writeFileSync(linked, bytes);
      const recovered = mod.materializeLocalDisplaySvg(svg);
      expect(recovered.ok).toBe(true);
      if (recovered.ok) expect(recovered.body).toContain('href="data:image/png;base64,');
    } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
  });

  it('does not let legacy SVG image references escape their directory', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'contact-sheet.svg');
    fs.writeFileSync(p, '<svg xmlns="http://www.w3.org/2000/svg"><image href="../outside.png"/></svg>');
    const r = mod.materializeLocalDisplaySvg(p);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
    expect(r.error).toBe('SVG image reference escapes its directory');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it.each([
    ['frame 01.png', 'frame%2001.png'],
    ['帧#01.png', '%E5%B8%A7%2301.png'],
    ['frame%20.png', 'frame%2520.png?revision=1'],
  ])('embeds the exact raster bytes named by the SVG URL %s', async (name, href) => {
    const mod = await loadMod();
    const directory = path.join(tmpDir, 'svg-urls');
    fs.mkdirSync(directory);
    const bytes = await makePng();
    fs.writeFileSync(path.join(directory, name), bytes);
    const file = path.join(directory, 'sheet.svg');
    const source = `<svg xmlns="http://www.w3.org/2000/svg"><image href="${href}"/></svg>`;
    fs.writeFileSync(file, source);

    const result = mod.materializeLocalDisplaySvg(file);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toBe(`<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,${bytes.toString('base64')}"/></svg>`);
    expect(fs.readFileSync(file, 'utf8')).toBe(source);
    expect(fs.readFileSync(path.join(directory, name))).toEqual(bytes);
  });

  it.each(['%2e%2e/outside.png', '..%2foutside.png', 'broken%ZZ.png'])(
    'rejects an escaping or malformed SVG URL %s without returning file bytes', async (href) => {
      const mod = await loadMod();
      const directory = path.join(tmpDir, 'svg-urls');
      fs.mkdirSync(directory);
      const bytes = await makePng();
      fs.writeFileSync(path.join(tmpDir, 'outside.png'), bytes);
      const file = path.join(directory, 'sheet.svg');
      fs.writeFileSync(file, `<svg xmlns="http://www.w3.org/2000/svg"><image href="${href}"/></svg>`);
      const result = mod.materializeLocalDisplaySvg(file);
      expect(result).toMatchObject({ ok: false, code: 'bad_input' });
      expect(result).not.toHaveProperty('body');
      expect(fs.readFileSync(path.join(tmpDir, 'outside.png'))).toEqual(bytes);
    },
  );

  it.each([
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>unsafe</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/x.png"/></svg>',
  ])('rejects active or remote local SVG content', async (svg) => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'unsafe.svg');
    fs.writeFileSync(p, svg);
    const r = mod.resolveLocalMediaPath(p);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
    expect(r.error).toBe('unsafe SVG content');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('accepts a video file and reports kind="video"', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'clip.mp4');
    fs.writeFileSync(p, Buffer.from('fake-bytes'));
    const r = mod.resolveLocalMediaPath(p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('video');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('accepts an audio file and reports kind="audio"', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'voice.mp3');
    fs.writeFileSync(p, Buffer.from('fake-bytes'));
    const r = mod.resolveLocalMediaPath(p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('audio');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('rejects relative paths', async () => {
    const { mod } = await setup();
    const r = mod.resolveLocalMediaPath('./foo.png');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
  });

  it('rejects non-media extensions even when file exists', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'secret.txt');
    fs.writeFileSync(p, 'hi');
    const r = mod.resolveLocalMediaPath(p);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    // Bad extension is resolved before the FS stat, so the error code is
    // bad_input rather than not_found.
    expect(r.code).toBe('bad_input');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('returns not_found when the file is absent', async () => {
    const { mod, sandbox } = await setup();
    const r = mod.resolveLocalMediaPath(path.join(sandbox, 'ghost.png'));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('not_found');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('returns not_found when the path points at a directory', async () => {
    const { mod, sandbox } = await setup();
    // Name a directory so its extension is `.png` — otherwise extension
    // gating trips first; we specifically want to exercise the stat branch.
    const p = path.join(sandbox, 'dir.png');
    fs.mkdirSync(p);
    const r = mod.resolveLocalMediaPath(p);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('not_found');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('rejects images over the image size cap', async () => {
    const { mod, sandbox } = await setup();
    // Image cap is 20MB. Allocate 1 byte over.
    const p = path.join(sandbox, 'huge.png');
    fs.writeFileSync(p, Buffer.alloc(20 * 1024 * 1024 + 1));
    const r = mod.resolveLocalMediaPath(p);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('too_large');
    expect(await mod.diagnoseMediaFile(UID, { localPath: p })).toMatchObject({ diagnosis: 'too_large' });
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('shows local video and audio of any size, since they stream in ranges', async () => {
    // A 275 MB VideoStudio render stayed blank in chat and on the canvas
    // under the old 200 MB video cap (2026-11-21).
    const { mod, sandbox } = await setup();
    for (const [name, bytes, kind] of [
      ['render.mp4', 3 * 1024 * 1024 * 1024, 'video'],
      ['voice.wav', 60 * 1024 * 1024, 'audio'],
    ] as const) {
      const p = path.join(sandbox, name);
      fs.closeSync(fs.openSync(p, 'w'));
      fs.truncateSync(p, bytes);
      expect(mod.resolveLocalMediaPath(p), name).toMatchObject({ ok: true, kind });
      expect(await mod.diagnoseMediaFile(UID, { localPath: p }), name).toMatchObject({ diagnosis: 'stat_available' });
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('rejects empty string', async () => {
    const { mod } = await setup();
    const r = mod.resolveLocalMediaPath('');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
  });
});

describe('chat_attachments › resolveLocalPreviewPath', () => {
  // Preview-doc sibling of resolveLocalMediaPath: accepts pdf / html / htm
  // at arbitrary abs paths so the renderer can render LLM-produced docs
  // inline. No size cap (Chromium streams through serveFileRange).
  async function setup() {
    const mod = await loadMod();
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-localpreview-'));
    return { mod, sandbox };
  }

  it('accepts an existing pdf at an arbitrary abs path', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'doc.pdf');
    fs.writeFileSync(p, makeMinimalPdf(['hi']));
    const r = mod.resolveLocalPreviewPath(p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('pdf');
    expect(r.absPath).toBe(path.resolve(p));
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('accepts .html and reports kind="html"', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'page.html');
    fs.writeFileSync(p, '<!doctype html><h1>ok</h1>');
    const r = mod.resolveLocalPreviewPath(p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('html');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('also accepts the .htm spelling', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'old.htm');
    fs.writeFileSync(p, '<html></html>');
    const r = mod.resolveLocalPreviewPath(p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('html');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('rejects image / video extensions (those belong to resolveLocalMediaPath)', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'photo.png');
    fs.writeFileSync(p, await makePng());
    const r = mod.resolveLocalPreviewPath(p);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('rejects relative paths', async () => {
    const { mod } = await setup();
    const r = mod.resolveLocalPreviewPath('./foo.pdf');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('bad_input');
  });

  it('returns not_found when the file is absent', async () => {
    const { mod, sandbox } = await setup();
    const r = mod.resolveLocalPreviewPath(path.join(sandbox, 'ghost.pdf'));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('not_found');
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('imposes no size cap (very-large pdfs accepted — Chromium streams)', async () => {
    const { mod, sandbox } = await setup();
    const p = path.join(sandbox, 'big.pdf');
    // 60 MB — above any existing image / docx cap. The preview path has
    // no cap by design; if a cap were silently reintroduced this would
    // start failing.
    fs.writeFileSync(p, Buffer.alloc(60 * 1024 * 1024));
    const r = mod.resolveLocalPreviewPath(p);
    expect(r.ok).toBe(true);
    fs.rmSync(sandbox, { recursive: true, force: true });
  });
});

describe('chat_attachments › mediaMimeFor (preview docs)', () => {
  // Existing media MIME coverage already exists earlier in the file; this
  // describe pins the preview-doc additions so a renamed handler doesn't
  // silently downgrade pdf / html to octet-stream.
  it('returns application/pdf for .pdf', async () => {
    const m = await loadMod();
    expect(m.mediaMimeFor('report.pdf')).toBe('application/pdf');
  });
  it('returns text/html for .html and .htm', async () => {
    const m = await loadMod();
    expect(m.mediaMimeFor('page.html')).toBe('text/html');
    expect(m.mediaMimeFor('old.htm')).toBe('text/html');
  });
});

describe('chat_attachments › buildAttachmentManifest', () => {
  it('keeps filenames, image ordinals and vision pixels aligned in user order after draft adoption', async () => {
    const m = await loadMod();
    const names = ['z-red.png', 'a-green.png', 'm-blue.png'];
    const colors = [0xDC2020FF, 0x20B040FF, 0x2040DCFF];
    for (const index of [2, 1, 0]) await m.uploadAttachment(UID, 'main_chat', names[index], await makePng(colors[index]));
    expect(await m.adoptDraftAttachments(UID, 'main_chat', CID)).toMatchObject({ ok: true });
    const { Jimp } = await import('jimp' as any);
    const r = await m.buildAttachmentManifest(UID, CID, names);
    expect([...r.manifest.matchAll(/<file name="([^"]+)"[^>]*image_order="(\d+)"/g)].map((match) => [match[1], Number(match[2])]))
      .toEqual([['z-red.png', 1], ['a-green.png', 2], ['m-blue.png', 3]]);
    expect(r.images).toHaveLength(3);
    for (let i = 0; i < colors.length; i += 1) {
      const image: any = await Jimp.read(Buffer.from(r.images[i].data, 'base64'));
      const pixel = image.getPixelColor(0, 0);
      for (const shift of [24, 16, 8]) expect(Math.abs(((pixel >>> shift) & 255) - ((colors[i] >>> shift) & 255))).toBeLessThan(15);
    }
  });

  it('routes current and earlier ZIPs to listing and selective reads without inlining bytes or assuming import', async () => {
    const m = await loadMod();
    const opaqueBytes = Buffer.from('PK\u0003\u0004private-package-body');
    await m.uploadAttachment(UID, CID, 'skills.zip', opaqueBytes);
    const r = await m.buildAttachmentManifest(UID, CID, ['skills.zip']);

    await recordSentAttachments(['skills.zip']);
    const history = await m.buildConversationAttachmentIndex(UID, CID);
    for (const payload of [r.manifest, history]) {
      expect(payload).toContain(path.join(attDir(), 'skills.zip'));
      expect(payload).toMatch(/<file[^>]*name="skills\.zip"[^>]*kind="archive"[^>]*inline="false"/);
      expect(payload).toMatch(/read_files.*list.*archive_entry/);
      expect(payload).toMatch(/explicit.*Skill/i);
      expect(payload).toMatch(/3D/);
      expect(payload).not.toMatch(/opaque|model_readable="false"|do not call read_files|private-package-body/i);
    }
    expect(r.images).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.metadata).toEqual({ hasAttachments: true, attachmentTypes: ['archive'] });
  });

  it('emits text entry with total_chars (cheap stat, no body leak)', async () => {
    const m = await loadMod();
    const body = 'hello world';
    await m.uploadAttachment(UID, CID, 'notes.txt', Buffer.from(body, 'utf8'));
    const r = await m.buildAttachmentManifest(UID, CID, ['notes.txt']);
    expect(r.manifest).toContain('<attachments>');
    expect(r.manifest).toContain('name="notes.txt"');
    expect(r.manifest).toContain('kind="text"');
    expect(r.manifest).toContain(`total_chars="${body.length}"`);
    expect(r.manifest).toContain('host-validated paths are authoritative and readable');
    expect(r.manifest).toContain('call read_files with the exact path directly');
    expect(r.manifest).not.toContain('archive_entry');
    // bytes attribute removed — model only sees chars.
    expect(r.manifest).not.toMatch(/bytes="/);
    // No body / chunks / preview leakage.
    expect(r.manifest).toContain('/>');
    expect(r.manifest).not.toContain('chunks=');
    expect(r.manifest).not.toContain('preview=');
    expect(r.manifest).not.toContain(body);
    expect(r.images).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.metadata).toEqual({ hasAttachments: true, attachmentTypes: ['text'] });
  });

  it('emits PDF entry WITHOUT total_chars when never extracted (no eager work)', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'paper.pdf', makeMinimalPdf(['alpha', 'beta']));
    const r = await m.buildAttachmentManifest(UID, CID, ['paper.pdf']);
    expect(r.manifest).toContain('name="paper.pdf"');
    expect(r.manifest).toContain('kind="pdf"');
    expect(r.manifest).not.toMatch(/paper\.pdf[^>]*total_chars=/);
    expect(r.manifest).not.toMatch(/bytes="/);
    expect(r.manifest).not.toContain('chunks=');
    expect(r.metadata).toEqual({ hasAttachments: true, attachmentTypes: ['pdf'] });
  });

  it('emits modern Office entries WITHOUT total_chars when never extracted', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'scores.xlsx', makeMinimalXlsx({ rows: [['Name'], ['Ada']] }));
    await m.uploadAttachment(UID, CID, 'slides.pptx', makeMinimalPptx({ slides: [['Roadmap']] }));

    const r = await m.buildAttachmentManifest(UID, CID, ['scores.xlsx', 'slides.pptx']);

    expect(r.manifest).toContain('name="scores.xlsx"');
    expect(r.manifest).toContain('kind="spreadsheet"');
    expect(r.manifest).not.toMatch(/scores\.xlsx[^>]*total_chars=/);
    expect(r.manifest).toContain('name="slides.pptx"');
    expect(r.manifest).toContain('kind="presentation"');
    expect(r.manifest).not.toMatch(/slides\.pptx[^>]*total_chars=/);
    expect(r.skipped).toEqual([]);
    expect(r.metadata).toEqual({ hasAttachments: true, attachmentTypes: ['spreadsheet', 'presentation'] });
  });

  it('emits PDF entry WITH total_chars when cache already exists', async () => {
    const m = await loadMod();
    const indexer = await import('../../../src/main/features/file_indexer');
    const { chatAttachmentDir } = await import('../../../src/main/paths');
    await m.uploadAttachment(UID, CID, 'cached.pdf', makeMinimalPdf(['one', 'two']));
    const abs = path.join(chatAttachmentDir(UID, CID), 'cached.pdf');
    // Pre-stat so the manifest picks up total_chars from cache.
    await indexer.statFile(UID, abs);
    const r = await m.buildAttachmentManifest(UID, CID, ['cached.pdf']);
    expect(r.manifest).toMatch(/cached\.pdf[^>]*total_chars="\d+"/);
  });

  it('emits modern Office entries WITH total_chars when cache already exists', async () => {
    const m = await loadMod();
    const indexer = await import('../../../src/main/features/file_indexer');
    const { chatAttachmentDir } = await import('../../../src/main/paths');
    await m.uploadAttachment(UID, CID, 'cached.xlsx', makeMinimalXlsx({ rows: [['Name'], ['Ada']] }));
    await m.uploadAttachment(UID, CID, 'cached.pptx', makeMinimalPptx({ slides: [['Roadmap']] }));
    await indexer.statFile(UID, path.join(chatAttachmentDir(UID, CID), 'cached.xlsx'));
    await indexer.statFile(UID, path.join(chatAttachmentDir(UID, CID), 'cached.pptx'));

    const r = await m.buildAttachmentManifest(UID, CID, ['cached.xlsx', 'cached.pptx']);

    expect(r.manifest).toMatch(/cached\.xlsx[^>]*total_chars="\d+"/);
    expect(r.manifest).toMatch(/cached\.pptx[^>]*total_chars="\d+"/);
  });

  it('skips legacy Office names if a stale caller tries to build a manifest for them', async () => {
    const m = await loadMod();

    const r = await m.buildAttachmentManifest(UID, CID, ['old.doc']);

    expect(r.manifest).toBe('');
    expect(r.images).toEqual([]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].name).toBe('old.doc');
    expect(r.skipped[0].reason).toMatch(/unsupported|不支持|未対応/i);
  });

  it('surfaces a video attachment in the manifest by path with model_readable="false" (usable by media tools, not skipped)', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'clip.mp4', Buffer.from('fake-bytes'));
    const r = await m.buildAttachmentManifest(UID, CID, ['clip.mp4']);
    // Not vision input, but the path IS surfaced so an agent can probe /
    // transcribe / extract frames instead of giving up on the clip ([474]).
    expect(r.manifest).toMatch(/<file[^>]*name="clip\.mp4"[^>]*kind="video"[^>]*model_readable="false"/);
    expect(r.manifest).toMatch(/path="[^"]+"/);
    expect(r.manifest).toMatch(/media tools/i); // the how-to-read note is present
    // Not inline vision bytes, and NOT dropped to skipped anymore.
    expect(r.images).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.metadata).toEqual({ hasAttachments: true, attachmentTypes: ['video'] });
  });

  it('surfaces an audio attachment in the manifest by path with model_readable="false"', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'voice.mp3', Buffer.from('fake-bytes'));
    const r = await m.buildAttachmentManifest(UID, CID, ['voice.mp3']);
    expect(r.manifest).toMatch(/<file[^>]*name="voice\.mp3"[^>]*kind="audio"[^>]*model_readable="false"/);
    expect(r.manifest).toMatch(/path="[^"]+"/);
    expect(r.images).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.metadata).toEqual({ hasAttachments: true, attachmentTypes: ['audio'] });
  });

  it('packs images into images[] and marks model-bounded delivery with a stable order', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'chart.png', await makePng());
    const r = await m.buildAttachmentManifest(UID, CID, ['chart.png']);
    // Manifest entry — gives the LLM a text-side handle on the image
    // (filename + abs path) so it can answer "what did I upload" by name.
    expect(r.manifest).toMatch(/<attachments>/);
    expect(r.manifest).toMatch(/name="chart\.png"/);
    expect(r.manifest).toMatch(/kind="image"/);
    expect(r.manifest).toMatch(/attached="model-bounded"/);
    expect(r.manifest).toMatch(/image_order="1"/);
    expect(r.manifest).toContain('image delivery is bounded by the active model');
    expect(r.manifest).toContain('call read_files({"paths":[{"path":"<exact-path>"}]}) for that image, one at a time');
    // Look-alike negative: an image is candidate vision input and must NOT be
    // marked model_readable="false" like a video/audio file.
    expect(r.manifest).not.toContain('model_readable');
    // Bytes — fed to vision via ChatOptions.images on the same user turn.
    expect(r.images.length).toBe(1);
    expect(r.images[0].mediaType).toBe('image/jpeg');
    expect(r.images[0].data.length).toBeGreaterThan(100);
    expect(r.metadata).toEqual({ hasAttachments: true, attachmentTypes: ['image'] });
  });

  it('delivers valid AVIF pixels stored under a PNG attachment name without modifying the source', async () => {
    const { default: sharp } = await import('../../helpers/fixture-sharp');
    const bytes = await sharp({ create: { width: 80, height: 40, channels: 3, background: '#2050a0' } })
      .avif({ lossless: true }).toBuffer();
    const m = await loadMod();
    expect(await m.uploadAttachment(UID, CID, 'reference.png', bytes)).toMatchObject({ ok: true });
    const result = await m.buildAttachmentManifest(UID, CID, ['reference.png']);
    expect(result.skipped).toEqual([]);
    expect(result.images).toHaveLength(1);
    expect(result.manifest).toContain('name="reference.png"');
    expect(result.manifest).toContain('source_dimensions="80x40" preview_dimensions="80x40"');
    expect(result.manifest).toContain('image_order="1"');
    const { Jimp } = await import('jimp' as any);
    const image: any = await Jimp.read(Buffer.from(result.images[0].data, 'base64'));
    expect([image.bitmap.width, image.bitmap.height]).toEqual([80, 40]);
    expect(fs.readFileSync(path.join(attDir(), 'reference.png'))).toEqual(bytes);
    const { closeImageRuntime } = await import('../../../src/main/util/sharp-runtime');
    closeImageRuntime();
  });

  it('keeps over-cap images path-addressable as deferred instead of reporting them as skipped', async () => {
    const m = await loadMod();
    for (let i = 0; i < 7; i++) {
      await m.uploadAttachment(UID, CID, `img${i}.png`, await makePng(0x11223300 + i));
    }
    const r = await m.buildAttachmentManifest(
      UID, CID,
      ['img0.png', 'img1.png', 'img2.png', 'img3.png', 'img4.png', 'img5.png', 'img6.png'],
      { maxImages: 3 },
    );
    expect(r.images).toHaveLength(3);
    expect(r.manifest.match(/<file [^>]*kind="image"/g)?.length).toBe(7);
    expect(r.manifest.match(/attached="model-bounded"/g)?.length).toBe(3);
    expect(r.manifest.match(/attached="deferred"/g)?.length).toBe(4);
    expect(r.manifest).toMatch(/name="img0\.png"/);
    expect(r.manifest).toMatch(/name="img6\.png"/);
    expect(r.skipped).toEqual([]);
    expect(r.metadata).toEqual({ hasAttachments: true, attachmentTypes: ['image'] });
  });

  it.each([
    { format: 'png', label: 'small opaque', width: 240, height: 120, transparent: false },
    { format: 'png', label: 'large transparent', width: 1600, height: 800, transparent: true },
    { format: 'webp', label: 'small opaque', width: 240, height: 120, transparent: false },
    { format: 'webp', label: 'large transparent', width: 1600, height: 800, transparent: true },
  ])('preserves reference colors on first delivery and reread for $label $format images', async ({ format, width, height, transparent }) => {
    const { Jimp } = await import('jimp' as any);
    const source: any = new Jimp({ width, height, color: transparent ? 0x00000000 : 0xFFFFFFFF });
    // The source palette, not a second production transform, is the oracle.
    const palette = [0xDC2020FF, 0x20B040FF, 0x2040DCFF];
    palette.forEach((color, index) => {
      const patch: any = new Jimp({ width: width / 5, height: height / 2, color });
      source.composite(patch, Math.floor(width * (index + 0.5) / 4), height / 4);
    });
    const png: Buffer = await source.getBuffer('image/png');
    const input = format === 'webp'
      ? await (await import('../../helpers/fixture-sharp')).default(png).webp({ lossless: transparent }).toBuffer()
      : png;
    const name = `reference.${format}`;
    const m = await loadMod();
    expect(await m.uploadAttachment(UID, CID, name, input)).toMatchObject({ ok: true });
    const deferred = await m.buildAttachmentManifest(UID, CID, [name], { maxImages: 0 });
    expect(deferred.images).toEqual([]);
    expect(deferred.skipped).toEqual([]);
    expect(deferred.manifest).toContain('attached="deferred"');
    const delivered = await m.buildAttachmentManifest(UID, CID, [name]);
    expect(delivered.skipped).toEqual([]);
    expect(delivered.images).toHaveLength(1);
    expect(delivered.manifest).toContain(`name="${name}"`);
    expect(delivered.manifest).toContain(`source_dimensions="${width}x${height}" preview_dimensions="${Math.min(width, 1024)}x${Math.min(height, 512)}"`);
    const indexer = await import('../../../src/main/features/file_indexer');
    const reread = await indexer.readImageAsJpeg(UID, path.join(attDir(), name));
    for (const data of [delivered.images[0].data, reread.base64]) {
      const decoded: any = await Jimp.read(Buffer.from(data, 'base64'));
      expect(decoded.bitmap.width).toBe(Math.min(width, 1024));
      expect(decoded.bitmap.height).toBe(Math.min(height, 512));
      for (const [index, color] of palette.entries()) {
        const actual = decoded.getPixelColor(
          Math.floor(decoded.bitmap.width * ((index + 0.5) / 4 + 0.1)),
          decoded.bitmap.height / 2,
        );
        for (const shift of [24, 16, 8]) {
          expect(Math.abs(((actual >>> shift) & 0xFF) - ((color >>> shift) & 0xFF))).toBeLessThan(15);
        }
      }
      // Transparent backgrounds must still flatten onto white for JPEG.
      const background = decoded.getPixelColor(5, 5);
      for (const shift of [24, 16, 8]) expect((background >>> shift) & 0xFF).toBeGreaterThan(240);
    }
    expect(fs.readFileSync(path.join(attDir(), name))).toEqual(input);
    expect(fs.readdirSync(attDir())).toEqual(['.selected-attachments.json', name]);
  });

  it('skips missing files gracefully', async () => {
    const m = await loadMod();
    const r = await m.buildAttachmentManifest(UID, CID, ['ghost.txt']);
    expect(r.manifest).toBe('');
    expect(r.skipped.length).toBe(1);
    expect(r.skipped[0].reason).toMatch(/no longer exists|不存在/);
  });

  it.each([
    { name: 'broken.png', bytes: Buffer.from('not an image') },
    { name: 'broken.webp', bytes: Buffer.from('524946461800000057454250565038580a000000', 'hex') },
  ])('keeps valid files usable when a mixed turn contains $name', async ({ name, bytes }) => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'usable.md', Buffer.from('# usable attachment\n'));
    await m.uploadAttachment(UID, CID, name, bytes);

    const r = await m.buildAttachmentManifest(UID, CID, ['usable.md', name]);

    expect(r.manifest).toContain('name="usable.md"');
    expect(r.manifest).toContain(`<file name="${name}" path="${path.join(attDir(), name)}" kind="image" model_readable="false"/>`);
    expect(r.images).toEqual([]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]).toMatchObject({ name });
    expect(r.skipped[0].reason).toMatch(/compression failed|图片压缩失败/i);
    expect(r.metadata).toEqual({ hasAttachments: true, attachmentTypes: ['text', 'image'] });
    expect(fs.readFileSync(path.join(attDir(), name))).toEqual(bytes);
  });

  it('keeps failed images in source order without consuming vision ordinals', async () => {
    const m = await loadMod();
    const names = ['broken.png', 'red.png', 'broken.webp', 'blue.png'];
    const bytes = [Buffer.from('not an image'), await makePng(0xDC2020FF),
      Buffer.from('524946461800000057454250565038580a000000', 'hex'), await makePng(0x2040DCFF)];
    for (let i = 0; i < names.length; i++) await m.uploadAttachment(UID, CID, names[i], bytes[i]);
    const r = await m.buildAttachmentManifest(UID, CID, names);
    expect([...r.manifest.matchAll(/<file name="([^"]+)"/g)].map(match => match[1])).toEqual(names);
    expect([...r.manifest.matchAll(/<file name="([^"]+)"[^>]*image_order="(\d+)"/g)].map(match => [match[1], Number(match[2])]))
      .toEqual([['red.png', 1], ['blue.png', 2]]);
    expect(r.manifest.match(/model_readable="false"/g)).toHaveLength(2);
    expect(r.images).toHaveLength(2);
    expect(r.skipped.map(entry => entry.name)).toEqual(['broken.png', 'broken.webp']);
    const { Jimp } = await import('jimp' as any);
    for (const [i, color] of [0xDC2020FF, 0x2040DCFF].entries()) {
      const image = await Jimp.read(Buffer.from(r.images[i].data, 'base64'));
      const pixel = image.getPixelColor(0, 0);
      for (const shift of [24, 16, 8]) expect(Math.abs(((pixel >>> shift) & 255) - ((color >>> shift) & 255))).toBeLessThan(15);
    }
    for (let i = 0; i < names.length; i++) expect(fs.readFileSync(path.join(attDir(), names[i]))).toEqual(bytes[i]);

    const bounded = await m.buildAttachmentManifest(UID, CID, names, { maxImages: 1 });
    expect(bounded.images).toHaveLength(1);
    expect(bounded.skipped.map(entry => entry.name)).toEqual(['broken.png']);
    expect(bounded.manifest.match(/attached="deferred"/g)).toHaveLength(2);
    expect(bounded.manifest.match(/model_readable="false"/g)).toHaveLength(1);
    expect([...bounded.manifest.matchAll(/image_order="(\d+)"/g)].map(match => Number(match[1]))).toEqual([1]);
  });

  it('escapes a failed image name and its path in the manifest', async () => {
    const m = await loadMod();
    const name = 'broken&copy.png';
    await m.uploadAttachment(UID, CID, name, Buffer.from('not an image'));
    const r = await m.buildAttachmentManifest(UID, CID, [name]);
    expect(r.manifest).toContain('name="broken&amp;copy.png"');
    expect(r.manifest).toContain(`path="${path.join(attDir(), name).replace(/&/g, '&amp;')}"`);
    expect(r.manifest).toContain('kind="image" model_readable="false"');
    expect(r.manifest).not.toMatch(/image_order=|attached="model-bounded"/);
    expect(r.images).toEqual([]);
    expect(r.skipped.map(entry => entry.name)).toEqual([name]);
  });
});

async function recordSentAttachments(attachments: string[]) {
  const { appendJsonl } = await import('../../../src/main/storage');
  const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
  await appendJsonl(conversationMessageReadFile(UID, CID), { from: 'user', text: 'Sent files', attachments });
}

describe('chat_attachments › buildConversationAttachmentIndex', () => {
  it('keeps drafts, cancelled uploads and unrelated files out of history before applying its limit', async () => {
    const m = await loadMod();
    for (const name of ['a-draft.txt', 'b-cancelled.txt', 'z-sent.txt']) {
      expect(await m.uploadAttachment(UID, CID, name, Buffer.from(name))).toMatchObject({ ok: true });
    }
    await m.releaseAttachmentSelections(UID, CID, ['b-cancelled.txt']);
    expect(await m.buildConversationAttachmentIndex(UID, CID)).toBe('');
    await recordSentAttachments(['z-sent.txt']);
    const { appendJsonl } = await import('../../../src/main/storage');
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageReadFile(UID, CID);
    await appendJsonl(file, { from: 'user', text: 'chat-media://cid/' + CID + '/a-draft.txt',
      references: [{ source_cid: 'elsewhere', attachments: [{ name: 'b-cancelled.txt' }] }] });
    fs.appendFileSync(file, '{}\n'.repeat(260));
    fs.writeFileSync(path.join(attDir(), 'c-orphan.txt'), 'unclaimed');
    const index = await m.buildConversationAttachmentIndex(UID, CID, { maxFiles: 1 });
    expect(index).toContain('z-sent.txt');
    expect(index).not.toMatch(/draft|cancelled|orphan|omitted/);
    expect(m.listAttachments(UID, CID)).toHaveLength(4);
  });

  it('returns an empty index when local history fails, then recovers sent quotes', async () => {
    const logger = await import('../../../src/main/logger');
    const original = logger.createLogger;
    const warn = vi.fn();
    vi.spyOn(logger, 'createLogger').mockImplementation(scope => scope === 'chat_attachments'
      ? { ...original(scope), warn } : original(scope));
    const m = await loadMod();
    const storage = await import('../../../src/main/storage');
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    await m.uploadAttachment(UID, CID, 'draft.txt', Buffer.from('private'));
    await m.uploadAttachment(UID, CID, 'quoted.txt', Buffer.from('shared'));
    await storage.appendJsonl(conversationMessageReadFile(UID, CID), {
      from: 'user', references: [{ source_cid: CID, attachments: [{ name: 'quoted.txt' }] }],
    });
    vi.spyOn(storage, 'readJsonlPageWithOffsets').mockRejectedValueOnce(
      Object.assign(new Error('private details'), { code: 'EIO' }));
    const index = await m.buildConversationAttachmentIndex(UID, CID);
    expect(index).toBe('');
    expect(warn).toHaveBeenCalledWith('attachment index history unavailable', expect.any(Object));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private details');
    const recovered = await m.buildConversationAttachmentIndex(UID, CID);
    expect(recovered).toContain('quoted.txt');
    expect(recovered).not.toContain('draft.txt');
  });

  it('lists persisted conversation attachments without leaking file bodies', async () => {
    const m = await loadMod();
    const body = '# Orkas 1.0.5\nRelease note: local attachment index stays lightweight.';
    await m.uploadAttachment(UID, CID, 'orkas-1.0.5-update.md', Buffer.from(body, 'utf8'));
    await m.uploadAttachment(UID, CID, 'intro.mp4', Buffer.from('fake-video'));
    await m.uploadAttachment(UID, CID, 'logo.png', Buffer.from('fake-image'));

    await recordSentAttachments(['orkas-1.0.5-update.md', 'intro.mp4', 'logo.png']);
    const index = await m.buildConversationAttachmentIndex(UID, CID);

    expect(index).toContain('<conversation-attachments');
    expect(index).toContain('name="orkas-1.0.5-update.md"');
    expect(index).toContain('kind="text"');
    expect(index).toContain(`total_chars="${body.length}"`);
    expect(index).toContain('name="intro.mp4"');
    expect(index).toContain('kind="video"');
    expect(index).toContain('model_readable="false"');
    expect(index).toContain('name="logo.png"');
    expect(index).toContain('kind="image"');
    expect(index).toContain('inline="false"');
    expect(index).not.toContain('local attachment index stays lightweight');
    expect(index).not.toContain('archive_entry');
  });

  it('lists a non-UTF-8 text attachment as ordinary text without leaking its body', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'orders.csv', Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0x2C, 0x31]));

    await recordSentAttachments(['orders.csv']);
    const index = await m.buildConversationAttachmentIndex(UID, CID);

    expect(index).toContain('name="orders.csv"');
    expect(index).toContain('kind="text"');
    expect(index).not.toContain('\uFFFD');
  });

  it('excludes current-turn attachment names already covered by the manifest', async () => {
    const m = await loadMod();
    await m.uploadAttachment(UID, CID, 'old.md', Buffer.from('old', 'utf8'));
    await m.uploadAttachment(UID, CID, 'current.md', Buffer.from('current', 'utf8'));

    await recordSentAttachments(['old.md', 'current.md']);
    const index = await m.buildConversationAttachmentIndex(UID, CID, {
      excludeNames: ['current.md'],
    });

    expect(index).toContain('name="old.md"');
    expect(index).not.toContain('name="current.md"');
  });

  const listedNames = (index: string) => [...index.matchAll(/<file name="([^"]+)"/g)].map(match => match[1]);

  it('reads an unchanged history once and only the appended records on a later turn', async () => {
    const m = await loadMod();
    const storage = await import('../../../src/main/storage');
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageReadFile(UID, CID);
    for (const name of ['draft.txt', 'old.txt', 'new.txt', 'quoted.txt']) {
      expect(await m.uploadAttachment(UID, CID, name, Buffer.from(name))).toMatchObject({ ok: true });
    }
    // The unsent draft is never found, so every page of this history is needed.
    await recordSentAttachments(['old.txt']);
    fs.appendFileSync(file, '{}\n'.repeat(600));
    const read = vi.spyOn(storage, 'readJsonlPageWithOffsets');

    expect(listedNames(await m.buildConversationAttachmentIndex(UID, CID))).toEqual(['old.txt']);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    read.mockClear();
    expect(listedNames(await m.buildConversationAttachmentIndex(UID, CID))).toEqual(['old.txt']);
    expect(read).not.toHaveBeenCalled();

    const appendedAt = fs.statSync(file).size;
    await storage.appendJsonlAtomic(file, { from: 'user', attachments: ['new.txt'],
      references: [{ source_cid: CID, attachments: [{ name: 'quoted.txt' }] }] });
    read.mockClear();
    expect(listedNames(await m.buildConversationAttachmentIndex(UID, CID)))
      .toEqual(['new.txt', 'old.txt', 'quoted.txt']);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][2]).toBe(fs.statSync(file).size);
    expect(read.mock.calls[0][3]).toMatchObject({ from: appendedAt });
  });

  it('rebuilds the list after an edited or rewritten history instead of extending it', async () => {
    const m = await loadMod();
    const storage = await import('../../../src/main/storage');
    const { conversationMessageReadFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageReadFile(UID, CID);
    for (const name of ['first.txt', 'second.txt', 'edited.txt', 'grown.txt']) {
      expect(await m.uploadAttachment(UID, CID, name, Buffer.from(name))).toMatchObject({ ok: true });
    }
    await recordSentAttachments(['first.txt']);
    await recordSentAttachments(['second.txt']);
    expect(listedNames(await m.buildConversationAttachmentIndex(UID, CID))).toEqual(['first.txt', 'second.txt']);

    // An atomic rewrite replaces the file; its new size is no evidence of an append.
    expect(await storage.rewriteJsonlLine<Record<string, unknown>>(file, 0, record => (
      { ...record, attachments: ['edited.txt'], text: 'Edited message with a longer body' }))).toMatchObject({ ok: true });
    expect(listedNames(await m.buildConversationAttachmentIndex(UID, CID))).toEqual(['edited.txt', 'second.txt']);

    // An in-place rewrite keeps the inode and grows the file, but changes earlier records.
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    rows[1] = { ...rows[1], attachments: ['grown.txt'] };
    fs.writeFileSync(file, `${rows.map(row => JSON.stringify(row)).join('\n')}\n${'{}\n'.repeat(8)}`);
    expect(listedNames(await m.buildConversationAttachmentIndex(UID, CID))).toEqual(['edited.txt', 'grown.txt']);
  });
});

describe('chat_attachments › HTML preview assets', () => {
  // Same-folder stylesheets, scripts, data and fonts of a page opened in the
  // file viewer. Unlike the media route, nothing is served until the viewer
  // grants the page's folder, and hidden or outside files never are.
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;
  beforeEach(() => {
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  });

  async function setup() {
    const mod = await loadMod();
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-preview-assets-')));
    const page = path.join(sandbox, 'site');
    fs.mkdirSync(path.join(page, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(page, 'index.html'), '<!doctype html><link rel="stylesheet" href="style.css">');
    fs.writeFileSync(path.join(page, 'style.css'), 'body{}');
    fs.writeFileSync(path.join(page, 'assets', 'icons.js'), 'window.icons = 1;');
    fs.writeFileSync(path.join(page, 'data.json'), '{}');
    return { mod, sandbox, page };
  }

  it('serves nothing until the viewer grants the page folder, then its whole tree', async () => {
    const { mod, sandbox, page } = await setup();
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'style.css'))).toMatchObject({ ok: false, code: 'forbidden' });

    expect(mod.grantLocalHtmlPreviewAssets(path.join(page, 'index.html'))).toEqual({ ok: true, root: page });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'style.css')))
      .toEqual({ ok: true, absPath: path.join(page, 'style.css'), kind: 'asset' });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'assets', 'icons.js')))
      .toMatchObject({ ok: true, absPath: path.join(page, 'assets', 'icons.js') });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'data.json')).ok).toBe(true);
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('keeps hidden paths, other folders, unsupported types and missing files out', async () => {
    const { mod, sandbox, page } = await setup();
    fs.writeFileSync(path.join(page, '.env.json'), '{"token":"x"}');
    fs.mkdirSync(path.join(page, '.cache'));
    fs.writeFileSync(path.join(page, '.cache', 'bundle.js'), '');
    fs.mkdirSync(path.join(sandbox, 'other'));
    fs.writeFileSync(path.join(sandbox, 'other', 'theme.css'), '');
    fs.writeFileSync(path.join(page, 'notes.txt'), 'x');
    fs.mkdirSync(path.join(page, 'folder.css'));
    expect(mod.grantLocalHtmlPreviewAssets(path.join(page, 'index.html')).ok).toBe(true);

    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, '.env.json'))).toMatchObject({ ok: false, code: 'forbidden' });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, '.cache', 'bundle.js'))).toMatchObject({ ok: false, code: 'forbidden' });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(sandbox, 'other', 'theme.css'))).toMatchObject({ ok: false, code: 'forbidden' });
    // Containment is decided before existence: outside files are not probed.
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(sandbox, 'other', 'missing.css'))).toMatchObject({ ok: false, code: 'forbidden' });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'notes.txt'))).toMatchObject({ ok: false, code: 'bad_input' });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'missing.css'))).toMatchObject({ ok: false, code: 'not_found' });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'folder.css'))).toMatchObject({ ok: false, code: 'not_found' });
    expect(mod.resolveLocalHtmlPreviewAssetPath('style.css')).toMatchObject({ ok: false, code: 'bad_input' });
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('does not follow a symlink out of the granted folder', async () => {
    const { mod, sandbox, page } = await setup();
    fs.writeFileSync(path.join(sandbox, 'secret.json'), '{"secret":1}');
    fs.symlinkSync(path.join(sandbox, 'secret.json'), path.join(page, 'linked.json'));
    expect(mod.grantLocalHtmlPreviewAssets(path.join(page, 'index.html')).ok).toBe(true);
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'linked.json'))).toMatchObject({ ok: false, code: 'forbidden' });
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('refuses to grant the home folder or anything above it, and non-HTML files', async () => {
    const { mod, sandbox, page } = await setup();
    fs.writeFileSync(path.join(sandbox, 'index.html'), '<!doctype html>');
    process.env.HOME = sandbox;
    if (process.platform === 'win32') process.env.USERPROFILE = sandbox;
    expect(os.homedir()).toBe(sandbox);
    expect(mod.grantLocalHtmlPreviewAssets(path.join(sandbox, 'index.html'))).toMatchObject({ ok: false, code: 'forbidden' });
    process.env.HOME = path.join(page, 'assets');
    if (process.platform === 'win32') process.env.USERPROFILE = process.env.HOME;
    expect(mod.grantLocalHtmlPreviewAssets(path.join(page, 'index.html'))).toMatchObject({ ok: false, code: 'forbidden' });
    expect(mod.grantLocalHtmlPreviewAssets(path.join(page, 'style.css'))).toMatchObject({ ok: false, code: 'bad_input' });
    expect(mod.grantLocalHtmlPreviewAssets(path.join(page, 'gone.html'))).toMatchObject({ ok: false, code: 'not_found' });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'style.css'))).toMatchObject({ ok: false, code: 'forbidden' });
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('expires grants and keeps only the most recent folders', async () => {
    const { mod, sandbox, page } = await setup();
    expect(mod.grantLocalHtmlPreviewAssets(path.join(page, 'index.html'), 0).ok).toBe(true);
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'style.css'), 12 * 60 * 60 * 1000).ok).toBe(true);
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(page, 'style.css'), 12 * 60 * 60 * 1000 + 1))
      .toMatchObject({ ok: false, code: 'forbidden' });

    const now = Date.now();
    for (let index = 0; index < 65; index += 1) {
      const dir = path.join(sandbox, `page-${index}`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html>');
      fs.writeFileSync(path.join(dir, 'app.js'), '');
      expect(mod.grantLocalHtmlPreviewAssets(path.join(dir, 'index.html'), now).ok).toBe(true);
    }
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(sandbox, 'page-0', 'app.js'), now))
      .toMatchObject({ ok: false, code: 'forbidden' });
    expect(mod.resolveLocalHtmlPreviewAssetPath(path.join(sandbox, 'page-64', 'app.js'), now).ok).toBe(true);
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('labels asset content types so browsers apply them', async () => {
    const mod = await loadMod();
    expect(['a.css', 'a.js', 'a.mjs', 'a.json', 'a.woff', 'a.woff2', 'a.ttf', 'a.otf', 'a.txt'].map(mod.localPreviewAssetMimeFor)).toEqual([
      'text/css; charset=utf-8',
      'text/javascript; charset=utf-8',
      'text/javascript; charset=utf-8',
      'application/json; charset=utf-8',
      'font/woff',
      'font/woff2',
      'font/ttf',
      'font/otf',
      'application/octet-stream',
    ]);
  });
});
