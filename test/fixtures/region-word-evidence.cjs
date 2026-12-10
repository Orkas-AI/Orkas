'use strict';
// Real Electron + pinned OfficeCLI fixture. No account, model, IPC or live data.
require('tsx/cjs');
const { app } = require('electron');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { makeMinimalDocx } = require('./make-minimal-docx.ts');
const { renderRegionWordPage, cropRegionPage, verifyRegionCrop } = require('../../src/main/features/group_chat/region-question-document.ts');
const sharp = require('sharp');
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');
// Each page renderer owns and closes a temporary window. Keep this isolated
// fixture alive between pages, like the production application's main window.
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const source = makeMinimalDocx({ heading: 'REAL WORD EVIDENCE', paragraphs: Array.from({ length: 100 }, (_, i) => `Paragraph ${i}: stable content for real pagination and region evidence.`) });
  const before = createHash('sha256').update(source).digest('hex');
  const first = await renderRegionWordPage(source, 1);
  const second = await renderRegionWordPage(source, 2);
  assert.ok(first.pageCount > 1);
  assert.equal(first.pageCount, second.pageCount);
  assert.equal(first.page, 1);
  assert.equal(second.page, 2);
  assert.notEqual(first.pageHash, second.pageHash);
  assert.equal(first.contentHash, before);
  assert.equal(createHash('sha256').update(source).digest('hex'), before);
  const rect = { x: .1, y: 0, width: .8, height: .3 };
  const crop = await cropRegionPage(first, rect);
  const metadata = await sharp(crop.png).metadata();
  assert.ok(metadata.width < first.width && metadata.height < first.height);
  assert.equal(crop.textAvailability, 'available');
  assert.ok(crop.text.includes('REAL'));
  assert.ok(crop.text.includes('EVIDENCE'));
  assert.ok(!crop.text.includes('99:'));
  assert.equal(await verifyRegionCrop(first, rect, crop.imageHash), true);
  assert.equal(await verifyRegionCrop(second, rect, crop.imageHash), false);
  await assert.rejects(renderRegionWordPage(source, first.pageCount + 1), e => e.code === 'invalid_page');
  process.stdout.write(JSON.stringify({ ok: true, pageCount: first.pageCount, firstWidth: first.width, firstHeight: first.height, sourceUnchanged: true, cropOnly: true, differentPages: true, invalidPageRejected: true }) + '\n', () => app.quit());
}).catch(error => {
  // This fixture contains only authored non-private text, but keep failures
  // closed and avoid copying renderer/native paths into captured reports.
  process.stderr.write('region-word-evidence: ' + (error?.code || error?.name || 'failed') + '\n');
  app.exit(1);
});
