import { openSidebarEntry, expect, test } from './fixtures/orkas';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

test('counts Commander only when present in the task header roster', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Review release readiness with the team' },
  );
  const cid = conversation.conversation_id;
  const { agent } = await orkas.invoke<{ agent: { agent_id: string } }>('agents.create', {
    name: 'ReleaseAnalyst', description: 'Review progress', category: 'general',
  });
  const uid = await page.evaluate<string>('currentUserId');
  const transcript = path.join(orkas.workspaceRoot, uid, 'cloud', 'chats', cid + '.jsonl');
  await orkas.electronApp!.evaluate(async (_electron, input) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    await load(input.group).ensureAgentMember(input.uid, input.cid, input.agentId, 'ReleaseAnalyst');
  }, { group: path.resolve('src/main/features/group_chat/state.ts'), uid, cid, agentId: agent.agent_id });
  const meta = page.locator('#chat-header-meta');
  await page.evaluate(async (id) => {
    const app = window as any;
    await app.setLang('en');
    await app.loadConversations({ fresh: true });
    await app.setView('conversation', id);
  }, cid);
  await expect(meta.locator('.chat-header-meta-member')).toHaveCount(1);
  await expect(meta.locator('.chat-header-meta-text')).toHaveText(/^1\s/);
  const stamp = new Date().toISOString();
  writeFileSync(transcript, JSON.stringify({
    id: 'commander-reply', from: 'commander', to: ['user'], ts: stamp, text: 'Release review is ready.',
  }) + '\n');
  await orkas.electronApp!.evaluate(async (_electron, input) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    await load(input.chats).bumpConversationActivity(input.uid, input.cid, input.stamp, {
      senderKind: 'commander', senderId: 'commander',
    });
  }, { chats: path.resolve('src/main/features/chats.ts'), uid, cid, stamp });
  await page.evaluate(() => (window as any).loadConversations({ fresh: true }));
  await expect(meta.locator('.chat-header-meta-member')).toHaveCount(2);
  await expect(meta.locator('.chat-header-meta-text')).toHaveText('2 agents');
  await meta.screenshot({ path: testInfo.outputPath('task-participants-en.png') });
  await page.setViewportSize({ width: 1024, height: 650 });
  await page.evaluate(() => (window as any).setLang('zh'));
  await expect(meta.locator('.chat-header-meta-text')).toHaveText('2 个智能体');
  await meta.screenshot({ path: testInfo.outputPath('task-participants-zh.png') });
});

test('opens completed todos at full column width from the conversation header', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const { conversation } = await app.invoke<any>('conversations.create', { title: 'Review release readiness' });
  const cid = conversation.conversation_id;
  const content = 'Review release readiness and confirm the remaining rollout details';
  const { task } = await app.invoke<any>('projects.tasks.create', { content, status: 'done' });
  expect(task.status).toBe('done');
  const uid = await page.evaluate<string>('currentUserId');
  const file = path.join(app.workspaceRoot, uid, 'cloud', 'tasks', `${task.id}.json`);
  // Seed the execution association without a model call.
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), origin_cid: cid }));
  await page.evaluate(() => (window as any).loadConversations({ fresh: true }));

  const completed = page.locator('#todos-content .todo-column.is-done');
  const pending = page.locator('#todos-content .todo-column.is-todo');
  const toggle = completed.locator('.todo-collapse');
  const card = completed.locator(`[data-tid="${task.id}"]`);
  for (const [grouping, width, height, locale] of [
    ['project', 1440, 900, 'en'], ['status', 1024, 600, 'zh'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(locale => (window as any).setLang(locale), locale);
    await openSidebarEntry(page, '#todos-btn');
    await page.locator(`[data-todo-group="${grouping}"]`).click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(card).toBeHidden();

    await page.evaluate(cid => (window as any).setView('conversation', cid), cid);
    await page.locator(`#chat-header [data-header-task-id="${task.id}"]`).click();
    await expect(card).toHaveClass(/\bis-highlighted\b/);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator(`[data-todo-group="${grouping}"]`)).toHaveAttribute('aria-pressed', 'true');
    const [completedBox, pendingBox] = await Promise.all([completed.boundingBox(), pending.boundingBox()]);
    expect(completedBox!.width).toBeCloseTo(pendingBox!.width, 0);
    await expect(card.getByText(content, { exact: true })).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`completed-todo-shortcut-${locale}.png`) });

    await page.evaluate(cid => (window as any).setView('conversation', cid), cid);
    await openSidebarEntry(page, '#todos-btn');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(card).toBeHidden();
  }
});

test('keeps file and related resource glyphs readable within their shared icon box', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const files = ['report.md', 'report.pdf', 'report.docx', 'report.xlsx', 'report.pptx',
    'photo.png', 'movie.mp4', 'sound.mp3', 'config.json', 'bundle.zip', 'worker.ts', 'other.bin'];
  const paths = files.map(name => app.createWorkspaceFile(name, 'Icon geometry fixture'));
  const glyphs = await page.evaluate(({ files, paths }) => {
    const runtime = window as any;
    const host = document.createElement('div');
    host.id = 'resource-icon-audit';
    host.className = 'chat-message assistant';
    host.style.cssText = 'position:fixed;inset:80px 40px auto 300px';
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble markdown-body';
    bubble.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;padding:20px';
    host.appendChild(bubble);
    files.forEach((name, index) => {
      const row = document.createElement('div');
      row.dataset.iconName = name;
      row.innerHTML = runtime._markdownFileLinkHtml(paths[index], name);
      bubble.appendChild(row);
    });
    for (const name of ['file', 'file-text', 'document-pencil', 'clipboard-list', 'clock']) {
      const row = document.createElement('div');
      row.dataset.iconName = name;
      row.innerHTML = `<span class="chat-task-reference"><span class="chat-task-reference-icon">${runtime.uiIconHtml(name)}</span><span>${name}</span></span>`;
      bubble.appendChild(row);
    }
    document.body.appendChild(host);
    return Array.from(host.querySelectorAll<SVGSVGElement>('svg')).map(svg => {
      const bounds = svg.getBBox();
      const box = svg.getBoundingClientRect();
      const view = svg.viewBox.baseVal;
      const stroke = Number(svg.getAttribute('stroke-width')) / 2;
      return { name: svg.closest<HTMLElement>('[data-icon-name]')!.dataset.iconName,
        box: [box.width, box.height], width: bounds.width,
        unclipped: bounds.x - stroke >= view.x && bounds.y - stroke >= view.y
          && bounds.x + bounds.width + stroke <= view.x + view.width
          && bounds.y + bounds.height + stroke <= view.y + view.height };
    });
  }, { files, paths });
  await testInfo.attach('resource-icon-geometry.json', { body: JSON.stringify(glyphs), contentType: 'application/json' });
  await page.locator('#resource-icon-audit').screenshot({ path: testInfo.outputPath('resource-icons.png') });
  expect(glyphs).toHaveLength(17);
  for (const glyph of glyphs) {
    expect(glyph.box, glyph.name).toEqual([16, 16]);
    expect(glyph.width, glyph.name).toBeGreaterThanOrEqual(14);
    expect(glyph.unclipped, glyph.name).toBe(true);
  }
});

test('shows clickable task content previews without changing code examples, links, or message copy', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const todo = 't_e4fe5478466d';
  const automation = 'at_1234abcd';
  const todoContent = '整理本周客户反馈并汇总需要优先修复的问题';
  const autoTitle = '每天早上汇总最新行业资讯并发送到项目中';
  const report = app.createWorkspaceFile('report.md', 'Task reference alignment');
  await app.invoke('projects.tasks.create', { taskId: todo, content: todoContent });
  await app.invoke('autoTasks.create', { id: automation, title: autoTitle, content: 'Collect industry news',
    enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 } });
  const content = [
    `Saved ${todo} and \`${automation}\`. 待办${todo}已保存。[查看报告](${report})`,
    '',
    '| Kind | Reference |', '| --- | --- |', `| To-do | \`${todo}\` |`,
    '',
    `Keep \`tasks/${todo}/task.json\`, \`task_id = "${todo}"\`, and [${todo}](https://example.com/${todo}) literal.`,
    '',
    `Invalid: t_e4fe5478466dx at_1234abc t_e4fe5478466d.txt prefix_${todo}. Missing: t_000000000000.`,
    '',
    '```json', `{"task_id":"${todo}","automation":"${automation}"}`, '```',
  ].join('\n');
  const { conversation } = await app.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Task reference display' },
  );
  await page.evaluate(async ({ cid, content }) => {
    const runtime = window as any;
    runtime.setView('conversation', cid);
    await runtime.loadConversationHistory(cid);
    runtime.appendChatMessage({ role: 'assistant', content, time: 1000 }, false);
  }, { cid: conversation.conversation_id, content });
  const message = page.locator('#chat-history .chat-message.assistant').filter({ hasText: 'Invalid:' });
  const chips = message.locator('button.chat-task-reference');
  const expectInlineAlignment = async () => {
    const geometry = await chips.evaluateAll(elements => elements.map(element => {
      // Zero-size inline boxes expose the actual text baselines without
      // depending on the platform font's ascenders or a screenshot snapshot.
      const marker = () => {
        const span = document.createElement('span');
        span.style.cssText = 'display:inline-block;width:0;height:0;padding:0;margin:0;border:0;vertical-align:baseline';
        return span;
      };
      const surrounding = marker();
      const inside = marker();
      const label = element.querySelector('.chat-use-inline-name')!;
      const reference = element.closest('.markdown-body')!.querySelector('.chat-attach-chip.is-inline')!;
      const properties = ['fontSize', 'lineHeight', 'verticalAlign', 'padding', 'borderRadius',
        'borderColor', 'backgroundColor', 'marginInlineStart', 'marginInlineEnd'] as const;
      const style = getComputedStyle(element);
      const fileStyle = getComputedStyle(reference);
      const matchesFileStyle = properties.every(property => style[property] === fileStyle[property]);
      element.after(surrounding);
      label.prepend(inside);
      const baselineOffset = inside.getBoundingClientRect().top - surrounding.getBoundingClientRect().top;
      const icon = element.querySelector('svg')!.getBoundingClientRect();
      const fileIcon = reference.querySelector('svg')!.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      inside.remove();
      surrounding.remove();
      return { baselineOffset, matchesFileStyle, iconSize: [icon.width, icon.height],
        labelColor: getComputedStyle(label).color,
        fileLabelColor: getComputedStyle(reference.querySelector('.chat-attach-label')!).color,
        iconColor: getComputedStyle(element.querySelector('svg')!).color,
        fileIconColor: getComputedStyle(reference.querySelector('svg')!).color,
        fileIconSize: [fileIcon.width, fileIcon.height],
        iconCenterOffset: Math.abs((icon.top + icon.bottom - bounds.top - bounds.bottom) / 2),
        iconContained: icon.top >= bounds.top && icon.bottom <= bounds.bottom };
    }));
    expect(geometry).toHaveLength(4);
    for (const item of geometry) {
      expect(Math.abs(item.baselineOffset)).toBeLessThanOrEqual(0.5);
      expect(item.matchesFileStyle).toBe(true);
      expect(item.labelColor).toBe(item.fileLabelColor);
      expect(item.iconColor).toBe(item.fileIconColor);
      expect(item.iconSize).toEqual(item.fileIconSize);
      expect(item.iconSize).toEqual([16, 16]);
      expect(item.iconCenterOffset).toBeLessThanOrEqual(0.5);
      expect(item.iconContained).toBe(true);
    }
  };
  await expect(chips).toHaveCount(4);
  await expect(chips.first()).toHaveText('整理本周客户反馈并汇总需要优先…');
  await expect(chips.nth(1)).toHaveText('每天早上汇总最新行业资讯并发送…');
  await expect(chips.locator('svg')).toHaveCount(4);
  await expect(chips.first()).toHaveAttribute('title', todoContent);
  await expect(chips.nth(1)).toHaveAttribute('title', autoTitle);
  await expect(chips).not.toContainText([todo, automation, todo, todo]);
  await expect(message).toContainText('Missing: t_000000000000.');
  await expect(message.locator('pre code')).toHaveText(`{"task_id":"${todo}","automation":"${automation}"}`);
  await expect(message.locator('a')).toHaveText(todo);
  await expect(message.locator('.chat-attach-chip.is-inline')).toHaveText('查看报告');
  await expect(message.locator('code').filter({ hasText: 'tasks/' })).toHaveText(`tasks/${todo}/task.json`);
  await expect(message.locator('code').filter({ hasText: 'task_id =' })).toHaveText(`task_id = "${todo}"`);
  // The original Markdown remains the copy/retry source, including both IDs.
  expect(await message.evaluate((element, original) =>
    (window as any)._messageTextForActions(element, original), content)).toBe(content);
  expect(await page.evaluate(content => {
    const runtime = window as any;
    const cache = {};
    return runtime._renderMessageMarkdown(content, cache).join('') === runtime._renderMessageMarkdown(content);
  }, content)).toBe(true);
  await expectInlineAlignment();
  await page.screenshot({ path: testInfo.outputPath('task-references-en-wide.png') });
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.evaluate(() => (window as any).setLang('zh'));
  await expect(chips.first()).toHaveText('整理本周客户反馈并汇总需要优先…');
  await expect(chips.nth(1)).toHaveText('每天早上汇总最新行业资讯并发送…');
  expect(await chips.evaluateAll(elements => elements.every(element => element.scrollWidth <= element.clientWidth))).toBe(true);
  await expectInlineAlignment();
  await page.screenshot({ path: testInfo.outputPath('task-references-zh-narrow.png') });
  await message.locator('.markdown-body > p').first().screenshot({ path: testInfo.outputPath('task-reference-preview.png') });
  await chips.first().click();
  await expect(page.locator(`#todos-content [data-tid="${todo}"]`)).toHaveClass(/\bis-highlighted\b/);
  await page.evaluate(async ({ cid, content }) => {
    const runtime = window as any;
    runtime.setView('conversation', cid);
    await runtime.loadConversationHistory(cid);
    runtime.appendChatMessage({ role: 'assistant', content, time: 1000 }, false);
  }, { cid: conversation.conversation_id, content });
  await message.locator('button.chat-task-reference').nth(1).click();
  await expect(page.locator(`#auto-list [data-task-id="${automation}"]`)).toHaveClass(/\bis-highlighted\b/);
  await page.locator('#panel-auto').getByRole('button', { name: '返回', exact: true }).click();
  await expect(page.locator('#chat-header-title')).toHaveText('Task reference display');
});

test('recovers the completed reply without leaving the page when terminal delivery is lost', async ({ modelOrkas: app }) => {
  test.setTimeout(120_000);
  const page = app.page!;
  app.setModelMode('controlled-slow');
  // Drop only terminal bus delivery. Streaming, host execution, persistence,
  // and history reads remain real, so a cleanup that deletes the row fails.
  await page.evaluate(() => {
    const original = (window as any)._handleGroupBusEvent;
    (window as any).__droppedTerminalMessages = 0;
    (window as any)._handleGroupBusEvent = function(cid: string, row: unknown, event: any, opts: unknown) {
      if (event?.type === 'message' && event.msg?.from !== 'user') {
        (window as any).__droppedTerminalMessages++;
        return;
      }
      return original(cid, row, event, opts);
    };
  });
  await page.locator('#new-chat-btn').click();
  await page.locator('#new-chat-input').fill('Reply while I keep this page open.');
  await page.locator('#new-chat-send-btn').click();
  await expect.poll(() => app.modelRequests.length, { timeout: 30_000 }).toBe(1);
  app.releaseControlledModelChunk();
  const reply = page.locator('#chat-history .chat-message.assistant').filter({ hasText: 'Hello from the local E2E model.' });
  await expect(reply).toHaveCount(1);
  app.finishControlledModelStream();
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  await expect(reply).toHaveCount(1);
  await expect(reply).toHaveAttribute('data-msg-id', /.+/);
  expect(await page.evaluate(() => (window as any).__droppedTerminalMessages)).toBeGreaterThan(0);
  expect(app.modelRequests).toHaveLength(1);
});

// Local protocol responses drive real tools, persistence, and renderer navigation.
test('keeps saved automation and todo shortcuts usable live and after restart', async ({ modelOrkas: app }, testInfo) => {
  test.setTimeout(120_000);
  if (!app.page) throw new Error('Orkas renderer is unavailable');
  let page = app.page;
  const project = await app.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Release review' });
  app.setSavedTasksScenario('The tasks have been saved.');
  // Project to-dos belong to this conversation's project; a global chat cannot
  // select another backlog. Exercise the real project composer rather than
  // making the protocol fixture request cross-project permission.
  await page.evaluate(async projectId => {
    await (window as any).loadProjects(true);
    (window as any).setView('project', projectId);
  }, project.project.project_id);
  await expect(page.locator('#project-detail-title')).toHaveText('Release review');
  await page.locator('#project-chat-input').fill('Schedule a nightly review and add a release-note todo.');
  await page.locator('#project-chat-send-btn').click();
  await expect(page.locator('#chat-history .chat-message.assistant .chat-bubble > :is(.markdown-body, [data-role="final"])'))
    .toContainText('The tasks have been saved.', { timeout: 30_000 });
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  const { conversations } = await app.invoke<{
    conversations: Array<{ conversation_id: string; project_id?: string }>;
  }>('conversations.list');
  const cid = conversations.find(item => item.project_id === project.project.project_id)?.conversation_id;
  expect(cid).toBeTruthy();
  const { history } = await app.invoke<{ history: Array<{ saved_tasks?: Array<{ kind: string; task_id: string; title: string; project_id?: string }> }> }>(
    'conversations.history', { cid, limit: 20 },
  );
  const links = history.flatMap(row => row.saved_tasks || []);
  expect(links.map(link => [link.kind, link.title])).toEqual([
    ['automation', 'Nightly review'], ['todo', 'Review release notes'],
  ]);
  // Saving creates message shortcuts. The header belongs to an actual task run.
  const automation = links.find(link => link.kind === 'automation')!;
  const todo = links.find(link => link.kind === 'todo')!;
  const storedAutomations = await app.invoke<{
    tasks: Array<{ id: string; title: string; project_id?: string; enabled: boolean }>;
  }>('autoTasks.list', { projectId: project.project.project_id });
  expect(storedAutomations.tasks).toEqual([
    expect.objectContaining({ id: automation.task_id, title: 'Nightly review',
      project_id: project.project.project_id, enabled: false }),
  ]);
  expect((await app.invoke<{ tasks: unknown[] }>('autoTasks.list', { projectId: null })).tasks).toEqual([]);
  expect(todo.project_id).toBe(project.project.project_id);
  const storedTodos = await app.invoke<{ tasks: Array<{ id: string; content: string }> }>(
    'projects.tasks.list', { projectId: project.project.project_id },
  );
  expect(storedTodos.tasks).toEqual([
    expect.objectContaining({ id: todo.task_id, content: 'Review release notes' }),
  ]);
  const globalTodos = await app.invoke<{ tasks: Array<{ id: string }> }>('projects.tasks.list');
  expect(globalTodos.tasks).toEqual([]);
  await app.invoke('projects.tasks.create', { projectId: project.project.project_id, content: 'Another release check' });
  await expect(page.locator('#chat-history [data-saved-task-key]')).toHaveCount(2);
  const header = () => page.locator('#chat-header [data-header-task-id]');
  await expect(header()).toHaveAttribute('data-header-task-id', automation.task_id);
  await expect(header()).toHaveText(/Auto.*Nightly review/);
  await page.screenshot({ path: testInfo.outputPath('bound-before-run-en.png') });
  const projectIcon = () => page.locator('#chat-header-meta svg.chat-header-meta-project-icon');
  await expect(projectIcon()).toHaveClass(/\bis-folder\b/);
  await expect(projectIcon()).toBeInViewport();
  await expect(page.locator('#chat-header-meta [data-header-project-id]')).toHaveText('Release review');
  await page.screenshot({ path: testInfo.outputPath('conversation-project-folder-en.png') });
  await page.evaluate(() => (window as any).setLang('zh'));
  await expect(header()).toHaveText(/自动化.*Nightly review/);
  await expect(page.locator('#chat-history [data-saved-task-key] .chat-msg-created-agent-label').first()).toContainText('打开');
  await page.evaluate(() => (window as any).setLang('en'));
  await expect(page.locator('#chat-history [data-saved-task-key] .chat-msg-created-agent-label').first()).toContainText('Open');
  await page.locator('#chat-history [data-saved-task-key]', { hasText: 'Nightly review' }).click();
  const autoCard = () => page.locator(`#auto-list .auto-row[data-task-id="${automation.task_id}"]`);
  const expectAutomationFocused = async () => {
    await expect(autoCard()).toBeInViewport();
    await expect(autoCard()).toHaveClass(/\bis-highlighted\b/);
    await expect(page.locator('#auto-list .auto-row.is-highlighted')).toHaveCount(1);
    await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
    await expect(page.locator(`#auto-list .todo-scope-chip[data-project-id="${project.project.project_id}"]`))
      .toHaveAttribute('aria-pressed', 'true');
  };
  await expectAutomationFocused();
  const autoHighlight = await autoCard().evaluate(element => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, shadow: style.boxShadow };
  });
  await page.screenshot({ path: testInfo.outputPath('automation-shortcut-highlight-en.png') });
  await expect(autoCard()).not.toHaveClass(/\bis-highlighted\b/);
  await expect(autoCard()).not.toHaveCSS('background-color', autoHighlight.background);
  await expect(autoCard()).not.toHaveCSS('box-shadow', autoHighlight.shadow);
  // Editing remains an explicit action in the card's menu.
  await autoCard().hover();
  await autoCard().locator('.auto-row-more').click();
  await page.locator('.auto-row-menu-item[data-action="edit"]').click();
  await expect(page.locator('#auto-task-dialog-overlay')).toBeVisible();
  await expect(page.locator('#auto-title-input')).toHaveValue('Nightly review');
  await expect(page.locator(`#auto-list .todo-scope-chip[data-project-id="${project.project.project_id}"]`))
    .toHaveAttribute('aria-pressed', 'true');
  await page.locator('#auto-dialog-cancel-btn').click();
  await expect(page.locator(`#auto-list .auto-row[data-task-id="${automation.task_id}"]`)).toBeVisible();
  // Remember another scope and status grouping before following the shortcuts again.
  await page.locator('#auto-list .todo-scope-chip[data-project-id=""]').click();
  await openSidebarEntry(page, '#todos-btn');
  await page.locator('[data-todo-group="status"]').click();
  const todoCard = page.locator(`#todos-content [data-tid="${todo.task_id}"]`);
  await expect(todoCard).toBeVisible();
  const restingStyle = await todoCard.evaluate(element => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, shadow: style.boxShadow };
  });
  await page.evaluate((id) => (window as any).setView('conversation', id), cid);
  await page.locator('#chat-history [data-saved-task-key]', { hasText: 'Review release notes' }).click();
  await expect(todoCard).toBeInViewport();
  await expect(todoCard).toHaveClass(/\bis-highlighted\b/);
  // A class alone misses board styles overriding the actual highlight.
  await expect(todoCard).not.toHaveCSS('background-color', restingStyle.background, { timeout: 1500 });
  await expect(todoCard).not.toHaveCSS('box-shadow', restingStyle.shadow, { timeout: 1500 });
  await expect(page.locator('#todos-content .is-highlighted')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('todo-shortcut-highlight-en.png') });
  await expect(todoCard).not.toHaveClass(/\bis-highlighted\b/);
  await expect(todoCard).toHaveCSS('background-color', restingStyle.background);
  await expect(todoCard).toHaveCSS('box-shadow', restingStyle.shadow);
  await expect(page.locator('[data-todo-group="status"]')).toHaveAttribute('aria-pressed', 'true');
  // Reopening the shortcut should reveal the highlight again in a narrow window.
  await page.locator('#panel-todos').getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('#chat-history .chat-message.assistant .chat-bubble .markdown-body'))
    .toContainText('The tasks have been saved.');
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.evaluate(() => (window as any).setLang('zh'));
  await expect(projectIcon()).toBeInViewport();
  await expect(projectIcon()).toHaveClass(/\bis-folder\b/);
  await page.screenshot({ path: testInfo.outputPath('conversation-project-folder-zh-narrow.png') });
  await page.locator('#chat-history [data-saved-task-key]', { hasText: 'Review release notes' }).click();
  await expect(todoCard).toBeInViewport();
  await expect(todoCard).not.toHaveCSS('background-color', restingStyle.background, { timeout: 1500 });
  await page.screenshot({ path: testInfo.outputPath('todo-shortcut-highlight-zh-narrow.png') });
  await page.evaluate((id) => (window as any).setView('conversation', id), cid);
  await page.locator('#chat-history [data-saved-task-key]', { hasText: 'Nightly review' }).click();
  await expectAutomationFocused();
  await expect(autoCard()).toHaveCSS('background-color', autoHighlight.background);
  await page.screenshot({ path: testInfo.outputPath('automation-shortcut-highlight-zh-narrow.png') });
  page = await app.relaunch();
  const restored = await app.invoke<{
    conversations: Array<{ conversation_id: string; project_id?: string }>;
  }>('conversations.list');
  expect(restored.conversations.find(item => item.conversation_id === cid)?.project_id)
    .toBe(project.project.project_id);
  await page.evaluate((pid) => (window as any).setView('project', pid), project.project.project_id);
  await page.locator('[data-project-tab="tasks"]').click();
  await page.locator(`#project-tasks-list .conv-item[data-cid="${cid}"]`).click();
  await expect(page.locator('#chat-history [data-saved-task-key]')).toHaveCount(2);
  await expect(header()).toHaveAttribute('data-header-task-id', automation.task_id);
  await header().focus();
  await page.keyboard.press('Enter');
  await expectAutomationFocused();

  app.clearModelToolScenario();
  app.setModelTextReplies(['The nightly review is complete.']);
  await autoCard().hover();
  await autoCard().locator('.auto-row-more').click();
  await page.locator('.auto-row-menu-item[data-action="run-now"]').click();
  await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
  const executionMessage = page.locator('#chat-history .chat-message.user', { hasText: 'Review changes' });
  await expect(executionMessage).toHaveCount(1);
  // The automation was created in this chat, so its run lands here.
  expect(await page.evaluate<string>('currentCid')).toBe(cid);
  await expect(page.locator('#chat-history .chat-message.assistant .markdown-body').last())
    .toContainText('The nightly review is complete.');
  await expect(page.locator('#chat-history [data-saved-task-key]', { hasText: 'Nightly review' })).toBeVisible();
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  await app.invoke('autoTasks.setEnabled', { taskId: automation.task_id, enabled: false });
  await page.evaluate(() => (window as any).loadConversations({ fresh: true }));
  await expect(header()).toHaveAttribute('data-header-task-id', automation.task_id);
  await header().click();
  await expectAutomationFocused();
  await app.invoke('autoTasks.delete', { taskId: automation.task_id });
  await page.evaluate((id) => (window as any).setView('conversation', id), cid);
  await expect(header()).toHaveCount(0);
  await expect(executionMessage).toHaveCount(1);
});

test('shows conversation source icons and header shortcuts together without crowding navigation', async ({ orkas: app }, testInfo) => {
  let page = app.page!;
  const { conversation } = await app.invoke<any>('conversations.create', {
    title: 'Review the release readiness and all remaining product details '.repeat(4),
  });
  const cid = conversation.conversation_id;
  const { task: todo } = await app.invoke<any>('projects.tasks.create', { content: 'Review release readiness' });
  // Seed the existing execution association in the isolated local user, without
  // executing a model just to establish a navigation fixture.
  const uid = await page.evaluate<string>('currentUserId');
  const file = path.join(app.workspaceRoot, uid, 'cloud', 'tasks', `${todo.id}.json`);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...saved, origin_cid: cid }));
  await page.evaluate(async cid => {
    const runtime = window as any;
    await runtime.loadConversations({ fresh: true });
    runtime.setView('conversation', cid);
    await runtime.loadConversationHistory(cid);
  }, cid);
  await expect(page.locator('#chat-header [data-header-task-id]')).toHaveCount(1);
  await expect(page.locator('#chat-header [data-header-task-id]')).toHaveAttribute('data-header-task-id', todo.id);
  const { task: automation } = await app.invoke<any>('autoTasks.create', {
    content: 'Review release readiness', title: 'Daily release review', enabled: false,
    schedule: { type: 'daily', hour: 9, minute: 0 },
  });
  const autoFile = path.join(app.workspaceRoot, uid, 'cloud', 'auto_tasks', automation.id, 'config.json');
  const savedAuto = JSON.parse(readFileSync(autoFile, 'utf8'));
  writeFileSync(autoFile, JSON.stringify({ ...savedAuto, conversation_id: cid }));
  // The automation created this conversation: mirror the persisted source
  // metadata that the real scheduler writes, rather than merely targeting it.
  const indexFile = path.join(app.workspaceRoot, uid, 'cloud', 'chats', '_index.json');
  const index = JSON.parse(readFileSync(indexFile, 'utf8'));
  writeFileSync(indexFile, JSON.stringify(index.map((row: any) => row.conversation_id === cid
    ? { ...row, origin_auto_task_id: automation.id } : row)));
  const metaFile = path.join(app.workspaceRoot, uid, 'cloud', 'chats', cid, 'meta.json');
  writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(readFileSync(metaFile, 'utf8')), origin_auto_task_id: automation.id }));
  // Reopen the seeded local user so production index caches start from these
  // persisted scheduler facts, rather than an earlier in-process snapshot.
  page = await app.relaunch();
  await page.evaluate(async cid => {
    const runtime = window as any;
    await runtime.loadConversations({ fresh: true });
    runtime.setView('conversation', cid);
  }, cid);
  const links = page.locator('#chat-header [data-header-task-id]');
  await expect(links).toHaveCount(2);
  await expect(page.locator(`.conv-item[data-cid="${cid}"] .conv-item-todo-icon`).first()).toBeVisible();
  await expect(page.locator(`.conv-item[data-cid="${cid}"] .conv-item-auto-icon`).first()).toBeVisible();
  for (const [width, height, locale] of [[1440, 900, 'en'], [1024, 600, 'zh']] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(locale => (window as any).setLang(locale), locale);
    // Controlled member-state fixture renders the real avatar/count chrome.
    await page.evaluate(`_groupMembersCache.set(${JSON.stringify(cid)}, [
      { id: 'reviewer', kind: 'agent' }, { id: 'engineer', kind: 'agent' }
    ]); _refreshChatHeader();`);
    await expect(links).toHaveCount(2);
    for (const link of await links.all()) await expect(link).toBeInViewport();
    expect(await links.evaluateAll(elements => elements.every(element => {
      const bounds = element.getBoundingClientRect();
      const parent = element.parentElement!.getBoundingClientRect();
      const meta = document.getElementById('chat-header-meta')!.getBoundingClientRect();
      return bounds.left >= parent.left && bounds.right <= parent.right && bounds.width <= 240
        && bounds.left >= meta.right && Math.abs((bounds.top + bounds.bottom - meta.top - meta.bottom) / 2) <= 1;
    }))).toBe(true);
    await expect(links.locator('svg')).toHaveCount(2);
    await expect(page.locator('#conversation-info-toggle')).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`conversation-task-links-${locale}.png`) });
  }
  const draft = page.locator('#chat-input');
  const draftText = 'Changes to review before release';
  await draft.fill(draftText);
  const sourceRow = page.locator(`#today-list .conv-item[data-cid="${cid}"]`);
  const todoShortcut = page.locator(`#chat-header [data-header-task-id="${todo.id}"]`);
  const automationShortcut = page.locator(`#chat-header [data-header-task-id="${automation.id}"]`);
  const todoBack = page.locator('#panel-todos').getByRole('button', { name: '返回', exact: true });
  await todoShortcut.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator(`#todos-content [data-tid="${todo.id}"]`)).toHaveClass(/\bis-highlighted\b/);
  await expect(todoBack).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('todo-return-zh-narrow.png') });
  await todoBack.focus();
  await page.keyboard.press('Enter');
  await expect(sourceRow).toHaveClass(/\bactive\b/);
  await expect(draft).toBeVisible();
  await expect(draft).toHaveText(draftText);
  await openSidebarEntry(page, '#todos-btn');
  await expect(page.locator('#panel-todos')).toBeVisible();
  await expect(todoBack).toBeHidden();

  await sourceRow.click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => (window as any).setLang('en'));
  const autoBack = page.locator('#panel-auto').getByRole('button', { name: 'Back', exact: true });
  await automationShortcut.click();
  await expect(page.locator(`#auto-list [data-task-id="${automation.id}"]`)).toHaveClass(/\bis-highlighted\b/);
  await expect(autoBack).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('automation-return-en-wide.png') });
  await autoBack.click();
  await expect(sourceRow).toHaveClass(/\bactive\b/);
  await expect(draft).toBeVisible();
  await expect(draft).toHaveText(draftText);
  await automationShortcut.click();
  await expect(autoBack).toBeVisible();
  await openSidebarEntry(page, '#auto-btn');
  await expect(page.locator('#panel-auto')).toBeVisible();
  await expect(autoBack).toBeHidden();

  await sourceRow.click();
  await app.invoke('projects.tasks.delete', { taskId: todo.id });
  await expect(links).toHaveCount(1);
  await expect(page.locator('#chat-header [data-header-task-id]')).toHaveAttribute('data-header-task-id', automation.id);
  const { conversation: ordinary } = await app.invoke<any>('conversations.create', { title: 'An ordinary conversation' });
  await page.evaluate(cid => (window as any).setView('conversation', cid), ordinary.conversation_id);
  await expect(links).toHaveCount(0);
  await expect(page.locator('#chat-header-task-links')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('conversation-task-links-empty.png') });
});
