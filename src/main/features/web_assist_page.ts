/**
 * Fixed-script DOM adapter for the isolated Web Assist page.
 *
 * Model input is serialized as data into reviewed scripts; callers cannot
 * provide JavaScript. Element paths stay in main-process memory and the model
 * receives only short snapshot-scoped references.
 */

import { displayBrowserUrl } from './web_assist_url';
import { estimateToolResultTokens } from '../util/tool-result-cap';

export type WebAssistPageAction =
  | 'click'
  | 'fill'
  | 'select'
  | 'check'
  | 'uncheck'
  | 'scroll'
  | 'drag'
  | 'upload'
  | 'press'
  | 'hover'
  | 'double_click'
  | 'right_click';

export interface WebAssistElementSignature {
  tag: string;
  type: string;
  role: string;
  label: string;
}

/** Host-side data for one element whose marker is inside the returned window.
 *  The model reads the marker in `text` (built by the page script); these
 *  fields stay in main-process memory so `act` can resolve the ref. */
export interface WebAssistRawElement {
  ref: string;
  path: number[];
  signature: WebAssistElementSignature;
  href?: string;
  identity?: number;
  documentToken?: string;
  /** Set by the host, never the page, for an element of an inlined child frame. */
  frameId?: string;
}

/** A visible child frame owner. The page script leaves a one-newline
 *  placeholder at `offset` (relative to the returned window) and the host
 *  replaces it with that frame's own reading. */
export interface WebAssistRawFrameSlot {
  identity: number;
  offset: number;
}

export interface WebAssistRawObservation {
  ok: true;
  title: string;
  document_kind?: 'non_html';
  content_type?: string;
  /** Reading-order page text with interactive elements written in place as
   *  `[e12 button "Save"]` markers, Markdown headings and list items. */
  text: string;
  text_offset: number;
  text_total: number;
  text_next_offset: number | null;
  text_truncated: boolean;
  elements: WebAssistRawElement[];
  frames?: WebAssistRawFrameSlot[];
  /** Highest ref number this document assigned; inlined frames number after it. */
  ref_end?: number;
  /** An on-screen read (the read after a page-changing act). */
  scope?: 'viewport';
}

export interface WebAssistStoredElementRef {
  identity?: number;
  documentToken?: string;
  path: number[];
  signature: WebAssistElementSignature;
  /** Frame that owns the element; absent means the frame that was observed. */
  frameId?: string;
}

export type WebAssistPageScope = 'browser' | 'connector_setup';

/** Where in the page a caller wants to read from. Per-call size does not
 *  change; these only move the window, so the default reply is what it was. */
export interface WebAssistObserveWindow {
  textOffset?: number;
  frameId?: string;
  /** Estimated tokens the whole result may fill (host-side only; the page
   *  script never sees it). Omitted means the ordinary per-result ceiling. */
  tokenBudget?: number;
  /** Host-only: read what is on screen (the read after a page-changing act).
   *  Alerts, status and open dialogs are kept wherever they are, refs keep
   *  their whole-page numbers, and a closing line counts what is off screen. */
  viewport?: boolean;
}

/** Characters of the observed document per read, element markers included. */
export const WEB_ASSIST_OBSERVE_WINDOW = 12_000;
/** Characters of each child frame read inline into its parent's window. */
export const WEB_ASSIST_FRAME_INLINE_WINDOW = 2_000;

function safeOffset(value: unknown): number {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

// The host selects the existing controller contract; page/model data cannot widen it.
export function webAssistObserveScript(
  scope: WebAssistPageScope = 'browser',
  window: WebAssistObserveWindow = {},
  options: {
    /** Number refs after this one (an inlined frame continues its parent's numbering). */
    refBase?: number;
    maxText?: number;
  } = {},
): string {
  const maxText = Math.max(1, safeOffset(options.maxText) || WEB_ASSIST_OBSERVE_WINDOW);
  return String.raw`
(() => {

  const MAX_TEXT = ${maxText};
  const VIEWPORT = ${window.viewport === true};
  const TEXT_FROM = VIEWPORT ? 0 : ${safeOffset(window.textOffset)};
  const REF_BASE = ${safeOffset(options.refBase)};
  const normalize = (value, cap = 240) => String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, cap);
  // Element and frame markers are the only bracket forms the host and model
  // rely on. Page-supplied text that starts one is shown with a full-width
  // bracket, so a page cannot forge a marker for a different element.
  const neutralize = (value) => String(value).replace(/\[(?=\/?(?:e\d|frame\b))/g, '\uFF3B');
  const isVisible = (element) => {
    if (!(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const labelFor = (element) => {
    const labels = element.labels ? Array.from(element.labels).map((label) => label.innerText) : [];
    return normalize(
      element.getAttribute('aria-label')
      || labels.join(' ')
      || (element.tagName !== 'TEXTAREA' && !element.isContentEditable ? element.innerText : '')
      || element.getAttribute('title')
      || element.getAttribute('placeholder')
      || element.getAttribute('alt')
      || element.getAttribute('name')
      || element.tagName,
    );
  };
  const structuralPath = (element) => {
    const path = [];
    let node = element;
    while (node && node !== document) {
      const parent = node.parentNode;
      if (!parent) return [];
      const children = parent.children ? Array.from(parent.children) : [];
      const index = children.indexOf(node);
      if (index < 0) return [];
      path.unshift(index);
      if (parent instanceof ShadowRoot) {
        path.unshift(-1);
        node = parent.host;
      } else {
        node = parent;
      }
    }
    return path;
  };
  const sensitiveControl = (element) => {
    const type = String(element.type || '').toLowerCase();
    const autocomplete = String(element.autocomplete || element.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).filter(Boolean);
    return type === 'password'
      || autocomplete.includes('current-password')
      || autocomplete.includes('new-password')
      || autocomplete.includes('one-time-code')
      || autocomplete.some((token) => token.startsWith('cc-'));
  };
  const identities = globalThis.__orkasBrowserNodes ||= { nodes: new WeakMap(), refs: new Map(), next: 1, token: crypto.randomUUID() };
  for (const [id, ref] of identities.refs) if (!ref.deref()) identities.refs.delete(id);
  const identityFor = element => {
    let id = identities.nodes.get(element);
    if (!id) { id = identities.next++; identities.nodes.set(element, id); identities.refs.set(id, new WeakRef(element)); }
    return id;
  };
  const title = normalize(document.title, 240);
  // A document that is not HTML *is* its payload. The code/pre strip further
  // down is aimed at a code block someone embedded in a page; applying it to a
  // whole JSON or text document made that entire class read as a blank page,
  // which a caller could not tell from a page that genuinely had nothing.
  // Form values are read separately through snapshot-scoped field references.
  //
  // Chromium renders JSON and text/plain into a single <pre>. XML gets a tree
  // viewer with no such element, so that reports the kind and no payload rather
  // than pretending; CSV and octet-stream are downloads and never arrive here.
  const contentType = String(document.contentType || '').toLowerCase();
  if (contentType && contentType.indexOf('html') < 0) {
    const holder = document.querySelector('pre');
    // Strip control characters but keep newlines and tabs: the shape of a
    // document is part of reading it.
    const payload = holder
      ? String(holder.textContent || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      : '';
    const from = Math.min(TEXT_FROM, payload.length);
    const chunk = payload.slice(from, from + MAX_TEXT);
    const chunkEnd = from + chunk.length;
    return {
      ok: true,
      title,
      document_kind: 'non_html',
      content_type: normalize(contentType, 80),
      text: chunk,
      text_offset: from,
      text_total: payload.length,
      text_next_offset: chunkEnd < payload.length ? chunkEnd : null,
      text_truncated: chunkEnd < payload.length,
      elements: [],
      frames: [],
      ref_end: REF_BASE,
    };
  }
  const selectors = [
    'a[href]', 'button', 'input', 'select', 'textarea', '[contenteditable]:not([contenteditable="false"])', '[onclick]', '[tabindex]', 'canvas',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
    '[role="tab"]', '[role="menuitem"]', '[role="combobox"]',
    '[role="slider"]', '[role="listbox"]', '[role="grid"]', '[draggable="true"]', '[role="treeitem"]', '[role="option"]', '[role="switch"]', '[role="menuitemcheckbox"]',
  ].join(',');
  const candidates = [];
  const scrollers = new Set();
  const seen = new Set();
  const collect = (root) => {
    for (const element of root.querySelectorAll(selectors)) {
      if (seen.has(element)) continue;
      seen.add(element);
      candidates.push(element);
      if (element.shadowRoot) collect(element.shadowRoot);
    }
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) collect(host.shadowRoot);
      if (!seen.has(host)) {
        const style = getComputedStyle(host);
        if (['auto', 'scroll'].includes(style.overflowY) || ['auto', 'scroll'].includes(style.overflowX)) {
          seen.add(host); candidates.push(host); scrollers.add(host);
        }
      }
    }
  };
  collect(document);
  // Sites commonly hide their file input behind an Attach button. Upload
  // needs a ref to that input; it does not send pointer input to it.
  const isUpload = (element) => element.tagName === 'INPUT' && String(element.type).toLowerCase() === 'file';
  const marked = new Set();
  for (const element of candidates) if (isUpload(element) || isVisible(element)) marked.add(element);
  const parentOf = (node) => {
    const parent = node.parentNode;
    if (parent instanceof ShadowRoot) return parent.host;
    return parent instanceof Element ? parent : null;
  };
  // An element that holds other controls is written as an opening marker
  // followed by its content, so its descendants keep their own refs.
  const holdsControls = new Set();
  for (const element of marked) {
    for (let node = parentOf(element); node && !holdsControls.has(node); node = parentOf(node)) holdsControls.add(node);
  }
  const quote = (value) => JSON.stringify(neutralize(value));
  const IGNORED_ROLES = new Set(['presentation', 'none', 'generic']);
  const kindOf = (element, tag, role, type) => {
    if (role && !IGNORED_ROLES.has(role)) return role;
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'select';
    if (tag === 'textarea') return 'textarea';
    if (tag === 'input') {
      if (type === 'checkbox' || type === 'radio') return type;
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'file') return 'file input';
      return !type || type === 'text' ? 'input' : 'input:' + type;
    }
    if (element.isContentEditable) return 'editable';
    if (tag === 'canvas') return 'canvas';
    if (element.hasAttribute('onclick')) return 'clickable ' + tag;
    if (element.getAttribute('draggable') === 'true') return 'draggable ' + tag;
    if (scrollers.has(element)) return 'scrollable ' + tag;
    if (element.hasAttribute('tabindex')) return 'focusable ' + tag;
    return tag;
  };
  const rows = [];
  let refCount = 0;
  const describe = (element) => {
    const path = structuralPath(element);
    if (!path.length) return null;
    const tag = element.tagName.toLowerCase();
    const role = normalize(element.getAttribute('role'), 40);
    const inputType = normalize(element.getAttribute('type') || element.type, 40).toLowerCase();
    const isField = tag === 'input' || tag === 'textarea' || tag === 'select';
    const editable = !isField && element.isContentEditable;
    const container = holdsControls.has(element) || scrollers.has(element);
    let label = normalize(element.getAttribute('aria-label'));
    if (!label && element.getAttribute('aria-labelledby')) {
      const root = element.getRootNode();
      label = normalize(element.getAttribute('aria-labelledby').split(/\s+/)
        .map((id) => { const named = root.getElementById ? root.getElementById(id) : null; return named ? named.innerText || named.textContent : ''; })
        .join(' '));
    }
    if (!label && element.labels) label = normalize(Array.from(element.labels).map((item) => item.innerText).join(' '));
    // A short control whose text is its name is written once, as the marker.
    // Anything longer, or holding other controls, is followed by its content.
    let leaf = isField || editable;
    if (!isField && !editable && !container) {
      const inner = normalize(element.innerText, 400);
      if (!label && inner.length <= 160) { label = inner; leaf = true; }
      else if (label && (!inner || (inner.length <= 160 && label.toLowerCase().includes(inner.toLowerCase())))) leaf = true;
    }
    if (!label && tag === 'input' && ['submit', 'button', 'reset'].includes(inputType)) {
      // The author's caption attribute, never the live value property.
      label = normalize(element.getAttribute('value') || (inputType === 'submit' ? 'Submit' : inputType === 'reset' ? 'Reset' : ''));
    }
    if (!label) label = normalize(element.getAttribute('title') || element.getAttribute('alt'));
    if (!label && !isField && element.querySelector) {
      // Icon-only controls: an image's alt text or an SVG title names them.
      const image = element.querySelector('img[alt]:not([alt=""]), svg[aria-label], svg title');
      if (image) label = normalize(image.getAttribute('alt') || image.getAttribute('aria-label') || image.textContent);
    }
    const placeholder = normalize(element.getAttribute('placeholder'), 160);
    if (!label && isField) label = placeholder || normalize(element.getAttribute('name'));
    const flags = [];
    if (placeholder && placeholder !== label) flags.push('placeholder=' + quote(placeholder));
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') flags.push('disabled');
    if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) flags.push(element.checked ? 'checked' : 'unchecked');
    else {
      const checked = element.getAttribute('aria-checked');
      if (checked === 'true') flags.push('checked');
      else if (checked === 'mixed') flags.push('mixed');
      else if (checked === 'false') flags.push('unchecked');
    }
    if (element.getAttribute('aria-selected') === 'true') flags.push('selected');
    if (element.getAttribute('aria-pressed') === 'true') flags.push('pressed');
    const expanded = element.getAttribute('aria-expanded');
    if (expanded === 'true') flags.push('expanded');
    else if (expanded === 'false') flags.push('collapsed');
    if (sensitiveControl(element)) flags.push('sensitive');
    const textEntry = editable || tag === 'textarea'
      || (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'hidden', 'image'].includes(inputType));
    if (textEntry && element.readOnly) flags.push('readonly');
    if (tag === 'select') {
      if (element.multiple) flags.push('multiple');
      const options = Array.from(element.options || []);
      const shown = options.slice(0, 30).map((option) => quote(normalize(option.label || option.text, 80)));
      if (shown.length) flags.push('options:' + shown.join(',') + (options.length > shown.length ? ' +' + (options.length - shown.length) + ' more' : ''));
      else flags.push('no options');
    }
    let href = '';
    if (tag === 'a' && element.href) {
      try {
        const parsed = new URL(element.href, location.href);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          parsed.username = ''; parsed.password = '';
          href = (${displayBrowserUrl.toString()})(parsed.toString());
        }
      } catch { /* omit malformed link */ }
    }
    if (href) flags.push('href=' + href.replace(/\[/g, '%5B').replace(/\]/g, '%5D').replace(/"/g, '%22'));
    // Every control takes its whole-page number, shown or not, so an on-screen
    // read and a whole-page read of the same document name it alike.
    refCount += 1;
    const ref = 'e' + (REF_BASE + refCount);
    const row = {
      ref,
      identity: identityFor(element),
      documentToken: identities.token,
      path,
      signature: { tag, type: inputType, role, label: labelFor(element) },
      ...(href ? { href } : {}),
    };
    const kind = kindOf(element, tag, role, inputType);
    return { leaf, row, marker: '[' + ref + ' ' + kind + (label ? ' ' + quote(label) : '') + (flags.length ? ' ' + flags.join(' ') : '') + ']' };
  };
  // Read each visible text node once, in reading order, including table
  // cells, ordinary divs and open shadow roots, and write each interactive
  // element where it appears. Headings and list items keep Markdown prefixes;
  // rows and blocks keep line breaks and cells keep tabs.
  const parts = [];
  const emitted = new Set();
  // On-screen reads skip what lies outside the viewport and count it by side.
  const view = typeof window === 'undefined' ? globalThis : window;
  const VIEW_HEIGHT = Number(view.innerHeight) || 0;
  const VIEW_WIDTH = Number(view.innerWidth) || 0;
  const offscreen = { above: { chars: 0, controls: 0 }, below: { chars: 0, controls: 0 } };
  const placeOf = (rect, inherited) => {
    // Without a known viewport nothing can be called off screen.
    if (!VIEW_HEIGHT || !VIEW_WIDTH) return 'in';
    if (!rect || (rect.width <= 0 && rect.height <= 0)) return inherited;
    if (rect.bottom <= 0) return 'above';
    if (rect.top >= VIEW_HEIGHT || rect.right <= 0 || rect.left >= VIEW_WIDTH) return 'below';
    return 'in';
  };
  // The result of an action often appears away from the control: an alert at
  // the top of the page, a dialog. These regions are read wherever they are.
  const LIVE_ROLES = new Set(['alert', 'alertdialog', 'status', 'dialog']);
  const liveRegion = (node, role) => LIVE_ROLES.has(role)
    || ['assertive', 'polite'].includes(node.getAttribute('aria-live'))
    || (node.tagName === 'DIALOG' && node.hasAttribute('open'));
  const emit = (element, shown = true, place = 'in') => {
    if (emitted.has(element)) return null;
    emitted.add(element);
    const described = describe(element);
    if (!described) return null;
    if (!shown) {
      offscreen[place === 'above' ? 'above' : 'below'].controls += 1;
      return described;
    }
    rows.push(described.row);
    // Spaces keep an inline control apart from neighbouring text; the
    // whitespace pass below drops them at line edges.
    parts.push(' \u0001' + described.marker + '\u0002 ');
    return described;
  };
  const skippedTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  const fieldTags = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
  const stack = document.body ? [{ node: document.body, hidden: false, place: 'in', live: false }] : [];
  const visited = new Set();
  while (stack.length) {
    const entry = stack.pop();
    if (entry.separator !== undefined) { parts.push(entry.separator); continue; }
    const node = entry.node;
    if (visited.has(node)) continue;
    visited.add(node);
    if (node.nodeType === 3) {
      if (entry.hidden) continue;
      const value = neutralize(String(node.nodeValue || '').replace(/[\u0000-\u0020\u007f]+/g, ' '));
      if (VIEWPORT && !entry.live && entry.place !== 'in') offscreen[entry.place === 'above' ? 'above' : 'below'].chars += value.trim().length;
      else parts.push(value);
      continue;
    }
    if (!(node instanceof Element)) continue;
    if (skippedTags.has(node.tagName)) continue;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.contentVisibility === 'hidden') {
      // A hidden file input, or one inside a hidden block, still takes an
      // upload; give it a ref here, on screen or not.
      if (marked.has(node)) emit(node);
      if (node.querySelectorAll) for (const input of node.querySelectorAll('input[type="file" i]')) if (marked.has(input)) emit(input);
      continue;
    }
    const hidden = style.visibility === 'hidden' || style.visibility === 'collapse';
    const role = node.getAttribute('role');
    const live = entry.live || (VIEWPORT && liveRegion(node, role));
    const place = VIEWPORT ? placeOf(node.getBoundingClientRect(), entry.place) : 'in';
    const shown = !VIEWPORT || live || place === 'in';
    if (node.tagName === 'IFRAME' || node.tagName === 'FRAME') {
      const rect = node.getBoundingClientRect();
      if (shown && !hidden && rect.width >= 40 && rect.height >= 20) parts.push('\u0003' + identityFor(node) + '\u0004');
      continue;
    }
    const heading = /^H[1-6]$/.test(node.tagName) ? Number(node.tagName[1])
      : role === 'heading' ? Math.min(6, Math.max(1, Number(node.getAttribute('aria-level')) || 2)) : 0;
    const separator = heading ? '\n'
      : (node.tagName === 'LI' || role === 'listitem') ? '\n'
      : (style.display === 'table-cell' || role === 'cell' || role === 'gridcell' || role === 'columnheader' || role === 'rowheader') ? '\t'
      : (node.tagName === 'BR' || ['block', 'flex', 'grid', 'list-item', 'table-row'].includes(style.display) || role === 'row') ? '\n' : '';
    if (separator) parts.push(separator);
    if (shown && heading) parts.push('#'.repeat(heading) + ' ');
    else if (shown && (node.tagName === 'LI' || role === 'listitem')) parts.push('- ');
    const described = marked.has(node) ? emit(node, shown, place) : null;
    if ((described && described.leaf) || fieldTags.has(node.tagName) || node.isContentEditable) {
      if (separator) parts.push(separator);
      continue;
    }
    if (separator) stack.push({ separator });
    // A shadow host's rendered children replace its light DOM. Slots expose
    // assigned nodes, with the ordinary fallback when nothing is assigned.
    let children = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
    if (node.tagName === 'SLOT') {
      const assigned = node.assignedNodes({ flatten: true });
      if (assigned.length) children = assigned;
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], hidden, place, live });
  }
  const joined = parts.join('')
    .replace(/ *\t */g, '\t')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\t{2,}/g, '\t')
    .replace(/ {2,}/g, ' ')
    .replace(/^(?:#{1,6}|-) *$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  // Markers and frame placeholders were delimited by control characters,
  // which page text cannot contain (stripped above). Record where each one
  // lands so a window never splits a marker.
  let text = '';
  const markers = [];
  const slots = [];
  const pattern = /\u0001([^\u0002]*)\u0002|\u0003(\d+)\u0004/g;
  let last = 0;
  for (let match = pattern.exec(joined); match; match = pattern.exec(joined)) {
    text += joined.slice(last, match.index);
    last = pattern.lastIndex;
    if (match[1] !== undefined) {
      markers.push({ start: text.length, end: text.length + match[1].length });
      text += match[1];
    } else {
      slots.push({ identity: Number(match[2]), offset: text.length });
      text += '\n';
    }
  }
  text += joined.slice(last);
  const total = text.length;
  let from = Math.min(TEXT_FROM, total);
  for (const marker of markers) if (marker.start < from && from < marker.end) { from = marker.start; break; }
  let end = Math.min(total, from + MAX_TEXT);
  for (const marker of markers) if (marker.start < end && end < marker.end) { end = marker.start > from ? marker.start : marker.end; break; }
  // Never leave half of a surrogate pair at the end of the window.
  if (end > from && end < total) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  }
  // An on-screen read is one piece: it is not paged, and its closing line
  // says what lies off screen (counts approximate; observe reads it all).
  const note = !VIEWPORT ? '' : (() => {
    const side = (name, count) => {
      const amounts = [count.chars ? 'about ' + count.chars + ' characters' : '',
        count.controls ? count.controls + (count.controls === 1 ? ' control' : ' controls') : ''].filter(Boolean);
      return amounts.length ? amounts.join(' and ') + ' ' + name : '';
    };
    const sides = [side('above', offscreen.above), side('below', offscreen.below)].filter(Boolean);
    if (!sides.length && end >= total) return '';
    return '\n[on screen only; off screen: ' + (sides.join(', ') || 'more below') + '. observe reads the whole page]';
  })();
  return {
    ok: true,
    title,
    text: text.slice(from, end) + note,
    text_offset: from,
    text_total: total,
    text_next_offset: !VIEWPORT && end < total ? end : null,
    text_truncated: end < total,
    elements: rows.filter((row, index) => markers[index].start >= from && markers[index].end <= end),
    frames: slots.filter((slot) => slot.offset >= from && slot.offset < end)
      .map((slot) => ({ identity: slot.identity, offset: slot.offset - from })),
    ref_end: REF_BASE + refCount,
    ...(VIEWPORT ? { scope: 'viewport' } : {}),
  };
})()
`;
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Page-world function `(target, x, y) => cover | null`: what covers `target`
 *  at (x, y). From the topmost element there it walks up, stopping at the
 *  target's own ancestors, to the nearest dialog, else the nearest fixed or
 *  sticky layer, else the outermost covering ancestor. A layer with no
 *  controls (a bare backdrop) defers to the page's open dialog. Lists up to
 *  six visible controls with the controller identity an observe gave them; it
 *  assigns none, so the host only names refs the model has read. Null when
 *  the topmost element is the target's own ancestor (the target takes no
 *  pointer input). Labels are page text. */
export const WEB_ASSIST_COVER_FUNCTION = String.raw`(target, x, y) => {
  const normalize = (value, cap) => String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap);
  const parentOf = (node) => {
    const parent = node.parentNode;
    if (parent instanceof ShadowRoot) return parent.host;
    return parent instanceof Element ? parent : null;
  };
  const doc = target.ownerDocument || document;
  let hit = doc.elementFromPoint(x, y);
  while (hit && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  const holders = new Set();
  for (let node = target; node; node = parentOf(node)) holders.add(node);
  if (!hit || holders.has(hit)) return null;
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(element);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };
  const dialogLike = (element) => {
    const role = String(element.getAttribute('role') || '').toLowerCase();
    return role === 'dialog' || role === 'alertdialog' || element.getAttribute('aria-modal') === 'true'
      || (element.tagName === 'DIALOG' && element.open);
  };
  let layer = null, kind = '', top = hit;
  for (let node = hit, depth = 0; node && !holders.has(node) && depth < 40; node = parentOf(node), depth++) {
    top = node;
    if (dialogLike(node)) { layer = node; kind = 'dialog'; break; }
    if (!layer) {
      const position = getComputedStyle(node).position;
      if (position === 'fixed' || position === 'sticky') { layer = node; kind = position === 'fixed' ? 'overlay' : 'sticky bar'; }
    }
  }
  if (!layer) { layer = top; kind = top.tagName === 'IFRAME' || top.tagName === 'FRAME' ? 'frame' : 'element'; }
  const SELECTOR = 'button, a[href], input[type=button], input[type=submit], input[type=reset], input[type=checkbox], '
    + '[role=button], [role=link], [role=menuitem], [role=checkbox], [role=switch], [role=tab]';
  const buttonLike = (element) => element.tagName === 'BUTTON' || element.tagName === 'INPUT' || element.getAttribute('role') === 'button';
  const controlsOf = (root) => {
    const found = Array.from(root.querySelectorAll(SELECTOR)).filter(visible);
    if (root.matches(SELECTOR) && visible(root)) found.unshift(root);
    // A banner's choices first, then its links.
    return [...found.filter(buttonLike), ...found.filter((element) => !buttonLike(element))].slice(0, 6);
  };
  let controls = controlsOf(layer);
  if (!controls.length) {
    const open = Array.from(doc.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]'))
      .filter((element) => !holders.has(element) && visible(element)).reverse()
      .find((element) => controlsOf(element).length);
    if (open) { layer = open; kind = 'dialog'; controls = controlsOf(open); }
  }
  const textOf = (id) => {
    const root = layer.getRootNode();
    const element = root && root.getElementById ? root.getElementById(id) : doc.getElementById(id);
    return element ? element.innerText : '';
  };
  const heading = layer.querySelector('h1, h2, h3, h4, h5, h6, [role=heading]');
  const label = normalize(layer.getAttribute('aria-label')
    || String(layer.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(textOf).join(' ')
    || (heading && heading.innerText)
    || layer.getAttribute('title')
    || layer.innerText, 100);
  const kindOf = (element) => {
    const role = normalize(element.getAttribute('role'), 40);
    if (role && !['presentation', 'none', 'generic'].includes(role)) return role;
    if (element.tagName === 'A') return 'link';
    if (element.tagName === 'INPUT') return element.type === 'checkbox' ? 'checkbox' : 'button';
    return element.tagName.toLowerCase();
  };
  const nodes = globalThis.__orkasBrowserNodes;
  return {
    kind, label, token: nodes ? nodes.token : '',
    controls: controls.map((element) => ({
      identity: (nodes && nodes.nodes.get(element)) || 0,
      kind: kindOf(element),
      label: normalize(element.getAttribute('aria-label') || element.innerText || element.value
        || element.getAttribute('title') || element.getAttribute('alt'), 60),
    })),
  };
}`;

const COVER_KINDS = new Set(['dialog', 'overlay', 'sticky bar', 'frame', 'element']);

/** What the model reads when a control is covered: the layer and its
 *  controls, each written as its marker when the current read showed it.
 *  `refFor` maps a page identity to a ref of the current read in the frame
 *  that was described. Labels are page text, quoted and marker-neutralized. */
export function describeWebAssistCover(
  raw: unknown,
  refFor: (identity: number, token: string) => string | undefined,
): { covered_by: string; error: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cover = raw as { kind?: unknown; label?: unknown; token?: unknown; controls?: unknown };
  const quote = (value: unknown, cap: number) => JSON.stringify(neutralizeWebAssistMarkers(
    String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, cap)));
  const kind = COVER_KINDS.has(String(cover.kind)) ? String(cover.kind) : 'element';
  const label = String(cover.label ?? '').trim();
  const token = typeof cover.token === 'string' ? cover.token : '';
  let named = 0;
  const controls = (Array.isArray(cover.controls) ? cover.controls : []).slice(0, 6)
    .filter((control): control is { identity?: unknown; kind?: unknown; label?: unknown } => !!control && typeof control === 'object')
    .map(control => {
      const identity = Number(control.identity);
      const ref = Number.isSafeInteger(identity) && identity > 0 ? refFor(identity, token) : undefined;
      const marker = `${String(control.kind ?? '').replace(/[^\w :-]/gu, '').slice(0, 40) || 'control'} ${quote(control.label, 60)}`;
      if (ref) named += 1;
      return ref ? `[${ref} ${marker}]` : marker;
    });
  return {
    covered_by: `${kind}${label ? ` ${quote(label, 100)}` : ''}${controls.length ? `; controls: ${controls.join(', ')}` : ''}`,
    error: named
      ? 'Another element covers this control (covered_by). Use one of its controls to close or answer it, then retry.'
      : controls.length
        ? 'Another element covers this control (covered_by); its controls are not in the current read. Observe the page, close or answer it, then retry.'
        : 'Another element covers this control (covered_by). Observe the page to find how to close it, or press Escape.',
  };
}

export function buildWebAssistActionScript(input: {
  ref?: WebAssistStoredElementRef;
  action: WebAssistPageAction | 'read_value' | 'options';
  values?: string[];
  optionOffset?: number;
  text?: string;
  textOffset?: number;
  direction?: 'up' | 'down' | 'top' | 'bottom' | 'left' | 'right';
  /** A batch step after one that changed the page: the element must still
   *  carry the label it was read with, not only the same node identity. */
  strictLabel?: boolean;
}, scope: WebAssistPageScope = 'browser', options: {
  /** Prepare a checked pointer target for the host's native input path. */
  preparePointer?: boolean;
} = {}): string {
  const payload = scriptJson(input);
  return String.raw`
(() => {
  const request = ${payload};

  const preparePointer = ${options.preparePointer === true};
  const normalize = (value, cap = 240) => String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, cap);
  const resolvePath = (path) => {
    let node = document;
    for (const segment of path) {
      if (segment === -1) {
        if (!node || !node.shadowRoot) return null;
        node = node.shadowRoot;
        continue;
      }
      if (!node || !node.children || !node.children[segment]) return null;
      node = node.children[segment];
    }
    return node instanceof Element ? node : null;
  };
  const labelFor = (element) => {
    const labels = element.labels ? Array.from(element.labels).map((label) => label.innerText) : [];
    return normalize(
      element.getAttribute('aria-label')
      || labels.join(' ')
      || (element.tagName !== 'TEXTAREA' && !element.isContentEditable ? element.innerText : '')
      || element.getAttribute('title')
      || element.getAttribute('placeholder')
      || element.getAttribute('alt')
      || element.getAttribute('name')
      || element.tagName,
    );
  };
  const sensitiveControl = (element) => {
    const type = String(element.type || '').toLowerCase();
    const autocomplete = String(element.autocomplete || element.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).filter(Boolean);
    return type === 'password'
      || autocomplete.includes('current-password')
      || autocomplete.includes('new-password')
      || autocomplete.includes('one-time-code')
      || autocomplete.some((token) => token.startsWith('cc-'));
  };
  if (request.action === 'scroll' && !request.ref) {
    const distance = Math.max(240, Math.floor(window.innerHeight * 0.72));
    if (request.direction === 'top') window.scrollTo({ top: 0, behavior: 'instant' });
    else if (request.direction === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
    else window.scrollBy({ top: ['left', 'right'].includes(request.direction) ? 0 : request.direction === 'up' ? -distance : distance, left: request.direction === 'left' ? -distance : request.direction === 'right' ? distance : 0, behavior: 'instant' });
    return { ok: true, outcome: 'acted', action: request.action };
  }
  if (request.ref?.documentToken && request.ref.documentToken !== globalThis.__orkasBrowserNodes?.token) return { ok: false, code: 'stale_element', error: 'The page changed; observe it again.' };
  const element = request.ref.identity
    ? globalThis.__orkasBrowserNodes?.refs.get(request.ref.identity)?.deref()
    : resolvePath(request.ref.path);
  if (!element || element.isConnected === false) return { ok: false, code: 'stale_element', error: 'The page changed; observe it again.' };
  const current = {
    tag: element.tagName.toLowerCase(),
    type: normalize(element.getAttribute('type') || element.type, 40).toLowerCase(),
    role: normalize(element.getAttribute('role'), 40),
    label: labelFor(element),
  };
  const expected = request.ref.signature;
  if (current.tag !== expected.tag || current.type !== expected.type || current.role !== expected.role
      || ((!request.ref.identity || request.strictLabel) && expected.label && current.label !== expected.label)) {
    return { ok: false, code: 'stale_element', error: 'The page changed; observe it again.' };
  }
  const fieldValidation = (includeConstraints = false) => {
    if (!['input', 'textarea', 'select'].includes(current.tag) || sensitiveControl(element) || !element.willValidate) return {};
    const validity = element.validity;
    if (typeof validity?.valid !== 'boolean') return {};
    // Reading ValidityState does not dispatch the invalid event or show a validation bubble.
    const reasons = ['valueMissing', 'typeMismatch', 'patternMismatch', 'tooLong', 'tooShort',
      'rangeUnderflow', 'rangeOverflow', 'stepMismatch', 'badInput', 'customError'].filter(reason => validity[reason]);
    const pageText = (value, limit) => {
      const text = String(value ?? '').slice(0, limit + 1).replace(/\[(?=\/?(?:e\d|frame\b))/gu, '\uFF3B');
      return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
    };
    const constraints = {};
    if ((includeConstraints || validity.valueMissing) && element.required) constraints.required = true;
    for (const [attribute, reason] of [['min', 'rangeUnderflow'], ['max', 'rangeOverflow'], ['step', 'stepMismatch'],
      ['minlength', 'tooShort'], ['maxlength', 'tooLong'], ['pattern', 'patternMismatch']]) {
      if (!includeConstraints && !validity[reason]) continue;
      const value = pageText(element.getAttribute(attribute), attribute === 'pattern' ? 160 : 64);
      if (value) constraints[attribute] = value;
    }
    const message = validity.valid ? '' : pageText(element.validationMessage, 240);
    return { field_validation: { valid: validity.valid,
      ...(reasons.length ? { reasons } : {}),
      ...(Object.keys(constraints).length ? { constraints } : {}),
      ...(message ? { message } : {}) }, untrusted_content: true };
  };
  const optionDisabled = option => option.disabled
    || (option.parentElement?.tagName === 'OPTGROUP' && option.parentElement.disabled);
  if (request.action === 'options') {
    if (current.tag !== 'select' || sensitiveControl(element)) return { ok: false, code: 'unsupported_element', error: 'This control does not expose selectable options.' };
    const start = Math.min(Number(request.optionOffset || 0), element.options.length);
    const options = Array.from(element.options).slice(start, start + 80).map((option, index) => ({ index: start + index, label: normalize(option.label || option.text, 160), value: option.value, selected: option.selected, disabled: optionDisabled(option) }));
    return { ok: true, options, multiple: element.multiple, option_count: element.options.length, option_next_offset: start + options.length < element.options.length ? start + options.length : null, untrusted_content: true };
  }
  if (request.action === 'read_value') {
    if (sensitiveControl(element) || (current.tag === 'input' && ['hidden', 'file'].includes(current.type))) {
      return { ok: false, code: 'value_not_readable', error: 'This field does not expose its value.' };
    }
    if (!['input', 'textarea', 'select'].includes(current.tag) && !element.isContentEditable) {
      return { ok: false, code: 'unsupported_element', error: 'This control has no form value.' };
    }
    const value = String(element.isContentEditable ? element.innerText : element.value);
    const offset = Number(request.textOffset || 0);
    if (offset > value.length) return { ok: false, code: 'invalid_offset', value_total: value.length, error: 'The offset is past the field value.' };
    const text = value.slice(offset, offset + 6000);
    const end = offset + text.length;
    return { ok: true, value: text, value_offset: offset, value_total: value.length,
      value_next_offset: end < value.length ? end : null, value_truncated: end < value.length,
      ...(current.tag === 'select' ? { selected_options: Array.from(element.selectedOptions || []).slice(0, 30).map(option => normalize(option.label || option.text, 160)) } : {}),
      ...(offset === 0 ? fieldValidation(true) : {}),
      untrusted_content: true };
  }
  if (request.action === 'scroll') {
    const distance = Math.max(240, Math.floor(element.clientHeight * 0.72));
    if (request.direction === 'top') element.scrollTo({ top: 0, behavior: 'instant' });
    else if (request.direction === 'bottom') element.scrollTo({ top: element.scrollHeight, behavior: 'instant' });
    else element.scrollBy({ top: ['left', 'right'].includes(request.direction) ? 0 : request.direction === 'up' ? -distance : distance, left: request.direction === 'left' ? -distance : request.direction === 'right' ? distance : 0, behavior: 'instant' });
    return { ok: true, outcome: 'acted', action: 'scroll' };
  }
  if (element.disabled || element.getAttribute('aria-disabled') === 'true') {
    return { ok: false, code: 'element_disabled', error: 'This element is disabled.' };
  }
  element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const describeCover = ${WEB_ASSIST_COVER_FUNCTION};
  const pointerTarget = () => {
    const rect = element.getBoundingClientRect();
    const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right), bottom = Math.min(window.innerHeight, rect.bottom);
    if (right <= left || bottom <= top) return { ok: false, code: 'element_not_visible', error: 'The control is not visible in the page.' };
    const x = (left + right) / 2, y = (top + bottom) / 2;
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!hit || (hit !== element && !element.contains(hit))) {
      let cover = null;
      try { cover = describeCover(element, x, y); } catch {}
      return { ok: false, code: 'element_obscured', error: 'Another element covers this control.', ...(cover ? { cover } : {}) };
    }
    return { ok: true, pointer: { x, y, width: window.innerWidth, height: window.innerHeight } };
  };
  if (['click', 'drag', 'hover', 'double_click', 'right_click'].includes(request.action)) {
    if (preparePointer) return pointerTarget();
    if (request.action === 'drag') return { ok: false, code: 'invalid_action', error: 'Drag requires native page input.' };
    element.focus();
    element.click();
    return { ok: true, outcome: 'acted', action: request.action };
  }
  if (request.action === 'press') { element.focus(); return { ok: true, outcome: 'focused' }; }
  if (request.action === 'upload') {
    if (current.tag !== 'input' || current.type !== 'file') return { ok: false, code: 'unsupported_element', error: 'This control is not a file input.' };
    return element;
  }
  if (request.action === 'fill') {
    const text = String(request.text == null ? '' : request.text);
    const inputFillable = current.tag === 'input'
      && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'hidden', 'image'].includes(current.type);
    if (!inputFillable && current.tag !== 'textarea' && !element.isContentEditable) {
      return { ok: false, code: 'unsupported_element', error: 'This field cannot be filled.' };
    }
    if (element.readOnly) return { ok: false, code: 'element_readonly', error: 'This field is read-only.' };
    // Focus handlers can restore a controlled field from its component state.
    // Focus first, then recheck the target before changing any text.
    element.focus();
    const active = element.getRootNode().activeElement;
    if (active !== element || !element.isConnected
        || element.disabled || element.readOnly || String(element.type || '').toLowerCase() !== current.type) {
      return { ok: false, code: 'stale_element', error: 'The field changed while focusing; observe it again.' };
    }
    const textEntry = current.tag === 'textarea' || element.isContentEditable
      || (current.tag === 'input' && ['text', 'password', 'search', 'tel', 'url', 'email', 'number'].includes(current.type));
    if (current.tag === 'textarea' && text.length > 2000) {
      // Large multiline insertText commands repeatedly relayout textareas.
      // Use the native value setter and the input event consumed by controlled fields.
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(element, text);
      element.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
    } else if (textEntry) {
      if (element.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      } else element.select();
      // Chromium's editing command emits the native InputEvent understood by
      // controlled inputs and editors. It stays in this reviewed, synchronous
      // script so a focus change cannot redirect a later host insertText call.
      // A single multiline insertText repeatedly lays out each new paragraph.
      // Escaped plain text via insertHTML keeps Chromium's native editing events
      // and undo transaction while parsing all long-editor line breaks together.
      const longEditor = element.isContentEditable && text.length > 2000;
      const insertion = longEditor
        ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')
        : text;
      const edited = document.execCommand(text ? (longEditor ? 'insertHTML' : 'insertText') : 'delete', false, insertion);
      if (!edited) return { ok: false, code: 'fill_rejected', error: 'The page did not accept the edit; observe it again.' };
    } else if (current.tag === 'textarea' || current.tag === 'input') {
      const proto = current.tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (!setter) return { ok: false, code: 'unsupported_element', error: 'This field cannot be filled.' };
      setter.call(element, text);
      element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    } else {
      return { ok: false, code: 'unsupported_element', error: 'This field cannot be filled.' };
    }
    element.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return Promise.resolve().then(() => {
      const actual = element.isContentEditable ? element.innerText : element.value;
      const validation = element.isConnected ? fieldValidation() : {};
      if (!element.isConnected || actual !== text) {
        return { ok: false, code: 'fill_rejected', error: 'The page did not retain the requested text; observe it again.', ...validation };
      }
      return { ok: true, outcome: 'acted', action: request.action, ...validation };
    });
  }
  if (request.action === 'select') {
    if (current.tag !== 'select') return { ok: false, code: 'unsupported_element', error: 'This is not a select field.' };
    const requested = Array.isArray(request.values) ? request.values : [String(request.text == null ? '' : request.text)];
    if (!requested.length || (!element.multiple && requested.length !== 1)) return { ok: false, code: 'invalid_selection', error: 'Choose one option unless this field allows multiple selections.' };
    const options = Array.from(element.options || []);
    const selected = [];
    for (const value of requested) {
      const exact = options.filter(option => option.value === value);
      const matches = exact.length ? exact : options.filter(option => normalize(option.label || option.text, 160) === value);
      if (matches.length !== 1) return { ok: false, code: 'option_not_unique', error: 'Use one exact option value from options.' };
      if (optionDisabled(matches[0])) return { ok: false, code: 'element_disabled', error: 'This option is disabled.' };
      selected.push(matches[0]);
    }
    for (const option of options) option.selected = selected.includes(option);
    element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    element.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return Promise.resolve().then(() => {
      const actual = Array.from(element.options || []).filter(option => option.selected);
      const validation = element.isConnected ? fieldValidation() : {};
      if (!element.isConnected || actual.length !== selected.length || selected.some(option => !actual.includes(option))) return { ok: false, code: 'selection_rejected', error: 'The page did not retain the requested selection.', ...validation };
      return { ok: true, outcome: 'acted', action: request.action, ...validation };
    });
  }
  if (request.action === 'check' || request.action === 'uncheck') {
    if (current.tag !== 'input' || !['checkbox', 'radio'].includes(current.type)) {
      return { ok: false, code: 'unsupported_element', error: 'This is not a checkbox or radio control.' };
    }
    const desired = request.action === 'check';
    if (current.type === 'radio' && !desired) {
      return { ok: false, code: 'unsupported_element', error: 'A radio control cannot be unchecked directly.' };
    }
    if (Boolean(element.checked) !== desired) {
      if (preparePointer) return pointerTarget();
      element.click();
    }
    return { ok: true, outcome: 'acted', action: request.action };
  }
  return { ok: false, code: 'invalid_action', error: 'Unsupported page action.' };
})()
`;
}

/** Whether a ref's element has left the page: detached, hidden or without
 *  size, or its document replaced. Reads only; the ref is host data. */
export function buildWebAssistElementGoneScript(ref: { identity?: number; documentToken?: string }): string {
  const identity = Number.isSafeInteger(ref.identity) ? Number(ref.identity) : 0;
  const token = scriptJson(typeof ref.documentToken === 'string' ? ref.documentToken : '');
  return String.raw`
(() => {
  const nodes = globalThis.__orkasBrowserNodes;
  const token = ${token};
  if (!nodes || (token && nodes.token !== token)) return true;
  const ref = nodes.refs.get(${identity});
  const element = ref && ref.deref();
  if (!element || !element.isConnected) return true;
  const style = getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden') return true;
  const rect = element.getBoundingClientRect();
  return rect.width === 0 && rect.height === 0;
})()
`;
}

/** Time since the page's DOM last changed, from an observer this script
 *  installs on first use in the controller world (zero right after). */
export const WEB_ASSIST_DOM_ACTIVITY_SCRIPT = String.raw`
(() => {
  let tracker = globalThis.__orkasDomActivity;
  if (!tracker) {
    tracker = { last: performance.now(), observing: false };
    try {
      new MutationObserver(() => { tracker.last = performance.now(); })
        .observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true });
      tracker.observing = true;
    } catch (error) { tracker.observing = false; }
    Object.defineProperty(globalThis, '__orkasDomActivity', { value: tracker, configurable: true });
  }
  return {
    observing: tracker.observing,
    idle_ms: Math.round(performance.now() - tracker.last),
    // Hidden documents run throttled timers, so their quiet is not stillness.
    visible: document.visibilityState === 'visible',
    complete: document.readyState === 'complete',
  };
})()
`;

export function buildWebAssistTextConditionScript(text: string): string {
  const expected = scriptJson(text);
  return String.raw`
(() => {
  const expected = String(${expected}).replace(/\s+/g, ' ').trim();
  const body = String(document.body && document.body.innerText || '').replace(/\s+/g, ' ').trim();
  return expected.length > 0 && body.includes(expected);
})()
`;
}

const REF_PATTERN = /^e[1-9][0-9]{0,8}$/u;

/** Host-side twin of the page script's guard: page-supplied text placed in an
 *  observation (a dialog message) cannot forge an element or frame marker. */
export function neutralizeWebAssistMarkers(value: string): string {
  return value.replace(/\[(?=\/?(?:e\d|frame\b))/gu, '\uFF3B');
}

/** Page text plus inlined frames: the window, up to six 2,000-character
 *  frames and their headers. A larger payload did not come from the script. */
const MAX_OBSERVED_TEXT = 64_000;

export function sanitizeWebAssistObservation(
  raw: unknown,
  pageId: string,
  displayUrl: string,
): {
  publicSnapshot: Record<string, unknown>;
  refs: Map<string, WebAssistStoredElementRef>;
  /** Every link this observation actually showed. A later navigation to one of
   *  them followed the page; a destination absent from this set was composed by
   *  the caller, which is the shape an exfiltration attempt has to take. */
  hrefs: Set<string>;
} | null {
  if (!raw || typeof raw !== 'object' || (raw as { ok?: unknown }).ok !== true) return null;
  const source = raw as Partial<WebAssistRawObservation>;
  const rows = Array.isArray(source.elements) ? source.elements : [];
  const refs = new Map<string, WebAssistStoredElementRef>();
  const hrefs = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.ref !== 'string' || !REF_PATTERN.test(row.ref) || !Array.isArray(row.path) || !row.signature) continue;
    const href = typeof row.href === 'string' ? row.href.trim() : '';
    if (href) hrefs.add(href);
    refs.set(row.ref, {
      ...(Number.isInteger(row.identity) ? { identity: row.identity, documentToken: row.documentToken } : {}),
      path: row.path.filter((part) => Number.isInteger(part)).slice(0, 80),
      signature: {
        tag: String(row.signature.tag || '').slice(0, 40),
        type: String(row.signature.type || '').slice(0, 40),
        role: String(row.signature.role || '').slice(0, 40),
        label: String(row.signature.label || '').slice(0, 240),
      },
      ...(typeof row.frameId === 'string' && row.frameId && row.frameId.length <= 128 ? { frameId: row.frameId } : {}),
    });
  }
  return {
    publicSnapshot: {
      page_id: pageId,
      title: String(source.title || '').slice(0, 240),
      display_url: displayUrl,
      ...(source.document_kind === 'non_html'
        ? {
          document_kind: 'non_html',
          content_type: String(source.content_type || '').slice(0, 80),
        }
        : {}),
      ...(source.scope === 'viewport' ? { scope: 'viewport' } : {}),
      text: String(source.text || '').slice(0, MAX_OBSERVED_TEXT),
      text_offset: Math.max(0, Math.floor(Number(source.text_offset)) || 0),
      text_total: Math.max(0, Math.floor(Number(source.text_total)) || 0),
      text_truncated: source.text_truncated === true,
      ...(Number.isFinite(Number(source.text_next_offset)) && source.text_next_offset !== null
        ? { text_next_offset: Math.max(0, Math.floor(Number(source.text_next_offset))) }
        : {}),
      untrusted_content: true,
    },
    refs,
    hrefs,
  };
}

/** `[e12 button "Save" placeholder="…" href=…]`; quoted values may hold `]`. */
const MARKER_PATTERN = /\[e[1-9][0-9]* (?:"(?:[^"\\\n]|\\.)*"|[^\]"\n])*\]/gu;
/** An inlined child frame; it replaced a one-newline placeholder in the page text. */
const FRAME_BLOCK_PATTERN = /\n\[frame [^\n]*\]\n[\s\S]*?\n\[\/frame\]\n/gu;

/** Size a full observation the way read_files sizes a page: the result the
 *  model receives stays within `budget` estimated tokens. Everything except
 *  the page text is kept and the text is cut at the largest point that fits,
 *  never inside an element marker. An inlined frame moves whole to the next
 *  window, unless it opens this one; then it is cut and names its frame_id.
 *  `text_next_offset` is an offset in the observed document, which an
 *  inlined frame occupies as one character. */
export function fitWebAssistObservation(
  result: Record<string, unknown>,
  budget: number,
): Record<string, unknown> {
  const limit = Math.max(0, Math.floor(budget));
  const cost = (value: Record<string, unknown>) => estimateToolResultTokens(JSON.stringify(value));
  if (cost(result) <= limit) return result;
  const text = typeof result.text === 'string' ? result.text : '';
  const textOffset = Number(result.text_offset) || 0;
  const blocks = [...text.matchAll(FRAME_BLOCK_PATTERN)].map(match => ({
    start: match.index!,
    end: match.index! + match[0].length,
    bodyStart: match.index! + match[0].indexOf(']\n') + 2,
    frameId: /frame_id=([^\s\]]+)/u.exec(match[0].slice(0, match[0].indexOf(']\n') + 1))?.[1] || '',
  }));
  const markers = [...text.matchAll(MARKER_PATTERN)].map(match => ({ start: match.index!, end: match.index! + match[0].length }));
  const documentOffset = (cut: number) => {
    let inlined = 0;
    for (const block of blocks) if (block.end <= cut) inlined += block.end - block.start - 1;
    return textOffset + cut - inlined;
  };
  const build = (n: number): Record<string, unknown> => {
    let cut = n;
    const marker = markers.find(item => item.start < cut && cut < item.end);
    if (marker) cut = marker.start;
    const block = blocks.find(item => item.start < cut && cut < item.end);
    if (block && block.start === 0) {
      // Nothing of this window fits before its leading frame. Keep what fits
      // of the frame, close it, and continue the page after it.
      cut = Math.max(cut, block.bodyStart);
      return {
        ...result,
        text: `${text.slice(0, cut)}\n(frame truncated: observe frame_id=${block.frameId} for the rest)\n[/frame]\n`,
        text_truncated: true,
        text_next_offset: documentOffset(block.end),
      };
    }
    if (block) cut = block.start;
    if (cut >= text.length) return result;
    // Never leave half of a surrogate pair at the end of the window.
    if (cut > 0) {
      const code = text.charCodeAt(cut - 1);
      if (code >= 0xD800 && code <= 0xDBFF) cut -= 1;
    }
    return { ...result, text: text.slice(0, cut), text_truncated: true, text_next_offset: documentOffset(cut) };
  };
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (cost(build(mid)) <= limit) low = mid;
    else high = mid - 1;
  }
  return build(low);
}
