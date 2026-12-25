import { adviseSize } from '../../../helpers/size-advisory';
import { describe, it, expect, vi } from 'vitest';
import { createCrossSessionMemoryTool, type MemoryToolHandler, type MemoryTier } from '../../../../src/core-agent/src/tools/memory-tool';
import { TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS } from '../../../../src/core-agent/src/tools/base';
import { estimateTextTokens } from '../../../../src/core-agent/src/shared/token-estimate';

function stubHandler(): MemoryToolHandler & { calls: Array<{ op: string; tier: MemoryTier }> } {
  const calls: Array<{ op: string; tier: MemoryTier }> = [];
  const res = { ok: true, changed: true, entry: { id: '0123456789', summary: 'x' }, usage: { entries: 1 } };
  return {
    calls,
    batch: vi.fn((tier: MemoryTier) => { calls.push({ op: 'batch', tier }); return res; }),
    add: vi.fn((tier: MemoryTier) => { calls.push({ op: 'add', tier }); return res; }),
    replace: vi.fn((tier: MemoryTier) => { calls.push({ op: 'replace', tier }); return res; }),
    remove: vi.fn((tier: MemoryTier) => { calls.push({ op: 'remove', tier }); return res; }),
    list: vi.fn((tier: MemoryTier) => { calls.push({ op: 'list', tier }); return { ok: true, entries: [], total: 0 }; }),
    read: vi.fn((tier: MemoryTier) => { calls.push({ op: 'read', tier }); return { ok: true, entry: { id: '0123456789', text: 'x' } }; }),
    search: vi.fn((tier: MemoryTier) => { calls.push({ op: 'search', tier }); return { ok: true, hits: [], total: 0 }; }),
  };
}

const enumOf = (tool: ReturnType<typeof createCrossSessionMemoryTool>): string[] =>
  ((tool.inputSchema as any).properties.target.enum as string[]);

describe('cross_session_memory tool › scope exposure and permissions', () => {
  it('forwards a versioned batch once and applies scope permissions to it', async () => {
    const h = stubHandler();
    const batch = vi.fn(() => ({ ok: true, changed: true, revision: 'b'.repeat(64), usage: { entries: 1 } }));
    Object.assign(h, { batch });
    const tool = createCrossSessionMemoryTool(h, { includeProjectTier: true, globalTiersReadOnly: true });
    const operations = [{ action: 'add', content: 'merged' }];
    const signal = new AbortController().signal;
    const result = await tool.execute({ action: 'batch', target: 'project', expected_revision: 'a'.repeat(64), operations }, { state: {}, signal });
    expect(result.isError).toBe(false);
    expect(batch).toHaveBeenCalledExactlyOnceWith('project', 'a'.repeat(64), operations, signal);
    expect(result.observations?.stateMutation).toMatchObject({ scope: 'project', changed: true, version: 'b'.repeat(64) });
    expect((await tool.execute({ action: 'batch', target: 'user', expected_revision: 'a'.repeat(64), operations }, {} as any)).isError).toBe(true);
    const readOnly = createCrossSessionMemoryTool(h, { includeProjectTier: true, projectTierReadOnly: true });
    expect((await readOnly.execute({ action: 'batch', target: 'project', expected_revision: 'a'.repeat(64), operations }, {} as any)).isError).toBe(true);
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { includeProjectTier: false, projectTierReadOnly: false },
    { includeProjectTier: true, projectTierReadOnly: false },
    { includeProjectTier: true, projectTierReadOnly: true },
  ])('advertises and enforces read-only user memory for non-Commander callers: %j', async (options) => {
    const h = stubHandler();
    const tool = createCrossSessionMemoryTool(h, { ...options, globalTiersReadOnly: true });
    expect(tool.description).toContain('intended scope, not write access');
    expect(tool.description).toContain('Auto-save stable facts and reusable lessons that change future decisions');
    expect(tool.description).toContain('User writes belong to Commander');
    expect(tool.description).toContain('hand back those changes without substituting or duplicating them in another store');
    expect(tool.description).not.toContain('<handback');
    adviseSize('tool_description', estimateTextTokens(tool.description), TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS);
    for (const input of [{ action: 'list', target: 'user' }, { action: 'read', target: 'user', id: '0123456789' }, { action: 'search', target: 'user', query: 'tea' }]) {
      expect((await tool.execute(input, {} as any)).isError).toBe(false);
    }
    for (const input of [
      { action: 'add', target: 'user', content: 'new' },
      { action: 'replace', target: 'user', id: '0123456789', content: 'new' },
      { action: 'remove', target: 'user', old_text: 'old' },
    ]) {
      const result = await tool.execute(input, {} as any);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content).error).toMatch(/only Commander/);
    }
    expect(h.calls.filter((c) => c.tier === 'user').map((c) => c.op)).toEqual(['list', 'read', 'search']);
  });

  it.each([false, true])('tells a named Agent not to hand user memory back (project=%s)', async (includeProjectTier) => {
    const h = stubHandler();
    const options = { includeProjectTier, globalTiersReadOnly: true };
    const tool = createCrossSessionMemoryTool(h, { ...options, supportsCapabilityHandback: true });
    const defaultTool = createCrossSessionMemoryTool(h, options);
    expect(tool.description).toContain('User memory is read-only: what the user tells you about themselves or how you should work is saved from this conversation later; do not hand it back or copy it into project memory.');
    expect(tool.description).not.toContain('hand back those changes');
    expect(tool.description).not.toContain('<handback');
    // Other read-only callers (Workers) still return user writes to Commander.
    expect(defaultTool.description).toContain('User writes belong to Commander: hand back those changes');
    adviseSize('tool_description', estimateTextTokens(tool.description), TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS);
    expect(tool.inputSchema).toEqual(defaultTool.inputSchema);
    // Its refusal points to the later save; a Worker's still names Commander.
    const named = JSON.parse((await tool.execute({ action: 'add', target: 'user', content: 'new' }, {} as any)).content).error;
    const worker = JSON.parse((await defaultTool.execute({ action: 'add', target: 'user', content: 'new' }, {} as any)).content).error;
    expect(named).toMatch(/saved from this conversation later, so reply without handing it back/);
    expect(named).not.toMatch(/only Commander/);
    expect(worker).toMatch(/only Commander/);
  });

  it('exposes the project scope only inside a project and defaults to it there', async () => {
    const withProject = stubHandler();
    const inProject = createCrossSessionMemoryTool(withProject, { includeProjectTier: true });
    expect(enumOf(inProject)).toEqual(['project', 'user']);
    await inProject.execute({ action: 'list' }, {} as any);
    expect(withProject.calls).toEqual([{ op: 'list', tier: 'project' }]);

    const without = stubHandler();
    const outside = createCrossSessionMemoryTool(without);
    expect(enumOf(outside)).toEqual(['user']);
    const errRes = await outside.execute({ action: 'add', target: 'project', content: 'x' }, {} as any);
    expect(errRes.isError).toBe(true);
    expect(String(errRes.content)).toContain('target must be one of');
    await outside.execute({ action: 'list' }, {} as any);
    expect(without.calls).toEqual([{ op: 'list', tier: 'user' }]);
  });

  it('marks project memory read-only in both selection and parameter guidance', () => {
    const tool = createCrossSessionMemoryTool(stubHandler(), { includeProjectTier: true, projectTierReadOnly: true });
    expect(tool.description).toContain('Project memory is read-only');
    expect((tool.inputSchema as any).properties.target.description).toContain('Project is read-only');
  });

  it('surfaces a rejected ambiguous mutation as a tool error instead of success', async () => {
    const h = stubHandler();
    h.remove = vi.fn(() => ({ ok: false, error: 'old_text is ambiguous; provide the complete unique entry text' }));
    const tool = createCrossSessionMemoryTool(h, { includeProjectTier: true });
    const result = await tool.execute({ action: 'remove', target: 'project', old_text: 'release' }, {} as any);
    expect(result.isError).toBe(true);
    expect(JSON.parse(String(result.content))).toMatchObject({ ok: false, error: expect.stringMatching(/ambiguous/) });
  });
});

describe('cross_session_memory async persistence', () => {
  it.each([true, false])('awaits durable local deletion before reporting its outcome (success=%s)', async (ok) => {
    const h = stubHandler();
    let finish!: (value: any) => void;
    h.remove = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const tool = createCrossSessionMemoryTool(h, { includeProjectTier: true });
    const pending = tool.execute({ action: 'remove', target: 'project', id: '0123456789' }, {} as any);
    const receipt = { ok, ...(!ok ? { error: 'memory could not be saved' } : {}), usage: { entries: 0 } };
    finish(receipt);
    const result = await pending;
    expect(result.isError).toBe(!ok);
    expect(JSON.parse(result.content)).toEqual(receipt);
  });

  it('awaits the durable result and forwards cancellation to the store', async () => {
    const h = stubHandler();
    const controller = new AbortController();
    let finish!: (value: any) => void;
    h.add = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const tool = createCrossSessionMemoryTool(h);
    const pending = tool.execute({ action: 'add', target: 'user', content: 'new fact' }, { signal: controller.signal } as any);
    expect(h.add).toHaveBeenCalledWith('user', 'new fact', controller.signal);
    finish({ ok: false, error: 'memory write cancelled' });
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({ ok: false, error: 'memory write cancelled' });
  });
});
