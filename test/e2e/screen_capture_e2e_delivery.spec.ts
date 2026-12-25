import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { expect, OrkasTestApp, test } from './fixtures/orkas';

for (const scope of ['chat', 'private project']) {
  test(`a panel stop returns one playable recording without another turn (${scope})`, async ({}, info) => {
    test.setTimeout(100_000);
    const app = new OrkasTestApp(info, {
      modelStub: true, cliStub: true, seedLanguage: 'zh',
      nativeWindowVisible: true, setDefaultViewport: false,
    });
    try {
      await app.launch();
      const projectId = scope === 'private project'
        ? (await app.invoke<{ project: { project_id: string } }>('projects.create', { name: '录屏项目' })).project.project_id
        : undefined;
      const create = async (title: string, projectId?: string) => (await app.invoke<{ conversation: { conversation_id: string } }>(
        'conversations.create', { title, projectId })).conversation.conversation_id;
      const source = await create('录屏测试', projectId);
      const other = await create('其他对话');
      const page = await app.relaunch();
      page.setDefaultTimeout(10000);
      const electron = app.electronApp!;
      const sourceRoot = path.resolve(__dirname, '../../src/main');
      const select = async (cid: string) => {
        // Project conversations are not in the unfiled sidebar list.
        await page.evaluate(id => (window as any).setView('conversation', id), cid);
        await expect(page.locator('#chat-header-title')).toContainText(cid === source ? '录屏测试' : '其他对话');
      };
      const rows = (cid: string) => {
        const project = cid === source && projectId ? ['projects', projectId] : [];
        const file = path.join(app.workspaceRoot, 'account-e2e', 'cloud', ...project, 'chats', cid + '.jsonl');
        return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
      };
      await select(source);
      const replies = page.locator('#chat-history .chat-message.assistant');
      for (const agentId of ['', '79df9cc89f5f']) {
        const panelOpening = electron.waitForEvent('window');
        const started = electron.evaluate(async (_electron, { cid, sourceRoot, agentId }) => {
          const req = (process as any).mainModule.require.bind((process as any).mainModule);
          const userId = req(sourceRoot + '/features/users.ts').getActiveUserId();
          if (userId !== 'account-e2e') throw new Error('test profile required');
          const tool = req(sourceRoot + '/model/core-agent/screen-capture-tool.ts').createScreenCaptureTool({
            userId, cid, kind: agentId ? 'gmember' : 'gconv', agentId,
          });
          return JSON.parse((await tool.execute({ op: 'start_recording' }, { state: {} })).content);
        }, { cid: source, sourceRoot, agentId });
        const panel = await panelOpening;
        await panel.waitForURL('**/screen-capture.html');
        await panel.evaluate(() => {
          const start = MediaRecorder.prototype.start;
          MediaRecorder.prototype.start = function (timeslice) {
            const documentRoot = document.documentElement;
            documentRoot.dataset.recordedChunks = '0';
            this.addEventListener('dataavailable', ({ data }) => {
              if (data.size) documentRoot.dataset.recordedChunks = String(Number(documentRoot.dataset.recordedChunks) + 1);
            });
            return start.call(this, timeslice);
          };
        });
        const actions = panel.locator('#actions');
        await actions.getByText('Orkas 当前页面', { exact: true }).click();
        await actions.getByText('开始录制', { exact: true }).click();
        expect(await started).toMatchObject({ status: 'recording' });
        await page.locator('#sidebar-search-btn').click();
        await page.keyboard.press('Escape');
        if (agentId) await select(other);
        // Give the real window capturer frames from the otherwise static chat fixture.
        const animation = await page.locator('#chat-header-title').evaluateHandle(title => title.animate(
          [{ backgroundColor: '#e0f2fe' }, { backgroundColor: '#fae8ff' }], { duration: 400, direction: 'alternate', iterations: Infinity },
        ));
        try {
          await expect.poll(async () => Number(await panel.locator('html').getAttribute('data-recorded-chunks')))
            .toBeGreaterThanOrEqual(2);
        } finally {
          await animation.evaluate(active => active.cancel());
          await animation.dispose();
        }
        await actions.getByText('停止并保存', { exact: true }).click();
        const count = agentId ? 2 : 1;
        await expect.poll(async () => {
          const persisted = rows(source).length;
          if (persisted === count) return persisted;
          const receipt = await electron.evaluate(async (_electron, input) => {
            const require = (process as any).mainModule.require;
            const { status, error } = await require(input.sourceRoot + '/features/screen_capture.ts').captureWindow({
              userId: 'account-e2e', cid: input.cid, actor: input.actor, op: 'status',
            });
            return { status, error };
          }, { sourceRoot, cid: source, actor: agentId ? 'video' : 'commander' });
          return { persisted, ...receipt };
        }, { timeout: 20000 }).toBe(count);
        const row = rows(source)[count - 1];
        expect(row.from).toBe(agentId || 'commander');
        expect(row.to).toEqual(['user']);
        expect(row.produced).toHaveLength(1);
        expect(row.text).toContain('chat-media://local/');
        if (agentId) {
          await expect(replies).toHaveCount(0);
          expect(rows(other)).toEqual([]);
          await select(source);
        }
        await expect(replies).toHaveCount(count);
        const reply = replies.last();
        await expect(reply.getByRole('button', { name: path.basename(row.produced[0]), exact: true })).toBeVisible();
        const video = reply.locator('video');
        await expect(video).toHaveCount(1);
        await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
        const src = await video.evaluate((v: HTMLVideoElement) => v.currentSrc);
        expect(decodeURIComponent(new URL(src).pathname).replace(/^\/(\w:)/, '$1')).toBe(row.produced[0].replaceAll('\\', '/'));
        await video.evaluate(async (v: HTMLVideoElement) => { v.muted = true; await v.play(); });
        await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0);
        await video.evaluate((v: HTMLVideoElement) => v.pause());
        await page.screenshot({ path: info.outputPath((agentId || 'commander') + '-saved.png') });
      }
      expect(rows(source)).toHaveLength(2);
      // Replay the original bad directory through the real persistence boundary
      // and verify the corrected player after a fresh history load.
      await select(other);
      const file = rows(source)[0].produced[0];
      const replyId = await electron.evaluate(async (_electron, { cid, sourceRoot, file }) => {
        const req = (process as any).mainModule.require.bind((process as any).mainModule);
        const path = req('node:path');
        const { chatMediaLocalUrl } = req(sourceRoot + '/util/chat-media-url.ts');
        const missing = path.join(path.dirname(path.dirname(file)), path.basename(file));
        const { enqueue } = req(sourceRoot + '/features/group_chat/bus.ts');
        return (await enqueue({
          uid: 'account-e2e', cid, fromActorId: 'commander', forceTo: ['user'],
          text: '[下载录屏](' + chatMediaLocalUrl(missing) + ')', produced: [file],
        })).id;
      }, { cid: source, sourceRoot, file });
      await select(source);
      await expect(replies).toHaveCount(3);
      const repaired = page.locator(`#chat-history [data-msg-id="${replyId}"] video`);
      await expect.poll(() => repaired.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
      expect(await repaired.evaluate((v: HTMLVideoElement) => v.currentSrc)).toEqual(
        await replies.first().locator('video').evaluate((v: HTMLVideoElement) => v.currentSrc),
      );
    } finally {
      await app.dispose();
    }
  });
}
