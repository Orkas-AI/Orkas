import { describe, expect, it } from 'vitest';
import {
  pageLayout, pageSizeName, pageViewBounds, stepPageSize, isPageSizePreset, MAX_PAGE_ZOOM, MIN_PAGE_ZOOM,
} from '../../../src/main/features/web_assist_page_size';

// Page size is the layout the user or AI reads, so the oracle is the CSS size
// a page would see and where its pixels sit inside the panel.
describe('task browser page size', () => {
  it('keeps the desktop layout scaled into a narrow panel and at full size in a wide one', () => {
    expect(pageLayout(undefined, { width: 400, height: 700 })).toEqual({
      zoom: 0.3125, view: { width: 400, height: 700 }, viewport: [1280, 2240],
    });
    expect(pageLayout({ mode: 'auto' }, { width: 1600, height: 900 })).toEqual({
      zoom: 1, view: { width: 1600, height: 900 }, viewport: [1600, 900],
    });
  });

  it('lays out an exact size and letterboxes it at the top of the panel', () => {
    const wide = pageLayout({ mode: 'fixed', preset: '1920x1080' }, { width: 760, height: 700 });
    expect(wide.viewport).toEqual([1920, 1080]);
    expect(Math.floor(wide.view.width / wide.zoom)).toBe(1920);
    expect(Math.floor(wide.view.height / wide.zoom)).toBe(1080);
    expect(wide.view.width).toBeGreaterThanOrEqual(756);
    expect(wide.view.width).toBeLessThanOrEqual(760);
    const bounds = pageViewBounds({ mode: 'fixed', preset: '1920x1080' }, { x: 900, y: 80, width: 760, height: 700 });
    expect(bounds).toEqual({ x: 900 + Math.floor((760 - wide.view.width) / 2), y: 80, ...wide.view });

    // A phone in a wider panel zooms above 1 and is centred.
    const phone = pageLayout({ mode: 'fixed', preset: '390x844' }, { width: 760, height: 900 });
    expect(phone.viewport).toEqual([390, 844]);
    expect(phone.zoom).toBeGreaterThan(1);
    // The CSS width is exact (2026-11-27 Electron run: rounding the view gave 391).
    expect(phone.view.width / phone.zoom).toBe(390);
    expect(phone.view.height).toBeLessThanOrEqual(900);
    expect(Math.abs(phone.view.height / phone.zoom - 844)).toBeLessThan(1);
    expect(pageViewBounds({ mode: 'fixed', preset: '390x844' }, { x: 900, y: 80, width: 760, height: 900 }))
      .toEqual({ x: 900 + Math.floor((760 - phone.view.width) / 2), y: 80, width: phone.view.width, height: phone.view.height });
    // Auto and zoom always fill the panel.
    const panel = { x: 1, y: 2, width: 300, height: 400 };
    expect(pageViewBounds(undefined, panel)).toBe(panel);
    expect(pageViewBounds({ mode: 'scale', scale: 0.5 }, panel)).toBe(panel);
  });

  it('never exceeds the zoom bounds, however small or large the panel is', () => {
    expect(pageLayout({ mode: 'fixed', preset: '390x844' }, { width: 3000, height: 3000 }).zoom).toBe(MAX_PAGE_ZOOM);
    // Below Chromium's minimum zoom the panel shows less than the preset: say so.
    expect(pageLayout({ mode: 'fixed', preset: '1920x1080' }, { width: 400, height: 700 })).toEqual({
      zoom: MIN_PAGE_ZOOM, view: { width: 400, height: 270 }, viewport: [1600, 1080],
    });
    expect(pageLayout({ mode: 'scale', scale: 9 }, { width: 400, height: 400 }).zoom).toBe(MAX_PAGE_ZOOM);
    expect(pageLayout({ mode: 'scale', scale: 0 }, { width: 400, height: 400 }).zoom).toBe(MIN_PAGE_ZOOM);
  });

  it('steps zoom from the current layout and resets to the desktop layout', () => {
    const panel = { width: 400, height: 700 };
    expect(stepPageSize(undefined, panel, 'in')).toEqual({ mode: 'scale', scale: 0.33 });
    expect(stepPageSize(undefined, panel, 'out')).toEqual({ mode: 'scale', scale: 0.25 });
    let size = stepPageSize(undefined, panel, 'in');
    const seen: number[] = [];
    for (let i = 0; i < 12; i++) {
      size = stepPageSize(size, panel, 'in');
      seen.push(pageLayout(size, panel).zoom);
    }
    expect(seen.slice(0, 7)).toEqual([0.5, 0.67, 0.8, 1, 1.25, 1.5, 2]);
    expect(seen.at(-1)).toBe(MAX_PAGE_ZOOM);
    // Zooming in narrows the layout, which a responsive site may reflow.
    expect(pageLayout({ mode: 'scale', scale: 1 }, panel).viewport[0]).toBe(400);
    // From an exact size, steps start at the zoom it is shown at.
    expect(stepPageSize({ mode: 'fixed', preset: '1920x1080' }, { width: 760, height: 700 }, 'in'))
      .toEqual({ mode: 'scale', scale: 0.5 });
    expect(stepPageSize({ mode: 'scale', scale: 1.5 }, panel, 'reset')).toEqual({ mode: 'auto' });
  });

  it('names sizes for snapshots and accepts only the published presets', () => {
    expect(pageSizeName(undefined)).toBe('auto');
    expect(pageSizeName({ mode: 'scale', scale: 0.5 })).toBe('scale');
    expect(pageSizeName({ mode: 'fixed', preset: '768x1024' })).toBe('768x1024');
    for (const preset of ['390x844', '768x1024', '1280x800', '1920x1080']) expect(isPageSizePreset(preset)).toBe(true);
    for (const value of ['1920X1080', '1920x1081', 'toString', '__proto__', '', 1920, null]) expect(isPageSizePreset(value)).toBe(false);
  });
});
