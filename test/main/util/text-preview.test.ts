import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readTextPreview, TEXT_PREVIEW_BYTES } from '../../../src/main/util/text-preview';
import { replaceTextAtomicSync, writeExistingTextSync } from '../../../src/main/storage';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function file(content: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-text-preview-'));
  dirs.push(dir);
  const name = path.join(dir, 'data.csv');
  fs.writeFileSync(name, content);
  return name;
}
describe('bounded text preview', () => {
  it('strips only the leading BOM and preserves complete data at the limit', () => {
    expect(readTextPreview(file('\uFEFFid,value\n001,中文'))).toEqual({ text: 'id,value\n001,中文', truncated: false });
    const content = 'a'.repeat(TEXT_PREVIEW_BYTES);
    expect(readTextPreview(file(content))).toEqual({ text: content, truncated: false });
  });
  it('reports truncation without leaking a replacement character at a UTF-8 boundary', () => {
    const prefix = 'a'.repeat(TEXT_PREVIEW_BYTES - 1);
    const name = file(prefix + '中文\n');
    expect(readTextPreview(name)).toEqual({ text: prefix, truncated: true });
    expect(readTextPreview(name, true)).not.toHaveProperty('editRevision');
    expect(fs.readFileSync(name, 'utf8')).toBe(prefix + '中文\n');
  });
});

describe.each([['workspace', writeExistingTextSync], ['Library', replaceTextAtomicSync]] as const)(
  '%s text editing',
  (_scope, write) => {
    it('preserves an edit across a rename and supports another save without reopening', () => {
      const original = file('\uFEFFid,中文\n001,first\n');
      const renamed = path.join(path.dirname(original), 'renamed.csv');
      const preview = readTextPreview(original, true);
      expect(preview.text).toBe('id,中文\n001,first\n');
      fs.renameSync(original, renamed);
      const first = write(renamed, 'id,中文\n001,revised\n', preview.editRevision!, TEXT_PREVIEW_BYTES);
      const revision = typeof first === 'string' ? first : first.editRevision;
      write(renamed, 'id,中文\n', revision, TEXT_PREVIEW_BYTES);
      expect(fs.readFileSync(renamed, 'utf8')).toBe('id,中文\n');
      expect(fs.existsSync(original)).toBe(false);
    });

    it('refuses to edit an identical replacement after the original moved away', () => {
      const original = file('id,value\n001,approved\n');
      const retained = path.join(path.dirname(original), 'retained.csv');
      const { editRevision } = readTextPreview(original, true);
      fs.renameSync(original, retained);
      fs.writeFileSync(original, 'id,value\n001,approved\n');
      expect(() => write(original, 'stale edit', editRevision!, TEXT_PREVIEW_BYTES)).toThrow('file_edit_conflict');
      expect(fs.readFileSync(original, 'utf8')).toBe('id,value\n001,approved\n');
      expect(fs.readFileSync(retained, 'utf8')).toBe('id,value\n001,approved\n');
      expect(fs.readdirSync(path.dirname(original)).sort()).toEqual(['data.csv', 'retained.csv']);
    });
  },
);
