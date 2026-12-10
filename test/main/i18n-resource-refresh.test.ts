import { beforeEach, describe, expect, it, vi } from 'vitest';

// Model the user's long-running main process: it has already served an older
// locale before a renderer-only source update adds controls. Never edit shared
// locale files or rely on resetting the cache between the two window boots.
const resource = vi.hoisted(() => ({ revision: 0, missing: false, malformed: false }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const isRendererLocale = (file: unknown) => /[/\\]renderer[/\\]locales[/\\](zh|en)\.json$/.test(String(file));
  return {
    ...fs,
    statSync: (...args: any[]) => {
      if (!isRendererLocale(args[0])) return (fs.statSync as any)(...args);
      if (resource.missing) throw new Error('ENOENT');
      return { mtimeMs: resource.revision, ctimeMs: resource.revision, size: 100 + resource.revision };
    },
    readFileSync: (...args: any[]) => {
      if (!isRendererLocale(args[0])) return (fs.readFileSync as any)(...args);
      if (resource.missing) throw new Error('ENOENT');
      if (resource.malformed) return '{';
      const table = JSON.parse((fs.readFileSync as any)(...args));
      if (!resource.revision) for (const key of ['reselect', 'discard_edit_hint', 'continue_edit', 'discard_exit']) {
        delete table['region_questions.' + key];
      }
      return JSON.stringify(table);
    },
  };
});
import { _resetCacheForTests, getRendererBootTables, getRendererTables } from '../../src/main/i18n';

beforeEach(() => {
  resource.revision = 0; resource.missing = false; resource.malformed = false;
  _resetCacheForTests();
});

describe('renderer locale resource lifecycle', () => {
  it('serves new controls to the next preview and async locale request in the same main process', () => {
    const old = getRendererBootTables('zh');
    expect(old.zh?.['region_questions.discard_exit']).toBeUndefined();
    resource.revision++;
    const fresh = getRendererBootTables('zh');
    expect(fresh.zh?.['region_questions.discard_exit']).toBe('放弃并退出');
    expect(fresh.zh?.['region_questions.continue_edit']).toBe('继续编辑');
    expect(fresh.en?.['region_questions.reselect']).toBe('Select again');
    expect(getRendererTables().zh['region_questions.discard_edit_hint']).toContain('已加入批次');
    // An already-open window's immutable boot snapshot is not mutated in place.
    expect(old.zh?.['region_questions.discard_exit']).toBeUndefined();
    expect(getRendererBootTables('zh').zh).toBe(fresh.zh);
  });

  it('recovers a missing or malformed resource without caching failure forever', () => {
    resource.missing = true;
    expect(getRendererBootTables('zh').zh).toEqual({});
    resource.missing = false; resource.revision++; resource.malformed = true;
    expect(getRendererBootTables('zh').zh).toEqual({});
    resource.malformed = false;
    expect(getRendererBootTables('zh').zh?.['region_questions.discard_exit']).toBe('放弃并退出');
  });
});
