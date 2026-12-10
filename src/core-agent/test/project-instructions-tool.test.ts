import { estimateTextTokens } from '../src/shared/token-estimate.js';
import { describe, it, expect } from 'vitest';
import { TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS, toToolDefinition } from '../src/tools/base.js';
import { createProjectInstructionsTool, type ProjectInstructionsToolHandler } from '../src/tools/project-instructions-tool';
import { applyProjectInstructionsEdit } from '../../../bin/project-instructions-contract.cjs';

const ctx = {} as any;

function stubHandler(): { handler: ProjectInstructionsToolHandler; edits: Array<[string | undefined, string]> } {
  const edits: Array<[string | undefined, string]> = [];
  const handler: ProjectInstructionsToolHandler = {
    edit: async (oldText, newText) => { edits.push([oldText, newText]); return { ok: true }; },
  };
  return { handler, edits };
}

describe('project_instructions tool', () => {
  it('is a well-formed AgentTool editing by passage, requiring only `new_text`', () => {
    const tool = createProjectInstructionsTool(stubHandler().handler);
    expect(tool.name).toBe('project_instructions');
    expect(Object.keys((tool.inputSchema as any).properties)).toEqual(['old_text', 'new_text']);
    expect((tool.inputSchema as any).required).toEqual(['new_text']);
    // The retired whole-file field is carried only so it is refused.
    expect(tool.compatibilityInputFields).toEqual(['instructions']);
  });

  it('keeps edit and adjacent-state selection boundaries in the right contract layers', () => {
    const def = toToolDefinition(createProjectInstructionsTool(stubHandler().handler));
    const { old_text: oldText, new_text: newText } = def.inputSchema.properties as any;
    expect(estimateTextTokens(def.description)).toBeLessThanOrEqual(TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS);
    expect(def.description).toBe("Edit only the project's standing rules: replace an exact passage or append nonblank text. Read rules from project context; this is not a task or goal status tool. "
      + 'Set or close the project goal with project_setup set_goal, use todo_tasks for work status and project memory for durable facts or decisions.');
    expect(oldText.description).toBe('Exact passage of the current rules to replace; it must occur once. Omit to append new_text at the end.');
    expect(newText.description).toBe('Replacement for old_text (empty deletes it), or nonblank text to append. '
      + 'The resulting rules may be at most 4000 UTF-16 code units; a supplementary Unicode character counts as two.');
    expect(newText.maxLength).toBeUndefined(); // JSON Schema counts code points.
  });

  it('dispatches a passage replacement and an append to the handler', async () => {
    const { handler, edits } = stubHandler();
    const tool = createProjectInstructionsTool(handler);
    expect((await tool.execute({ old_text: 'no www', new_text: 'no www in links' }, ctx)).isError).toBeFalsy();
    expect((await tool.execute({ new_text: '- Customer copy in English.' }, ctx)).isError).toBeFalsy();
    // An empty passage is no passage: the call appends.
    expect((await tool.execute({ old_text: '', new_text: '- Keep it short.' }, ctx)).isError).toBeFalsy();
    // Deleting a passage is an empty replacement.
    expect((await tool.execute({ old_text: '- Keep it short.', new_text: '' }, ctx)).isError).toBeFalsy();
    expect(edits).toEqual([
      ['no www', 'no www in links'],
      [undefined, '- Customer copy in English.'],
      [undefined, '- Keep it short.'],
      ['- Keep it short.', ''],
    ]);
  });

  it('refuses the retired whole-file field, a missing new_text and an empty append before the handler', async () => {
    const { handler, edits } = stubHandler();
    const tool = createProjectInstructionsTool(handler);
    // Observed probes: {"instructions":""} and {"instructions":"?"}; a mixed call is refused too.
    for (const input of [{ instructions: '' }, { instructions: '?' }, { instructions: 'Rules', new_text: 'Rules' }, {}]) {
      const res = await tool.execute(input, ctx);
      expect(res.isError).toBe(true);
      const body = JSON.parse(res.content);
      expect(body.message).toBe('"new_text" is required ("instructions" is no longer accepted): use this tool only for a rule edit. '
        + 'Set old_text to an exact passage or omit it to append. Read rules from project context.');
      expect(body.issues[0].field).toBe('instructions' in input ? 'instructions' : 'new_text');
    }
    for (const input of [{ new_text: '' }, { new_text: '  \n' }, { old_text: '', new_text: '' }]) {
      const res = await tool.execute(input, ctx);
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content)).toMatchObject({ code: 'E_BAD_INPUT', message: '"new_text" is blank: nothing to append. Read rules from project context; retry only for an actual rule edit. To delete a passage, supply exact old_text.' });
    }
    const wrongType = await tool.execute({ old_text: 3, new_text: 'x' }, ctx);
    expect(JSON.parse(wrongType.content).issues[0].field).toBe('old_text');
    expect(edits).toEqual([]); // never reached the handler
  });

  it('propagates a handler failure with its receipt', async () => {
    const handler: ProjectInstructionsToolHandler = {
      edit: async () => ({ ok: false, error: 'old_text_not_found', message: 'copy it', current: '- Rule' }),
    };
    const res = await createProjectInstructionsTool(handler).execute({ old_text: 'x', new_text: 'y' }, ctx);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content)).toMatchObject({ error: 'old_text_not_found', current: '- Rule' });
  });
});

describe('project instructions edit', () => {
  it('replaces exactly one passage and keeps every other rule byte for byte', () => {
    const current = '- Do not add www to links.\n- Reply in Chinese.\n';
    expect(applyProjectInstructionsEdit(current, '- Reply in Chinese.', '- Reply in English.'))
      .toEqual({ ok: true, content: '- Do not add www to links.\n- Reply in English.\n' });
    expect(applyProjectInstructionsEdit(current, '- Reply in Chinese.\n', ''))
      .toEqual({ ok: true, content: '- Do not add www to links.\n' });
    // Replacing the whole text is a passage like any other (an explicit full rewrite).
    expect(applyProjectInstructionsEdit(current, current, '')).toEqual({ ok: true, content: '' });
  });

  it('appends on a new line, or creates the rules when there are none', () => {
    expect(applyProjectInstructionsEdit('- Do not add www to links.\n\n', undefined, '- Customer copy in English.'))
      .toEqual({ ok: true, content: '- Do not add www to links.\n- Customer copy in English.' });
    expect(applyProjectInstructionsEdit('', undefined, '- First rule.')).toEqual({ ok: true, content: '- First rule.' });
    expect(applyProjectInstructionsEdit('  \n', undefined, '- First rule.')).toEqual({ ok: true, content: '- First rule.' });
  });

  it('refuses a missing passage with the current rules, and a repeated one with its count', () => {
    const current = '- Use the brand name.\n- Use the brand name in titles.';
    expect(applyProjectInstructionsEdit(current, '- Use the product name.', 'x')).toEqual({
      ok: false,
      error: 'old_text_not_found',
      message: 'old_text does not occur in the current rules; copy the passage exactly from current.',
      current,
    });
    expect(applyProjectInstructionsEdit(current, 'Use the brand name', 'x')).toEqual({
      ok: false,
      error: 'old_text_ambiguous',
      message: 'old_text occurs 2 times; include more surrounding text so it occurs once.',
      occurrences: 2,
    });
    // Matching is exact: whitespace and case differences are not the passage.
    expect(applyProjectInstructionsEdit(current, '-  Use the brand name.', 'x')).toMatchObject({ error: 'old_text_not_found' });
    expect(applyProjectInstructionsEdit(current, '- use the brand name.', 'x')).toMatchObject({ error: 'old_text_not_found' });
  });
});
