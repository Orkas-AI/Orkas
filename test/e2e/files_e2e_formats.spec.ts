import { pathToFileURL } from 'node:url';
import { appendFileSync, mkdirSync, readFileSync, mkdtempSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openSidebarEntry, expect, test } from './fixtures/orkas';
import { installNonModelLibraryEmbedding } from './fixtures/project-library-embedding';
import { makeMinimalDocx } from '../fixtures/make-minimal-docx';
import { makeMinimalPdf } from '../fixtures/make-minimal-pdf';

test('a local HTML preview opens a linked Markdown file in the same window', async ({ orkas }, info) => {
  const project = path.join(orkas.workspaceRoot, 'coding-project');
  mkdirSync(path.join(project, 'design'), { recursive: true });
  mkdirSync(path.join(project, 'plans'));
  const note = '# 项目自治方案\n\n**交付流程**\n';
  const markdown = path.join(project, 'plans', '完整方案 100%.MD');
  writeFileSync(markdown, note);
  writeFileSync(path.join(orkas.workspaceRoot, 'outside.md'), '# Outside the coding project');
  const html = path.join(project, 'design', 'architecture.html');
  writeFileSync(html, `<!doctype html>
    <meta charset="utf-8">
    <ul>
      <li><a href="../plans/${encodeURIComponent('完整方案 100%.MD')}">查看完整方案</a></li>
      <li><a href="missing.md">Missing document</a></li>
      <li><a href="../../outside.md">Outside document</a></li>
    </ul>`);
  const created: any = await orkas.invoke('conversations.create', { title: 'Read the architecture' });
  const cid = created.conversation.conversation_id;
  await orkas.electronApp!.evaluate(async (_, { main, cid, project }) => {
    const req = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid = req(`${main}/features/users.ts`).getActiveUserId();
    await req(`${main}/features/group_chat/state.ts`).setCodingProjectDir(uid, cid, project, { explicit: true });
  }, { main: path.resolve(__dirname, '../../src/main'), cid, project });
  appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`), JSON.stringify({
    id: 'architecture-file', from: 'commander', to: ['user'], ts: new Date().toISOString(),
    text: `[architecture.html](${pathToFileURL(html).href})`,
  }) + '\n');
  const page = orkas.page!;
  await page.evaluate(async cid => {
    await (window as any).loadConversations();
    await (window as any).setView('conversation', cid);
  }, cid);
  const chip = page.getByRole('button', { name: 'architecture.html', exact: true });
  const preview = await orkas.openPreview(() => chip.click());
  const frame = preview.frameLocator('.chat-file-viewer-html');
  await frame.getByRole('link', { name: '查看完整方案' }).click();
  await expect(preview.getByRole('heading', { name: '项目自治方案' })).toBeVisible();
  await expect(preview.locator('strong', { hasText: '交付流程' })).toBeVisible();
  await expect(preview).toHaveTitle('完整方案 100%.MD');
  await expect(preview.locator('.chat-file-viewer-html, [data-mve-action="edit"]')).toHaveCount(0);
  await preview.screenshot({ path: info.outputPath('linked-markdown.png') });
  await preview.setViewportSize({ width: 480, height: 320 });
  await expect(preview.getByRole('heading', { name: '项目自治方案' })).toBeInViewport();
  await preview.screenshot({ path: info.outputPath('linked-markdown-narrow.png') });

  await chip.click();
  await frame.getByRole('link', { name: 'Outside document' }).click();
  await expect(frame.getByRole('link', { name: '查看完整方案' })).toBeVisible();
  await frame.getByRole('link', { name: 'Missing document' }).press('Enter');
  await expect(frame.getByRole('link', { name: '查看完整方案' })).toBeVisible();
  await frame.getByRole('link', { name: '查看完整方案' }).press('Enter');
  await expect(preview.getByRole('heading', { name: '项目自治方案' })).toBeVisible();
  expect(readFileSync(markdown, 'utf8')).toBe(note);
});

test('reopening a bubble file shows the latest disk content in the existing preview', async ({ orkas }, info) => {
  const page = orkas.page!;
  const note = orkas.createWorkspaceFile('report.md', '# Version one\n');
  const html = orkas.createWorkspaceFile('report.html', '<!doctype html><h1>Build one</h1>');
  const timestamp = new Date('2026-01-01T00:00:00Z');
  for (const file of [note, html]) utimesSync(file, timestamp, timestamp);
  const created: any = await orkas.invoke('conversations.create', { title: 'Reopen updated files' });
  const cid = created.conversation.conversation_id;
  appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`), JSON.stringify({
    id: 'updated-files', from: 'commander', to: ['user'], ts: new Date().toISOString(),
    text: `[report.md](${pathToFileURL(note).href})\n\n[report.html](${pathToFileURL(html).href})`,
  }) + '\n');
  await page.evaluate(async cid => {
    await (window as any).loadConversations();
    await (window as any).setView('conversation', cid);
  }, cid);

  const noteChip = page.getByRole('button', { name: 'report.md', exact: true });
  const preview = await orkas.openPreview(() => noteChip.click());
  await expect(preview.getByRole('heading', { name: 'Version one' })).toBeVisible();
  await preview.locator('[data-mve-action="edit"]').click();
  const draft = preview.locator('[data-mve-textarea]');
  await draft.fill('# Unsaved draft');
  await noteChip.click();
  const dialog = preview.locator('.ui-dialog-overlay:visible');
  await expect(dialog).toHaveCount(0);
  await expect(draft).toHaveValue('# Unsaved draft');

  writeFileSync(note, '# Version two\n');
  utimesSync(note, timestamp, timestamp);
  await noteChip.click();
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-act="cancel"]').click();
  await expect(draft).toHaveValue('# Unsaved draft');
  await noteChip.click();
  await dialog.locator('[data-act="ok"]').click();
  await expect(preview.getByRole('heading', { name: 'Version two' })).toBeVisible();
  expect(readFileSync(note, 'utf8')).toBe('# Version two\n');
  await preview.screenshot({ path: info.outputPath('refreshed-markdown.png') });

  const htmlChip = page.getByRole('button', { name: 'report.html', exact: true });
  await htmlChip.click();
  const heading = preview.frameLocator('.chat-file-viewer-html').getByRole('heading');
  await expect(heading).toHaveText('Build one');
  writeFileSync(html, '<!doctype html><h1>Build two</h1>');
  utimesSync(html, timestamp, timestamp);
  await htmlChip.click();
  await expect(heading).toHaveText('Build two');
  await preview.screenshot({ path: info.outputPath('refreshed-html.png') });
});

// DOM snapshots inject scripts into sandboxed Office fallback frames and
// make Chromium report an error while rendering a valid read-only preview.
const externalPreviewTest = test.extend({ traceDomSnapshots: false });

externalPreviewTest('unregistered external bubble files preview read-only with existing unsupported and missing feedback', async ({ orkas }, info) => {
  const outside = mkdtempSync(path.join(tmpdir(), 'orkas-bubble-external-'));
  const marker = 'External preview 完整内容';
  const files = [
    ['交接 100% #1.md', `# ${marker}\n\n- [ ] Preserve this checkbox\n`],
    ['report.csv', `name,value\n${marker},12\n`],
    ['page.html', `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css"><p>${marker}</p>
      <a href="${encodeURIComponent('交接 100% #1.md')}">Open the handover</a>`],
    ['brief.docx', makeMinimalDocx({ paragraphs: [marker] })],
    ['document.pdf', makeMinimalPdf(['External PDF preview'])],
    ['archive.zip', 'unsupported'],
  ] as const;
  try {
    const page = orkas.page!;
    await page.evaluate(() => (window as any).setLang('en'));
    for (const [name, body] of files) writeFileSync(path.join(outside, name), body);
    writeFileSync(path.join(outside, 'style.css'), 'p { color: rgb(12, 34, 56); }');
    const created: any = await orkas.invoke('conversations.create', { title: 'External file previews' });
    const cid = created.conversation.conversation_id;
    appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`), JSON.stringify({
      id: 'external-preview', from: 'commander', to: ['user'], ts: new Date().toISOString(),
      text: [...files.map(([name]) => `[${name}](<${path.join(outside, name)}>)`), `[missing](<${path.join(outside, 'missing.md')}>)`].join('\n\n'),
    }) + '\n');
    await page.evaluate(async cid => {
      await (window as any).loadConversations();
      await (window as any).setView('conversation', cid);
    }, cid);
    const chips = page.locator('#chat-history [data-chat-md-file-open="1"]');
    await expect(chips).toHaveCount(7);
    for (let i = 0; i < 5; i++) {
      const preview = await orkas.openPreview(() => chips.nth(i).click());
      const ext = path.extname(files[i][0]);
      if (ext === '.html') {
        await expect(preview.frameLocator('.chat-file-viewer-html').locator('p')).toHaveText(marker);
        await expect(preview.frameLocator('.chat-file-viewer-html').locator('p')).toHaveCSS('color', 'rgb(12, 34, 56)');
        await preview.frameLocator('.chat-file-viewer-html').getByRole('link', { name: 'Open the handover' }).click();
        await expect(preview.getByRole('heading', { name: marker })).toBeVisible();
        await expect(preview.locator('[data-mve-action="edit"]')).toHaveCount(0);
      } else if (ext === '.docx') {
        await expect(preview.frameLocator('.chat-file-viewer-office').locator('body')).toContainText(marker);
      } else if (ext === '.pdf') {
        await expect(preview.locator('.chat-file-viewer-pdf')).toBeVisible();
        const loaded = await preview.evaluate(async () => {
          const response = await fetch((document.querySelector('.chat-file-viewer-pdf') as HTMLIFrameElement).src);
          return { status: response.status, magic: (await response.text()).slice(0, 4) };
        });
        expect(loaded).toEqual({ status: 200, magic: '%PDF' });
      } else {
        await expect(preview.locator('.chat-file-viewer-body')).toContainText(marker);
        await expect(preview.locator('[data-mve-action="edit"], [data-tve-action="edit"]')).toHaveCount(0);
        if (ext === '.md') {
          for (const [width, height] of [[1280, 800], [960, 640]]) {
            await preview.setViewportSize({ width, height });
            await expect(preview.getByRole('heading', { name: marker })).toBeInViewport();
            await expect(preview.getByRole('checkbox')).toBeDisabled();
            await preview.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            await preview.screenshot({ path: info.outputPath(`external-readonly-${width}.png`) });
          }
        }
      }
      await orkas.closePreview(preview);
      expect(readFileSync(path.join(outside, files[i][0]))).toEqual(Buffer.from(files[i][1]));
    }
    await chips.nth(5).click();
    const dialog = page.locator('.ui-dialog-overlay.open');
    await expect(dialog).toContainText('Cannot preview .zip files in app.');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await chips.nth(6).click();
    await expect(page.locator('.ui-toast')).toContainText('The file “missing.md” no longer exists.');
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

for (const language of ['en', 'zh'] as const) {
  test.describe(`unsupported bubble files (${language})`, () => {
    test('shows only the owner dialog and restores bubble focus when dismissed', async ({ orkas }, info) => {
      const page = orkas.page!;
      await page.evaluate(language => (window as any).setLang(language), language);
      const name = `${'release-package-'.repeat(8)}2.5.0.zip`;
      const file = orkas.createWorkspaceFile(name, 'unsupported preview fixture');
      const created: any = await orkas.invoke('conversations.create', { title: 'Unsupported file preview' });
      const cid = created.conversation.conversation_id;
      appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`), JSON.stringify({
        id: 'unsupported-file', from: 'commander', to: ['user'], ts: new Date().toISOString(),
        text: `[${name}](${pathToFileURL(file).href})`,
      }) + '\n');
      await page.evaluate(async cid => {
        await (window as any).loadConversations();
        await (window as any).setView('conversation', cid);
      }, cid);
      const chip = page.locator('#chat-history [data-chat-md-file-open="1"]');
      await expect(chip).toBeVisible();
      const countWindows = () => orkas.electronApp!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
      const windows = await countWindows();
      for (const [width, height] of [[1280, 800], [960, 640]]) {
        await page.setViewportSize({ width, height });
        await chip.click();
        const dialog = page.locator('.ui-dialog-overlay.open');
        await expect(dialog).toContainText(language === 'zh' ? '无法在应用内预览 .zip 文件' : 'Cannot preview .zip files in app.');
        await expect(dialog.getByRole('button', { name: language === 'zh' ? '打开文件夹' : 'Open Folder', exact: true })).toBeFocused();
        expect(await countWindows()).toBe(windows);
        await expect(page.locator('.chat-file-viewer.is-open')).toHaveCount(0);
        await page.screenshot({ path: info.outputPath(`unsupported-${language}-${width}.png`) });
        if (width === 1280) await dialog.getByRole('button', { name: language === 'zh' ? '关闭' : 'Close', exact: true }).click();
        else await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        await expect(chip).toBeFocused();
        expect(await countWindows()).toBe(windows);
      }
    });
  });
}

test('a descriptive file-link label does not hide the CSV format', async ({ orkas }) => {
  const file = orkas.createWorkspaceFile('report.csv', 'name,value\nOrkas,12\n');
  const preview = await orkas.openPreview(() => orkas.page!.evaluate(file =>
    (window as any).openChatFileViewer(file, '查看数据'), file));
  await expect(preview.locator('.chat-file-viewer-body')).toContainText('Orkas');
});

test('CSV opens from task attachments and the Library without changing cell contents', async ({ orkas }, info) => {
  await installNonModelLibraryEmbedding(orkas, ['sample']);
  const page = orkas.page!;
  const bytes = readFileSync(path.resolve(__dirname, '../fixtures/files/sample.csv'));
  const created: any = await orkas.invoke('conversations.create', { title: 'CSV files' });
  const cid = created.conversation.conversation_id;
  const uploaded: any = await orkas.invoke('conversations.attachments.upload', { cid, name: 'sample.csv', data: bytes.toString('base64') });
  expect(uploaded.ok).toBe(true);
  const resolved: any = await orkas.invoke('attachments.absPath', { cid, name: 'sample.csv' });
  expect(resolved.ok).toBe(true);
  const preview = await orkas.openPreview(() => page.evaluate(args =>
    (window as any).openChatFileViewer(args.path, 'sample.csv', { cid: args.cid }), { path: resolved.path, cid }));
  await expect(preview.locator('.chat-file-viewer-body')).toContainText('中文样本');
  await preview.screenshot({ path: info.outputPath('csv-task.png') });
  await expect(preview.locator('.delimited-preview td').filter({ hasText: '包含,逗号' })).toHaveCount(1);
  await expect(preview.locator('.delimited-preview td').filter({ hasText: '<b>原样文本</b>' })).toHaveCount(1);
  await preview.locator('[data-delimited-toggle]').click();
  await expect(preview.locator('pre')).toContainText('"包含,逗号"');
  await preview.locator('[data-tve-action="edit"]').click();
  const edited = bytes.toString('utf8').replace(/^\uFEFF/, '').replace('普通文本', '已编辑');
  await preview.locator('[data-tve-textarea]').fill(edited);
  await preview.locator('[data-tve-action="save"]').click();
  await expect(preview.locator('.delimited-preview td').filter({ hasText: '已编辑' })).toHaveCount(1);
  expect((await orkas.invoke<any>('produced.readText', { path: resolved.path, cid })).text.replace(/\r\n/g, '\n')).toBe(edited.replace(/\r\n/g, '\n'));
  await orkas.closePreview(preview);

  expect((await orkas.invoke<any>('contexts.upload', { path: 'sample.csv', data: bytes.toString('base64') })).ok).toBe(true);
  await openSidebarEntry(page, '#contexts-btn');
  await page.locator('.ctx-tree-wrap[data-path="sample.csv"] > .skill-tree-node').click();
  await expect(page.locator('#contexts-viewer-body .delimited-preview td').filter({ hasText: '中文样本' })).toHaveCount(1);
  await page.screenshot({ path: info.outputPath('csv-library.png') });
  await expect.poll(async () => (await orkas.invoke<any>('kb.status')).files.find((f: any) => f.path === 'sample.csv')?.status,
    { timeout: 30_000 }).toBe('ready');
});

test('CSV and TSV use the available preview height after resizing and switching to source', async ({ orkas }, info) => {
  await installNonModelLibraryEmbedding(orkas);
  const page = orkas.page!;
  const assertFilled = async (body: import('@playwright/test').Locator, selector: string) => {
    await expect.poll(() => body.evaluate((container, selector) => {
      const content = container.querySelector(selector)!;
      const preview = container.querySelector('.delimited-preview')!;
      const bottom = container.getBoundingClientRect().bottom
        - parseFloat(getComputedStyle(container).paddingBottom)
        - parseFloat(getComputedStyle(preview).paddingBottom);
      return Math.abs(bottom - content.getBoundingClientRect().bottom);
    }, selector)).toBeLessThanOrEqual(1);
    expect(await body.locator(selector).evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  };
  // Keep all 80 rows and 15 columns for vertical and horizontal overflow.
  // One wide row determines column widths; repeating its padding text in every
  // row adds embedding work without strengthening this layout scenario.
  for (const [name, delimiter] of [['height.csv', ','], ['height.tsv', '\t']]) {
    const content = Array.from({ length: 80 }, (_, index) =>
      [String(index + 1), '中文样本', `"${'Wide cell '.repeat(index ? 0 : 4)}\nSecond line"`,
        ...Array.from({ length: 12 }, (_, column) => index ? '' : `field-${column}`)].join(delimiter)).join('\n');
    const file = orkas.createWorkspaceFile(name, content);
    const preview = await orkas.openPreview(() => page.evaluate(args =>
      (window as any).openChatFileViewer(args.file, args.name), { file, name }));
    await expect(preview.locator('.delimited-preview tr')).toHaveCount(80);
    const native = await orkas.electronApp!.browserWindow(preview);
    const body = preview.locator('.chat-file-viewer-body');
    for (const [width, height] of [[960, 720], [620, 900]]) {
      await native.evaluate((win, size) => win.setSize(size.width, size.height), { width, height });
      await assertFilled(body, '.delimited-preview-scroll');
      const scroll = body.locator('.delimited-preview-scroll');
      expect(await scroll.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; el.scrollLeft = el.scrollWidth; });
      await expect(preview.locator('.delimited-preview tr').last().locator('th')).toBeInViewport();
      await preview.screenshot({ path: info.outputPath(`${name}-${height}.png`) });
      await preview.locator('[data-delimited-toggle]').click();
      await assertFilled(body, 'pre');
      await expect(body.locator('pre')).toHaveText(content);
      await preview.locator('[data-delimited-toggle]').click();
    }
    await orkas.closePreview(preview);

    expect((await orkas.invoke<any>('contexts.upload', { path: name, data: Buffer.from(content).toString('base64') })).ok).toBe(true);
    await openSidebarEntry(page, '#contexts-btn');
    await page.locator(`.ctx-tree-wrap[data-path="${name}"] > .skill-tree-node`).click();
    const libraryBody = page.locator('#contexts-viewer-body');
    await expect(libraryBody.locator('.delimited-preview tr')).toHaveCount(80);
    await assertFilled(libraryBody, '.delimited-preview-scroll');
    await libraryBody.locator('[data-delimited-toggle]').click();
    await assertFilled(libraryBody, 'pre');
    await expect(libraryBody.locator('pre')).toHaveText(content);
    let indexState: any;
    const indexWaitStarted = performance.now();
    try {
      await expect.poll(async () => {
        indexState = (await orkas.invoke<any>('kb.status')).files.find((f: any) => f.path === name);
        return indexState?.status;
      }, { timeout: 30_000 }).toBe('ready');
    } finally {
      await info.attach(`indexing-${name}`, { contentType: 'application/json', body: JSON.stringify({
        bytes: Buffer.byteLength(content), waitMs: performance.now() - indexWaitStarted, state: indexState,
      }) });
    }
  }
});

test('HTML attachments render offline interactions while the Library preserves editable source', async ({ orkas }, info) => {
  await installNonModelLibraryEmbedding(orkas);
  const page = orkas.page!;
  const source = readFileSync(path.resolve(__dirname, '../fixtures/files/sample.html'), 'utf8');
  const created: any = await orkas.invoke('conversations.create', { title: 'HTML files' });
  const cid = created.conversation.conversation_id;
  expect(await orkas.invoke('conversations.attachments.upload', {
    cid, name: 'sample.html', data: Buffer.from(source).toString('base64'),
  })).toMatchObject({ ok: true });
  const resolved: any = await orkas.invoke('attachments.absPath', { cid, name: 'sample.html' });
  expect(resolved.ok).toBe(true);
  const preview = await orkas.openPreview(() => page.evaluate(args =>
    (window as any).openChatFileViewer(args.path, '查看演示页面', { cid: args.cid }), { path: resolved.path, cid }));
  const frame = preview.frameLocator('.chat-file-viewer-html');
  await expect(frame.locator('h1')).toHaveText('中文页面与本地交互');
  await expect(frame.locator('svg rect')).toHaveCount(3);
  await expect(frame.locator('#count')).toHaveText('0');
  for (let i = 0; i < 3; i++) await frame.locator('#increment').click();
  await expect(frame.locator('#count')).toHaveText('3');
  await preview.screenshot({ path: info.outputPath('html-task.png') });
  await orkas.closePreview(preview);

  expect(await orkas.invoke('contexts.upload', { path: 'sample.html', data: Buffer.from(source).toString('base64') }))
    .toMatchObject({ ok: true });
  await openSidebarEntry(page, '#contexts-btn');
  await page.locator('.ctx-tree-wrap[data-path="sample.html"] > .skill-tree-node').click();
  await expect(page.locator('#contexts-viewer-body pre')).toContainText('<!doctype html>');
  await expect(page.locator('#contexts-viewer-body #increment')).toHaveCount(0);
  await page.locator('[data-mve-action="edit"]').click();
  const edited = source.replace('中文测试 A', '人工编辑 A');
  await page.locator('[data-mve-textarea]').fill(edited);
  await page.locator('[data-mve-action="save"]').click();
  expect((await orkas.invoke<any>('contexts.read', { path: 'sample.html' })).content).toBe(edited);
  await expect.poll(async () => (await orkas.invoke<any>('kb.status')).files.find((f: any) => f.path === 'sample.html')?.status,
    { timeout: 30_000 })
    .toBe('ready');
});

test('large CSV previews remain bounded and cannot overwrite the original with a prefix', async ({ orkas }) => {
  await installNonModelLibraryEmbedding(orkas);
  // Large, valid final whitespace field exercises byte limits without turning
  // a preview regression into thousands of unrelated embedding operations.
  const content = 'name,value\n' + '中文,001\n'.repeat(300) + ' '.repeat(6 * 1024 * 1024);
  const file = orkas.createWorkspaceFile('large.csv', content);
  const preview = await orkas.openPreview(() => orkas.page!.evaluate(file =>
    (window as any).openChatFileViewer(file, 'large.csv'), file));
  await expect(preview.locator('.delimited-preview td').first()).toHaveText('name');
  await expect(preview.locator('.delimited-preview [role="status"]')).toContainText('limited preview');
  await expect(preview.locator('[data-tve-action="edit"]')).toHaveCount(0);
  await expect(preview.locator('.delimited-preview tr')).toHaveCount(200);
  expect(readFileSync(file, 'utf8')).toBe(content);
  await orkas.closePreview(preview);
  expect((await orkas.invoke<any>('contexts.upload', { path: 'large.csv', data: Buffer.from(content).toString('base64') })).ok).toBe(true);
  await openSidebarEntry(orkas.page!, '#contexts-btn');
  await orkas.page!.locator('.ctx-tree-wrap[data-path="large.csv"] > .skill-tree-node').click();
  await expect(orkas.page!.locator('#contexts-viewer-body .delimited-preview tr')).toHaveCount(200);
  await expect(orkas.page!.locator('#contexts-viewer-actions [data-mve-action="edit"]')).toHaveCount(0);

  const created: any = await orkas.invoke('projects.create', { name: 'CSV project' });
  const projectId = created.project.project_id;
  expect((await orkas.invoke<any>('projects.files.upload', { projectId, name: 'large.csv', data: Buffer.from(content).toString('base64') })).ok).toBe(true);
  await orkas.page!.evaluate(async projectId => {
    await (window as any).switchCtxProject(projectId);
    await (window as any).openCtxFile('large.csv');
  }, projectId);
  await expect(orkas.page!.locator('#contexts-viewer-body .delimited-preview tr')).toHaveCount(200);
  await expect(orkas.page!.locator('#contexts-viewer-actions [data-mve-action="edit"]')).toHaveCount(0);
  // Global indexing completes; Project Library retains files beyond its
  // existing 5 MiB processing budget with an explicit indexing-limit result.
  await expect.poll(async () => (await orkas.invoke<any>('kb.status')).files.find((f: any) => f.path === 'large.csv'),
    { timeout: 30_000 }).toMatchObject({ status: 'ready', bytes: Buffer.byteLength(content) });
  await expect.poll(async () => (await orkas.invoke<any>('projects.files.status', { projectId, skipReconcile: true })).files.find((f: any) => f.name === 'large.csv'))
    .toMatchObject({ status: 'failed', bytes: Buffer.byteLength(content), errorCode: 'E_LIBRARY_FILE_TOO_LARGE' });
});

test('Library source files remain literal and keep unsaved drafts across file switches', async ({ orkas }) => {
  const page = orkas.page!;
  for (const name of ['config.jsonl', 'sample.py']) {
    expect((await orkas.invoke<any>('contexts.write', { path: name, content: name === 'config.jsonl' ? '# literal\n<b>source</b>\n- [ ] text' : '# different source' })).ok).toBe(true);
  }
  await openSidebarEntry(page, '#contexts-btn');
  await page.locator('.ctx-tree-wrap[data-path="config.jsonl"] > .skill-tree-node').click();
  await expect(page.locator('#contexts-viewer-body pre')).toHaveText('# literal\n<b>source</b>\n- [ ] text');
  await expect(page.locator('#contexts-viewer-body input[type="checkbox"]')).toHaveCount(0);
  await page.locator('[data-mve-action="edit"]').click();
  await expect(page.locator('.ctx-editor-toolbar')).toHaveCount(0);
  await page.locator('[data-mve-textarea]').fill('updated literal');
  await page.locator('.ctx-tree-wrap[data-path="sample.py"] > .skill-tree-node').click();
  await page.locator('.ctx-tree-wrap[data-path="config.jsonl"] > .skill-tree-node').click();
  await expect(page.locator('[data-mve-textarea]')).toHaveValue('updated literal');
  await page.locator('[data-mve-action="save"]').click();
  expect((await orkas.invoke<any>('contexts.read', { path: 'config.jsonl' })).content).toBe('updated literal');
});

test('native local image previews decode common raster formats and aliases', async ({ orkas }) => {
  const fixtures: Array<[string, string]> = [['image.bmp', 'bmp'], ['image.avif', 'avif'], ['image.jfif', 'jpeg']];
  for (const [name, format] of fixtures) {
    const file = path.join(orkas.userWorkspaceRoot, name);
    await orkas.electronApp!.evaluate(async (_electron, args) => {
      const req = (process as any).mainModule.require.bind((process as any).mainModule);
      let output;
      if (args.format === 'bmp') {
        const { Jimp } = req(args.jimpModule);
        output = await new Jimp({ width: 1, height: 1, color: 0xff0000ff }).getBuffer('image/bmp');
      } else output = await req(args.sharpModule)({ create: { width: 1, height: 1, channels: 3, background: '#ff0000' } }).toFormat(args.format).toBuffer();
      req('node:fs').writeFileSync(args.file, output);
    }, { file, format, jimpModule: require.resolve('jimp'), sharpModule: require.resolve('sharp') });
    const preview = await orkas.openPreview(() => orkas.page!.evaluate(file =>
      (window as any).openChatFileViewer(file, 'Image'), file));
    await expect.poll(() => preview.locator('.chat-lightbox-img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    await orkas.closePreview(preview);
  }
});
