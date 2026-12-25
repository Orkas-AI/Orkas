import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  nativeImage,
  BrowserWindow,
  desktopCapturer,
  dialog,
  session,
  shell,
  systemPreferences,
  type DesktopCapturerSource,
  type WebFrameMain,
} from 'electron';
import { getCurrentLang, t } from '../i18n';
import { appConversationOwner, SRC_ROOT } from '../paths';
import { hardenedWebPreferences } from '../util/window-security';
import { bundledFfmpegPaths } from '../util/bundled-runtime';
import { isPathAllowed } from '../util/path-sandbox';
import { reconcileVisibleWindow } from '../util/window-presentation';
import { readProducedFileVersion } from '../model/core-agent/task-file-ownership';
import type { GroupMessage } from './group_chat/visibility';
import { getActiveUserId } from './users';
import { registerUserSwitchHook } from './user-switch-hooks';
import { workspaceAccessError } from './user_workspace';
import { interruptible, pendingCapture, withWindowAccess, type CaptureRequest } from './screen_capture_access';
import { captureWindow, type CaptureInput, type CaptureResult, type Recording } from './screen_capture';
import { saveCapture, type Chunk } from './screen_capture_output';

type Target = { own: number } | { id: string; title: string };
type Choice = { target: Target; token: string; owner: string; expires: number };
let choice: Choice | undefined;
let quitting = () => false;
let recovery: AbortController | undefined;
let mainWindows: ReadonlySet<BrowserWindow> = new Set();
type SavedNotice = (userId: string, cid: string, msg: GroupMessage) => void;
let notifySaved: SavedNotice | undefined;
const ownerKey = (c: CaptureInput) => JSON.stringify([c.userId, c.cid, c.actor]);
const current = (input: CaptureInput) => !quitting() && getActiveUserId() === input.userId;
const label = (key: string) => t('capture.' + key);
const cancel = () => t('common.cancel');
const validMain = (win: BrowserWindow) => {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed() || !mainWindows.has(win)) return false;
  try {
    return fileURLToPath(win.webContents.getURL()) === path.join(SRC_ROOT, 'renderer', 'index.html');
  } catch {
    return false;
  }
};

export function screenPermission(): string {
  return process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'unknown';
}

const readWindows = async () =>
  (
    await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: { width: 0, height: 0 },
      fetchWindowIcons: false,
    })
  )
    .filter((w) => w.id.startsWith('window:') && w.name.trim())
    .slice(0, 200);

// Never open the system prompt or take a frame for a preflight request.
export async function inspectScreenPermission(): Promise<CaptureResult> {
  const permission = screenPermission();
  const orkas_window_available = Array.from(mainWindows).some((w) => validMain(w) && w.isVisible());
  if (permission !== 'granted') return { permission, orkas_window_available, external_windows: 'unverified' };
  const sources = await interruptible(readWindows(), new AbortController().signal, 8000).catch(() => []);
  return { permission, orkas_window_available, external_windows: sources.length ? 'listed' : 'unavailable' };
}

async function permissionWindows(input: CaptureInput, panel: BrowserWindow, signal: AbortSignal) {
  const journal = pendingCapture(input.userId);
  const request: CaptureRequest = { cid: input.cid, actor: input.actor, op: input.op as CaptureRequest['op'] };
  return withWindowAccess(
    request,
    {
      ...journal,
      clear: (owner) => {
        if (!quitting()) journal.clear(owner);
      },
    },
    {
      signal,
      status: screenPermission,
      windows: readWindows,
      async decide(stage) {
        const action = stage === 'permission' ? 'settings' : stage === 'still_blocked' ? 'restart' : 'retry';
        const result = await dialog.showMessageBox(panel, {
          type: 'info',
          message: label(stage),
          buttons: [cancel(), label(action)],
          cancelId: 0,
          defaultId: 1,
          signal,
        });
        return result.response === 1 ? action : 'cancel';
      },
      async open() {
        await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
      },
    },
  );
}

// User-facing selection is entirely local. A subsequent tool invocation can
// refer only to a recent selection, never an OS window ID or a title pattern.
export function selectedWindow(input: CaptureInput) {
  if (choice && Date.now() >= choice.expires) choice = undefined;
  return choice && choice.owner === ownerKey(input) ? choice.token : undefined;
}

async function selectTarget(
  input: CaptureInput,
  owner: BrowserWindow,
  panel: BrowserWindow,
  signal: AbortSignal,
  taskTitle: string,
  choose: (subject: string, hint: string, labels: string[], list: boolean) => Promise<number>,
): Promise<Target | CaptureResult> {
  if (input.window_id) {
    if (!choice || selectedWindow(input) !== input.window_id) {
      return { error: 'choose_again' };
    }
    const target = choice.target;
    choice = undefined;
    if ('own' in target) return target.own === owner.id ? target : { error: 'choose_again' };
    return target;
  }
  if (selectedWindow(input)) choice = undefined;
  const selected = await choose(taskTitle, label('choose'), [cancel(), label('others'), label('app')], false);
  if (selected === 2) return { own: owner.id };
  if (selected !== 1) return { error: 'cancelled' };
  const result = await permissionWindows(input, panel, signal);
  if ('error' in result) return result;
  const panelId = panel.getMediaSourceId();
  const windows = result.windows.filter((w) => w.id !== panelId);
  if (!windows.length) return { error: 'no_windows' };
  const i = await choose('', label('choose'), [cancel(), ...windows.map((w) => w.name.slice(0, 250))], true);
  const source = windows[i - 1];
  return source ? { id: source.id, title: source.name } : { error: 'cancelled' };
}

export async function openCapture(input: CaptureInput, parent: AbortSignal): Promise<Recording | CaptureResult> {
  const owner =
    Array.from(mainWindows).find((w) => validMain(w) && w.isFocused()) ||
    Array.from(mainWindows).find((w) => validMain(w) && w.isVisible());
  if (!owner || !current(input) || parent.aborted || appConversationOwner(input.cid)) return { error: 'unavailable' };
  const { getConversationMetadata } = await import('./chats');
  const { resolveConversationWorkspace } = await import('./group_chat/conv_workspace');
  const chat = await getConversationMetadata(input.userId, input.cid);
  if (!chat || !current(input) || parent.aborted) return { error: 'unavailable' };
  const request = input.op;
  const still = request === 'screenshot';
  if (request === 'start_recording') {
    const bins = bundledFfmpegPaths();
    if (!bins.ffmpeg || !bins.ffprobe) return { error: 'encoder_unavailable' };
  }
  const actor = input.actor === 'video' ? 'VideoStudio' : 'Commander';
  const strings = Object.fromEntries(
    ['shot', 'record', 'hint', 'wait', 'live', 'stop', 'saving'].map((k) => [k, label(k)]),
  );
  const lang = getCurrentLang();
  const title = actor + ' · ' + label(still ? 'shot' : request === 'list_windows' ? 'choose' : 'record');
  const local = new AbortController();
  const signal = local.signal;
  const ses = session.fromPartition('orkas-window-capture');
  const panel = new BrowserWindow({
    width: 480,
    height: 270,
    minWidth: 360,
    minHeight: 220,
    show: false,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    title,
    webPreferences: hardenedWebPreferences({ session: ses, devTools: false, backgroundThrottling: false }),
  });
  const web = panel.webContents;
  web.setWindowOpenHandler(() => ({ action: 'deny' }));
  web.on('will-navigate', (event) => event.preventDefault());
  web.on('will-attach-webview', (event) => event.preventDefault());
  const abort = () => {
    local.abort();
    if (!panel.isDestroyed()) panel.destroy();
  };
  parent.addEventListener('abort', abort, { once: true });
  panel.once('closed', abort);
  web.once('render-process-gone', abort);
  owner.once('closed', abort);
  let stopTimer: ReturnType<typeof setTimeout>;
  let recording = false;
  let armed: Target | undefined;
  const cleanup = () => {
    clearTimeout(stopTimer);
    parent.removeEventListener('abort', abort);
    owner.removeListener('closed', abort);
    ses.setDisplayMediaRequestHandler(null);
    abort();
  };
  // Only this isolated local page can consume the one-shot, user-gesture grant.
  ses.setDisplayMediaRequestHandler(async (request, reply) => {
    const candidate = armed;
    armed = undefined;
    // Electron rejects getDisplayMedia AND can throw on the main side when
    // a requested video track is deliberately withheld. Keep the panel alive
    // for recovery; a denied grant must never become an unhandled rejection.
    const deny = () => {
      try {
        reply({});
      } catch {
        /* no track granted */
      }
    };
    if (
      !candidate ||
      !request.userGesture ||
      !request.videoRequested ||
      request.audioRequested ||
      signal.aborted ||
      !current(input) ||
      request.frame !== web.mainFrame
    )
      return deny();
    let video: WebFrameMain | DesktopCapturerSource | undefined;
    // Resolve again at confirmation time. Never reuse an OS handle if its
    // window disappeared or changed title while the chooser was open.
    if ('own' in candidate) {
      if (validMain(owner) && candidate.own === owner.id) video = owner.webContents.mainFrame;
    } else {
      const rows = await interruptible(readWindows(), signal, 12_000).catch(() => []);
      video = rows.find((w) => w.id === candidate.id && w.name === candidate.title);
    }
    if (!video || signal.aborted || !current(input) || !validMain(owner)) return deny();
    try {
      reply({ video });
    } catch {
      abort();
    }
  });
  function call<T>(method: string, args: unknown[] = [], timeout = 90_000): Promise<T> {
    signal.throwIfAborted();
    const js = 'window.capturePanel.' + method + '(...' + JSON.stringify(args) + ')';
    return interruptible(web.executeJavaScript(js), signal, timeout);
  }
  try {
    if (parent.aborted) return { error: 'cancelled' };
    await interruptible(panel.loadFile(path.join(SRC_ROOT, 'renderer', 'screen-capture.html')), signal, 10_000);
    await call('init', [{ ...strings, cancel: cancel() }, lang, lang === 'ar' ? 'rtl' : 'ltr', title], 5000);
    panel.show();
    const selected = await selectTarget(input, owner, panel, signal, (chat.title || 'Orkas').slice(0, 100), (...args) =>
      call<number>('choose', args),
    );
    if (!('own' in selected || 'id' in selected)) return selected;
    if (!validMain(owner) || !current(input) || signal.aborted) return { error: 'cancelled' };
    const journal = pendingCapture(input.userId);
    journal.clear(input);
    if (request === 'list_windows') {
      const token = randomBytes(16).toString('hex');
      choice = { owner: ownerKey(input), target: selected, token, expires: Date.now() + 120_000 };
      return { status: 'selected', window_id: token };
    }
    const workspace = await resolveConversationWorkspace(input.userId, input.cid);
    const dest = {
      ...workspace,
      current: async () => {
        if (
          parent.aborted ||
          !current(input) ||
          workspaceAccessError(input.userId, chat.project_id, input.cid, workspace.directory)
        )
          return false;
        const latest = await getConversationMetadata(input.userId, input.cid);
        if (!latest || latest.project_id !== chat.project_id) return false;
        const next = await resolveConversationWorkspace(input.userId, input.cid);
        return !parent.aborted && current(input) && next.directory === workspace.directory && next.root === workspace.root;
      },
    };
    if (!(await dest.current())) return { error: 'workspace_unavailable' };
    const own = 'own' in selected;
    if (!own || !still) armed = selected;
    const confirm = () =>
      call<{ error?: string; recording?: boolean; ownStill?: boolean; image?: string }>('confirm', [
        own ? label('app') : selected.title.slice(0, 250),
        still,
        own && still,
      ]);
    let response = await confirm();
    if (!own && response.error === 'capture_failed' && !signal.aborted && current(input)) {
      // Enumeration can work even when the OS still denies the first frame.
      // Retrying must be another visible, explicit user click.
      const pending = { cid: input.cid, actor: input.actor, op: request as CaptureRequest['op'] };
      journal.save(pending);
      const decision = await interruptible(
        dialog.showMessageBox(panel, {
          message: label('unavailable'),
          signal,
          buttons: [cancel(), label('restart'), label('retry')],
          defaultId: 2,
          cancelId: 0,
        }),
        signal,
        90_000,
      ).catch(() => ({ response: 1 }));
      if (signal.aborted || !current(input)) {
        if (!quitting()) journal.clear(input);
        return { error: 'cancelled' };
      }
      if (decision.response === 1) return { error: 'restart_required' };
      journal.clear(input);
      if (decision.response !== 2) return { error: 'cancelled' };
      armed = selected;
      response = await confirm();
    }
    if (response.error) return { error: response.error };
    if (signal.aborted || !current(input) || !validMain(owner)) return { error: 'cancelled' };
    if (still) {
      const image =
        own && response.ownStill
          ? await interruptible(owner.webContents.capturePage(), signal, 8000)
          : nativeImage.createFromBuffer(Buffer.from(response.image || '', 'base64'));
      if (!image || image.isEmpty()) return { error: 'invalid_frame' };
      return await saveCapture(dest, signal, image.toPNG());
    }
    if (!response.recording) return { error: 'capture_failed' };
    let saving = false;
    let stoppedFromPanel = false;
    const stop = () => {
      if (signal.aborted || saving) return;
      saving = true;
      clearTimeout(stopTimer);
      void call('stop', [], 3000).catch(abort);
    };
    panel.on('close', (event) => {
      if (signal.aborted || quitting()) return;
      event.preventDefault();
      stop();
    });
    stopTimer = setTimeout(stop, 600_000);
    const done = saveCapture(dest, signal, async () => {
      const packet = await call<Chunk & { stoppedFromPanel?: boolean }>('read', [], 20_000);
      if (packet.end) {
        clearTimeout(stopTimer);
        saving = true;
        stoppedFromPanel = packet.stoppedFromPanel === true;
      }
      return packet;
    })
      .catch(() => ({ error: signal.aborted ? 'cancelled' : 'recording_failed' }))
      .then((result) => {
        if (result.error && !signal.aborted && current(input) && validMain(owner)) {
          void dialog.showMessageBox(owner, { type: 'warning', message: label('failed') }).catch(() => {});
        }
        return result;
      })
      .finally(cleanup);
    recording = true;
    // Panel cleanup aborts the window signal before delivery. Keep using
    // the original service signal and the pinned conversation, never focus.
    const deliver = async (file: string, version: string) => {
      const { appendPanelRecording } = await import('./group_chat/bus');
      if (chat.project_id) {
        const project = await (await import('./projects')).getProject(input.userId, chat.project_id);
        if (!project) return;
      }
      if (
        !(await dest.current()) ||
        appConversationOwner(input.cid) ||
        path.dirname(file) !== dest.directory ||
        !isPathAllowed(file, [dest.root]) ||
        !isPathAllowed(file, [dest.directory]) ||
        readProducedFileVersion(file) !== version
      ) return;
      const msg = await appendPanelRecording(input.userId, input.cid, input.actor, file, label('saved'));
      if (!parent.aborted && current(input)) {
        notifySaved?.(input.userId, input.cid, msg);
        if (validMain(owner)) reconcileVisibleWindow(owner);
      }
    };
    return { stop, done, saving: () => saving, stoppedFromPanel: () => stoppedFromPanel, deliver };
  } catch {
    return { error: signal.aborted ? 'cancelled' : 'capture_failed' };
  } finally {
    if (!recording) cleanup();
  }
}

export function installCaptureWindows(windows: ReadonlySet<BrowserWindow>, isQuitting = () => false, onSaved?: SavedNotice) {
  mainWindows = windows;
  notifySaved = onSaved;
  registerUserSwitchHook('desktop-capture-choice', () => {
    choice = undefined;
    recovery?.abort();
  });
  quitting = isQuitting;
}

// Relaunch can resume the capture step locally. The user must opt in and
// select again. Do not replay a model turn, tool history or desktop actions.
export async function offerCaptureRecovery(userId: string, win: BrowserWindow) {
  if (!validMain(win) || getActiveUserId() !== userId) return;
  const journal = pendingCapture(userId);
  const pending = journal.latest();
  if (!pending) return;
  const { getConversationMetadata } = await import('./chats');
  const chat = await getConversationMetadata(userId, pending.cid);
  if (!chat || appConversationOwner(pending.cid)) {
    journal.clear(pending);
    return;
  }
  if (!validMain(win) || getActiveUserId() !== userId) return;
  const controller = new AbortController();
  recovery = controller;
  const { response } = await dialog
    .showMessageBox(win, {
      message: label('resume'),
      detail: chat.title || 'Orkas',
      buttons: [cancel(), label('retry')],
      defaultId: 0,
      cancelId: 0,
      signal: controller.signal,
    })
    .finally(() => {
      if (recovery === controller) recovery = undefined;
    });
  if (controller.signal.aborted) return;
  if (!validMain(win) || getActiveUserId() !== userId || journal.get(pending)?.created_at_ms !== pending.created_at_ms)
    return;
  if (response !== 1) {
    journal.clear(pending);
    return;
  }
  win.webContents.send('conversations:open-from-app', { user_id: userId, conversation_id: pending.cid });
  const result = await captureWindow({ userId, actor: pending.actor, cid: pending.cid, op: pending.op });
  if (!validMain(win) || getActiveUserId() !== userId) return;
  if (result.error === 'cancelled' && !quitting()) journal.clear(pending);
  if (result.path) shell.showItemInFolder(result.path);
  if (result.error && !['cancelled', 'restart_required'].includes(result.error)) {
    await dialog.showMessageBox(win, { type: 'warning', message: label('unavailable') });
  }
}
