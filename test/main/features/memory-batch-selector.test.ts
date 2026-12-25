import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-memory-selectors-'));
  vi.stubEnv('ORKAS_WORKSPACE_ROOT', root);
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  fs.rmSync(root, { recursive: true, force: true });
});

const uid = 'selector-owner';
const scope = { project: 'selector-project' };
const first = 'Use the east gate.';

async function fixture() {
  const mem = await import('../../../src/main/features/memory');
  const list = () => mem.listEntries(uid, scope);
  expect(mem.addEntry(uid, scope, first).ok).toBe(true);
  const id = list().items!.find(row => row.text === first)!.id;
  expect(mem.addEntry(uid, scope, id).ok).toBe(true);
  return { id, list, apply: (edits: unknown[]) => mem.applyMemoryBatch(uid, scope, list().revision, edits) };
}

it('keeps literal old_text distinct from an entry id in a batch', async () => {
  const { id, list, apply } = await fixture();
  expect(apply([{ action: 'replace', old_text: id, content: 'Use the west gate.' }]).ok).toBe(true);
  expect(list().items).toContainEqual(expect.objectContaining({ id, text: first }));
  expect(list().entries.sort()).toEqual([first, 'Use the west gate.'].sort());
  expect(apply([{ action: 'remove', id }]).ok).toBe(true);
  expect(list().entries).toEqual(['Use the west gate.']);
});

it('rejects a text value supplied as a batch id without applying earlier edits', async () => {
  const { list, apply } = await fixture();
  const before = list();
  expect(apply([{ action: 'add', content: 'Temporary.' }, { action: 'remove', id: first }]).ok).toBe(false);
  expect(list()).toEqual(before);
});
