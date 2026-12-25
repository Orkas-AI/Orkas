import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { expect, it } from 'vitest';
import { LOCALES } from '../../src/main/i18n';

it('provides region editing, error and recovery copy in every registered locale without fallback', () => {
  const root = path.resolve(__dirname, '../../src/renderer');
  const locales = LOCALES.map(locale => locale.code);
  expect(locales.length).toBeGreaterThan(1);
  const source = ['region-questions.js', 'region-question-inline.js']
    .map(file => fs.readFileSync(path.join(root, 'modules', file), 'utf8')).join('\n');
  const english = JSON.parse(fs.readFileSync(path.join(root, 'locales/en.json'), 'utf8'));
  const keys = new Set([...source.matchAll(/tt\('([^']+)'\)/g)].map(match => match[1]));
  // Computed recovery/status keys are part of the same user-visible surface.
  for (const key of ['scope', 'unsupported_source', 'pending', 'draft', 'discard_hint', 'stop_hint', 'exit_select']) keys.add(key);
  // Inventory the entire namespace, not just the branches the DOM fixture visits.
  for (const key of Object.keys(english)) if (key.startsWith('region_questions.')) keys.add(key.slice('region_questions.'.length));
  const sharedKeys = new Set([...source.matchAll(/['"]((?:common|chat|memory|video_canvas)\.[\w.]+)['"]/g)].map(match => match[1]));
  for (const locale of locales) {
    const table = JSON.parse(fs.readFileSync(path.join(root, 'locales', locale + '.json'), 'utf8'));
    for (const key of [...keys].map(key => 'region_questions.' + key).concat([...sharedKeys])) {
      const value = table[key];
      expect(typeof value === 'string' && value.trim().length > 0, `${locale}: ${key}`).toBe(true);
      expect(value, `${locale}: ${key}`).not.toContain('region_questions.');
      expect(value, `${locale}: ${key}`).not.toBe(key);
      // Shared words can legitimately match (French "Question", for example);
      // direct table ownership, not string difference, proves
      // that those entries do not fall back.
      if (locale !== 'en' && key.startsWith('region_questions.')) {
        expect(value, `${locale}: ${key} must not rely on English fallback`).not.toBe(english[key]);
      }
    }
    expect(table['video_canvas.take.unavailable.no_images']).toEqual(expect.any(String));
  }
});

it('localizes every mapped error through the real recovery caller without exposing internal codes', async () => {
  const root = path.resolve(__dirname, '../../src/renderer');
  const source = fs.readFileSync(path.join(root, 'modules/region-questions.js'), 'utf8');
  const groups = {
    limit: ['batch_limit', 'invalid_question', 'region_text_limit'],
    invalid: ['invalid_region'], unsupported_source: ['unsupported_source'],
    stale: ['stale_draft'], drafts_limit: ['draft_history_limit'],
    busy: ['render_timeout', 'renderer_busy'],
    document_limit: ['document_limit', 'page_limit', 'file_too_large'],
    unsupported_file: ['unsupported_document', 'unsupported_format', 'encrypted_document'],
    unavailable: ['permission_denied', 'source_unavailable', 'source_changed', 'region_unlocatable', 'unexpected_internal_code'],
  };
  for (const { code: locale } of LOCALES) {
    const table = JSON.parse(fs.readFileSync(path.join(root, 'locales', locale + '.json'), 'utf8'));
    let code = '', message = '';
    const window: any = { orkas: { invoke: async () => ({ ok: false, code }) } };
    vm.runInNewContext(source, {
      window, uiAlert: async (text: string) => { message = text; },
      t: (key: string) => { if (!table[key]) throw new Error('Missing translation: ' + key); return table[key]; },
    });
    for (const [key, codes] of Object.entries(groups)) for (code of codes) {
      await window.RegionQuestions.reference('source', 'batch', 'region');
      expect(message, `${locale}:${code}`).toBe(table['region_questions.' + key]);
      expect(message).not.toContain('region_questions.');
      expect(message).not.toContain(code);
    }
  }
});

it('renders an explicit image-capability failure and failed-item retry from the host result (DOM boundary only)', async () => {
  const root = path.resolve(__dirname, '../../src/renderer');
  const table = JSON.parse(fs.readFileSync(path.join(root, 'locales/en.json'), 'utf8'));
  const scheduled: Array<() => Promise<void>> = [];
  const makeNode = (tag: string): any => ({
    tag, textContent: '', children: [] as any[], type: '',
    append(...children: any[]) { this.children.push(...children); },
    replaceChildren(...children: any[]) { this.children = children; },
    addEventListener() {},
  });
  const bubble = makeNode('div');
  const row = { dataset: {}, isConnected: true, querySelectorAll: () => [],
    querySelector: (selector: string) => selector === '.chat-bubble' ? bubble : null };
  const window: any = { orkas: { invoke: async () => ({ ok: true, canResume: false, batch: {
    cancelled: false, items: [{ region: { id: 'region', page: 1, hasText: false }, status: 'failed',
      errorCode: 'unsupported_image', failedAttemptId: 'failed-attempt' }],
  } }) } };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'modules/region-questions.js'), 'utf8'), {
    window, document: { createElement: makeNode }, currentCid: 'source',
    t: (key: string) => table[key] || key,
    setTimeout: (fn: () => Promise<void>) => { scheduled.push(fn); return 1; }, clearTimeout() {},
  });
  window.RegionQuestions.decorate(row, { region_batch_id: 'batch' }, 'source');
  expect(scheduled).toHaveLength(1);
  await scheduled[0]();
  const text = (node: any): string => [node.textContent, ...node.children.map(text)].join(' ');
  expect(text(bubble)).toContain(table['video_canvas.take.unavailable.no_images']);
  expect(text(bubble)).toContain(table['chat.retry_btn']);
});
