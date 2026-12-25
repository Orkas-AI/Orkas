import { expect, test, OrkasTestApp, openSidebarEntry } from './fixtures/orkas';

for (const commander of [false, true]) {
  test(`removes the selected multiline memory and preserves a display lookalike (commander=${commander})`, async ({}, info) => {
    const app = new OrkasTestApp(info, { configuredModel: false });
    try {
      await app.launch();
      const created = commander ? null : await app.invoke<any>('agents.create', { name: 'MemorySelector' });
      const agentId = commander ? 'commander' : created.agent.agent_id;
      const target = { target: 'agent', agentId };
      const raw = 'First line\n  Second line';
      const lookalike = 'First line Second line';
      const sibling = 'Unrelated memory survives';
      for (const content of [raw, lookalike, sibling]) {
        const added = await app.invoke<any>('memory.add', { ...target, content });
        expect(added.ok).toBe(true);
      }
      const list = async () => (await app.invoke<any>('memory.list', target)).entries;
      expect(await list()).toEqual([raw, lookalike, sibling]);
      const page = app.page!;
      await openSidebarEntry(page, '#agents-btn');
      await page.evaluate(async id => { await (window as any).openAgentDetail(id); }, agentId);
      await page.locator('#agent-edit-btn').click();
      const remove = page.locator('#agents-detail-memory [data-agent-memory-remove]').first();
      await expect(remove).toBeVisible();
      await page.screenshot({ path: info.outputPath('memory-before-remove.png') });
      await remove.click();
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
      expect(await list()).toEqual([raw, lookalike, sibling]);
      await remove.click();
      await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect.poll(list).toEqual([lookalike, sibling]);
      await app.relaunch();
      expect(await list()).toEqual([lookalike, sibling]);
    } finally {
      await app.dispose();
    }
  });
}
