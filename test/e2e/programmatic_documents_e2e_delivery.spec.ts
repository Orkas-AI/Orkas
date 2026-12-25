import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import AdmZip from 'adm-zip';
import { expect, test, type OrkasTestApp } from './fixtures/orkas';
import { installNonModelLibraryEmbedding } from './fixtures/project-library-embedding';

/** Final text can precede produced-file commitment. Await the real turn owner
 * using this build's active local identity, without a hosted account fixture. */
async function waitForOutputPublication(app: OrkasTestApp): Promise<void> {
  const cid = await app.page!.evaluate<string>('currentCid');
  expect(typeof cid).toBe('string');
  expect(cid).not.toBe('');
  await expect.poll(() => app.electronApp!.evaluate((_electron, conversationId) => {
    const req = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid = req('./src/main/features/users.ts').getActiveUserId();
    return req('./src/main/features/group_chat/bus.ts').isQuiescent(uid, conversationId);
  }, cid), { timeout: 20_000 }).toBe(true);
}

// The audit append is known up front, but its content depends on the
// read-back check. A mismatched control total must leave both drafts hidden.
for (const control of [17, 18]) {
  test(`batch reads with tool loading, then checks both files against control total ${control}`, async ({ modelOrkas: app }) => {
    const file = (name: string) => path.join(app.userWorkspaceRoot, name);
    writeFileSync(file('control.txt'), String(control));
    writeFileSync(file('audit.txt'), 'start\n');
    writeFileSync(file('units.json'), '[9,3,5]');
    const rounds: boolean[] = [];
    app.setModelRequestScript((request, tools) => {
      if (!tools.size) return { text: 'Unit totals' };
      rounds.push(tools.has('append_file'));
      const messages = request.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
      const result = (id: string) => messages.find(m => m.role === 'tool' && m.tool_call_id === id)?.content;
      const check = result('check-units');
      if (check) {
        // The host may append file observations after the program's JSON line.
        const lines = check.split('\n');
        if (lines.includes('{"delivered":2}')) return { text: 'Both files passed.' };
        if (lines.includes('{"delivered":0}')) return { text: 'Control mismatch. No files delivered.' };
        return { text: 'Incomplete selection.' };
      }
      const batch = result('read-controls');
      if (!batch) return { calls: [
        { callId: 'read-controls', name: 'read_files', args: { raw_text: true, paths: [
          { path: file('control.txt') }, { path: file('audit.txt'), include_revision: true },
        ] } },
        { callId: 'load-append', name: 'tool_load', args: { groups: ['workspace.write.output'] } },
      ] };
      const [target, audit] = JSON.parse(batch).files;
      return { calls: [{ callId: 'check-units', name: 'run_program', args: { code: `
        const read = async paths => {
          const data = await tools.read_files({ paths: paths.map(path => ({ path })), raw_text: true });
          const files = JSON.parse(data.content).files;
          if (!data.ok || files.length !== paths.length || files.some(f => !f.ok)) throw Error('Incomplete read');
          return files.map(f => f.content);
        };
        const [source] = await read([${JSON.stringify(file('units.json'))}]);
        const values = JSON.parse(source);
        const total = values.reduce((a, b) => a + b, 0);
        const paths = [];
        for (const [path, content] of [
          [${JSON.stringify(file('summary.json'))}, JSON.stringify({ total })],
          [${JSON.stringify(file('rows.csv'))}, 'units\\n' + values.join('\\n')],
        ]) {
          const written = await tools.write_file({ path, content });
          if (!written.ok) throw Error(written.content);
          paths.push(written.artifacts[0].path);
        }
        const [summary, rows] = await read(paths);
        const checked = rows.split('\\n').slice(1).reduce((n, row) => n + Number(row), 0);
        const valid = checked === JSON.parse(summary).total && checked === ${Number(target.content)};
        const logged = await tools.append_file({ path: ${JSON.stringify(file('audit.txt'))},
          base_revision: ${JSON.stringify(audit.revision)}, content: valid ? 'pass\\n' : 'mismatch\\n' });
        if (!logged.ok) throw Error(logged.content);
        const receipt = await tools.publish_outputs({ paths: valid ? paths : [] });
        const selection = JSON.parse(receipt.content);
        if (!receipt.ok || !selection.selection_complete) throw Error('Incomplete selection');
        json({ delivered: selection.published });
      ` } }] };
    });
    const page = app.page!;
    await page.locator('#new-chat-input').fill('Summarize units.json in summary.json and rows.csv. Check both against control.txt and append the verdict to audit.txt. Deliver both reports only if the total matches.');
    await page.locator('#new-chat-send-btn').click();
    await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]')).toContainText(
      control === 17 ? 'Both files passed.' : 'Control mismatch. No files delivered.', { timeout: 60000 });
    await waitForOutputPublication(app);
    expect(rounds).toEqual([false, true, true]);
    const messages = app.modelRequests.at(-1)!.messages as Array<{ role: string; content: unknown }>;
    const system = messages.filter(m => m.role === 'system' || m.role === 'developer');
    const guidance = system.map(message => JSON.stringify(message.content)).join('\n');
    expect(guidance).toMatch(/`read_files` batches before any lookup/i);
    expect(guidance).toMatch(/`run_program`[^.]*compute, write and verify outputs/i);
    expect(readFileSync(file('audit.txt'), 'utf8')).toBe(control === 17 ? 'start\npass\n' : 'start\nmismatch\n');
    expect(JSON.parse(readFileSync(file('summary.json'), 'utf8'))).toEqual({ total: 17 });
    expect(readFileSync(file('rows.csv'), 'utf8')).toBe('units\n9\n3\n5');
    const outputs = page.locator('#chat-history .chat-msg-produced-item');
    await expect(outputs).toHaveCount(control === 17 ? 2 : 0);
    if (control === 17) await expect(outputs).toHaveText([/summary\.json/, /rows\.csv/]);
  });
}

for (const coverage of ['complete', 'partial'] as const) {
  test(`the delivered JSON holds the program's exact results with ${coverage} source coverage`, async ({ modelOrkas: app }) => {
    const input = path.join(app.userWorkspaceRoot, 'orders.json');
    const output = path.join(app.userWorkspaceRoot, 'orders-check.json');
    const source = {
      observedFrom: '2026-11-01T00:00:00Z',
      pages: [
        { orderIds: ['a-13', 'a-75'], nextCursor: 'second' },
        ...(coverage === 'complete' ? [{ orderIds: ['b-06', 'b-10', 'b-92'], nextCursor: null }] : []),
      ],
    };
    writeFileSync(input, JSON.stringify(source));
    let invoked = false;
    app.setModelRequestScript((_request, tools) => {
      if (!tools.has('read_files') || !tools.has('write_file') || !tools.has('publish_outputs')) {
        return { calls: [{ callId: 'load-report-tools', name: 'tool_load', args: { groups: ['workspace.read', 'workspace.write.output'] } }] };
      }
      if (invoked) return { text: 'The coverage check is in the JSON file.' };
      invoked = true;
      return { calls: [{ callId: 'compute-and-deliver', name: 'run_program', args: { code: `
        const sourceRead = await tools.read_files({ paths: [{ path: ${JSON.stringify(input)} }], raw_text: true });
        if (!sourceRead.ok) throw Error(sourceRead.content);
        const { observedFrom, pages } = JSON.parse(JSON.parse(sourceRead.content).files[0].content);
        const complete = pages[pages.length - 1].nextCursor === null;
        const coveredOrders = pages.reduce((sum, page) => sum + page.orderIds.length, 0);
        const result = {
          missingAtStartMinutes: (Date.parse(observedFrom) - Date.parse('2026-11-01T00:00:00+08:00')) / 60000,
          coveredOrders,
          exactTotal: complete ? coveredOrders : null,
          coverage: complete ? 'complete' : 'partial',
        };
        const file = await tools.write_file({ path: ${JSON.stringify(output)}, content: JSON.stringify(result) });
        if (!file.ok) throw Error(file.content);
        const receipt = await tools.publish_outputs({ paths: [${JSON.stringify(output)}] });
        if (!receipt.ok) throw Error(receipt.content);
        json(result);
      ` } }] };
    });

    const page = app.page!;
    await page.locator('#new-chat-input').fill('Using orders.json, report the gap from the start of November in Beijing and the exact order total if all pages are available. Deliver orders-check.json.');
    await page.locator('#new-chat-send-btn').click();
    await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]')).toContainText('The coverage check is in the JSON file.', { timeout: 60000 });
    await waitForOutputPublication(app);
    const files = page.locator('#chat-history .chat-msg-produced-item');
    await expect(files).toHaveCount(1);
    await expect(files).toContainText('orders-check.json');
    expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual(coverage === 'complete'
      ? { missingAtStartMinutes: 480, coveredOrders: 5, exactTotal: 5, coverage: 'complete' }
      : { missingAtStartMinutes: 480, coveredOrders: 2, exactTotal: null, coverage: 'partial' });
    expect(JSON.parse(readFileSync(input, 'utf8'))).toEqual(source);
  });
}

test('a program-created Word file reaches the next model request with a real native preview', async ({ modelOrkas: app }, info) => {
  const page = app.page!;
  // This transport case uses local fallback fonts, independently of remote
  // font CSS availability. Native OfficeCLI and Chromium rendering stay real.
  await app.electronApp!.context().route(url =>
    ['d.officecli.ai', 'fonts.googleapis.com'].includes(url.hostname) && url.pathname.endsWith('/css2'),
  route => route.fulfill({ status: 200, contentType: 'text/css', body: '/* Local system fallback fonts. */' }));
  const output = path.join(app.userWorkspaceRoot, 'quarterly.docx');
  let invoked = false;
  app.setModelRequestScript((_request, tools) => {
    if (!tools.has('create_docx')) return { calls: [{ callId: 'load-word', name: 'tool_load', args: { groups: ['office.word'] } }] };
    if (invoked) return { text: 'The Word report is ready for review.' };
    invoked = true;
    return { calls: [{ callId: 'program-word', name: 'run_program', args: { code: `
      const report = await tools.create_docx({ path: ${JSON.stringify(output)}, locale: 'en-US', paragraphs: [{ text: 'Quarterly report 42', font: 'Arial' }] });
      if (!report.ok) throw Error(report.content);
      const [artifact] = report.artifacts;
      if (report.artifacts.length !== 1 || !artifact.exists || artifact.operation !== 'create' || !artifact.hash || artifact.bytes <= 0) throw Error('Missing Word artifact identity');
      json(artifact);
      text('The editable Word report was created.');
    ` } }] };
  });
  await page.locator('#new-chat-input').fill('Create an editable Word report with the quarterly revenue of 42.');
  await page.locator('#new-chat-send-btn').click();
  await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]')).toContainText('The Word report is ready for review.', { timeout: 60000 });
  await waitForOutputPublication(app);
  await expect(page.locator('#chat-history .chat-msg-produced-item')).toContainText('quarterly.docx');
  expect(new AdmZip(output).readAsText('word/document.xml')).toContain('Quarterly report 42');
  // Inspect the actual serialized provider request, after the normal Host cap
  // and SDK conversion. Tool text alone cannot prove model-visible pixels.
  const previewUrls = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.flatMap(previewUrls);
    if (!value || typeof value !== 'object') return [];
    const block = value as Record<string, any>;
    if (block.type === 'input_image' && typeof block.image_url === 'string') return [block.image_url];
    if (block.type === 'image_url' && typeof block.image_url?.url === 'string') return [block.image_url.url];
    return Object.values(block).flatMap(previewUrls);
  };
  const request = app.modelRequests.at(-1)!;
  const images = previewUrls(request.input ?? request.messages);
  expect(images.length).toBe(1);
  expect(images[0].startsWith('data:image/png;base64,')).toBe(true);
  const pixels = Buffer.from(images[0].split(',')[1], 'base64');
  expect(pixels.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  writeFileSync(info.outputPath('native-word-model-preview.png'), pixels);
});

test('a program creates and edits a PDF, saves it in the project and delivers only the selected file plus a navigation card', async ({ modelOrkas: app }, info) => {
  await installNonModelLibraryEmbedding(app);
  const page = app.page!;
  const created = await app.invoke<any>('projects.create', { name: 'Program documents' });
  const projectId = created.project.project_id;
  const workspace = await app.electronApp!.evaluate((_electron, projectId) => {
    const req = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid = req('./src/main/features/users.ts').getActiveUserId();
    return req('./src/main/features/user_workspace.ts').getWorkspacePath(uid, projectId);
  }, projectId);
  const draft = path.join(workspace, 'draft.pdf');
  const final = path.join(workspace, 'final.pdf');
  let invoked = false;
  app.setModelRequestScript((_request, tools) => {
    if (!tools.has('create_pdf') || !tools.has('open_app_view')) return { calls: [{ callId: 'load-documents', name: 'tool_load', args: { groups: ['office.pdf', 'management.app'] } }] };
    if (invoked) return { text: 'The final PDF is saved. Open Apps using the card below.' };
    invoked = true;
    return { calls: [{ callId: 'program-documents', name: 'run_program', args: { code: `
      const draft = await tools.create_pdf({ path: ${JSON.stringify(draft)}, source_type: 'markdown', content: '# Quarterly report\\n\\nRevenue 42.' });
      if (!draft.ok) throw Error(draft.content);
      const [draftFile] = draft.artifacts;
      if (draft.artifacts.length !== 1 || !draftFile.exists || draftFile.operation !== 'create' || draftFile.bytes <= 0) throw Error('Missing generated PDF identity');
      const firstSelection = await tools.publish_outputs({ paths: [draftFile.path] });
      if (!firstSelection.ok) throw Error(firstSelection.content);
      const edited = await tools.edit_pdf({ action: 'rotate_pages', input_path: draftFile.path, output_path: ${JSON.stringify(final)}, degrees: 90 });
      if (!edited.ok) throw Error(edited.content);
      const [editedFile] = edited.artifacts;
      if (edited.artifacts.length !== 1 || !editedFile.exists || editedFile.operation !== 'create' || editedFile.bytes <= 0) throw Error('Missing edited PDF identity');
      const saved = await tools.library_save({ source_path: editedFile.path, name: 'Final report.pdf' });
      if (!saved.ok) throw Error(saved.content);
      const selected = await tools.publish_outputs({ paths: [editedFile.path] });
      if (!selected.ok) throw Error(selected.content);
      const unknown = await tools.open_app_view({ surface_id: 'not-a-surface' });
      if (unknown.ok || !JSON.parse(unknown.content).error.includes('unknown surface_id')) throw Error('Unknown navigation accepted');
      const missingTarget = await tools.open_app_view({ surface_id: 'apps', action: 'configure' });
      if (missingTarget.ok || !JSON.parse(missingTarget.content).error.includes('target_id is required')) throw Error('Missing target accepted');
      for (let i = 0; i < 2; i++) {
        const card = await tools.open_app_view({ surface_id: 'apps' });
        if (!card.ok) throw Error(card.content);
        const receipt = JSON.parse(card.content);
        if (receipt.status !== 'navigation_card_staged' || receipt.surface_id !== 'apps' || receipt.action !== 'open') throw Error('Navigation parameters changed');
      }
      text('Requested deliverables prepared.');
    ` } }] };
  });
  await page.evaluate(id => (window as any).setView('project', id), projectId);
  await page.locator('#project-chat-input').fill('Create a quarterly report PDF, rotate it, save it in this project and show me the Apps shortcut.');
  await page.locator('#project-chat-send-btn').click();
  await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]')).toContainText('The final PDF is saved.', { timeout: 60000 });
  await waitForOutputPublication(app);
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  const request = app.modelRequests.at(-1)!;
  expect(JSON.stringify(request.input ?? request.messages)).toContain('Program completed after 9 tool calls');
  const cid = await page.evaluate<string>('currentCid');
  const files = page.locator('#chat-history .chat-msg-produced-item');
  await expect(files).toHaveCount(1);
  await expect(files).toContainText('final.pdf');
  const nav = page.locator('#chat-history [data-app-nav]');
  await expect(nav).toHaveCount(1);
  await expect(page.locator('#panel-apps')).not.toHaveClass(/\bactive\b/);
  expect(existsSync(draft)).toBe(true);
  expect(readFileSync(final).subarray(0, 5).toString()).toBe('%PDF-');
  const document = await PDFDocument.load(readFileSync(final));
  expect(document.getPages().map(page => page.getRotation().angle)).toEqual([90]);
  const library = await app.invoke<any>('projects.files.absPath', { projectId, name: 'Final report.pdf' });
  expect(readFileSync(library.path)).toEqual(readFileSync(final));
  await page.locator('#chat-history .chat-message.assistant').screenshot({ path: info.outputPath('program-document-delivery.png') });
  await page.reload();
  await page.evaluate(async cid => { await (window as any).loadConversations(); (window as any).setView('conversation', cid); }, cid);
  await expect(files).toHaveCount(1);
  await expect(files).toContainText('final.pdf');
  await expect(nav).toHaveCount(1);
  await nav.click();
  await expect(page.locator('#panel-apps')).toHaveClass(/\bactive\b/);
});

async function sendAndWait(app: OrkasTestApp, request: string, reply: string): Promise<void> {
  const page = app.page!;
  await page.locator('#new-chat-btn').click();
  await page.locator('#new-chat-input').fill(request);
  await page.locator('#new-chat-send-btn').click();
  await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]', { hasText: reply }))
    .toBeVisible({ timeout: 30_000 });
  await waitForOutputPublication(app);
}

for (const sourceType of ['markdown', 'html'] as const) {
  test(`delivers an exact ${sourceType} PDF through chat and preserves its authored text`, async ({ modelOrkas }, testInfo) => {
    const checkpoints: Array<{ phase: string; at: string }> = [];
    const mark = (phase: string) => { checkpoints.push({ phase, at: new Date().toISOString() }); writeFileSync(testInfo.outputPath('pdf-progress.json'), JSON.stringify(checkpoints)); };
    mark('seed');
    const outputPath = path.join(modelOrkas.userWorkspaceRoot, `report-${sourceType}.pdf`);
    const body = sourceType === 'markdown' ? '# Quarterly report\n\nRevenue 42. Retained content.'
      : '<!doctype html><html><body><h1>Quarterly report</h1><p>Revenue 42. Retained content.</p></body></html>';
    const reply = `The ${sourceType} report is ready.`;
    modelOrkas.setCreatePdfScenario(sourceType, body, outputPath, reply);
    mark('create');
    await sendAndWait(modelOrkas, 'Create the quarterly report as a PDF.', reply);
    mark('published');
    await expect(modelOrkas.page!.locator('.chat-msg-produced-item', { hasText: path.basename(outputPath) })).toBeVisible();
    expect(existsSync(outputPath)).toBe(true);
    const publishedBytes = readFileSync(outputPath);
    expect(publishedBytes.subarray(0, 5).toString()).toBe('%PDF-');
    // Inspect the actual bytes independently, as the ImageStudio PDF journeys
    // do. Calling the app's extractor through the Electron debugger can stall
    // a reused worker; it is not part of the publication outcome under test.
    mark('extract');
    const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: new Uint8Array(publishedBytes), isEvalSupported: false });
    const pages: string[] = [];
    try {
      const document = await task.promise;
      for (let page = 1; page <= document.numPages; page++) {
        const content = await (await document.getPage(page)).getTextContent();
        pages.push(content.items.map((item: any) => item.str || '').join(' '));
      }
    } finally { await task.destroy(); }
    mark('extracted');
    expect(pages).toHaveLength(1);
    expect(pages[0].replace(/\s+/g, ' ').trim()).toBe('Quarterly report Revenue 42. Retained content.');
    // Retrying publication cannot regenerate a different PDF or append a mark.
    await modelOrkas.electronApp!.evaluate(async (_electron, file) => {
      const req = (process as any).mainModule.require.bind((process as any).mainModule);
      await req('./src/main/features/produced_output_hooks.ts').finalizeProducedFile(file, { userId: req('./src/main/features/users.ts').getActiveUserId() });
    }, outputPath);
    expect(readFileSync(outputPath)).toEqual(publishedBytes);
    mark('complete');
  });
}

test('keeps a real text deliverable unchanged after restart and language changes', async ({ modelOrkas }) => {
  await modelOrkas.relaunch();
  const page = modelOrkas.page!;
  const outputPath = path.join(modelOrkas.userWorkspaceRoot, 'report.md');
  const content = '# Quarterly report\n\nRevenue 42.\n';
  modelOrkas.setWriteFileScenario(outputPath, content, 'The text report is ready.');
  await sendAndWait(modelOrkas, 'Write the quarterly report.', 'The text report is ready.');
  await expect(page.locator('.chat-msg-produced-item', { hasText: 'report.md' })).toBeVisible();
  expect(readFileSync(outputPath, 'utf8')).toBe(content);
  for (const language of ['en', 'zh'] as const) {
    await page.evaluate(async lang => { await (window as any).setLang(lang); }, language);
    expect(readFileSync(outputPath, 'utf8')).toBe(content);
  }
});
