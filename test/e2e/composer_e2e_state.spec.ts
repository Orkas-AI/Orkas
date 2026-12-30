import { COMPOSER_EDIT_LIMIT_MS } from '../helpers/latency-budget';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { expect, test, OrkasTestApp, openSidebarEntry } from './fixtures/orkas';
import { analyzeWebAppLogs } from './fixtures/web-app-log-analysis';
import { formatProcessLogSummary } from '../../scripts/model-eval-log-policy.mjs';

const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';

test('project navigation restores separate drafts before detail loading and cannot undo another project’s text', async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const a = await app.invoke<any>('projects.create', { name: 'Draft project A' });
    const b = await app.invoke<any>('projects.create', { name: 'Draft project B' });
    const ids = [a.project.project_id, b.project.project_id];
    const page = app.page!;
    await page.evaluate(id => (window as any).setView('project', id), ids[0]);
    await expect(page.locator('#project-detail-title')).toHaveText('Draft project A');
    const input = page.locator('#project-chat-input');
    await input.fill('@unknown 中文 A\nunsent draft');
    const immediate = await page.evaluate(id => {
      const w = window as any;
      w.setView('project', id);
      return w.composerText('project-chat-input');
    }, ids[1]);
    expect(immediate).toBe('');
    await expect(page.locator('#project-detail-title')).toHaveText('Draft project B');
    await input.press(`${modifier}+z`);
    expect(await page.evaluate(() => (window as any).composerText('project-chat-input'))).toBe('');
    await input.fill('B draft');
    await page.evaluate(async id => { await (window as any).loadProjectDetail(id); }, ids[1]);
    expect(await page.evaluate(() => (window as any).composerText('project-chat-input'))).toBe('B draft');
    await page.evaluate(id => (window as any).setView('project', id), ids[0]);
    await expect.poll(() => page.evaluate(() => (window as any).composerText('project-chat-input'))).toBe('@unknown 中文 A\nunsent draft');
    await input.press(`${modifier}+z`);
    expect(await page.evaluate(() => (window as any).composerText('project-chat-input'))).toBe('@unknown 中文 A\nunsent draft');
    await page.locator('#new-chat-btn').click();
    await page.evaluate(id => (window as any).setView('project', id), ids[1]);
    await expect.poll(() => page.evaluate(() => (window as any).composerText('project-chat-input'))).toBe('B draft');
    // Reopen on the home surface so the next project draft is bound before
    // the project view loads, as on the first visit after startup.
    await page.locator('#new-chat-btn').click();
    const reopened = await app.relaunch();
    for (const [id, title, draft] of [
      [ids[0], 'Draft project A', '@unknown 中文 A\nunsent draft'],
      [ids[1], 'Draft project B', 'B draft'],
    ]) {
      await reopened.evaluate(pid => (window as any).setView('project', pid), id);
      await expect(reopened.locator('#project-detail-title')).toHaveText(title);
      expect(await reopened.evaluate(() => (window as any).composerText('project-chat-input'))).toBe(draft);
    }
    await reopened.screenshot({ path: info.outputPath('project-draft.png') });
  } finally { await app.dispose(); }
});

test('a delayed project send consumes its own draft and preserves another project’s new input', async ({}, info) => {
  const app = new OrkasTestApp(info, { modelStub: true });
  try {
    await app.launch();
    const a = await app.invoke<any>('projects.create', { name: 'Send project A' });
    const b = await app.invoke<any>('projects.create', { name: 'Send project B' });
    const ids = [a.project.project_id, b.project.project_id];
    const page = app.page!;
    await page.evaluate(id => (window as any).setView('project', id), ids[0]);
    await expect(page.locator('#project-detail-title')).toHaveText('Send project A');
    await page.locator('#project-chat-input').fill('Request for project A');
    await page.evaluate(() => {
      const w = window as any;
      const original = w._chatAttachSnapshotForSend;
      w._chatAttachSnapshotForSend = async (...args: any[]) => {
        await new Promise(resolve => { w.releaseProjectSend = resolve; });
        return original(...args);
      };
      w.delayedProjectSend = w._submitProjectChat();
    });
    await page.evaluate(id => (window as any).setView('project', id), ids[1]);
    await expect(page.locator('#project-detail-title')).toHaveText('Send project B');
    await page.locator('#project-chat-input').fill('B remains unsent');
    await page.evaluate(async () => {
      const w = window as any;
      w.releaseProjectSend(); await w.delayedProjectSend;
    });
    await expect(page.locator('#project-detail-title')).toHaveText('Send project B');
    expect(await page.evaluate(() => (window as any).composerText('project-chat-input'))).toBe('B remains unsent');
    await page.evaluate(id => (window as any).setView('project', id), ids[0]);
    await expect.poll(() => page.evaluate(() => (window as any).composerText('project-chat-input'))).toBe('');
    const listed = await app.invoke<any>('conversations.list');
    const sent = listed.conversations.filter((item: any) => item.title === 'Request for project A');
    expect(sent).toHaveLength(1);
    expect(sent[0].project_id).toBe(ids[0]);
    const reopened = await app.relaunch();
    await reopened.evaluate(id => (window as any).setView('project', id), ids[0]);
    await expect(reopened.locator('#project-detail-title')).toHaveText('Send project A');
    await expect(reopened.locator('#project-chat-input')).toHaveText('');
    await reopened.evaluate(id => (window as any).setView('project', id), ids[1]);
    await expect(reopened.locator('#project-detail-title')).toHaveText('Send project B');
    await expect(reopened.locator('#project-chat-input')).toHaveText('B remains unsent');
  } finally { await app.dispose(); }
});

let previousKeepLogs: string | undefined;
test.beforeEach(() => {
  previousKeepLogs = process.env.ORKAS_E2E_KEEP_LOGS;
  process.env.ORKAS_E2E_KEEP_LOGS = '1';
});
test.afterEach(async ({}, info) => {
  if (previousKeepLogs === undefined) delete process.env.ORKAS_E2E_KEEP_LOGS;
  else process.env.ORKAS_E2E_KEEP_LOGS = previousKeepLogs;
  const file = info.outputPath('electron-main.log');
  expect(existsSync(file), 'Retain all main, renderer and cleanup logs on success too').toBe(true);
  const raw = readFileSync(file, 'utf8');
  let debuggerDisconnects = 0;
  const classified = raw.split(/\r?\n/).map(line => {
    // dispose() has already verified process exit. This exact Playwright
    // debugger lifecycle line is not an application error; raw logs stay intact.
    if (line === '[main:stderr] Waiting for the debugger to disconnect...') {
      debuggerDisconnects++;
      return '[main:stdout] [playwright-debugger] disconnect';
    }
    // Explicit fixture events are stdout, not continuations of preceding stderr.
    if (line.startsWith('[fixture-cleanup] ')) return `[main:stdout] ${line}`;
    return line;
  }).join('\n');
  const analysis = { ...analyzeWebAppLogs(classified), phase: 'composer-state', debuggerDisconnects };
  writeFileSync(info.outputPath('log-analysis.json'), JSON.stringify(analysis, null, 2));
  expect(analysis.passed, 'Review log-analysis.json for errors or incomplete coverage').toBe(true);
  if (analysis.requiresReview) console.info(formatProcessLogSummary(analysis));
});


for (const locale of ['zh', 'en', 'de', 'ar'] as const) test(`shows consistent @ guidance on one line and preserves authored text wrapping (${locale})`, async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const page = app.page!;
    const created = await app.invoke<any>('conversations.create', { title: 'Resource selection' });
    const project = await app.invoke<any>('projects.create', { name: 'Resource selection' });
    await page.evaluate(async () => { await (window as any).loadConversations(); });
    await openSidebarEntry(page, '#auto-btn');
    await page.evaluate(async lang => { await (window as any).setLang(lang); }, locale);
    const expectedByLocale = {
      zh: '输入 @ 选择智能体、技能、连接器或资料库，支持多选。',
      en: 'Type @ to choose agents, skills, connectors, or Library items. You can select more than one.',
      de: 'Geben Sie @ ein, um Agenten, Skills, Konnektoren oder Bibliothekseinträge auszuwählen. Mehrfachauswahl ist möglich.',
      ar: 'اكتب @ لاختيار وكلاء أو مهارات أو موصّلات أو عناصر من المكتبة. يمكنك تحديد أكثر من عنصر.',
    };
    const surfaces = [
      { view: 'new-chat', id: 'new-chat-input' },
      { view: 'conversation', id: 'chat-input', key: created.conversation.conversation_id },
      { view: 'project', id: 'project-chat-input', key: project.project.project_id },
      { view: 'auto', id: 'auto-task-input' },
    ];
    for (const width of [1280, 600]) {
      await page.setViewportSize({ width, height: width === 1280 ? 720 : 800 });
      for (const { view, id, key } of surfaces) {
        await page.evaluate(({ view, key }) => {
          const w = window as any;
          if (view === 'auto') w.openAutoTaskDialog();
          else w.setView(view, key);
        }, { view, key });
        const input = page.locator(`#${id}`);
        await expect(input).toBeVisible();
        await input.click();
        if (view === 'conversation') await expect.poll(() => page.evaluate(() =>
          (window as any).ConversationTurnNav.init().indexReady)).toBe(true);
        await expect(input).toHaveClass(/\bis-empty\b/);
        await expect(input).toHaveAttribute('placeholder', expectedByLocale[locale]);
        // Measure the hint independently of clipping, using its real typography.
        const geometry = await input.evaluate(el => {
          const editor = el as HTMLElement;
          const css = getComputedStyle(editor), pseudo = getComputedStyle(editor, '::before');
          const probe = document.createElement('span');
          Object.assign(probe.style, { position: 'absolute', visibility: 'hidden', display: 'block',
            width: `${editor.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)}px`,
            font: pseudo.font, lineHeight: pseudo.lineHeight, letterSpacing: pseudo.letterSpacing,
            direction: pseudo.direction, whiteSpace: pseudo.whiteSpace,
            wordBreak: pseudo.wordBreak, overflowWrap: pseudo.overflowWrap });
          probe.textContent = editor.getAttribute('placeholder');
          document.body.appendChild(probe);
          const rect = editor.getBoundingClientRect();
          const result = { textHeight: probe.getBoundingClientRect().height,
            lineHeight: parseFloat(css.lineHeight), height: rect.height,
            padding: parseFloat(css.paddingTop) + parseFloat(css.paddingBottom),
            ellipsis: pseudo.textOverflow,
            availableHeight: editor.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom),
            noScroll: editor.scrollHeight <= editor.clientHeight + 1 && editor.scrollWidth <= editor.clientWidth + 1,
            onScreen: rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight };
          probe.remove(); return result;
        });
        expect(geometry.textHeight, `${view}/${locale}/${width}`).toBeLessThanOrEqual(geometry.lineHeight + 1);
        expect(geometry.ellipsis).toBe('ellipsis');
        if (view === 'conversation') {
          expect(geometry.height, 'Keep the original single-line editor height')
            .toBeLessThan(2 * geometry.lineHeight + geometry.padding);
        }
        expect(geometry.textHeight, `${view}/${locale}/${width}`).toBeLessThanOrEqual(geometry.availableHeight + 1);
        expect(geometry.noScroll).toBe(true);
        expect(geometry.onScreen).toBe(true);
        await input.screenshot({ path: info.outputPath(`hint-${view}-${locale}-${width}.png`) });
        if (locale === 'zh' || locale === 'en') {
          await page.screenshot({ path: info.outputPath(`surface-${view}-${locale}-${width}.png`) });
        }
        expect(await page.evaluate(id => (window as any).composerText(id), id)).toBe('');
        await input.fill('中文 draft');
        await expect(input).not.toHaveClass(/\bis-empty\b/);
        if (view === 'conversation') {
          const typing = await input.boundingBox();
          expect(Math.abs(typing!.height - geometry.height), `Keep height stable when typing: ${locale}/${width}`)
            .toBeLessThanOrEqual(1);
          if (locale === 'zh' || locale === 'en') {
            await page.screenshot({ path: info.outputPath(`typing-${locale}-${width}.png`) });
          }
          await input.fill('First line\nSecond line\nThird line');
          expect((await input.boundingBox())!.height).toBeGreaterThan(typing!.height);
          const wrapping = await input.evaluate(el => {
            const css = getComputedStyle(el);
            return { height: el.getBoundingClientRect().height, lineHeight: parseFloat(css.lineHeight),
              padding: parseFloat(css.paddingTop) + parseFloat(css.paddingBottom) };
          });
          expect(wrapping.height).toBeGreaterThanOrEqual(3 * wrapping.lineHeight + wrapping.padding);
          const authored = 'Authored text wraps without truncation. '.repeat(12);
          await input.fill(authored);
          const wrapped = await input.evaluate(el => ({ height: el.clientHeight,
            noHorizontalScroll: el.scrollWidth <= el.clientWidth + 1 }));
          expect(wrapped.height).toBeGreaterThan(typing!.height);
          expect(wrapped.noHorizontalScroll).toBe(true);
          expect(await page.evaluate(id => (window as any).composerText(id), id)).toBe(authored);
          await input.fill(Array(40).fill('Long draft line').join('\n'));
          const overflow = await input.evaluate(el => ({ height: el.clientHeight, scrollHeight: el.scrollHeight,
            cap: parseFloat(getComputedStyle(el).maxHeight) }));
          expect(overflow.height).toBeLessThanOrEqual(overflow.cap);
          expect(overflow.scrollHeight).toBeGreaterThan(overflow.height);
          await input.fill('中文 draft');
        }
        await input.press('End');
        await page.keyboard.insertText('!');
        expect(await page.evaluate(id => (window as any).composerText(id), id)).toBe('中文 draft!');
        await input.press(`${modifier}+a`);
        await input.press('Backspace');
        expect(await page.evaluate(id => (window as any).composerText(id), id)).toBe('');
        await expect(input).toHaveClass(/\bis-empty\b/);
        if (view === 'auto') {
          await page.locator('#auto-dialog-cancel-btn').click();
          await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
        }
      }
    }
  } finally { await app.dispose(); }
});


test('edits multiline Unicode and math literally, keeps native undo and a stable unrelated paragraph', async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const page = app.page!;
    const input = page.locator('#new-chat-input');
    await expect(input).toHaveAttribute('contenteditable', 'true');
    await expect(page.locator('textarea.chat-rich-source')).toHaveCount(0);
    await page.evaluate(() => {
      const w = window as any;
      w.composerSetText('new-chat-input', '中文😀\n\\(x^2+y^2=z^2\\)\nlast');
      w.composerSetSelection('new-chat-input', 2);
      w.getChatRichComposerEditor('new-chat-input').focus();
      w.untouchedParagraph = document.querySelectorAll('#new-chat-input p')[1];
    });
    await page.keyboard.insertText('测');
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input')))
      .toBe('中文测😀\n\\(x^2+y^2=z^2\\)\nlast');
    await page.keyboard.press(`${modifier}+z`);
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input')))
      .toBe('中文😀\n\\(x^2+y^2=z^2\\)\nlast');
    await page.keyboard.press(`${modifier}+Shift+z`);
    expect(await page.evaluate(() => (window as any).untouchedParagraph === document.querySelectorAll('#new-chat-input p')[1])).toBe(true);
    await page.keyboard.press('Shift+Enter');
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input')))
      .toBe('中文测\n😀\n\\(x^2+y^2=z^2\\)\nlast');
  } finally { await app.dispose(); }
});

test('preserves literal code and quoted mentions, makes real chips atomic and undoes paste and deletion', async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const page = app.page!;
    const editor = page.locator('#new-chat-input');
    const literal = '> @commander quoted\n```\n@commander code\n```\n`@commander inline`\n@commander real';
    await editor.fill(literal);
    await expect(editor.locator('[data-kind="commander"]')).toHaveCount(1);
    expect(await page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe(literal);
    // Closing/opening a fence changes subsequent token presentation without
    // interpreting the quoted text as a new recipient or altering authored bytes.
    await page.evaluate(() => {
      const w = window as any;
      w.composerSetText('new-chat-input', '@commander tail');
      w.composerSetSelection('new-chat-input', '@commander '.length);
    });
    await editor.press('Backspace');
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe('tail');
    await editor.press(`${modifier}+z`);
    await expect(editor.locator('[data-kind="commander"]')).toHaveCount(1);
    await page.evaluate(() => {
      const w = window as any;
      w.composerSetText('new-chat-input', 'before after');
      w.composerSetSelection('new-chat-input', 7);
      const data = new DataTransfer();
      data.setData('text/plain', '中文😀\r\n\\(x^2\\)\r\n<img src=x onerror="window.badPaste=1">\n');
      data.setData('text/html', '<img src=x onerror="window.badPaste=1">');
      document.getElementById('new-chat-input')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input')))
      .toBe('before 中文😀\n\\(x^2\\)\n<img src=x onerror="window.badPaste=1">\nafter');
    await expect(editor.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).badPaste)).toBeUndefined();
    await editor.press(`${modifier}+z`);
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe('before after');
  } finally { await app.dispose(); }
});

test('IME commit never submits, and task ownership fences undo and stale snapshots', async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const page = app.page!;
    const input = page.locator('#new-chat-input');
    await input.focus();
    await page.evaluate(() => {
      const w = window as any;
      w.submitCount = 0;
      w.handleNewChatSubmit = () => { w.submitCount++; };
      document.getElementById('new-chat-input')!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    });
    await page.keyboard.insertText('中文');
    await input.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true });
    expect(await page.evaluate(() => (window as any).submitCount)).toBe(0);
    await input.dispatchEvent('compositionend', { data: '中文' });
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe('中文');
    // ProseMirror protects the native post-composition Enter as well.
    await page.waitForTimeout(550);
    await input.press('Enter');
    expect(await page.evaluate(() => (window as any).submitCount)).toBe(1);
    const ownership = await page.evaluate(() => {
      const w = window as any;
      w.composerBindOwner('new-chat-input', 'A');
      w.composerSetText('new-chat-input', 'same');
      const snapshot = w.composerSnapshot('new-chat-input');
      w.composerSetText('new-chat-input', 'changed');
      w.composerSetText('new-chat-input', 'same');
      const aba = snapshot.matches();
      const second = w.composerSnapshot('new-chat-input');
      w.composerBindOwner('new-chat-input', 'B');
      w.composerSetText('new-chat-input', 'B draft');
      w.composerBindOwner('new-chat-input', 'A');
      const switched = second.matches();
      const api = w._composerApi('new-chat-input');
      const undo = w.OrkasEditor.undo(api.view.state, api.view.dispatch);
      return { aba, switched, undo, text: w.composerText('new-chat-input') };
    });
    expect(ownership).toEqual({ aba: false, switched: false, undo: false, text: 'B draft' });
  } finally { await app.dispose(); }
});

test('voice range tracks unrelated edits, rejects overlap, cancellation and another task', async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const result = await app.page!.evaluate(() => {
      const w = window as any;
      const id = 'new-chat-input';
      w.composerBindOwner(id, 'A');
      w.composerSetText(id, 'prefix suffix');
      w.composerSetSelection(id, 7);
      const range = w.composerInsertion(id);
      const first = range.replace('voice');
      const view = w._composerApi(id).view;
      view.dispatch(view.state.tr.insertText('USER ', 1));
      const second = range.replace('final');
      const combined = w.composerText(id);
      const selection = w._composerPosition(view.state.doc, 'USER prefix fi'.length);
      view.dispatch(view.state.tr.insertText('!', selection));
      const edited = w.composerText(id);
      const overlap = range.replace('SHOULD NOT REPLACE');
      w.composerSetSelection(id, 0);
      const cancelled = w.composerInsertion(id);
      cancelled.dispose();
      const afterCancel = cancelled.replace('STALE');
      const switched = w.composerInsertion(id);
      w.composerBindOwner(id, 'B');
      w.composerSetText(id, 'B draft');
      const otherTask = switched.replace('A transcript');
      const final = w.composerText(id);
      w.composerSetText(id, 'tail'); w.composerSetSelection(id, 0);
      const emptyRange = w.composerInsertion(id);
      const current = w._composerApi(id).view;
      current.dispatch(current.state.tr.insertText('typed ', 1));
      const boundaryResult = emptyRange.replace('voice ');
      const editor = document.getElementById(id)!;
      editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      const duringIME = emptyRange.replace('must not disrupt native composition');
      const imeText = w.composerText(id);
      editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      return { first, second, combined, edited, overlap, afterCancel, otherTask, final, boundaryResult, boundaryText: w.composerText(id), duringIME, imeText };
    });
    expect(result).toEqual({ first: true, second: true, combined: 'USER prefix finalsuffix',
      edited: 'USER prefix fi!nalsuffix', overlap: false, afterCancel: false, otherTask: false, final: 'B draft', boundaryResult: true, boundaryText: 'typed voice tail', duringIME: false, imeText: 'typed voice tail' });
  } finally { await app.dispose(); }
});

for (const shape of ['5000-lines', 'long-paragraph'] as const) test(`${shape} retains untouched DOM and avoids whole-text work during a burst of local edits`, async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const page = app.page!;
    await page.evaluate(shape => {
      const w = window as any;
      const text = shape === '5000-lines' ? Array.from({ length: 5000 }, (_, n) => `line ${n}: 中文😀 \\(x^2\\)`).join('\n') : '中文😀 plain text '.repeat(1000);
      w.composerSetText('new-chat-input', text);
      w.composerSetSelection('new-chat-input', 10);
    }, shape);
    await page.waitForTimeout(250);
    const sample = await page.evaluate(async shape => {
      const w = window as any;
      const api = w._composerApi('new-chat-input');
      const stable = document.querySelectorAll('#new-chat-input p')[shape === '5000-lines' ? 4000 : 0];
      let serializations = 0;
      const original = w._composerDocumentText;
      w._composerDocumentText = (...args: any[]) => { serializations++; return original(...args); };
      const durations = [];
      try {
        for (let i = 0; i < 20; i++) {
          const before = performance.now();
          api.view.dispatch(api.view.state.tr.insertText('x', 10));
          durations.push(performance.now() - before);
        }
        const duringBurst = serializations;
        await new Promise(resolve => requestAnimationFrame(resolve));
        return { duringBurst, durations, stable: stable === document.querySelectorAll('#new-chat-input p')[shape === '5000-lines' ? 4000 : 0],
          paragraphs: document.querySelectorAll('#new-chat-input p').length };
      } finally { w._composerDocumentText = original; }
    }, shape);
    writeFileSync(info.outputPath('composer-performance.json'), JSON.stringify(sample, null, 2));
    expect(sample.duringBurst).toBe(0);
    expect(sample.stable).toBe(true);
    expect(sample.paragraphs).toBe(shape === '5000-lines' ? 5000 : 1);
    // A generous ceiling detects a full synchronous DOM rebuild without making
    // this a microbenchmark of the CI host. Actual timings remain in evidence.
    expect(Math.max(...sample.durations)).toBeLessThan(shape === '5000-lines' ? COMPOSER_EDIT_LIMIT_MS.multiline : COMPOSER_EDIT_LIMIT_MS.paragraph);
  } finally { await app.dispose(); }
});

test('an accepted delayed send preserves a newer identical draft and a switched task', async ({}, info) => {
  test.setTimeout(120_000);
  const app = new OrkasTestApp(info, { modelStub: true });
  try {
    await app.launch();
    const a = await app.invoke<any>('conversations.create', { title: 'Composer race A' });
    const b = await app.invoke<any>('conversations.create', { title: 'Composer race B' });
    const cidA = a.conversation.conversation_id, cidB = b.conversation.conversation_id;
    const page = app.page!;
    await page.evaluate(async cid => { const w = window as any; await w.loadConversations(); w.setView('conversation', cid); }, cidA);
    const input = page.locator('#chat-input');
    await expect(page.locator('#chat-header-title')).toHaveText('Composer race A');
    await input.fill('authored request');
    await page.evaluate(() => {
      const w = window as any;
      const original = w._chatAttachSnapshotForSend;
      w._chatAttachSnapshotForSend = async (...args: any[]) => {
        await new Promise(resolve => { w.releaseComposerSend = resolve; });
        return original(...args);
      };
      w.delayedComposerSend = w.handleChatSubmit();
    });
    await input.fill('new text');
    await input.fill('authored request');
    await page.evaluate(async () => {
      const w = window as any;
      w.releaseComposerSend();
      await w.delayedComposerSend;
    });
    await expect.poll(() => page.evaluate(() => (window as any).composerText('chat-input'))).toBe('authored request');
    await expect(page.locator('#chat-history .chat-message.user')).toContainText('authored request');
    // A second in-flight request belongs to A even while B is being edited.
    await input.fill('second request for A');
    await page.evaluate(() => { const w = window as any; w.delayedComposerSend = w.handleChatSubmit(); });
    await input.fill('unsent A survives');
    await page.evaluate(cid => (window as any).setView('conversation', cid), cidB);
    await expect(page.locator('#chat-header-title')).toHaveText('Composer race B');
    await input.fill('unsent B survives');
    await page.evaluate(async () => { const w = window as any; w.releaseComposerSend(); await w.delayedComposerSend; });
    await expect.poll(() => page.evaluate(() => (window as any).composerText('chat-input'))).toBe('unsent B survives');
    await page.evaluate(cid => (window as any).setView('conversation', cid), cidA);
    await expect.poll(() => page.evaluate(() => (window as any).composerText('chat-input'))).toBe('unsent A survives');
    const relaunched = await app.relaunch();
    await expect.poll(() => relaunched.evaluate(() => (window as any).composerText('chat-input'))).toBe('unsent A survives');
    await relaunched.evaluate(cid => (window as any).setView('conversation', cid), cidB);
    await expect.poll(() => relaunched.evaluate(() => (window as any).composerText('chat-input'))).toBe('unsent B survives');
    // Send a restored draft without typing: navigation must not resurrect the
    // accepted text merely because restore did not emit an input event.
    await relaunched.evaluate(() => {
      const w = window as any;
      const original = w._chatAttachSnapshotForSend;
      w._chatAttachSnapshotForSend = async (...args: any[]) => {
        await new Promise(resolve => { w.releaseRestoredSend = resolve; });
        return original(...args);
      };
      w.restoredSend = w.handleChatSubmit();
    });
    await relaunched.evaluate(cid => (window as any)._addQuote(cid, {
      text: 'reference added after send began', role: 'user', msgId: 'later-reference', sourceCid: cid,
    }), cidB);
    await relaunched.evaluate(cid => (window as any).setView('conversation', cid), cidA);
    await relaunched.evaluate(async () => { const w = window as any; w.releaseRestoredSend(); await w.restoredSend; });
    await expect.poll(() => relaunched.evaluate(() => (window as any).composerText('chat-input'))).toBe('unsent A survives');
    await relaunched.evaluate(cid => (window as any).setView('conversation', cid), cidB);
    await expect.poll(() => relaunched.evaluate(() => (window as any).composerText('chat-input'))).toBe('');
    await expect(relaunched.locator('#chat-quote-preview')).toContainText('reference added after send began');
    const persisted = await relaunched.evaluate(cid => (window as any)._readDraftData(cid), cidB);
    expect(persisted.text).toBe('');
    expect(persisted.references).toEqual([expect.objectContaining({ text: 'reference added after send began' })]);
  } finally { await app.dispose(); }
});

test('keeps draft attachments inside the task composer and scrolls long lists above the text', async ({}, info) => {
  const orkas = new OrkasTestApp(info, { configuredModel: false });
  try {
    await orkas.launch();
    const page = orkas.page!;
    await page.setViewportSize({ width: 1280, height: 800 });
    const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', { title: 'Review notes' });
    const navigationReady = page.waitForEvent('console', {
      predicate: message => message.text().includes('conversation detail turn navigation ready'),
    });
    await page.evaluate(cid => (window as any).setView('conversation', cid), conversation.conversation_id);
    await navigationReady;
    const input = page.locator('#chat-input');
    const card = page.locator('.chat-input-area').filter({ has: input });
    const files = page.locator('#chat-attachments');
    const remove = files.locator('.chat-attach-remove');
    const attach = async (names: string[]) => {
      await orkas.selectFilesOnNextDialog(names.map(name => orkas.createFixtureFile(name, 'Notes for ' + name)));
      await page.locator('#chat-attach-btn').click();
      await expect(remove).toHaveCount(names.length);
    };
    await input.fill('Review these notes');
    const cardHeight = () => card.evaluate(el => {
      if (!(el instanceof HTMLElement)) throw new Error('Expected an HTML composer card');
      return el.offsetHeight;
    });
    const restingHeight = await cardHeight();
    await attach(['notes.txt']);
    const bounds = (await card.boundingBox())!;
    const row = (await files.boundingBox())!;
    expect(row.y).toBeGreaterThan(bounds.y);
    expect(row.y + row.height).toBeLessThanOrEqual((await input.boundingBox())!.y);
    await card.screenshot({ path: info.outputPath('task-draft.png') });
    await remove.click();
    await expect(files).toBeHidden();
    await expect.poll(cardHeight).toBe(restingHeight);
    await card.screenshot({ path: info.outputPath('task-draft-no-files.png') });

    await page.setViewportSize({ width: 900, height: 600 });
    await attach(Array.from({ length: 12 }, (_, i) => `project-review-notes-for-chapter-${i}.txt`));
    await remove.last().scrollIntoViewIfNeeded();
    expect(await files.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await expect(remove.last()).toBeInViewport({ ratio: 1 });
    await expect(input).toBeInViewport({ ratio: 1 });
    await expect(page.locator('#chat-send-btn')).toBeInViewport({ ratio: 1 });
    await card.screenshot({ path: info.outputPath('task-draft-scroll.png') });
    await remove.last().click();
    await expect(remove).toHaveCount(11);
    await expect(input).toHaveText('Review these notes');
    await page.setViewportSize({ width: 640, height: 480 });
    await input.fill('Review each chapter in order.\n'.repeat(18));
    await page.screenshot({ path: info.outputPath('task-draft-long.png') });
    await expect(page.locator('#chat-send-btn')).toBeInViewport({ ratio: 1 });
    await expect(files).toBeInViewport({ ratio: 1 });
    await expect(card).toBeInViewport({ ratio: 1 });
    expect(await files.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await remove.last().scrollIntoViewIfNeeded();
    await expect(remove.last()).toBeInViewport({ ratio: 1 });
  } finally { await orkas.dispose(); }
});

test('a rejected background send does not mix its text with a newer attachment-only draft', async ({}, info) => {
  const app = new OrkasTestApp(info, { modelStub: true });
  try {
    await app.launch();
    const first = await app.invoke<any>('conversations.create', { title: 'Draft attachment A' });
    const other = await app.invoke<any>('conversations.create', { title: 'Draft attachment B' });
    const cid = first.conversation.conversation_id;
    const page = app.page!;
    await page.evaluate(async target => {
      const w = window as any;
      await w.loadConversations();
      w.setView('conversation', target);
      const apiFetch = w.apiFetch;
      w.apiFetch = async (endpoint: string, options: unknown) => {
        if (endpoint !== `/api/conversations/${target}/send/stream`) return apiFetch(endpoint, options);
        await new Promise<void>(resolve => { w.releaseRejectedSend = resolve; });
        return new Response('data: {"type":"error","admission_rejected":true}\n\n');
      };
    }, cid);
    const input = page.locator('#chat-input');
    await expect(page.locator('#chat-header-title')).toHaveText('Draft attachment A');
    await input.fill('Summarize the January report');
    await page.evaluate(() => {
      const w = window as any;
      w.rejectedSend = w.handleChatSubmit();
    });
    await page.waitForFunction(() => !!(window as any).releaseRejectedSend);
    await expect(input).toBeEmpty();

    const fileName = 'february-report.txt';
    const attachment = page.locator('#chat-attachments .chat-attach-chip', { hasText: fileName });
    await app.selectFilesOnNextDialog([app.createFixtureFile(fileName, 'New February draft')]);
    await page.locator('#chat-attach-btn').click();
    await expect(attachment).toBeVisible();
    await expect(attachment).not.toHaveClass(/\bis-uploading\b/);

    await page.evaluate(target => (window as any).setView('conversation', target), other.conversation.conversation_id);
    await expect(page.locator('#chat-header-title')).toHaveText('Draft attachment B');
    await input.fill('Independent draft in B');
    const rejected = await page.evaluate(() => {
      const w = window as any;
      w.releaseRejectedSend();
      return w.rejectedSend;
    });
    expect(rejected).toMatchObject({ sendStatus: 'rejected' });
    await expect(input).toHaveText('Independent draft in B');

    await page.evaluate(target => (window as any).setView('conversation', target), cid);
    await expect(page.locator('#chat-header-title')).toHaveText('Draft attachment A');
    await expect(attachment).toBeVisible();
    await expect(input).toHaveText('');
    expect(app.modelRequests).toHaveLength(0);
  } finally { await app.dispose(); }
});

test('reopening New Task restores the unsent text and attachment for the active local profile', async ({}, info) => {
  // The scenario relaunches the native fixture to verify durable recovery.
  test.setTimeout(150_000);
  const app = new OrkasTestApp(info, { modelStub: true });
  try {
    await app.launch();
    let page = app.page!;
    const draft = '请整理附件\nKeep the original wording.';
    const name = 'notes-for-next-task.txt';
    await app.selectFilesOnNextDialog([app.createFixtureFile(name, 'Notes to organize')]);
    await page.locator('#new-chat-attach-btn').click();
    await expect(page.locator('#new-chat-attachments .chat-attach-label')).toHaveText([name]);
    await page.locator('#new-chat-input').fill(draft);
    page = await app.relaunch();
    await expect(page.locator('#new-chat-attachments .chat-attach-label')).toHaveText([name]);
    expect(await page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe(draft);

    await page.locator('#new-chat-send-btn').click();
    await expect(page.locator('#chat-history .chat-message.user')).toContainText('Keep the original wording.');
    await expect(page.locator('#chat-history .chat-message.user').getByRole('button', { name, exact: true })).toBeVisible();
    page = await app.relaunch();
    await page.locator('#new-chat-btn').click();
    await expect(page.locator('#new-chat-input')).toHaveText('');
    await expect(page.locator('#new-chat-attachments .chat-attach-label')).toHaveCount(0);
  } finally { await app.dispose(); }
});

test('a restored task template still requires completing its placeholder', async ({}, info) => {
  const app = new OrkasTestApp(info, { modelStub: true });
  try {
    await app.launch();
    const template = 'Summarize [your subject] in five points.';
    await app.page!.evaluate(text => (window as any).prefillCommander(text), template);
    const page = await app.relaunch();
    const input = page.locator('#new-chat-input');
    await expect(input).toHaveText(template);
    await page.locator('#new-chat-send-btn').click();
    const alert = page.locator('.ui-dialog-overlay:visible');
    await expect(alert).toContainText(await page.evaluate(() => (window as any).t('oss.task_required')));
    await alert.locator('[data-act="ok"]').click();
    await expect(page.locator('#panel-new-chat')).toHaveClass(/\bactive\b/);
    await expect(input).toHaveText(template);

    await input.fill('');
    const reopened = await app.relaunch();
    await expect(reopened.locator('#new-chat-input')).toHaveText('');
  } finally { await app.dispose(); }
});

test('new-chat preflight failure keeps the draft; successful retry leaves later input intact', async ({}, info) => {
  test.setTimeout(120_000);
  const app = new OrkasTestApp(info, { modelStub: true });
  try {
    await app.launch();
    const page = app.page!;
    const input = page.locator('#new-chat-input');
    await input.fill('first request');
    await page.evaluate(() => {
      const w = window as any;
      const original = w._chatAttachSnapshotForSend;
      w._chatAttachSnapshotForSend = async (...args: any[]) => {
        const failed = await new Promise(resolve => { w.releaseNewComposer = resolve; });
        return failed ? { ok: false } : original(...args);
      };
      w.delayedNewSend = w.handleNewChatSubmit();
    });
    await page.evaluate(() => (window as any).releaseNewComposer(true));
    await expect(page.locator('.ui-dialog-overlay:visible')).toBeVisible();
    await page.locator('.ui-dialog-overlay:visible [data-act="ok"]').click();
    await page.evaluate(() => (window as any).delayedNewSend);
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe('first request');
    await page.evaluate(() => { const w = window as any; w.delayedNewSend = w.handleNewChatSubmit(); });
    await input.fill('later request remains here');
    await page.evaluate(async () => { const w = window as any; w.releaseNewComposer(false); await w.delayedNewSend; });
    await expect(page.locator('#panel-new-chat')).toHaveClass(/\bactive\b/);
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe('later request remains here');
    const listed = await app.invoke<any>('conversations.list');
    expect(listed.conversations.filter((item: any) => item.title === 'first request')).toHaveLength(1);
    const reopened = await app.relaunch();
    await expect(reopened.locator('#new-chat-input')).toHaveText('later request remains here');
  } finally { await app.dispose(); }
});

test('copy and cut preserve token payloads, and metadata refresh does not steal another control’s selection', async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const page = app.page!;
    const result = await page.evaluate(() => {
      const w = window as any;
      const id = 'new-chat-input';
      const token = w._chatUseTokenFor({ kind: 'skill', id: 'fixture', name: '中文 😀' });
      const authored = `before ${token}\n\\(x^2\\) after\n`;
      w.composerSetText(id, authored);
      w.composerSetSelection(id, 0, authored.length);
      const view = w._composerApi(id).view;
      const copy = view.serializeForClipboard(view.state.selection.content());
      const clipboard = new DataTransfer();
      document.getElementById(id)!.dispatchEvent(new ClipboardEvent('cut', { clipboardData: clipboard, cancelable: true, bubbles: true }));
      const cut = w.composerText(id);
      w.OrkasEditor.undo(view.state, view.dispatch);
      const restored = w.composerText(id);
      const field = document.createElement('input');
      document.body.appendChild(field);
      field.value = 'other control'; field.focus(); field.setSelectionRange(2, 5);
      w.refreshAllChatComposers();
      const focusPreserved = document.activeElement === field && field.selectionStart === 2 && field.selectionEnd === 5;
      field.remove();
      return { authored, copied: copy.text, clipboard: clipboard.getData('text/plain'), cut, restored, focusPreserved };
    });
    expect(result.copied).toBe(result.authored);
    expect(result.clipboard).toBe(result.authored);
    expect(result.cut).toBe('');
    expect(result.restored).toBe(result.authored);
    expect(result.focusPreserved).toBe(true);
  } finally { await app.dispose(); }
});

test('completes a multiline resource token without corrupting the caret or trailing lines', async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const page = app.page!;
    const editor = page.locator('#new-chat-input');
    await editor.fill('@{skill:line one\nline two');
    await editor.press('End');
    await editor.press('}');
    await expect(editor.locator('[data-kind="skill"]')).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe('@{skill:line one\nline two}');
    await editor.press('Shift+Enter');
    await page.keyboard.insertText('tail');
    await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe('@{skill:line one\nline two}\ntail');
  } finally { await app.dispose(); }
});


test('disabled composers preserve selection and copy but cannot send, delete or undo until re-enabled', async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const page = app.page!;
    const input = page.locator('#new-chat-input');
    await input.fill('draft');
    await input.press('End');
    await page.keyboard.insertText('!');
    await page.evaluate(() => {
      const w = window as any;
      w.submitCount = 0;
      w.handleNewChatSubmit = () => { w.submitCount++; };
      w.composerSetDisabled('new-chat-input', true);
    });
    await expect(input).toHaveAttribute('contenteditable', 'false');
    for (const key of ['Enter', 'Backspace', 'Delete', `${modifier}+z`]) await input.press(key);
    expect(await page.evaluate(() => (window as any).submitCount)).toBe(0);
    expect(await page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe('draft!');
    await page.evaluate(() => {
      const w = window as any;
      w.composerSetSelection('new-chat-input', 0, 6);
      const data = new DataTransfer();
      document.getElementById('new-chat-input')!.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
      w.copiedDisabled = data.getData('text/plain');
      w.composerSetDisabled('new-chat-input', false);
      w.composerSetSelection('new-chat-input', 6);
      w.focusChatRichComposer('new-chat-input');
    });
    expect(await page.evaluate(() => (window as any).copiedDisabled)).toBe('draft!');
    await input.press('Backspace');
    expect(await page.evaluate(() => (window as any).composerText('new-chat-input'))).toBe('draft');
    await input.press('Enter');
    expect(await page.evaluate(() => (window as any).submitCount)).toBe(1);
  } finally { await app.dispose(); }
});


test('Home immediately after refocus crosses an atomic recipient without restoring the old caret', async ({}, info) => {
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const page = app.page!;
    const input = page.locator('#new-chat-input');
    for (let attempt = 0; attempt < 5; attempt++) {
      await input.fill('@commander 你好，check the request');
      await input.press('End');
      await page.locator('#new-chat-recipient-chip').focus();
      await page.evaluate(() => (window as any).focusChatRichComposer('new-chat-input'));
      // No settling delay: this must work inside the engine's focus window.
      await input.press('Home');
      for (let step = 0; step < 5; step++) await input.press('ArrowRight');
      await page.keyboard.insertText('X');
      await expect.poll(() => page.evaluate(() => (window as any).composerText('new-chat-input')))
        .toBe('@commander 你好，Xcheck the request');
    }
  } finally { await app.dispose(); }
});

test('returning before a queue receipt consumes the original draft and only its references', async ({}, info) => {
  const app = new OrkasTestApp(info, { modelStub: true });
  try {
    await app.launch();
    const a = (await app.invoke<any>('conversations.create', { title: 'Receipt A' })).conversation.conversation_id;
    const b = (await app.invoke<any>('conversations.create', { title: 'Receipt B' })).conversation.conversation_id;
    const page = app.page!;
    await page.evaluate(async cid => {
      const w = window as any;
      await w.loadConversations();
      w.setView('conversation', cid);
    }, a);
    await page.locator('#chat-input').fill('first submission');
    const result = await page.evaluate(async ([a, b]) => {
      const w = window as any;
      const pending = w.isConvPending, admit = w._admitQueuedComposerSend;
      const requests: any[] = [];
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const ready = new Promise<void>(resolve => { entered = resolve; });
      try {
        w.isConvPending = () => true;
        w._admitQueuedComposerSend = async (_cid: string, submission: any) => {
          requests.push(submission.payload);
          entered();
          await gate;
          return { status: 'accepted' };
        };
        w._addQuote(a, { sourceCid: b, msgId: 'original', text: 'old reference' });
        const sending = w.handleChatSubmit();
        await ready;
        w.setView('conversation', b);
        w.setView('conversation', a);
        w._addQuote(a, { sourceCid: b, msgId: 'later', text: 'next reference' });
        release();
        await sending;
        const text = w.composerText('chat-input');
        w.composerSetText('chat-input', 'next submission');
        await w.handleChatSubmit();
        return { text, sent: requests.map(r => r.references?.map((ref: any) => ref.source_msg_id)) };
      } finally {
        w.isConvPending = pending;
        w._admitQueuedComposerSend = admit;
      }
    }, [a, b]);
    expect(result).toEqual({ text: '', sent: [['original'], ['later']] });
  } finally { await app.dispose(); }
});

test('restores forwarded references separately for home and project drafts after restart', async ({}, info) => {
  test.setTimeout(120_000);
  const app = new OrkasTestApp(info, { configuredModel: false });
  try {
    await app.launch();
    const pid = (await app.invoke<any>('projects.create', { name: 'Quote destination' })).project.project_id;
    let page = app.page!;
    await page.evaluate(() => (window as any)._stageReferencesForNewTask([
      { sourceCid: 'source', msgId: 'home', text: 'home reference' },
    ]));
    await page.locator('#new-chat-input').fill('home draft');
    await page.evaluate(id => (window as any)._stageReferencesForNewTask([
      { sourceCid: 'source', msgId: 'project', text: 'project reference' },
    ], id), pid);
    await expect(page.locator('#project-detail-title')).toHaveText('Quote destination');
    await expect(page.locator('#project-chat-quote-preview')).toContainText('project reference');
    await page.locator('#project-chat-input').fill('project draft');
    await page.locator('#new-chat-btn').click();
    await expect(page.locator('#new-chat-quote-preview')).toContainText('home reference');
    page = await app.relaunch();
    await expect(page.locator('#new-chat-input')).toHaveText('home draft');
    expect.soft(await page.locator('#new-chat-quote-preview .chat-quote-body').allTextContents()).toEqual(['home reference']);
    await page.evaluate(id => (window as any).setView('project', id), pid);
    await expect(page.locator('#project-detail-title')).toHaveText('Quote destination');
    await expect(page.locator('#project-chat-input')).toHaveText('project draft');
    await expect(page.locator('#project-chat-quote-preview .chat-quote-item')).toContainText(['project reference']);
  } finally { await app.dispose(); }
});
