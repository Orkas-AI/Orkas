import { describe, expect, it } from 'vitest';
import { webAssistContextMenuItems, webAssistShortcut } from '../../../src/main/features/web_assist_shortcuts';

// 2026-11-28 (browser review item 10; the requester delegated the design):
// Chrome's browser bindings for the task browser's user. The oracle is
// Chrome's documented shortcuts per platform, with Cmd+Left/Right left to
// text fields.
const down = (key: string, code: string, mods: Record<string, boolean> = {}) => ({ type: 'keyDown', key, code, ...mods });

describe('task browser shortcuts', () => {
  it('maps Chrome\'s macOS bindings, including on non-Latin layouts', () => {
    const mac = (input: ReturnType<typeof down>) => webAssistShortcut(input, 'darwin');
    expect(mac(down('t', 'KeyT', { meta: true }))).toBe('new_tab');
    expect(mac(down('T', 'KeyT', { meta: true, shift: true }))).toBe('reopen_tab');
    expect(mac(down('w', 'KeyW', { meta: true }))).toBe('close_tab');
    expect(mac(down('l', 'KeyL', { meta: true }))).toBe('focus_address');
    expect(mac(down('r', 'KeyR', { meta: true }))).toBe('reload');
    expect(mac(down('[', 'BracketLeft', { meta: true }))).toBe('back');
    expect(mac(down(']', 'BracketRight', { meta: true }))).toBe('forward');
    expect(mac(down('f', 'KeyF', { meta: true }))).toBe('find');
    expect(mac(down('g', 'KeyG', { meta: true }))).toBe('find_next');
    expect(mac(down('G', 'KeyG', { meta: true, shift: true }))).toBe('find_previous');
    // Russian layout: the T key types "е" but is still Cmd+T.
    expect(mac(down('е', 'KeyT', { meta: true }))).toBe('new_tab');
  });

  it('leaves macOS look-alikes to the page', () => {
    for (const input of [
      down('t', 'KeyT', { control: true }), down('t', 'KeyT', { meta: true, control: true }), down('t', 'KeyT', { meta: true, alt: true }),
      down('ArrowLeft', 'ArrowLeft', { meta: true }), down('ArrowLeft', 'ArrowLeft', { alt: true }), down('W', 'KeyW', { meta: true, shift: true }),
      down('F5', 'F5'), down('F3', 'F3'), down('t', 'KeyT'), down('a', 'KeyA', { meta: true }),
      { ...down('t', 'KeyT', { meta: true }), type: 'keyUp' }, { ...down('t', 'KeyT', { meta: true }), isComposing: true },
    ]) {
      expect(webAssistShortcut(input, 'darwin'), JSON.stringify(input)).toBeNull();
    }
  });

  it('maps Chrome\'s Windows and Linux bindings and leaves look-alikes to the page', () => {
    for (const platform of ['win32', 'linux']) {
      const key = (input: ReturnType<typeof down>) => webAssistShortcut(input, platform);
      expect(key(down('t', 'KeyT', { control: true }))).toBe('new_tab');
      expect(key(down('T', 'KeyT', { control: true, shift: true }))).toBe('reopen_tab');
      expect(key(down('w', 'KeyW', { control: true }))).toBe('close_tab');
      expect(key(down('l', 'KeyL', { control: true }))).toBe('focus_address');
      expect(key(down('r', 'KeyR', { control: true }))).toBe('reload');
      expect(key(down('F5', 'F5'))).toBe('reload');
      expect(key(down('ArrowLeft', 'ArrowLeft', { alt: true }))).toBe('back');
      expect(key(down('ArrowRight', 'ArrowRight', { alt: true }))).toBe('forward');
      expect(key(down('f', 'KeyF', { control: true }))).toBe('find');
      expect(key(down('F3', 'F3'))).toBe('find_next');
      expect(key(down('F3', 'F3', { shift: true }))).toBe('find_previous');
      for (const input of [
        down('t', 'KeyT', { meta: true }), down('[', 'BracketLeft', { control: true }), down('g', 'KeyG', { control: true }),
        down('F5', 'F5', { alt: true }), down('F5', 'F5', { shift: true }), down('t', 'KeyT', { control: true, alt: true }),
        down('ArrowLeft', 'ArrowLeft', { alt: true, shift: true }), down('ArrowLeft', 'ArrowLeft', { control: true }),
      ]) {
        expect(key(input), `${platform} ${JSON.stringify(input)}`).toBeNull();
      }
    }
  });
});

describe('task browser context menu', () => {
  const history = { canGoBack: true, canGoForward: false };
  const ids = (items: Array<{ id: string; enabled: boolean }>) => items.map(item => (item.enabled ? item.id : `${item.id}:off`));

  it('offers link, image, selection and field actions for what is under the pointer', () => {
    expect(ids(webAssistContextMenuItems({ linkURL: 'https://example.com/a' }, history)))
      .toEqual(['open_link_new_tab', 'open_link_external', 'copy_link']);
    expect(ids(webAssistContextMenuItems({ mediaType: 'image', srcURL: 'https://cdn.example.com/p.png', linkURL: 'https://example.com/p' }, history)))
      .toEqual(['open_link_new_tab', 'open_link_external', 'copy_link', 'separator', 'save_image', 'copy_image', 'copy_image_address']);
    // A data: image can be copied, not saved or addressed.
    expect(ids(webAssistContextMenuItems({ mediaType: 'image', srcURL: 'data:image/png;base64,AAAA' }, history))).toEqual(['copy_image']);
    expect(ids(webAssistContextMenuItems({ selectionText: '  order 123 ' }, history))).toEqual(['copy', 'search_selection']);
    expect(ids(webAssistContextMenuItems({ isEditable: true, selectionText: 'x',
      editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: true, canSelectAll: true } }, history)))
      .toEqual(['undo', 'redo:off', 'separator', 'cut', 'copy', 'paste', 'select_all']);
  });

  it('falls back to page history for anything else, including non-web links', () => {
    expect(ids(webAssistContextMenuItems({}, history))).toEqual(['back', 'forward:off', 'reload']);
    expect(ids(webAssistContextMenuItems({ linkURL: 'javascript:alert(1)', selectionText: '   ' }, history))).toEqual(['back', 'forward:off', 'reload']);
    expect(ids(webAssistContextMenuItems({ linkURL: 'mailto:a@example.com' }, { canGoBack: false, canGoForward: true }))).toEqual(['back:off', 'forward', 'reload']);
  });
});
