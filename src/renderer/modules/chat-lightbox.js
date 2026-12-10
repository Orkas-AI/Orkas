// ─── Chat image lightbox ──────────────────────────────────────────────
// Lazy-create a single fullscreen overlay on first call — cheaper than
// baking it into index.html and keeps this module self-contained.
//
// Interactions:
//   - × button / Esc                         → close
//   - Left / Right arrows / side buttons      → previous / next chat image
//   - + / =                                   → zoom in (around image center)
//   - - / _                                   → zoom out
//   - 0                                       → reset to 1× and re-center
//   - Double-click image                      → toggle 1× / 2×
//   - Pinch / Ctrl or Cmd + wheel              → zoom inside the preview
//   - Two-finger swipe (when zoomed)            → pan
//   - Bottom buttons                           → zoom out / fit / zoom in
//   - Drag image (when zoomed)                → pan
//
// Usage:  openChatImageLightbox(src, alt?)
//   src   `chat-media://…` URL (or any <img>-loadable src)
//   alt   plain string (already-safe) used for accessibility
//
// Document-level click delegation also fires this lightbox for any
// `img.chat-md-img` (markdown-rendered images in chat bubbles), so
// every renderer module that emits a chat-md-img gets clickability for
// free without needing per-call wiring.

let _lightboxEl = null;
let _lightboxImg = null;
let _lightboxAddLibraryBtn = null;
let _lightboxRevealBtn = null;
let _lightboxKeyHandler = null;
let _lightboxCurrentFile = null;
let _lightboxLoadSeq = 0;
let _lightboxLoadCleanup = null;
let _lightboxGallery = null;
let _lightboxPreviousFocus = null;

// Zoom / pan state. Reset on every close so the next open starts at 1×.
let _scale = 1;
let _tx = 0;
let _ty = 0;
let _isPanning = false;
let _panStart = null;
let _lightboxWheelAnchor = null;
let _lightboxWheelTimer = null;
let _lightboxTouch = null;
let _lightboxZoomActivityTimer = null;

const MIN_SCALE = 0.5;
const MAX_SCALE = 8;
const ZOOM_STEP = 1.2;
const _LIGHTBOX_CONTROLS_IDLE_MS = 2000;
const _LIGHTBOX_LIBRARY_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function _lightboxExtOf(name) {
  if (!name) return '';
  const i = String(name).lastIndexOf('.');
  return i >= 0 ? String(name).slice(i).toLowerCase() : '';
}

function _lightboxCanAddToLibrary(file) {
  return !!(file && file.absPath && file.cid && _LIGHTBOX_LIBRARY_IMAGE_EXTS.has(_lightboxExtOf(file.absPath)));
}

function _absPathFromChatMediaLocalUrl(src) {
  if (!src) return '';
  let url;
  try { url = new URL(String(src)); }
  catch (_) { return ''; }
  if (url.protocol !== 'chat-media:' || url.hostname !== 'local') return '';
  let p;
  try { p = decodeURIComponent(url.pathname || ''); }
  catch (_) { return ''; }
  if (!p) return '';
  if (/^\/[A-Za-z]:\//.test(p)) return p.slice(1);
  if (/^\/\/[^/]/.test(p)) p = p.replace(/^\/+/, '/');
  return p.startsWith('/') ? p : `/${p}`;
}

function _lightboxSetCurrentFile(fileOpts) {
  _lightboxCurrentFile = fileOpts && fileOpts.absPath ? {
    absPath: fileOpts.absPath,
    cid: fileOpts.cid || null,
    projectId: fileOpts.projectId || null,
  } : null;
  if (_lightboxAddLibraryBtn) _lightboxAddLibraryBtn.hidden = !_lightboxCanAddToLibrary(_lightboxCurrentFile);
  if (_lightboxRevealBtn) _lightboxRevealBtn.hidden = !_lightboxCurrentFile;
  const region=_lightboxEl?.querySelector('.region-question-open');if(region)region.hidden=!_lightboxCurrentFile?.cid;
}

async function _lightboxResolveAttachment(src, sequence) {
  try {
    const url = new URL(src);
    if (url.protocol !== 'chat-media:' || url.host !== 'cid') return;
    const parts = decodeURIComponent(url.pathname).replace(/^\/+/, '').split('/');
    if (parts.length !== 2 || parts.some(part => !part || part.includes('\\'))) return;
    const [cid, name] = parts;
    // Use the same resolver as the media protocol; never infer storage layout
    // or attach an image to whichever conversation happens to be selected.
    const result = await window.orkas.invoke('attachments.absPath', { cid, name });
    if (sequence !== _lightboxLoadSeq || !_isOpen()) return;
    if (result?.ok && typeof result.path === 'string' && result.path) {
      _lightboxSetCurrentFile({ absPath: result.path, cid });
    }
  } catch (_) { /* Keep the preview usable; reopening retries unavailable file actions. */ }
}

function _isOpen() {
  return !!(_lightboxEl && _lightboxEl.classList.contains('is-open'));
}

function _applyTransform() {
  if (!_lightboxImg) return;
  _lightboxImg.style.transform = `translate(${_tx}px, ${_ty}px) scale(${_scale})`;
  _lightboxImg.style.cursor = _scale > 1 ? (_isPanning ? 'grabbing' : 'grab') : 'zoom-in';
  const out = _lightboxEl?.querySelector('.chat-lightbox-zoom-out');
  const into = _lightboxEl?.querySelector('.chat-lightbox-zoom-in');
  const level = _lightboxEl?.querySelector('.chat-lightbox-zoom-level');
  if (out) out.disabled = _scale <= MIN_SCALE;
  if (into) into.disabled = _scale >= MAX_SCALE;
  if (level) level.textContent = `${Math.round(_scale * 100)}%`;
}

function _resetZoom() {
  _endLightboxGesture();
  _scale = 1;
  _tx = 0;
  _ty = 0;
  _applyTransform();
  _wakeLightboxZoom();
}

function _wakeLightboxZoom() {
  if (!_isOpen()) return;
  const controls = _lightboxEl.querySelector('.chat-lightbox-zoom');
  controls.classList.add('is-active');
  clearTimeout(_lightboxZoomActivityTimer);
  _lightboxZoomActivityTimer = setTimeout(_clearLightboxZoomActivity, _LIGHTBOX_CONTROLS_IDLE_MS);
}

function _clearLightboxZoomActivity() {
  clearTimeout(_lightboxZoomActivityTimer);
  _lightboxZoomActivityTimer = null;
  _lightboxEl?.querySelector('.chat-lightbox-zoom')?.classList.remove('is-active');
}

function _endLightboxGesture() {
  clearTimeout(_lightboxWheelTimer);
  _lightboxWheelTimer = null;
  _lightboxWheelAnchor = null;
  _lightboxTouch = null;
  _isPanning = false;
  _panStart = null;
  if (_lightboxImg) _lightboxImg.style.transition = '';
}

function _lightboxLoadingLabel() {
  try {
    const label = t('common.loading');
    return label && label !== 'common.loading' ? label : 'Loading…';
  } catch (_) {
    return 'Loading…';
  }
}

function _lightboxEscapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _setLightboxLoading(loading) {
  if (!_lightboxEl) return;
  _lightboxEl.classList.toggle('is-loading', !!loading);
  const stage = _lightboxEl.querySelector('.chat-lightbox-stage');
  const status = _lightboxEl.querySelector('.chat-lightbox-loading');
  if (stage) {
    if (loading) stage.setAttribute('aria-busy', 'true');
    else stage.removeAttribute('aria-busy');
  }
  if (status) status.hidden = !loading;
}

function _clearLightboxLoadListeners() {
  if (!_lightboxLoadCleanup) return;
  _lightboxLoadCleanup();
  _lightboxLoadCleanup = null;
}

// Cursor-anchored zoom: keep the image-pixel currently under (fx, fy)
// at the same screen position after the scale change. Falls back to
// center-anchor when no cursor coords are supplied (keyboard zoom).
//
// Math: let visible_c be the image's current on-screen center (which
// equals the pre-transform center plus the running translate). The
// translate delta needed to keep the cursor anchored is
//   Δt = (cursor - visible_c) · (1 − s'/s)
// — derived by requiring that the image-relative coord under the cursor
// be invariant across the scale change.
function _setScale(newScale, fx, fy) {
  _wakeLightboxZoom();
  const clamped = Math.max(MIN_SCALE, Math.min(MAX_SCALE, newScale));
  if (clamped === _scale) return;
  if (_lightboxImg && fx != null && fy != null) {
    const rect = _lightboxImg.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const ratio = clamped / _scale;
    _tx += (fx - cx) * (1 - ratio);
    _ty += (fy - cy) * (1 - ratio);
  }
  _scale = clamped;
  _applyTransform();
}

function _onWheel(e) {
  if (!_isOpen()) return;
  // Keep both document scrolling and Chromium page zoom out of the preview.
  e.preventDefault();
  if (e.target.closest?.('button') || _lightboxEl.classList.contains('is-loading')) return;
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? _lightboxEl.clientHeight : 1;
  _lightboxImg.style.transition = 'none';
  clearTimeout(_lightboxWheelTimer);
  if (e.ctrlKey || e.metaKey) {
    // Lock the focal point for the burst: trackpad centroid coordinates jitter.
    if (!_lightboxWheelAnchor) _lightboxWheelAnchor = { x: e.clientX, y: e.clientY };
    _setScale(_scale * Math.exp(Math.max(-20, Math.min(20, -e.deltaY * unit * 0.01))),
      _lightboxWheelAnchor.x, _lightboxWheelAnchor.y);
  } else {
    _lightboxWheelAnchor = null;
    if (_scale > 1) {
      _tx -= e.deltaX * unit;
      _ty -= e.deltaY * unit;
      _applyTransform();
    }
  }
  _lightboxWheelTimer = setTimeout(() => {
    _lightboxWheelTimer = null;
    _lightboxWheelAnchor = null;
    if (!_isPanning && !_lightboxTouch) _lightboxImg.style.transition = '';
  }, 180);
}

function _lightboxTouchPosition(touches) {
  const a = touches[0], b = touches[1] || a;
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2,
    distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
}

function _onLightboxTouchChange(e) {
  if (!_isOpen() || e.target.closest?.('button')) return;
  if (e.cancelable) e.preventDefault();
  _endLightboxGesture();
  if (e.touches.length) {
    _lightboxTouch = _lightboxTouchPosition(e.touches);
    _lightboxImg.style.transition = 'none';
  }
}

function _onLightboxTouchMove(e) {
  if (!_isOpen() || !_lightboxTouch || !e.touches.length) return;
  if (e.cancelable) e.preventDefault();
  const next = _lightboxTouchPosition(e.touches);
  if (_lightboxTouch.distance > 0 && next.distance > 0) {
    _setScale(_scale * next.distance / _lightboxTouch.distance, _lightboxTouch.x, _lightboxTouch.y);
  }
  if (_scale > 1) {
    _tx += next.x - _lightboxTouch.x;
    _ty += next.y - _lightboxTouch.y;
    _applyTransform();
  }
  _lightboxTouch = next;
}

function _onDblClick(e) {
  if (!_isOpen()) return;
  if (e.target !== _lightboxImg) return;
  e.preventDefault();
  if (_scale > 1.001) _resetZoom();
  else _setScale(2, e.clientX, e.clientY);
}

function _onMouseDown(e) {
  if (!_isOpen()) return;
  if (e.target !== _lightboxImg) return;
  if (e.button !== 0) return;             // left button only
  if (_scale <= 1.001) return;            // no-op when fitted (avoid stealing drag-to-save)
  _isPanning = true;
  _panStart = { x: e.clientX - _tx, y: e.clientY - _ty };
  // Kill the smooth-zoom transition during a pan; otherwise every
  // mousemove queues a fresh 120ms ease that the next move interrupts,
  // which looks like the image lagging behind the cursor.
  if (_lightboxImg) {
    _lightboxImg.style.transition = 'none';
    _lightboxImg.style.cursor = 'grabbing';
  }
  e.preventDefault();
}

function _onMouseMove(e) {
  if (!_isPanning) return;
  _tx = e.clientX - _panStart.x;
  _ty = e.clientY - _panStart.y;
  _applyTransform();
}

function _onMouseUp() {
  if (!_isPanning) return;
  _isPanning = false;
  // Restore the transition so subsequent wheel / keyboard zooms ease in.
  if (_lightboxImg) _lightboxImg.style.transition = '';
  _applyTransform();
}

// Keep the gallery scoped to the source transcript, including offscreen messages.
// Recollect after history pagination or streaming replaces message DOM nodes.
function _lightboxGalleryItems(gallery) {
  if (gallery.items) return gallery.items;
  const occurrences = new Map();
  return Array.from(gallery.root.querySelectorAll('img.chat-md-img, .chat-msg-attach')).flatMap((node) => {
    const attachment = node.classList.contains('chat-msg-attach');
    const img = attachment ? node.querySelector('img.chat-attach-thumb') : node;
    const src = img && img.getAttribute('src');
    if (!src) return [];
    const message = node.closest?.('.chat-message');
    const identity = message?.dataset.renderKey || message?.dataset.msgId || '';
    const base = `${identity}:${src}`;
    const occurrence = occurrences.get(base) || 0;
    occurrences.set(base, occurrence + 1);
    return [{
      node, src, key: `${base}:${occurrence}`, absPath: _absPathFromChatMediaLocalUrl(src) || undefined,
      alt: attachment ? node.dataset.attachName || '' : (img.alt || ''),
      cid: attachment ? node.dataset.attachCid || gallery.cid : gallery.cid,
      attachmentName: attachment ? node.dataset.attachName : null,
    }];
  });
}

function _lightboxGalleryIndex(gallery, items) {
  if (gallery.items) return items.findIndex(item => item.key === gallery.selectedKey);
  const exact = items.findIndex((item) => item.node === gallery.source);
  if (exact >= 0) return exact;
  return items.findIndex((item) => item.src === gallery.src);
}

function _lightboxEarlierRow(gallery) {
  if (gallery.items) return gallery.nextCursor != null ? { dataset: { cursor: String(gallery.nextCursor) } } : null;
  if (gallery.root.id !== 'chat-history' || typeof _loadOlderConversationHistory !== 'function') return null;
  return gallery.root.querySelector('.chat-history-load-earlier');
}

function _updateLightboxNavigation() {
  if (!_lightboxEl) return;
  const gallery = _lightboxGallery;
  const items = gallery ? _lightboxGalleryItems(gallery) : [];
  const index = gallery ? _lightboxGalleryIndex(gallery, items) : -1;
  const earlier = gallery && _lightboxEarlierRow(gallery);
  const visible = index >= 0 && (items.length > 1 || !!earlier);
  for (const [direction, key] of [['previous', 'chat.lightbox_previous'], ['next', 'chat.lightbox_next']]) {
    const button = _lightboxEl.querySelector(`.chat-lightbox-${direction}`);
    button.hidden = !visible;
    button.disabled = !visible || !!gallery?.busy || (direction === 'previous'
      ? index === 0 && !earlier : index === items.length - 1);
    button.setAttribute('aria-label', t(key));
  }
}

function _disposeLightboxGallery() {
  _lightboxGallery?.observer?.disconnect();
  _lightboxGallery = null;
}

function _createLightboxGallery(source, src, opts) {
  if (opts?.gallery?.items) return opts.gallery;
  const root = source?.closest('.chat-history');
  if (!root) return null;
  const cid = opts?.cid || (typeof currentCid !== 'undefined' ? currentCid : null);
  const gallery = { root, cid, source, src, busy: false };
  const items = _lightboxGalleryItems(gallery);
  // Produced-file chips open the same image already expanded in their bubble.
  if (_lightboxGalleryIndex(gallery, items) < 0 && opts?.absPath) {
    const item = items.find((entry) => _absPathFromChatMediaLocalUrl(entry.src) === opts.absPath);
    if (item) { gallery.source = item.node; gallery.src = item.src; }
  }
  gallery.observer = new MutationObserver(() => {
    if (typeof currentCid !== 'undefined' && gallery.root.id === 'chat-history' && currentCid !== gallery.cid) {
      closeChatImageLightbox();
      return;
    }
    _updateLightboxNavigation();
  });
  gallery.observer.observe(root, { childList: true, subtree: true });
  return gallery;
}

async function _navigateLightbox(direction) {
  const gallery = _lightboxGallery;
  if (!gallery || gallery.busy || !_isOpen() || window.RegionQuestions?.isEditing()) return;
  const active = () => _lightboxGallery === gallery && _isOpen() && (gallery.items || (gallery.root.isConnected
    && (gallery.root.id !== 'chat-history' || typeof currentCid === 'undefined' || currentCid === gallery.cid)));
  if (!active()) return;
  gallery.busy = true;
  _updateLightboxNavigation();
  try {
    let items = _lightboxGalleryItems(gallery);
    let index = _lightboxGalleryIndex(gallery, items);
    // Walk text-only older pages too, using the transcript owner's existing
    // loader so visibility rules, ordering, and reading position stay intact.
    while (direction < 0 && index === 0 && _lightboxEarlierRow(gallery)) {
      const row = _lightboxEarlierRow(gallery);
      const cursor = row.dataset.cursor;
      _setLightboxLoading(true);
      if (gallery.items) await window.OrkasPreviewHost.loadGalleryPage(gallery, Number(cursor));
      else await _loadOlderConversationHistory(gallery.cid, Number(cursor));
      if (!active()) return;
      const nextRow = _lightboxEarlierRow(gallery);
      if (nextRow && nextRow.dataset.cursor === cursor) {
        if (typeof uiToast === 'function') uiToast(t('chat.lightbox_history_failed'), { variant: 'warning' });
        return;
      }
      items = _lightboxGalleryItems(gallery);
      index = _lightboxGalleryIndex(gallery, items);
    }
    const item = index >= 0 ? items[index + direction] : null;
    if (!item) return;
    let fileOpts = { cid: item.cid, absPath: item.absPath };
    if (item.attachmentName) {
      _setLightboxLoading(true);
      try {
        const result = await window.orkas.invoke('attachments.absPath', { cid: item.cid, name: item.attachmentName });
        if (result?.ok && result.path) fileOpts.absPath = result.path;
      } catch (_) { /* The image URL still supplies a preview or its native error state. */ }
      if (!active()) return;
    }
    gallery.source = item.node;
    gallery.src = item.src;
    gallery.selectedKey = item.key;
    openChatImageLightbox(item.src, item.alt, { ...fileOpts, gallery });
  } finally {
    gallery.busy = false;
    if (active()) {
      if (gallery.src === _lightboxImg.getAttribute('src') && !_lightboxLoadCleanup) _setLightboxLoading(false);
      _updateLightboxNavigation();
    }
  }
}

function _ensureLightbox() {
  if (_lightboxEl) return _lightboxEl;
  const root = document.createElement('div');
  root.className = 'chat-lightbox';
  root.setAttribute('aria-hidden', 'true');
  const closeLabel = t('chat.lightbox_close_title');
  const addLabel = t('chat.preview_add_library_title');
  const revealLabel = t('chat.preview_reveal_title');
  const libraryIcon = (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
    ? window.uiIconHtml('database', 'chat-lightbox-library-icon')
    : '';
  const folderIcon = (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
    ? window.uiIconHtml('folder', 'chat-lightbox-folder-icon')
    : '';
  const closeIcon = (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
    ? window.uiIconHtml('x', 'modal-close-icon')
    : '×';
  root.innerHTML = `
    <div class="chat-lightbox-backdrop"></div>
    <div class="chat-lightbox-stage">
      <div class="chat-lightbox-title"></div>
      <button data-action-tooltip type="button" class="chat-lightbox-nav chat-lightbox-previous" hidden>${typeof window.uiIconHtml === 'function' ? window.uiIconHtml('chevron-left', 'ui-icon') : ''}</button>
      <button data-action-tooltip type="button" class="chat-lightbox-nav chat-lightbox-next" hidden>${typeof window.uiIconHtml === 'function' ? window.uiIconHtml('chevron-right', 'ui-icon') : ''}</button>
      <div class="chat-lightbox-loading" role="status" aria-live="polite" hidden>
        <span class="chat-file-viewer-loading-spinner" aria-hidden="true"></span>
        <span class="chat-lightbox-loading-label">${_lightboxEscapeHtml(_lightboxLoadingLabel())}</span>
      </div>
      <img class="chat-lightbox-img" alt="" draggable="false" />
      <div class="chat-lightbox-actions">
        <button data-action-tooltip type="button" class="chat-lightbox-ask-selection region-question-open" hidden>
          ${window.uiIconHtml?.('message-circle-more', 'chat-lightbox-ask-selection-icon') || ''}
        </button>
        <button data-action-tooltip type="button" class="chat-lightbox-add-library" aria-label="${addLabel}" hidden>
          ${libraryIcon}
        </button>
        <button data-action-tooltip type="button" class="chat-lightbox-reveal" aria-label="${revealLabel}" hidden>
          ${folderIcon}
        </button>
        <button data-action-tooltip type="button" class="modal-close-btn chat-lightbox-close" aria-label="${closeLabel}">${closeIcon}</button>
      </div>
    </div>
    <div class="chat-lightbox-zoom">
      <button data-action-tooltip type="button" class="chat-lightbox-zoom-out">${window.uiIconHtml?.('minus', 'ui-icon') || '−'}</button>
      <button data-action-tooltip type="button" class="chat-lightbox-zoom-reset"><span class="chat-lightbox-zoom-level">100%</span></button>
      <button data-action-tooltip type="button" class="chat-lightbox-zoom-in">${window.uiIconHtml?.('plus', 'ui-icon') || '+'}</button>
    </div>
  `;
  document.body.appendChild(root);

  // Lightbox is a one-shot DOM chunk — we lazy-create it on first open, so
  // an `i18n-change` listener here will re-label on every subsequent
  // language switch without leaking listeners.
  window.addEventListener('i18n-change', () => {
    if (!_lightboxEl) return;
    _lightboxEl.querySelector('.region-question-open').setAttribute('aria-label', t('region_questions.title'));
    const btn = _lightboxEl.querySelector('.chat-lightbox-close');
    if (btn) {
      const label = t('chat.lightbox_close_title');
      btn.setAttribute('aria-label', label);
    }
    const add = _lightboxEl.querySelector('.chat-lightbox-add-library');
    if (add) {
      const label = t('chat.preview_add_library_title');
      add.setAttribute('aria-label', label);
    }
    const reveal = _lightboxEl.querySelector('.chat-lightbox-reveal');
    if (reveal) {
      const label = t('chat.preview_reveal_title');
      reveal.setAttribute('aria-label', label);
    }
    const loading = _lightboxEl.querySelector('.chat-lightbox-loading-label');
    if (loading) loading.textContent = _lightboxLoadingLabel();
    _labelLightboxZoom();
    _updateLightboxNavigation();
  });
  const region = root.querySelector('.region-question-open');
  region.setAttribute('aria-label', t('region_questions.title'));
  region.addEventListener('click',()=>{if(_lightboxCurrentFile?.cid)void window.RegionQuestions.mount(root,{cid:_lightboxCurrentFile.cid,path:_lightboxCurrentFile.absPath,onEditing:dirty=>{_viewerDirty=dirty;window.OrkasPreviewHost?.setDirty(dirty);}});});
  _lightboxEl = root;
  _lightboxImg = root.querySelector('.chat-lightbox-img');
  _lightboxAddLibraryBtn = root.querySelector('.chat-lightbox-add-library');
  _lightboxRevealBtn = root.querySelector('.chat-lightbox-reveal');
  _labelLightboxZoom();
  root.querySelector('.chat-lightbox-zoom-out').addEventListener('click', () => { _endLightboxGesture(); _setScale(_scale / ZOOM_STEP); });
  root.querySelector('.chat-lightbox-zoom-in').addEventListener('click', () => { _endLightboxGesture(); _setScale(_scale * ZOOM_STEP); });
  root.querySelector('.chat-lightbox-zoom-reset').addEventListener('click', _resetZoom);

  // × closes; backdrop clicks are ignored to avoid accidental dismissals.
  root.querySelector('.chat-lightbox-close').addEventListener('click',async()=>{if(await _confirmDiscardViewerEdits())closeChatImageLightbox();});
  root.querySelector('.chat-lightbox-previous').addEventListener('click', () => { void _navigateLightbox(-1); });
  root.querySelector('.chat-lightbox-next').addEventListener('click', () => { void _navigateLightbox(1); });
  _lightboxAddLibraryBtn.addEventListener('click', _onLightboxAddLibrary);
  _lightboxRevealBtn.addEventListener('click', _onLightboxReveal);

  // Zoom + pan. wheel must be non-passive to allow preventDefault (modern
  // Chromium defaults wheel listeners on document/window to passive).
  root.addEventListener('wheel', _onWheel, { passive: false });
  _lightboxImg.addEventListener('dblclick', _onDblClick);
  _lightboxImg.addEventListener('mousedown', _onMouseDown);
  // Mouse-move / up live on the document so a pan that drags out past
  // the image still updates and ends cleanly.
  document.addEventListener('mousemove', _onMouseMove);
  document.addEventListener('mouseup', _onMouseUp);
  const stage = root.querySelector('.chat-lightbox-stage');
  stage.addEventListener('touchstart', _onLightboxTouchChange, { passive: false });
  stage.addEventListener('touchmove', _onLightboxTouchMove, { passive: false });
  stage.addEventListener('touchend', _onLightboxTouchChange, { passive: false });
  stage.addEventListener('touchcancel', _onLightboxTouchChange, { passive: false });
  window.addEventListener('blur', () => { _endLightboxGesture(); _clearLightboxZoomActivity(); _applyTransform(); });

  return root;
}

function _labelLightboxZoom() {
  for (const action of ['in', 'out', 'reset']) {
    const button = _lightboxEl.querySelector(`.chat-lightbox-zoom-${action}`);
    const label = t(`chat.lightbox_zoom_${action}`);
    button.setAttribute('aria-label', label);
  }
}

async function _onLightboxReveal(e) {
  e.stopPropagation();
  if (!_lightboxCurrentFile || !_lightboxRevealBtn || _lightboxRevealBtn.disabled) return;
  const file = _lightboxCurrentFile;
  const sequence = _lightboxLoadSeq;
  _lightboxRevealBtn.disabled = true;
  try {
    const payload = { path: file.absPath };
    if (file.cid) payload.cid = file.cid;
    if (file.projectId) payload.projectId = file.projectId;
    const res = await window.orkas.invoke('workspace.revealPath', payload);
    if (!res || !res.ok) throw new Error((res && res.error) || 'failed');
  } catch (err) {
    try {
      const reason = String(err && err.message || err);
      const message = t('conversation_info.file_reveal_failed', { reason });
      if (typeof uiAlert === 'function') await uiAlert(message && message !== 'conversation_info.file_reveal_failed' ? message : reason);
    } catch (_) { /* best-effort; reveal failures are already non-destructive */ }
  } finally {
    if (_lightboxRevealBtn && sequence === _lightboxLoadSeq) _lightboxRevealBtn.disabled = false;
  }
}

async function _onLightboxAddLibrary(e) {
  e.stopPropagation();
  if (!_lightboxCurrentFile || !_lightboxAddLibraryBtn || _lightboxAddLibraryBtn.disabled) return;
  const file = _lightboxCurrentFile;
  if (!_lightboxCanAddToLibrary(file)) return;
  const original = _lightboxAddLibraryBtn.innerHTML;
  const sequence = _lightboxLoadSeq;
  _lightboxAddLibraryBtn.disabled = true;
  try {
    const payload = { path: file.absPath };
    if (file.cid) payload.cid = file.cid;
    if (file.projectId) payload.projectId = file.projectId;
    const res = await window.orkas.invoke('library.importProduced', payload);
    if (!res || !res.ok) throw new Error((res && res.error) || 'failed');
    const checkIcon = (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
      ? window.uiIconHtml('check', 'chat-lightbox-library-icon')
      : '';
    window.OrkasPreviewHost?.filesChanged();
    if (sequence === _lightboxLoadSeq) _lightboxAddLibraryBtn.innerHTML = checkIcon;
    if (res.scope === 'global' && typeof currentView !== 'undefined' && currentView === 'contexts' && typeof loadContexts === 'function') loadContexts();
    if (res.scope === 'project' && res.projectId && typeof currentView !== 'undefined' && currentView === 'project' && typeof loadProjectDetail === 'function') {
      loadProjectDetail(res.projectId).catch(() => {});
    }
  } catch (err) {
    let message = `Add to Library failed: ${String(err && err.message || err)}`;
    try {
      const got = t('chat.preview_add_library_failed_with', { reason: String(err && err.message || err) });
      if (got && got !== 'chat.preview_add_library_failed_with') message = got;
    } catch (_) { /* keep fallback */ }
    if (typeof uiAlert === 'function') await uiAlert(message);
  } finally {
    setTimeout(() => {
      if (!_lightboxAddLibraryBtn || sequence !== _lightboxLoadSeq) return;
      _lightboxAddLibraryBtn.innerHTML = original;
      _lightboxAddLibraryBtn.disabled = false;
    }, 1500);
  }
}

function openChatImageLightbox(src, alt, opts) {
  if (!src) return;
  if(window.RegionQuestions?.isEditing()){void uiAlert(t('region_questions.finish_edit'));return;}
  if (window.OrkasPreviewWindows) return window.OrkasPreviewWindows.image(src, alt, opts);
  const wasOpen = _isOpen();
  if (!wasOpen) _lightboxPreviousFocus = document.activeElement;
  const el = _ensureLightbox();
  if (!opts?.gallery || opts.gallery !== _lightboxGallery) {
    _disposeLightboxGallery();
    _lightboxGallery = _createLightboxGallery(opts?.sourceElement, src, opts);
  }
  _isPanning = false;
  _panStart = null;
  _lightboxImg.style.transition = '';
  _lightboxAddLibraryBtn.disabled = false;
  _lightboxAddLibraryBtn.innerHTML = typeof window.uiIconHtml === 'function' ? window.uiIconHtml('database', 'chat-lightbox-library-icon') : '';
  _lightboxRevealBtn.disabled = false;
  if(window.RegionQuestions?.isMounted(_lightboxEl))window.RegionQuestions.dispose();
  _lightboxLoadSeq += 1;
  const loadSeq = _lightboxLoadSeq;
  _clearLightboxLoadListeners();
  _resetZoom();
  // Opening or navigating fits the image without user zoom activity.
  _clearLightboxZoomActivity();
  _lightboxImg.alt = alt || '';
  const title = el.querySelector('.chat-lightbox-title');
  if (title) title.textContent = alt || '';
  if(window.RegionQuestions?.isMounted(_lightboxEl))window.RegionQuestions.dispose();
  if (window.OrkasPreviewHost) document.title = alt || 'Orkas';
  _setLightboxLoading(true);
  _releaseLightboxImage(_lightboxImg);
  const settle = () => {
    if (loadSeq !== _lightboxLoadSeq) return;
    _clearLightboxLoadListeners();
    _setLightboxLoading(false);
  };
  _lightboxImg.addEventListener('load', settle, { once: true });
  _lightboxImg.addEventListener('error', settle, { once: true });
  _lightboxLoadCleanup = () => {
    _lightboxImg.removeEventListener('load', settle);
    _lightboxImg.removeEventListener('error', settle);
  };
  _lightboxImg.src = src;
  const inferredAbsPath = (!opts || !opts.absPath) ? _absPathFromChatMediaLocalUrl(src) : '';
  const fallbackCid = (typeof currentCid !== 'undefined' && currentCid) ? currentCid : null;
  const fileOpts = (opts && opts.absPath)
    ? opts
    : (inferredAbsPath ? { absPath: inferredAbsPath, cid: opts?.cid || fallbackCid } : null);
  _lightboxSetCurrentFile(fileOpts);
  el.classList.add('is-open');
  el.setAttribute('aria-hidden', 'false');
  if (!_lightboxCurrentFile) void _lightboxResolveAttachment(src, loadSeq);
  if (!wasOpen) el.querySelector('.chat-lightbox-close').focus({ preventScroll: true });
  _updateLightboxNavigation();
  if (!_lightboxKeyHandler) {
    _lightboxKeyHandler = (e) => {
      if (!_isOpen() || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      // A nested dialog owns keys even before its deferred autofocus runs.
      if (document.querySelector('.modal-overlay.open, .ui-dialog-overlay.open')) return;
      if(e.target?.closest?.('input,textarea,select,[contenteditable="true"]'))return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (e.target?.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
        e.preventDefault();
        e.stopPropagation();
        void _navigateLightbox(e.key === 'ArrowLeft' ? -1 : 1);
      } else if (e.key === 'Escape') {
        closeChatImageLightbox();
      } else if (e.key === '+' || e.key === '=') {
        _setScale(_scale * ZOOM_STEP);
        e.preventDefault();
      } else if (e.key === '-' || e.key === '_') {
        _setScale(_scale / ZOOM_STEP);
        e.preventDefault();
      } else if (e.key === '0') {
        _resetZoom();
        e.preventDefault();
      }
    };
    document.addEventListener('keydown', _lightboxKeyHandler);
  }
}

function _releaseLightboxImage(image) {
  if (!image) return;
  // `image.src = ''` resolves to the current document URL in Chromium and
  // emits a false resource-load failure. Removing the attribute releases the
  // protocol/blob handle without starting another image request.
  image.removeAttribute('src');
}

function closeChatImageLightbox(opts) {
  if (!_lightboxEl) return;
  if(window.RegionQuestions?.isMounted(_lightboxEl))window.RegionQuestions.dispose();
  _lightboxLoadSeq += 1;
  _clearLightboxLoadListeners();
  _setLightboxLoading(false);
  _lightboxEl.classList.remove('is-open');
  _lightboxEl.setAttribute('aria-hidden', 'true');
  _clearLightboxZoomActivity();
  // Drop the <img> src so the browser can release the blob / protocol
  // handle — keeps memory tidy if user opens many large images.
  if (_lightboxImg) {
    _releaseLightboxImage(_lightboxImg);
    // Defensively restore the transition in case close fires during an
    // active pan (mouseup never came). Otherwise the next open would
    // start with transition:none stuck on the element.
    _lightboxImg.style.transition = '';
  }
  _lightboxCurrentFile = null;
  _disposeLightboxGallery();
  if (_lightboxPreviousFocus?.isConnected) _lightboxPreviousFocus.focus({ preventScroll: true });
  _lightboxPreviousFocus = null;
  if (_lightboxAddLibraryBtn) _lightboxAddLibraryBtn.hidden = true;
  if (_lightboxRevealBtn) _lightboxRevealBtn.hidden = true;
  _isPanning = false;
  _resetZoom();
  if (_lightboxKeyHandler) {
    document.removeEventListener('keydown', _lightboxKeyHandler);
    _lightboxKeyHandler = null;
  }
  if (!opts?.force) window.OrkasPreviewHost?.close();
}

// Document-level delegation: any markdown-rendered chat image
// (`img.chat-md-img`, emitted by utils.js::inlineFormat) is clickable
// without per-call wiring. We capture-phase-listen so the click is
// caught even if a parent handler stops bubbling later.
//
// Skips srcless / data:placeholder images so streaming-half-rendered
// markdown doesn't pop empty lightboxes.
document.addEventListener('click', (e) => {
  const img = e.target;
  if (!img || img.tagName !== 'IMG') return;
  if (!img.classList || !img.classList.contains('chat-md-img')) return;
  if (!img.src) return;
  e.preventDefault();
  openChatImageLightbox(img.src, img.alt || '', { sourceElement: img });
});
