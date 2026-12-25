import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const pcSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
const pcStyle = fs.readFileSync(path.join(__dirname, '../../src/renderer/style.css'), 'utf8');

function extractFunction(source: string, name: string): string {
  const marker = `function ${name}`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`missing ${name}`);
  const braceStart = source.indexOf('{', start);
  if (braceStart < 0) throw new Error(`missing body for ${name}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function loadQuoteRuntime(source = pcSource, extraFunctions: string[] = []) {
  const functionNames = [
    '_quoteIdentity',
    '_addQuote',
    '_removeQuoteAt',
    '_getQuotes',
    '_referenceSnapshotsForQuotes',
    '_quoteSendSelection',
    '_clearQuotes',
    '_isTodoQuote',
    ...extraFunctions,
  ];
  const context: any = {
    currentCid: 'conversation-a',
    Map,
    JSON,
    String,
    Number,
    Array,
    t: (key: string) => key === 'chat.quote_files_label' ? 'Attached files:' : key,
  };
  vm.createContext(context);
  vm.runInContext(`
    const _quotesByCid = new Map();
    const _CHAT_TODO_CARD_LIMIT = 10;
    function _renderQuotePreview() {}
    function _conversationTitleForCid(cid) { return "Title for " + cid; }
    ${functionNames.map((name) => extractFunction(source, name)).join('\n')}
  `, context);
  return context;
}

function loadQuoteAttributionRuntime() {
  const context: any = {
    String,
    t: (key: string, values: Record<string, string>) => {
      if (key === 'chat.quote_from') return `Quoted from ${values.name}`;
      if (key === 'chat.reference_from_task') return `Quoted from ${values.title} @${values.name}`;
      return key;
    },
  };
  vm.createContext(context);
  vm.runInContext(`
    function _referenceDisplayName(ref) { return ref.fromName || 'Unknown'; }
    function _conversationTitleForCid(cid) { return 'Title for ' + cid; }
    ${extractFunction(pcSource, '_quotePreviewAttribution')}
  `, context);
  return context;
}

function loadMessageReferenceRuntime() {
  const context: any = {
    String,
    Array,
    Math,
    escapeHtml: (value: unknown) => String(value),
    _chatFileIconHtml: () => '',
    _referenceDisplayName: (ref: any) => ref.from_name || 'Unknown',
    _renderMessageMarkdown: (text: string) => text,
    _conversationTitleForCid: (cid: string) => `Title for ${cid}`,
    t: (key: string, values: Record<string, string>) => {
      if (key === 'chat.quote_from') return `Quoted from @${values.name}:`;
      if (key === 'chat.reference_from_task') return `Quoted from ${values.title} @${values.name}`;
      if (key === 'chat.reference_unknown_task') return 'Unknown task';
      return key;
    },
  };
  vm.createContext(context);
  vm.runInContext(`
    ${extractFunction(pcSource, '_quotePreviewAttribution')}
    ${extractFunction(pcSource, '_renderForwardedReferenceBody')}
    ${extractFunction(pcSource, '_renderForwardedQuote')}
    ${extractFunction(pcSource, '_renderMessageReferencesHtml')}
  `, context);
  return context;
}

describe('conversation multi-message quote', () => {
  it('gives direct quotes priority before expanding nested references within the send limit', () => {
    const context = loadQuoteRuntime();
    const references = Array.from({ length: 20 }, (_, index) => ({ source_cid: 'history', source_msg_id: `h${index}` }));
    const quotes = [
      { sourceCid: 'task', msgId: 'first', references: [{ source_cid: 'task', source_msg_id: 'second' }, ...references] },
      { sourceCid: 'task', msgId: 'second' },
    ];
    const snapshots = context._referenceSnapshotsForQuotes(quotes);
    expect(snapshots).toHaveLength(20);
    expect(snapshots[0].source_msg_id).toBe('first');
    expect(snapshots[19].source_msg_id).toBe('second');
    expect(snapshots.filter((item: any) => item.source_msg_id === 'second')).toHaveLength(1);
  });

  it('keeps excess references and forwarded to-dos out of the current send', () => {
    const context = loadQuoteRuntime();
    const messages = Array.from({ length: 22 }, (_, index) => ({ sourceCid: 'source', msgId: `m${index}` }));
    const todos = Array.from({ length: 11 }, (_, index) => ({
      kind: 'todo', todo: { task_id: `t${index}` },
    }));
    const selection = context._quoteSendSelection([...messages, ...todos]);
    expect(selection.references.map((ref: { source_msg_id: string }) => ref.source_msg_id))
      .toEqual(messages.slice(0, 20).map(message => message.msgId));
    expect(selection.sent).toEqual([...messages.slice(0, 20), ...todos.slice(0, 10)]);
    expect(selection.unsent).toEqual([...messages.slice(20), ...todos.slice(10)]);
  });

  it('appends distinct messages in selection order and dedupes the same message id', () => {
    const context = loadQuoteRuntime();
    vm.runInContext(`
      __first = _addQuote('conversation-a', { msgId: 'm1', fromActor: 'writer', text: 'First', produced: [] });
      __duplicate = _addQuote('conversation-a', { msgId: 'm1', fromActor: 'writer', text: 'Changed', produced: [] });
      __second = _addQuote('conversation-a', { msgId: 'm2', fromActor: 'reviewer', text: 'Second', produced: [] });
      __quotes = _getQuotes('conversation-a').map((quote) => ({ msgId: quote.msgId, text: quote.text }));
    `, context);

    expect(context.__first).toBe(true);
    expect(context.__duplicate).toBe(false);
    expect(context.__second).toBe(true);
    expect(context.__quotes).toEqual([
      { msgId: 'm1', text: 'First' },
      { msgId: 'm2', text: 'Second' },
    ]);
  });

  it('removes one quote without clearing the others and keeps conversations isolated', () => {
    const context = loadQuoteRuntime();
    vm.runInContext(`
      _addQuote('conversation-a', { msgId: 'm1', text: 'First' });
      _addQuote('conversation-a', { msgId: 'm2', text: 'Second' });
      _addQuote('conversation-b', { msgId: 'm3', text: 'Other conversation' });
      _removeQuoteAt('conversation-a', 0);
      __a = _getQuotes('conversation-a').map((quote) => quote.msgId);
      __b = _getQuotes('conversation-b').map((quote) => quote.msgId);
    `, context);

    expect(context.__a).toEqual(['m2']);
    expect(context.__b).toEqual(['m3']);
  });

  it('sends every quote as a structured reference in selection order', () => {
    const context = loadQuoteRuntime();
    const nested = {
      source_cid: 'conversation-z', source_title: 'Earlier task', source_msg_id: 'm0',
      from_actor: 'user', source_ts: '', text: 'Nested',
    };
    vm.runInContext(`
      _addQuote('conversation-a', { msgId: 'm1', fromActor: 'writer', text: 'First line\\nmentions @writer', produced: [] });
      _addQuote('conversation-a', {
        msgId: 'm2', fromActor: 'reviewer', fromName: 'Reviewer', ts: '2026-12-16T08:00:00Z',
        text: 'Second', produced: ['/tmp/report.md'], references: [__nested, __nested],
      });
      __references = _referenceSnapshotsForQuotes(_getQuotes('conversation-a'));
    `, Object.assign(context, { __nested: nested }));

    expect(context.__references).toEqual([
      {
        source_cid: 'conversation-a', source_title: 'Title for conversation-a', source_msg_id: 'm1',
        from_actor: 'writer', source_ts: '', text: 'First line\nmentions @writer',
      },
      {
        source_cid: 'conversation-a', source_title: 'Title for conversation-a', source_msg_id: 'm2',
        from_actor: 'reviewer', from_name: 'Reviewer', source_ts: '2026-12-16T08:00:00Z', text: 'Second',
        produced: ['/tmp/report.md'],
      },
      nested,
    ]);
  });

  it('shows a task title only when the quote comes from another task', () => {
    const context = loadQuoteAttributionRuntime();
    vm.runInContext(`
      __sameTask = _quotePreviewAttribution({
        sourceCid: 'conversation-a',
        sourceTitle: 'Current task',
        fromName: 'User',
      }, 'conversation-a');
      __crossTask = _quotePreviewAttribution({
        sourceCid: 'conversation-a',
        sourceTitle: 'Source task',
        fromName: 'User',
      }, 'conversation-b');
      __legacySameTask = _quotePreviewAttribution({ fromName: 'User' }, 'conversation-a');
    `, context);

    expect(context.__sameTask).toBe('Quoted from User');
    expect(context.__crossTask).toBe('Quoted from Source task @User');
    expect(context.__legacySameTask).toBe('Quoted from User');
  });

  it('keeps the desktop multi-quote state and layout contract', () => {
    expect(pcSource).toContain('const _quotesByCid = new Map()');
    expect(pcSource).toContain('function _addQuote(cid, payload)');
    expect(pcSource).toContain('function _removeQuoteAt(cid, index)');
    expect(pcSource).not.toContain('function applyQuotePrefix');
    expect(pcSource).not.toContain('const _quoteByCid = new Map()');
    expect(pcStyle).toContain('.chat-quote-preview .chat-quote-item');
    expect(pcStyle).toContain('max-height: min(280px, 34vh);');
    expect(pcStyle).toContain('overflow-y: auto;');
  });
});

describe('forwarded to-do cards in the composer', () => {
  const todo = (taskId: string, extra: Record<string, unknown> = {}) => ({
    project_id: 'p_one', task_id: taskId, content: 'Review the delivery', status: 'todo', ...extra,
  });

  it('keeps one card per to-do beside message quotes and sends them apart', () => {
    const context = loadQuoteRuntime(pcSource, ['_todoCardsForQuotes', '_quotesDefaultPrompt']);
    expect(context._addQuote('conversation-a', { kind: 'todo', todo: todo('t_aaaaaaaaaaaa') })).toBe(true);
    expect(context._addQuote('conversation-a', { kind: 'todo', todo: todo('t_aaaaaaaaaaaa', { content: 'Edited' }) })).toBe(false);
    // The same id in another scope is another to-do.
    expect(context._addQuote('conversation-a', { kind: 'todo', todo: todo('t_aaaaaaaaaaaa', { project_id: '' }) })).toBe(true);
    expect(context._addQuote('conversation-a', { msgId: 'm1', fromActor: 'user', text: 'Context' })).toBe(true);
    const quotes = context._getQuotes('conversation-a');
    expect(quotes.map((quote: any) => quote.kind || 'message')).toEqual(['todo', 'todo', 'message']);
    expect(quotes[0]).toEqual({ kind: 'todo', todo: todo('t_aaaaaaaaaaaa') });
    expect(quotes[0]).not.toHaveProperty('sourceCid');

    expect(context._referenceSnapshotsForQuotes(quotes).map((ref: any) => ref.source_msg_id)).toEqual(['m1']);
    expect(context._todoCardsForQuotes(quotes).map((card: any) => [card.project_id, card.task_id]))
      .toEqual([['p_one', 't_aaaaaaaaaaaa'], ['', 't_aaaaaaaaaaaa']]);
    const many = Array.from({ length: 12 }, (_, index) => ({ kind: 'todo', todo: todo(`t_${String(index).padStart(12, '0')}`) }));
    expect(context._todoCardsForQuotes([...many, many[0]])).toHaveLength(10);
    expect(context._todoCardsForQuotes([{ kind: 'todo', todo: { task_id: '' } }, { kind: 'todo' }])).toEqual([]);
  });

  it('does not stage an eleventh to-do the host cannot send', () => {
    const context = loadQuoteRuntime(pcSource, ['_todoCardsForQuotes', '_quotesDefaultPrompt']);
    const cid = 'conversation-a';
    expect(context._addQuote(cid, { msgId: 'm1', text: 'Context' })).toBe(true);
    const cards = Array.from({ length: 11 }, (_, i) => ({ kind: 'todo', todo: todo(`t_${String(i).padStart(12, '0')}`) }));
    for (const card of cards.slice(0, 10)) expect(context._addQuote(cid, card)).toBe(true);
    expect(context._addQuote(cid, cards[10])).toBe(false);
    expect(context._getQuotes(cid).slice(1)).toEqual(cards.slice(0, 10));
    expect(context._addQuote('conversation-b', cards[10])).toBe(true);
  });

  it('asks about the to-do when the composer holds only forwarded cards', () => {
    const context = loadQuoteRuntime(pcSource, ['_todoCardsForQuotes', '_quotesDefaultPrompt']);
    expect(context._quotesDefaultPrompt([{ kind: 'todo', todo: todo('t_aaaaaaaaaaaa') }]))
      .toBe('chat.todo_card_default_prompt');
    expect(context._quotesDefaultPrompt([{ kind: 'todo', todo: todo('t_aaaaaaaaaaaa') }, { msgId: 'm1', text: 'x' }]))
      .toBe('chat.reference_default_prompt');
    expect(context._quotesDefaultPrompt([])).toBe('chat.reference_default_prompt');
  });

});
