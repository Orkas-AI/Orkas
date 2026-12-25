// Run via screen_capture_e2e_desktop.test.ts in a disposable profile.
// Disallow OS enumeration, external navigation and non-fixture capture.
const { app, BrowserWindow, session, desktopCapturer, shell, systemPreferences, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const dir = process.env.ORKAS_WORKSPACE_ROOT;
assert(dir && path.basename(dir).startsWith('capture-synthetic-'));
app.setPath('userData', dir);
app.setActivationPolicy?.('accessory');
require('tsx/cjs');
require('../../../src/main/util/native-esm-loader.js').registerNativeEsmLoader();
require('tsx/esm/api').register();
const root = path.resolve(__dirname, '../../../src');
const prepare = process.argv.includes('--prepare');
let unexpected = 0;
let prompts = 0;
let enumerations = 0;
if (process.platform === 'darwin') systemPreferences.getMediaAccessStatus = () => 'granted';
dialog.showMessageBox = async (_win, options) => {
  prompts++;
  assert.equal(options.buttons.length, 2);
  return { response: 1 };
};
shell.showItemInFolder = () => {};
if (prepare) {
  desktopCapturer.getSources = async () => {
    enumerations++;
    throw Error('fixture: access not yet effective');
  };
} else {
  desktopCapturer.getSources = async () => {
    unexpected++;
    throw Error('unexpected OS capture');
  };
}
shell.openExternal = async () => {
  unexpected++;
  throw Error('unexpected settings');
};
let panel;
app.on('browser-window-created', (_e, win) => {
  win.webContents.on('console-message', (_e, d) => {
    if (d.level === 'error') unexpected++;
  });
  win.webContents.on('render-process-gone', () => {
    unexpected++;
  });
  panel = win;
});
async function button(index, count, preview) {
  for (let i = 0; i < 160; i++) {
    await sleep(55);
    if (!panel || panel.isDestroyed() || !panel.isVisible()) continue;
    const row = await panel.webContents.executeJavaScript(`(() => {
      const buttons = Array.from(document.querySelectorAll('#actions button'));
      if (buttons.length !== ${count}) return null;
      const b = buttons[${index}].getBoundingClientRect();
      return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2), bridge:!!window.orkas};
    })()`);
    if (!row) continue;
    assert.equal(row.bridge, false);
    if (preview) {
      await sleep(120);
      fs.writeFileSync(path.join(dir, preview + '.png'), (await panel.webContents.capturePage()).toPNG());
    }
    panel.focus();
    for (const type of ['mouseDown', 'mouseUp'])
      panel.webContents.sendInputEvent({ type, button: 'left', clickCount: 1, x: row.x, y: row.y });
    return;
  }
  throw Error('missing control ' + index + '/' + count);
}
async function test() {
  const uid = 'fixture';
  require('../../../src/main/features/users.ts').activateUser(uid);
  require('../../../src/main/i18n.ts').setCurrentLang('zh');
  const journal = require('../../../src/main/features/screen_capture_access.ts').pendingCapture(uid);
  const cid =
    !prepare && journal.latest()
      ? journal.latest().cid
      : (await require('../../../src/main/features/chats.ts').createConversation(uid, { title: '窗口录制测试' }))
          .conversation_id;
  const isolated = session.fromPartition('synthetic-owner');
  isolated.protocol.handle(
    'file',
    () =>
      new Response(
        '<html><body style="background:#225588"><canvas id="c"></canvas><script>const p=c.getContext("2d");setInterval(()=>{p.fillStyle="orange";p.fillRect(Math.random()*280,Math.random()*130,25,25)},45)</script></body></html>',
        { headers: { 'content-type': 'text/html' } },
      ),
  );
  const win = new BrowserWindow({ width: 660, height: 460, webPreferences: { session: isolated, sandbox: true } });
  await win.loadFile(path.join(root, 'renderer', 'index.html'));
  assert(await win.webContents.executeJavaScript('!!document.getElementById("c")'));
  const desktop = require('../../../src/main/features/screen_capture_desktop.ts');
  desktop.installCaptureWindows(new Set([win]));
  const { createScreenCaptureTool } = require('../../../src/main/model/core-agent/screen-capture-tool.ts');
  const tool = createScreenCaptureTool({ userId: uid, kind: 'gconv', agentId: '', cid });
  const call = async (op, extra = {}) => {
    const result = JSON.parse((await tool.execute({ op, ...extra }, { state: {} })).content);
    console.log(op, result.error || result.status);
    return result;
  };
  if (prepare) {
    const request = call('screenshot');
    await button(1, 3);
    assert.equal((await request).error, 'restart_required');
    assert.equal(enumerations, 2);
    assert.equal(prompts, 2);
    assert.equal(journal.latest().op, 'screenshot');
    assert.equal(unexpected, 0);
    console.log('Ready for restart');
    return;
  }
  if (process.argv.includes('--resume')) {
    assert.equal((await call('status')).status, 'pending');
    const resumed = desktop.offerCaptureRecovery(uid, win);
    await button(2, 3);
    assert.equal(prompts, 1);
    assert.equal((await call('status')).status, 'selecting');
    await button(1, 2);
    await resumed;
    assert.equal((await call('status')).status, 'saved');
    assert.equal(journal.latest(), undefined);
  }
  const selected = call('list_windows');
  await button(2, 3, 'picker');
  const { window_id } = await selected;
  assert.ok(window_id);
  assert.equal((await call('status')).window_id, window_id);
  const shot = call('screenshot', { window_id });
  await button(1, 2, 'confirm');
  const img = await shot;
  assert.equal(img.status, 'saved');
  assert(fs.statSync(img.path).size > 1024);
  assert.equal((await call('screenshot', { window_id })).error, 'choose_again');
  const record = call('start_recording');
  await button(2, 3);
  await button(1, 2);
  assert.equal((await record).status, 'recording');
  await sleep(1800);
  await button(0, 1, 'recording');
  // No follow-up turn or status call should be needed to publish a panel save.
  const { readMessages } = require('../../../src/main/features/group_chat/index.ts');
  const { versionedChatMediaLocalUrl } = require('../../../src/main/util/chat-media-url.ts');
  let replies = [];
  for (let i = 0; i < 65 && !replies.length; i++) {
    await sleep(150);
    replies = await readMessages(uid, cid);
  }
  assert.equal(replies.length, 1, 'expected one automatic reply after manual stop');
  assert.equal(replies[0].from, 'commander');
  assert.deepEqual(replies[0].to, ['user']);
  let result;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    result = await call('status');
    if (result.error || result.status === 'saved') break;
  }
  assert.equal(result.status, 'saved');
  assert.ok(result.duration_seconds > 1);
  assert.ok(result.path.endsWith('.mp4') && fs.statSync(result.path).size > 2000);
  assert.deepEqual(replies[0].produced, [result.path]);
  assert(replies[0].text.includes(versionedChatMediaLocalUrl(result.path)));
  assert.equal((await readMessages(uid, cid)).length, 1);
  const { execFileSync } = require('node:child_process');
  const { ffmpeg } = require('../../../src/main/util/bundled-runtime.ts').bundledFfmpegPaths();
  const decoded = execFileSync(ffmpeg, [
    '-v',
    'error',
    '-i',
    result.path,
    '-vf',
    'fps=3',
    '-f',
    'framemd5',
    '-',
  ]).toString();
  const frames = decoded
    .split('\n')
    .filter((line) => line.startsWith('0,'))
    .map((line) => line.split(',').at(-1));
  assert.ok(new Set(frames).size >= 2);
  const again = call('start_recording');
  await button(2, 3);
  await button(1, 2);
  assert.equal((await again).status, 'recording');
  await sleep(1050);
  panel.close();
  const closed = await call('stop_recording');
  assert.equal(closed.status, 'saved');
  assert.notEqual(closed.path, result.path);
  assert.deepEqual((await readMessages(uid, cid)).map(m => m.produced), [[result.path], [closed.path]]);
  const toolStop = call('start_recording');
  await button(2, 3);
  await button(1, 2);
  assert.equal((await toolStop).status, 'recording');
  await sleep(1150);
  assert.equal((await call('stop_recording')).status, 'saved');
  assert.equal((await readMessages(uid, cid)).length, 2, 'tool stops use the normal reply only');
  const aborted = call('screenshot');
  await button(0, 3);
  assert.equal((await aborted).error, 'cancelled');
  assert.equal((await call('status')).status, 'idle');
  // A synthetic external source disappears after selection. Supplying
  // the old ID with a new title must not result in an OS capture grant.
  let reads = 0;
  desktopCapturer.getSources = async () => [{ id: 'window:98001:0', name: ++reads === 1 ? 'First' : 'Replacement' }];
  dialog.showMessageBox = async (_win, options) => {
    assert.equal(options.buttons.length, 3);
    return { response: 1 };
  };
  const media = session.fromPartition('orkas-window-capture');
  const register = media.setDisplayMediaRequestHandler.bind(media);
  media.setDisplayMediaRequestHandler = (fn) =>
    register(
      fn &&
        ((req, callback) =>
          fn(req, (grant) => {
            if (grant.video || grant.audio) unexpected++;
            callback({});
          })),
    );
  const disappeared = call('screenshot');
  await button(1, 3);
  await button(1, 2, 'others');
  await button(1, 2, 'external-confirm');
  const lost = await disappeared;
  assert.equal(lost.error, 'restart_required');
  assert.equal(reads, 2);
  assert.equal(journal.latest().op, 'screenshot');
  assert.equal(unexpected, 0);
  console.log('Capture smoke passed', result.duration_seconds, 'seconds', frames.length, 'frames checked');
}
app
  .whenReady()
  .then(test)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
setTimeout(() => app.exit(2), 45000);
