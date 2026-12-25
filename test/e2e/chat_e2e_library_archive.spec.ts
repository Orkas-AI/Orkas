import path from 'node:path';
import { expect, test } from './fixtures/orkas';
import { installProjectLibraryEmbeddingFixture } from './fixtures/project-library-embedding';

test.use({ configuredModel: false });

for (const { locale, scoped } of [{ locale: 'en', scoped: false }, { locale: 'zh', scoped: true }] as const) {
  test(`preserves reply archives unless the user replaces the same version (${locale})`, async ({ orkas }, info) => {
    await installProjectLibraryEmbeddingFixture(orkas);
    const page = orkas.page!;
    if (scoped) await page.setViewportSize({ width: 720, height: 720 });
    const projectId = scoped
      ? (await orkas.invoke<any>('projects.create', { name: 'Inventory project' })).project.project_id
      : '';
    const { conversation } = await orkas.invoke<any>('conversations.create', { title: 'Inventory archive', projectId });
    const cid = conversation.conversation_id;
    const prefix = scoped
      ? '仓库周报与出货记录仓库周报与出货记录仓库周报与出货记录结果'
      : 'Quarterly inventory status report for the distribution center';
    const original = prefix + '\n\nThis report confirms twelve shipments.';
    const next = prefix + '\n\nThis report confirms nineteen shipments.';
    const edited = 'A newer edit made while the conflict dialog is open.';
    const main = path.resolve(__dirname, '../../src/main');
    await orkas.electronApp!.evaluate((_electron, input) => {
      const req = (process as any).mainModule.require.bind((process as any).mainModule);
      const uid = req(input.main + '/features/users.ts').getActiveUserId();
      const file = req(input.main + '/util/project-layout.ts').conversationMessageReadFile(uid, input.cid);
      const rows = [input.original, input.next].map((text, i) => ({
        id: `archive-reply-${i}`, from: 'commander', to: ['user'], ts: `2026-12-11T03:00:0${i}Z`, text,
      }));
      req('node:fs').writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    }, { main, cid, original, next });
    await page.evaluate(async ({ cid, locale }) => {
      const w = window as any;
      await w.setLang(locale);
      await w.loadConversations();
      w.setView('conversation', cid);
    }, { cid, locale });

    const picker = page.locator('#kb-picker-modal');
    const filename = picker.locator('#kb-picker-name');
    const chooser = page.getByRole('dialog').filter({ has: page.locator('[data-id="keep_both"]') });
    const archiveDone = scoped ? '已保存到资料库' : 'Saved to Library';
    const first = page.locator('[data-msg-id="archive-reply-0"] .bubble-archive-btn');
    const second = page.locator('[data-msg-id="archive-reply-1"] .bubble-archive-btn');
    async function openArchive(reply: typeof first) {
      await reply.focus();
      await reply.press('Enter');
      await expect(picker).toBeVisible();
    }

    await openArchive(first);
    const name = await filename.inputValue();
    expect(name).not.toBe('');
    await picker.locator('#kb-picker-confirm').click();
    await expect(first).toHaveText(archiveDone);
    async function readArchives() {
      return orkas.electronApp!.evaluate((_electron, input) => {
        const req = (process as any).mainModule.require.bind((process as any).mainModule);
        const uid = req(input.main + '/features/users.ts').getActiveUserId();
        const paths = req(input.main + '/paths.ts');
        const root = input.projectId ? paths.projectFilesDir(uid, input.projectId) : paths.userContextsDir(uid);
        const fs = req('node:fs');
        const join = req('node:path').join;
        return Object.fromEntries(fs.readdirSync(root)
          .filter((file: string) => file !== '_INDEX.md' && file.endsWith('.md'))
          .map((file: string) => [file, fs.readFileSync(join(root, file), 'utf8')]));
      }, { main, projectId });
    }
    const originalPath = name + '.md';
    const copyPath = name + '-2.md';
    expect(await readArchives()).toEqual({ [originalPath]: original });

    await openArchive(second);
    await expect(filename).toHaveValue(name);
    await picker.locator('#kb-picker-confirm').click();
    await expect(chooser).toBeVisible();
    await expect(chooser).toContainText(originalPath);
    await expect(chooser.getByRole('button', { name: scoped ? '取消' : 'Cancel' })).toBeFocused();
    await page.screenshot({ path: info.outputPath('archive-conflict.png') });
    await page.keyboard.press('Escape');
    await expect(chooser).toBeHidden();
    expect(await readArchives()).toEqual({ [originalPath]: original });

    await openArchive(second);
    await picker.locator('#kb-picker-confirm').click();
    await chooser.locator('[data-id="keep_both"]').click();
    await expect(second).toHaveText(archiveDone);
    expect(await readArchives()).toEqual({ [originalPath]: original, [copyPath]: next });
    await expect(page.locator('.ui-toast-message').filter({ hasText: copyPath })).toBeVisible();

    await expect(second).toBeEnabled();
    await openArchive(second);
    await picker.locator('#kb-picker-confirm').click();
    await expect(chooser).toBeVisible();
    const readChannel = projectId ? 'projects.files.readText' : 'contexts.read';
    const updateChannel = projectId ? 'projects.files.updateText' : 'contexts.update';
    const fileArgs = projectId ? { projectId, name: originalPath } : { path: originalPath };
    const { editRevision } = await orkas.invoke<any>(readChannel, fileArgs);
    expect(await orkas.invoke(updateChannel, { ...fileArgs, content: edited, editRevision })).toMatchObject({ ok: true });
    await chooser.locator('[data-id="replace"]').click();
    await expect(chooser.getByRole('alert')).toBeVisible();
    expect(await readArchives()).toEqual({ [originalPath]: edited, [copyPath]: next });
    await page.keyboard.press('Escape');
    await expect(chooser).toBeHidden();

    await openArchive(second);
    await picker.locator('#kb-picker-confirm').click();
    await chooser.locator('[data-id="replace"]').click();
    await expect(second).toHaveText(archiveDone);
    expect(await readArchives()).toEqual({ [originalPath]: next, [copyPath]: next });
  });
}
