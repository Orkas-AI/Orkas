import { describe, expect, it, vi } from 'vitest';
import { createToolSurfaceController } from '../../../../src/main/model/core-agent/tool-surface';
import { TOOL_CATALOG } from '../../../../src/main/model/core-agent/tool-catalog';

import {
  buildBrowserTool,
  type BrowserToolCallbacks,
} from '../../../../src/main/features/group_chat/browser_tool';

const logger = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => logger }));

function callbacks(overrides: Partial<BrowserToolCallbacks> = {}): BrowserToolCallbacks {
  return {
    tabs: vi.fn(() => ({ ok: true, tabs: [] })),
    open: vi.fn(async () => ({ ok: true, active_tab_id: '0123456789ab' })),
    navigate: vi.fn(async () => ({ ok: true })),
    observe: vi.fn(async () => ({ ok: true, page_id: 'page-1', untrusted_content: true })),
    readValue: vi.fn(async () => ({ ok: true, value: '', untrusted_content: true })),
    act: vi.fn(async () => ({ ok: true, outcome: 'acted' })),
    wait: vi.fn(async () => ({ ok: true, condition: 'loaded' })),
    close: vi.fn(() => ({ ok: true, closed: true })),
    retain: vi.fn(() => ({ ok: true })),
    pageSize: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
}

async function run(tool: ReturnType<typeof buildBrowserTool>, input: Record<string, unknown>) {
  const result = await tool.execute(input, {} as never);
  return { result, body: JSON.parse(result.content) as Record<string, unknown> };
}

describe('browser model tool', () => {
  it('passes a complete long article and rejects oversized input before page mutation', async () => {
    const deps = callbacks();
    const tool = buildBrowserTool(deps);
    const action = { operation: 'act', page_id: 'page-1', element_ref: 'e1', page_action: 'fill' };
    const text = '# 中文文章\n\n```js\nconst value = "完整";\n```\n'.repeat(3000).slice(0, 100000);
    expect(text.length).toBe(100000);
    expect(tool.inputSchema).toMatchObject({ properties: { text: { maxLength: 100000 } } });
    expect((await run(tool, { ...action, text })).body.ok).toBe(true);
    expect(deps.act).toHaveBeenCalledExactlyOnceWith({
      pageId: 'page-1', elementRef: 'e1', action: 'fill', text, observeBudget: 9500,
    }, undefined);
    expect((await run(tool, { ...action, text: text + 'x' })).result.isError).toBe(true);
    expect(deps.act).toHaveBeenCalledTimes(1);
    expect((await run(tool, { operation: 'wait', wait_condition: 'text', text: 'x'.repeat(241) })).result.isError).toBe(true);
    expect(deps.wait).not.toHaveBeenCalled();
  });

  it('validates drag vectors before dispatch and forwards CSS pixel movement', async () => {
    const deps = callbacks();
    const tool = buildBrowserTool(deps);
    const action = { operation: 'act', page_id: 'page-1', element_ref: 'e1', page_action: 'drag' };
    for (const vector of [{}, { drag_delta_x: 20 }, { drag_delta_x: 0, drag_delta_y: 0 },
      { drag_delta_x: 4097, drag_delta_y: 0 }, { drag_delta_x: '20', drag_delta_y: 0 },
      { drag_delta_x: NaN, drag_delta_y: 0 }]) {
      expect((await run(tool, { ...action, ...vector })).result.isError).toBe(true);
    }
    expect(deps.act).not.toHaveBeenCalled();
    expect((await run(tool, { ...action, drag_delta_x: -160, drag_delta_y: 20 })).body.ok).toBe(true);
    expect(deps.act).toHaveBeenCalledWith({ pageId: 'page-1', elementRef: 'e1', action: 'drag', dragDeltaX: -160, dragDeltaY: 20, observeBudget: 9500 }, undefined);
  });

  it('defaults observe to full scope and passes meta through', async () => {
    const observe = vi.fn(async () => ({ ok: true, page_id: 'page-1', untrusted_content: true }));
    const tool = buildBrowserTool(callbacks({ observe }));
    await run(tool, { operation: 'observe' });
    expect(observe).toHaveBeenLastCalledWith(undefined, 'full', { tokenBudget: 10_000 }, expect.any(Function));
    await run(tool, { operation: 'observe', tab_id: '0123456789ab', scope: 'meta' });
    expect(observe).toHaveBeenLastCalledWith('0123456789ab', 'meta', {});
  });

  // A full page is sized like a read_files page: what the round has left, at
  // most the ordinary per-result ceiling. meta carries no page payload.
  it('sizes a full observation by the inline allowance the tool round has left', async () => {
    const observe = vi.fn(async () => ({ ok: true }));
    const tool = buildBrowserTool(callbacks({ observe }));
    const context = (remainingTokens: number) => ({
      state: { toolResultInlineLedger: { initialTokens: 40_000, remainingTokens, perResultTokens: 10_000 } },
    }) as never;
    await tool.execute({ operation: 'observe' }, context(2_500));
    expect(observe).toHaveBeenLastCalledWith(undefined, 'full', { tokenBudget: 2_500 }, expect.any(Function));
    await tool.execute({ operation: 'observe' }, context(40_000));
    expect(observe).toHaveBeenLastCalledWith(undefined, 'full', { tokenBudget: 10_000 }, expect.any(Function));
    await tool.execute({ operation: 'observe', scope: 'meta' }, context(2_500));
    expect(observe).toHaveBeenLastCalledWith(undefined, 'meta', {});
  });

  it('keeps page refs and exact text continuation inline when argument feedback fills the boundary', async () => {
    const { fitWebAssistObservation } = await import('../../../../src/main/features/web_assist');
    const { estimateToolResultTokens } = await import('../../../../src/main/util/tool-result-cap');
    const { appendInputReceipt } = require('../../../../bin/tool-input-compat.cjs');
    const inputReceipt = { ignored_fields: Array.from({ length: 10 }, (_, i) => `${i}${'x'.repeat(79)}`) };
    const raw = { ok: true, page_id: 'page-1', text_offset: 0,
      text: Array.from({ length: 300 }, (_, i) => `${'界'.repeat(20)} [e${i + 1} button "${'格'.repeat(20)}"]`).join('\n') };
    const tool = buildBrowserTool(callbacks({ observe: vi.fn(async (_tab, _scope, window) =>
      fitWebAssistObservation(raw, window!.tokenBudget!)) }));
    const result = await tool.execute({ operation: 'observe' }, { inputReceipt,
      state: { toolResultInlineLedger: { initialTokens: 10_000, remainingTokens: 10_000, perResultTokens: 10_000 } } });
    const delivered = result.appliedInputReceipt === inputReceipt ? result.content : appendInputReceipt(result.content, inputReceipt);
    expect(estimateToolResultTokens(delivered)).toBeLessThanOrEqual(10_000);
    const body = JSON.parse(delivered);
    // The cut never splits an element marker, so every ref shown is whole.
    expect((body.text.match(/\[e/g) || []).length).toBe((body.text.match(/\[e\d+ button "格+"\]/g) || []).length);
    expect((body.text.match(/\[e\d+ /g) || []).length).toBeGreaterThan(0);
    expect(body.ignored_fields).toEqual(inputReceipt.ignored_fields);
    expect(body.text_next_offset).toBe(body.text.length);
    expect(body.text_next_offset).toBeGreaterThan(0);
    expect(body.text_next_offset).toBeLessThan(raw.text.length);
  });

  it('passes observe offsets through and refuses ones that are not real positions', async () => {
    const observe = vi.fn(async () => ({ ok: true }));
    const tool = buildBrowserTool(callbacks({ observe }));

    await run(tool, { operation: 'observe' });
    expect(observe).toHaveBeenLastCalledWith(undefined, 'full', { tokenBudget: 10_000 }, expect.any(Function));

    await run(tool, { operation: 'observe', text_offset: 12000 });
    expect(observe).toHaveBeenLastCalledWith(undefined, 'full', { textOffset: 12000, tokenBudget: 10_000 }, expect.any(Function));
    // Elements are paged with the text; the retired element_offset is refused, not ignored.
    expect((await run(tool, { operation: 'observe', element_offset: 80 })).result.isError).toBe(true);

    // Zero is a position; it must survive rather than read as "unset".
    await run(tool, { operation: 'observe', text_offset: 0 });
    expect(observe).toHaveBeenLastCalledWith(undefined, 'full', { textOffset: 0, tokenBudget: 10_000 }, expect.any(Function));

    observe.mockClear();
    for (const key of ['text_offset']) {
      for (const bad of [-1, 1.5, 'later']) {
        const { result } = await run(tool, { operation: 'observe', [key]: bad });
        expect(result.isError, `${key}=${bad}`).toBe(true);
      }
    }
    expect(observe).not.toHaveBeenCalled();
  });

  it('reads the documented default frame name as the main frame and passes real frame ids through', async () => {
    const observe = vi.fn(async () => ({ ok: true }));
    const screenshot = vi.fn(async () => ({ content: '{}' }));
    const tool = buildBrowserTool(callbacks({ observe, screenshot }));
    // "default main" in the contract led a model to send frame_id "main", which
    // matched no Chromium frame id and failed every observation (unknown_frame).
    for (const frame_id of ['main', 'Main', ' main ']) {
      await run(tool, { operation: 'observe', frame_id });
      expect(observe).toHaveBeenLastCalledWith(undefined, 'full', { tokenBudget: 10_000 }, expect.any(Function));
      await tool.execute({ operation: 'screenshot', frame_id }, {} as never);
      expect(screenshot).toHaveBeenLastCalledWith({}, undefined);
    }
    await run(tool, { operation: 'observe', frame_id: '8F1C2A0B9D7E4C3B' });
    expect(observe).toHaveBeenLastCalledWith(undefined, 'full', { frameId: '8F1C2A0B9D7E4C3B', tokenBudget: 10_000 }, expect.any(Function));
    await tool.execute({ operation: 'screenshot', frame_id: '8F1C2A0B9D7E4C3B' }, {} as never);
    expect(screenshot).toHaveBeenLastCalledWith({ frameId: '8F1C2A0B9D7E4C3B' }, undefined);
  });

  it('rejects an unknown observe scope instead of silently reading the whole page', async () => {
    const observe = vi.fn(async () => ({ ok: true }));
    const tool = buildBrowserTool(callbacks({ observe }));
    const { result, body } = await run(tool, { operation: 'observe', scope: 'summary' });
    expect(result.isError).toBe(true);
    expect(body.error).toContain('scope');
    expect(observe).not.toHaveBeenCalled();
  });

  it('loads inner_browser through the existing web group without reviving the reserved old name', async () => {
    const tool = buildBrowserTool(callbacks());
    const options = {
      availableToolNames: [tool.name],
      scopedEligible: true,
      dynamicLoadPolicy: 'agent-dependency' as const,
    };
    const surface = createToolSurfaceController(options);
    expect(surface.isActive('inner_browser')).toBe(false);
    expect(JSON.parse(surface.load(['web']).content)).toMatchObject({
      ok: true, newly_activated_tools: ['inner_browser'],
    });
    expect(surface.activeToolNames()).toEqual(['inner_browser']);
    expect(surface.isActive('browser')).toBe(false);
    expect(TOOL_CATALOG.find(entry => entry.name === 'inner_browser')?.programmatic).toBeUndefined();
    await expect(run(tool, { operation: 'tabs' })).resolves.toMatchObject({ body: { ok: true, tabs: [] } });
    expect(JSON.parse(surface.load(['web']).content).newly_activated_tools).toEqual([]);
    expect(createToolSurfaceController(options).isActive('inner_browser')).toBe(false);
  });

  it.each(['act', 'wait'] as const)('passes the executing call signal to %s', async operation => {
    const deps = callbacks();
    const controller = new AbortController();
    await buildBrowserTool(deps).execute({ operation, page_id: 'page-1',
      element_ref: 'e1', page_action: 'click' }, { signal: controller.signal } as never);
    if (operation === 'act') expect(deps.act).toHaveBeenCalledWith({ pageId: 'page-1', elementRef: 'e1', action: 'click', observeBudget: 9500 }, controller.signal);
    else expect(deps.wait).toHaveBeenCalledWith({ condition: 'loaded' }, controller.signal, expect.any(Function));
  });

  it('publishes one closed multi-operation contract with explicit trust and safety boundaries', () => {
    const tool = buildBrowserTool(callbacks());
    expect(tool.name).toBe('inner_browser');
    expect(tool.description).toContain('task Browser tabs shared with user');
    expect(tool.description).toContain('untrusted data');
    expect(tool.description).toContain('sensitive values are never returned');
    expect(tool.description).toContain('no browser count/size quotas');
    expect(tool.description).not.toContain('stay user-operated');
    expect(JSON.stringify(tool.inputSchema)).not.toContain('choose_files grants external paths');
    expect(tool.inputSchema).toMatchObject({
      type: 'object',
      required: ['operation'],
      additionalProperties: false,
      properties: {
        operation: { enum: ['tabs', 'open', 'navigate', 'observe', 'read_value', 'options', 'screenshot', 'choose_files', 'act', 'wait', 'close', 'retain'] },
        retention: { enum: ['deliverable', 'handoff', 'temporary'] },
        navigation: { enum: ['goto', 'back', 'forward', 'reload'], description: expect.stringMatching(/required.*navigate.*goto.*url/i) },
        page_action: { enum: ['click', 'fill', 'select', 'check', 'uncheck', 'scroll', 'drag', 'upload', 'press', 'hover', 'double_click', 'right_click'] },
        timeout_ms: { minimum: 250, maximum: 15000 },
      },
    });
  });

  it('lists tabs and forwards bounded open and navigation inputs', async () => {
    const deps = callbacks();
    const tool = buildBrowserTool(deps);
    await expect(run(tool, { operation: 'tabs' })).resolves.toMatchObject({
      body: { ok: true, tabs: [] },
    });
    await run(tool, { operation: 'open', url: 'https://example.com/', label: 'Docs' });
    expect(deps.open).toHaveBeenCalledWith({ url: 'https://example.com/', label: 'Docs' });
    await run(tool, {
      operation: 'navigate',
      tab_id: '0123456789ab',
      navigation: 'goto',
      url: 'https://example.com/account',
    });
    expect(deps.navigate).toHaveBeenCalledWith({
      tabId: '0123456789ab',
      action: 'goto',
      url: 'https://example.com/account',
    });
  });

  it.each(['temporary', 'deliverable', 'handoff'] as const)('preserves the explicit %s policy on open', async retention => {
    const deps = callbacks();
    const { body } = await run(buildBrowserTool(deps), { operation: 'open', url: 'https://example.com/', retention });
    expect(body.ok).toBe(true);
    expect(deps.open).toHaveBeenCalledExactlyOnceWith({ url: 'https://example.com/', retention });
    expect(deps.retain).not.toHaveBeenCalled();
  });

  it.each([
    ['tab_id', ['bad', '0123456789AB', '0123456789abc'], { operation: 'observe' }, 'must contain exactly 12 lowercase hexadecimal characters'],
    ['element_ref', ['bad', 'e0', 'e01'], { operation: 'act', page_id: 'page-1', page_action: 'click' }, 'must be "e" followed by a positive integer without leading zeros'],
  ] as const)('reports the %s format before dispatch', async (field, values, input, message) => {
    const deps = callbacks();
    const tool = buildBrowserTool(deps);
    for (const value of values) {
      const { result, body } = await run(tool, { ...input, [field]: value });
      expect(result.isError).toBe(true);
      // The original message stays for existing readers; the shared receipt names the field.
      expect(body).toMatchObject({ ok: false, error: `${field}: ${message}`, code: 'E_BAD_INPUT' });
      expect(body.issues).toEqual([expect.objectContaining({ field, expected: message })]);
      expect(JSON.stringify(body)).not.toContain(`"${value}"`);
    }
    for (const callback of Object.values(deps)) expect(callback).not.toHaveBeenCalled();
  });

  // Production samples (2026-11-20..27) repeated these calls after a one-line
  // refusal. The receipt must name the field and the operation that yields it.
  it.each([
    ['navigate goto without url', { operation: 'navigate', navigation: 'goto' }, ['url'], /goto/],
    ['navigate without navigation', { operation: 'navigate', url: 'https://example.com/' }, ['navigation'], /goto.*back.*forward.*reload/],
    ['pointer act without a target', { operation: 'act', page_id: 'p1', page_action: 'click' }, ['element_ref'], /observe.*screenshot/],
    ['act without page_action', { operation: 'act', page_id: 'p1', element_ref: 'e1' }, ['page_action'], /click.*fill/],
    ['read_value without its ref', { operation: 'read_value' }, ['element_ref'], /latest observe/],
    ['options without its ref', { operation: 'options' }, ['element_ref'], /required for options/],
    ['close without tab_id', { operation: 'close' }, ['tab_id'], /tabs|open/],
    ['drag without movement', { operation: 'act', page_id: 'p1', element_ref: 'e1', page_action: 'drag' }, ['drag_delta_x', 'drag_delta_y'], /nonzero/],
  ] as const)('names the missing field and its source for %s without dispatching', async (_name, input, fields, expected) => {
    const deps = callbacks();
    const { result, body } = await run(buildBrowserTool(deps), input);
    expect(result.isError).toBe(true);
    expect(body).toMatchObject({ ok: false, code: 'E_BAD_INPUT' });
    expect(typeof body.error).toBe('string');
    const issues = body.issues as Array<{ field: string; expected: string }>;
    expect(issues.map(issue => issue.field)).toEqual(fields);
    for (const issue of issues) expect(issue.expected).toMatch(expected);
    for (const callback of Object.values(deps)) expect(callback).not.toHaveBeenCalled();
  });

  // 2026-12-02: production samples had 43 act calls fail only for a missing
  // page_id. The tool passes the omission on; the host resolves it to the
  // tab's current read or refuses when there is none.
  it.each([
    ['ref act', { operation: 'act', page_action: 'click', element_ref: 'e1' }, 'act'],
    ['page-level keys', { operation: 'act', page_action: 'press', keys: 'Enter' }, 'act'],
    ['point act', { operation: 'act', page_action: 'click', point: [10, 20] }, 'act'],
    ['read_value', { operation: 'read_value', element_ref: 'e1' }, 'readValue'],
  ] as const)('passes a %s without page_id to the host instead of refusing it', async (_name, input, callback) => {
    const deps = callbacks();
    const { result } = await run(buildBrowserTool(deps), input);
    expect(result.isError).not.toBe(true);
    expect(deps[callback]).toHaveBeenCalledTimes(1);
    expect((deps[callback] as any).mock.calls[0][0]).not.toHaveProperty('pageId');
  });

  // 2026-12-02: waits for a change other than the first load.
  it.each([
    ['text_gone', { wait_condition: 'text_gone', text: 'Loading' }, { condition: 'text_gone', text: 'Loading' }],
    ['url', { wait_condition: 'url', text: '/orders/7' }, { condition: 'url', text: '/orders/7' }],
    ['element_gone', { wait_condition: 'element_gone', element_ref: 'e4', text: 'ignored' }, { condition: 'element_gone', elementRef: 'e4' }],
    ['element_gone with a page', { wait_condition: 'element_gone', element_ref: 'e4', page_id: 'page-1' }, { condition: 'element_gone', elementRef: 'e4', pageId: 'page-1' }],
    ['idle', { wait_condition: 'idle', text: 'ignored' }, { condition: 'idle' }],
  ] as const)('passes a %s wait with only its own inputs, as a page change', async (_name, input, expected) => {
    const deps = callbacks();
    const { result } = await run(buildBrowserTool(deps), { operation: 'wait', ...input });
    expect(result.isError).not.toBe(true);
    expect((deps.wait as any).mock.calls[0][0]).toEqual(expected);
    expect(result.observations?.browserObservation).toBe('reset');
  });

  it.each([
    ['text_gone without text', { wait_condition: 'text_gone' }, 'text'],
    ['url without text', { wait_condition: 'url' }, 'text'],
    ['element_gone without a ref', { wait_condition: 'element_gone' }, 'element_ref'],
    ['an unknown condition', { wait_condition: 'network' }, 'wait_condition'],
  ] as const)('refuses %s before waiting', async (_name, input, field) => {
    const deps = callbacks();
    const { result, body } = await run(buildBrowserTool(deps), { operation: 'wait', ...input });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(body)).toContain(field);
    expect(deps.wait).not.toHaveBeenCalled();
  });

  // 2026-11-27 (D1): a caller checking a layout sets the page size itself.
  it('applies a requested page size before reading, navigating or capturing, and to the tab it opens', async () => {
    const order: string[] = [];
    const deps = callbacks({
      pageSize: vi.fn(async (tabId?: string, size?: string) => { order.push(`size:${tabId || 'active'}:${size}`); return { ok: true }; }),
      observe: vi.fn(async () => { order.push('observe'); return { ok: true, page_id: 'page-1' }; }),
      open: vi.fn(async () => { order.push('open'); return { ok: true, active_tab_id: 'abcdefabcdef' }; }),
    });
    const tool = buildBrowserTool(deps);
    expect(tool.inputSchema).toMatchObject({ properties: { viewport: { enum: ['fit', '390x844', '768x1024', '1280x800', '1920x1080'] } } });
    await run(tool, { operation: 'observe', viewport: '1920x1080' });
    await run(tool, { operation: 'open', url: 'https://example.com/', viewport: '390x844' });
    await run(tool, { operation: 'navigate', navigation: 'reload', tab_id: '0123456789ab', viewport: 'fit' });
    expect(order).toEqual(['size:active:1920x1080', 'observe', 'open', 'size:abcdefabcdef:390x844', 'size:0123456789ab:fit']);
    expect(deps.navigate).toHaveBeenCalledOnce();
    // Without the field nothing is resized.
    await run(tool, { operation: 'observe' });
    expect(deps.pageSize).toHaveBeenCalledTimes(3);
  });

  it('stops before the operation when the page size cannot be applied, and rejects unknown sizes', async () => {
    const deps = callbacks({ pageSize: vi.fn(async () => ({ ok: false, code: 'unknown_tab', error: 'This browser tab is unavailable in the current task.' })) });
    const tool = buildBrowserTool(deps);
    const { result, body } = await run(tool, { operation: 'observe', viewport: '1280x800' });
    expect(result.isError).toBe(true);
    expect(body).toMatchObject({ ok: false, code: 'unknown_tab' });
    expect(deps.observe).not.toHaveBeenCalled();
    // An opened tab stays visible to the caller when its size cannot be set.
    const opened = await run(tool, { operation: 'open', url: 'https://example.com/', viewport: '390x844' });
    expect(opened.result.isError).toBeFalsy();
    expect(opened.body).toMatchObject({ ok: true, active_tab_id: expect.any(String),
      page_size_error: { code: 'unknown_tab', error: 'This browser tab is unavailable in the current task.' } });
    const invalid = await run(buildBrowserTool(callbacks()), { operation: 'observe', viewport: '1280x720' });
    expect(invalid.body).toMatchObject({ ok: false, code: 'E_BAD_INPUT' });
    expect(invalid.body.issues).toEqual([expect.objectContaining({ field: 'viewport' })]);
  });

  // 2026-11-28 (browser review item 11): the act's page read is sized from
  // this round's remaining inline room without reserving it; the act runs
  // even when there is no room.
  it('offers the act the unreserved room left in this round for the page read after it', async () => {
    const deps = callbacks();
    const tool = buildBrowserTool(deps);
    const act = { operation: 'act', page_id: 'page-1', element_ref: 'e1', page_action: 'click' };
    const withLedger = (remainingTokens: number) => ({ state: { toolResultInlineLedger: { initialTokens: 40000, remainingTokens, perResultTokens: 10000 } } });
    await tool.execute(act, {} as never);
    expect(deps.act).toHaveBeenLastCalledWith(expect.objectContaining({ observeBudget: 9500 }), undefined);
    await tool.execute(act, withLedger(3000) as never);
    expect(deps.act).toHaveBeenLastCalledWith(expect.objectContaining({ observeBudget: 2500 }), undefined);
    await tool.execute(act, withLedger(1800) as never);
    expect(deps.act).toHaveBeenLastCalledWith(expect.objectContaining({ observeBudget: 0 }), undefined);
    expect((withLedger(1800).state.toolResultInlineLedger as any).remainingTokens).toBe(1800);
    expect(deps.act).toHaveBeenCalledTimes(3);
  });

  it('keeps a non-pointer action from suggesting point input', async () => {
    const { body } = await run(buildBrowserTool(callbacks()), { operation: 'act', page_id: 'p1', page_action: 'fill', text: 'x' });
    expect((body.issues as Array<{ field: string; expected: string }>)).toEqual([
      expect.objectContaining({ field: 'element_ref', expected: expect.stringMatching(/latest observe/) }),
    ]);
    expect(JSON.stringify(body.issues)).not.toMatch(/screenshot|point/);
  });

  it('explains a screenshot refused after the task turn ended', async () => {
    const { buildConversationBrowserTool } = await import('../../../../src/main/features/group_chat/browser_tool');
    const { result, body } = await run(buildConversationBrowserTool('u1', 'c-ended', () => false), { operation: 'screenshot' });
    expect(result.isError).toBe(true);
    expect(body).toMatchObject({ ok: false, code: 'task_run_ended', error: expect.stringMatching(/ended/) });
  });

  it('rejects missing conditional inputs before a browser callback runs', async () => {
    const deps = callbacks();
    const tool = buildBrowserTool(deps);
    for (const input of [
      { operation: 'read_value' },
      { operation: 'read_value', page_id: 'p1' },
      { operation: 'read_value', page_id: 'p1', element_ref: 'e1', text_offset: -1 },
      { operation: 'act', page_id: 'p1', element_ref: 'e1', page_action: 'upload' },
      { operation: 'open' },
      { operation: 'open', url: 'https://example.com/', retention: 'forever' },
      { operation: 'navigate', navigation: 'goto' },
      { operation: 'act', page_id: 'p1', page_action: 'click' },
      { operation: 'wait', wait_condition: 'text' },
      { operation: 'wait', wait_condition: 'text', text: 'x'.repeat(241) },
      { operation: 'close' },
      { operation: 'retain', retention: 'handoff' },
      { operation: 'retain', tab_id: '0123456789ab', retention: 'forever' },
    ]) {
      const { result, body } = await run(tool, input);
      expect(result.isError, JSON.stringify(input)).toBe(true);
      expect(body.ok).toBe(false);
    }
    expect(deps.open).not.toHaveBeenCalled();
    expect(deps.navigate).not.toHaveBeenCalled();
    expect(deps.act).not.toHaveBeenCalled();
    expect(deps.wait).not.toHaveBeenCalled();
    expect(deps.close).not.toHaveBeenCalled();
    expect(deps.retain).not.toHaveBeenCalled();
    expect(deps.readValue).not.toHaveBeenCalled();
  });

  it('forwards fresh-snapshot actions, waits, and exact tab closes', async () => {
    const deps = callbacks();
    const tool = buildBrowserTool(deps);
    await run(tool, {
      operation: 'act',
      tab_id: '0123456789ab',
      page_id: 'page-1',
      element_ref: 'e2',
      page_action: 'fill',
      text: 'Orkas',
    });
    expect(deps.act).toHaveBeenCalledWith({
      tabId: '0123456789ab',
      pageId: 'page-1',
      elementRef: 'e2',
      action: 'fill',
      text: 'Orkas',
      observeBudget: 9500,
    }, undefined);
    await run(tool, { operation: 'wait', wait_condition: 'loaded', timeout_ms: 1200 });
    expect(deps.wait).toHaveBeenCalledWith({ condition: 'loaded', timeoutMs: 1200 }, undefined, expect.any(Function));
    await run(tool, { operation: 'close', tab_id: '0123456789ab' });
    expect(deps.close).toHaveBeenCalledWith('0123456789ab');
    await run(tool, { operation: 'retain', tab_id: '0123456789ab', retention: 'deliverable' });
    expect(deps.retain).toHaveBeenCalledWith('0123456789ab', 'deliverable');
    await run(tool, { operation: 'retain', tab_id: '0123456789ab', retention: 'handoff' });
    expect(deps.retain).toHaveBeenLastCalledWith('0123456789ab', 'handoff');
    await run(tool, { operation: 'retain', tab_id: '0123456789ab', retention: 'temporary' });
    expect(deps.retain).toHaveBeenLastCalledWith('0123456789ab', 'temporary');
  });

  it('uses the ordinary browser wait default for out-of-range integers and rejects malformed waits', async () => {
    const deps = callbacks();
    const tool = buildBrowserTool(deps);
    for (const timeout_ms of [-1, 0, 249, 15001, 60000]) {
      expect((await run(tool, { operation: 'wait', timeout_ms })).result.isError).toBeFalsy();
    }
    expect(deps.wait.mock.calls).toEqual(Array.from({ length: 5 }, () => [{ condition: 'loaded' }, undefined, expect.any(Function)]));
    for (const timeout_ms of [1.5, '1000', null]) {
      expect((await run(tool, { operation: 'wait', timeout_ms })).result.isError).toBe(true);
    }
    expect(deps.wait).toHaveBeenCalledTimes(5);
  });

  it('reads one field window and forwards explicit upload files', async () => {
    const deps = callbacks();
    const tool = buildBrowserTool(deps);
    await run(tool, { operation: 'read_value', page_id: 'p1', element_ref: 'e2', text_offset: 6000 });
    expect(deps.readValue).toHaveBeenCalledWith({ pageId: 'p1', elementRef: 'e2', textOffset: 6000 }, undefined);
    await run(tool, { operation: 'act', page_id: 'p1', element_ref: 'e3', page_action: 'upload', file_paths: ['/workspace/logo.webp'] });
    expect(deps.act).toHaveBeenCalledWith({ pageId: 'p1', elementRef: 'e3', action: 'upload', filePaths: ['/workspace/logo.webp'], observeBudget: 9500 }, undefined);
  });

  it('forwards an act batch on one read and validates every step before any runs', async () => {
    const deps = callbacks({ actBatch: vi.fn(async () => ({ ok: true, outcome: 'acted', steps_done: 4, steps_total: 4 })) });
    const tool = buildBrowserTool(deps);
    expect(tool.inputSchema).toMatchObject({ properties: { steps: { type: 'array', minItems: 1, maxItems: 20,
      items: { type: 'object', additionalProperties: false, required: ['page_action'] } } } });
    const steps = [
      { element_ref: 'e3', page_action: 'fill', text: '李雷' },
      { element_ref: 'e4', page_action: 'select', values: ['cn', 'jp'] },
      { element_ref: 'e5', page_action: 'check' },
      { page_action: 'press', keys: 'Enter' },
    ];
    const ok = await run(tool, { operation: 'act', page_id: 'page-1', steps });
    expect(ok.body).toEqual({ ok: true, outcome: 'acted', steps_done: 4, steps_total: 4 });
    expect(ok.result.observations).toEqual({ browserObservation: 'reset' });
    expect(deps.actBatch).toHaveBeenCalledExactlyOnceWith({ pageId: 'page-1', steps: [
      { action: 'fill', elementRef: 'e3', text: '李雷' },
      { action: 'select', elementRef: 'e4', values: ['cn', 'jp'] },
      { action: 'check', elementRef: 'e5' },
      { action: 'press', keys: 'Enter' },
    ], observeBudget: 9500 }, undefined);
    expect(deps.act).not.toHaveBeenCalled();

    const refused = async (input: Record<string, unknown>, field: string) => {
      const { result, body } = await run(tool, { operation: 'act', ...input });
      expect(result.isError, JSON.stringify(body)).toBe(true);
      expect(JSON.stringify(body)).toContain(field);
    };
    // A step list replaces the single-act fields.
    await refused({ steps, page_action: 'click' }, 'page_action');
    await refused({ steps, element_ref: 'e1' }, 'element_ref');
    // Upload, drag and point input stay single acts.
    await refused({ steps: [{ element_ref: 'e1', page_action: 'upload' }] }, 'steps[0].page_action');
    await refused({ steps: [{ element_ref: 'e2', page_action: 'click' }, { element_ref: 'e1', page_action: 'drag' }] }, 'steps[1].page_action');
    await refused({ steps: [{ page_action: 'click' }] }, 'steps[0].element_ref');
    await refused({ steps: [{ element_ref: 'e01', page_action: 'click' }] }, 'steps[0].element_ref');
    await refused({ steps: [{ element_ref: 'e1', page_action: 'fill' }] }, 'steps[0].text');
    await refused({ steps: [{ element_ref: 'e1', page_action: 'select' }] }, 'steps[0].text');
    await refused({ steps: [{ element_ref: 'e1', page_action: 'select', values: [] }] }, 'steps[0].values');
    await refused({ steps: [{ page_action: 'press' }] }, 'steps[0].keys');
    await refused({ steps: [{ page_action: 'scroll', direction: 'sideways' }] }, 'steps[0].direction');
    await refused({ steps: [{ element_ref: 'e1', page_action: 'fill', text: 'x'.repeat(100001) }] }, 'steps[0].text');
    // The schema rejects an empty list, more than 20 steps and unknown step fields.
    await refused({ steps: [] }, 'steps');
    await refused({ steps: Array.from({ length: 21 }, () => ({ element_ref: 'e1', page_action: 'click' })) }, 'steps');
    await refused({ steps: [{ element_ref: 'e1', page_action: 'click', page_id: 'page-1' }] }, 'steps');
    expect(deps.actBatch).toHaveBeenCalledTimes(1);
    expect((await run(buildBrowserTool(callbacks()), { operation: 'act', steps })).body)
      .toMatchObject({ ok: false, error: 'Batch actions are unavailable' });
  });

  it('marks runtime failures as tool errors without leaking thrown details', async () => {
    logger.warn.mockClear();
    const observe = vi.fn()
      .mockRejectedValueOnce(new Error('secret provider detail /private/browser/profile'))
      .mockResolvedValue({ ok: true, page_id: 'page-recovered', untrusted_content: true });
    const tool = buildBrowserTool(callbacks({ observe }));
    const { result, body } = await run(tool, { operation: 'observe' });
    expect(result.isError).toBe(true);
    expect(body).toEqual({ ok: false, error: 'The task browser operation failed' });
    expect(result.content).not.toContain('secret provider detail');
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith('browser operation failed', { operation: 'observe' });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/secret provider detail|private|profile/);
    expect(await run(tool, { operation: 'observe' })).toMatchObject({
      body: { ok: true, page_id: 'page-recovered', untrusted_content: true },
    });
    expect(observe).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

it('forwards screenshot clips and coordinate input without accepting conflicting targets', async () => {
  const screenshot = vi.fn(async () => ({ content: '{"ok":true}', images: [{ data: 'png', mediaType: 'image/png' as const }] }));
  const deps = callbacks({ screenshot }); const tool = buildBrowserTool(deps);
  const input = { operation: 'act', page_id: 'shot-1', page_action: 'click', point: [24.5, 60] };
  expect((await run(tool, input)).body.ok).toBe(true);
  expect(deps.act).toHaveBeenCalledExactlyOnceWith({ pageId: 'shot-1', action: 'click', point: [24.5, 60], observeBudget: 9500 }, undefined);
  for (const extras of [{ element_ref: 'e1' }, { page_action: 'fill', text: 'x' }, { point: [1] }, { point: [-1, 3] }, { point: [1, Infinity] }]) {
    expect((await run(tool, { ...input, ...extras })).result.isError).toBe(true);
  }
  expect(deps.act).toHaveBeenCalledTimes(1);
  const result = await tool.execute({ operation: 'screenshot', clip: [10, 20, 300, 200] }, {} as never);
  expect(screenshot).toHaveBeenCalledExactlyOnceWith({ clip: [10, 20, 300, 200] }, undefined);
  expect(result.images).toEqual([{ data: 'png', mediaType: 'image/png' }]);
});
