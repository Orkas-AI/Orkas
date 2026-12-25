'use strict';
// Rendering and shipping have already finished. Only run the desktop application's
// bundled document writer here, never code or a command from the production.
const { parentPort, workerData } = require('node:worker_threads');
const { script, ffmpeg, ffprobe, input } = workerData;
if (ffmpeg) process.env.ORKAS_BUNDLED_FFMPEG = ffmpeg;
if (ffprobe) process.env.ORKAS_BUNDLED_FFPROBE = ffprobe;
require(script).prepareCanvasDelivery(input).then(result => {
  if (result.ok) parentPort.postMessage({ ok: true, revision: result.revision });
  else parentPort.postMessage({ ok: false, code: result.errorCode === 'TIMELINE' ? 'mismatch' :
    result.errorCode === 'STALE' ? 'changed' : 'failed' });
});
