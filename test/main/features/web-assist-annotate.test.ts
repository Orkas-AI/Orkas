import { describe, expect, it } from 'vitest';
import { sanitizeWebAssistPick, webAssistPickHighlightSvg } from '../../../src/main/features/web_assist_annotate';

// 2026-11-28 (browser review item 9): what the page's picker reports is page
// data. The host keeps only a bounded, typed pick inside the visible viewport.
describe('task browser pick results', () => {
  const viewport = { width: 1280, height: 800 };

  it('keeps an element pick inside the viewport with a bounded, typed label', () => {
    expect(sanitizeWebAssistPick({ kind: 'element', rect: { x: 100, y: 50, width: 80, height: 30 },
      target: { type: 'button', label: '  Ship\n order  ', value: 'secret' } }, viewport))
      .toEqual({ kind: 'element', rect: { x: 100, y: 50, width: 80, height: 30 }, target: { type: 'button', label: 'Ship order' } });
    // Partly off-screen: clamped to what the user could see.
    expect(sanitizeWebAssistPick({ kind: 'area', rect: { x: -20, y: 780, width: 100, height: 60 } }, viewport))
      .toEqual({ kind: 'area', rect: { x: 0, y: 780, width: 80, height: 20 } });
    const long = sanitizeWebAssistPick({ kind: 'element', rect: { x: 0, y: 0, width: 10, height: 10 },
      target: { type: 'script', label: 'x'.repeat(200) + '\u0000' } }, viewport);
    expect(long).toMatchObject({ target: { type: 'element' } });
    expect((long as any).target.label).toHaveLength(60);
    expect((long as any).target.label.endsWith('…')).toBe(true);
  });

  // 2026-11-30 (requested): an element pick keeps the page's CSS selector for
  // the chat line's inline code; one that is too long or could break out of
  // that code is dropped whole, never cut to a selector of another element.
  it('keeps a usable selector and drops one it cannot show whole', () => {
    const rect = { x: 10, y: 10, width: 40, height: 20 };
    const pick = (selector: unknown) => sanitizeWebAssistPick({ kind: 'element', rect, target: { type: 'button', label: 'Save', selector } }, viewport) as any;
    expect(pick('  #toolbar > button.save:nth-of-type(2) ').target).toEqual({ type: 'button', label: 'Save', selector: '#toolbar > button.save:nth-of-type(2)' });
    expect(pick('a'.repeat(200)).target.selector).toHaveLength(200);
    for (const selector of ['a'.repeat(201), 'div[title="`x`"]', 'div\nspan', '', '   ', 42, null, undefined]) {
      expect(pick(selector).target, JSON.stringify(selector)).toEqual({ type: 'button', label: 'Save' });
    }
    // An area has no element, so no selector.
    expect(sanitizeWebAssistPick({ kind: 'area', rect, target: { selector: '#x' } }, viewport)).toEqual({ kind: 'area', rect });
  });

  it('rejects picks that are not a visible element or area', () => {
    for (const raw of [
      null, 'button', { kind: 'page', rect: { x: 0, y: 0, width: 10, height: 10 } },
      { kind: 'element' },
      { kind: 'area', rect: { x: 0, y: 0, width: Number.NaN, height: 10 } },
      { kind: 'area', rect: { x: '0', y: 0, width: 10, height: 10 } },
      { kind: 'area', rect: { x: 2000, y: 0, width: 10, height: 10 } },
      { kind: 'element', rect: { x: 10, y: 10, width: 0, height: 0 }, target: { type: 'button', label: 'Gone' } },
    ]) {
      expect(sanitizeWebAssistPick(raw, viewport), JSON.stringify(raw)).toBeNull();
    }
  });

  it('draws the outline and a bounded number at capture scale', () => {
    const svg = webAssistPickHighlightSvg({ x: 100, y: 50, width: 80, height: 30 }, 3, { x: 2, y: 2 });
    expect(svg).toContain('<rect x="200" y="100" width="160" height="60"');
    expect(svg).toContain('stroke-width="6"');
    expect(svg).toMatch(/>3<\/text>$/);
    expect(webAssistPickHighlightSvg({ x: 0, y: 0, width: 5, height: 5 }, 0, { x: 1, y: 1 })).toMatch(/>1<\/text>$/);
    expect(webAssistPickHighlightSvg({ x: 0, y: 0, width: 5, height: 5 }, 150, { x: 1, y: 1 })).toMatch(/>99<\/text>$/);
    // The badge stays on the image even for a pick at the top-left corner.
    expect(webAssistPickHighlightSvg({ x: 0, y: 0, width: 5, height: 5 }, 1, { x: 1, y: 1 })).toContain('cx="11" cy="11"');
  });
});
