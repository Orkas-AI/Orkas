import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

const runtime = vi.hoisted(() => ({ windows: [] as any[], hook: null as any, nextId: 0, unsubscribe: vi.fn(), bus: null as any }));
const region = vi.hoisted(() => ({ validate: vi.fn(), open: vi.fn(), reference: vi.fn(), imagePath:vi.fn() }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Contents extends EventEmitter {
    id = ++runtime.nextId;
    send = vi.fn();
    setWindowOpenHandler = vi.fn();
    setZoomFactor = vi.fn();
    isDestroyed = () => false;
  }
  class Window extends EventEmitter {
    id = ++runtime.nextId;
    webContents = new Contents();
    dead = false;
    visible = false;
    show = vi.fn(() => { this.visible = true; });
    hide = vi.fn(() => { this.visible = false; });
    focus = vi.fn(); restore = vi.fn();
    isMinimized = () => false;
    isFocusable = () => this.options.focusable !== false;
    isDestroyed = () => this.dead;
    getBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
    getSize = () => [this.options.width, this.options.height];
    getContentSize = () => [1026, 723];
    setContentSize = vi.fn();
    loadFile = vi.fn(async () => {});
    destroy() { if (!this.dead) { this.dead = true; this.webContents.emit('destroyed'); this.emit('closed'); } }
    constructor(public options: any) { super(); runtime.windows.push(this); }
    static fromWebContents(sender: any) { return runtime.windows.find(w => w.webContents === sender && !w.dead); }
  }
  return { BrowserWindow: Window, shell: { openExternal: vi.fn() }, screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) } };
});
vi.mock('../../../src/main/features/user-switch-hooks', () => ({ registerUserSwitchHook: (_name: string, fn: any) => { runtime.hook = fn; } }));
vi.mock('../../../src/main/features/group_chat', () => ({ subscribeBus: (_uid: string, _cid: string, callback: any) => { runtime.bus = callback; return runtime.unsubscribe; } }));
vi.mock('../../../src/main/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../../src/main/features/group_chat/region-question-source', () => ({
  validateRegionSourceConversation: region.validate, openRegionSource: region.open, sourceForRegionReferencePreview: region.reference,
}));

vi.mock('../../../src/main/features/group_chat/region-question-preview',()=>({previewImageSourcePath:region.imagePath}));

import { BrowserWindow } from 'electron';
import { PREVIEW_TOOLBAR_HEIGHT, openPreview, initializePreview, closePreview, setPreviewDirty, requestPreviewOwner, resolvePreviewOwner, isPreviewContents, readyPreview, replacePreview } from '../../../src/main/features/preview_windows';
import { notifySavedAppReplaced } from '../../../src/main/features/saved-app-replacements';
import { chatMediaLocalUrl } from '../../../src/main/util/chat-media-url';
import { RegionStateError } from '../../../src/main/features/group_chat/region-question-state';

const regionSource = { conversationId: 'original', fileId: 'file-a', contentHash: '1'.repeat(64),
  layoutHash: '2'.repeat(64), format: 'pdf', rendererVersion: 'region-raster-v1' };

beforeEach(() => {
  for (const win of runtime.windows) win.destroy();
  runtime.windows.length = 0;
  runtime.unsubscribe.mockClear();
  region.validate.mockReset().mockResolvedValue(undefined);
  region.open.mockReset().mockResolvedValue(regionSource);
  region.reference.mockReset();
  region.imagePath.mockReset().mockResolvedValue(path.resolve('fixture','source.png'));
});

describe('independent preview ownership and lifecycle', () => {
  it('does not accept a video submission from a detached PC preview', async () => {
    const main = new BrowserWindow({});
    const page = { kind: 'file', path: path.resolve('fixture/storyboard.html'),
      title: 'storyboard.html', options: { cid: 'original' } };
    await openPreview('user-a', main.webContents, page);
    const child = runtime.windows.at(-1);
    initializePreview('user-a', child.webContents);
    await expect(requestPreviewOwner('user-a', child.webContents, { kind: 'video-submit' }))
      .rejects.toThrow('Invalid preview action');
  });

  it.each([
    { name: 'a matching native window', windowSize: { width: 1040, height: 760 }, preserve: process.platform === 'win32' },
    { name: 'a previous capture without a window size', windowSize: undefined, preserve: false },
    { name: 'a different window size', windowSize: { width: 1039, height: 760 }, preserve: false },
  ])('restores a region viewport with $name', async ({ windowSize, preserve }) => {
    const main = new BrowserWindow({});
    const viewport = { width: 1026, height: 723, zoom: 1, ...(windowSize ? { windowSize } : {}) };
    await openPreview('user-a', main.webContents, { kind: 'file', path: path.resolve('fixture', 'source.csv'),
      title: 'Source', options: { cid: 'original', regionReference: { cid: 'original', batchId: 'batch-a', regionId: 'region-a', viewport } } });
    const preview = runtime.windows.at(-1);
    expect(preview.webContents.setZoomFactor).toHaveBeenCalledWith(1);
    if (preserve) expect(preview.setContentSize).not.toHaveBeenCalled();
    else expect(preview.setContentSize).toHaveBeenCalledWith(1026, 723);
  });
  it.each([1, 1.5])('gives a web page its saved area back below the toolbar row at zoom %s', async zoom => {
    const css = readFileSync(path.resolve(__dirname, '../../../src/renderer/preview.css'), 'utf8');
    expect(css).toMatch(new RegExp(`\\.has-docked-actions \\.chat-file-viewer-header,[^}]*min-height: ${PREVIEW_TOOLBAR_HEIGHT}px;`));
    const main = new BrowserWindow({});
    // The outer size still matches a window captured before the row existed.
    const viewport = { width: 1026, height: 723, zoom, windowSize: { width: 1040, height: 760 } };
    await openPreview('user-a', main.webContents, { kind: 'file', path: path.resolve('fixture', 'source.html'),
      title: 'Source', options: { cid: 'original', regionReference: { cid: 'original', batchId: 'batch-a', regionId: 'region-a', viewport } } });
    expect(runtime.windows.at(-1).setContentSize).toHaveBeenCalledWith(1026, 723 + PREVIEW_TOOLBAR_HEIGHT * zoom);
  });
  it.each(['source_unavailable', 'permission_denied'])('returns a typed region %s rejection without dispatching to another owner', async code => {
    const main = new BrowserWindow({});
    await openPreview('user-a', main.webContents, { kind: 'file', path: path.resolve('fixture', 'source.pdf'), title: 'Source', options: { cid: 'original' } });
    const child = runtime.windows.at(-1);
    if (code === 'source_unavailable') region.validate.mockRejectedValueOnce(new RegionStateError(code));
    else region.open.mockRejectedValueOnce(new RegionStateError(code));
    const payload = code === 'source_unavailable' ? { kind: 'region-source' }
      : { kind: 'region-submit', regionSource, revision: 1 };
    await expect(requestPreviewOwner('user-a', child.webContents, payload)).resolves.toEqual({ ok: false, code });
    expect(main.webContents.send).not.toHaveBeenCalledWith('preview-windows:owner-request', expect.anything());
  });
  it('rejects a changed region binding before creating an owner request', async () => {
    const main = new BrowserWindow({});
    await openPreview('user-a', main.webContents, { kind: 'file', path: path.resolve('fixture', 'source.pdf'), title: 'Source', options: { cid: 'original' } });
    const child = runtime.windows.at(-1);
    await expect(requestPreviewOwner('user-a', child.webContents, { kind: 'region-submit', revision: 1,
      regionSource: { ...regionSource, contentHash: '3'.repeat(64) } })).resolves.toEqual({ ok: false, code: 'source_changed' });
    expect(main.webContents.send).not.toHaveBeenCalledWith('preview-windows:owner-request', expect.anything());
  });
  it('does not disguise an unexpected region I/O failure as an ordinary policy rejection', async () => {
    const main = new BrowserWindow({});
    await openPreview('user-a', main.webContents, { kind: 'file', path: path.resolve('fixture', 'source.pdf'), title: 'Source', options: { cid: 'original' } });
    region.open.mockRejectedValueOnce(new Error('Unexpected fixture I/O failure'));
    await expect(requestPreviewOwner('user-a', runtime.windows.at(-1).webContents,
      { kind: 'region-submit', revision: 1, regionSource })).rejects.toThrow('Unexpected fixture I/O failure');
    expect(main.webContents.send).not.toHaveBeenCalledWith('preview-windows:owner-request', expect.anything());
  });
  it('ignores nested Markdown navigation and a link superseded by a new file selection', async () => {
    const main = new BrowserWindow({});
    const html = { kind: 'file', path: path.resolve('fixture', 'source.html'), title: 'HTML', options: {} };
    const markdown = chatMediaLocalUrl(path.resolve('fixture', 'guide.markdown'));
    let authorize!: (allowed: boolean) => void;
    const allowLink = vi.fn(() => new Promise<boolean>(resolve => { authorize = resolve; }));
    await openPreview('user-a', main.webContents, html, allowLink);
    const child = runtime.windows.at(-1);
    child.webContents.mainFrame = { url: 'file:///renderer/preview.html' };
    const frame = { url: chatMediaLocalUrl(html.path), parent: child.webContents.mainFrame };
    const nested = { url: chatMediaLocalUrl(path.resolve('fixture', 'nested.html')), parent: frame };
    const navigate = (frame: object) => {
      const preventDefault = vi.fn();
      child.webContents.emit('will-frame-navigate', { url: markdown, isMainFrame: false, frame, initiator: frame, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    };
    readyPreview('user-a', child.webContents);
    navigate(nested);
    expect(allowLink).not.toHaveBeenCalled();
    navigate(frame);
    expect(allowLink).toHaveBeenCalledOnce();

    const selected = { kind: 'file', path: path.resolve('fixture', 'selected.txt'), title: 'Selected file', options: {} };
    await openPreview('user-a', main.webContents, selected);
    authorize(true);
    expect(await replacePreview('user-a', child.webContents, true)).toEqual({ source: selected });
    readyPreview('user-a', child.webContents);
    expect(await replacePreview('user-a', child.webContents, true)).toBeUndefined();
    expect(initializePreview('user-a', child.webContents).source).toEqual(selected);
  });

  it.each([
    { kind: 'file', path: '/fixture/report.md', title: 'Report' },
    { kind: 'video', src: 'chat-media://local/fixture/clip.webm', title: 'Clip' },
  ])('refreshes a changed $kind in the original native window', async source => {
    const main = new BrowserWindow({});
    const first = { ...source, options: { fileRevision: 'initial' } };
    const revised = { ...source, options: { fileRevision: 'replaced' } };
    const { windowId } = await openPreview('user-a', main.webContents, first);
    const child = runtime.windows.at(-1);
    readyPreview('user-a', child.webContents);
    await openPreview('user-a', main.webContents, first);
    expect(child.webContents.send).not.toHaveBeenCalledWith('preview-windows:replace-request', {});
    expect(await openPreview('user-a', main.webContents, revised)).toEqual({ windowId });
    expect(child.webContents.send).toHaveBeenCalledWith('preview-windows:replace-request', {});
    expect(await replacePreview('user-a', child.webContents, true)).toEqual({ source: revised });
    expect(child.loadFile).toHaveBeenCalledOnce();
  });

  it('shows another part of the same film in its window, and leaves the part it already shows', async () => {
    const main = new BrowserWindow({});
    const shot = (startTime: number, endTime: number) => ({
      kind: 'video', src: 'chat-media://local/fixture/film.mp4', title: 'Film', options: { startTime, endTime },
    });
    const { windowId } = await openPreview('user-a', main.webContents, shot(0, 2));
    const child = runtime.windows.at(-1);
    readyPreview('user-a', child.webContents);
    await openPreview('user-a', main.webContents, shot(0, 2));
    expect(child.webContents.send).not.toHaveBeenCalledWith('preview-windows:replace-request', {});
    expect(await openPreview('user-a', main.webContents, shot(2, 5))).toEqual({ windowId });
    expect(child.webContents.send).toHaveBeenCalledWith('preview-windows:replace-request', {});
    expect(await replacePreview('user-a', child.webContents, true)).toEqual({ source: shot(2, 5) });
  });

  it('keeps the video window visible without reloading or raising stale content, including rapid selections', async () => {
    const main = new BrowserWindow({});
    const video = (name: string) => ({ kind: 'video', src: `chat-media://local/${name}.mp4`, title: name, options: {} });
    await openPreview('user-a', main.webContents, video('first'));
    const child = runtime.windows.at(-1);
    readyPreview('user-a', child.webContents);
    child.show.mockClear(); child.focus.mockClear();
    await openPreview('user-a', main.webContents, video('second'));
    expect(child.visible).toBe(true);
    expect(child.show).not.toHaveBeenCalled();
    expect(child.focus).not.toHaveBeenCalled();
    expect(await replacePreview('user-a', child.webContents, true)).toEqual({ source: video('second') });
    await openPreview('user-a', main.webContents, video('last'));
    readyPreview('user-a', child.webContents);
    expect(child.visible).toBe(true);
    expect(child.show).not.toHaveBeenCalled();
    expect(await replacePreview('user-a', child.webContents, true)).toEqual({ source: video('last') });
    expect(initializePreview('user-a', child.webContents).source).toEqual(video('last'));
    expect(child.loadFile).toHaveBeenCalledTimes(1);
    expect(child.hide).not.toHaveBeenCalled();
    readyPreview('user-a', child.webContents);
    expect(child.visible).toBe(true);
    expect(child.focus).toHaveBeenCalledOnce();
    expect(runtime.windows).toHaveLength(2);
  });

  it('switches files and images in place, releases the previous gallery, and preserves a selection received while loading', async () => {
    const main = new BrowserWindow({});
    const image = (cid: string) => ({ kind: 'image', src: `chat-media://local/${cid}.png`, title: cid, options: { cid },
      gallery: { cid, index: 0, nextCursor: null, items: [{ key: cid, src: cid, alt: cid }] } });
    await openPreview('user-a', main.webContents, image('first'));
    const child = runtime.windows.at(-1);
    initializePreview('user-a', child.webContents); readyPreview('user-a', child.webContents);
    const pending = requestPreviewOwner('user-a', child.webContents, { kind: 'gallery' });
    const file = { kind: 'file', path: '/fixture/note.txt', title: 'Note', options: {} };
    await openPreview('user-a', main.webContents, file);
    expect(await replacePreview('user-a', child.webContents, true)).toEqual({ source: file });
    expect(await pending).toEqual({ ok: false });
    expect(runtime.unsubscribe).toHaveBeenCalledOnce();
    await openPreview('user-a', main.webContents, image('latest'));
    // A duplicate acknowledgement must not consume the pending selection.
    await replacePreview('user-a', child.webContents, true);
    readyPreview('user-a', child.webContents);
    expect(await replacePreview('user-a', child.webContents, true)).toEqual({ source: image('latest') });
    child.webContents.send.mockClear();
    runtime.bus({ type: 'message' });
    expect(child.webContents.send).toHaveBeenCalledWith('preview-windows:gallery-refresh', {});
    readyPreview('user-a', child.webContents);
    expect(child.loadFile).toHaveBeenCalledTimes(1);
    expect(child.hide).not.toHaveBeenCalled();
  });

  it('restores the current preview if a pending selection is superseded by the current source', async () => {
    const main = new BrowserWindow({});
    const first = { kind: 'video', src: 'chat-media://local/first.mp4', title: 'First', options: {} };
    await openPreview('user-a', main.webContents, first);
    const child = runtime.windows.at(-1);
    readyPreview('user-a', child.webContents);
    await openPreview('user-a', main.webContents, { ...first, src: 'chat-media://local/second.mp4' });
    expect(child.visible).toBe(true);
    await openPreview('user-a', main.webContents, first);
    await replacePreview('user-a', child.webContents, true);
    expect(child.visible).toBe(true);
    expect(initializePreview('user-a', child.webContents).source).toEqual(first);
    expect(child.loadFile).toHaveBeenCalledTimes(1);
  });

  it('allows reopening after a replacement document fails to load instead of leaving a hidden window stuck', async () => {
    const main = new BrowserWindow({});
    const first = { kind: 'video', src: 'chat-media://local/first.mp4', title: 'First', options: {} };
    const next = { kind: 'artifact', cid: 'task', artifactId: 'result', title: 'App' };
    await openPreview('user-a', main.webContents, first);
    const child = runtime.windows.at(-1);
    readyPreview('user-a', child.webContents);
    await openPreview('user-a', main.webContents, next);
    child.loadFile.mockRejectedValueOnce(new Error('Fixture document load failure'));
    await expect(replacePreview('user-a', child.webContents, true)).rejects.toThrow('Fixture document load failure');
    expect(child.dead).toBe(true);
    await openPreview('user-a', main.webContents, next);
    const reopened = runtime.windows.at(-1);
    expect(reopened).not.toBe(child);
    expect(reopened.visible).toBe(true);
    expect(initializePreview('user-a', reopened.webContents).source).toEqual(next);
  });

  it('keeps unsaved edits and their confirmation visible until replacement is accepted', async () => {
    const main = new BrowserWindow({});
    const file = { kind: 'file', path: '/fixture/note.md', title: 'Note', options: {} };
    const video = { kind: 'video', src: 'chat-media://local/next.mp4', title: 'Next', options: {} };
    await openPreview('user-a', main.webContents, file);
    const child = runtime.windows.at(-1);
    readyPreview('user-a', child.webContents);
    setPreviewDirty('user-a', child.webContents, true);
    await openPreview('user-a', main.webContents, video);
    expect(child.visible).toBe(true);
    await replacePreview('user-a', child.webContents, false);
    expect(child.visible).toBe(true);
    expect(initializePreview('user-a', child.webContents).source).toEqual(file);
    await openPreview('user-a', main.webContents, video);
    await replacePreview('user-a', child.webContents, true);
    expect(child.visible).toBe(true);
    expect(child.loadFile).toHaveBeenCalledTimes(1);
    readyPreview('user-a', child.webContents);
    expect(child.visible).toBe(true);
  });

  it('refreshes an open artifact in the same native window only for a newer revision of that app', async () => {
    const main = new BrowserWindow({});
    const source = { kind: 'artifact', cid: 'task', artifactId: 'one', title: 'Draft' };
    await openPreview('user-a', main.webContents, source);
    const child = runtime.windows.at(-1);
    initializePreview('user-a', child.webContents); readyPreview('user-a', child.webContents);
    expect(runtime.bus).toBeTypeOf('function');
    runtime.bus({ type: 'artifact_created', artifact: { id: 'other', revision: 2 } });
    expect(child.webContents.send).not.toHaveBeenCalled();
    runtime.bus({ type: 'artifact_created', artifact: { id: 'one', title: 'Corrected', revision: 2 } });
    expect(child.webContents.send).toHaveBeenCalledWith('preview-windows:replace-request', {});
    await replacePreview('user-a', child.webContents, true);
    expect(runtime.windows).toHaveLength(2);
    expect(initializePreview('user-a', child.webContents).source).toEqual({ ...source, title: 'Corrected' });
    readyPreview('user-a', child.webContents);
    child.webContents.send.mockClear();
    runtime.bus({ type: 'artifact_created', artifact: { id: 'one', title: 'Old', revision: 1 } });
    runtime.bus({ type: 'artifact_created', artifact: { id: 'one', title: 'Corrected', revision: 2 } });
    expect(child.webContents.send).not.toHaveBeenCalled();
  });
  it.each([false, true])('inherits owner focusability across every preview kind, including reopening minimized windows: %s', async (focusable) => {
    const sources = [
      { kind: 'app', appId: 'a', title: 'App' },
      { kind: 'file', path: '/fixture/note.md', title: 'Note', options: {} },
      { kind: 'image', src: 'chat-media://local/a.png', title: 'Image', options: {} },
      { kind: 'video', src: 'chat-media://local/a.mp4', title: 'Video', options: {} },
      { kind: 'artifact', cid: 'task', artifactId: 'result', title: 'Result' },
    ];
    for (const source of sources) {
      const main = new BrowserWindow({ focusable });
      const result = await openPreview('user-a', main.webContents, source);
      const child = runtime.windows.at(-1);
      expect(child.options.show).toBe(false);
      expect(child.options.icon).toBe(path.resolve(__dirname, '../../../src/resources/icons/icon.png'));
      expect(child.isFocusable()).toBe(focusable);
      expect(child.show).toHaveBeenCalledTimes(focusable ? 1 : 0);
      expect(child.focus).toHaveBeenCalledTimes(focusable ? 1 : 0);
      if (!focusable) expect(child.options.webPreferences.backgroundThrottling).toBe(false);
      readyPreview('user-a', child.webContents);
      child.isMinimized = () => true;
      expect(await openPreview('user-a', main.webContents, source)).toEqual({ ...result, ...(source.kind === 'app' ? { reused: true } : {}) });
      // Images refresh their gallery even when reopening the same selection.
      if (source.kind === 'image') {
        await replacePreview('user-a', child.webContents, true);
        readyPreview('user-a', child.webContents);
      }
      expect(child.restore).toHaveBeenCalledTimes(focusable ? 1 : 0);
      expect(child.show).toHaveBeenCalledTimes(focusable ? 2 : 0);
      expect(child.focus).toHaveBeenCalledTimes(focusable ? 2 : 0);
      expect(initializePreview('user-a', child.webContents).source).toEqual(source);
      main.destroy();
      expect(child.dead).toBe(true);
    }
  });

  it('shares one task preview across sources, preserves cancelled edits and keeps the latest click during loading', async () => {
    const main = new BrowserWindow({});
    const file = { kind: 'file', path: '/fixture/note.md', title: 'Note', options: { cid: 'task-a' } };
    const initial = await openPreview('user-a', main.webContents, file);
    const child = runtime.windows[1];
    readyPreview('user-a', child.webContents);
    setPreviewDirty('user-a', child.webContents, true);
    const image = { kind: 'image', src: 'chat-media://local/a.png', title: 'Image', options: { cid: 'task-b' } };
    expect(await openPreview('user-a', main.webContents, image)).toEqual(initial);
    await replacePreview('user-a', child.webContents, false);
    expect(initializePreview('user-a', child.webContents).source).toEqual(file);
    const close = { preventDefault: vi.fn() }; child.emit('close', close);
    expect(close.preventDefault).toHaveBeenCalledOnce();
    await openPreview('user-a', main.webContents, image);
    await replacePreview('user-a', child.webContents, true);
    expect(initializePreview('user-a', child.webContents).source).toEqual(image);
    await openPreview('user-a', main.webContents, { kind: 'video', src: 'chat-media://local/a.mp4', title: '', options: {} });
    const artifact = { kind: 'artifact', cid: 'task-c', artifactId: 'result', title: 'Result' };
    expect(await openPreview('user-a', main.webContents, artifact)).toEqual(initial);
    readyPreview('user-a', child.webContents);
    await replacePreview('user-a', child.webContents, true);
    expect(initializePreview('user-a', child.webContents).source).toEqual(artifact);
    expect(runtime.windows).toHaveLength(2);
  });

  it('reuses the same application without reloading and gives different applications separate isolated windows', async () => {
    const main = new BrowserWindow({});
    const a = await openPreview('user-a', main.webContents, { kind: 'app', appId: 'a', title: 'App A' });
    const again = await openPreview('user-a', main.webContents, { kind: 'app', appId: 'a', title: 'App A' });
    const b = await openPreview('user-a', main.webContents, { kind: 'app', appId: 'b', title: 'App B' });
    expect(again.windowId).toBe(a.windowId);
    expect(b.windowId).not.toBe(a.windowId);
    // Only the refocused window is reported as reused; the new window's first
    // document reports its open once, even if initialized twice.
    expect([a, again, b].map(value => (value as any).reused === true)).toEqual([false, true, false]);
    const child = runtime.windows[1];
    expect(child.loadFile).toHaveBeenCalledTimes(1);
    expect(child.options.webPreferences).toMatchObject({ contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true });
    expect(child.options).not.toHaveProperty('modal', true);
    main.destroy();
    expect(runtime.windows.every(w => w.dead)).toBe(true);
  });

  it('coalesces reopen requests for a replaced app and remembers a replacement during its reload', async () => {
    const main = new BrowserWindow({});
    const source = { kind: 'app', appId: 'notes', title: 'Notes' };
    const { windowId } = await openPreview('user-a', main.webContents, source);
    const child = runtime.windows.at(-1);
    initializePreview('user-a', child.webContents);
    readyPreview('user-a', child.webContents);

    notifySavedAppReplaced('user-b', source.appId);
    notifySavedAppReplaced('user-a', 'different-app');
    expect(await openPreview('user-a', main.webContents, source)).toEqual({ windowId, reused: true });
    expect(child.webContents.send).not.toHaveBeenCalled();

    notifySavedAppReplaced('user-a', source.appId);
    expect(child.webContents.send).not.toHaveBeenCalled();
    expect(await openPreview('user-a', main.webContents, source)).toEqual({ windowId });
    expect(await openPreview('user-a', main.webContents, source)).toEqual({ windowId });
    expect(child.webContents.send).toHaveBeenCalledExactlyOnceWith('preview-windows:replace-request', { appUpdated: true });
    await replacePreview('user-a', child.webContents, true);
    initializePreview('user-a', child.webContents);

    notifySavedAppReplaced('user-a', source.appId);
    await openPreview('user-a', main.webContents, source);
    expect(child.webContents.send).toHaveBeenCalledTimes(1);
    expect(child.visible).toBe(false);
    readyPreview('user-a', child.webContents);
    expect(child.webContents.send).toHaveBeenCalledTimes(2);
    expect(child.visible).toBe(true);
    expect(child.loadFile).toHaveBeenCalledTimes(2);
  });

  it('intercepts only dirty native closes and rejects another account or a child opening privileged previews', async () => {
    const main = new BrowserWindow({});
    await openPreview('user-a', main.webContents, { kind: 'file', path: '/fixture/note.md', title: 'Note', options: {} });
    const child = runtime.windows[1];
    initializePreview('user-a', child.webContents);
    const clean = { preventDefault: vi.fn() };
    child.emit('close', clean);
    expect(clean.preventDefault).not.toHaveBeenCalled();
    setPreviewDirty('user-a', child.webContents, true);
    const dirty = { preventDefault: vi.fn() };
    child.emit('close', dirty);
    expect(dirty.preventDefault).toHaveBeenCalledOnce();
    expect(child.webContents.send).toHaveBeenCalledWith('preview-windows:close-request', {});
    expect(() => closePreview('user-b', child.webContents)).toThrow();
    expect(child.dead).toBe(false);
    await expect(openPreview('user-a', child.webContents, { kind: 'app', appId: 'other', title: '' })).rejects.toThrow();
    closePreview('user-a', child.webContents);
    expect(child.dead).toBe(true);
    expect(isPreviewContents(child.webContents)).toBe(false);
  });

  it('opens more than sixteen apps and releases every window and owner listener on account switch', async () => {
    const main = new BrowserWindow({});
    const sources = Array.from({ length: 20 }, (_, index) => ({ kind: 'app', appId: `app-${index}`, title: `App ${index}` }));
    const opened = [];
    for (const source of sources) opened.push(await openPreview('user-a', main.webContents, source));
    expect(new Set(opened.map(value => value.windowId)).size).toBe(20);
    for (const [index, child] of runtime.windows.slice(1).entries()) {
      expect(initializePreview('user-a', child.webContents).source).toEqual(sources[index]);
      expect(child.dead).toBe(false);
    }
    expect(await openPreview('user-a', main.webContents, sources[0])).toEqual({...opened[0], reused: true});
    runtime.hook('user-a', 'user-b');
    expect(runtime.windows.slice(1).every(child => child.dead && !isPreviewContents(child.webContents))).toBe(true);
    expect(main.webContents.listenerCount('destroyed')).toBe(0);
    expect(main.webContents.listenerCount('did-start-navigation')).toBe(0);
    const fresh = await openPreview('user-b', main.webContents, sources[0]);
    expect(fresh.windowId).not.toBe(opened[0].windowId);
    expect(initializePreview('user-b', runtime.windows.at(-1).webContents).source).toEqual(sources[0]);
  });

  it('binds gallery pages to the original task, accepts only its owner response, and cancels requests on account switch', async () => {
    const main = new BrowserWindow({});
    const other = new BrowserWindow({});
    await openPreview('user-a', main.webContents, { kind: 'image', src: 'chat-media://local/a.png', title: '', options: { cid: 'original' },
      gallery: { cid: 'original', index: 0, nextCursor: 100, items: [{ key: 'a', src: 'chat-media://local/a.png', alt: 'A' }] } });
    const child = runtime.windows[2];
    initializePreview('user-a', child.webContents);
    const response = requestPreviewOwner('user-a', child.webContents, { kind: 'gallery', before: 100, cid: 'wrong-task' });
    const [, request] = (main.webContents.send as any).mock.calls.at(-1);
    expect(request.source).toEqual({ cid: 'original' });
    resolvePreviewOwner(other.webContents, { requestId: request.requestId, result: { ok: true, items: ['forged'] } });
    resolvePreviewOwner(main.webContents, { requestId: request.requestId, result: { ok: true, items: ['original'] } });
    expect(await response).toEqual({ ok: true, items: ['original'] });
    const interrupted = requestPreviewOwner('user-a', child.webContents, { kind: 'gallery', before: 10 });
    runtime.hook('user-a', 'user-b');
    expect(await interrupted).toEqual({ ok: false });
    expect(child.dead).toBe(true);
    expect(runtime.unsubscribe).toHaveBeenCalledOnce();
  });

  it.each([
    ['an HTML file', { kind: 'file', path: path.resolve('fixture', 'design', 'index.HTM'), title: 'index.HTM', options: { cid: 'design-task' } }],
    ['an artifact', { kind: 'artifact', cid: 'design-task', artifactId: 'draft', title: 'Draft' }],
  ])('hands only %s pinned to the preview to the main window and brings it forward only on success', async (_name, page) => {
    const main = new BrowserWindow({});
    const other = new BrowserWindow({});
    await openPreview('user-a', main.webContents, page);
    const child = runtime.windows.at(-1);
    initializePreview('user-a', child.webContents);
    const failed = requestPreviewOwner('user-a', child.webContents, {
      kind: 'open-browser', cid: 'other-task', artifactId: 'other', path: '/elsewhere/other.html',
    });
    const [, request] = (main.webContents.send as any).mock.calls.at(-1);
    expect(request).toMatchObject({ kind: 'open-browser', source: page });
    resolvePreviewOwner(main.webContents, { requestId: request.requestId, result: { ok: false } });
    expect(await failed).toEqual({ ok: false });
    expect(main.focus).not.toHaveBeenCalled();

    const opened = requestPreviewOwner('user-a', child.webContents, { kind: 'open-browser' });
    const [, second] = (main.webContents.send as any).mock.calls.at(-1);
    resolvePreviewOwner(other.webContents, { requestId: second.requestId, result: { ok: true } });
    expect(main.focus).not.toHaveBeenCalled();
    resolvePreviewOwner(main.webContents, { requestId: second.requestId, result: { ok: true } });
    expect(await opened).toEqual({ ok: true });
    expect(main.show).toHaveBeenCalled();
    expect(main.focus).toHaveBeenCalledOnce();
    expect(other.focus).not.toHaveBeenCalled();
    // The preview stays open beside it.
    expect(child.dead).toBe(false);
  });

  it.each([
    ['for a saved app', { kind: 'app', appId: 'saved-app', title: 'index.html' }],
    ['without a task', { kind: 'file', path: '/fixture/site/index.html', title: 'index.html', options: { projectId: 'project-a' } }],
    ['that is not HTML', { kind: 'file', path: '/fixture/site/notes.md', title: 'notes.md', options: { cid: 'design-task' } }],
    ['that looks like HTML only by name', { kind: 'file', path: '/fixture/site/index.html.txt', title: 'index.html.txt', options: { cid: 'design-task' } }],
    ['that is an image', { kind: 'image', src: 'chat-media://local/fixture/a.png', title: 'a.png', options: { cid: 'design-task' } }],
  ])('refuses to move a preview %s to the browser', async (_name, source) => {
    const main = new BrowserWindow({});
    await openPreview('user-a', main.webContents, source);
    const child = runtime.windows.at(-1);
    initializePreview('user-a', child.webContents);
    const sent = (main.webContents.send as any).mock.calls.length;
    await expect(requestPreviewOwner('user-a', child.webContents, { kind: 'open-browser' })).rejects.toThrow('Browser is unavailable.');
    expect((main.webContents.send as any).mock.calls.length).toBe(sent);
  });
});

it.each(['file', 'image'] as const)('submits a new draft from the saved %s version opened by a history reference', async kind => {
  const main = new BrowserWindow({});
  const file = path.resolve('fixture', kind === 'image' ? 'saved.png' : 'saved.xlsx');
  const reference = { cid: 'original', batchId: 'batch-a', regionId: 'first' };
  const source = { ...regionSource, format: 'preview' };
  region.reference.mockResolvedValueOnce(source);
  const options = { cid: 'original', absPath: file, regionReference: reference };
  region.imagePath.mockResolvedValue(file);
  await openPreview('user-a', main.webContents, kind === 'image'
    ? { kind, src: chatMediaLocalUrl(file), title: 'Saved image', options, gallery: null }
    : { kind, path: file, title: 'Saved document', options });
  const child = runtime.windows.at(-1);
  const result = requestPreviewOwner('user-a', child.webContents, { kind: 'region-submit', regionSource: source, revision: 2 });
  await vi.waitFor(() => expect(main.webContents.send).toHaveBeenCalledWith(
    'preview-windows:owner-request', expect.objectContaining({ kind: 'region-submit', regionSource: source, revision: 2 }),
  ));
  expect(region.reference).toHaveBeenCalledWith('user-a', 'original', file, reference);
  expect(region.open).not.toHaveBeenCalled();
  const [, request] = vi.mocked(main.webContents.send).mock.calls.find(([channel]) => channel === 'preview-windows:owner-request')!;
  resolvePreviewOwner(main.webContents, { requestId: request.requestId, result: { ok: true } });
  await expect(result).resolves.toEqual({ ok: true });
});

it('returns image region submissions to their source task even without an image gallery', async () => {
  const main=new BrowserWindow({});
  const image=path.resolve('fixture','source.png');
  const native={...regionSource,format:'preview'};region.open.mockResolvedValue(native);
  await openPreview('user-a',main.webContents,{kind:'image',src:chatMediaLocalUrl(image),title:'Image',options:{cid:'original',absPath:image},gallery:null});
  const child=runtime.windows.at(-1);
  const pending=requestPreviewOwner('user-a',child.webContents,{kind:'region-submit',regionSource:native,revision:2});
  await vi.waitFor(()=>expect(main.webContents.send).toHaveBeenCalledWith('preview-windows:owner-request',expect.objectContaining({kind:'region-submit',source:expect.objectContaining({kind:'image',options:expect.objectContaining({cid:'original'})}),regionSource:native,revision:2})));
  expect(region.open).toHaveBeenCalledWith('user-a','original',image);
  expect(region.imagePath).toHaveBeenCalledWith('user-a',child.webContents,'original');
  const call=main.webContents.send.mock.calls.find((c:any)=>c[0]==='preview-windows:owner-request')[1];
  resolvePreviewOwner(main.webContents,{requestId:call.requestId,result:{ok:true}});
  await expect(pending).resolves.toEqual({ok:true});
});

it('does not refocus a stale reference when another region in the same file is requested', async () => {
  const main=new BrowserWindow({});
  const first={kind:'file',path:path.resolve('fixture','source.md'),title:'Source',options:{cid:'original',regionReference:{cid:'original',batchId:'batch-a',regionId:'first'}}};
  await openPreview('user-a',main.webContents,first);const child=runtime.windows.at(-1);readyPreview('user-a',child.webContents);
  const second={...first,options:{...first.options,regionReference:{...first.options.regionReference,regionId:'second'}}};
  await openPreview('user-a',main.webContents,second);
  expect(child.webContents.send).toHaveBeenCalledWith('preview-windows:replace-request',{});
  expect(await replacePreview('user-a',child.webContents,true)).toEqual({source:second});
});
