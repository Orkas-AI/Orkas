import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

/** A Claude run that answers, then waits for live background work in the same
 * turn, can write one more message when that work reports back. The completed
 * answer must stay in the bubble body above the follow-up — live, after a
 * reload, and when the terminal record settles the row — instead of becoming
 * process narration that only the last of many history pages reveals. */

const SOURCE = fs.readFileSync(
  path.join(__dirname, '../../src/renderer/modules/conversation.js'),
  'utf8',
);
const VIEW_MODEL_SOURCE = fs.readFileSync(
  path.join(__dirname, '../../src/renderer/modules/conversation-view-model.js'),
  'utf8',
);

class El {
  className = '';
  hidden = false;
  dataset: Record<string, string> = {};
  children: El[] = [];
  parentElement: El | null = null;
  textContent = '';
  innerHTML = '';
  style: Record<string, string> = {};
  private attrs: Record<string, string> = {};

  classList = {
    add: (name: string) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      set.add(name);
      this.className = [...set].join(' ');
    },
    remove: (name: string) => {
      this.className = this.className.split(/\s+/).filter((n) => n && n !== name).join(' ');
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
  };

  appendChild(child: El) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: El, ref: El | null) {
    child.parentElement = this;
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at >= 0) this.children.splice(at, 0, child);
    else this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }

  get firstChild() { return this.children[0] || null; }
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  getAttribute(name: string) { return this.attrs[name] ?? null; }
  addEventListener() {}

  private attr(name: string): string | undefined {
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
      if (this.dataset[key] !== undefined) return this.dataset[key];
    }
    return this.attrs[name];
  }

  /** Compound selectors of classes and `[attr="value"]`, plus one `>`. */
  matches(selector: string): boolean {
    const parts = selector.split('>').map((part) => part.trim());
    if (parts.length === 2) {
      return this.matches(parts[1]) && !!this.parentElement?.matches(parts[0]);
    }
    const simple = parts[0];
    for (const cls of simple.match(/\.[A-Za-z0-9_-]+/g) || []) {
      if (!this.classList.contains(cls.slice(1))) return false;
    }
    for (const [, name, value] of simple.matchAll(/\[([a-z-]+)="([^"]*)"\]/g)) {
      if (this.attr(name) !== value) return false;
    }
    return true;
  }

  private descendants(): El[] {
    return this.children.flatMap((c) => [c, ...c.descendants()]);
  }

  querySelectorAll(selector: string): El[] {
    return this.descendants().filter((el) => el.matches(selector));
  }

  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function loadContext() {
  const context: any = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, JSON, Map, Set, Array, String, Number, RegExp, Math, Promise, Boolean, Object,
    encodeURIComponent, URLSearchParams,
    CSS: { escape: (s: string) => String(s).replace(/["\\]/g, '\\$&') },
    requestAnimationFrame: (fn: Function) => { fn(); return 1; },
    createLogger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
    escapeHtml: (s: string) => String(s),
    renderMarkdownFull: (s: string) => `<p>${String(s)}</p>`,
    t: (key: string) => key,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      readyState: 'loading',
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: () => new El(),
    },
    window: { addEventListener() {}, uiIconHtml: () => '', ConversationRuntime: {} },
  };
  context.window.window = context.window;
  vm.createContext(context);
  vm.runInContext(VIEW_MODEL_SOURCE, context);
  vm.runInContext(SOURCE, context);
  return context;
}

function streamingRow() {
  const row = new El();
  row.className = 'chat-message assistant';
  row.dataset.turnId = 'T';
  const bubble = new El();
  bubble.className = 'chat-bubble';
  row.appendChild(bubble);
  const details = new El();
  details.className = 'stream-process';
  const process = new El();
  process.className = 'stream-process-body';
  process.setAttribute('data-role', 'process');
  details.appendChild(process);
  bubble.appendChild(details);
  const final = new El();
  final.className = 'stream-final';
  final.setAttribute('data-role', 'final');
  bubble.appendChild(final);
  return { row, bubble, process, final };
}

const settledBlocks = (row: El) => row.querySelectorAll('[data-role="settled-answer"]');
const processTexts = (process: El) => process.children
  .map((child) => child.dataset.processText).filter(Boolean);

const REPORT = '## Report\nThe repositories stay on the list because it froze.';
const FOLLOW_UP = 'The last background check found nothing new.';

/** The persisted shape of the 2026-12-02 turn: progress notes, a full report
 * that closed a result before background work, a progress note after the
 * work resumed the turn, and the terminal follow-up. */
function turnRecords(reportPhase: 'final_answer' | 'commentary') {
  const event = (seg: number) => ({ type: 'event', event: { stream: 'cli', data: { type: 'tool-event', seg } } });
  const note = (seg: number, text: string) => ({ id: `m${seg}`, from: 'claude', turn_id: 'T', seg, text,
    display_phase: 'commentary', process: [{ type: 'progress', text,
      event: { stream: 'assistant', data: { phase: 'commentary', native_segment: seg } } }, event(seg)] });
  return [
    note(0, 'Fetching the trending archive.'),
    reportPhase === 'final_answer'
      ? { id: 'm1', from: 'claude', turn_id: 'T', seg: 1, text: REPORT, display_phase: 'final_answer', process: [event(1)] }
      : note(1, REPORT),
    note(2, 'The last background task reported back.'),
    { id: 'm3', from: 'claude', turn_id: 'T', seg: 3, text: FOLLOW_UP, display_phase: 'final_answer',
      turn_end: true, process: [event(3)] },
  ];
}

describe('a reply completed before background work resumed the turn', () => {
  it('stays in the merged body above the follow-up; only progress notes become narration', () => {
    const ctx = loadContext();
    const { merged } = ctx._mergeSegmentGroup(turnRecords('final_answer'));
    expect(merged.text).toBe(`${REPORT}\n\n${FOLLOW_UP}`);
    expect(merged._answer_segs).toEqual([1]);
    expect(merged._narration.map((item: any) => item.seg)).toEqual([0, 2]);
    // The report is body content, so the process rail never carries its text.
    expect(merged.process.filter((item: any) => item.text === REPORT)).toEqual([]);
    expect(merged.process.filter((item: any) => item.type === 'event')).toHaveLength(4);
  });

  it('keeps the reply as the body of a history page that ends on a later progress note', () => {
    const ctx = loadContext();
    const [, report, note] = turnRecords('final_answer');
    const { merged } = ctx._mergeSegmentGroup([report, note]);
    expect(merged.text).toBe(REPORT);
    expect(merged.display_phase).toBe('final_answer');
    expect(ctx._groupMsgToLegacy({ ...merged, from: 'user' }).content).toBe(REPORT);
    // The progress note stays in process information exactly once.
    expect(merged.process.filter((item: any) => item.text === 'The last background task reported back.')).toHaveLength(1);
  });

  it('control: a report stored as commentary keeps the old single-body behaviour', () => {
    const ctx = loadContext();
    const { merged } = ctx._mergeSegmentGroup(turnRecords('commentary'));
    expect(merged.text).toBe(FOLLOW_UP);
    expect(merged._answer_segs).toBeUndefined();
    expect(merged._narration.map((item: any) => item.seg)).toEqual([0, 1, 2]);
  });

  it('keeps the streamed reply in the bubble when the next segment starts, and through later narration', () => {
    const ctx = loadContext();
    const { row, bubble, process, final } = streamingRow();
    row.dataset.streamBuf = REPORT;
    final.textContent = REPORT;
    ctx._settleBodyAsAnswer(row, 1, REPORT);
    const [block] = settledBlocks(row);
    expect(block.innerHTML).toContain(REPORT);
    expect(bubble.children.indexOf(block)).toBe(bubble.children.indexOf(final) - 1);
    expect(final.textContent).toBe('');
    expect(final.style.display).toBe('none');
    expect(row.dataset.nativeClassifiedSeg).toBe('1');
    expect(processTexts(process)).toEqual([]);

    // A progress note streamed after the work resumed is demoted as usual.
    row.dataset.streamBuf = 'The last background task reported back.';
    ctx._demoteBodyToNarration(row, 2, 'The last background task reported back.');
    expect(settledBlocks(row)).toEqual([block]);
    expect(block.innerHTML).toContain(REPORT);
    expect(processTexts(process)).toEqual(['The last background task reported back.']);
  });

  it('settles the reply even when its record arrives before the boundary event', () => {
    const ctx = loadContext();
    const { row, process } = streamingRow();
    row.dataset.renderKey = 's:T:1';
    row.dataset.streamBuf = REPORT;
    const record = turnRecords('final_answer')[1];
    ctx._absorbRecordIntoLiveTurnRow('c1', record, row);
    expect(settledBlocks(row)).toHaveLength(1);
    expect(settledBlocks(row)[0].innerHTML).toContain(REPORT);
    expect(processTexts(process)).toEqual([]);
    expect(row.dataset.renderKey).toBe('s:T:2');
  });

  it('paints the reply from its record for a row that attached after it streamed', () => {
    const ctx = loadContext();
    const { row, process } = streamingRow();
    row.dataset.renderKey = 's:T:3';
    const [, report] = turnRecords('final_answer');
    ctx._absorbRecordIntoLiveTurnRow('c1', report, row);
    ctx._absorbRecordIntoLiveTurnRow('c1', report, row);
    expect(settledBlocks(row)).toHaveLength(1);
    expect(processTexts(process)).toEqual([]);
  });

  it('control: a commentary record still moves into process narration', () => {
    const ctx = loadContext();
    const { row, process } = streamingRow();
    row.dataset.renderKey = 's:T:1';
    row.dataset.streamBuf = 'Checking.';
    ctx._absorbRecordIntoLiveTurnRow('c1', turnRecords('commentary')[1], row);
    expect(settledBlocks(row)).toHaveLength(0);
    expect(processTexts(process)).toEqual([REPORT]);
  });

  it('removes the live block when the terminal record repaints the merged body', () => {
    const ctx = loadContext();
    const { row, final } = streamingRow();
    ctx._settleBodyAsAnswer(row, 1, REPORT);
    for (const name of ['_syncRenderedGroupMessageIdentity', '_setPlaceholderActor',
      '_renderPersistedProcess', '_mountSavedTaskChips', '_mountEmptyResponseNotice',
      '_attachAssistantActions', '_scheduleConversationInfoFileRefresh']) {
      ctx[name] = () => {};
    }
    ctx._findRenderedGroupMessage = () => null;
    ctx._messageDisplayTime = () => '';
    ctx._streamingSetFinal = (node: El, text: string) => {
      node.querySelector('[data-role="final"]')!.textContent = text;
    };
    const { merged } = ctx._mergeSegmentGroup(turnRecords('final_answer'));
    ctx._finalizeActorPlaceholder(row, { ...merged, process: [] }, 'c1', false);
    expect(settledBlocks(row)).toHaveLength(0);
    expect(final.textContent).toBe(`${REPORT}\n\n${FOLLOW_UP}`);
  });

  it('shows the reply from an older history page above the bubble it already owns', () => {
    const ctx = loadContext();
    const { row, bubble } = streamingRow();
    const body = new El();
    body.className = 'markdown-body';
    bubble.children = bubble.children.filter((child) => child.getAttribute('data-role') !== 'final');
    bubble.appendChild(body);
    row.dataset.msgId = 'm3';
    row.dataset.fromActor = 'claude';
    row.dataset.renderKey = 's:T:3';
    ctx._renderPersistedProcess = () => {};
    ctx.currentCid = 'c1';
    const container = new El();
    container.appendChild(row);
    container.querySelectorAll = () => [row];
    ctx.document.getElementById = () => container;
    const [first, report, note] = turnRecords('final_answer');
    expect(ctx._absorbEarlierTurnPage('c1', 'claude', 'T', [first, report, note])).toBe(true);
    const [block] = settledBlocks(row);
    expect(block.innerHTML).toContain(REPORT);
    expect(bubble.children.indexOf(block)).toBe(bubble.children.indexOf(body) - 1);
    expect(row._narration.map((item: any) => item.seg)).toEqual([0, 2]);
  });
});
