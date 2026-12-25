import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

// Settings memory manages current personal entries and existing Agents' notes.
const rendererRoot = path.join(__dirname, '../../src/renderer');
const memorySource = fs.readFileSync(path.join(rendererRoot, 'modules/memory.js'), 'utf8');
// The entry metadata line is shared with the project page (utils.js loads first in the app).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const metaSource = String(require('../../src/renderer/modules/utils.js').memoryEntryMetaText);
const localeDir = path.join(rendererRoot, 'locales');
const locales = Object.fromEntries(fs.readdirSync(localeDir).filter((f) => f.endsWith('.json')).map((f) => [
  f.replace(/\.json$/, ''),
  JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8')),
]));

function memoryContext(invoke = vi.fn()) {
  const context = vm.createContext({
    console, Date, Map, Set,
    createLogger: () => ({ info() {}, warn() {}, error() {} }),
    document: { readyState: 'loading', addEventListener() {}, getElementById() { return null; }, querySelector() { return null; } },
    window: { addEventListener() {}, orkas: { invoke } },
    escapeHtml: (value: string) => String(value).replace(/</g, '&lt;'),
    formatTime: (iso: string) => String(iso).slice(0, 10),
    setTimeout, clearTimeout,
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}${JSON.stringify(vars)}` : key),
  });
  vm.runInContext(metaSource, context, { filename: 'utils.js' });
  vm.runInContext(memorySource, context, { filename: 'memory.js' });
  return context;
}

const T = Date.parse('2026-11-20T08:00:00Z');
const data = {
  items: [
    { id: 'aaaaaaaaaa', text: 'Prefers conclusions first\nDetails on the second line.', updatedAt: T, author: 'reflection' },
    { id: 'bbbbbbbbbb', text: 'Sells tea online', updatedAt: T - 86400000 },
  ],
  entries: ['Prefers conclusions first\nDetails on the second line.', 'Sells tea online'],
  usage: { current: 10, limit: 4000, folded: 3, full: false },
  entryCharLimit: 4000,
};
describe('memory page', () => {
  it('shows the description and lists saved entries with edit metadata', () => {
    const context = memoryContext();
    context.data = data;
    const html = vm.runInContext('_memRenderAbout(data)', context) as string;
    expect(html).toContain('Prefers conclusions first');
    expect(html).toContain('Details on the second line.');
    expect(html).toContain('memory.author_reflection · 2026-11-20');
    // An older or synced entry can have a timestamp without a known author.
    expect(html).toMatch(/memory-entry-meta muted">2026-11-19</);
    expect(html).toContain('memory.section_about_sub');
    expect(html).not.toContain('memory.folded_notice');
    expect(html).not.toMatch(/USER\.md|MEMORY\.md|memory-usage/);
  });

  it('uses only the local writer kind and timestamp for entry metadata', () => {
    const context = memoryContext();
    const at = Date.parse('2026-12-14T09:00:00Z');
    context.items = [
      { author: 'commander', updatedAt: at },
      { author: 'user', updatedAt: at },
      { author: 'agent', updatedAt: at },
      { author: 'reflection', updatedAt: at },
      { author: 'import' },
      { updatedAt: at },
      {},
    ];
    expect(vm.runInContext('items.map((item) => memoryEntryMetaText(item))', context)).toEqual([
      'chat.recipient_commander · 2026-12-14',
      'memory.author_user · 2026-12-14',
      'memory.author_agent · 2026-12-14',
      'memory.author_reflection · 2026-12-14',
      'memory.author_import',
      '2026-12-14',
      '',
    ]);
  });

  it('has a label for every writer in every language', () => {
    for (const [lang, table] of Object.entries(locales)) {
      for (const key of ['memory.author_user', 'memory.author_reflection', 'memory.author_import', 'memory.author_agent',
        'chat.recipient_commander']) {
        expect((table as Record<string, string>)[key], `${lang}: ${key}`).toBeTruthy();
      }
    }
  });

  it('shows each Agent\'s experience and old notes, with clear and delete', () => {
    const context = memoryContext();
    vm.runInContext(`_memExperience = [
      { agentId: 'commander', name: '', content: '## Data\\n- WHEN pulling data, ALWAYS check row counts.', legacy: [] },
      { agentId: 'writer', name: 'Writer', content: '', legacy: ['Offer three titles'] },
    ]`, context);
    const html = vm.runInContext('_memRenderExperience()', context) as string;
    expect(html).toContain('memory.section_experience_sub');
    expect(html).toContain('chat.recipient_commander');
    expect(html).toContain('- WHEN pulling data, ALWAYS check row counts.');
    expect(html.match(/data-mem-action="clear-experience"/g)).toHaveLength(1);
    expect(html).toContain('Writer');
    expect(html).toContain('memory.legacy_label');
    expect(html).toContain('data-mem-action="delete-legacy" data-mem-agent-idx="1" data-mem-idx="0"');
    vm.runInContext('_memExperience = []', context);
    expect(vm.runInContext('_memRenderExperience()', context)).toContain('memory.section_empty');
  });

  it('clears an experience note only after a danger confirmation', async () => {
    const invoke = vi.fn(async () => ({ ok: true, ...data, agents: [] }));
    const context = memoryContext(invoke);
    let confirmed = false;
    context.uiConfirmDanger = async () => confirmed;
    context.row = { agentId: 'writer', name: 'Writer', content: 'note', legacy: [] };
    await vm.runInContext('_memClearExperience(row)', context);
    expect(invoke).not.toHaveBeenCalled();
    confirmed = true;
    await vm.runInContext('_memClearExperience(row)', context);
    expect(invoke).toHaveBeenCalledWith('memory.experience.clear', { agentId: 'writer' });
  });

  it('edits and deletes by entry id', async () => {
    const invoke = vi.fn(async () => ({ ok: true, ...data, agents: [] }));
    const context = memoryContext(invoke);
    context.uiConfirm = async () => true;
    context._memTrackEvent = () => {};
    context.item = data.items[1];
    await vm.runInContext("_memDelete('user', item)", context);
    expect(invoke).toHaveBeenCalledWith('memory.remove', { target: 'user', id: 'bbbbbbbbbb' });
  });

  it('localizes every new label in every locale', () => {
    const keys = ['memory.section_about', 'memory.section_about_sub',
      'memory.author_user', 'memory.author_reflection', 'memory.author_import', 'memory.author_agent',
      'memory.expand_content', 'memory.collapse_content', 'memory.section_experience',
      'memory.section_experience_sub', 'memory.experience_clear', 'memory.experience_clear_confirm', 'memory.legacy_label'];
    for (const [locale, table] of Object.entries(locales)) {
      for (const key of keys) expect(typeof (table as any)[key], `${locale}:${key}`).toBe('string');
      expect((table as any)['memory.experience_clear_confirm'], locale).toContain('{name}');
    }
  });
});
