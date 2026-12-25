import { estimateTextTokens } from '../src/shared/token-estimate.js';
import { describe, it, expect, vi } from 'vitest';
import { SCHEMA_DESCRIPTION_SOFT_BUDGET_TOKENS, TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS, toToolDefinition } from '../src/tools/base.js';
import { createCrossSessionMemoryTool, type MemoryToolHandler } from '../src/tools/memory-tool.js';

const REVISION = 'a'.repeat(64);

function mockHandler(): MemoryToolHandler {
  return {
    batch: vi.fn().mockReturnValue({ ok: true, changed: true, revision: REVISION, usage: { entries: 2 } }),
    add: vi.fn().mockReturnValue({
      ok: true, changed: true, entry: { id: '0123456789', summary: 'new entry' }, revision: REVISION, usage: { entries: 2 },
    }),
    replace: vi.fn().mockReturnValue({
      ok: true, changed: true, entry: { id: '0123456789', summary: 'replaced entry' }, revision: REVISION, usage: { entries: 1 },
    }),
    remove: vi.fn().mockReturnValue({ ok: true, changed: true, entry: { id: '0123456789', summary: 'gone' }, usage: { entries: 0 } }),
    list: vi.fn().mockReturnValue({ ok: true, entries: [{ id: 'aaaaaaaaaa', summary: 'entry1' }], total: 1, revision: REVISION }),
    read: vi.fn().mockReturnValue({ ok: true, entry: { id: 'aaaaaaaaaa', text: 'entry1\ndetails' } }),
    search: vi.fn().mockReturnValue({ ok: true, hits: [{ id: 'aaaaaaaaaa', summary: 'entry1', snippet: 'entry1' }], total: 1 }),
  };
}

const dummyCtx = { state: {}, signal: new AbortController().signal };

/** The shared contract must select lasting decision context without turning
 * incident notes or existing reference material into resident instructions. */
function expectAdmissionRule(description: string, review = false): void {
  expect(description).toContain('Entries load into later conversations');
  expect(description).toContain('Auto-save stable facts and reusable lessons that change future decisions');
  expect(description).toContain('task state, incidents');
  expect(description).toContain('content kept in files, tools or Skills');
  expect(description).toContain('pointers only when hard to rediscover');
  expect(description).toContain('Do not generalize one-off corrections');
  expect(description).toContain('Update, do not duplicate');
  if (review) expect(description).not.toMatch(/remove|delete/i);
  else expect(description).toContain('remove obsolete or non-durable entries');
  expect(description).not.toContain('Before replying, even unasked');
}

/** Valid reusable lessons are retained; task logs are not experience. */
const EXPERIENCE_RULE = 'Keep valid lessons, not task logs; update them; delete only when the user asks.';

const props = (tool: ReturnType<typeof createCrossSessionMemoryTool>) =>
  (tool.inputSchema as any).properties as Record<string, any>;

describe('createCrossSessionMemoryTool › contract', () => {
  it('offers user and project scopes, defaulting to project inside a project', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler, { includeProjectTier: true });
    expect(tool.name).toBe('cross_session_memory');
    expect(props(tool).target.enum).toEqual(['project', 'user']);
    expect((tool.inputSchema as any).required).toEqual(['action']);
    expect(tool.description).toContain('Manage durable memory: user (about the user and their business, true in any project) or project (this project only).');
    expect(props(tool).target.description).toBe(
      'Defaults to project: stable project facts, decisions and reusable lessons. user: about the user and their business, true in any project.');
    await tool.execute({ action: 'add', content: 'comparison pages convert' }, dummyCtx);
    expect(handler.add).toHaveBeenCalledWith('project', 'comparison pages convert', dummyCtx.signal);
  });

  it('offers only the user scope outside a project and defaults to it', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler);
    expect(props(tool).target.enum).toEqual(['user']);
    expect(props(tool).target.description).toBe('user: about the user and their business, true in any project.');
    expect(tool.description).not.toContain('or project');
    await tool.execute({ action: 'add', content: 'prefers dark mode' }, dummyCtx);
    expect(handler.add).toHaveBeenCalledWith('user', 'prefers dark mode', dummyCtx.signal);
  });

  it('carries the confirmed action, id, query and content wording within the description budgets', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const opts of [{}, { includeProjectTier: true }, { includeProjectTier: true, projectTierReadOnly: true, globalTiersReadOnly: true }]) {
        const def = toToolDefinition(createCrossSessionMemoryTool(mockHandler(), opts));
        const properties = def.inputSchema.properties as Record<string, Record<string, unknown>>;
        expectAdmissionRule(def.description);
        expect(estimateTextTokens(def.description)).toBeLessThanOrEqual(TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS);
        // Writers read the experience rule; read-only callers do not get it.
        expect(def.description.includes(EXPERIENCE_RULE)).toBe(!('globalTiersReadOnly' in opts));
        expect(properties.action.description).toBe('add: content; replace: id or old_text, content; remove: id or old_text; read: id; search: query; list: summaries and revision; batch: expected_revision, operations.');
        expect(properties.id.description).toBe('Entry id from the memory index or a receipt.');
        expect(properties.query.description).toBe('Keywords; entries matching rarer words rank first.');
        expect(properties.content.description).toContain('first-line summary under 100 characters');
        // Length is advice on the content field, never a schema limit.
        expect(properties.content.maxLength).toBeUndefined();
        for (const field of Object.values(properties)) {
          if (typeof field.description === 'string') {
            expect(estimateTextTokens(field.description)).toBeLessThanOrEqual(SCHEMA_DESCRIPTION_SOFT_BUDGET_TOKENS);
          }
        }
        expect(def.inputSchema.additionalProperties).toBe(false);
        expect(def.inputSchema.oneOf).toBeUndefined();
        expect(properties.project_id).toBeUndefined();
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    {},
    { includeProjectTier: true },
    { includeProjectTier: true, globalTiersReadOnly: true },
    { includeProjectTier: true, globalTiersReadOnly: true, supportsCapabilityHandback: true },
    { includeProjectTier: true, projectTierReadOnly: true, globalTiersReadOnly: true },
    { reflectionProjectIds: ['p_gtm'] },
    { reflectionProjectIds: [] },
  ])('exposes the lasting-lesson boundary at every write decision: %j', (options) => {
    const tool = createCrossSessionMemoryTool(mockHandler(), options);
    expectAdmissionRule(tool.description, 'reflectionProjectIds' in options);
    const content = props(tool).content.description;
    expect(content).toContain('One stable fact or reusable lesson');
    for (const excluded of ['Task progress', 'temporary paths', 'commit/deployment status', 'research snapshots']) {
      expect(content).toContain(excluded);
    }
    expect(content).toContain('belong in tasks or files');
    const guidance = tool.description + props(tool).target.description;
    expect(guidance).not.toContain('Keep what was tried and how it turned out');
    if (props(tool).target.enum.includes('project')) {
      expect(props(tool).target.description).toContain('stable project facts, decisions and reusable lessons');
    }
  });

  it('rejects the retired agent and shared scopes with the valid choices', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler, { includeProjectTier: true });
    for (const target of ['agent', 'shared']) {
      const result = await tool.execute({ action: 'add', target, content: 'x' }, dummyCtx);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content).error).toBe('target must be one of: "project", "user"');
    }
    expect(handler.add).not.toHaveBeenCalled();
  });

  it('publishes measured state effects without leaking host evidence in the receipt', async () => {
    const handler = mockHandler();
    handler.add = () => ({ ok: true, changed: false, entry: { id: '0123456789', summary: 'stable fact' }, revision: REVISION });
    const tool = createCrossSessionMemoryTool(handler);
    const result = await tool.execute({ action: 'add', content: 'stable fact' }, { state: {} });
    expect(JSON.parse(result.content)).toMatchObject({ ok: true, changed: false, entry: { id: '0123456789' } });
    expect(result.content).not.toContain('stateMutation');
    expect(result.observations?.stateMutation).toMatchObject({ scope: 'user', changed: false, version: REVISION });
    handler.add = () => ({ ok: true, entry: { id: '0123456789', summary: 'stable fact' } });
    expect((await tool.execute({ action: 'add', content: 'stable fact' }, { state: {} })).observations).toBeUndefined();
  });
});

describe('cross_session_memory › writes', () => {
  it('replaces and removes by id or, for compatibility, by old text', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler, { includeProjectTier: true });
    await tool.execute({ action: 'replace', id: '0123456789', content: 'new' }, dummyCtx);
    expect(handler.replace).toHaveBeenLastCalledWith('project', '0123456789', 'new', dummyCtx.signal);
    await tool.execute({ action: 'replace', target: 'user', old_text: 'old', content: 'new' }, dummyCtx);
    expect(handler.replace).toHaveBeenLastCalledWith('user', 'old', 'new', dummyCtx.signal);
    await tool.execute({ action: 'remove', id: '0123456789' }, dummyCtx);
    expect(handler.remove).toHaveBeenLastCalledWith('project', '0123456789');
  });

  it('refuses an ambiguous selector that gives both id and old text', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler);
    for (const input of [
      { action: 'replace', id: '0123456789', old_text: 'old', content: 'new' },
      { action: 'remove', id: '0123456789', old_text: 'old' },
    ]) {
      const result = await tool.execute(input, dummyCtx);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content).error).toMatch(/either id or old_text/);
    }
    expect(handler.replace).not.toHaveBeenCalled();
    expect(handler.remove).not.toHaveBeenCalled();
  });

  it.each([
    [{ action: 'add' }, /content.*required/],
    [{ action: 'replace', content: 'new' }, /id.*old_text.*required/],
    [{ action: 'replace', id: '0123456789' }, /content.*required/],
    [{ action: 'remove' }, /id.*old_text.*required/],
    [{ action: 'read' }, /id.*required/],
    [{ action: 'search', query: '  ' }, /query.*required/],
  ])('reports a missing required argument without calling the store: %j', async (input, message) => {
    const handler = mockHandler();
    const result = await createCrossSessionMemoryTool(handler).execute(input, dummyCtx);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content).error).toMatch(message);
    for (const fn of Object.values(handler)) expect(fn).not.toHaveBeenCalled();
  });

  it('propagates a store refusal', async () => {
    const handler = mockHandler();
    (handler.add as any).mockReturnValue({ ok: false, error: 'blocked: suspicious content' });
    const result = await createCrossSessionMemoryTool(handler).execute({ action: 'add', content: 'bad stuff' }, dummyCtx);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content).error).toMatch(/blocked/);
  });
});

describe('cross_session_memory › reads', () => {
  it('reads one entry by id, searches by words and lists summaries', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler, { includeProjectTier: true });
    const read = await tool.execute({ action: 'read', id: 'aaaaaaaaaa' }, dummyCtx);
    expect(handler.read).toHaveBeenCalledWith('project', 'aaaaaaaaaa');
    expect(JSON.parse(read.content).entry.text).toBe('entry1\ndetails');
    expect(read.observations).toBeUndefined();
    await tool.execute({ action: 'search', target: 'user', query: 'glossary clicks' }, dummyCtx);
    expect(handler.search).toHaveBeenCalledWith('user', 'glossary clicks');
    const listed = await tool.execute({ action: 'list' }, dummyCtx);
    expect(handler.list).toHaveBeenCalledWith('project');
    expect(JSON.parse(listed.content)).toMatchObject({ ok: true, total: 1, revision: REVISION });
  });

  it('ignores write-only fields on a read without writing', async () => {
    const handler = mockHandler();
    const result = await createCrossSessionMemoryTool(handler).execute(
      { action: 'list', content: 'unrelated' }, dummyCtx);
    expect(result.isError).toBeFalsy();
    expect(handler.add).not.toHaveBeenCalled();
    expect(JSON.parse(result.content).ignored_fields).toEqual(['content']);
    expect(result.content).not.toContain('unrelated');
  });

  it('rejects an unknown action with the valid choices', async () => {
    const result = await createCrossSessionMemoryTool(mockHandler()).execute({ action: 'destroy' }, dummyCtx);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content).error).toMatch(/action must be one of/);
  });
});

describe('cross_session_memory › read-only scopes', () => {
  it('lets a sub-agent read project memory but not change it', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler, { includeProjectTier: true, projectTierReadOnly: true });
    expect(tool.description).toContain('Project memory is read-only; Commander writes.');
    expect(props(tool).target.description).toContain('Project is read-only');
    for (const input of [{ action: 'list' }, { action: 'read', id: 'aaaaaaaaaa' }, { action: 'search', query: 'x' }]) {
      expect((await tool.execute(input, dummyCtx)).isError).toBeFalsy();
    }
    for (const input of [
      { action: 'add', target: 'project', content: 'x' },
      { action: 'replace', target: 'project', id: 'aaaaaaaaaa', content: 'b' },
      { action: 'remove', target: 'project', old_text: 'a' },
      { action: 'batch', target: 'project', expected_revision: REVISION, operations: [{ action: 'add', content: 'x' }] },
    ]) {
      const res = await tool.execute(input, dummyCtx);
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content).error).toMatch(/read-only/);
    }
    expect(handler.add).not.toHaveBeenCalled();
    expect(handler.batch).not.toHaveBeenCalled();
  });

  it('keeps user memory read-only for named Agents without asking for a handback', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler, { includeProjectTier: true, globalTiersReadOnly: true, supportsCapabilityHandback: true });
    expect(tool.description).toContain('User memory is read-only: what the user tells you about themselves or how you should work is saved from this conversation later; do not hand it back or copy it into project memory.');
    // Reflection collects it later, so no handback marker is offered (2026-11-27).
    expect(tool.description).not.toContain('<handback');
    expect(props(tool).target.description).toContain('User allows read only.');
    // It may write only project memory, so it reads the experience rule there.
    expect(tool.description).not.toContain(EXPERIENCE_RULE);
    expect(props(tool).target.description).toContain(EXPERIENCE_RULE);
    expect(estimateTextTokens(tool.description)).toBeLessThanOrEqual(TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS);
    expect(estimateTextTokens(props(tool).target.description)).toBeLessThanOrEqual(SCHEMA_DESCRIPTION_SOFT_BUDGET_TOKENS);
    const denied = await tool.execute({ action: 'add', target: 'user', content: 'prefers tea' }, dummyCtx);
    expect(denied.isError).toBe(true);
    // The refusal says reflection saves it later, not that Commander should.
    expect(JSON.parse(denied.content).error).toBe('user memory is read-only for you; what the user said is saved from this conversation later, so reply without handing it back');
    expect((await tool.execute({ action: 'search', target: 'user', query: 'tea' }, dummyCtx)).isError).toBeFalsy();
    // The project scope stays writable for a named Agent in a project.
    expect((await tool.execute({ action: 'add', content: 'decided X' }, dummyCtx)).isError).toBeFalsy();
    expect(handler.add).toHaveBeenCalledWith('project', 'decided X', dummyCtx.signal);
  });
});

describe('cross_session_memory › reflection variant', () => {
  const reflection = (ids: string[]) => createCrossSessionMemoryTool(mockHandler(), { reflectionProjectIds: ids });

  it('permits only scoped queries for a named reflection, including direct executor calls', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler, {
      reflectionProjectIds: ['p1'], globalTiersReadOnly: true, projectTierReadOnly: true,
    });
    expect(Object.keys(props(tool)).sort()).toEqual(['action', 'id', 'project_id', 'query', 'target']);
    await tool.execute({ action: 'search', target: 'user', query: 'format' }, dummyCtx);
    await tool.execute({ action: 'read', target: 'project', project_id: 'p1', id: 'aaaaaaaaaa' }, dummyCtx);
    expect(handler.search).toHaveBeenCalledWith('user', 'format');
    expect(handler.read).toHaveBeenCalledWith('project', 'aaaaaaaaaa', 'p1');
    for (const target of ['user', 'project']) {
      for (const action of ['add', 'replace', 'remove', 'list', 'batch']) {
        expect((await tool.execute({ action, target, content: 'hidden', project_id: 'p1' }, dummyCtx)).isError).toBe(true);
      }
    }
    expect((await tool.execute({ action: 'read', target: 'project', project_id: 'p2', id: 'aaaaaaaaaa' }, dummyCtx)).isError).toBe(true);
    expect(handler.read).toHaveBeenCalledTimes(1);
    expect(handler.add).not.toHaveBeenCalled();
    expect(handler.replace).not.toHaveBeenCalled();
  });

  it('offers scoped atomic adds and replacements with no deletion in review', () => {
    const tool = reflection(['p1', 'p2']);
    expect(props(tool).action.enum).toEqual(['add', 'replace', 'read', 'search', 'list', 'batch']);
    expect(props(tool).project_id.enum).toEqual(['p1', 'p2']);
    expect(props(tool).operations.items.properties.action.enum).toEqual(['add', 'replace']);
    expect(props(tool).target.enum).toEqual(['project', 'user']);
    expect(props(reflection([])).target.enum).toEqual(['user']);
  });

  it('passes a scoped revision and project to list and batch without accepting nested deletes', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler, { reflectionProjectIds: ['p1'] });
    const scope = { target: 'project', project_id: 'p1' };
    const operations = [{ action: 'add', content: 'Fact' }];
    const batch = { action: 'batch', ...scope, expected_revision: REVISION, operations };
    for (const input of [{ ...batch, project_id: 'p2' }, { ...batch, project_id: '' },
      { ...batch, expected_revision: '' }, { ...batch, target: 'user' },
      { ...batch, operations: [...operations, { action: 'remove', id: 'aaaaaaaaaa' }] },
      { action: 'list', target: 'project' }]) expect((await tool.execute(input, dummyCtx)).isError).toBe(true);
    expect(handler.batch).not.toHaveBeenCalled();
    expect(handler.list).not.toHaveBeenCalled();
    await tool.execute({ action: 'list', ...scope }, dummyCtx);
    expect(handler.list).toHaveBeenCalledWith('project', 'p1');
    await tool.execute(batch, dummyCtx);
    expect(handler.batch).toHaveBeenCalledWith('project', REVISION, operations, dummyCtx.signal, 'p1');
  });

  it('cannot remove, send an empty batch, or write a project outside the batch', async () => {
    const handler = mockHandler();
    const tool = createCrossSessionMemoryTool(handler, { reflectionProjectIds: ['p1'] });
    for (const input of [
      { action: 'remove', target: 'user', id: 'aaaaaaaaaa' },
      { action: 'batch', target: 'user', expected_revision: REVISION, operations: [] },
    ]) {
      const result = await tool.execute(input, dummyCtx);
      expect(result.isError).toBe(true);
    }
    const outside = await tool.execute({ action: 'add', target: 'project', project_id: 'p9', content: 'x' }, dummyCtx);
    expect(JSON.parse(outside.content).error).toBe('project_id must be one of: "p1"');
    const missing = await tool.execute({ action: 'add', target: 'project', content: 'x' }, dummyCtx);
    expect(JSON.parse(missing.content).error).toMatch(/project_id.*required/);
    expect(handler.add).not.toHaveBeenCalled();
    expect(handler.remove).not.toHaveBeenCalled();
    expect(handler.batch).not.toHaveBeenCalled();
    await tool.execute({ action: 'add', target: 'project', project_id: 'p1', content: 'what was tried' }, dummyCtx);
    expect(handler.add).toHaveBeenCalledWith('project', 'what was tried', dummyCtx.signal, 'p1');
    await tool.execute({ action: 'add', target: 'user', content: 'prefers tables' }, dummyCtx);
    expect(handler.add).toHaveBeenLastCalledWith('user', 'prefers tables', dummyCtx.signal);
  });
});

// The provider schema is advisory; malformed effective values must not reach storage.
it.each([
  { action: 'add', content: 123 },
  { action: 'add', content: 'new', old_text: 'old' },
  { action: 'replace', old_text: {}, content: 'new' },
  { action: 'remove', old_text: false },
  { action: 'add', target: '', content: 'new' },
  { action: 'add', content: 'new', project_id: 'p1' },
])('rejects malformed effective memory arguments without writes: %j', async (args) => {
  const handler = mockHandler();
  const result = await createCrossSessionMemoryTool(handler).execute(args, dummyCtx);
  expect(result.isError).toBe(true);
  expect(handler.add).not.toHaveBeenCalled();
  expect(handler.replace).not.toHaveBeenCalled();
  expect(handler.remove).not.toHaveBeenCalled();
});
