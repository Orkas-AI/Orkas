import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/orkas';

const MAIN = path.resolve(__dirname, '../../src/main');

async function openProjectMemory(page: Page, pid: string): Promise<void> {
  await page.evaluate(async () => { await (window as any).loadProjects(true); });
  await page.locator(`#projects-list .project-row[data-pid="${pid}"]`).click();
  await expect(page.locator('#project-detail-title')).toBeVisible();
  await page.locator('[data-project-side-tabs="context"] [data-project-side-tab="memory"]').click();
}

/** The "who · how · when" line under each listed entry, in list order. */
function memoryRows(page: Page) {
  return page.locator('#project-memory-list .project-memory-item').evaluateAll((rows) => rows.map((row) => ({
    text: row.querySelector('.project-memory-item-text')?.textContent || '',
    meta: row.querySelector('.project-memory-item-meta')?.textContent ?? null,
  })));
}

const metaOf = async (page: Page, text: string) => (await memoryRows(page)).find((row) => row.text === text)?.meta ?? null;

test('private project: each entry names how it was written, on disk and on the Memory tab', async ({ metacognitionOrkas: orkas }, info) => {
  const page = orkas.page!;
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.evaluate(async () => { await (window as any).setLang('zh'); });
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: '署名私有项目' });
  const pid = project.project_id;
  await openProjectMemory(page, pid);

  // The user types one entry on the page.
  await page.locator('#project-memory-add-empty-btn').click();
  await page.locator('#project-memory-editor-input').fill('用户手写：周五前交付素材');
  await page.locator('#project-memory-editor-save').click();
  await expect.poll(() => metaOf(page, '用户手写：周五前交付素材')).toMatch(/^你 · \S/);

  // Commander, its reflection and an external Agent write through the same host entry the tools use.
  expect(await orkas.invoke('prefs.setMetacognition', { enabled: true })).toMatchObject({ enabled: true });
  const written = await orkas.electronApp!.evaluate(async (_electron, input) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    const path = require('node:path');
    const uid = require(path.join(input.main, 'features/users.ts')).getActiveUserId();
    const writes = require(path.join(input.main, 'features/memory-writes.ts'));
    const target = { project: input.pid };
    const commander = await writes.addMemoryEntry(uid, target, '指挥官记下：客户只接受 PDF', { modelWriter: 'commander' });
    const reflection = await writes.addMemoryEntry(uid, target, '反思记下：周报先写结论', { modelWriter: 'reflection' });
    const cli = await writes.addMemoryEntry(uid, target, '外部智能体记下：仓库用 pnpm', { modelWriter: 'cli' });
    return [commander.ok, reflection.ok, cli.ok];
  }, { main: MAIN, pid });
  expect(written).toEqual([true, true, true]);
  await page.evaluate(async (pid) => { await (window as any)._loadProjectMemory(pid); }, pid);
  await expect.poll(() => metaOf(page, '指挥官记下：客户只接受 PDF')).toMatch(/^指挥官 · \S/);
  expect(await metaOf(page, '反思记下：周报先写结论')).toMatch(/^反思 · \S/);
  expect(await metaOf(page, '外部智能体记下：仓库用 pnpm')).toMatch(/^智能体 · \S/);
  await page.locator('[data-project-side-panel="memory"]').screenshot({ path: info.outputPath('private-project-memory-authors-zh.png') });

  // On disk: each entry file records its author.
  const files = await orkas.electronApp!.evaluate(async (_electron, input) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    const path = require('node:path'), fs = require('node:fs');
    const uid = require(path.join(input.main, 'features/users.ts')).getActiveUserId();
    const dir = require(path.join(input.main, 'paths.ts')).projectMemoryEntriesDir(uid, input.pid);
    return fs.readdirSync(dir).filter((name: string) => name.endsWith('.md'))
      .map((name: string) => fs.readFileSync(path.join(dir, name), 'utf8'));
  }, { main: MAIN, pid });
  const authorOf = (text: string) => files.find((file: string) => file.includes(text))?.match(/^author: (\w+)$/m)?.[1];
  expect(authorOf('用户手写：周五前交付素材')).toBe('user');
  expect(authorOf('指挥官记下：客户只接受 PDF')).toBe('commander');
  expect(authorOf('反思记下：周报先写结论')).toBe('reflection');
  expect(authorOf('外部智能体记下：仓库用 pnpm')).toBe('agent');

  // After a restart the page reads the same authors back from disk.
  const relaunched = await orkas.relaunch();
  await relaunched.evaluate(async () => { await (window as any).setLang('zh'); });
  await openProjectMemory(relaunched, pid);
  await expect.poll(() => metaOf(relaunched, '指挥官记下：客户只接受 PDF')).toMatch(/^指挥官 · \S/);
  expect(await metaOf(relaunched, '用户手写：周五前交付素材')).toMatch(/^你 · \S/);
});
