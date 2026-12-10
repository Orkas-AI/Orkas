import type { OrkasTestApp } from './orkas';

/** Let every task-browser page reach the screen before a case closes the
 * browser. Closing a visible tab within ~30 ms of a document commit makes
 * Chromium log a released shared image ("non-existent mailbox"), which the
 * strict Electron log gate rightly fails. Measured 2026-11-28 on the
 * same-URL reload case: 12/48 runs with no wait (before and after that day's
 * browser changes), 2/72 after two frames, 0/96 with two frames and 250 ms.
 * Plain Electron with the same steps did not reproduce it. */
export async function settleTaskBrowserPages(app: OrkasTestApp): Promise<void> {
  await app.electronApp!.evaluate(async ({ BrowserWindow, WebContentsView }) => {
    const views = BrowserWindow.getAllWindows().flatMap(win => win.contentView.children)
      .filter(child => child instanceof WebContentsView) as Array<InstanceType<typeof WebContentsView>>;
    await Promise.all(views.map(view => (view.webContents.isDestroyed() ? null : Promise.race([
      view.webContents.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))'),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ]).catch(() => null))));
    await new Promise(resolve => setTimeout(resolve, 250));
  });
}
