import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { composerDraftSource } from './composer-test-source';

function model(tokens: Array<{ raw: string; selection: object }> = []) {
  const context = vm.createContext({
    _findChatComposerTokens: (text: string) => tokens.flatMap(token => {
      const matches = [];
      let pos = 0;
      while ((pos = text.indexOf(token.raw, pos)) >= 0) {
        matches.push({ ...token, start: pos, end: pos + token.raw.length });
        pos += token.raw.length;
      }
      return matches;
    }).sort((a, b) => a.start - b.start),
  });
  vm.runInContext(readFileSync(path.join(__dirname, '../../src/renderer/vendor/prosemirror/prosemirror.min.js'), 'utf8'), context);
  vm.runInContext(readFileSync(path.join(__dirname, '../../src/renderer/modules/composer-input.js'), 'utf8'), context);
  return vm.runInContext(`({
    parse: text => _composerDocument(text, 'new-chat-input'),
    text: _composerDocumentText, position: _composerPosition, offset: _composerRawOffset,
    state: doc => OrkasEditor.EditorState.create({doc, plugins: [OrkasEditor.history()]}),
    undo: OrkasEditor.undo, redo: OrkasEditor.redo,
  })`, context);
}

describe('composer document preserves the authored text', () => {
  it.each(['', 'abc', '\n', '\n\n', 'abc\n', 'a\nb\n', 'a\n\nb', ' 中文\t😀 café é ',
    '\\(x^2+y^2=z^2\\)\n$$\\frac{1}{2}$$\n', '```js\nconst x = "@literal"\n```\n',
    '<img src=x onerror=alert(1)>\n<script>literal</script>', 'a\u2063broken\u2062token'])
  ('round-trips %j without phantom newlines or whitespace normalization', text => {
    const m = model();
    const doc = m.parse(text);
    expect(m.text(doc)).toBe(text);
    expect(doc.childCount).toBe(text.split('\n').length);
    for (let offset = 0; offset <= text.length; offset++) {
      expect(m.offset(doc, m.position(doc, offset))).toBe(offset);
    }
  });

  it('preserves consecutive atomic tokens, their exact wire payload and a selected edge', () => {
    const a = { raw: '@Commander', selection: { kind: 'commander', id: '' } };
    const b = { raw: '\u2063Skill: 中文 \u2062\u200b\u200c\u2064', selection: { kind: 'skill', id: 'fixture' } };
    const m = model([a, b]);
    const text = `before ${a.raw}${b.raw} after\n`;
    const doc = m.parse(text);
    expect(m.text(doc)).toBe(text);
    const start = 'before '.length;
    const at = m.position(doc, start);
    expect(m.position(doc, start + a.raw.length)).toBe(at + 1);
    expect(m.position(doc, start + 2, -1)).toBe(at);
    expect(m.position(doc, start + 2, 1)).toBe(at + 1);
    expect(m.offset(doc, at + 1)).toBe(start + a.raw.length);
    let state = m.state(doc);
    state = state.apply(state.tr.delete(at, at + 2));
    expect(m.text(state.doc)).toBe('before  after\n');
    expect(m.undo(state, (tr: any) => { state = state.apply(tr); })).toBe(true);
    expect(m.text(state.doc)).toBe(text);
    expect(m.redo(state, (tr: any) => { state = state.apply(tr); })).toBe(true);
    expect(m.text(state.doc)).toBe('before  after\n');
  });

  it('keeps a resource name containing newlines inside one indivisible token', () => {
    const raw = '@{skill:line one\nline two}';
    const m = model([{ raw, selection: { kind: 'skill', id: 'multiline' } }]);
    const text = `${raw}\ntail\n`;
    const doc = m.parse(text);
    expect(m.text(doc)).toBe(text);
    expect(doc.childCount).toBe(3);
    expect(doc.firstChild.childCount).toBe(1);
    expect(m.offset(doc, m.position(doc, raw.length))).toBe(raw.length);
  });

  it('retains a snapshot across edits to a 5000-line draft and clamps stale selections', () => {
    const m = model();
    const text = Array.from({ length: 5000 }, (_, i) => `line ${i}: 中文😀`).join('\n');
    const doc = m.parse(text);
    let state = m.state(doc);
    state = state.apply(state.tr.insertText('X', 1));
    expect(m.text(doc)).toBe(text);
    expect(m.text(state.doc)).toBe(`X${text}`);
    expect(state.doc.child(4000)).toBe(doc.child(4000));
    expect(m.position(doc, -50)).toBe(1);
    expect(m.offset(doc, m.position(doc, Number.MAX_SAFE_INTEGER))).toBe(text.length);
  });
});

// Run the production ownership boundary with real editor documents/history.
// Only the view mount is replaced; no browser layout is needed for this state.
function draftComposer(inputId = 'project-chat-input', stored = new Map<string, string>()) {
  const lifecycle = new EventTarget();
  const context = vm.createContext({ currentUserId: 'first',
    inputId, window: lifecycle, currentCid: '', _quotesByCid: new Map(),
    Event: class { constructor(public type: string) {} },
    _findChatComposerTokens: () => [],
    _DRAFT_KEY: (id: string) => `draft_${id}`,
    setTimeout, clearTimeout,
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
  vm.runInContext(readFileSync(path.join(__dirname, '../../src/renderer/vendor/prosemirror/prosemirror.min.js'), 'utf8'), context);
  vm.runInContext(readFileSync(path.join(__dirname, '../../src/renderer/modules/composer-input.js'), 'utf8'), context);
  vm.runInContext(composerDraftSource, context);
  const chat = readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
  vm.runInContext([
    chat.match(/^const DRAFT_CID = .*$/m)![0],
    chat.match(/^function _getQuotes.*$/m)![0],
    chat.match(/^function _referenceNewTaskDraftCid[^]*?^}/m)![0],
  ].join('\n'), context);
  const api = vm.runInContext(`(() => {
    const input = { id: inputId, dataset: {}, matches: () => true, dispatchEvent() {} };
    globalThis.document = { getElementById: id => id === inputId ? input : null };
    const api = { editor: input, owner: null, revision: 0, epoch: 0, stamp: {}, anchors: new Set(),
      plugins: [OrkasEditor.history()], autoGrow() {}, view: {
        composing: false, state: OrkasEditor.EditorState.create({schema: _composerSchema}),
        updateState(state) { this.state = state; },
      } };
    api.setText = text => api.view.updateState(OrkasEditor.EditorState.create({schema: _composerSchema,
      doc: _composerDocument(text, input.id), plugins: api.plugins }));
    _composerInputs.set(input.id, api);
    return {
      restoreHome: () => composerRestoreNewChatDraft(currentUserId),
      bind: owner => composerBindOwner(input, owner),
      quote: (cid, msgId) => {
        _quotesByCid.set(cid, [{ sourceCid: 'source', msgId }]);
        _persistQuoteDraft(cid);
      },
      quotes: cid => _getQuotes(cid).map(q => q.msgId),
      text: () => composerText(input),
      edit: text => { api.view.state = api.view.state.apply(api.view.state.tr
        .replaceWith(0, api.view.state.doc.content.size, _composerDocument(text, input.id).content));
        api.revision++; api.stamp = {}; _saveNewTaskDraft(api); },
      snapshot: () => composerSnapshot(input),
      discard: (owner, snapshot) => composerDiscardStoredDraft(input, owner, snapshot),
      undo: () => OrkasEditor.undo(api.view.state, tr => { api.view.state = api.view.state.apply(tr); }),
    };
  })()`, context);
  return { ...api,
    account: (id: string) => { context.currentUserId = id; },
    close: () => lifecycle.dispatchEvent(new Event('beforeunload')),
  };
}

it('keeps typing during startup and saves it over the earlier home draft', () => {
  const stored = new Map<string, string>();
  const previous = draftComposer('new-chat-input', stored);
  previous.restoreHome();
  previous.edit('Earlier draft');
  previous.close();

  const starting = draftComposer('new-chat-input', stored);
  starting.edit('Typed while starting');
  starting.restoreHome();
  expect(starting.text()).toBe('Typed while starting');
  starting.close();

  const reopened = draftComposer('new-chat-input', stored);
  reopened.restoreHome();
  expect(reopened.text()).toBe('Typed while starting');
});

it.each(['home', 'project'])('keeps %s reference-only drafts private to the author after restart', surface => {
  const home = surface === 'home';
  const cid = home ? 'main_chat' : 'projchat-A';
  const stored = new Map<string, string>();
  const open = () => draftComposer(home ? 'new-chat-input' : 'project-chat-input', stored);
  const first = open();
  if (home) first.restoreHome(); else first.bind('A');
  first.quote(cid, 'private');
  first.close();
  const reopened = open();
  for (const account of ['second', 'first', 'second']) {
    reopened.account(account);
    if (home) reopened.restoreHome(); else reopened.bind('A');
    expect(reopened.quotes(cid)).toEqual(account === 'first' ? ['private'] : []);
  }
});

describe('project composer draft isolation', () => {
  it('restores each project’s unsent text, preserves refreshes and fences undo after navigation', () => {
    const p = draftComposer();
    p.bind('A'); p.edit('中文 A\nunsent');
    const submitted = p.snapshot();
    p.bind('B');
    expect(p.text()).toBe('');
    expect(p.undo()).toBe(false);
    expect(submitted.matches()).toBe(false);
    p.edit('B draft'); p.bind('B');
    expect(p.text()).toBe('B draft');
    p.bind(null); p.bind('A');
    expect(p.text()).toBe('中文 A\nunsent');
    expect(p.undo()).toBe(false);
    p.bind('B');
    expect(p.text()).toBe('B draft');
    p.edit(''); p.bind('A'); p.bind('B');
    expect(p.text()).toBe('');
  });

  it('does not expose a previous account’s drafts even when the project id is the same', () => {
    const p = draftComposer();
    p.bind('A'); p.edit('first account'); p.bind('B'); p.edit('other first draft');
    p.account('second'); p.bind('B');
    expect(p.text()).toBe('');
    p.bind('A');
    expect(p.text()).toBe('');
  });

  it.each([false, true])('a delayed successful send consumes only its saved revision (edited=%s)', edited => {
    const p = draftComposer();
    p.bind('A'); p.edit('submitted');
    const submitted = p.snapshot();
    if (edited) { p.edit('different'); p.edit('submitted'); }
    p.bind('B'); p.edit('B survives');
    p.discard('A', submitted);
    expect(p.text()).toBe('B survives');
    p.bind('A');
    expect(p.text()).toBe(edited ? 'submitted' : '');
  });
});
