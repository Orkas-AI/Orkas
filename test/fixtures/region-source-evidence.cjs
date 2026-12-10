'use strict';
// Real document + local account/conversation integration. No providers/network,
// renderer/IPC simulation, or installed-user state. Not product acceptance.
const assert = require('node:assert/strict');
const path = require('node:path');
assert.ok(path.isAbsolute(process.env.ORKAS_WORKSPACE_ROOT || ''));
assert.ok(path.basename(process.env.ORKAS_WORKSPACE_ROOT).startsWith('orkas-region-source-e2e-'));
// The real attachment owner also loads TypeScript through dynamic import.
require('tsx/cjs');
require('tsx/esm/api').register();
const { app } = require('electron');
const fs = require('node:fs/promises');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const sharp = require('sharp');
const { makeMinimalDocx } = require('./make-minimal-docx.ts');
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');
app.on('window-all-closed', () => {});
// Change actual Chromium font metrics only inside fixture-owned render windows.
// No production render callback, file mutation or coordinate stub is involved.
let forceFontReflow = false;
app.on('browser-window-created', (_event, win) => {
  const loadURL = win.loadURL.bind(win);
  win.loadURL = async (...args) => {
    await loadURL(...args);
    if (forceFontReflow) {
      await win.webContents.insertCSS('.page * { font-family: monospace !important; font-size: 32px !important; line-height: 1.8 !important; }');
      // The fixture explicitly drives its injected font reflow. Do not rely
      // on the removed second production pagination to create this fault.
      await win.webContents.executeJavaScript(`(async()=>{
        await document.fonts.ready;
        window._wordPaginate();
        await new Promise(resolve=>setTimeout(resolve,0));
      })()`, true);
    }
  };
});
app.whenReady().then(async () => {
  const users = require('../../src/main/features/users.ts');
  const chats = require('../../src/main/features/chats.ts');
  const attachments = require('../../src/main/features/chat_attachments.ts');
  const source = require('../../src/main/features/group_chat/region-question-source.ts');
  const store = require('../../src/main/features/group_chat/region-question-store.ts');
  const uid = users.initActiveUser({ defaultLocalId: 'region-test-account' }).user_id;
  const convA = await chats.createConversation(uid, { title: 'Region source A' });
  const convB = await chats.createConversation(uid, { title: 'Region source B' });
  const cid = convA.conversation_id;
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([400, 300]).drawText('PDF SELECTED CONTENT', { x: 30, y: 200, size: 12, font });
  pdf.addPage([400, 300]).drawText('PDF SECOND PAGE', { x: 30, y: 200, size: 12, font });
  const documents = [
    { name: 'source.pdf', bytes: Buffer.from(await pdf.save()) },
    { name: 'source.docx', bytes: makeMinimalDocx({ heading: 'WORD SELECTED CONTENT', paragraphs: Array.from({ length: 70 }, (_, i) => `Paragraph ${i} for native source evidence.`) }) },
  ];
  let fontReflowRejected = false;
  for (const doc of documents) {
    const upload = await attachments.uploadAttachment(uid, cid, doc.name, doc.bytes);
    assert.equal(upload.ok, true);
    const resolved = attachments.resolveAttachmentAbsPath(uid, cid, upload.info.name);
    assert.equal(resolved.ok, true);
    const bound = await source.openRegionSource(uid, cid, resolved.absPath);
    await assert.rejects(source.openRegionSource(uid, convB.conversation_id, resolved.absPath), e => e.code === 'permission_denied');
    const page = await source.readRegionSourcePage(uid, bound, 1);
    assert.ok(page.pageCount > 1);
    const rect = { x: .05, y: 0, width: .9, height: .4 };
    const draft = await source.saveSourceRegion(uid, bound, 0, { page: 1, pageHash: page.pageHash, rect, question: 'Explain this selected content.' });
    assert.equal(draft.items.length, 1);
    assert.ok(draft.items[0].evidence.text.length > 0);
    const batch = await source.prepareSourceBatch(uid, bound, draft.revision);
    assert.equal(batch.acceptance.status, 'prepared');
    assert.equal(batch.source.conversationId, cid);
    assert.deepEqual((await store.loadBatch(uid, cid, batch.id)).items, batch.items);
    const evidence = await source.readSourceRegionEvidence(uid, batch, draft.items[0].id);
    assert.ok((await sharp(evidence.png).metadata()).width < page.width);
    const located = await source.locateSourceRegion(uid, cid, batch.id, draft.items[0].id);
    assert.equal(located.sourceConversationId, cid);
    assert.deepEqual(located.rect, rect);
    assert.equal(located.pageHash, page.pageHash);
    assert.deepEqual(await fs.readFile(resolved.absPath), doc.bytes);
    await assert.rejects(source.loadSourceDraft('other-account', bound), e => e.code === 'permission_denied');
    if (doc.name.endsWith('.docx')) {
      const snapshot = JSON.stringify((await store.loadBatch(uid, cid, batch.id)).items);
      forceFontReflow = true;
      const reflowed = await source.readRegionSourcePage(uid, bound, 1);
      assert.notEqual(reflowed.pageHash, page.pageHash);
      assert.notEqual(reflowed.pageCount, page.pageCount);
      assert.deepEqual(await fs.readFile(resolved.absPath), doc.bytes);
      await assert.rejects(source.locateSourceRegion(uid, cid, batch.id, draft.items[0].id), e => e.code === 'region_unlocatable');
      assert.equal(JSON.stringify((await store.loadBatch(uid, cid, batch.id)).items), snapshot);
      forceFontReflow = false;
      assert.deepEqual((await source.locateSourceRegion(uid, cid, batch.id, draft.items[0].id)).rect, rect);
      fontReflowRejected = true;
    }
    // The pinned version survives original replacement/deletion, while opening
    // the replacement creates a different source version.
    await fs.writeFile(resolved.absPath, Buffer.concat([doc.bytes, Buffer.from('\nchanged')]));
    const replacement = await source.openRegionSource(uid, cid, resolved.absPath);
    assert.notEqual(replacement.contentHash, bound.contentHash);
    assert.equal((await source.locateSourceRegion(uid, cid, batch.id, draft.items[0].id)).pageHash, page.pageHash);
    await fs.unlink(resolved.absPath);
    assert.deepEqual((await source.readSourceRegionEvidence(uid, batch, draft.items[0].id)).png, evidence.png);
    assert.equal((await source.locateSourceRegion(uid, cid, batch.id, draft.items[0].id)).pageHash, page.pageHash);
  }
  assert.ok(await chats.getConversationMetadata(uid, convB.conversation_id));
  // A final ordered record must reach the real worker/file before quitting.
  // Do not mutate logger exports or inherit disabled unit-test delivery.
  const { LOGS_DIR } = require('../../src/main/paths.ts');
  require('../../src/main/logger.ts').createLogger('region-source-test').info('Source evidence audit complete');
  const deadline = Date.now() + 5000;
  let sentinel = false;
  while (!sentinel && Date.now() < deadline) {
    const files = await fs.readdir(LOGS_DIR).catch(() => []);
    for (const name of files.filter(n => n.endsWith('.log'))) {
      const log = await fs.readFile(path.join(LOGS_DIR, name), 'utf8');
      if (/\[\s*\(region-source-test\)\] Source evidence audit complete/.test(log)) sentinel = true;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(sentinel, true);
  const { createModelEvalLogCollector } = await import('../../scripts/model-eval-log-policy.mjs');
  const logCollector = createModelEvalLogCollector('region-native-source');
  const evidenceDir = path.resolve(__dirname, '../../test-results/region-native-source', path.basename(process.env.ORKAS_WORKSPACE_ROOT));
  await fs.mkdir(evidenceDir, { recursive: true });
  let originalCapturedBytes = 0;
  for (const name of (await fs.readdir(LOGS_DIR)).filter(n => n.endsWith('.log'))) {
    const raw = await fs.readFile(path.join(LOGS_DIR, name));
    originalCapturedBytes += raw.length;
    // Persist the original worker file; normalize only its calendar prefix to
    // the console timestamp grammar understood by the standard log collector.
    // Severity, source, message and every line remain unchanged.
    const normalized = raw.toString('utf8').replace(/^\[\d{4}-\d{2}-\d{2} (?=\d{2}:\d{2}:\d{2}\.)/gm, '[');
    logCollector.ingest('stdout', normalized);
    await fs.writeFile(path.join(evidenceDir, name), raw);
  }
  const logAudit = logCollector.finish();
  await fs.writeFile(path.join(evidenceDir, 'log-analysis.json'), JSON.stringify({
    ...logAudit, originalCapturedBytes, normalization: 'calendar-date-prefix-only',
  }, null, 2));
  assert.equal(logAudit.passed, true);
  assert.equal(logAudit.coveragePassed, true);
  assert.equal(logAudit.droppedLineCount, 0);
  assert.equal(logAudit.droppedBytes, 0);
  assert.ok(logAudit.classificationCounts.runtime > 0);
  process.stdout.write(JSON.stringify({ sourceEvidence: true, formats: 2, originalBytesUnchanged: true,
    croppedEvidence: true, correctSource: true, accountDenied: true, originalReplacementIsolated: true, deletedOriginalReadable: true, fontReflowRejected,
    logSentinelDelivered: true, fullLogCoveragePassed: logAudit.coveragePassed }) + '\n', () => app.quit());
}).catch(error => {
  process.stderr.write('region-source-evidence: ' + (error?.code || error?.name || 'failed') + '\n');
  app.exit(1);
});
