import path from 'node:path';

export const MAX_LAYOUT_BYTES = 200 * 1024 * 1024;

export function validOutputPath(relative: string, name: string): boolean {
  const parts = relative.split('/');
  return Array.from(relative).length <= 512 && parts.at(-1) === name && parts.every(part =>
    part && Buffer.byteLength(part) <= 255 && !part.startsWith('.') && !/[. ]$/.test(part)
    && !/[\u0000-\u001f\u007f\\:<>"|?*]/.test(part)
    && !/^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part));
}

export function layoutPath(root: string, absolute: string): string | undefined {
  const relative = path.relative(root, absolute);
  if (path.isAbsolute(relative)) return;
  const portable = relative.split(path.sep).join('/');
  if (validOutputPath(portable, path.basename(absolute))) return portable;
}
