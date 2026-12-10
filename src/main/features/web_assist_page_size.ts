/** Per-tab page size for the task browser, applied through renderer zoom.
 *
 * Device emulation was retired on 2026-10-09 because cross-origin frame
 * hit-testing broke under it. Every mode here is a zoom factor plus, for a
 * fixed size, a native view letterboxed inside the panel, so page input in CSS
 * pixels keeps working. Only the CSS layout size changes: no touch, user
 * agent or device pixel ratio emulation. */

/** 1280 is the common floor for a site's desktop breakpoint. */
export const DESKTOP_VIEWPORT_WIDTH = 1280;
/** Upper zoom bound: a phone width can fill a wider panel. */
export const MAX_PAGE_ZOOM = 2;
export const MIN_PAGE_ZOOM = 0.25;
/** Zoom steps for the user's zoom in/out, as render scale. */
export const PAGE_ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2] as const;
export const PAGE_SIZE_PRESETS = {
  '390x844': [390, 844],
  '768x1024': [768, 1024],
  '1280x800': [1280, 800],
  '1920x1080': [1920, 1080],
} as const;
export type PageSizePreset = keyof typeof PAGE_SIZE_PRESETS;

export type PageSize =
  | { mode: 'auto' }
  | { mode: 'scale'; scale: number }
  | { mode: 'fixed'; preset: PageSizePreset };

export interface PageLayout {
  /** Renderer zoom factor for the tab. */
  zoom: number;
  /** Native view size inside the panel rectangle. */
  view: { width: number; height: number };
  /** Resulting page layout size in CSS pixels. */
  viewport: [number, number];
}

const AUTO: PageSize = { mode: 'auto' };

export function isPageSizePreset(value: unknown): value is PageSizePreset {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PAGE_SIZE_PRESETS, value);
}

function clampZoom(value: number): number {
  return Math.min(MAX_PAGE_ZOOM, Math.max(MIN_PAGE_ZOOM, value));
}

/** Zoom, native view size and CSS layout size for one panel rectangle. */
export function pageLayout(size: PageSize | undefined, panel: { width: number; height: number }): PageLayout {
  const width = Math.max(1, Math.round(panel.width));
  const height = Math.max(1, Math.round(panel.height));
  const current = size || AUTO;
  if (current.mode === 'fixed') {
    const [pageWidth, pageHeight] = PAGE_SIZE_PRESETS[current.preset];
    const fit = Math.min(MAX_PAGE_ZOOM, width / pageWidth, height / pageHeight);
    if (fit < MIN_PAGE_ZOOM) {
      // Chromium cannot zoom out further: the panel shows less than the preset.
      // Report the size actually laid out rather than the one requested.
      const view = { width: Math.min(width, Math.floor(pageWidth * MIN_PAGE_ZOOM)), height: Math.min(height, Math.round(pageHeight * MIN_PAGE_ZOOM)) };
      return { zoom: MIN_PAGE_ZOOM, view, viewport: [Math.round(view.width / MIN_PAGE_ZOOM), Math.round(view.height / MIN_PAGE_ZOOM)] };
    }
    // Blink truncates the fractional CSS viewport. Choose the widest native
    // view that fits the panel and reaches both requested breakpoints.
    const minWidth = Math.ceil(pageWidth * MIN_PAGE_ZOOM);
    let viewWidth = Math.max(minWidth, Math.floor(pageWidth * fit));
    let viewHeight = Math.ceil(viewWidth * pageHeight / pageWidth);
    while (viewWidth > minWidth && (viewHeight > height || Math.floor(viewHeight * pageWidth / viewWidth) !== pageHeight)) {
      viewWidth -= 1;
      viewHeight = Math.ceil(viewWidth * pageHeight / pageWidth);
    }
    viewHeight = Math.min(viewHeight, height);
    return {
      zoom: viewWidth / pageWidth,
      view: { width: viewWidth, height: viewHeight },
      viewport: [pageWidth, Math.floor(viewHeight * pageWidth / viewWidth)],
    };
  }
  const zoom = current.mode === 'scale'
    ? clampZoom(current.scale)
    : Math.min(1, width / DESKTOP_VIEWPORT_WIDTH);
  return { zoom, view: { width, height }, viewport: [Math.round(width / zoom), Math.round(height / zoom)] };
}

/** A fixed size sits at the top of the panel, centred horizontally. */
export function pageViewBounds<T extends { x: number; y: number; width: number; height: number }>(
  size: PageSize | undefined,
  panel: T,
): T {
  if (size?.mode !== 'fixed') return panel;
  const { view } = pageLayout(size, panel);
  return { ...panel, x: panel.x + Math.floor((panel.width - view.width) / 2), width: view.width, height: view.height };
}

/** The next user zoom step from the current layout, or Auto for `reset`. */
export function stepPageSize(
  size: PageSize | undefined,
  panel: { width: number; height: number },
  direction: 'in' | 'out' | 'reset',
): PageSize {
  if (direction === 'reset') return AUTO;
  const current = pageLayout(size, panel).zoom;
  const epsilon = 0.005;
  const next = direction === 'in'
    ? PAGE_ZOOM_STEPS.find(step => step > current + epsilon) ?? MAX_PAGE_ZOOM
    : [...PAGE_ZOOM_STEPS].reverse().find(step => step < current - epsilon) ?? MIN_PAGE_ZOOM;
  return { mode: 'scale', scale: next };
}

/** Stable name for snapshots and the renderer menu. */
export function pageSizeName(size: PageSize | undefined): 'auto' | 'scale' | PageSizePreset {
  if (!size || size.mode === 'auto') return 'auto';
  return size.mode === 'fixed' ? size.preset : 'scale';
}

/** Cmd (macOS) or Ctrl with =/+, - or 0, as in Chrome; never during composition. */
export function pageZoomShortcut(
  input: { type?: string; key?: string; code?: string; meta?: boolean; control?: boolean; alt?: boolean; isComposing?: boolean },
  platform: string,
): 'in' | 'out' | 'reset' | null {
  if (input.type !== 'keyDown' || input.isComposing || input.alt) return null;
  if (!(platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta)) return null;
  const key = input.key || '';
  const code = input.code || '';
  if (key === '=' || key === '+' || code === 'NumpadAdd') return 'in';
  if (key === '-' || key === '_' || code === 'NumpadSubtract') return 'out';
  if (key === '0' || code === 'Numpad0') return 'reset';
  return null;
}
