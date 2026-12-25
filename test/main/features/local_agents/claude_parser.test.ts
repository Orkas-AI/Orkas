import { describe, it, expect } from 'vitest';
import { isInspectionToolName } from '../../../../src/main/features/local_agents/backends/base';
import { buildClaudeArgs, claudeMcpPermissionCall, mapClaudeEvent, extractClaudeUsage } from '../../../../src/main/features/local_agents/backends/claude';

describe('local_agents/backends/claude › mapClaudeEvent', () => {
  it('keeps interleaved subagent reports in their tool process without corrupting the main stream', () => {
    const state = { sawTextStreamEvent: false, toolNamesByCallId: new Map<string, string>() };
    const records = [
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'main' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Main ' } } },
      { type: 'stream_event', parent_tool_use_id: 'agent-a', event: { type: 'message_start', message: { id: 'child-a' } } },
      { type: 'stream_event', parent_tool_use_id: 'agent-a', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Child report' } } },
      { type: 'assistant', parent_tool_use_id: 'agent-a', message: { id: 'child-a', content: [
        { type: 'text', text: 'Child report' },
        { type: 'tool_use', id: 'child-read', name: 'Read', input: { file_path: 'fixture.png' } },
      ] } },
      { type: 'assistant', parent_tool_use_id: 'agent-b', message: { id: 'child-b', content: [{ type: 'text', text: 'Other report' }] } },
      // A replay must not duplicate a child's report, even after another child spoke.
      { type: 'assistant', parent_tool_use_id: 'agent-a', message: { id: 'child-a', content: [{ type: 'text', text: 'Child report' }] } },
      { type: 'user', parent_tool_use_id: 'agent-a', message: { content: [{ type: 'tool_result', tool_use_id: 'child-read', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
      ] }] } },
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'answer' } } },
      { type: 'assistant', message: { id: 'main', content: [{ type: 'text', text: 'Main answer' }] } },
    ];
    const events = records.flatMap(record => {
      const parsed = mapClaudeEvent(record, undefined, state);
      return parsed?.events || (parsed?.event ? [parsed.event] : []);
    });
    expect(events.filter(event => event.type === 'text-delta')).toEqual([
      { type: 'text-delta', text: 'Main ', itemId: 'main' },
      { type: 'text-delta', text: 'answer', itemId: 'main' },
    ]);
    expect(events.filter(event => event.type === 'status')).toEqual([
      { type: 'status', status: 'tool-progress', tool: 'Agent', callId: 'agent-a', message: 'Child report' },
      { type: 'status', status: 'tool-progress', tool: 'Agent', callId: 'agent-b', message: 'Other report' },
    ]);
    expect(events.filter(event => event.type === 'tool-event')).toEqual([
      { type: 'tool-event', tool: 'Read', callId: 'child-read', phase: 'use', input: { file_path: 'fixture.png' } },
      { type: 'tool-event', tool: 'tool_result', callId: 'child-read', phase: 'result', output: '' },
    ]);
    expect(events.some(event => event.type === 'media-output')).toBe(false);
  });

  it('isolates full-record child fallbacks without interpreting text or nested look-alike fields', () => {
    const state = { sawTextStreamEvent: false };
    const parse = (record: any) => mapClaudeEvent(record, undefined, state)?.event;
    expect(parse({ type: 'assistant', parent_tool_use_id: 'child', message: { id: 'shared', content: [{ type: 'thinking', thinking: 'Child reasoning' }] } }))
      .toMatchObject({ type: 'thinking' });
    expect(parse({ type: 'assistant', parent_tool_use_id: 'child', message: { id: 'shared', content: [{ type: 'text', text: 'Report' }] } }))
      .toMatchObject({ type: 'status', callId: 'child', message: 'Report' });
    expect(parse({ type: 'assistant', message: { id: 'shared', parent_tool_use_id: 'not-an-envelope-field', content: [{ type: 'text', text: 'Report' }] } }))
      .toEqual({ type: 'text-delta', text: 'Report', itemId: 'shared' });
  });

  it('captures session id AND emits status:running on system/init (parity with multica)', () => {
    const r = mapClaudeEvent({ type: 'system', subtype: 'init', session_id: 'sess-1', cwd: '/x' }, undefined);
    expect(r?.captureSession).toBe(true);
    expect(r?.event).toEqual({ type: 'status', status: 'running' });
  });

  it('emits text-delta for assistant text content (fallback when no stream_event)', () => {
    const r = mapClaudeEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }, 'sess');
    expect(r?.event).toEqual({ type: 'text-delta', text: 'hi', itemId: 'claude-message:1' });
  });

  it('skips assistant text when stream_event already streamed it', () => {
    const state = { sawTextStreamEvent: true };
    const r = mapClaudeEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }, 'sess', state);
    expect(r).toBeUndefined();
  });

  it('emits text-delta from stream_event content_block_delta', () => {
    const state = { sawTextStreamEvent: false };
    const r = mapClaudeEvent({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'tok' } },
    }, undefined, state);
    expect(r?.event).toEqual({ type: 'text-delta', text: 'tok', itemId: 'claude-message:1' });
    expect(state.sawTextStreamEvent).toBe(true);
  });

  it('preserves native message identity across partials and full records without duplicating text', () => {
    const state = { sawTextStreamEvent: false };
    const records = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '## Draft' } } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: '## Draft' }] } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: '## Draft' }] } },
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'm2' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Corrected.' } } },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Corrected.' }] } },
      // A later message can fall back to a complete record without partials.
      { type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'Saved.' }] } },
    ];
    const events = records.flatMap(record => {
      const parsed = mapClaudeEvent(record, undefined, state);
      return parsed?.events || (parsed?.event ? [parsed.event] : []);
    });
    expect(events).toEqual([
      { type: 'text-delta', text: '## Draft', itemId: 'm1' },
      { type: 'text-delta', text: 'Corrected.', itemId: 'm2' },
      { type: 'text-delta', text: 'Saved.', itemId: 'm3' },
    ]);
  });

  it('does not replay partial text when the full record supplies the first native id', () => {
    const state = { sawTextStreamEvent: false };
    const partial = mapClaudeEvent({ type: 'stream_event', event: {
      type: 'content_block_delta', delta: { type: 'text_delta', text: 'Report' },
    } }, undefined, state);
    const full = mapClaudeEvent({ type: 'assistant', message: {
      id: 'm1', content: [{ type: 'text', text: 'Report' }],
    } }, undefined, state);
    const next = mapClaudeEvent({ type: 'assistant', message: {
      id: 'm2', content: [{ type: 'text', text: 'Saved' }],
    } }, undefined, state);
    expect(partial?.event).toMatchObject({ type: 'text-delta', text: 'Report' });
    expect(full).toBeUndefined();
    expect(next?.event).toMatchObject({ type: 'text-delta', text: 'Saved', itemId: 'm2' });
  });

  it('emits the text record that follows a thinking record of the same message when no partial text streamed', () => {
    // Live shape observed on 2026-09-17: one `assistant` record per content
    // block, all sharing the message id, thinking streamed but text not.
    const state = { sawTextStreamEvent: false };
    const records = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_X' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } },
      { type: 'assistant', message: { id: 'msg_X', content: [{ type: 'thinking', thinking: 'hmm' }] } },
      { type: 'assistant', message: { id: 'msg_X', content: [{ type: 'text', text: '开始改。' }] } },
      { type: 'assistant', message: { id: 'msg_X', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_Y' } } },
      { type: 'assistant', message: { id: 'msg_Y', content: [{ type: 'thinking', thinking: 'more' }] } },
      { type: 'assistant', message: { id: 'msg_Y', content: [{ type: 'text', text: '改完了。' }] } },
      // A genuine replay of the same record is still deduplicated.
      { type: 'assistant', message: { id: 'msg_Y', content: [{ type: 'text', text: '改完了。' }] } },
    ];
    const events = records.flatMap(record => {
      const parsed = mapClaudeEvent(record, undefined, state);
      return parsed?.events || (parsed?.event ? [parsed.event] : []);
    });
    expect(events.filter(event => event.type === 'text-delta')).toEqual([
      { type: 'text-delta', text: '开始改。', itemId: 'msg_X' },
      { type: 'text-delta', text: '改完了。', itemId: 'msg_Y' },
    ]);
    expect(events.filter(event => event.type === 'tool-event').map(event => event.tool)).toEqual(['Bash', 'tool_result']);
  });

  it('still skips the text record when the partials of that message were streamed after a thinking record', () => {
    const state = { sawTextStreamEvent: false };
    const records = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_X' } } },
      { type: 'assistant', message: { id: 'msg_X', content: [{ type: 'thinking', thinking: 'hmm' }] } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '开始' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '改。' } } },
      { type: 'assistant', message: { id: 'msg_X', content: [{ type: 'text', text: '开始改。' }] } },
    ];
    const events = records.flatMap(record => {
      const parsed = mapClaudeEvent(record, undefined, state);
      return parsed?.events || (parsed?.event ? [parsed.event] : []);
    });
    expect(events.filter(event => event.type === 'text-delta').map(event => event.text)).toEqual(['开始', '改。']);
  });

  it('uses full-record boundaries when older Claude records omit message ids', () => {
    const state = { sawTextStreamEvent: false };
    const record = { type: 'assistant', message: { content: [{ type: 'text', text: 'Same text' }] } };
    const first = mapClaudeEvent(record, undefined, state)?.event;
    const second = mapClaudeEvent(record, undefined, state)?.event;
    expect(first).toMatchObject({ type: 'text-delta', text: 'Same text' });
    expect(second).toMatchObject({ type: 'text-delta', text: 'Same text' });
    expect(first?.itemId).not.toBe(second?.itemId);
  });

  it('emits thinking from stream_event content_block_delta', () => {
    const r = mapClaudeEvent({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'why' } },
    }, undefined);
    expect(r?.event).toEqual({ type: 'thinking', text: 'why' });
  });

  it('emits thinking for assistant thinking block (fallback)', () => {
    const r = mapClaudeEvent({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'pondering' }] } }, 'sess');
    expect(r?.event).toEqual({ type: 'thinking', text: 'pondering' });
  });

  it('reports text as working commentary as soon as the same message starts a tool call', () => {
    const state = { sawTextStreamEvent: false };
    const stream = (event: Record<string, unknown>) => ({ type: 'stream_event', event });
    const text = (value: string) => stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: value } });
    const tool = { type: 'tool_use', id: 't1', name: 'Bash', input: {} };
    const events = (records: any[]) => records.flatMap(record => {
      const parsed = mapClaudeEvent(record, undefined, state);
      return parsed?.events || (parsed?.event ? [parsed.event] : []);
    }).map(event => event.type === 'text-delta' ? `text:${event.itemId}`
      : event.type === 'message-commentary' ? `commentary:${event.itemId}` : event.type);

    // The CLI writes a full record per block, so the text record lands before
    // the tool block opens and the tool record after its input has streamed.
    expect(events([
      stream({ type: 'message_start', message: { id: 'm1' } }), text('Checking the log.'),
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Checking the log.' }] } },
      stream({ type: 'content_block_start', content_block: tool }),
    ])).toEqual(['text:m1', 'commentary:m1']);
    // One notice per message, however many calls it makes.
    expect(events([
      { type: 'assistant', message: { id: 'm1', content: [tool] } },
      stream({ type: 'content_block_start', content_block: { ...tool, id: 't2' } }),
      { type: 'assistant', message: { id: 'm1', content: [{ ...tool, id: 't2' }] } },
    ])).toEqual(['tool-event', 'tool-event']);
    // A later message without text must not reclassify the earlier one.
    expect(events([
      stream({ type: 'message_start', message: { id: 'm2' } }), text('The answer.'),
      stream({ type: 'message_start', message: { id: 'm3' } }),
      stream({ type: 'content_block_start', content_block: { ...tool, id: 't3' } }),
      { type: 'assistant', message: { id: 'm3', content: [{ ...tool, id: 't3' }] } },
    ])).toEqual(['text:m2', 'tool-event']);
    // Thinking, server-side tools and subagent calls say nothing about the reply.
    expect(events([
      stream({ type: 'message_start', message: { id: 'm4' } }), text('Final answer.'),
      stream({ type: 'content_block_start', content_block: { type: 'thinking' } }),
      stream({ type: 'content_block_start', content_block: { type: 'server_tool_use', id: 's1', name: 'web_search' } }),
      { ...stream({ type: 'content_block_start', content_block: tool }), parent_tool_use_id: 'agent-1' },
      { type: 'assistant', parent_tool_use_id: 'agent-1', message: { id: 'child', content: [{ type: 'text', text: 'Child' }, tool] } },
    ])).toEqual(['text:m4', 'status', 'tool-event']);
    // Older CLIs without partial messages carry both blocks in full records.
    expect(events([
      { type: 'assistant', message: { id: 'm5', content: [{ type: 'text', text: 'Reading.' }, { ...tool, id: 't5' }] } },
    ])).toEqual(['text:m5', 'commentary:m5', 'tool-event']);
  });

  it('drops stream_event content_block_start tool_use (input arrives empty there; assistant block re-emits with full input)', () => {
    // claude streams tool input via input_json_delta after content_block_start;
    // emitting at start produced a duplicate `■ tool · 开始 · {}` row visually.
    // The assistant block (test below) is the single source of truth for
    // tool-use events.
    const r = mapClaudeEvent({
      type: 'stream_event',
      event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 't1', name: 'Read', input: {} } },
    }, undefined);
    expect(r).toBeUndefined();
  });

  it('emits tool-event(use) for assistant tool_use block', () => {
    const r = mapClaudeEvent({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file: 'x.md' } }] },
    }, 'sess');
    expect(r?.event).toMatchObject({ type: 'tool-event', tool: 'Read', callId: 't1', phase: 'use' });
    expect((r?.event as any).input).toEqual({ file: 'x.md' });
  });

  it('keeps every tool event when streamed text appears before multiple tool blocks', () => {
    const r = mapClaudeEvent({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'already streamed' },
          { type: 'tool_use', id: 't1', name: 'Read', input: { file: 'a.md' } },
          { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    }, 'sess', { sawTextStreamEvent: true });

    expect(r?.events).toEqual([
      {
        type: 'tool-event',
        tool: 'Read',
        callId: 't1',
        phase: 'use',
        input: { file: 'a.md' },
      },
      {
        type: 'tool-event',
        tool: 'Bash',
        callId: 't2',
        phase: 'use',
        input: { command: 'npm test' },
      },
    ]);
  });

  it('emits tool-event(result) for user tool_result block', () => {
    const r = mapClaudeEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    }, 'sess');
    expect(r?.event).toMatchObject({ type: 'tool-event', tool: 'tool_result', callId: 't1', phase: 'result', output: 'ok' });
  });

  it('joins text parts when tool_result content is an array', () => {
    const r = mapClaudeEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [
        { type: 'text', text: 'line1' },
        { type: 'text', text: 'line2' },
      ] }] },
    }, 'sess');
    expect((r?.event as any).output).toBe('line1\nline2');
  });

  it('keeps a failed tool receipt visible without publishing its diagnostic image', () => {
    const result = mapClaudeEvent({ type: 'user', message: { content: [{
      type: 'tool_result', tool_use_id: 'edit', is_error: true, content: [
        { type: 'text', text: 'Edit rejected' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ],
    }] } }, undefined);
    expect(result?.events ?? [result?.event]).toEqual([
      expect.objectContaining({ phase: 'result', callId: 'edit', isError: true, output: 'Edit rejected' }),
    ]);
  });

  it('preserves tool text and emits base64/URL image blocks as media output', () => {
    const r = mapClaudeEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'image-1', content: [
        { type: 'text', text: 'created' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'image', source: { type: 'url', url: 'https://cdn.example/image.webp' } },
      ] }] },
    }, 'sess');
    expect(r?.events).toEqual([
      {
        type: 'tool-event', tool: 'tool_result', callId: 'image-1', phase: 'result', output: 'created',
      },
      {
        type: 'media-output',
        source: 'claude',
        callId: 'image-1',
        items: [
          { data: 'AAAA', mediaType: 'image/png' },
          { uri: 'https://cdn.example/image.webp' },
        ],
      },
    ]);
  });

  it('does NOT publish images that came back from a file-read tool', () => {
    // Read hands the file back as an image block. Treating that as generated
    // media bounced whatever the agent looked at — including the user's own
    // upload — into the reply as `![generated image]`.
    const state = { sawTextStreamEvent: false, toolNamesByCallId: new Map<string, string>() };
    mapClaudeEvent({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/tmp/shot.png' } }] },
    }, 'sess', state);
    const r = mapClaudeEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: [
        { type: 'text', text: 'read ok' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ] }] },
    }, 'sess', state);
    // packClaudeEvents collapses a single event onto `event`; normalize.
    const emitted = r?.events ?? (r?.event ? [r.event] : []);
    expect(emitted).toEqual([
      { type: 'tool-event', tool: 'tool_result', callId: 'read-1', phase: 'result', output: 'read ok' },
    ]);
    expect(state.toolNamesByCallId.has('read-1')).toBe(false);
  });

  it('does NOT publish screenshots the Orkas browser returned for inspection', () => {
    const state = { sawTextStreamEvent: false, toolNamesByCallId: new Map<string, string>() };
    mapClaudeEvent({
      type: 'assistant',
      message: { content: [{
        type: 'tool_use', id: 'shot-1', name: 'mcp__orkas__inner_browser', input: { operation: 'screenshot' },
      }] },
    }, 'sess', state);
    const r = mapClaudeEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'shot-1', content: [
        { type: 'text', text: '{"ok":true}' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ] }] },
    }, 'sess', state);
    const emitted = r?.events ?? (r?.event ? [r.event] : []);
    expect(emitted).toEqual([
      { type: 'tool-event', tool: 'tool_result', callId: 'shot-1', phase: 'result', output: '{"ok":true}' },
    ]);
  });

  it.each([
    ['mcp__orkas__inner_browser', true],
    ['orkas_inner_browser', true],
    ['inner_browser (orkas MCP Server)', true],
    ['Read', true],
    ['mcp__image__generate', false],
    ['mcp__orkas__orkas_run_skill', false],
    ['inner_browser_poster', false],
    [' INNER_BROWSER ', true],
    ['mcp__studio__inner_browser', false],
    ['inner_browser (studio MCP Server)', false],
    ['inner_browser-poster', false],
    [undefined, false],
  ])('classifies %s as an inspection tool: %s', (name, expected) => {
    expect(isInspectionToolName(name)).toBe(expected);
  });

  it('still publishes images from a non-read tool', () => {
    const state = { sawTextStreamEvent: false, toolNamesByCallId: new Map<string, string>() };
    mapClaudeEvent({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'gen-1', name: 'mcp__image__generate', input: {} }] },
    }, 'sess', state);
    const r = mapClaudeEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'gen-1', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } },
      ] }] },
    }, 'sess', state);
    const emitted = r?.events ?? (r?.event ? [r.event] : []);
    expect(emitted).toContainEqual({
      type: 'media-output',
      source: 'claude',
      callId: 'gen-1',
      items: [{ data: 'BBBB', mediaType: 'image/png' }],
    });
  });

  it('keeps every tool result in a multi-result user message', () => {
    const r = mapClaudeEvent({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'one' },
          { type: 'tool_result', tool_use_id: 't2', content: 'two' },
        ],
      },
    }, 'sess');

    expect(r?.events).toEqual([
      {
        type: 'tool-event',
        tool: 'tool_result',
        callId: 't1',
        phase: 'result',
        output: 'one',
      },
      {
        type: 'tool-event',
        tool: 'tool_result',
        callId: 't2',
        phase: 'result',
        output: 'two',
      },
    ]);
  });

  it('maps network retry and background task lifecycle records to visible statuses', () => {
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'api_retry',
      attempt: 2,
      max_retries: 5,
      retry_delay_ms: 1_500,
      error_status: 503,
      error: 'service unavailable',
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'retrying',
      attempt: 2,
      maxRetries: 5,
      retryDelayMs: 1_500,
      errorStatus: 503,
      error: 'service unavailable',
    });
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'task-1',
      subagent_type: 'Explore',
      summary: 'searching the repository',
      usage: { total_tokens: 20 },
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'background-running',
      taskId: 'task-1',
      taskType: 'Explore',
      message: 'searching the repository',
      usage: { total_tokens: 20 },
    });
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-1',
      status: 'completed',
      summary: 'repository search complete',
    }, 'sess')?.event).toMatchObject({
      type: 'status',
      status: 'background-completed',
      taskId: 'task-1',
    });
  });

  it('maps compaction and every background task terminal status', () => {
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'status',
      status: 'compacting',
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'compacting',
    });
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'compact_boundary',
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'compacted',
    });
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-2',
      task_type: 'shell',
      description: 'watching files',
      tool_use_id: 'watch-start',
    }, 'sess')?.event).toMatchObject({
      type: 'status',
      status: 'background-started',
      taskId: 'task-2',
      taskType: 'shell',
      message: 'watching files',
      toolUseId: 'watch-start',
    });
    expect(mapClaudeEvent({
      type: 'system', subtype: 'task_started', task_id: 'resumed',
    }, 'sess')?.event).not.toHaveProperty('toolUseId');
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-2',
      status: 'failed',
      summary: 'watcher failed',
    }, 'sess')?.event).toMatchObject({
      type: 'status',
      status: 'background-failed',
      message: 'watcher failed',
    });
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-2',
      status: 'stopped',
    }, 'sess')?.event).toMatchObject({
      type: 'status',
      status: 'background-stopped',
    });
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'task-2',
      patch: { status: 'killed', error: 'cancelled by parent' },
    }, 'sess')?.event).toMatchObject({
      type: 'status',
      status: 'background-stopped',
      message: 'cancelled by parent',
    });
  });

  it('maps hook lifecycle and top-level tool progress records', () => {
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'hook_started',
      hook_id: 'hook-1',
      hook_name: 'lint',
      hook_event: 'PostToolUse',
    }, 'sess')?.event).toEqual({
      type: 'tool-event',
      tool: 'hook:lint',
      callId: 'hook-1',
      phase: 'use',
      input: { event: 'PostToolUse' },
    });
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'hook_progress',
      hook_id: 'hook-1',
      hook_name: 'lint',
      output: 'checking files',
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'tool-progress',
      callId: 'hook-1',
      tool: 'hook:lint',
      message: 'checking files',
    });
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'hook_response',
      hook_id: 'hook-1',
      hook_name: 'lint',
      stdout: 'lint passed',
    }, 'sess')?.event).toEqual({
      type: 'tool-event',
      tool: 'hook:lint',
      callId: 'hook-1',
      phase: 'result',
      output: 'lint passed',
    });
    expect(mapClaudeEvent({
      type: 'tool_progress',
      tool_use_id: 'tool-1',
      tool_name: 'Bash',
      task_id: 'task-1',
      elapsed_time_seconds: 2.5,
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'tool-progress',
      callId: 'tool-1',
      tool: 'Bash',
      taskId: 'task-1',
      elapsedSeconds: 2.5,
    });
  });

  it('maps auth, blocking rate-limit, and local command output records', () => {
    expect(mapClaudeEvent({
      type: 'auth_status',
      isAuthenticating: true,
      output: ['opening browser'],
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'authenticating',
      message: 'opening browser',
    });
    expect(mapClaudeEvent({
      type: 'auth_status',
      error: 'authentication expired',
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'error',
      message: 'authentication expired',
    });
    expect(mapClaudeEvent({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: ' ReJeCtEd ',
        resetsAt: 12345,
        utilization: 0.9,
      },
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'rate-limit',
      rateLimitStatus: 'rejected',
      resetsAt: 12345,
      utilization: 0.9,
    });
    expect(mapClaudeEvent({
      type: 'system',
      subtype: 'local_command_output',
      content: 'command output\n',
    }, 'sess')?.event).toEqual({
      type: 'text-delta',
      text: 'command output\n',
    });
  });

  it.each([
    ['allowed', 'allowed'],
    ['early warning', 'allowed_warning'],
    ['unknown provider state', 'unexpected'],
    ['missing provider state', undefined],
  ])('keeps non-blocking rate-limit update: %s in the hidden usage stream', (_label, status) => {
    expect(mapClaudeEvent({
      type: 'rate_limit_event',
      rate_limit_info: {
        status,
        resetsAt: 12345,
        utilization: 0.9,
      },
    }, 'sess')?.event).toEqual({
      type: 'status',
      status: 'usage',
      rateLimitStatus: status || '',
      resetsAt: 12345,
      utilization: 0.9,
    });
  });

  it('marks result(success) as terminal completed with body', () => {
    const r = mapClaudeEvent({ type: 'result', subtype: 'success', result: 'final body' }, 'sess');
    expect(r?.terminal).toEqual({ status: 'completed', text: 'final body', error: undefined });
  });

  it('marks result(error_*) as terminal failed', () => {
    const r = mapClaudeEvent({ type: 'result', subtype: 'error_max_turns', error: 'too many turns' }, 'sess');
    expect(r?.terminal).toEqual({ status: 'failed', text: '', error: 'too many turns' });
  });

  it.each([
    { errors: undefined, error: undefined, expected: 'API connection failed' },
    { errors: [], error: undefined, expected: 'API connection failed' },
    { errors: ['Retries exhausted'], error: undefined, expected: 'Retries exhausted' },
    { errors: [], error: 'Provider unavailable', expected: 'Provider unavailable' },
  ])('honors an error result even when its subtype is success: $expected', ({ errors, error, expected }) => {
    const r = mapClaudeEvent({
      type: 'result', subtype: 'success', is_error: true,
      result: 'API connection failed', errors, error,
    }, 'sess');
    expect(r?.event).toMatchObject({ type: 'status', status: 'error' });
    expect(r?.terminal).toMatchObject({ status: 'failed', error: expected, text: 'API connection failed' });
  });

  it('does not infer failure from ordinary result text', () => {
    const r = mapClaudeEvent({
      type: 'result', subtype: 'success', is_error: false,
      result: 'Documented the API Error example.',
    }, 'sess');
    expect(r?.terminal).toMatchObject({ status: 'completed', error: undefined });
  });

  it('joins result errors arrays emitted by newer Claude versions', () => {
    const r = mapClaudeEvent({
      type: 'result',
      subtype: 'error_during_execution',
      errors: ['network failed', 'retry limit reached'],
    }, 'sess');
    expect(r?.terminal).toMatchObject({
      status: 'failed',
      error: 'network failed\nretry limit reached',
    });
  });

  it('returns undefined for unknown / null records', () => {
    expect(mapClaudeEvent(null, undefined)).toBeUndefined();
    expect(mapClaudeEvent({ type: 'unknown' }, undefined)).toBeUndefined();
    expect(mapClaudeEvent({ type: 'assistant', message: { content: [] } }, undefined)).toBeUndefined();
  });

  it('emits log event for {type:"log"} records (verbose mode)', () => {
    const r = mapClaudeEvent({ type: 'log', log: { level: 'warn', message: 'mcp slow' } }, 'sess');
    expect(r?.event).toMatchObject({
      type: 'log',
      level: 'warn',
      message: 'mcp slow',
      source: 'claude',
    });
  });

  it('folds an unknown log level to info', () => {
    const r = mapClaudeEvent({ type: 'log', log: { level: 'banana', message: 'huh' } }, 'sess');
    expect(r?.event).toMatchObject({ type: 'log', level: 'info', message: 'huh' });
  });

  it('drops log records with no message body', () => {
    const r = mapClaudeEvent({ type: 'log', log: { level: 'info' } }, 'sess');
    expect(r).toBeUndefined();
  });

  it('attaches usage to BOTH the terminal record AND the status event so the rail can render tokens', () => {
    const r = mapClaudeEvent({
      type: 'result',
      subtype: 'success',
      result: 'final',
      usage: {
        input_tokens: 1234,
        output_tokens: 567,
        cache_read_input_tokens: 800,
        cache_creation_input_tokens: 12,
      },
      message: { model: 'claude-opus-4-7' },
    }, 'sess');
    const expected = {
      input: 1234,
      output: 567,
      cacheRead: 800,
      cacheCreate: 12,
      model: 'claude-opus-4-7',
    };
    expect(r?.terminal?.usage).toEqual(expected);
    // Status event also carries usage so the rail renders
    // "● result · in=1234 out=567 cache=800" — without this the
    // last row is a bare `● result` with no token signal.
    expect((r?.event as any)?.usage).toEqual(expected);
  });

  it('omits usage from the status event when result has no usage block', () => {
    const r = mapClaudeEvent({ type: 'result', subtype: 'success', result: 'final' }, 'sess');
    expect((r?.event as any)?.usage).toBeUndefined();
  });

  it('omits terminal.usage when the result record carries no usage block (older claude)', () => {
    const r = mapClaudeEvent({ type: 'result', subtype: 'success', result: 'final' }, 'sess');
    expect(r?.terminal?.usage).toBeUndefined();
  });

  it('extractClaudeUsage tolerates partial usage records (only some keys present)', () => {
    const u = extractClaudeUsage({ usage: { input_tokens: 10 } });
    expect(u).toEqual({ input: 10 });
  });

  it('extractClaudeUsage returns undefined when nothing recognizable is present', () => {
    expect(extractClaudeUsage({})).toBeUndefined();
    expect(extractClaudeUsage({ usage: { foo: 'bar' } })).toBeUndefined();
  });

  it('extractClaudeUsage pulls cost from total_cost_usd', () => {
    const u = extractClaudeUsage({
      usage: { input_tokens: 1, output_tokens: 2 },
      total_cost_usd: 0.0234,
    });
    expect(u).toMatchObject({ input: 1, output: 2, cost: 0.0234 });
  });

  it('extractClaudeUsage still returns a record when only cost is present (no token block)', () => {
    // Defensive: future claude versions might drop the usage block when
    // the user opted out of token reporting; cost alone is still useful.
    const u = extractClaudeUsage({ total_cost_usd: 0.5 });
    expect(u).toEqual({ cost: 0.5 });
  });

  it('returns undefined for control_request (handled out-of-band by backend)', () => {
    // The mapper is a pure translator; the stdin write-back for
    // control_request lives in claude.ts so the mapper stays
    // side-effect-free. The backend short-circuits before calling
    // mapClaudeEvent for this type, so it MUST NOT also produce an
    // event here — that would double-emit or hide a bug if the
    // short-circuit ever regresses.
    const r = mapClaudeEvent({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
    }, 'sess');
    expect(r).toBeUndefined();
  });
});

describe('local_agents/backends/claude › Orkas permissions', () => {
  it('inherits Claude Code permissions when the Agent has no override', () => {
    const args = buildClaudeArgs({});
    expect(args).not.toContain('--permission-mode');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--include-hook-events');
    expect(args.slice(args.indexOf('--permission-prompt-tool'), args.indexOf('--permission-prompt-tool') + 2)).toEqual(['--permission-prompt-tool', 'stdio']);
    expect(args).not.toContain('--model');
  });

  it('maps explicit approval and full-access policies to Claude flags', () => {
    expect(buildClaudeArgs({ permissionPolicy: 'ask' })).toEqual(expect.arrayContaining([
      '--permission-mode', 'default',
      '--permission-prompt-tool', 'stdio',
    ]));
    expect(buildClaudeArgs({ permissionPolicy: 'full_access' })).toEqual(expect.arrayContaining([
      '--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions',
    ]));
  });

  it('applies explicit per-Agent model and effort overrides', () => {
    const args = buildClaudeArgs({ modelOverride: 'opus', thinkingLevel: 'high', cliFlags: ['--effort'] });
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4)).toEqual([
      '--model', 'opus', '--effort', 'high',
    ]);
  });

  // Request shapes captured 2026-11-28 from real Claude Code 2.1.332 and 2.0.0.
  it.each([
    {
      label: '2.1 request with the configured server name',
      request: { tool_name: 'mcp__orkas__orkas_list_skills', mcp_server: { name: 'orkas', source: 'dynamic' }, display_name: 'Orkas List Skills' },
      server: 'orkas', tool: 'orkas_list_skills',
    },
    { label: '2.0.0 request with only the tool name', request: { tool_name: 'mcp__orkas__inner_browser' }, server: 'orkas', tool: 'inner_browser' },
    { label: 'server name normalized in the tool name', request: { tool_name: 'mcp__My_Files__read_file', mcp_server: { name: 'My Files' } }, server: 'My Files', tool: 'read_file' },
    { label: 'double underscore inside the configured name', request: { tool_name: 'mcp__a__b__run', mcp_server: { name: 'a__b' } }, server: 'a__b', tool: 'run' },
    { label: 'tool name with its own underscores', request: { tool_name: 'mcp__github__create__issue' }, server: 'github', tool: 'create__issue' },
  ])('identifies the MCP call in a $label', ({ request, server, tool }) => {
    const input = { operation: 'observe' };
    expect(claudeMcpPermissionCall(request, input)).toEqual({ mcpCall: { server, tool, input } });
  });

  it.each([
    { tool_name: 'Bash' },
    { tool_name: 'WebFetch', mcp_server: { name: 'orkas' } },
    { tool_name: 'mcp__orkas' },
    { tool_name: 'mcp____tool' },
    { tool_name: 'mcp__orkas__' },
    { tool_name: 42 },
    {},
  ])('leaves a non-MCP or incomplete name %o undescribed', (request) => {
    expect(claudeMcpPermissionCall(request as any, {})).toEqual({});
  });

  it('adds optional hook events only when the selected binary advertises them', () => {
    expect(buildClaudeArgs({ cliFlags: ['--include-hook-events'] })).toContain('--include-hook-events');
    expect(buildClaudeArgs({ cliFlags: ['--effort'] })).not.toContain('--include-hook-events');
    expect(buildClaudeArgs({ thinkingLevel: 'high', cliFlags: [] })).not.toContain('--effort');
  });
});
