import { describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import { createSubmitHandoffTool, type TaskHandoff } from '../../../../src/main/features/group_chat/submit-handoff';

describe('submit_handoff execution contract', () => {
  it.each([
    {}, { summary: ' ' }, { summary: 'ready', to: 'writer' }, { summary: 'ready', ready: true },
    { summary: 'ready', files: [0] }, { summary: 'a'.repeat(12001) },
    { summary: 'ready', files: Array(65).fill('out.csv') },
  ])('refuses malformed or routing arguments before staging (case %#)', async input => {
    const stage = vi.fn(() => true);
    const tool = createSubmitHandoffTool({ cwd: os.tmpdir(), roots: [os.tmpdir()], eligible: async () => true, stage });
    expect((await tool.execute(input, { state: {} })).isError).toBe(true);
    expect(stage).not.toHaveBeenCalled();
  });

  it('allows a text-only terminal boundary without inspecting its meaning', async () => {
    const stage = vi.fn(() => true);
    const tool = createSubmitHandoffTool({ cwd: os.tmpdir(), roots: [], eligible: async () => false, stage });
    expect(tool.description).toContain('without submitting');
    const result = await tool.execute({ summary: 'No matching entries.' }, { state: {} });
    expect(result).toMatchObject({ endTurn: true, endTurnReason: 'handed_off' });
    expect(stage).toHaveBeenCalledWith({ summary: 'No matching entries.', files: [] });
  });

  it('rejects a foreign file, directory or mixed list atomically, then accepts one canonical output', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-test-')));
    try {
      const cwd = path.join(base, 'scope');
      fs.mkdirSync(cwd);
      const output = path.join(cwd, 'out.csv');
      for (const name of [output, path.join(cwd, 'input.csv'), path.join(base, 'other.csv')]) fs.writeFileSync(name, 'a,b');
      const staged: TaskHandoff[] = [];
      const tool = createSubmitHandoffTool({ cwd, roots: [cwd],
        eligible: async files => files.every(name => name === output), stage: receipt => !!staged.push(receipt) });
      for (const denied of ['.', '../other.csv', 'input.csv', 'missing.csv']) {
        expect((await tool.execute({ summary: 'Result', files: [output, denied] }, { state: {} })).isError).toBe(true);
      }
      const args = { summary: 'Result', files: [output, 'out.csv'] };
      expect((await tool.execute(args, { state: {}, signal: AbortSignal.abort() })).isError).toBe(true);
      expect(staged).toEqual([]);
      expect((await tool.execute(args, { state: {} })).endTurn).toBe(true);
      expect(staged).toEqual([{ summary: 'Result', files: [output] }]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
