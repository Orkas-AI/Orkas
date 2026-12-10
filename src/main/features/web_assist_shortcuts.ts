/** Ordinary browser controls for the task browser's user: keyboard shortcuts
 * and the page context menu. Pure decisions only; `web_assist.ts` owns the
 * effects. Requester-delegated design (browser review item 10, 2026-11-28),
 * following Chrome's bindings. */

export type WebAssistShortcut =
  | 'new_tab' | 'close_tab' | 'reopen_tab' | 'focus_address'
  | 'reload' | 'back' | 'forward' | 'find' | 'find_next' | 'find_previous';

/** Physical keys, so the bindings survive non-Latin keyboard layouts. */
const LETTERS: Record<string, string> = { KeyT: 't', KeyW: 'w', KeyL: 'l', KeyR: 'r', KeyF: 'f', KeyG: 'g' };

/** Cmd on macOS and Ctrl elsewhere, as in Chrome. Cmd+Left/Right are left to
 * text fields (line start/end); macOS uses Cmd+[ and Cmd+] for history. */
export function webAssistShortcut(
  input: { type?: string; key?: string; code?: string; meta?: boolean; control?: boolean; alt?: boolean; shift?: boolean; isComposing?: boolean },
  platform: string,
): WebAssistShortcut | null {
  if (input.type !== 'keyDown' || input.isComposing) return null;
  const mac = platform === 'darwin';
  const key = String(input.key || '');
  const code = String(input.code || '');
  const letter = LETTERS[code] || (key.length === 1 ? key.toLowerCase() : '');
  const primary = mac ? !!input.meta && !input.control : !!input.control && !input.meta;
  if (primary && !input.alt) {
    if (letter === 't') return input.shift ? 'reopen_tab' : 'new_tab';
    if (letter === 'g' && mac) return input.shift ? 'find_previous' : 'find_next';
    if (input.shift) return null;
    if (letter === 'w') return 'close_tab';
    if (letter === 'l') return 'focus_address';
    if (letter === 'r') return 'reload';
    if (letter === 'f') return 'find';
    if (mac && (code === 'BracketLeft' || key === '[')) return 'back';
    if (mac && (code === 'BracketRight' || key === ']')) return 'forward';
    return null;
  }
  if (mac || input.control || input.meta) return null;
  if (input.alt && !input.shift && key === 'ArrowLeft') return 'back';
  if (input.alt && !input.shift && key === 'ArrowRight') return 'forward';
  if (input.alt) return null;
  if (key === 'F5' && !input.shift) return 'reload';
  if (key === 'F3') return input.shift ? 'find_previous' : 'find_next';
  return null;
}

export type WebAssistMenuItem =
  | 'open_link_new_tab' | 'open_link_external' | 'copy_link'
  | 'save_image' | 'copy_image' | 'copy_image_address'
  | 'copy' | 'search_selection'
  | 'undo' | 'redo' | 'cut' | 'paste' | 'select_all'
  | 'back' | 'forward' | 'reload'
  | 'separator';

const webUrl = (value: unknown): boolean => /^https?:\/\//iu.test(String(value || ''));

/** Items for a right-click, from what is under the pointer (Electron's
 * context-menu params). Only web links and images get link/image actions. */
export function webAssistContextMenuItems(
  params: {
    linkURL?: string; srcURL?: string; mediaType?: string; selectionText?: string; isEditable?: boolean;
    editFlags?: { canUndo?: boolean; canRedo?: boolean; canCut?: boolean; canCopy?: boolean; canPaste?: boolean; canSelectAll?: boolean };
  },
  history: { canGoBack: boolean; canGoForward: boolean },
): Array<{ id: WebAssistMenuItem; enabled: boolean }> {
  const groups: Array<Array<{ id: WebAssistMenuItem; enabled: boolean }>> = [];
  const item = (id: WebAssistMenuItem, enabled = true) => ({ id, enabled });
  if (webUrl(params.linkURL)) groups.push([item('open_link_new_tab'), item('open_link_external'), item('copy_link')]);
  if (params.mediaType === 'image' && params.srcURL) {
    groups.push(webUrl(params.srcURL)
      ? [item('save_image'), item('copy_image'), item('copy_image_address')]
      : [item('copy_image')]);
  }
  const flags = params.editFlags || {};
  if (params.isEditable) {
    groups.push([item('undo', !!flags.canUndo), item('redo', !!flags.canRedo)]);
    groups.push([item('cut', !!flags.canCut), item('copy', !!flags.canCopy), item('paste', !!flags.canPaste), item('select_all', !!flags.canSelectAll)]);
  } else if (String(params.selectionText || '').trim()) {
    groups.push([item('copy'), item('search_selection')]);
  }
  if (!groups.length) groups.push([item('back', history.canGoBack), item('forward', history.canGoForward), item('reload')]);
  return groups.flatMap((group, index) => (index ? [item('separator'), ...group] : group));
}
