import path from 'node:path';
import { expect, test } from './fixtures/orkas';

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;

function interactiveCommand(showStartupProgress: boolean): string {
  const script = [
    showStartupProgress
      ? "process.stdout.write('Starting migration.\\n'); setTimeout(() => process.stdout.write('Enter password: '), 240);"
      : "process.stdout.write('Enter password: ');",
    "let input = '';",
    'let settle = null;',
    "process.stdin.on('data', chunk => {",
    '  input += chunk.toString();',
    '  if (settle) clearTimeout(settle);',
    '  settle = setTimeout(() => {',
    "    const lines = input.split(/\\r?\\n/).filter(Boolean);",
    "    process.stdout.write('\\nreceived-lines:' + lines.length + ';echo:' + lines.join('|'));",
    '    process.exit(0);',
    '  }, 150);',
    '});',
  ].join('');
  if (process.platform === 'win32') {
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    return `[Console]::Write('Enter password: '); & ${quote(TEST_NODE)} -e ${quote(script)}`;
  }
  // This case owns inference stopping at a known input prompt. Emit the
  // fixture prompt before cold Node startup; the real child still owns
  // stdin, duplicate-submit detection, exit and sensitive-output redaction.
  return `printf '%s' 'Enter password: '; exec ${JSON.stringify(TEST_NODE)} -e ${JSON.stringify(script)}`;
}

test.describe('interactive CLI lifecycle', () => {
  test('keeps input across window hide/show and restores the same live panel after renderer reload', async ({ orkas: app }, info) => {
    const page = app.page!;
    const { conversation } = await app.invoke<{ conversation: { conversation_id: string } }>('conversations.create', {
      title: 'Interactive panel recovery',
    });
    const cid = conversation.conversation_id;
    await page.evaluate(async () => { await (window as any).loadConversations(); });
    await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
    const sessionId = await app.electronApp!.evaluate((_electron, input) => {
      const sessions = (process as any).mainModule.require(input.module);
      return sessions.startInteractiveCliSession({ uid: 'account-e2e', cid: input.cid,
        presentation: 'agent_terminal', purpose: 'Interactive panel recovery', command: process.execPath,
        args: ['-e', "process.stdout.write('Enter password: '); process.stdin.once('data', value => { process.stdout.write('received-lines:' + value.toString().split(/\\r?\\n/).filter(Boolean).length); process.exit(0); });"],
        cwd: input.cwd, sandboxEnv: { ELECTRON_RUN_AS_NODE: '1' },
      }).session_id as string;
    }, { module: path.resolve(__dirname, '../../src/main/model/core-agent/interactive-cli-sessions.ts'), cid, cwd: app.workspaceRoot });
    try {
      const card = page.locator('.interactive-cli-card');
      const input = card.locator('[data-icl-input]');
      await expect(card).toBeVisible();
      await expect(input).toHaveAttribute('type', 'password');
      await input.fill('unsent-private-draft');
      await page.evaluate(() => { (window as any).__interactiveDocument = 'original'; });
      await app.electronApp!.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('/renderer/index.html'))!;
        window.hide();
        window.show();
      });
      expect(await page.evaluate(() => (window as any).__interactiveDocument)).toBe('original');
      await expect(input).toHaveValue('unsent-private-draft');
      // A second snapshot in the same document must not overwrite a live input draft.
      await page.evaluate(async () => { await (window as any).restoreInteractiveCliPanels(); });
      await expect(input).toHaveValue('unsent-private-draft');
      await page.reload();
      await page.evaluate(async () => { await (window as any).loadConversations(); });
      await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
      await expect(card).toBeVisible();
      await expect(input).toBeEditable();
      await expect(input).toHaveAttribute('type', 'password');
      // Secrets are not persisted to recover a form. No input or command was replayed.
      await expect(input).toHaveValue('');
      const panelState = await app.electronApp!.evaluate((_electron, state) =>
        (process as any).mainModule.require(state.module).readInteractiveCliPanelState('account-e2e', state.cid, state.id),
      { module: path.resolve(__dirname, '../../src/main/model/core-agent/interactive-cli-sessions.ts'), cid, id: sessionId });
      expect(panelState).toBe('available');
      const { sessions } = await app.invoke<{ sessions: Array<{ session_id: string; status: string }> }>('interactiveCli.list');
      expect(sessions).toMatchObject([{ session_id: sessionId, status: 'running' }]);
      await page.screenshot({ path: info.outputPath('restored-interactive-panel.png') });
      await input.fill('new-private-input');
      await card.locator('[data-icl-send]').click();
      await expect(card.locator('[data-icl-output]')).toContainText('received-lines:1');
      await expect(card.locator('[data-icl-status]')).toHaveAttribute('data-status', 'exited');
      expect((await app.invoke<{ sessions: unknown[] }>('interactiveCli.list')).sessions).toHaveLength(1);
      // Read the actual rotating file, not a logger mock or the console collector.
      const readDiagnostics = () => app.electronApp!.evaluate((_electron, modulePath) => {
        const fs = (process as any).mainModule.require('node:fs');
        const path = (process as any).mainModule.require('node:path');
        const { LOGS_DIR } = (process as any).mainModule.require(modulePath);
        return fs.readdirSync(LOGS_DIR).filter((name: string) => name.endsWith('.log')).map((name: string) =>
          fs.readFileSync(path.join(LOGS_DIR, name), 'utf8')).join('\n');
      }, path.resolve(__dirname, '../../src/main/paths.ts'));
      await expect.poll(async () => (await readDiagnostics()).includes("phase: 'terminal'")).toBe(true);
      const retained = await readDiagnostics();
      const records = retained.match(/interactive CLI diagnostic \{[\s\S]*?\n\}/g) ?? [];
      expect(records.join('\n')).toContain("phase: 'input_written'");
      expect(records.join('\n')).toContain('input_attempts: 1');
      expect(records.join('\n')).toContain('exit_code: 0');
      expect(records.join('\n')).toContain("panel_state: 'available'");
      expect(new Set(records.map(record => record.match(/diagnostic_ref: '([^']+)'/)?.[1])).size).toBe(1);
      for (const privateValue of ['unsent-private-draft', 'new-private-input', sessionId, cid]) {
        expect(records.join('\n')).not.toContain(privateValue);
      }
      await info.attach('retained-cli-diagnostics', { body: records.join('\n'), contentType: 'text/plain' });
    } finally {
      await app.invoke('interactiveCli.close', { session_id: sessionId });
    }
  });

  for (const variant of ['valid', 'rejected', 'stale-selector'] as const) {
    const invalidStartFirst = variant === 'rejected';
    test(variant === 'rejected'
      ? 'recovers a rejected start through model-visible feedback before one private user-input session'
      : variant === 'stale-selector'
        ? 'opens one private user-input session on the first start whose session_id names no running session'
        : 'keeps a model-started prompt in its task across navigation, submits once and redacts input', async ({
      modelOrkas,
    }) => {
      if (!modelOrkas.page) throw new Error('Orkas renderer is unavailable');
      const page = modelOrkas.page;
      const other = await modelOrkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', {
        title: 'Unrelated E2E task',
      });
      await page.evaluate(async () => (window as any).loadConversations());
      modelOrkas.setInteractiveCliScenario(
        interactiveCommand(variant === 'valid'),
        'Authorize deterministic E2E CLI',
        { invalidStartFirst, staleSelector: variant === 'stale-selector' },
      );

      await page.locator('#new-chat-input').fill('Start the deterministic interactive CLI.');
      await page.locator('#new-chat-send-btn').click();

      const card = page.locator('.interactive-cli-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card.locator('[data-icl-title]')).toHaveText(
        'Authorize deterministic E2E CLI',
      );
      await expect(card.locator('[data-icl-output]')).toContainText('Enter password:');
      if (variant === 'valid') {
        await expect(card.locator('[data-icl-output]')).toContainText('Starting migration.');
      }
      const sensitive = card.locator('[data-icl-sensitive]');
      const input = card.locator('[data-icl-input]');
      await expect(sensitive).toBeChecked();
      await expect(input).toHaveAttribute('type', 'password');
      await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
      await expect(page.locator('#chat-history .chat-message.assistant[data-failure-kind]')).toHaveCount(0);
      await input.fill('secret-code-42');

      const cid = await page.locator('#conversation-list .conv-item.active').getAttribute('data-cid');
      expect(cid).toBeTruthy();
      const readPanelState = () => modelOrkas.electronApp!.evaluate(async (_electron, args) => {
        const load = (process as any).mainModule.require;
        const users = load(args.users);
        const uid = users.getActiveUserId();
        const sessions = load(args.sessions);
        const [session] = sessions.listInteractiveCliSessions(uid);
        const tools = load(args.tools);
        const cli = tools.createLocalTools({ userId: uid, cid: args.cid })
          .find((tool: { name: string }) => tool.name === 'interactive_cli');
        const result = await cli.execute({ action: 'read', session_id: session.session_id }, { state: {} });
        return { state: JSON.parse(result.content).panel_state, waits: result.endTurnReason === 'waiting_input' };
      }, {
        cid,
        users: path.resolve(__dirname, '../../src/main/features/users.ts'),
        sessions: path.resolve(__dirname, '../../src/main/model/core-agent/interactive-cli-sessions.ts'),
        tools: path.resolve(__dirname, '../../src/main/model/core-agent/local-tools.ts'),
      });
      if (variant === 'valid') {
        expect(await readPanelState()).toEqual({ state: 'available', waits: true });
        // Hold the input in the same disabled state as an in-flight submission.
        await input.evaluate((element: HTMLInputElement) => { element.disabled = true; });
        expect(await readPanelState()).toEqual({ state: 'input_unavailable', waits: false });
        await input.evaluate((element: HTMLInputElement) => { element.disabled = false; });
      }
      await page.locator('#new-chat-btn').click();
      await expect(card).toHaveCount(0);
      await page.locator(`#conversation-list .conv-item[data-cid="${other.conversation.conversation_id}"]`).click();
      await expect(page.locator('#chat-header-title')).toHaveText('Unrelated E2E task');
      await expect(card).toHaveCount(0);
      if (variant === 'valid') expect(await readPanelState()).toEqual({ state: 'not_displayed', waits: false });
      const waiting = await modelOrkas.invoke<{ sessions: Array<{ status: string }> }>('interactiveCli.list');
      expect(waiting.sessions).toHaveLength(1);
      expect(waiting.sessions[0]).toMatchObject({ status: 'running', prompt_kind: 'secret' });
      await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
      await expect(card).toBeVisible();
      if (variant === 'valid') expect(await readPanelState()).toEqual({ state: 'available', waits: true });
      await expect(input).toHaveValue('secret-code-42');
      await expect(input).toHaveAttribute('type', 'password');

      await card.locator('[data-icl-form]').evaluate((form) => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });

      await expect(card.locator('[data-icl-output]')).toContainText(
        'received-lines:1',
        { timeout: 10_000 },
      );
      await expect(card.locator('[data-icl-output]')).toContainText('[redacted]');
      await expect(card).not.toContainText('secret-code-42');
      await expect(card.locator('[data-icl-status]')).toHaveAttribute('data-status', 'exited');

      const sessions = await modelOrkas.invoke<{
        sessions: Array<{ status: string; output: string }>;
      }>('interactiveCli.list');
      expect(sessions.sessions).toHaveLength(1);
      expect(sessions.sessions[0].status).toBe('exited');
      expect(sessions.sessions[0].output).toContain('received-lines:1');
      expect(sessions.sessions[0].output).toContain('[redacted]');
      expect(sessions.sessions[0].output).not.toContain('secret-code-42');
      // The user-input boundary ends inference mechanically without a synthesis.
      await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
      expect(modelOrkas.modelRequests).toHaveLength(invalidStartFirst ? 3 : 2);
      if (invalidStartFirst) {
        // The scripted correction is not proof of real-model convergence. Its
        // input must contain the actual tool rejection before the valid start.
        const recoveryRequest = JSON.stringify(modelOrkas.modelRequests[2]);
        expect(recoveryRequest).toContain('E_BAD_INPUT');
        expect(recoveryRequest).toContain('The command did not run and no session was created.');
        expect(recoveryRequest).toContain('keep the same command and call interactive_cli(start) once with session_id omitted');
      } else {
        expect(JSON.stringify(modelOrkas.modelRequests)).not.toContain('E_BAD_INPUT');
      }
      const interactiveTool = expect.objectContaining({
        function: expect.objectContaining({ name: 'interactive_cli' }),
      });
      // The dormant-tool directory may name this capability before loading it;
      // only the request's SDK definitions determine whether it is exposed.
      expect(modelOrkas.modelRequests[0].tools).not.toEqual(expect.arrayContaining([interactiveTool]));
      expect(modelOrkas.modelRequests[1].tools).toEqual(expect.arrayContaining([interactiveTool]));
      expect(modelOrkas.modelRequests[1].tools).toEqual(expect.arrayContaining([
        expect.objectContaining({
          function: expect.objectContaining({
            name: 'interactive_cli',
            parameters: expect.objectContaining({
              properties: expect.objectContaining({
                session_id: expect.objectContaining({ description: expect.stringContaining('Omit for start.') }),
              }),
            }),
          }),
        }),
      ]));
      expect(JSON.stringify(modelOrkas.modelRequests)).not.toContain('secret-code-42');
    });
  }

  test('delivers the running command and hidden panel status in the next model request', async ({ modelOrkas }) => {
    const page = modelOrkas.page!;
    // Isolate missing visibility from command execution. The renderer, IPC and model loop run normally.
    await page.addStyleTag({ content: '.interactive-cli-card { display: none !important; }' });
    modelOrkas.setInteractiveCliScenario(interactiveCommand(false), 'Hidden E2E CLI');
    await page.locator('#new-chat-input').fill('Start the deterministic interactive CLI.');
    await page.locator('#new-chat-send-btn').click();

    const card = page.locator('.interactive-cli-card');
    await expect(card.locator('[data-icl-output]')).toContainText('Enter password:', { timeout: 20_000 });
    await expect(card).toBeHidden();
    await expect.poll(() => modelOrkas.modelRequests.length).toBe(3);
    const followUp = JSON.stringify(modelOrkas.modelRequests[2]);
    expect(followUp).toContain('panel_state');
    expect(followUp).toContain('not_displayed');
    expect(followUp).toContain('Enter password:');
    const { sessions } = await modelOrkas.invoke<{ sessions: Array<{ status: string }> }>('interactiveCli.list');
    expect(sessions).toMatchObject([{ status: 'running' }]);
  });

  test('reveals pending prompts and late failures only when their owning task opens', async ({ orkas }) => {
    const page = orkas.page!;
    const cids: string[] = [];
    for (const title of ['Scoped CLI task A', 'Scoped CLI task B']) {
      const created = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', { title });
      cids.push(created.conversation.conversation_id);
    }
    await page.evaluate(async () => (window as any).loadConversations());
    // The child boundary supplies prompts and a later failure; real host scope,
    // push delivery, navigation, UI state and stop handling remain in use.
    const ids = await orkas.electronApp!.evaluate((_electron, input) => {
      const sessions = (process as any).mainModule.require(input.modulePath);
      return input.cids.map((cid, index) => sessions.startInteractiveCliSession({
        uid: 'account-e2e', cid, presentation: 'agent_terminal', purpose: `Scoped command ${index + 1}`,
        command: process.execPath,
        args: ['-e', "process.stdout.write('Enter password: '); process.stdin.once('data', () => { process.stderr.write('scope-fixture-failure'); process.exit(2); });"],
        cwd: input.cwd, sandboxEnv: { ELECTRON_RUN_AS_NODE: '1' },
      }).session_id) as string[];
    }, {
      cids, modulePath: path.resolve(__dirname, '../../src/main/model/core-agent/interactive-cli-sessions.ts'), cwd: orkas.workspaceRoot,
    });
    for (const sessionId of ids) {
      await expect.poll(async () => {
        const result = await orkas.invoke<{ session: { prompt_kind: string } }>('interactiveCli.read', { session_id: sessionId });
        return result.session.prompt_kind;
      }).toBe('secret');
    }
    const card = page.locator('.interactive-cli-card');
    expect(await card.count()).toBe(0);
    await page.locator(`#conversation-list .conv-item[data-cid="${cids[0]}"]`).click();
    await expect(card).toHaveCount(1);
    await expect(card.locator('[data-icl-title]')).toHaveText('Scoped command 1');
    await page.locator(`#conversation-list .conv-item[data-cid="${cids[1]}"]`).click();
    await expect(card).toHaveCount(1);
    await expect(card.locator('[data-icl-title]')).toHaveText('Scoped command 2');
    await card.locator('[data-icl-input]').fill('pending-draft');
    await orkas.invoke('interactiveCli.send', { session_id: ids[0], input: 'finish-fixture' });
    await expect.poll(async () => {
      const result = await orkas.invoke<{ session: { status: string } }>('interactiveCli.read', { session_id: ids[0] });
      return result.session.status;
    }).toBe('error');
    expect(await card.count()).toBe(1);
    await expect(card.locator('[data-icl-title]')).toHaveText('Scoped command 2');
    await expect(card).not.toContainText('scope-fixture-failure');
    await expect(card.locator('[data-icl-input]')).toHaveValue('pending-draft');
    await page.locator(`#conversation-list .conv-item[data-cid="${cids[0]}"]`).click();
    await expect(card).toHaveCount(1);
    await expect(card.locator('[data-icl-status]')).toHaveAttribute('data-status', 'error');
    await expect(card.locator('[data-icl-output]')).toContainText('scope-fixture-failure');
    await page.locator('#new-chat-btn').click();
    expect(await card.count()).toBe(0);
    await page.locator(`#conversation-list .conv-item[data-cid="${cids[1]}"]`).click();
    await expect(card.locator('[data-icl-input]')).toHaveValue('pending-draft');
    await card.locator('[data-icl-stop]').click();
    await expect(card.locator('[data-icl-status]')).toHaveAttribute('data-status', 'closed');
  });
});
