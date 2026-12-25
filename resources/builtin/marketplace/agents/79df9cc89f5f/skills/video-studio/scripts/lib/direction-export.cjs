'use strict';

const { createHash } = require('node:crypto');
const { archives } = require('./direction-archive.cjs');
const { strategy } = require('./direction-plan.cjs');
const { handoff } = require('./direction-handoff.cjs');
const { prompt, clock } = require('./direction-board.cjs');
const { reviewPlayer, playerCss } = require('./direction-player.cjs');
const { interact, css } = require('./direction-page.cjs');
const { applyStyle, styleEditor, styleCss } = require('./direction-style.cjs');

const html = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

// Framing studies, visibly distinguished from actual image evidence.
function sketch(board, shot) {
  const [w, h] = board.aspect.split(':').map(Number);
  const x = { left: 32, right: 68, center: 50 }[shot.focus || 'center'];
  const kind = board.subjects.find(item => item.id === shot.subjects[0])?.kind;
  const shape = kind === 'character' ? '<circle cy="38" r="9"/><path d="M-16 76V59Q0 38 16 59V76Z"/>'
    : kind === 'product' ? '<rect x="-10" y="36" width="20" height="34" rx="2"/><path d="M-8 40H8V65H-8Z" fill="var(--fill)"/>'
    : '<path d="M-24 68L-6 39L4 53L10 46L25 68Z"/>';
  const arrow = { left: '←', right: '→', in: '⊕', out: '⊖', up: '↑', down: '↓', still: '•' }[shot.motion || 'still'];
  return `<svg viewBox="0 0 ${100*w/h} 100" aria-hidden="true">
    <rect width="100%" height="100%" fill="var(--key)"/><path d="M0 70H300V100H0Z" fill="var(--fill)" opacity=".52"/>
    <g stroke="#fff" stroke-width=".3" opacity=".5"><line x1="33%" x2="33%" y2="100%"/><line x1="67%" x2="67%" y2="100%"/><path d="M0 33H300M0 67H300"/></g>
    <g transform="translate(${x*w/h},0)" fill="var(--fill)" stroke="#151b1b" stroke-width=".5">${shape}</g>
    <text x="50%" y="24" text-anchor="middle" font-size="16" stroke="#192327" stroke-width=".4" fill="white">${arrow}</text></svg>`;
}


// No ledger paths, source images, board hashes, free-form ship metadata or
// renderer commands in this shareable projection. Image IDs are just bindings.
function documents(saved, review, images, movie, playback, comparison, localTakes) {
  const { title, language, aspect, fps, number, revision, next, model, look, looks, subjects, creative, delivery } = saved;
  const shots = saved.shots.map(({ anchor, end_anchor, framing, ...shot }) =>
    framing ? { ...shot, framing: { asset: framing.asset, frame: framing.frame } } : shot);
  const previews = Array.from(images, ([key, uri], i) =>
    [key, 'stills/' + String(i + 1).padStart(2, '0') + (uri.startsWith('data:image/png') ? '.png' : '.jpg')]);
  const board = { title, language, aspect, fps, number, revision, next, model, look, looks, subjects, creative,
    production: saved.production, affected: saved.affected, check_locked: saved.check_locked, inspection: saved.inspection,
    delivery, shots, previews, automatic: !!saved.samples };
  const { zip, spreadsheet, previews: decode } = archives();
  const { output, sheets } = handoff(board, review, false, prompt, strategy);
  const snapshot = { board, comparison, images: Array.from(images), review: { ...review,
    shots: review.shots.map(({ prompt: words, ...plan }) => plan) } };
  // Only fixed code is executable. User data is HTML-escaped text with a separate
  // inert slot for a saved draft, preserving the original comparison revision.
  const script = `(${interact})(${archives},${handoff},${prompt},${html},${sketch},${clock},${strategy},${delivery ? reviewPlayer : null},${applyStyle},${styleEditor})`.replace(/\r\n?/g, '\n');
  const hash = createHash('sha256').update(script).digest('base64');
  const page = `<!doctype html><html lang="${language}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; ${delivery ? "media-src 'self' file: chat-media: blob:; " : ''}style-src 'unsafe-inline'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'">
<title>${html(title)} · Orkas VideoStudio</title><style>${css}${styleCss}${delivery ? playerCss : ''}</style></head><body>
<div id="snapshot" hidden>${html(JSON.stringify(snapshot))}</div><div id="draft" hidden></div>
<div id="playback" hidden></div><div id="app"></div><div id="paper"></div><noscript>${language.startsWith('zh') ? '请在浏览器中打开，或查阅资料包中的文档。' : 'Open in a browser or read the documents in the archive.'}</noscript>
<script>${script}</script></body></html>`;
  const files = { ...output, 'shots.xlsx': spreadsheet(sheets), 'storyboard.html': page };
  const stills = decode(previews.map(([id, filename]) => [filename, images.get(id)]));
  // Resolve local versions only in the project copy. Portable pages use the
  // adjacent final.mp4 and never disclose the rest of a production.
  const local = playback ? page.replace('<div id="playback" hidden></div>',
    () => '<div id="playback" hidden>' + html(JSON.stringify(playback)) + '</div>'
      + (localTakes ? '<div id="local-takes" hidden>' + html(JSON.stringify(localTakes)) + '</div>' : '')) : page;
  return { ...files, 'storyboard.html': local, 'delivery.zip': zip({ ...files, ...stills }, movie) };
}

module.exports = { documents };
