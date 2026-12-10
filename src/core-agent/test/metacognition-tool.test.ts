import { describe, it, expect, vi } from 'vitest';
import { toToolDefinition } from '../src/tools/base.js';
import { estimateTextTokens } from '../src/shared/token-estimate.js';
import { createMetacognitionTool, METACOGNITION_DESCRIPTION, type MetacognitionToolHandler } from '../src/tools/metacognition-tool.js';

function mockHandler(): MetacognitionToolHandler {
  return {
    write: vi.fn().mockReturnValue({ ok: true, usage: { current: 50, limit: 7000 } }),
  };
}

const dummyCtx = { state: {} };

describe('createMetacognitionTool', () => {
  it('replaces one experience note through a single content field', () => {
    const tool = createMetacognitionTool(mockHandler(), 7000);
    expect(tool.name).toBe('metacognition');
    expect(tool.description).toBe("Replace this agent's experience note (methods, tool pitfalls, limits) with the complete updated note.");
    expect(tool.description).toBe(METACOGNITION_DESCRIPTION);
    const schema = tool.inputSchema as any;
    expect(Object.keys(schema.properties)).toEqual(['content']);
    expect(schema.required).toEqual(['content']);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.content.description).toBe('Complete replacement, a living summary rather than a log; at most 7,000 characters.');
    expect(tool.compatibilityInputFields).toEqual(['action', 'target']);
  });

  it('omits the limit when none is supplied', () => {
    const tool = createMetacognitionTool(mockHandler());
    expect((tool.inputSchema as any).properties.content.description).toBe('Complete replacement, a living summary rather than a log.');
  });

  it('keeps the provider definition within the description budgets', () => {
    const def = toToolDefinition(createMetacognitionTool(mockHandler(), 7000));
    expect(estimateTextTokens(def.description)).toBeLessThanOrEqual(150);
    expect(estimateTextTokens(String((def.inputSchema.properties as any).content.description))).toBeLessThanOrEqual(80);
  });
});

describe('metacognition › write', () => {
  it('passes the content to the handler and returns a short receipt without echoing the note', async () => {
    const handler = mockHandler();
    (handler.write as any).mockReturnValue({ ok: true, usage: { current: 16, limit: 7000 }, content: '## New\n- Updated' });
    const result = await createMetacognitionTool(handler).execute({ content: '## New\n- Updated' }, dummyCtx);
    expect(handler.write).toHaveBeenCalledWith('## New\n- Updated');
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content)).toEqual({ ok: true, usage: { current: 16, limit: 7000 } });
  });

  it.each([{ content: '  ' }, {}])('requires content: %j', async (input) => {
    const handler = mockHandler();
    const result = await createMetacognitionTool(handler).execute(input, dummyCtx);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content).error).toMatch(/content.*required/);
    expect(handler.write).not.toHaveBeenCalled();
  });

  it('propagates a handler refusal', async () => {
    const handler = mockHandler();
    (handler.write as any).mockReturnValue({ ok: false, error: 'blocked: suspicious content', usage: { current: 0, limit: 7000 } });
    const result = await createMetacognitionTool(handler).execute({ content: 'bad content' }, dummyCtx);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toEqual({ ok: false, error: 'blocked: suspicious content', usage: { current: 0, limit: 7000 } });
  });
});

describe('metacognition › removed fields', () => {
  it.each([
    [{ action: 'write', target: 'competence', content: 'x' }, ['action', 'target'], 'action and target were removed'],
    [{ action: 'read', target: 'strategies' }, ['action', 'target'], 'action and target were removed'],
    [{ target: 'competence', content: 'x' }, ['target'], 'target was removed'],
    [{ action: 'write', content: 'x' }, ['action'], 'action was removed'],
  ] as const)('rejects a call naming the old two-note selectors without writing: %j', async (input, fields, message) => {
    const handler = mockHandler();
    const result = await createMetacognitionTool(handler).execute(input as any, dummyCtx);
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content);
    expect(parsed.error).toContain(message);
    expect(parsed.error).toContain('send only content');
    expect(parsed.issues.map((issue: any) => issue.field)).toEqual(fields);
    expect(handler.write).not.toHaveBeenCalled();
  });

  it('rejects unknown fields without writing', async () => {
    const handler = mockHandler();
    const result = await createMetacognitionTool(handler).execute({ content: 'x', unknown: 'value' }, dummyCtx);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content).error).toContain('unknown fields: unknown');
    expect(handler.write).not.toHaveBeenCalled();
  });
});
