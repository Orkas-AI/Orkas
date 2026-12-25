// Sandboxed, isolated frame preload. No page API, input text or key data crosses IPC.
const { contextBridge, ipcRenderer, webFrame } = require('electron');

// A restored document has no playback gesture. Cover native autoplay in the
// isolated world and scripted play (including detached Audio) before page JS.
// A scripted DOM click cannot lift the host mute. Native input also covers
// deliberate browser-tool clicks and key presses.
if (ipcRenderer.sendSync('web-assist:restore-playback') === true) {
  const options = { capture: true };
  const pause = event => {
    if (event.target instanceof HTMLMediaElement) event.target.pause();
  };
  const allow = event => {
    if (!event.isTrusted) return;
    window.removeEventListener('play', pause, options);
    window.removeEventListener('pointerdown', allow, options);
    window.removeEventListener('keydown', allow, options);
    ipcRenderer.send('web-assist:media-gesture');
  };
  window.addEventListener('play', pause, options);
  window.addEventListener('pointerdown', allow, options);
  window.addEventListener('keydown', allow, options);

  // No bridge or page data crosses worlds. Only the restored frame has these
  // temporary wrappers. Leave site-installed replacements intact on release.
  contextBridge.executeInMainWorld({ func: () => {
    let blocked = true;
    const undo = [];
    const wrap = (owner, key, handler) => {
      const original = owner[key];
      const proxy = new Proxy(original, handler);
      owner[key] = proxy;
      undo.push(() => { if (owner[key] === proxy) owner[key] = original; });
    };
    const playback = {
      apply(target, receiver, args) {
        if (blocked) return Promise.reject(new DOMException('Playback requires input.', 'NotAllowedError'));
        return Reflect.apply(target, receiver, args);
      },
    };
    wrap(HTMLMediaElement.prototype, 'play', playback);
    const NativeAudio = window.AudioContext;
    if (NativeAudio) {
      wrap(NativeAudio.prototype, 'resume', playback);
      const audio = {
        construct(target, args, ctor) {
          const context = Reflect.construct(target, args, ctor);
          if (blocked) context.suspend().catch(() => {});
          return context;
        },
      };
      wrap(window, 'AudioContext', audio);
      if (Reflect.get(window, 'webkitAudioContext') === NativeAudio) wrap(window, 'webkitAudioContext', audio);
    }
    const allow = event => {
      if (!event.isTrusted) return;
      blocked = false;
      window.removeEventListener('pointerdown', allow, true);
      window.removeEventListener('keydown', allow, true);
      for (const restore of undo) restore();
    };
    window.addEventListener('pointerdown', allow, true);
    window.addEventListener('keydown', allow, true);
  } });
}
if (process.isMainFrame) {
  ipcRenderer.on('web-assist:viewport', (_event, revision, factor) => {
    // 2 matches MAX_PAGE_ZOOM in web_assist_page_size.ts: a phone width filling a wider panel.
    if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isFinite(factor) || factor <= 0 || factor > 2) return;
    webFrame.setZoomFactor(factor);
    ipcRenderer.send('web-assist:viewport-applied', revision);
  });
  // Renderer zoom is temporary and tab-scoped. Apply it before page scripts
  // see the viewport; the page receives no API or IPC access.
  const factor = ipcRenderer.sendSync('web-assist:viewport-factor');
  if (Number.isFinite(factor) && factor > 0 && factor <= 2) webFrame.setZoomFactor(factor);
  ipcRenderer.send('web-assist:viewport-ready');
}
let composing = false;
const report = (event, active) => {
  if (!event.isTrusted || composing === active) return;
  composing = active;
  ipcRenderer.send('web-assist:composition', active);
};
window.addEventListener('compositionstart', event => report(event, true), true);
window.addEventListener('compositionend', event => report(event, false), true);
// Chromium can commit text through a trusted input without a trusted
// compositionend (for example via its native text-insertion path).
window.addEventListener('input', event => {
  if (event.isComposing === false) report(event, false);
}, true);
window.addEventListener('pagehide', event => report(event, false), true);
// Electron's before-mouse-event does not cover native wheel events on macOS.
// Observe the input, not scroll: script-driven scrolling is not human activity.
window.addEventListener('wheel', event => {
  if (event.isTrusted) ipcRenderer.send('web-assist:wheel');
}, { capture: true, passive: true });
