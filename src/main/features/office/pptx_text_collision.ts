/** Additive review evidence from the same settled DOM as the page image.
 * Character advance bounds are candidates, not pixel masks or design intent.
 * Keep the script self-contained: it executes in the sandboxed preview window.
 */
export interface TableVisibilityAudit {
  status: 'checked' | 'partial';
  coordinate_space: 'image_css_px';
  assessed_tables: number;
  assessed_cells: number;
  skipped: Record<string, number>;
  limitations: string[];
  warnings: Array<
    | { type: 'table_outside_slide'; severity: 'warning'; path: string; clipped_rows: number; overflow_px: { left: number; top: number; right: number; bottom: number } }
    | { type: 'table_cell_low_contrast'; severity: 'warning'; path: string; contrast_ratio: number }
  >;
}

export interface TextCollisionAudit {
  table_visibility?: TableVisibilityAudit;
  status: 'checked' | 'partial' | 'not_assessed';
  method: 'non_whitespace_character_bounds';
  coordinate_space: 'image_css_px';
  assessed_text_elements: number;
  skipped: Record<string, number>;
  limitations: string[];
  warnings: Array<{
    type: 'text_collision_candidate';
    severity: 'warning';
    paths: [string, string];
    bounds: { x: number; y: number; width: number; height: number };
  }>;
}

export function unassessedTextCollision(reason: string): TextCollisionAudit {
  return {
    status: 'not_assessed', method: 'non_whitespace_character_bounds', coordinate_space: 'image_css_px',
    assessed_text_elements: 0, skipped: { [reason]: 1 },
    limitations: ['Glyph bounds are not ink masks; intentional overlap is not inferred.', 'Text inside images and charts is not assessed.'],
    warnings: [],
  };
}

export const PPTX_TEXT_COLLISION_SCRIPT = String.raw`(() => {
  const result = {
    status: 'checked', method: 'non_whitespace_character_bounds', coordinate_space: 'image_css_px',
    assessed_text_elements: 0, skipped: {},
    limitations: ['Glyph bounds are not ink masks; intentional overlap is not inferred.', 'Text inside images and charts is not assessed.'],
    warnings: []
  };
  const skip = reason => { result.skipped[reason] = (result.skipped[reason] || 0) + 1; result.status = 'partial'; };
  const slide = Array.from(document.querySelectorAll('.slide')).find(e => e.offsetParent !== null && !e.closest('.thumb'));
  if (!slide) { skip('slide_layout_unavailable'); result.status = 'not_assessed'; return result; }
  // Table layout is measured independently of shape-text collisions. The
  // native table's declared height may be smaller than its settled HTML rows.
  const containers = slide.querySelectorAll('.table-container[data-path]');
  if (containers.length) {
    const audit = { status: 'checked', coordinate_space: 'image_css_px', assessed_tables: 0, assessed_cells: 0,
      skipped: {}, limitations: ['Rendered table bounds, not PowerPoint/WPS layout certification.', 'Contrast below 3:1 is reported only for opaque solid cell backgrounds and plain text colors.'], warnings: [] };
    result.table_visibility = audit;
    const began = performance.now();
    const omit = reason => { audit.skipped[reason] = (audit.skipped[reason] || 0) + 1; audit.status = 'partial'; };
    const round = v => Math.round(Math.max(0, v) * 10) / 10;
    const s = slide.getBoundingClientRect();
    const edge = { left: Math.max(0, s.left), top: Math.max(0, s.top), right: Math.min(innerWidth, s.right), bottom: Math.min(innerHeight, s.bottom) };
    const over = b => ({ left: round(edge.left - b.left), top: round(edge.top - b.top), right: round(b.right - edge.right), bottom: round(b.bottom - edge.bottom) });
    const clipped = b => Object.values(over(b)).some(v => v > 2);
    const rgb = raw => {
      const m = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(raw);
      return m ? m.slice(1).map(Number) : null;
    };
    const luminance = c => c.map(x => x / 255).map(x => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)
      .reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0);
    const warn = finding => { if (audit.warnings.length < 16) audit.warnings.push(finding); else omit('finding_budget'); };
    let cells = 0, rows = 0, stop = false;
    for (const owner of containers) {
      if (audit.assessed_tables >= 32 || performance.now() - began > 100) { omit('table_budget'); break; }
      const table = owner.querySelector('table.slide-table');
      const path = owner.getAttribute('data-path');
      if (!table || !path || path.length > 256) { omit('table_identity'); continue; }
      if (owner.offsetParent === null || getComputedStyle(owner).visibility !== 'visible') continue;
      const b = table.getBoundingClientRect();
      if (b.width <= 0 || b.height <= 0) { omit('table_layout_unavailable'); continue; }
      audit.assessed_tables++;
      if (clipped(b)) {
        let clippedRows = 0;
        for (const row of table.rows) {
          if (++rows > 256 || performance.now() - began > 100) { omit('row_budget'); break; }
          if (clipped(row.getBoundingClientRect())) clippedRows++;
        }
        warn({ type: 'table_outside_slide', severity: 'warning', path, clipped_rows: clippedRows, overflow_px: over(b) });
      }
      for (const cell of table.querySelectorAll('td[data-cell-path],th[data-cell-path]')) {
        if (++cells > 256 || performance.now() - began > 100) { omit('cell_budget'); stop = true; break; }
        if (!cell.textContent.trim()) continue;
        const cellPath = cell.getAttribute('data-cell-path'), css = getComputedStyle(cell);
        const bg = rgb(css.backgroundColor);
        if (!cellPath || cellPath.length > 256 || !bg || css.backgroundImage !== 'none' || Number(css.opacity) !== 1 || css.visibility !== 'visible') { omit('cell_color_unavailable'); continue; }
        const runs = [...cell.querySelectorAll('span')].filter(e => e.childNodes.length && e.textContent.trim());
        if (runs.length > 16) { omit('cell_run_budget'); continue; }
        let minimum = Infinity, unknown = false;
        for (const run of runs.length ? runs : [cell]) {
          const style = getComputedStyle(run);
          const fg = rgb(style.webkitTextFillColor || style.color);
          if (!fg || Number(style.opacity) !== 1 || style.visibility !== 'visible' || style.backgroundImage !== 'none' || style.textShadow !== 'none') { unknown = true; continue; }
          const a = luminance(fg), b = luminance(bg);
          minimum = Math.min(minimum, (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05));
        }
        if (unknown) omit('cell_text_color_unavailable');
        if (minimum !== Infinity) audit.assessed_cells++;
        if (minimum < 3) warn({ type: 'table_cell_low_contrast', severity: 'warning', path: cellPath, contrast_ratio: Math.round(minimum * 100) / 100 });
      }
      if (stop) break;
    }
  }
  const started = performance.now();
  const rects = [], owners = new Map(), styles = new Map();
  const style = e => { if (!styles.has(e)) styles.set(e, getComputedStyle(e)); return styles.get(e); };
  const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const intersect = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const walker = document.createTreeWalker(slide, NodeFilter.SHOW_TEXT);
  let node, nodes = 0, characters = 0;
  while ((node = walker.nextNode())) {
    if (++nodes > 20000 || characters >= 8192 || performance.now() - started > 150) { skip('collection_budget'); break; }
    if (!node.textContent.trim()) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest('script,style')) continue;
    const owner = parent.closest('.shape[data-path]');
    let clip = viewport, reason = '', hidden = false, depth = 0;
    for (let e = parent; e; e = e.parentElement) {
      if (++depth > 64) { reason = 'ancestry_budget'; break; }
      const s = style(e);
      if (s.display === 'none' || s.visibility !== 'visible' || Number(s.opacity) === 0) { hidden = true; break; }
      if (s.transform !== 'none') {
        const m = new DOMMatrixReadOnly(s.transform);
        if (!m.is2D || Math.abs(m.b) > 0.0001 || Math.abs(m.c) > 0.0001 || m.a <= 0 || m.d <= 0) reason = 'rotated_or_skewed_text';
      }
      if (s.writingMode !== 'horizontal-tb' || s.textShadow !== 'none' || s.filter !== 'none' || s.clipPath !== 'none' || Number.parseFloat(s.webkitTextStrokeWidth) > 0) reason = 'unsupported_text_effect';
      const b = e.getBoundingClientRect();
      if (s.overflowX !== 'visible') clip = { ...clip, left: Math.max(clip.left, b.left), right: Math.min(clip.right, b.right) };
      if (s.overflowY !== 'visible') clip = { ...clip, top: Math.max(clip.top, b.top), bottom: Math.min(clip.bottom, b.bottom) };
      if (e === slide) break;
    }
    if (hidden) continue;
    if (!owner || !parent.closest('.shape-text')) reason = 'unsupported_text_container';
    if (reason) { skip(reason); continue; }
    // Zero-alpha text has no painted glyphs. Other alpha/effects remain candidates.
    const color = style(parent).webkitTextFillColor || style(parent).color;
    if (color === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(color)) continue;
    const ownerPath = owner.getAttribute('data-path');
    if (!ownerPath || ownerPath.length > 256) { skip('element_identity_unavailable'); continue; }
    if (!owners.has(owner)) owners.set(owner, { index: owners.size, path: ownerPath });
    const identity = owners.get(owner);
    const range = document.createRange();
    let offset = 0;
    for (const character of node.textContent) {
      if (++characters > 8192 || performance.now() - started > 150) { skip('collection_budget'); break; }
      const end = offset + character.length;
      if (!/\s/u.test(character)) {
        range.setStart(node, offset); range.setEnd(node, end);
        for (const raw of range.getClientRects()) {
          const b = intersect(raw, clip);
          if (b.right > b.left && b.bottom > b.top) rects.push({ ...b, owner: identity });
          if (rects.length >= 8192) break;
        }
      }
      offset = end;
      if (rects.length >= 8192) { skip('collection_budget'); break; }
    }
    if (rects.length >= 8192) break;
  }
  result.assessed_text_elements = owners.size;
  // A sweep avoids comparing every character with every other character on a page.
  rects.sort((a, b) => a.left - b.left);
  const pairs = new Set();
  let comparisons = 0, stopped = false;
  for (let i = 0; i < rects.length && !stopped; i++) {
    const a = rects[i];
    for (let j = i + 1; j < rects.length && rects[j].left < a.right; j++) {
      if (++comparisons > 100000 || performance.now() - started > 200) { skip('comparison_budget'); stopped = true; break; }
      const b = rects[j];
      if (a.owner.index === b.owner.index) continue;
      const key = [a.owner.index, b.owner.index].sort((x, y) => x - y).join(':');
      if (pairs.has(key)) continue;
      const overlap = intersect(a, b);
      // Subpixel contact is insufficient evidence of a visible collision.
      if (overlap.right - overlap.left <= 1 || overlap.bottom - overlap.top <= 1) continue;
      pairs.add(key);
      const round = v => Math.round(v * 10) / 10;
      result.warnings.push({ type: 'text_collision_candidate', severity: 'warning', paths: [a.owner.path, b.owner.path],
        bounds: { x: round(overlap.left), y: round(overlap.top), width: round(overlap.right - overlap.left), height: round(overlap.bottom - overlap.top) } });
      if (result.warnings.length >= 16) { skip('finding_budget'); stopped = true; break; }
    }
  }
  if (!owners.size && result.status === 'partial') result.status = 'not_assessed';
  return result;
})()`;
