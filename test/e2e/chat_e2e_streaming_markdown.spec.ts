import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { classifyNativeCommentary } from '../../src/main/features/group_chat/message-display';
import { loadRetainedFilePage } from './fixtures/retained-file-page';

// Real renderer, DOMPurify, local MathJax and fonts. No account or model calls.
test.use({ launchOptions: { executablePath: process.env.ORKAS_E2E_BROWSER_PATH } });
const renderer = path.resolve(__dirname, '../../src/renderer');
const index = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
const mathConfig = index.slice(index.indexOf('window.MathJax = {'), index.indexOf('</script>', index.indexOf('window.MathJax = {')));
const capturedLogs = new WeakMap<Page, Array<{ level: string; message: string }>>();

for (const [locale, width, height] of [['zh', 1280, 800], ['en', 760, 560]] as const) {
  test(`message reading keeps actions and history navigation reachable (${locale})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await setup(page);
    const dictionary = JSON.parse(fs.readFileSync(path.join(renderer, 'locales', `${locale}.json`), 'utf8'));
    await page.evaluate(({ dictionary, locale }) => {
      const w = window as any;
      w.t = (key: string) => dictionary[key] || key;
      document.documentElement.lang = locale;
      document.querySelector('#composer')?.remove();
      const history = document.querySelector('#chat-history') as HTMLElement;
      history.style.width = '100%';
      history.style.height = '100vh';
      history.style.marginBottom = '0';
      history.replaceChildren();
      const content = locale === 'zh'
        ? '**品牌核对完成。这个名称已有相近业务使用，建议继续筛选。**\n\n- **公司**：现有品牌已在多个市场开展业务。\n- **业务**：内容生成、搜索优化及营销自动化。\n- **来源**：[查看官网](https://example.com)\n\n已确认实际使用；商标注册范围仍需进一步核实。'
        : '**Brand review complete. A business in the same category already uses this name.**\n\n- **Company**: An existing brand operates across several markets.\n- **Business**: Content generation, search optimization and marketing automation.\n- **Source**: [Company website](https://example.com)\n\nActual use is confirmed; trademark coverage still needs verification.';
      w.appendChatMessage({ role: 'assistant', content, _from: 'commander', _msg_id: 'review', time: 1794489000000 }, false);
      w.appendChatMessage({ role: 'user', content: locale === 'zh' ? '继续筛选新名称' : 'Continue with new names', _msg_id: 'follow-up', time: 1794489060000 }, false);
      w._setLoadNewerHistory(history, 'fixture', 20);
    }, { dictionary, locale });
    const message = page.locator('.chat-message.assistant');
    const copy = message.locator('.bubble-copy-btn');
    await copy.focus();
    await expect(copy).toBeFocused();
    await expect(message.locator('.chat-bubble-actions')).toHaveCSS('opacity', '1');
    await expect(message.locator('.bubble-archive-btn')).toBeInViewport();
    await expect(page.locator('.chat-history-load-newer')).toBeInViewport();
    expect(await page.locator('#chat-history').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await message.locator('.bubble-action-btn').evaluateAll(buttons => buttons.every(button => {
      const bounds = button.getBoundingClientRect();
      const bubble = button.closest('.chat-message')!.getBoundingClientRect();
      return bounds.left >= bubble.left && bounds.right <= bubble.right + 1 && bounds.height >= 24;
    }))).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`message-reading-${locale}.png`) });
  });
}

test('resolves scoped task previews after delayed final math and preserves complete visible characters', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    w.currentUserId = 'fixture-user';
    w.taskReferenceReads = [];
    // Saved task links also refresh the sidebar through the real list loader.
    // Supply its local transport and DOM boundary in this renderer-only fixture.
    document.body.insertAdjacentHTML('beforeend', '<div id="conversation-list"></div>');
    w.sidebarRequests = [];
    w.apiFetch = async (url: string) => {
      const request = new URL(url, 'http://fixture.invalid');
      if (request.pathname !== '/api/conversations/list' || request.searchParams.get('mode') !== 'startup') {
        throw new Error(`Unexpected fixture request: ${request.pathname}`);
      }
      w.sidebarRequests.push(url);
      return { json: async () => ({ ok: true, conversations: [] }) };
    };
    w.orkas.invoke = async (_channel: string, payload: any) => {
      w.taskReferenceReads.push(payload.references);
      return { ok: true, references: [{ kind: 'todo', task_id: 't_123456789abc', project_id: 'p_source',
        title: '👨‍👩‍👧‍👦一二三四五六七八九十甲乙丙丁戊' }] };
    };
    w.typesetMathHtml = async (html: string) => {
      await new Promise<void>(resolve => { w.releaseFinalTaskMath = resolve; });
      return html;
    };
    w._streamingSetFinal(w.msg, 'Saved `t_123456789abc`. Formula \\(x^2\\).');
    w._mountSavedTaskChips(w.msg, [{ kind: 'todo', task_id: 't_123456789abc', project_id: 'p_source', title: 'Receipt' }]);
    w._appNavLoadFeature = async (_feature: string, run: Function) => run();
    w.focusTodo = (pid: string, id: string) => { w.openedTask = [pid, id]; };
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).releaseFinalTaskMath)).toBe('function');
  await page.evaluate(() => (window as any).releaseFinalTaskMath());
  const preview = page.locator('[data-role="final"] button.chat-task-reference');
  await expect(preview).toHaveText('👨‍👩‍👧‍👦一二三四五六七八九十甲乙丙丁…');
  await expect(preview).toHaveAttribute('title', '👨‍👩‍👧‍👦一二三四五六七八九十甲乙丙丁戊');
  expect(await page.evaluate(() => (window as any).taskReferenceReads)).toEqual([
    [{ kind: 'todo', task_id: 't_123456789abc', project_id: 'p_source', fallback_global: false }],
  ]);
  await preview.focus();
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => (window as any).openedTask)).toEqual(['p_source', 't_123456789abc']);
  await expect(page.locator('#conversation-list')).toHaveText('sidebar.conv_empty');
  expect(await page.evaluate(() => (window as any).sidebarRequests.length)).toBe(1);
});

test('keeps unresolved task IDs literal and resolves fresh content when the reply reopens', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    w.currentUserId = 'fixture-user';
    w.orkas.invoke = async () => ({ ok: false });
    w._streamingSetFinal(w.msg, 'Saved `t_123456789abc`.');
    w._mountSavedTaskChips(w.msg, []);
  });
  await page.evaluate('_chatTaskReferenceReads');
  await expect(page.locator('[data-role="final"] button.chat-task-reference')).toHaveCount(0);
  await expect(page.locator('[data-role="final"] code')).toHaveText('t_123456789abc');
  await page.evaluate(() => {
    const w = window as any;
    w.orkas.invoke = async () => ({ ok: true, references: [{ kind: 'todo', task_id: 't_123456789abc',
      project_id: '', title: '123456789012345' }] });
    w._setStreamingFinalHtml(w.msg.querySelector('[data-role="final"]'),
      `<div class="markdown-body">${w._renderMessageMarkdown('Saved `t_123456789abc`.')}</div>`);
    w._mountSavedTaskChips(w.msg, []);
  });
  await expect(page.locator('[data-role="final"] button.chat-task-reference')).toHaveText('123456789012345');
});

test('renders process commentary formulas and retains completed formulas as the prose grows', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    w.commentary = document.createElement('div');
    w.msg.querySelector('.stream-process-body').appendChild(w.commentary);
    w._setProcessCommentaryLineContent(w.commentary, 'First result: \\(x^2\\).');
  });
  const commentary = page.locator('.stream-process-commentary');
  await expect(commentary.locator('mjx-container')).toHaveCount(1);
  await expect(commentary.locator('.stream-process-commentary-text')).toContainText('First result:');
  await page.evaluate(() => {
    const w = window as any;
    w.commentaryMath = w.commentary.querySelector('mjx-container');
    w._setProcessCommentaryLineContent(w.commentary, 'First result: \\(x^2\\).\n\nSecond result: \\(y^3\\).');
  });
  await expect(commentary.locator('mjx-container')).toHaveCount(2);
  expect(await page.evaluate(() => {
    const w = window as any;
    return w.commentaryMath.isConnected && w.commentary.querySelector('mjx-container') === w.commentaryMath;
  })).toBe(true);
  await expect(commentary).toContainText('Second result:');
});

test.afterEach(async ({ page }, testInfo) => {
  const logs = capturedLogs.get(page) || [];
  const fontWarnings = logs.filter(isFontFallbackNotice);
  if (fontWarnings.length) {
    // Chromium can emit this even for bundled file:// fonts. Classify it as
    // recovered only after the actual FontFaceSet confirms successful loads;
    // frame assertions separately reject any visible formula size change.
    const fonts = await page.evaluate(async () => {
      await document.fonts.ready;
      const faces = Array.from(document.fonts);
      return { failed: faces.filter(font => font.status === 'error').length,
        loaded: faces.filter(font => font.status === 'loaded').length };
    });
    expect(fonts.failed).toBe(0);
    expect(fonts.loaded).toBeGreaterThan(0);
    testInfo.annotations.push({ type: 'warning', description: `${fontWarnings.length} local MathJax font fallback notices; fonts loaded successfully` });
  }
  const unknown = logs.filter(log => !isFontFallbackNotice(log)
    && !(log.level === 'info' && log.message === '[mathjax] ready'));
  await testInfo.attach('browser-log-audit.json', { body: JSON.stringify({ total: logs.length,
    startup: logs.length - unknown.length - fontWarnings.length, recoveredFontNotices: fontWarnings.length,
    unexpected: unknown.map(log => ({ ...log, message: log.message.replace(/file:\/\/\/\S+/g, '[local-file]') })) }), contentType: 'application/json' });
  expect(unknown).toEqual([]);
});

async function setup(page: Page) {
  const logs: Array<{ level: string; message: string }> = [];
  capturedLogs.set(page, logs);
  page.on('pageerror', e => logs.push({ level: 'error', message: e.message }));
  page.on('console', m => logs.push({ level: m.type(), message: m.text() }));
  const scripts = ['icons', 'avatar', 'strip-structural-blocks', 'utils', 'math', 'composer-input', 'conversation'];
  const fixture = test.info().outputPath('renderer.html');
  fs.mkdirSync(path.dirname(fixture), { recursive: true });
  fs.writeFileSync(fixture, `<!doctype html><html><head><meta charset="utf-8">
    <base href="${pathToFileURL(renderer + path.sep).href}">
    <link rel="stylesheet" href="style.css">
    <script>window.createLogger = () => console; window.t = key => key;
    window.currentCid = 'fixture'; window.currentView = 'conversation'; window.conversations = [];
    window.pendingConvs = new Map(); window.groupBusyConvs = new Map(); window.isConvPending = () => false;
    window.orkas = { onPushEvent() { return () => {}; } }; ${mathConfig}</script>
    <script src="vendor/dompurify/purify.min.js"></script>
    <script src="vendor/prosemirror/prosemirror.min.js"></script>
    ${scripts.map(name => `<script src="modules/${name}.js"></script>`).join('')}
    </head><body><textarea id="composer"></textarea>
    <div id="chat-history" class="chat-history" style="height:500px;width:850px;overflow:auto"></div></body></html>`);
  await loadRetainedFilePage(page, fixture);
  await page.evaluate(() => {
    const w = window as any;
    const history = document.querySelector('#chat-history') as any;
    history._stickyEnabled = false;
    history.innerHTML = '<div class="chat-message assistant" data-message-actions="errors-only"><div class="chat-bubble"><details class="stream-process" data-role="process-container"><summary class="stream-process-summary"></summary><div class="stream-process-body" data-role="process"></div></details><div data-role="final" style="display:none"></div></div></div>';
    w.msg = history.firstElementChild;
    w.finalEl = w.msg.querySelector('[data-role="final"]');
    w.frames = [];
    w.mutations = 0;
    w.observe = (minimumFormulas = 0) => {
      let previousProgress = 0;
      const originalFormulas = [...w.finalEl.querySelectorAll('mjx-container')]
        .map((node: HTMLElement) => ({ node, size: node.getBoundingClientRect() }));
      const sample = () => {
        const formulas = [...w.finalEl.querySelectorAll('mjx-container')];
        const clone = w.finalEl.cloneNode(true);
        clone.querySelectorAll('mjx-container').forEach((n: Element) => n.remove());
        const text = clone.textContent || '';
        const progress = Math.max(0, ...Array.from(text.matchAll(/token-(\d+)/g), (m: any) => Number(m[1])));
        const frame = { formulas: formulas.length, visible: formulas.every((n: any) => n.getBoundingClientRect().height > 0),
          stableFormulaSize: originalFormulas.every(({ node, size }: any) => {
            const current = node.getBoundingClientRect();
            return w.finalEl.contains(node) && Math.abs(current.width - size.width) < 1 && Math.abs(current.height - size.height) < 1;
          }),
          rawCompletedMath: /\\\([^\n]*?\\\)|\$\$[\s\S]+?\$\$/.test(text),
          blank: !w.finalEl.textContent?.trim(), backwards: progress < previousProgress };
        w.frames.push(frame);
        previousProgress = Math.max(previousProgress, progress);
      };
      const observer = new MutationObserver(() => { w.mutations++; sample(); });
      observer.observe(w.finalEl, { childList: true, subtree: true, characterData: true });
      let stopped = false;
      const tick = () => { if (!stopped) { sample(); requestAnimationFrame(tick); } };
      requestAnimationFrame(tick);
      w.stopObserving = () => { stopped = true; observer.disconnect(); return { frames: w.frames, minimumFormulas, mutations: w.mutations }; };
    };
  });
  return logs;
}

async function settled(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const w = window as any;
    return w.msg.dataset.streamPaintedDisplay === w.msg.dataset.finalText;
  })).toBe(true);
}

async function checkFrames(page: Page, testInfo: any) {
  const report = await page.evaluate(() => (window as any).stopObserving());
  await testInfo.attach('stream-frames.json', { body: JSON.stringify(report), contentType: 'application/json' });
  expect(report.frames.length).toBeGreaterThan(5);
  for (const frame of report.frames) {
    expect(frame).toMatchObject({ visible: true, stableFormulaSize: true, rawCompletedMath: false, blank: false, backwards: false });
    expect(frame.formulas).toBeGreaterThanOrEqual(report.minimumFormulas);
  }
  return report;
}

function isFontFallbackNotice(log: { level: string; message: string }) {
  return log.level === 'info' && log.message.startsWith('Slow network is detected.')
    && log.message.includes('Fallback font will be used while loading: file:')
    && /\/vendor\/mathjax\/output\/chtml\/fonts\/woff-v2\/MathJax_[\w-]+\.woff$/.test(log.message);
}

for (const formulas of [false, true]) {
  test(`foreground snapshot keeps the readable reply while ${formulas ? 'formula' : 'prose'} repaint waits`, async ({ page }, testInfo) => {
    await setup(page);
    await page.evaluate(formulas => {
      const w = window as any;
      w.msg.dataset.fromActor = 'codex-agent';
      w.msg.dataset.turnId = 'foreground';
      w._stampRenderKey(w.msg, 'fixture', w._segmentRenderKey('foreground', 0));
      w.prefix = formulas ? 'Readable \\(a+b\\). token-1.' : 'Readable reply token-1.';
      w._streamingAppendFinalDelta(w.msg, w.prefix, 'final_answer');
    }, formulas);
    await settled(page);
    await page.evaluate(formulas => {
      const w = window as any;
      w.observe(formulas ? 1 : 0);
      const queue = w._queueStreamingPaint;
      // Hold the scheduled body paint at the real recovery boundary. The DOM
      // must remain readable even when frame scheduling is delayed on resume.
      w._queueStreamingPaint = (msg: any, slot: string, paint: () => void) => {
        if (slot === 'final') w.releaseRecoveredPaint = () => queue(msg, slot, paint);
        else queue(msg, slot, paint);
      };
      w._restoreLiveDisplaySnapshot('fixture', { sequence: 2, turns: [{
        actor: 'codex-agent', turn_id: 'foreground', records: [{
          from: 'codex-agent', turn_id: 'foreground', seg: 0,
          text: w.prefix + (formulas ? ' New \\(c+d\\). token-2.' : ' New text token-2.'), process: [],
        }],
      }] });
    }, formulas);
    await expect(page.locator('[data-role="final"]')).toBeVisible();
    await expect(page.locator('[data-role="final"]')).toContainText('Readable');
    await page.waitForTimeout(120);
    await page.evaluate(() => (window as any).releaseRecoveredPaint());
    await settled(page);
    await expect(page.locator('[data-role="final"]')).toContainText('token-2');
    await page.waitForTimeout(120);
    await checkFrames(page, testInfo);
  });
}

test('coalesces across frames while preserving long Markdown, typing and the latest trailing text', async ({ page }, testInfo) => {
  await setup(page);
  const text = '## Report\n\nUse `code` and **emphasis**.\n\n| Item | Value |\n| --- | --- |\n| Revenue | 42 |\n\n```js\nconst value = 42;\n```\n\n'.repeat(80);
  await page.evaluate(text => (window as any)._streamingAppendFinalDelta((window as any).msg, text, 'final_answer'), text);
  await settled(page);
  await page.evaluate(() => {
    const w = window as any; w.observe();
    w.streaming = (async () => {
      for (let i = 1; i <= 48; i++) {
        await new Promise(requestAnimationFrame);
        w._streamingAppendFinalDelta(w.msg, ` token-${i}`, 'final_answer');
      }
    })();
  });
  await page.locator('#composer').fill('Typing remains available');
  await expect(page.locator('#composer')).toHaveValue('Typing remains available');
  await page.evaluate(() => (window as any).streaming);
  await settled(page);
  await expect(page.locator('[data-role="final"]')).toContainText('token-48');
  await expect(page.locator('[data-role="final"] pre')).toHaveCount(80);
  await expect(page.locator('[data-role="final"] table')).toHaveCount(80);
  const report = await checkFrames(page, testInfo);
  // A real sequence of 48 separate animation frames must not rebuild the
  // entire answer on every frame. Count observable DOM commits, not calls.
  expect(report.mutations).toBeLessThan(24);
});

test('keeps rendered formulas visible through split math, prose appends and finalization', async ({ page }, testInfo) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    w._streamingAppendFinalDelta(w.msg, '已知 \\(y=2x+b\\)。\n\n', 'final_answer');
  });
  await settled(page);
  await expect(page.locator('[data-role="final"] mjx-container')).toHaveCount(1);
  await page.evaluate(async () => {
    const w = window as any; w.observe(1);
    const pieces = ['\n$$', '\\int_0^1', ' x^2', ' dx', '$$', ...Array.from({ length: 24 }, (_, i) => ` token-${i + 1}`)];
    for (const piece of pieces) {
      w._streamingAppendFinalDelta(w.msg, piece, 'final_answer');
      await new Promise(r => setTimeout(r, 20));
    }
    w._streamingSetFinal(w.msg, w.msg.dataset.finalText + '\n\nCompleted.');
  });
  await settled(page);
  await expect(page.locator('[data-role="final"] mjx-container')).toHaveCount(2);
  await expect(page.locator('[data-role="final"]')).toContainText('Completed.');
  await checkFrames(page, testInfo);
  await page.screenshot({ path: testInfo.outputPath('formulas-completed.png') });
});

test('identical formula display keeps existing formula nodes', async ({ page }, testInfo) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    w.source = 'Stable \\(a+b\\).';
    w._streamingAppendFinalDelta(w.msg, w.source, 'final_answer');
  });
  await settled(page);
  await page.evaluate(async () => {
    const w = window as any; w.observe(1);
    w.originalFormula = w.finalEl.querySelector('mjx-container');
    for (let i = 0; i < 12; i++) {
      w._paintStreamingFinalMarkdown(w.msg, w.finalEl, w.source);
      await new Promise(requestAnimationFrame);
    }
  });
  const report = await checkFrames(page, testInfo);
  expect(report.mutations).toBe(0);
  expect(await page.evaluate(() => {
    const w = window as any; return w.originalFormula === w.finalEl.querySelector('mjx-container');
  })).toBe(true);
});

for (const terminal of ['final', 'stop', 'error'] as const) {
  test(`late formula work cannot overwrite ${terminal}`, async ({ page }, testInfo) => {
    await setup(page);
    await page.evaluate(() => {
      const w = window as any;
      w._streamingAppendFinalDelta(w.msg, 'Stable \\(a+b\\).', 'final_answer');
    });
    await settled(page);
    await page.evaluate(() => {
      const w = window as any; w.observe(1);
      const typeset = w.typesetMathHtml;
      let delayed = false;
      w.typesetMathHtml = async (html: string) => {
        const result = await typeset(html);
        if (!delayed) {
          delayed = true;
          await new Promise<void>(resolve => { w.releaseOldMath = resolve; });
        }
        return result;
      };
      w._streamingAppendFinalDelta(w.msg, ' Older \\(c+d\\).', 'final_answer');
    });
    await expect.poll(() => page.evaluate(() => typeof (window as any).releaseOldMath)).toBe('function');
    await page.evaluate(terminal => {
      const w = window as any;
      w._streamingAppendFinalDelta(w.msg, ' Newest token-99.', 'final_answer');
      if (terminal === 'final') w._streamingSetFinal(w.msg, w.msg.dataset.finalText);
      if (terminal === 'error') w._streamingSetError(w.msg, 'fixture failure');
      if (terminal === 'stop') { w.stopObserving(); w._streamingMarkAborted(w.msg); }
      w.releaseOldMath();
    }, terminal);
    if (terminal === 'final') {
      await settled(page);
      await expect(page.locator('[data-role="final"]')).toContainText('Newest token-99.');
      await expect(page.locator('[data-role="final"] mjx-container')).toHaveCount(2);
    } else if (terminal === 'error') {
      await expect(page.locator('[data-role="final"] .msg-error')).toBeVisible();
      await expect(page.locator('[data-role="final"]')).toContainText('Newest token-99.');
      await expect(page.locator('[data-role="final"] mjx-container')).toHaveCount(2);
    } else {
      await expect(page.locator('[data-role="final"]')).toHaveText('chat.interrupted');
    }
    // Let both a trailing scheduled paint and the old offscreen result drain.
    await page.waitForTimeout(250);
    if (terminal === 'stop') {
      await expect(page.locator('[data-role="final"]')).toHaveText('chat.interrupted');
      await expect(page.locator('[data-role="final"] mjx-container')).toHaveCount(0);
    } else {
      await checkFrames(page, testInfo);
    }
    if (terminal === 'error') {
      // A later authoritative reply with identical body text must remove the
      // error suffix instead of being mistaken for an unchanged DOM paint.
      await page.evaluate(() => {
        const w = window as any;
        w.beforeRecovery = [...w.finalEl.querySelectorAll('mjx-container')];
        w._streamingSetFinal(w.msg, w.msg.dataset.finalText);
      });
      await expect(page.locator('[data-role="final"] .msg-error')).toHaveCount(0);
      await expect(page.locator('[data-role="final"] mjx-container')).toHaveCount(2);
      expect(await page.evaluate(() => {
        const w = window as any;
        return w.beforeRecovery.every((node: Node, i: number) => node === w.finalEl.querySelectorAll('mjx-container')[i]);
      })).toBe(true);
    }
  });
}

test('growing structural content leaves the visible placeholder and formula untouched', async ({ page }, testInfo) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    w._streamingAppendFinalDelta(w.msg, 'Stable \\(a+b\\).\n<skill>', 'final_answer');
  });
  await expect(page.locator('[data-role="final"] mjx-container')).toHaveCount(1);
  await expect(page.locator('[data-role="final"] .stream-placeholder')).toBeVisible();
  await page.evaluate(async () => {
    const w = window as any; w.observe(1);
    for (let i = 0; i < 24; i++) {
      w._streamingAppendFinalDelta(w.msg, 'internal-data', 'final_answer');
      await new Promise(requestAnimationFrame);
    }
    await new Promise(r => setTimeout(r, 150));
  });
  const report = await checkFrames(page, testInfo);
  expect(report.mutations).toBe(0);
  await expect(page.locator('[data-role="final"]')).not.toContainText('internal-data');
});

test('seals complete commentary in order without delayed writes into the next row', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const w = window as any;
    const body = w.msg.querySelector('[data-role="process"]');
    let commits = 0;
    const observer = new MutationObserver(() => commits++);
    observer.observe(body, { childList: true, subtree: true, characterData: true });
    for (let i = 1; i <= 24; i++) {
      w._streamingAppendFinalDelta(w.msg, ` step-${i}`, 'commentary');
      await new Promise(requestAnimationFrame);
    }
    w._sealStreamingCommentary(w.msg);
    observer.disconnect();
    const first = body.querySelector('.stream-process-commentary');
    const sealed = first.textContent;
    w._appendProcessTextLines(body, 'Run command · inspect', 'tool', 'exec_command');
    w._streamingAppendFinalDelta(w.msg, 'Next commentary', 'commentary');
    w._sealStreamingCommentary(w.msg);
    await new Promise(r => setTimeout(r, 180));
    return { commits, sealed, rows: [...body.children].map((row: Element) => row.textContent), firstStill: first.textContent };
  });
  const expected = Array.from({ length: 24 }, (_, i) => ` step-${i + 1}`).join('').trim();
  expect(result.sealed?.trim()).toBe(expected);
  expect(result.firstStill).toBe(result.sealed);
  expect(result.rows).toHaveLength(3);
  expect(result.rows[2]).toBe('Next commentary');
  expect(result.commits).toBeLessThan(16);
});

test('a streaming delivery waits for its task media URL without fetching an app-relative file', async ({ page }) => {
  const logs = await setup(page);
  const requests: string[] = [];
  page.on('request', req => { if (req.resourceType() === 'media') requests.push(req.url()); });
  const body = page.locator('[data-role="final"]');
  const stream = (text: string) => page.evaluate(piece => {
    const w = window as any;
    w._streamingAppendFinalDelta(w.msg, piece, 'final_answer');
  }, text);
  await stream('[销售周报](sales-weekly/versions/demo.mp4)');
  await expect(body).toContainText('销售周报');
  await expect(body.locator('video')).toHaveCount(0);
  await stream('\n\n[Download cut](chat-media://local/temporary/userWorkSpace/%E7%94');
  await expect(body).toContainText('Download cut');
  await expect(body).not.toContainText('userWorkSpace');
  expect(requests).toEqual([]);
  // Main normally supplies a versioned chat-media URL. Use a real local clip
  // through the browser's test origin for the same resolved-link transition.
  await page.route('https://video.test/**', route => route.fulfill({
    path: path.join(__dirname, 'fixtures/content-workbench-preview.mp4'), contentType: 'video/mp4',
  }));
  await page.evaluate(() => {
    const w = window as any;
    w._streamingSetFinal(w.msg, '[销售周报](https://video.test/demo.mp4)');
  });
  await expect(body.locator('video')).toHaveCount(1);
  await expect.poll(() => body.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every(url => url === 'https://video.test/demo.mp4')).toBe(true);
  expect(logs.filter(item => item.level === 'error')).toEqual([]);
});

test('incremental blocks match the canonical DOM at syntax boundaries and reject unsafe HTML', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(() => {
    const w = window as any;
    const sources = [
      '# Plan\n\n- one\n  - child\n\n  3. nested\n- [x] done\n\n> quote\n> two\n\nend',
      '| A | B |\n| :--- | ---: |\n| **one** | `two` |\n| three | four |\n\nend',
      'Mention ```` ``` ````.\n\n````js\n```\n$x$\n<div>literal</div>\n````\n\nend',
      'before `one\n\ntwo` after\n\n```text\none\n\ntwo\n```',
      'Cost $50 / $100.\n\n$$a\n\n+b$$\n\\[c<d\\]\n\\(e+f\\) and $g$ and `$h$`',
      '[image](chat-media://fixture/image.png)\n\ntext\n\n![image](chat-media://fixture/image.png)',
      'before\n\n<div class="box">\n\n**inside**\n\n</div>\n\nend',
      '<table><tr><td>raw\n\nnext\n\n</td></tr></table>\n\nend',
      '<span title="split\n\nattribute">inside</span>\n\nend',
      '---\ntitle: sample\n---\n# Result\n\n:::chart-bar\n[{"label":"A","value":2}]\n:::',
      'before\n\n:::chart-bar\n[{"label":"A","value":2,"unit":"\\u003cb>"}]\n:::\n\nafter',
      'before\n\n:::chart-bar\n[{"label":"A","value":"\\u003cb>"}]\n:::\n\nafter',
      ':::dashboard\n{"type":"markdown","content":"**inside**"}\n:::\n\nend',
      '<svg><a onload="window.fixtureXss=1">unsafe</a></svg>\n\n<script>window.fixtureXss=2</script>',
      '[bad](javascript:alert(1))\n\n<a href="javascript:alert(1)" onclick="window.fixtureXss=3">bad</a>',
      'before $a$\n\n`$b$`\n\n$$c$$\n\n```txt\nx\n```',
      '@unknown **mention**\n\n<skill>internal</skill>\n\nvisible',
    ];
    let checks = 0;
    const differences: any[] = [];
    for (let scenario = 0; scenario < sources.length; scenario++) {
      const source = sources[scenario];
      const cache = {};
      // Check every character boundary, then authoritative replacement and
      // truncation; cached protected-block indexes must not leak old content.
      const versions = Array.from({ length: source.length }, (_, i) => source.slice(0, i + 1));
      versions.push('replacement', source, source.slice(0, 9), '');
      for (const text of versions) {
        const full = document.createElement('div');
        const incremental = document.createElement('div');
        full.innerHTML = w._renderMessageMarkdown(text);
        incremental.innerHTML = w._renderMessageMarkdown(text, cache).join('');
        if (incremental.innerHTML !== full.innerHTML) differences.push({ scenario, length: text.length });
        if (incremental.querySelector('script, [onclick], [onload], [href^="javascript:"]')) differences.push({ unsafe: scenario });
        checks++;
      }
    }
    return { checks, differences, executed: !!w.fixtureXss };
  });
  expect(result.checks).toBeGreaterThan(1000);
  expect(result.differences).toEqual([]);
  expect(result.executed).toBe(false);
});

test('long replies append with bounded sanitization and retain the stable document', async ({ page }, testInfo) => {
  await setup(page);
  const reports = await page.evaluate(() => {
    const w = window as any;
    const unit = '## Report\n\nUse `code` and **emphasis** in a long streamed answer.\n\n| Item | Value |\n| --- | --- |\n| Revenue | 42 |\n\n';
    const reports: any[] = [];
    w.finalEl.style.display = '';
    const sanitize = w.DOMPurify.sanitize;
    for (const kib of [10, 100, 500]) {
      const text = unit.repeat(Math.ceil(kib * 1024 / unit.length));
      const baseline: number[] = [];
      const incremental: number[] = [];
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        w._setStreamingFinalHtml(w.finalEl, w._streamingMarkdownBodyHtml(text + ` tail-${i}`));
        w.finalEl.getBoundingClientRect();
        baseline.push(performance.now() - start);
      }
      w.msg.dataset.streamPaintedDisplay = '';
      w._paintStreamingFinalMarkdown(w.msg, w.finalEl, text);
      w.finalEl.getBoundingClientRect();
      const heading = w.finalEl.querySelector('h2');
      const table = w.finalEl.querySelector('table');
      let sanitizedBytes = 0;
      w.DOMPurify.sanitize = (input: string, config: any) => {
        sanitizedBytes += input.length;
        return sanitize(input, config);
      };
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        w._paintStreamingFinalMarkdown(w.msg, w.finalEl, text + ` tail-${i}`);
        w.finalEl.getBoundingClientRect();
        incremental.push(performance.now() - start);
      }
      w.DOMPurify.sanitize = sanitize;
      reports.push({ kib, baseline, incremental, sanitizedBytes,
        sameHeading: heading === w.finalEl.querySelector('h2'), sameTable: table === w.finalEl.querySelector('table'),
        tables: w.finalEl.querySelectorAll('table').length, expectedTables: Math.ceil(kib * 1024 / unit.length),
        tail: w.finalEl.textContent.endsWith(' tail-2') });
    }
    return reports;
  });
  await testInfo.attach('stream-incremental-cost.json', { body: JSON.stringify(reports), contentType: 'application/json' });
  for (const report of reports) {
    // Work budget and live-node continuity are deterministic gates. Record
    // actual latency for comparison without a machine-speed-dependent cutoff.
    expect(report.sanitizedBytes).toBeLessThan(1024);
    expect(report.sameHeading && report.sameTable && report.tail).toBe(true);
    expect(report.tables).toBe(report.expectedTables);
  }
});

test('only changed formula blocks are typeset and existing formulas never flash', async ({ page }, testInfo) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    w._streamingAppendFinalDelta(w.msg, Array.from({ length: 30 }, (_, i) => `Formula \\(x_${i}+1\\).\n\n`).join(''), 'final_answer');
  });
  await settled(page);
  await page.evaluate(() => {
    const w = window as any; w.observe(30);
    w.originals = [...w.finalEl.querySelectorAll('mjx-container')];
    const typeset = w.MathJax.typesetPromise.bind(w.MathJax);
    w.mathInputs = [];
    w.MathJax.typesetPromise = (roots: HTMLElement[]) => {
      w.mathInputs.push(roots.map(root => root.textContent).join(''));
      return typeset(roots);
    };
    w._streamingAppendFinalDelta(w.msg, 'Only prose token-1.', 'final_answer');
  });
  await settled(page);
  expect(await page.evaluate(() => (window as any).mathInputs)).toEqual([]);
  await page.evaluate(() => {
    const w = window as any; w._streamingAppendFinalDelta(w.msg, '\n\nNew \\(z+2\\).', 'final_answer');
  });
  await settled(page);
  await expect(page.locator('[data-role="final"] mjx-container')).toHaveCount(31);
  await page.evaluate(() => {
    const w = window as any;
    w.newFormula = w.finalEl.querySelectorAll('mjx-container')[30];
    w._streamingAppendFinalDelta(w.msg, ' More prose token-2.', 'final_answer');
  });
  await settled(page);
  const continuity = await page.evaluate(async () => {
    const w = window as any;
    w._streamingSetFinal(w.msg, w.msg.dataset.finalText);
    await new Promise(requestAnimationFrame);
    return { originals: w.originals.every((node: Node, i: number) => node === w.finalEl.querySelectorAll('mjx-container')[i]),
      sameNew: w.newFormula === w.finalEl.querySelectorAll('mjx-container')[30],
      reprocessedOld: w.mathInputs.some((input: string) => input.includes('x_')),
      newInputs: w.mathInputs.length, released: !w.finalEl._streamMarkdown };
  });
  expect(continuity).toMatchObject({ originals: true, sameNew: true, reprocessedOld: false, released: true });
  expect(continuity.newInputs).toBeGreaterThan(0);
  await checkFrames(page, testInfo);
});

test('task switches discard detached formula jobs without retrying or touching the new task', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    const typeset = w.typesetMathHtml;
    w.jobs = 0;
    w.typesetMathHtml = async (...args: any[]) => {
      w.jobs++;
      const html = await typeset(...args);
      await new Promise<void>(resolve => { w.releaseDetached = resolve; });
      return html;
    };
    w._streamingAppendFinalDelta(w.msg, 'Old \\(a+b\\).', 'final_answer');
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).releaseDetached)).toBe('function');
  await page.evaluate(() => {
    const w = window as any;
    w.msg.remove();
    document.querySelector('#chat-history')!.textContent = 'New task';
    w.releaseDetached();
  });
  await page.waitForTimeout(180);
  expect(await page.evaluate(() => {
    const w = window as any;
    return { jobs: w.jobs, pending: !!w.msg._streamMathLatestPaint, busy: !!w.msg._streamMathPaintBusy,
      detachedText: w.finalEl.textContent, activeText: document.querySelector('#chat-history')!.textContent };
  })).toEqual({ jobs: 1, pending: false, busy: false, detachedText: '', activeText: 'New task' });
});

test('prose appends preserve loaded images and audio state, while later embeds retract duplicate links', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    const canvas = document.createElement('canvas'); canvas.width = 2; canvas.height = 2;
    canvas.getContext('2d')!.fillRect(0, 0, 2, 2);
    w.imageSrc = canvas.toDataURL() + '#fixture.png';
    // One second of local PCM silence, so metadata/seek tests need no server,
    // fixture download, permission, codec package, or account.
    const bytes = new Uint8Array(8044);
    const data = new DataView(bytes.buffer);
    const ascii = (at: number, text: string) => [...text].forEach((c, i) => bytes[at + i] = c.charCodeAt(0));
    ascii(0, 'RIFF'); data.setUint32(4, 8036, true); ascii(8, 'WAVEfmt ');
    data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 1, true);
    data.setUint32(24, 8000, true); data.setUint32(28, 8000, true); data.setUint16(32, 1, true); data.setUint16(34, 8, true);
    ascii(36, 'data'); data.setUint32(40, 8000, true); bytes.fill(128, 44);
    w.audioSrc = 'data:audio/wav;base64,' + btoa(String.fromCharCode(...bytes)) + '#fixture.wav';
    w._streamingAppendFinalDelta(w.msg, `[image](${w.imageSrc}) caption\n\n![audio](${w.audioSrc}) caption`, 'final_answer');
  });
  await settled(page);
  await expect.poll(() => page.locator('[data-role="final"] img').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(2);
  await expect.poll(() => page.locator('[data-role="final"] audio').evaluate((el: HTMLAudioElement) => el.readyState)).toBeGreaterThan(0);
  await page.evaluate(() => {
    const w = window as any;
    w.image = w.finalEl.querySelector('img');
    w.shell = w.image.closest('.chat-md-img-shell');
    w.audio = w.finalEl.querySelector('audio');
    w.audio.currentTime = 0.25; w.audio.volume = 0.3;
    w._streamingAppendFinalDelta(w.msg, ' More prose.', 'final_answer');
  });
  await settled(page);
  expect(await page.evaluate(() => {
    const w = window as any;
    return { sameImage: w.image === w.finalEl.querySelector('img'), sameAudio: w.audio === w.finalEl.querySelector('audio'),
      sameShell: w.shell === w.finalEl.querySelector('.chat-md-img-shell'), loading: w.shell.classList.contains('is-loading'),
      time: w.audio.currentTime, volume: w.audio.volume };
  })).toEqual({ sameImage: true, sameAudio: true, sameShell: true, loading: false, time: 0.25, volume: 0.3 });
  await page.evaluate(() => {
    const w = window as any;
    w._streamingAppendFinalDelta(w.msg, `\n\n![embedded image](${w.imageSrc})`, 'final_answer');
  });
  await settled(page);
  // An append can change an earlier block: the explicit embed wins over a
  // link-upgraded image. Freezing the old Markdown prefix would show two.
  await expect(page.locator('[data-role="final"] img')).toHaveCount(1);
  await expect(page.locator('[data-role="final"] img')).toHaveAttribute('alt', 'embedded image');
  await expect(page.locator('[data-role="final"]')).toContainText('More prose.');
  expect(await page.evaluate(() => {
    const w = window as any; return w.audio === w.finalEl.querySelector('audio') && w.audio.currentTime === 0.25;
  })).toBe(true);
});

test('stored native classification survives live delivery, recovery and standalone history rendering', async ({ page }, testInfo) => {
  await setup(page);
  const record = classifyNativeCommentary({ id: 'native-0', ts: '2026-10-14T10:00:00',
    from: 'claude', to: ['user'], turn_id: 'classified-turn', source_message_id: 'source', seg: 0,
    text: 'Inspecting **the project**.', process: [{ type: 'progress', text: 'Read files' }] });
  await page.evaluate(record => {
    const w = window as any;
    w.isGroupConversationBusy = () => true;
    Object.assign(w.msg.dataset, { fromActor: 'claude', turnId: record.turn_id });
    w._stampRenderKey(w.msg, 'fixture', w._segmentRenderKey(record.turn_id, 0));
    w.msg.dataset.streamBuf = record.text;
    w._appendProcessTextLines(w.msg.querySelector('[data-role="process"]'), 'Read files', 'tool', 'Read');
    w._handleGroupBusEvent('fixture', w.msg, { type: 'process', actor: 'claude', turn_id: record.turn_id, seg: 0,
      data: { type: 'native-message-finalized', phase: 'commentary', text: record.text } });
    w._handleGroupBusEvent('fixture', w.msg, { type: 'process', actor: 'claude', turn_id: record.turn_id, seg: 1,
      data: { type: 'delta', text: 'Final answer.' } });
  }, record);
  await expect(page.locator('.stream-process-commentary:not([hidden])')).toHaveCount(1);
  await expect(page.locator('[data-role="final"]')).toHaveText('Final answer.');
  await page.evaluate(record => {
    const w = window as any;
    w._restoreLiveDisplaySnapshot('fixture', { sequence: 4, turns: [{ actor: 'claude', turn_id: record.turn_id,
      records: [record, { ...record, id: '', seg: 1, text: 'Final answer.', display_phase: 'pending', process: [] }] }] });
  }, record);
  await expect(page.locator('.stream-process-commentary')).toHaveCount(1);
  await expect(page.locator('[data-role="final"]')).toHaveText('Final answer.');
  await page.evaluate(record => {
    const w = window as any;
    w._streamingSetFinal(w.msg, 'Final answer.');
    document.querySelector('#chat-history')!.replaceChildren();
    // A history page may contain this record alone. Stored classification,
    // rather than another message on the page, decides where its text belongs.
    w.appendChatMessage(w._groupMsgToLegacy(record), false,
      { archive: false, historyHydration: true, messageActions: 'errors-only' });
  }, record);
  await expect(page.locator('.stream-process')).not.toHaveAttribute('open');
  await expect(page.locator('.chat-bubble > .markdown-body')).toHaveText('');
  await page.locator('.stream-process-summary').click();
  await expect(page.locator('.stream-process-commentary')).toHaveCount(1);
  await expect(page.locator('.stream-process-commentary')).toHaveText('Inspecting the project.');
  await page.screenshot({ path: testInfo.outputPath('stored-classification.png') });
});

for (const ending of ['completed', 'stopped', 'reopened'] as const) {
  test(`a working note joins process information without folding it (${ending})`, async ({ page }, testInfo) => {
    await setup(page);
    const send = (seg: number, data: Record<string, unknown>) => page.evaluate(({ seg, data }) => {
      (window as any)._handleGroupBusEvent('fixture', (window as any).msg,
        { type: 'process', actor: 'claude', turn_id: 'note-turn', seg, data });
    }, { seg, data });
    const tool = (seg: number, callId: string) => send(seg, { type: 'event', event: { stream: 'cli',
      data: { type: 'tool-event', phase: 'use', tool: 'Read', callId, input: { file_path: `${callId}.log` } } } });
    const dictionary = JSON.parse(fs.readFileSync(path.join(renderer, 'locales', 'en.json'), 'utf8'));
    await page.evaluate(dictionary => {
      const w = window as any;
      w.t = (key: string, vars: Record<string, unknown> = {}) => String(dictionary[key] || key)
        .replace(/\{(\w+)\}/g, (_match, name) => String(vars[name] ?? ''));
      w.isGroupConversationBusy = () => true;
      Object.assign(w.msg.dataset, { fromActor: 'claude', turnId: 'note-turn' });
      w._stampRenderKey(w.msg, 'fixture', w._segmentRenderKey('note-turn', 0));
      w.msg.querySelector('.stream-process').open = true;
    }, dictionary);
    const process = page.locator('.stream-process');
    const body = page.locator('[data-role="final"]');
    // Rail content top to bottom, including rows inside a grouped operation.
    const rail = () => page.locator('[data-role="process"]').evaluate(el =>
      (el.textContent || '').match(/First note|Second note|(?:one|two|three)\.log/g));

    await send(0, { type: 'delta', text: 'First note.', phase: 'pending' });
    await expect(body).toHaveText('First note.');
    await expect(process).toHaveAttribute('open');
    await send(0, { type: 'native-message-commentary', text: 'First note.' });
    await expect(body).toBeHidden();
    await tool(0, 'one');
    await tool(0, 'two');
    expect(await rail()).toEqual(['First note', 'one.log', 'two.log']);
    await expect(process).toHaveAttribute('open');

    if (ending === 'stopped') {
      await send(0, { type: 'commentary-finalized', text: 'First note.' });
      expect(await rail()).toEqual(['First note', 'one.log', 'two.log']);
      await expect(body).toBeHidden();
      return;
    }
    if (ending === 'reopened') {
      await page.evaluate(() => (window as any)._restoreLiveDisplaySnapshot('fixture', { sequence: 1, turns: [{
        actor: 'claude', turn_id: 'note-turn', records: [{ id: '', from: 'claude', to: ['user'], turn_id: 'note-turn',
          seg: 0, text: '', display_phase: 'pending', process: [
            { type: 'progress', text: 'First note.', event: { stream: 'assistant', data: { phase: 'commentary', native_segment: 0 } } },
            ...['one', 'two'].map(callId => ({ type: 'event', event: { stream: 'cli', data: { type: 'tool-event',
              phase: 'use', tool: 'Read', callId, input: { file_path: `${callId}.log` } } } })),
          ] }] }] }));
      expect(await rail()).toEqual(['First note', 'one.log', 'two.log']);
      await expect(body).toBeHidden();
    }
    // The next message closes the first one; its own note goes after those tools.
    await send(0, { type: 'native-message-finalized', phase: 'commentary', text: 'First note.' });
    await send(1, { type: 'delta', text: 'Second note.', phase: 'pending' });
    await send(1, { type: 'native-message-commentary', text: 'Second note.' });
    await tool(1, 'three');
    expect(await rail()).toEqual(['First note', 'one.log', 'two.log', 'Second note', 'three.log']);
    await expect(process).toHaveAttribute('open');
    await page.screenshot({ path: testInfo.outputPath(`working-${ending}.png`) });

    // A reader who closed the rail keeps it closed; nothing reopens it.
    await page.locator('.stream-process-summary').click();
    await send(1, { type: 'native-message-finalized', phase: 'commentary', text: 'Second note.' });
    await send(2, { type: 'delta', text: 'The answer.', phase: 'pending' });
    await expect(body).toHaveText('The answer.');
    await expect(process).not.toHaveAttribute('open');
    await page.locator('.stream-process-summary').click();
    await send(2, { type: 'delta', text: ' It timed out.', phase: 'pending' });
    await expect(body).toHaveText('The answer. It timed out.');
    await expect(process).toHaveAttribute('open');
    await page.evaluate(() => (window as any)._streamingSetFinal((window as any).msg, 'The answer. It timed out.'));
    await expect(process).not.toHaveAttribute('open');
    await expect(body).toHaveText('The answer. It timed out.');
    await page.screenshot({ path: testInfo.outputPath(`answered-${ending}.png`) });
  });
}

for (const [locale, width, height] of [['zh', 1280, 800], ['en', 760, 560]] as const) {
  test(`reply actions follow runtime failure state in live and reopened messages (${locale})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await setup(page);
    const dictionary = JSON.parse(fs.readFileSync(path.join(renderer, 'locales', `${locale}.json`), 'utf8'));
    const example = '<span class="msg-error" style="color:var(--danger)">Access denied.</span>';
    const text = locale === 'zh' ? '这是错误提示的 HTML 示例。' : 'Here is an HTML example of the error notice.';
    const denied = locale === 'zh' ? '模型服务拒绝访问（HTTP 403）。' : 'The model provider denied access (HTTP 403).';
    const records = [
      { id: 'completed-reply', text: `${text}\n\n\`\`\`html\n${example}\n\`\`\`` },
      { id: 'failed-reply', text: denied, failure_kind: 'model', failure_code: 'provider_permission' },
    ].map((record, i) => ({ ...record, from: 'claude', to: ['user'], seg: 0,
      ts: new Date(Date.UTC(2026, 11, 12, 1, i)).toISOString(), turn_id: `turn-${i}` }));
    for (const live of [true, false]) {
      await page.evaluate(({ dictionary, locale, records, live }) => {
        const w = window as any;
        w.t = (key: string, values: Record<string, unknown> = {}) => String(dictionary[key] || key)
          .replace(/\{(\w+)\}/g, (_: string, name: string) => String(values[name] ?? ''));
        document.documentElement.lang = locale;
        document.querySelector('#composer')?.remove();
        const history = document.querySelector('#chat-history') as HTMLElement;
        history.style.width = '100%';
        history.replaceChildren();
        for (const record of records) {
          if (live) {
            const message = w._createStreamingAssistantMessage(history, { archive: true });
            w._stampRenderKey(message, 'fixture', w._segmentRenderKey(record.turn_id, record.seg));
            w._finalizeActorPlaceholder(message, record, 'fixture', true);
          } else {
            w.appendChatMessage(w._groupMsgToLegacy(record), false, { archive: true, historyHydration: true });
          }
        }
      }, { dictionary, locale, records, live });
      const completed = page.locator('[data-msg-id="completed-reply"]');
      await expect(completed).toContainText(text);
      await expect(completed.locator('pre code')).toContainText(example);
      await expect(completed.locator('.bubble-retry-btn')).toHaveCount(0);
      const archive = completed.locator('.bubble-archive-btn');
      await archive.focus();
      await expect(archive).toBeFocused();
      await expect(archive).toBeInViewport();
      const failed = page.locator('[data-msg-id="failed-reply"]');
      await expect(failed).toContainText(denied);
      await expect(failed.locator('.bubble-archive-btn')).toHaveCount(0);
      const retry = failed.locator('.bubble-retry-btn');
      await retry.focus();
      await expect(retry).toBeFocused();
      await expect(retry).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath(live ? 'live-reply-actions.png' : 'history-reply-actions.png') });
    }
  });
}

for (const expanded of [false, true]) {
test(`a forward history page preserves process open=${expanded}`, async ({ page }) => {
  await setup(page);
  await page.evaluate(expanded => {
    const w = window as any;
    const history = document.querySelector('#chat-history')!;
    history.replaceChildren();
    const makeRow = (seg: number, text: string) => {
      const row = w._createStreamingAssistantMessage(history, { messageActions: 'errors-only' });
      Object.assign(row.dataset, { fromActor: 'claude', turnId: 'paged-turn', msgId: `record-${seg}` });
      w._stampRenderKey(row, 'fixture', w._segmentRenderKey('paged-turn', seg));
      row._historyLegacyMessage = { content: text };
      w._streamingSetFinal(row, text);
      row.querySelector('.stream-process').remove();
      w._renderPersistedProcess(row, [{ type: 'progress', text: `operation-${seg}` }]);
      return row;
    };
    makeRow(0, 'Checking **the first page**.').querySelector('.stream-process').open = expanded;
    const next = makeRow(1, 'The final answer.');
    w._joinNewerHistoryTurn(history, next);
  }, expanded);
  await expect(page.locator('.chat-message')).toHaveCount(1);
  await expect(page.locator('[data-role="final"]')).toHaveText('The final answer.');
  await expect(page.locator('.stream-process')).toHaveCount(1);
  expect(await page.locator('.stream-process').evaluate((el: HTMLDetailsElement) => el.open)).toBe(expanded);
  if (!expanded) await page.locator('.stream-process-summary').click();
  await expect(page.locator('.stream-process')).toContainText('Checking the first page.');
  await expect(page.locator('.stream-process')).toContainText('operation-0');
  await expect(page.locator('.stream-process')).toContainText('operation-1');
  await expect(page.locator('.chat-turn-narration, .chat-turn-narration-toggle')).toHaveCount(0);
});

test(`an older history page preserves completed process open=${expanded}`, async ({ page }, testInfo) => {
  await setup(page);
  await page.evaluate(() => {
    const w = window as any;
    Object.assign(w.msg.dataset, { fromActor: 'claude', turnId: 'older-turn', msgId: 'record-2' });
    w._stampRenderKey(w.msg, 'fixture', w._segmentRenderKey('older-turn', 2));
    w._streamingSetFinal(w.msg, 'Completed answer.');
    w.msg.querySelector('.stream-process').remove();
    w._renderPersistedProcess(w.msg, [{ type: 'progress', text: 'Last operation' }]);
  });
  if (expanded) await page.locator('.stream-process-summary').click();
  await page.evaluate(() => {
    const w = window as any;
    w._mergeNativeSegmentRecords([{ id: 'record-1', from: 'claude', turn_id: 'older-turn',
      seg: 1, text: 'Earlier progress note.', process: [] }], 'fixture');
  });
  expect(await page.locator('.stream-process').evaluate((el: HTMLDetailsElement) => el.open)).toBe(expanded);
  await expect(page.locator('[data-role="final"]')).toHaveText('Completed answer.');
  await page.screenshot({ path: testInfo.outputPath('process-after-history-merge.png') });
  if (!expanded) await page.locator('.stream-process-summary').click();
  await expect(page.locator('.stream-process')).toContainText('Earlier progress note.');
  await expect(page.locator('.stream-process')).toContainText('Last operation');
});
}

for (const [locale, width, height] of [['zh', 1200, 780], ['en', 720, 500]] as const) {
  test(`native message commentary shares one process disclosure (${locale}, ${width})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await setup(page);
    const dictionary = JSON.parse(fs.readFileSync(path.join(renderer, 'locales', `${locale}.json`), 'utf8'));
    await page.evaluate(({ dictionary, locale }) => {
      const w = window as any;
      w.t = (key: string, values: Record<string, unknown> = {}) => String(dictionary[key] || key)
        .replace(/\{(\w+)\}/g, (_: string, name: string) => String(values[name] ?? `{${name}}`));
      const history = document.querySelector('#chat-history') as HTMLElement;
      history.style.width = '100%'; history.style.height = 'calc(100vh - 20px)';
      document.querySelector('#composer')?.remove();
      history.replaceChildren();
      w.msg = w._createStreamingAssistantMessage(history, { messageActions: 'errors-only' });
      w.msg.querySelector('[data-role="from-chip"]').textContent = 'Claude Code';
      w.msg.dataset.turnId = 'native-fixture';
      w.finalEl = w.msg.querySelector('[data-role="final"]');
      w.records = [];
      for (let seg = 0; seg < 19; seg++) {
        const text = locale === 'zh' ? `正在核对第 ${seg + 1} 项：**检查执行结果**，保留完整过程记录。`
          : `Checking step ${seg + 1}: **verify the execution result**, retaining the complete progress note.`;
        w.records.push({ id: `segment-${seg}`, seg, text, process: [] });
        w.msg.dataset.streamBuf = text;
        w._appendProcessTextLines(w.msg.querySelector('[data-role="process"]'), `operation-${seg}`, 'tool', 'Read');
        w._demoteBodyToNarration(w.msg, seg);
      }
      w.finalAnswer = locale === 'zh' ? '核对完成。最终结果保留在正文，过程可展开查看。'
        : 'Review complete. The final result remains here; expand the execution details to inspect progress.';
      w.records.push({ id: 'final', seg: 19, text: w.finalAnswer, process: [
        { type: 'event', event: { stream: 'runtime', data: { duration_ms: 901000, phase: 'end' } } },
      ] });
    }, { dictionary, locale });
    // Live grouping must not absorb the next segment's operation before its prose.
    expect(await page.evaluate(() => Array.from((window as any).msg.querySelector('[data-role="process"]').children)
      .filter((el: any) => !el.hidden).map((el: any) => el.classList.contains('stream-process-commentary') ? 'text' : 'operations')))
      .toEqual(Array.from({ length: 19 }, () => ['text', 'operations']).flat());
    await page.evaluate(() => {
      const w = window as any;
      w._streamingSetFinal(w.msg, w.finalAnswer);
      const merged = w._mergeSegmentGroup(w.records).merged;
      w.msg.querySelector('.stream-process').remove();
      w._renderPersistedProcess(w.msg, merged.process, { parts: merged.process_parts });
    });
    await expect(page.locator('[data-role="final"]')).toHaveText(await page.evaluate(() => (window as any).finalAnswer));
    await expect(page.locator('.stream-process')).not.toHaveAttribute('open');
    await expect(page.locator('.chat-turn-narration, .chat-turn-narration-toggle')).toHaveCount(0);
    await expect(page.locator('.stream-process-commentary')).toHaveCount(0); // lazy history
    await page.screenshot({ path: testInfo.outputPath('native-process-collapsed.png') });
    await page.locator('.stream-process-summary').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.stream-process-commentary')).toHaveCount(19);
    await expect(page.locator('.stream-process-commentary').first()).toBeVisible();
    expect(await page.evaluate(() => {
      const body = document.querySelector('.chat-bubble') as HTMLElement;
      return body.scrollWidth <= body.clientWidth + 1;
    })).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('native-process-expanded.png') });
    await page.locator('.stream-process-summary').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.stream-process-commentary').last()).not.toBeVisible();
    await expect(page.locator('[data-role="final"]')).toBeVisible();
  });
}
