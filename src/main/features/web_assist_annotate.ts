/** Point at a task browser page for the chat: the user picks an element (click)
 * or an area (drag) in the main document, and the host draws the pick on a
 * masked screenshot. User-initiated only; nothing here is exposed to the model.
 *
 * The picker lives in the page's isolated world and keeps its state in
 * `globalThis.__orkasPick`; the host polls it because a CDP evaluate is bounded
 * at 30 seconds and a user may take longer. The overlay sits in a closed shadow
 * root and swallows the pick's pointer events so the page never acts on them. */

export type WebAssistPickTargetType = 'button' | 'link' | 'field' | 'checkbox' | 'select' | 'image' | 'heading' | 'element';

export interface WebAssistPickRect { x: number; y: number; width: number; height: number }

export type WebAssistPick =
  | { kind: 'element'; rect: WebAssistPickRect; target: { type: WebAssistPickTargetType; label: string; selector?: string } }
  | { kind: 'area'; rect: WebAssistPickRect };

export const WEB_ASSIST_PICK_POLL_MS = 200;
export const WEB_ASSIST_PICK_TIMEOUT_MS = 5 * 60_000;
const LABEL_LIMIT = 60;
/** A longer selector is cut nowhere: a partial one would name another element. */
const SELECTOR_LIMIT = 200;
const TARGET_TYPES = new Set<WebAssistPickTargetType>(['button', 'link', 'field', 'checkbox', 'select', 'image', 'heading', 'element']);
/** The product's primary color (style.css --primary); the badge text is white. */
const HIGHLIGHT_COLOR = '#5b57d6';

export const webAssistPickStartScript = String.raw`(() => {
  globalThis.__orkasPick?.stop?.();
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<style>div{position:fixed;box-sizing:border-box;pointer-events:none;display:none;border:2px solid ${HIGHLIGHT_COLOR};background:rgba(91,87,214,.12);border-radius:3px}</style><div></div>';
  const box = root.querySelector('div');
  (document.documentElement || document.body).appendChild(host);
  const state = { status: 'picking', result: null, stop: null };
  let down = null;
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const labelOf = el => {
    const by = el.getAttribute('aria-labelledby');
    const labelled = by ? by.split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ') : '';
    const forLabel = el.id && typeof CSS !== 'undefined' ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]')?.textContent : '';
    const wrap = el.closest('label')?.textContent;
    const field = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    // Never a field's value: only what names it.
    return clean(el.getAttribute('aria-label') || labelled || forLabel || (field ? wrap : '') || el.getAttribute('alt')
      || el.getAttribute('title') || el.getAttribute('placeholder') || (field ? '' : el.innerText || el.textContent));
  };
  const typeOf = el => {
    const tag = el.tagName, role = (el.getAttribute('role') || '').toLowerCase(), type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'BUTTON' || role === 'button' || (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(type))) return 'button';
    if ((tag === 'A' && el.hasAttribute('href')) || role === 'link') return 'link';
    if ((tag === 'INPUT' && ['checkbox', 'radio'].includes(type)) || ['checkbox', 'radio', 'switch'].includes(role)) return 'checkbox';
    if (tag === 'SELECT' || ['combobox', 'listbox'].includes(role)) return 'select';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable || role === 'textbox') return 'field';
    if (['IMG', 'SVG', 'CANVAS', 'PICTURE', 'VIDEO'].includes(tag.toUpperCase()) || role === 'img') return 'image';
    if (/^H[1-6]$/.test(tag) || role === 'heading') return 'heading';
    return 'element';
  };
  // A CSS selector that matches only the picked element in this document, so
  // the Agent can find it in the page source. Ids and short readable classes
  // first; position only where siblings share them. Empty when none is short.
  const selectorOf = el => {
    const esc = value => CSS.escape(value);
    const unique = selector => { try { return document.querySelectorAll(selector).length === 1; } catch { return false; } };
    const step = node => {
      if (node.id && unique('#' + esc(node.id))) return { text: '#' + esc(node.id), anchored: true };
      const classes = [...node.classList].filter(name => /^[A-Za-z_][\w-]{0,40}$/.test(name) && !/\d{3}/.test(name)).slice(0, 2);
      let text = node.tagName.toLowerCase() + classes.map(name => '.' + esc(name)).join('');
      const siblings = node.parentElement ? [...node.parentElement.children].filter(child => child.tagName === node.tagName) : [];
      if (siblings.length > 1) text += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
      return { text, anchored: false };
    };
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && parts.length < 12; node = node.parentElement) {
      const { text, anchored } = step(node);
      parts.unshift(text);
      const selector = parts.join(' > ');
      if (anchored || unique(selector)) return selector.length <= ${SELECTOR_LIMIT} ? selector : '';
    }
    return '';
  };
  // A frame's page has its own picker: the frame element itself is no target.
  const frameElement = el => !!el && /^(IFRAME|FRAME)$/.test(el.tagName);
  const at = event => {
    const el = document.elementFromPoint(event.clientX, event.clientY);
    return el && el !== host && !frameElement(el) ? el : null;
  };
  const rectOf = r => ({ x: r.left, y: r.top, width: r.width, height: r.height });
  const show = r => {
    if (!r || r.width <= 0 || r.height <= 0) { box.style.display = 'none'; return; }
    Object.assign(box.style, { display: 'block', left: r.x + 'px', top: r.y + 'px', width: r.width + 'px', height: r.height + 'px' });
  };
  const areaOf = (a, b) => ({ x: Math.min(a.x, b.clientX), y: Math.min(a.y, b.clientY), width: Math.abs(b.clientX - a.x), height: Math.abs(b.clientY - a.y) });
  const block = event => { event.preventDefault(); event.stopImmediatePropagation(); };
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const [name, fn] of Object.entries(handlers)) window.removeEventListener(name, fn, true);
  };
  // The pick ends on pointerup, but that press's mouseup and click are still
  // on their way: keep swallowing until the click lands, then hand back.
  const finish = (status, result) => {
    if (state.status !== 'picking') return;
    state.status = status; state.result = result;
    host.remove();
    setTimeout(release, 400);
  };
  const handlers = {
    pointermove: event => {
      if (down) { down.moved ||= Math.abs(event.clientX - down.x) > 4 || Math.abs(event.clientY - down.y) > 4; }
      if (down?.moved) { show(areaOf(down, event)); return; }
      const el = at(event); show(el ? rectOf(el.getBoundingClientRect()) : null);
    },
    pointerdown: event => { block(event); if (event.button === 0) down = { x: event.clientX, y: event.clientY, moved: false }; },
    pointerup: event => {
      block(event);
      if (!down || event.button !== 0) return;
      const start = down; down = null;
      if (start.moved) { finish('picked', { kind: 'area', rect: areaOf(start, event) }); return; }
      const el = at(event);
      if (el) finish('picked', { kind: 'element', rect: rectOf(el.getBoundingClientRect()), target: { type: typeOf(el), label: labelOf(el), selector: (() => { try { return selectorOf(el); } catch { return ''; } })() } });
    },
    // Moving into a frame or off the page hands the pointer to another picker.
    pointerout: event => { if (!down && (!event.relatedTarget || frameElement(event.relatedTarget))) show(null); },
    mousedown: block, mouseup: block, dblclick: block, auxclick: block, contextmenu: block,
    click: event => { block(event); if (state.status !== 'picking') release(); },
    keydown: event => { if (event.key === 'Escape') { block(event); finish('cancelled', null); } },
  };
  for (const [name, fn] of Object.entries(handlers)) window.addEventListener(name, fn, true);
  state.stop = () => {
    host.remove();
    // Stopped mid-pick with no press here (cancelled, or the pick was made in
    // another frame): no click is on its way, so the page gets input back now.
    const idle = state.status === 'picking' && !down;
    if (state.status === 'picking') state.status = 'stopped';
    if (idle) release(); else setTimeout(release, 400);
  };
  globalThis.__orkasPick = state;
  return true;
})()`;

export const webAssistPickPollScript = String.raw`(() => {
  const state = globalThis.__orkasPick;
  if (!state) return { status: 'gone' };
  return { status: state.status, result: state.result };
})()`;

export const webAssistPickStopScript = String.raw`(() => { globalThis.__orkasPick?.stop?.(); globalThis.__orkasPick = undefined; return true; })()`;

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The pick as page data: bounded, typed, inside the viewport, or null. */
export function sanitizeWebAssistPick(raw: unknown, viewport: { width: number; height: number }): WebAssistPick | null {
  const value = raw as { kind?: unknown; rect?: Record<string, unknown>; target?: { type?: unknown; label?: unknown; selector?: unknown } } | null;
  if (!value || (value.kind !== 'element' && value.kind !== 'area') || !value.rect) return null;
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map(key => finite(value.rect![key]));
  if (x === null || y === null || width === null || height === null) return null;
  const left = Math.max(0, Math.min(x, viewport.width)), top = Math.max(0, Math.min(y, viewport.height));
  const right = Math.max(left, Math.min(x + width, viewport.width)), bottom = Math.max(top, Math.min(y + height, viewport.height));
  if (right - left < 1 || bottom - top < 1) return null;
  const rect = { x: left, y: top, width: right - left, height: bottom - top };
  if (value.kind === 'area') return { kind: 'area', rect };
  const type = TARGET_TYPES.has(value.target?.type as WebAssistPickTargetType) ? value.target!.type as WebAssistPickTargetType : 'element';
  const text = String(value.target?.label ?? '').replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  const label = text.length > LABEL_LIMIT ? `${text.slice(0, LABEL_LIMIT - 1)}…` : text;
  // It goes into the chat line as inline code: no line breaks or backticks.
  const selector = typeof value.target?.selector === 'string' ? value.target.selector.trim() : '';
  const usable = selector && selector.length <= SELECTOR_LIMIT && !/[\u0000-\u001f\u007f`]/u.test(selector);
  return { kind: 'element', rect, target: { type, label, ...(usable ? { selector } : {}) } };
}

/** SVG drawn over the masked capture: the pick's outline and its number, in
 * capture pixels. `scale` maps CSS pixels to capture pixels. */
export function webAssistPickHighlightSvg(rect: WebAssistPickRect, number: number, scale: { x: number; y: number }): string {
  const s = Math.max(1, Math.min(scale.x, scale.y));
  const x = rect.x * scale.x, y = rect.y * scale.y, w = rect.width * scale.x, h = rect.height * scale.y;
  const stroke = 3 * s, radius = 11 * s;
  const cx = Math.max(radius, x), cy = Math.max(radius, y);
  const label = String(Math.max(1, Math.min(99, Math.trunc(number) || 1)));
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="${HIGHLIGHT_COLOR}" stroke-width="${stroke}" rx="${3 * s}"/>`
    + `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${HIGHLIGHT_COLOR}" stroke="#ffffff" stroke-width="${1.5 * s}"/>`
    + `<text x="${cx}" y="${cy}" fill="#ffffff" font-family="Helvetica, Arial, sans-serif" font-size="${13 * s}" font-weight="700" text-anchor="middle" dominant-baseline="central">${label}</text>`;
}
