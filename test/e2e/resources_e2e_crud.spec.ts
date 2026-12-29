import { openSidebarEntry, expect, test } from './fixtures/orkas';
import { reopenCompletedConversation } from './fixtures/conversation-completion';
import commanderProfile from '../../src/main/data/commander.json';

type AgentSummary = { agent_id: string; name: string; enabled?: boolean };
type AgentDetail = AgentSummary & {
  description_zh?: string;
  description_en?: string;
  workflow?: string;
  tool_list?: string[];
  category?: string;
};
type SkillSummary = { id: string; name: string; enabled?: boolean };
type RecycleBatch = {
  kind?: string;
  display_items?: Array<{ category: string; id?: string; title: string }>;
};

function toolResultContaining(request: unknown, needle: string): string {
  const messages = Array.isArray((request as { messages?: unknown[] })?.messages)
    ? (request as { messages: Array<{ role?: string; content?: unknown }> }).messages
    : [];
  const hit = messages.find((message) => (
    message?.role === 'tool'
    && typeof message.content === 'string'
    && message.content.includes(needle)
  ));
  return typeof hit?.content === 'string' ? hit.content : '';
}

function systemSection(request: unknown, heading: string): string {
  const messages = Array.isArray((request as { messages?: unknown[] })?.messages)
    ? (request as { messages: Array<{ role?: string; content?: unknown }> }).messages
    : [];
  const system = messages.find((message) => (
    message?.role === 'system'
    && typeof message.content === 'string'
    && message.content.includes(heading)
  ));
  if (typeof system?.content !== 'string') return '';
  const start = system.content.indexOf(heading);
  const tail = system.content.slice(start);
  const nextHeading = tail.slice(heading.length).search(/\n## /);
  return nextHeading < 0
    ? tail
    : tail.slice(0, heading.length + nextHeading);
}

test.describe('agents and skills', () => {
  // Each CRUD case verifies persistence through a complete Electron relaunch.
  // Loading the resource catalog after a cold Windows restart can consume most
  // of the default test budget before the delete/recovery assertions run.
  test.describe.configure({
    timeout: process.platform === 'win32' ? 120_000 : 60_000,
  });

  test('renders the localized Commander profile and persists its color-only avatar choice', async ({ orkas }) => {
    if (!orkas.page) throw new Error('Orkas renderer is unavailable');
    await orkas.invoke('config.setLanguage', { language: 'pt' });

    let page = await orkas.relaunch();
    await openSidebarEntry(page, '#agents-btn');
    const card = page.locator('.agent-card[data-id="commander"]');
    await expect(card.locator('.agent-card-name')).toHaveText('Commander');
    await expect(card.locator('.agent-card-desc')).toContainText('seu assistente de IA');

    await card.click();
    await expect(page.locator('#agents-detail-name')).toHaveText('Commander');
    await expect(page.locator('#agents-detail-desc')).toContainText('seu assistente de IA');

    // A locale must render its own catalog entry, including regional variants,
    // rather than silently passing through the Chinese/English fallback.
    const supportedLangs = await orkas.electronApp!.evaluate(() => (
      (process as any).mainModule.require('./src/main/i18n.ts').SUPPORTED_LANGS
    )) as Array<keyof typeof commanderProfile.name>;
    for (const lang of supportedLangs) {
      await page.evaluate(language => (window as any).setLang(language), lang);
      await expect(card.locator('.agent-card-name')).toHaveText(commanderProfile.name[lang]);
      await expect(card.locator('.agent-card-desc')).toHaveText(commanderProfile.description[lang]);
      await expect(page.locator('#agents-detail-name')).toHaveText(commanderProfile.name[lang]);
      await expect(page.locator('#agents-detail-desc')).toHaveText(commanderProfile.description[lang]);
      await expect(page.locator('#agents-detail-knowhow .agents-detail-list-text')).toHaveText(commanderProfile.knowhow[lang]);
      await expect(page.locator('#agents-detail-output-standards .agents-detail-list-text')).toHaveText(commanderProfile.standards[lang]);
      await expect(page.locator('#agents-detail-workflow')).toHaveText(
        commanderProfile.workflow[lang].replace(/^#### /gm, ''),
      );
    }
    await page.evaluate(() => (window as any).setLang('pt'));

    await page.locator('#agents-detail-avatar .avatar-circle').click();
    const picker = page.locator('#avatar-picker');
    await expect(picker).toBeVisible();
    await expect(picker.locator('[data-role="icon-section"]')).toBeHidden();
    await picker.locator('[data-color="sky"]').click();
    await expect.poll(async () => (
      await orkas.invoke<{ avatar: { icon: string; color: string } }>('prefs.getCommanderAvatar')
    ).avatar).toEqual({ icon: 'crown', color: 'sky' });

    page = await orkas.relaunch();
    await openSidebarEntry(page, '#agents-btn');
    const relaunchedCard = page.locator('.agent-card[data-id="commander"]');
    await expect(relaunchedCard.locator('.agent-card-name')).toHaveText('Commander');
    await expect(relaunchedCard.locator('.avatar-circle'))
      .toHaveAttribute('style', /--avatar-bg:#7dd3fc/);
  });

  test('creates a runnable Agent from Commander after reading the on-demand authoring contract', async ({ modelOrkas }) => {
    if (!modelOrkas.page) throw new Error('Orkas renderer is unavailable');
    const page = modelOrkas.page;
    modelOrkas.setAgentAuthoringScenario([
      'Created the web research Agent.',
      '<agent>',
      '<operation>create</operation>',
      '<name>CommanderWebResearcher</name>',
      '<description>Researches current public sources and delivers cited findings.</description>',
      '<workflow>### 1. Research\n- `web_search(query)` finds current evidence.\n\n### 2. Deliver\n- Return cited findings.</workflow>',
      '<tools>workspace.read\nweb</tools>',
      '<category>data</category>',
      '</agent>',
    ].join('\n'));

    await page.locator('#new-chat-btn').click();
    await page.locator('#new-chat-input').fill('Create a web research Agent for me.');
    await page.locator('#new-chat-send-btn').click();

    const final = page.locator('#chat-history .chat-message.assistant [data-role="final"]').last();
    await expect(final).toContainText('Created the web research Agent.', { timeout: 20_000 });
    await expect(final).not.toContainText('<agent>');
    const chip = page.locator('.chat-msg-created-agent-chip', {
      hasText: 'CommanderWebResearcher',
    });
    await expect(chip).toBeVisible();

    const listed = await modelOrkas.invoke<{ agents: AgentSummary[] }>('agents.list');
    const summary = listed.agents.find((agent) => agent.name === 'CommanderWebResearcher');
    expect(summary?.agent_id).toMatch(/^[0-9a-f]{12}$/);
    const fetched = await modelOrkas.invoke<{ agent: AgentDetail }>('agents.get', {
      agent_id: summary?.agent_id,
    });
    expect(fetched.agent).toMatchObject({
      name: 'CommanderWebResearcher',
      tool_list: ['workspace.read', 'web'],
      category: 'data',
    });
    expect(fetched.agent.workflow).toContain('web_search(query)');

    expect(modelOrkas.modelRequests).toHaveLength(3);
    const firstRequest = JSON.stringify(modelOrkas.modelRequests[0]);
    const dependencyDirectory = toolResultContaining(
      modelOrkas.modelRequests[1],
      '## Agent tool dependencies',
    );
    const fieldContract = toolResultContaining(
      modelOrkas.modelRequests[2],
      "This is the Agent's default capability boundary",
    );
    expect(firstRequest).not.toContain('## Agent tool dependencies');
    expect(dependencyDirectory).toContain('## Agent tool dependencies');
    expect(dependencyDirectory).toContain('workspace.read');
    expect(dependencyDirectory).not.toContain('add_custom_connector');
    expect(fieldContract).toContain("This is the Agent's default capability boundary");
    await reopenCompletedConversation(page);
    await expect(page.locator('.chat-msg-created-agent-chip', { hasText: 'CommanderWebResearcher' })).toHaveCount(1);
    expect(modelOrkas.modelRequests).toHaveLength(3);
  });

  test('completes one staged Agent through its edit conversation with a fixed tool list', async ({ modelOrkas }) => {
    if (!modelOrkas.page) throw new Error('Orkas renderer is unavailable');
    const page = modelOrkas.page;
    modelOrkas.setAgentAuthoringScenario([
      'The Agent is configured for current web research.',
      '<agent>',
      '<workflow>### 1. Research\n- `web_search(query)` finds current evidence.\n\n### 2. Deliver\n- Return cited findings.</workflow>',
      '<tools>workspace.read\nweb</tools>',
      '<category>data</category>',
      '</agent>',
    ].join('\n'));

    await openSidebarEntry(page, '#agents-btn');
    await page.locator('#create-agent-btn').click();
    await page.locator('#agent-name-input').fill('EditChatWebResearcher');
    await page.locator('#agent-desc-input').fill('Researches current sources from an edit conversation.');
    await page.locator('#agent-save-btn').click();

    const final = page.locator('#agents-chat-messages .chat-message.assistant [data-role="final"]').last();
    await expect(final).toContainText('configured for current web research', { timeout: 20_000 });
    await expect(final).not.toContainText('<agent>');

    const listed = await modelOrkas.invoke<{ agents: AgentSummary[] }>('agents.list');
    const matches = listed.agents.filter((agent) => agent.name === 'EditChatWebResearcher');
    expect(matches).toHaveLength(1);
    const fetched = await modelOrkas.invoke<{ agent: AgentDetail }>('agents.get', {
      agent_id: matches[0].agent_id,
    });
    expect(fetched.agent).toMatchObject({
      name: 'EditChatWebResearcher',
      tool_list: ['workspace.read', 'web'],
      category: 'data',
    });
    expect(fetched.agent.description_zh || fetched.agent.description_en)
      .toBe('Researches current sources from an edit conversation.');
    expect(fetched.agent.workflow).toContain('web_search(query)');

    expect(modelOrkas.modelRequests).toHaveLength(3);
    const initialRequest = JSON.stringify(modelOrkas.modelRequests[0]);
    const editorDependencyDirectory = systemSection(
      modelOrkas.modelRequests[0],
      '## Agent tool dependencies',
    );
    expect(editorDependencyDirectory).toContain('## Agent tool dependencies');
    expect(editorDependencyDirectory).toContain('workspace.read');
    expect(editorDependencyDirectory).not.toContain('add_custom_connector');
    expect(initialRequest).toContain('EditChatWebResearcher');
    expect(toolResultContaining(
      modelOrkas.modelRequests[2],
      "This is the Agent's default capability boundary",
    )).toContain("This is the Agent's default capability boundary");
  });

  test('keeps AI Team authoring and subsequent edits across sidebar navigation', async ({ modelOrkas: app }, info) => {
    const page = app.page!;
    let release!: () => void;
    const waitFor = new Promise<void>(resolve => { release = resolve; });
    app.setModelRequestScript(() => ({
      text: 'Workflow ready.\n\n<agent><workflow>Review the draft.</workflow></agent>',
      waitFor,
    }));
    await openSidebarEntry(page, '#agents-btn');
    await page.locator('#create-agent-btn').click();
    await page.locator('#agent-name-input').fill('DraftReviewer');
    await page.locator('#agent-desc-input').fill('Review drafts for clarity.');
    await page.locator('#agent-save-btn').click();

    const input = page.locator('#agents-chat-input');
    const name = page.locator('#agents-detail-name-input');
    try {
      await expect.poll(() => app.modelRequests.length).toBe(1);
      await input.fill('Keep the summary short.');
      await openSidebarEntry(page, '#new-chat-btn');
      await expect(page.locator('#new-chat-input')).toBeVisible();
    } finally {
      release();
    }
    await expect(page.locator('#agents-chat-messages [data-role="final"]').last()).toContainText('Workflow ready.');
    await expect(page.locator('#new-chat-input')).toBeVisible();
    await openSidebarEntry(page, '#agents-btn');
    await expect(name).toBeVisible();
    await expect(name).toHaveValue('DraftReviewer');
    await expect(input).toHaveValue('Keep the summary short.');
    await expect(page.locator('#agents-detail-workflow')).toHaveText('Review the draft.');
    expect(app.modelRequests).toHaveLength(1);

    await page.locator('#agent-edit-btn').click();
    await expect(input).toBeHidden();
    await page.locator('#agent-edit-btn').click();
    await expect(input).toBeVisible();
    await name.fill('DraftReviewerV2');
    await openSidebarEntry(page, '#skills-btn');
    await expect(page.locator('#panel-skills')).toBeVisible();
    await openSidebarEntry(page, '#agents-btn');
    await expect(name).toBeVisible();
    await expect(name).toHaveValue('DraftReviewerV2');
    await page.screenshot({ path: info.outputPath('agent-editor.png') });
    await page.locator('#agents-back-btn').click();
    await expect(page.locator('#agents-grid-view')).toBeVisible();
    await expect(page.locator('.agent-card-name', { hasText: 'DraftReviewerV2' })).toBeVisible();
  });

  test('keeps Agent configuration after a truncated edit and retries on the original Agent', async ({ modelOrkas: app }) => {
    const seed = {
      name: 'ReleaseEditor',
      description: 'Drafts concise release notes.',
      workflow: 'Summarize the changes in order.',
      icon: 'bot',
      color: 'peach',
    };
    const { agent } = await app.invoke<{ agent: AgentDetail }>('agents.create', seed);
    const agentId = agent.agent_id;
    const readAgent = async () => (
      await app.invoke<{ agent: AgentDetail }>('agents.get', { agent_id: agentId })
    ).agent;
    const agentIds = async () => (
      await app.invoke<{ agents: AgentSummary[] }>('agents.list')
    ).agents.map(item => item.agent_id).sort();
    const before = await readAgent();
    const originalIds = await agentIds();
    expect(before).toMatchObject({ name: seed.name, workflow: seed.workflow });

    const request = 'Add a rollback note to the release notes workflow.';
    app.setModelRequestScript(() => ({
      text: 'I started revising the workflow.\n\n<agent><workflow>Unfinished workflow.</workflow>',
      truncated: true,
    }));
    let page = app.page!;
    const openEditor = async () => {
      await openSidebarEntry(page, '#agents-btn');
      await page.locator(`.agent-card[data-id="${agentId}"]`).click();
      await expect(page.locator('#agents-detail-name')).toHaveText(seed.name);
      await page.locator('#agent-edit-btn').click();
      await expect(page.locator('#agents-chat-input')).toBeVisible();
    };
    await openEditor();
    await page.locator('#agents-chat-input').fill(request);
    await page.locator('#agents-chat-send-btn').click();
    await expect(page.locator('#agents-chat-messages .bubble-retry-btn')).toHaveCount(1, { timeout: 30_000 });
    expect(await readAgent()).toEqual(before);

    page = await app.relaunch();
    await openEditor();
    const history = page.locator('#agents-chat-messages');
    const failed = history.locator('.chat-message.assistant').filter({ has: page.locator('.bubble-retry-btn') });
    await expect(failed).toHaveCount(1);
    await expect(history.locator('.chat-message.user')).toContainText(request);
    expect(await readAgent()).toEqual(before);

    const recoveredWorkflow = `${seed.workflow} End with a rollback note.`;
    app.setModelRequestScript(null);
    app.setModelTextReplies([`Rollback note added.\n\n<agent><workflow>${recoveredWorkflow}</workflow></agent>`]);
    const requestsBeforeRetry = app.modelRequests.length;
    await failed.hover();
    await failed.locator('.bubble-retry-btn').click();
    await expect(history.locator('.chat-message.assistant [data-role="final"]').last()).toContainText('Rollback note added.');
    const recovered = await readAgent();
    expect(recovered).toMatchObject({
      agent_id: agentId, name: before.name, description_zh: before.description_zh,
      description_en: before.description_en, workflow: recoveredWorkflow,
    });
    expect(await agentIds()).toEqual(originalIds);
    expect(app.modelRequests).toHaveLength(requestsBeforeRetry + 1);
    const { messages } = app.modelRequests[requestsBeforeRetry];
    const resent = Array.isArray(messages) ? messages.filter(message => message?.role === 'user').at(-1) : null;
    const resentText = Array.isArray(resent?.content)
      ? resent.content.map(part => (part as { text?: string })?.text ?? '').join('')
      : resent?.content;
    expect(resentText).toContain(request);
    const { messages: savedMessages } = await app.invoke<{ messages: Array<{ role: string; content: string }> }>(
      'agents.chat.history', { agent_id: agentId },
    );
    expect(savedMessages.filter(message => message.role === 'user').at(-1)?.content).toBe(request);
  });

  test('creates an agent, persists its enabled state, and deletes it', async ({ modelOrkas: orkas }) => {
    if (!orkas.page) throw new Error('Orkas renderer is unavailable');
    const page = orkas.page;
    const completedReply = 'E2E agent edit chat completed without changes.';
    orkas.setModelTextReplies([completedReply]);
    await openSidebarEntry(page, '#agents-btn');
    await expect(page.locator('#panel-agents')).toHaveClass(/\bactive\b/);
    await page.locator('#create-agent-btn').click();

    const modal = page.locator('#agent-modal');
    await expect(modal).toHaveClass(/\bopen\b/);
    await page.locator('#agent-name-input').fill('E2EAgent');
    await page.locator('#agent-desc-input').fill('Checks deterministic desktop user flows.');
    await page.locator('#agent-save-btn').click();

    await expect(page.locator('#agents-detail-name')).toHaveText('E2EAgent');
    await expect(page.locator('#agent-edit-btn')).toHaveText('Done');
    // Finish the automatic edit turn before leaving the editor. This CRUD
    // scenario controls its model dependency and does not test cancellation.
    const final = page.locator('#agents-chat-messages .chat-message.assistant [data-role="final"]').last();
    await expect(final).toHaveText(completedReply, { timeout: 20_000 });
    await expect(page.locator('#agents-chat-send-btn')).not.toHaveClass(/\b(streaming|aborting)\b/);
    expect(orkas.modelRequests).toHaveLength(1);
    await page.locator('#agent-edit-btn').click();
    await expect(page.locator('#agent-enabled-btn')).toBeVisible();
    const created = await orkas.invoke<{ agents: AgentSummary[] }>('agents.list');
    const agent = created.agents.find((item) => item.name === 'E2EAgent');
    expect(agent).toBeTruthy();
    expect(created.agents.filter((item) => item.name === 'E2EAgent')).toHaveLength(1);
    const fetched = await orkas.invoke<{ agent: AgentDetail }>('agents.get', {
      agent_id: agent?.agent_id,
    });
    expect(fetched.agent.description_zh || fetched.agent.description_en)
      .toBe('Checks deterministic desktop user flows.');
    const history = await orkas.invoke<{ messages: Array<{ role?: string; content?: string }> }>('agents.chat.history', {
      agent_id: agent?.agent_id,
    });
    expect(history.messages.filter((message) => message.role === 'assistant')
      .map((message) => message.content)).toEqual([completedReply]);

    await page.locator('#agent-enabled-btn').click();
    await expect.poll(async () => {
      const result = await orkas.invoke<{ agents: AgentSummary[] }>('agents.list');
      return result.agents.find((item) => item.agent_id === agent?.agent_id)?.enabled;
    }).toBe(false);

    const relaunchedPage = await orkas.relaunch();
    await openSidebarEntry(relaunchedPage, '#agents-btn');
    const card = relaunchedPage.locator(`.agent-card[data-id="${agent?.agent_id}"]`);
    await expect(card).toHaveClass(/\bis-disabled\b/, { timeout: 30_000 });
    await card.click();
    await expect(relaunchedPage.locator('#agents-detail-name')).toHaveText('E2EAgent');
    await relaunchedPage.locator('#agent-delete-btn').click();
    await expect(relaunchedPage.locator('.ui-dialog-overlay:visible .ui-dialog')).toBeVisible();
    await relaunchedPage.locator('.ui-dialog-overlay:visible [data-act="ok"]').click();
    await expect(relaunchedPage.locator(`.agent-card[data-id="${agent?.agent_id}"]`)).toHaveCount(0);
    const recycle = await orkas.invoke<{ batches: RecycleBatch[] }>('recycle.list');
    expect(recycle.batches).toContainEqual(expect.objectContaining({
      kind: 'agent',
      display_items: expect.arrayContaining([
        expect.objectContaining({
          category: 'agent',
          id: agent?.agent_id,
          title: 'E2EAgent',
        }),
      ]),
    }));
    expect(orkas.modelRequests).toHaveLength(1);
  });

  for (const exit of ['Done', 'sidebar'] as const) {
    test(`recycles an empty URL import draft on ${exit}`, async ({ orkas }) => {
      if (!orkas.page) throw new Error('Orkas renderer is unavailable');
      const page = orkas.page;
      const id = 'e2e-import-placeholder';
      await openSidebarEntry(page, '#skills-btn');
      const created = await orkas.invoke<{ skill: SkillSummary }>('skills.createFromUrl', {
        name: id, description: 'Import placeholder for the desktop lifecycle test.', url: 'https://example.com/skills',
      });
      expect(created.skill?.id).toBe(id);
      await page.evaluate((skillId) => (window as any).openSkillDetail('custom', skillId), id);
      await expect(page.locator('#skills-detail-name')).toHaveText(id);
      if (exit === 'Done') {
        await page.locator('#skill-edit-btn').click();
        await expect(page.locator('#skill-edit-btn')).toHaveText('Done');
        await page.locator('#skill-edit-btn').click();
        await expect(page.locator('#skills-grid-view')).toBeVisible();
      } else {
        await openSidebarEntry(page, '#agents-btn');
        await expect(page.locator('#panel-agents')).toHaveClass(/\bactive\b/);
        await openSidebarEntry(page, '#skills-btn');
      }
      await expect.poll(async () => {
        const recycle = await orkas.invoke<{ batches: RecycleBatch[] }>('recycle.list');
        return recycle.batches.some(batch => batch.kind === 'skill'
          && batch.display_items?.some(item => item.category === 'skill' && item.id === id));
      }).toBe(true);
      await expect(page.locator(`.skill-card[data-id="${id}"]`)).toHaveCount(0);
      await expect(page.locator('.ui-dialog-overlay:visible')).toHaveCount(0);
    });
  }

  test('keeps an import draft when the user types and leaves before autosave', async ({ orkas }) => {
    if (!orkas.page) throw new Error('Orkas renderer is unavailable');
    const page = orkas.page;
    const id = 'e2e-import-edited';
    await openSidebarEntry(page, '#skills-btn');
    await orkas.invoke('skills.createFromUrl', {
      name: id, description: 'Import placeholder for the desktop lifecycle test.', url: 'https://example.com/skills',
    });
    await page.evaluate((skillId) => (window as any).openSkillDetail('custom', skillId), id);
    await page.locator('#skill-edit-btn').click();
    const editor = page.locator('.skill-file-editor');
    await expect(editor).toBeVisible();
    await editor.evaluate((textarea) => {
      const field = textarea as HTMLTextAreaElement;
      field.value += '\n# Instructions\nKeep the user draft.';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('skills-back-btn')?.click();
    });
    await expect(page.locator(`.skill-card[data-id="${id}"]`)).toBeVisible();
    await expect.poll(async () => (
      await orkas.invoke<{ content: string }>('skills.read', { source: 'custom', id })
    ).content).toContain('Keep the user draft.');
    const recycle = await orkas.invoke<{ batches: RecycleBatch[] }>('recycle.list');
    expect(recycle.batches.some(batch => batch.display_items?.some(item => item.id === id))).toBe(false);
  });

  test('creates a skill, persists its enabled state, and deletes it', async ({ modelOrkas: orkas }) => {
    if (!orkas.page) throw new Error('Orkas renderer is unavailable');
    const page = orkas.page;
    const completedReply = 'E2E skill edit chat completed without changes.';
    orkas.setModelTextReplies([completedReply]);
    await openSidebarEntry(page, '#skills-btn');
    await expect(page.locator('#panel-skills')).toHaveClass(/\bactive\b/);
    await page.locator('#create-skill-btn').click();

    const modal = page.locator('#skill-modal');
    await expect(modal).toHaveClass(/\bopen\b/);
    await page.locator('#skill-name').fill('e2e-desktop-check');
    await page.locator('#skill-description').fill('Verifies deterministic desktop UI behavior.');
    await page.locator('#skill-save-btn').click();

    await expect(page.locator('#skills-detail-name')).toHaveText('e2e-desktop-check');
    await expect(page.locator('#skill-edit-btn')).toHaveText('Done');
    // Finish the automatic edit turn before leaving the editor. This CRUD
    // scenario controls its model dependency and does not test cancellation.
    const final = page.locator('#skills-chat-messages .chat-message.assistant [data-role="final"]').last();
    await expect(final).toHaveText(completedReply, { timeout: 20_000 });
    await expect(page.locator('#skills-chat-send-btn')).not.toHaveClass(/\b(streaming|aborting)\b/);
    expect(orkas.modelRequests).toHaveLength(1);
    await page.locator('#skill-edit-btn').click();
    await expect(page.locator('#skill-enabled-btn')).toBeVisible();
    const created = await orkas.invoke<{ skills: SkillSummary[] }>('skills.list');
    const skill = created.skills.find((item) => item.name === 'e2e-desktop-check');
    expect(skill).toBeTruthy();
    expect(created.skills.filter((item) => item.name === 'e2e-desktop-check')).toHaveLength(1);
    const fetched = await orkas.invoke<{ skill: { name: string; description_zh?: string; description_en?: string } }>('skills.get', {
      id: skill?.id,
    });
    expect(fetched.skill.description_zh || fetched.skill.description_en)
      .toBe('Verifies deterministic desktop UI behavior.');
    const history = await orkas.invoke<{ messages: Array<{ role?: string; content?: string }> }>('skills.chat.history', {
      id: skill?.id,
    });
    expect(history.messages.filter((message) => message.role === 'assistant')
      .map((message) => message.content)).toEqual([completedReply]);

    await page.locator('#skill-enabled-btn').click();
    await expect.poll(async () => {
      const result = await orkas.invoke<{ skills: SkillSummary[] }>('skills.list');
      return result.skills.find((item) => item.id === skill?.id)?.enabled;
    }).toBe(false);

    const relaunchedPage = await orkas.relaunch();
    await openSidebarEntry(relaunchedPage, '#skills-btn');
    const card = relaunchedPage.locator(`.skill-card[data-id="${skill?.id}"]`);
    await expect(card).toHaveClass(/\bis-disabled\b/, { timeout: 30_000 });
    await card.click();
    await expect(relaunchedPage.locator('#skills-detail-name')).toHaveText('e2e-desktop-check');
    await relaunchedPage.locator('#skill-delete-btn').click();
    await expect(relaunchedPage.locator('.ui-dialog-overlay:visible .ui-dialog')).toBeVisible();
    await relaunchedPage.locator('.ui-dialog-overlay:visible [data-act="ok"]').click();
    await expect(relaunchedPage.locator(`.skill-card[data-id="${skill?.id}"]`)).toHaveCount(0);
    const recycle = await orkas.invoke<{ batches: RecycleBatch[] }>('recycle.list');
    expect(recycle.batches).toContainEqual(expect.objectContaining({
      kind: 'skill',
      display_items: expect.arrayContaining([
        expect.objectContaining({
          category: 'skill',
          id: skill?.id,
          title: 'e2e-desktop-check',
        }),
      ]),
    }));
    expect(orkas.modelRequests).toHaveLength(1);
  });
});
