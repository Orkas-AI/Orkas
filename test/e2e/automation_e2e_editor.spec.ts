import { expect, openSidebarEntry, OrkasTestApp, test } from './fixtures/orkas';

type Task = {
  id: string; title: string; content: string; enabled: boolean; run_count?: number;
  schedule: { type: string; at?: string; hour?: number; minute?: number };
};

async function list(app: OrkasTestApp) {
  return (await app.invoke<{ tasks: Task[] }>('autoTasks.list')).tasks;
}

async function due(app: OrkasTestApp, id: string) {
  return app.electronApp!.evaluate(({ app }, id) => {
    const req = (process as any).mainModule.require.bind((process as any).mainModule);
    return req(app.getAppPath() + '/src/main/features/auto_tasks.ts').armedDueAtForTest(id);
  }, id);
}

async function openEditor(app: OrkasTestApp, task: Task) {
  const page = app.page!;
  const row = page.locator(`.auto-row[data-task-id="${task.id}"]`);
  await row.hover();
  await row.locator('.auto-row-more').click();
  await page.locator('.auto-row-menu [data-action="edit"]').click();
  await expect(page.locator('#auto-title-input')).toHaveValue(task.title);
}

test('renaming preserves the exact one-time instant and later changes to content, cadence and pause', async ({ modelOrkas: app }) => {
  const page = app.page!;
  const at = '2099-03-12T03:11:53.750Z';
  const make = async (title: string) => (await app.invoke<{ task: Task }>('autoTasks.create', {
    title, content: 'Review the report', enabled: true, schedule: { type: 'one_time', at },
  })).task;
  const precise = await make('Seconds');
  const paused = await make('Pause');
  const edited = await make('Revised');
  await openSidebarEntry(page, '#auto-btn');
  for (const task of [precise, paused, edited]) {
    await openEditor(app, task);
    await page.locator('#auto-title-input').fill(task.title + ' renamed');
    if (task === paused) await app.invoke('autoTasks.setEnabled', { taskId: task.id, enabled: false });
    if (task === edited) await app.invoke('autoTasks.update', { taskId: task.id,
      updates: { content: 'New request', schedule: { type: 'daily', hour: 23, minute: 42 } } });
    const timer = await due(app, task.id);
    if (task === precise) expect(timer).toBe(Date.parse(at));
    if (task === paused) expect(timer).toBeNull();
    await page.locator('#auto-submit-btn').click();
    await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
    const saved = (await list(app)).find(row => row.id === task.id);
    expect.soft(saved).toMatchObject({
      title: task.title + ' renamed', enabled: task !== paused,
      content: task === edited ? 'New request' : 'Review the report',
      schedule: task === edited ? { type: 'daily', hour: 23, minute: 42 } : { type: 'one_time', at },
    });
    expect.soft(await due(app, task.id)).toBe(timer);
  }
});

test('a title conflict keeps the draft visible and the newer title on disk', async ({ modelOrkas: app }) => {
  const page = app.page!;
  const { task } = await app.invoke<{ task: Task }>('autoTasks.create', {
    title: 'Report', content: 'Check report', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
  });
  await openSidebarEntry(page, '#auto-btn');
  await openEditor(app, task);
  await page.locator('#auto-title-input').fill('Local draft');
  await app.invoke('autoTasks.update', { taskId: task.id, updates: { title: 'New title' } });
  await page.locator('#auto-submit-btn').click();
  const alert = page.getByRole('alertdialog');
  await expect(alert).toContainText('changed elsewhere');
  await alert.getByRole('button').last().click();
  await expect(page.locator('#auto-title-input')).toHaveValue('Local draft');
  await expect(page.locator('#auto-submit-btn')).toBeEnabled();
  expect((await list(app))[0].title).toBe('New title');
  await page.locator('#auto-title-input').fill('Report');
  await page.locator('#auto-submit-btn').click();
  await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
  expect((await list(app))[0].title).toBe('New title');
});

test('changing frequency cannot duplicate a save and a late receipt cannot clear the next draft', async ({ modelOrkas: app }) => {
  const page = app.page!;
  await openSidebarEntry(page, '#auto-btn');
  await page.locator('#auto-add-btn').click();
  await page.locator('#auto-task-input').fill('Summarize the report');
  await page.locator('#auto-title-input').fill('Unique job');
  // Hold only the acknowledgement. The actual create, timer and list all run normally.
  await app.electronApp!.evaluate(({ ipcMain }) => {
    const original = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
    ipcMain.removeHandler('orkas.invoke');
    ipcMain.handle('orkas.invoke', async (event, packet) => {
      if (packet.channel !== 'autoTasks.create') return original(event, packet);
      ipcMain.removeHandler('orkas.invoke');
      ipcMain.handle('orkas.invoke', original);
      const result = await original(event, packet);
      await new Promise<void>(resolve => { (globalThis as any).releaseCreate = resolve; });
      return result;
    });
  });
  const save = page.locator('#auto-submit-btn');
  const title = page.locator('#auto-title-input');
  try {
    await save.click();
    await expect.poll(() => app.electronApp!.evaluate(() => !!(globalThis as any).releaseCreate)).toBe(true);
    await expect(save).toBeDisabled();
    // Try to edit with the keyboard and deliver an attachment event that was already in flight.
    const input = page.locator('#auto-task-input');
    await input.evaluate(el => el.focus());
    await page.keyboard.type('late');
    expect.soft(await input.textContent()).toBe('Summarize the report');
    await input.evaluate(el => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['sample'], 'late.txt', { type: 'text/plain' }));
      el.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });
    await page.locator('#auto-freq-select .ai-select-trigger').click({ force: true });
    expect.soft(await page.locator('#auto-freq-select-listbox').isVisible()).toBe(false);
    // The selection callback must also keep the save locked if an event arrives late.
    await page.evaluate(() => (window as any)._autoSyncCalendarSelection());
    expect.soft(await page.locator('#auto-task-attachments .chat-attach-chip').count()).toBe(0);
    expect.soft(await save.isDisabled()).toBe(true);
    await save.evaluate((button: HTMLButtonElement) => button.click());
    await page.locator('#auto-dialog-cancel-btn').click();
    await page.locator('#auto-add-btn').click();
    await title.fill('Second draft');
  } finally {
    await app.electronApp!.evaluate(() => { (globalThis as any).releaseCreate?.(); delete (globalThis as any).releaseCreate; });
  }
  await expect(page.locator('.auto-row', { hasText: 'Unique job' })).toHaveCount(1);
  await expect(title).toBeVisible();
  await expect(title).toHaveValue('Second draft');
  await expect(save).toBeEnabled();
  const jobs = await list(app);
  expect(jobs).toHaveLength(1);
  expect(jobs[0].schedule.type).toBe('daily');
  expect(await due(app, jobs[0].id)).not.toBeNull();
});

test.describe('edits between one-time scheduling and dispatch', () => {

  for (const action of ['pause', 'rename'] as const) {
    test(action + ' while preparing a real attachment', async ({ modelOrkas: app }) => {
      const page = app.page!;
      await openSidebarEntry(page, '#auto-btn');
      await page.waitForFunction(() => typeof (window as any).loadAutoList === 'function');
      const { id } = await app.invoke<{ id: string }>('autoTasks.allocateDraftId');
      await app.invoke('autoTasks.attachments.upload', { taskId: id, name: 'input.txt',
        dataBase64: Buffer.from('Review this input').toString('base64') });
      // Pause only the file copy. The real timer claims the occurrence, the editor saves
      // through IPC and the task must reach a terminal dispatch decision before assertions.
      await app.electronApp!.evaluate(async ({ app }, id) => {
        const req = (process as any).mainModule.require.bind((process as any).mainModule);
        const main = app.getAppPath() + '/src/main/';
        const dir = req(main + 'util/project-layout.ts').autoTaskLocationForTask('account-e2e', id).attachmentsDir;
        const state = (globalThis as any).automationProbe = {} as any;
        state.unsubscribe = req(main + 'features/auto_tasks.ts').subscribeFires((event: any) => {
          if (event.task_id === id) state.outcome = event.error_code || event.type;
        });
        await new Promise<void>(ready => {
          void req(main + 'util/file-import.ts').withLocalImportLock(dir, () => new Promise<void>(release => {
            state.release = release;
            ready();
          }));
        });
      }, id);
      const saved = async () => (await list(app)).find(row => row.id === id)!;
      const outcome = () => app.electronApp!.evaluate(() => (globalThis as any).automationProbe.outcome);
      try {
        const { task } = await app.invoke<{ task: Task }>('autoTasks.create', {
          id, title: 'Review', content: 'Review the attached input', enabled: true, attachments: ['input.txt'],
          schedule: { type: 'one_time', at: new Date(Date.now() + 8000).toISOString() },
        });
        await page.evaluate(async () => { await (window as any).loadAutoList(true); });
        await openEditor(app, task);
        const checkbox = page.locator('#auto-enabled-input');
        await expect(checkbox).toBeChecked();
        if (action === 'pause') await checkbox.uncheck();
        else await page.locator('#auto-title-input').fill('Renamed');
        await expect.poll(async () => (await saved()).enabled, { timeout: 15000 }).toBe(false);
        await page.locator('#auto-submit-btn').click();
        await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
        expect(await outcome()).toBeUndefined();
        expect(app.modelRequests).toHaveLength(0);
        await app.electronApp!.evaluate(() => (globalThis as any).automationProbe.release());
        // Wait for dispatch outside the main-process inspector before reading its probe.
        if (action === 'rename') await expect.poll(() => app.modelRequests.length).toBeGreaterThan(0);
        await expect.poll(outcome, { timeout: 15000 }).toBeDefined();
        if (action === 'pause') {
          expect(await outcome()).toBe('send_not_ok');
          expect(app.modelRequests).toHaveLength(0);
          expect((await saved()).run_count || 0).toBe(0);
        } else {
          expect(await outcome()).toBe('conv_created');
          expect(JSON.stringify(app.modelRequests[0])).toContain('input.txt');
          expect(await saved()).toMatchObject({ title: 'Renamed', run_count: 1 });
        }
        expect(await due(app, id)).toBeNull();
      } finally {
        await app.electronApp!.evaluate(() => {
          const state = (globalThis as any).automationProbe;
          state.release();
          state.unsubscribe();
          delete (globalThis as any).automationProbe;
        });
      }
    });
  }
});
