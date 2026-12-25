// Isolated, local-only window. No preload, filesystem, generic IPC or network.
(() => {
  const node = (id) => document.getElementById(id);
  let strings;
  let stream;
  let recorder;
  let tick;
  let resolveRead;
  let pendingBytes = 0;
  let ended = false;
  let stoppedFromPanel = false;
  let failure;
  const queue = [];
  function show(subject, hint, labels, click, list = false) {
    node('subject').textContent = subject;
    node('hint').textContent = hint;
    const actions = node('actions');
    document.scrollingElement.scrollTop = 0;
    actions.replaceChildren();
    actions.classList.toggle('list', list);
    for (const [i, label] of labels.entries()) {
      const button = document.createElement('button');
      button.className = 'btn' + (!list && i === labels.length - 1 ? ' btn-primary' : '');
      button.textContent = label;
      button.dir = 'auto';
      button.addEventListener('click', (event) => {
        if (!event.isTrusted || !button.isConnected) return;
        actions.replaceChildren();
        click(i);
      });
      actions.append(button);
    }
    actions.firstElementChild?.focus({ preventScroll: true });
  }
  function release() {
    clearInterval(tick);
    stream?.getTracks().forEach((track) => track.stop());
  }
  function wake() {
    resolveRead?.();
    resolveRead = null;
  }
  function stop(error, fromPanel = false) {
    if (ended) return;
    if (error) failure = error;
    if (recorder?.state === 'recording') {
      stoppedFromPanel = fromPanel;
      recorder.stop();
    }
    release();
    node('hint').textContent = strings.saving;
    node('actions').replaceChildren();
  }
  async function begin(subject, still) {
    node('hint').textContent = strings.wait;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 } },
        audio: false,
      });
      const video = document.createElement('video');
      video.muted = true;
      video.srcObject = stream;
      let timer;
      try {
        await Promise.race([
          Promise.all([new Promise((resolve) => video.requestVideoFrameCallback(resolve)), video.play()]),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('frame_timeout')), 8000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      const track = stream.getVideoTracks()[0];
      if (!video.videoWidth || !video.videoHeight || track.readyState !== 'live') throw Error();
      if (still) {
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext('2d').drawImage(video, 0, 0);
        release();
        return { image: canvas.toDataURL('image/png').split(',')[1] };
      }
      recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 3000000 });
      recorder.ondataavailable = ({ data }) => {
        if (!data.size || failure) return;
        pendingBytes += data.size;
        if (pendingBytes > 12 * 1024 * 1024) return stop('buffer_limit');
        queue.push(data);
        wake();
      };
      recorder.onstop = () => {
        release();
        ended = true;
        wake();
      };
      recorder.onerror = () => stop('encoder_failed');
      track.onended = () => stop('window_lost');
      recorder.start(750);
      node('title').textContent = document.title = document.title.replace(strings.record, strings.live);
      show(subject, strings.hint, [strings.stop], () => stop(undefined, true));
      const start = performance.now();
      const update = () => {
        const seconds = Math.floor((performance.now() - start) / 1000);
        node('time').textContent = new Date(seconds * 1000).toISOString().slice(14, 19);
      };
      tick = setInterval(update, 1000);
      update();
      return { recording: true };
    } catch {
      release();
      return { error: 'capture_failed' };
    }
  }
  window.capturePanel = {
    init(copy, lang, dir, title) {
      strings = copy;
      document.documentElement.lang = lang;
      document.documentElement.dir = dir;
      document.title = node('title').textContent = title;
    },
    choose(subject, hint, labels, list) {
      return new Promise((resolve) => show(subject, hint, labels, resolve, list));
    },
    confirm(subject, still, ownStill) {
      return new Promise((resolve) =>
        show(subject, strings.hint, [strings.cancel, still ? strings.shot : strings.record], (i) => {
          if (!i) resolve({ error: 'cancelled' });
          else if (ownStill) resolve({ ownStill: true });
          else resolve(begin(subject, still));
        }),
      );
    },
    stop: () => stop(),
    async read() {
      while (!queue.length && !ended)
        await new Promise((resolve) => {
          resolveRead = resolve;
        });
      if (failure) return { error: failure };
      if (!queue.length) return { end: true, stoppedFromPanel };
      const data = queue.shift();
      pendingBytes -= data.size;
      const bytes = await data.arrayBuffer();
      return { bytes: new Uint8Array(bytes) };
    },
  };
  window.addEventListener('pagehide', release);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (recorder) stop(undefined, true);
      else window.close();
    }
  });
})();
