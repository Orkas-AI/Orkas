import { describe, it, expect } from 'vitest';
import {
  CodexAgentMessageAccumulator,
  buildCodexThreadPermissionOverrides,
  buildCodexTurnPermissionOverrides,
  buildCodexTurnRuntimeOverrides,
  extractCodexDiffFiles,
  extractThreadId,
  extractCodexUsage,
  mapCodexItemToolEvent,
  selectCodexTurnPrompt,
} from '../../../../src/main/features/local_agents/backends/codex';

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6nKsAAAAASUVORK5CYII=';

describe('local_agents/backends/codex › phased agent messages', () => {
  it('preserves every asynchronous question and option provided by the native protocol', () => {
    const messages = new CodexAgentMessageAccumulator();
    const questions = Array.from({ length: 4 }, (_, i) => ({ title: `Choice ${i + 1}?`, options: Array.from({ length: 13 }, (_, n) => `Option ${n + 1}`) }));
    expect(messages.completedAsyncMessage({ id: 'many', type: 'agentMessage', delivery: 'async', questions })?.questions).toEqual(questions);
  });
  it.each(['completed-only', 'streamed', 'late-metadata'])('keeps an %s async question out of the final result and delivers it once', shape => {
    const messages = new CodexAgentMessageAccumulator();
    const item = { id: 'ask-1', type: 'agentMessage', phase: 'final_answer', delivery: 'async', text: 'Which folder?', questions: [{ title: 'Which folder?', options: ['Current', 'All'] }] };
    if (shape === 'streamed') {
      messages.rememberItem(item);
      expect(messages.appendDelta({ itemId: item.id, delta: item.text })).toBeNull();
    } else if (shape === 'late-metadata') {
      messages.appendDelta({ itemId: item.id, phase: 'final_answer', delta: item.text });
    }
    expect(messages.completedAsyncMessage(item)).toEqual({ type: 'async-message', itemId: item.id, text: item.text, questions: item.questions });
    expect(messages.appendCompletedFallback(item)).toBeNull();
    expect(messages.completedAsyncMessage(item)).toBeNull();
    expect(messages.hasText()).toBe(false);
    messages.appendCompletedFallback({ id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Finished.' });
    expect(messages.output()).toBe('Finished.');
    expect(messages.completedAsyncMessage({ ...item, id: 'lookalike', delivery: null })).toBeNull();
  });

  it('maps item phases onto deltas and resolves only the final answer', () => {
    const messages = new CodexAgentMessageAccumulator();
    messages.rememberItem({ id: 'comment-1', type: 'agentMessage', phase: 'commentary' });
    expect(messages.appendDelta({ itemId: 'comment-1', delta: 'Checking files…' })).toEqual({
      itemId: 'comment-1',
      phase: 'commentary',
      text: 'Checking files…',
    });

    messages.rememberItem({ id: 'final-1', type: 'agentMessage', phase: 'final_answer' });
    expect(messages.appendDelta({ itemId: 'final-1', delta: 'Fixed.' })).toEqual({
      itemId: 'final-1',
      phase: 'final_answer',
      text: 'Fixed.',
    });
    expect(messages.output()).toBe('Fixed.');
  });

  it('emits only a missing completion suffix and keeps its phase', () => {
    const messages = new CodexAgentMessageAccumulator();
    messages.rememberItem({ id: 'final-1', type: 'agentMessage', phase: 'final_answer' });
    messages.appendDelta({ itemId: 'final-1', delta: 'Final ' });

    expect(messages.appendCompletedFallback({
      id: 'final-1', type: 'agentMessage', phase: 'final_answer', text: 'Final answer',
    })).toEqual({ itemId: 'final-1', phase: 'final_answer', text: 'answer' });
    expect(messages.output()).toBe('Final answer');
  });

  it.each(['suffix', 'fully streamed', 'late delta'] as const)(
    'keeps the entire answer when its phase arrives late (%s) without replaying text',
    shape => {
      const messages = new CodexAgentMessageAccumulator();
      messages.appendCompletedFallback({ type: 'agentMessage', id: 'work', phase: 'commentary', text: 'Checking…' });
      const first = messages.appendDelta({ itemId: 'answer', delta: '不' });
      expect(first?.text).toBe('不');
      const next = shape === 'suffix' ? null : messages.appendDelta({
        itemId: 'answer', delta: '建议上线。', ...(shape === 'late delta' ? { phase: 'final_answer' } : {}),
      });
      const item = { id: 'answer', type: 'agentMessage', text: '不建议上线。',
        ...(shape === 'late delta' ? {} : { phase: 'final_answer' }) };
      const rest = messages.appendCompletedFallback(item);
      expect(messages.appendCompletedFallback(item)).toBeNull();
      expect([first, next, rest].map(chunk => chunk?.text).join('')).toBe('不建议上线。');
      expect(messages.output()).toBe('不建议上线。');
    },
  );

  it('preserves stream order across interleaved items even when completion order differs', () => {
    const messages = new CodexAgentMessageAccumulator();
    messages.appendDelta({ itemId: 'a', delta: 'one ' });
    messages.appendDelta({ itemId: 'note', delta: 'checking' });
    messages.appendDelta({ itemId: 'b', delta: 'two ' });
    messages.appendDelta({ itemId: 'a', delta: 'three' });
    messages.appendCompletedFallback({ id: 'b', type: 'agentMessage', phase: 'final_answer', text: 'two ' });
    messages.appendCompletedFallback({ id: 'note', type: 'agentMessage', phase: 'commentary', text: 'checking' });
    messages.appendCompletedFallback({ id: 'a', type: 'agentMessage', phase: 'final_answer', text: 'one three' });
    expect(messages.output()).toBe('one two three');
  });

  it('preserves legacy unphased and commentary-only output', () => {
    const legacy = new CodexAgentMessageAccumulator();
    legacy.appendDelta({ delta: 'legacy body' });
    expect(legacy.output()).toBe('legacy body');

    const commentaryOnly = new CodexAgentMessageAccumulator();
    commentaryOnly.rememberItem({ id: 'comment-1', type: 'agentMessage', phase: 'commentary' });
    commentaryOnly.appendDelta({ itemId: 'comment-1', delta: 'partial work' });
    expect(commentaryOnly.output()).toBe('partial work');
  });
});

describe('local_agents/backends/codex › structured work items', () => {
  it('maps MCP and background-agent items onto visible tool lifecycle events', () => {
    expect(mapCodexItemToolEvent({
      id: 'mcp-1',
      type: 'mcpToolCall',
      server: 'browser',
      tool: 'navigate',
      arguments: { url: 'https://example.com' },
    }, 'use')).toEqual({
      type: 'tool-event',
      tool: 'browser.navigate',
      callId: 'mcp-1',
      phase: 'use',
      input: { url: 'https://example.com' },
    });
    expect(mapCodexItemToolEvent({
      id: 'agent-1',
      type: 'subAgentActivity',
      kind: 'completed',
    }, 'result')).toEqual({
      type: 'tool-event',
      tool: 'background_agent',
      callId: 'agent-1',
      phase: 'result',
      output: 'completed',
    });
  });

  it.each([
    { type: 'mcpToolCall', error: { message: 'denied' } },
    { type: 'mcpToolCall', status: 'completed', result: { isError: true } },
    { type: 'dynamicToolCall', success: false },
    { type: 'imageGeneration', status: 'failed' },
  ])('preserves structured $type failures only on the terminal receipt', item => {
    expect(mapCodexItemToolEvent(item, 'use')).not.toHaveProperty('isError');
    expect(mapCodexItemToolEvent(item, 'result')).toMatchObject({ phase: 'result', isError: true });
  });

  it('does not remap text and command items handled by dedicated paths', () => {
    expect(mapCodexItemToolEvent({ type: 'agentMessage' }, 'use')).toBeNull();
    expect(mapCodexItemToolEvent({ type: 'commandExecution' }, 'result')).toBeNull();
  });

  it.each([
    {
      name: 'dynamic tool',
      raw: {
        id: 'dynamic-1',
        type: 'dynamicToolCall',
        namespace: 'design',
        tool: 'render',
        arguments: { page: 2 },
        contentItems: [{ type: 'text', text: 'rendered' }],
      },
      tool: 'design.render',
      input: { page: 2 },
      output: [{ type: 'text', text: 'rendered' }],
    },
    {
      name: 'collaboration tool',
      raw: {
        id: 'collab-1',
        type: 'collabAgentToolCall',
        tool: 'spawn_agent',
        receiverThreadIds: ['thread-a', 'thread-b'],
        prompt: 'inspect the parser',
        agentsStates: { 'thread-a': 'completed' },
      },
      tool: 'collaboration:spawn_agent',
      input: { receiverCount: 2, prompt: 'inspect the parser' },
      output: { 'thread-a': 'completed' },
    },
    {
      name: 'web search',
      raw: {
        id: 'search-1',
        type: 'webSearch',
        query: 'protocol docs',
        results: [{ title: 'Docs' }],
      },
      tool: 'web_search',
      input: { query: 'protocol docs' },
      output: [{ title: 'Docs' }],
    },
    {
      name: 'image view',
      raw: {
        id: 'image-1',
        type: 'imageView',
        path: '/tmp/screenshot.png',
        status: 'completed',
      },
      tool: 'view_image',
      input: { path: '/tmp/screenshot.png' },
      output: 'completed',
    },
    {
      name: 'image generation',
      raw: {
        id: 'generation-1',
        type: 'imageGeneration',
        prompt: 'a blue square',
        // Real Codex app-server completion payload: raw image bytes encoded
        // as Base64, not a filesystem path owned by Orkas.
        result: PNG_1X1_BASE64,
      },
      tool: 'image_generation',
      input: { prompt: 'a blue square' },
      output: PNG_1X1_BASE64,
    },
    {
      name: 'background wait',
      raw: {
        id: 'sleep-1',
        type: 'sleep',
        durationMs: 250,
        status: 'completed',
      },
      tool: 'background_wait',
      input: { durationMs: 250 },
      output: 'completed',
    },
    {
      name: 'context compaction',
      raw: {
        id: 'compact-1',
        type: 'contextCompaction',
        status: 'completed',
      },
      tool: 'context_compaction',
      input: {},
      output: 'completed',
    },
  ])('maps $name start and completion payloads', ({ raw, tool, input, output }) => {
    expect(mapCodexItemToolEvent(raw, 'use')).toEqual({
      type: 'tool-event',
      tool,
      callId: raw.id,
      phase: 'use',
      input,
    });
    expect(mapCodexItemToolEvent(raw, 'result')).toEqual({
      type: 'tool-event',
      tool,
      callId: raw.id,
      phase: 'result',
      output,
    });
  });
});

describe('local_agents/backends/codex › extractThreadId', () => {
  it('returns top-level threadId when present', () => {
    expect(extractThreadId({ threadId: 'th-1', other: 1 })).toBe('th-1');
  });

  it('falls back to nested .thread.id', () => {
    expect(extractThreadId({ thread: { id: 'th-2' } })).toBe('th-2');
  });

  it('returns undefined for missing / malformed input', () => {
    expect(extractThreadId(null)).toBeUndefined();
    expect(extractThreadId(undefined)).toBeUndefined();
    expect(extractThreadId({})).toBeUndefined();
    expect(extractThreadId({ threadId: '' })).toBeUndefined();
    expect(extractThreadId({ threadId: 42 as any })).toBeUndefined();
    expect(extractThreadId({ thread: { id: 0 as any } })).toBeUndefined();
  });

  it('prefers top-level over nested when both present', () => {
    expect(extractThreadId({ threadId: 'top', thread: { id: 'nested' } })).toBe('top');
  });
});

describe('local_agents/backends/codex › extractCodexUsage', () => {
  it('uses the last v2 snapshot only when totals are unavailable and keeps unknown usage distinct from zero', () => {
    const last = { inputTokens: 9, outputTokens: 2 };
    expect(extractCodexUsage({ tokenUsage: { total: { inputTokens: 0, outputTokens: 0 }, last } }))
      .toEqual({ input: 0, output: 0 });
    expect(extractCodexUsage({ tokenUsage: { total: null, last } })).toEqual({ input: 9, output: 2 });
    expect(extractCodexUsage({ tokenUsage: { total: { inputTokens: '9' }, modelContextWindow: 128000 } }))
      .toBeUndefined();
  });

  it('pulls usage from a flat snake_case params block', () => {
    const u = extractCodexUsage({
      threadId: 't1',
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 30,
    });
    expect(u).toEqual({ input: 100, output: 50, cacheRead: 30 });
  });

  it('pulls usage from camelCase variants codex sometimes emits', () => {
    const u = extractCodexUsage({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 12,
      model: 'gpt-5',
    });
    expect(u).toEqual({
      input: 100, output: 50, cacheRead: 30, cacheCreate: 12, model: 'gpt-5',
    });
  });

  it('reads from params.info.totalTokenUsage nested shape', () => {
    const u = extractCodexUsage({
      info: {
        model: 'gpt-5',
        totalTokenUsage: {
          input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3,
        },
      },
    });
    expect(u).toMatchObject({ input: 1, output: 2, cacheRead: 3, model: 'gpt-5' });
  });

  it('falls back to lastTokenUsage when totalTokenUsage is absent', () => {
    const u = extractCodexUsage({
      info: { lastTokenUsage: { input_tokens: 9, output_tokens: 8 } },
    });
    expect(u).toMatchObject({ input: 9, output: 8 });
  });

  it('returns undefined when no recognizable numeric fields are present', () => {
    expect(extractCodexUsage({})).toBeUndefined();
    expect(extractCodexUsage({ usage: { unknownKey: 'foo' } })).toBeUndefined();
    expect(extractCodexUsage(null)).toBeUndefined();
  });
});

describe('local_agents/backends/codex › Orkas permissions', () => {
  it('leaves Codex permission selection to its CLI defaults when the Agent has no override', () => {
    expect(buildCodexThreadPermissionOverrides()).toEqual({});
    expect(buildCodexTurnPermissionOverrides('/tmp/project')).toEqual({ cwd: '/tmp/project' });
  });

  it('maps approval mode to the Orkas-reviewed workspace profile', () => {
    expect(buildCodexThreadPermissionOverrides('ask')).toEqual({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      permissions: ':workspace',
    });
    expect(buildCodexTurnPermissionOverrides('/tmp/project', 'ask')).toEqual({
      cwd: '/tmp/project',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      permissions: ':workspace',
    });
  });

  it('maps Orkas trusted mode to the full-access profile', () => {
    expect(buildCodexThreadPermissionOverrides('full_access')).toEqual({
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      permissions: ':danger-full-access',
    });
    expect(buildCodexTurnPermissionOverrides('/tmp/project', 'full_access')).toEqual({
      cwd: '/tmp/project',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      permissions: ':danger-full-access',
    });
  });

  it('sends only explicit model and effort overrides', () => {
    expect(buildCodexTurnRuntimeOverrides({})).toEqual({});
    expect(buildCodexTurnRuntimeOverrides({
      modelOverride: 'gpt-5.4',
      thinkingLevel: 'high',
    })).toEqual({ model: 'gpt-5.4', effort: 'high' });
  });
});

describe('local_agents/backends/codex › resume recovery prompt', () => {
  const input = {
    prompt: 'current task only',
    resumeSessionId: 'thread-old',
    resumeFallbackPrompt: 'bounded recovery\n\ncurrent task only',
  };

  it('keeps the current-turn delta when native resume succeeds', () => {
    expect(selectCodexTurnPrompt(input, true)).toBe('current task only');
  });

  it('uses bounded recovery when native resume falls back to a fresh thread', () => {
    expect(selectCodexTurnPrompt(input, false)).toBe('bounded recovery\n\ncurrent task only');
  });

  it('does not add recovery to an intentionally fresh run', () => {
    expect(selectCodexTurnPrompt({
      prompt: 'fresh task',
      resumeFallbackPrompt: 'unused recovery',
    }, false)).toBe('fresh task');
  });
});

describe('local_agents/backends/codex › extractCodexDiffFiles', () => {
  it('decodes Git-quoted UTF-8 destinations, including binary files and mixed quoting', () => {
    const files = extractCodexDiffFiles([
      String.raw`diff --git "a/\346\212\245\345\221\212.md" "b/\346\212\245\345\221\212.md"`,
      '--- /dev/null',
      String.raw`+++ "b/\346\212\245\345\221\212.md"`,
      '@@ -0,0 +1 @@',
      '+ok',
      String.raw`diff --git a/old image.png "b/\345\233\276 1.png"`,
      'Binary files differ',
      String.raw`diff --git "a/\345\233\276.png" b/new image.png`,
      'Binary files differ',
      String.raw`diff --git "a/x\"y.txt" "b/x\"y.txt"`,
      String.raw`+++ "b/x\"y.txt"`,
    ].join('\n'));
    expect(files).toEqual(['报告.md', '图 1.png', 'new image.png', 'x"y.txt']);
  });

  it('keeps header look-alikes in added lines out of file selection across hunks', () => {
    expect(extractCodexDiffFiles([
      'diff --git a/new.md b/new.md',
      '--- a/new.md',
      '+++ b/new.md',
      '@@ -0,0 +1 @@',
      '+++ b/old.md',
      'diff --git a/keep.md b/keep.md',
      '--- a/keep.md',
      '+++ b/keep.md',
      '@@ -0,0 +1 @@',
      '+++ /dev/null',
      'diff --git a/end.md b/end.md',
      '--- a/end.md',
      '+++ b/end.md',
    ].join('\r\n'))).toEqual(['new.md', 'keep.md', 'end.md']);
  });

  it('skips malformed quoted paths and quoted deletions without losing the next file', () => {
    expect(extractCodexDiffFiles([
      String.raw`diff --git "a/\345\233\276.png" "b/\345\233\276.png"`,
      'deleted file mode 100644',
      String.raw`diff --git a/old "b/\377.txt"`,
      String.raw`+++ "b/bad\q.txt"`,
      'diff --git a/final.md b/final.md',
    ].join('\n'))).toEqual(['final.md']);
  });

  it('extracts changed files from a unified git diff', () => {
    const files = extractCodexDiffFiles([
      'diff --git a/app/index.html b/app/index.html',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/app/index.html',
      '@@ -0,0 +1 @@',
      '+<html></html>',
      'diff --git a/app/script.js b/app/script.js',
      'index 1111111..2222222 100644',
      '--- a/app/script.js',
      '+++ b/app/script.js',
    ].join('\n'));
    expect(files).toEqual(['app/index.html', 'app/script.js']);
  });

  it('ignores empty or /dev/null paths', () => {
    expect(extractCodexDiffFiles('--- /dev/null\n+++ /dev/null')).toEqual([]);
  });

  it('does not treat deleted files as produced files', () => {
    const files = extractCodexDiffFiles([
      'diff --git a/old.txt b/old.txt',
      'deleted file mode 100644',
      '--- a/old.txt',
      '+++ /dev/null',
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.txt',
    ].join('\n'));
    expect(files).toEqual(['new.txt']);
  });
});
