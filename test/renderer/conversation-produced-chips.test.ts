// Produced-deliverable presentation at the bottom of an assistant bubble.
//
// Two user outcomes are protected here:
//
//   1. Every file the turn delivered is reachable from chat. The renderer used
//      to re-rank and de-duplicate the main process's selection by basename, so
//      a turn that wrote `a/report.md` and `b/report.md` rendered ONE chip and
//      the other file could not be opened from the conversation at all.
//   2. Generated image / video / audio is visible without depending on the
//      model. Presentation used to require the model pasting a `chat-media://`
//      markdown link for its own output; when it skipped that, the user got a
//      grey chip and never saw the result. The host renders the preview now,
//      and must NOT add a second copy when the model did paste one.
//
// Media markup and URL encoding come from the real `utils.js` helpers rather
// than stubs, so these cases fail if either side of the duplicate check drifts.

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const utils = require('../../src/renderer/modules/utils.js');

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
const styleSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/style.css'), 'utf8');
const conversationInfoSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation-info.js'), 'utf8');
const utilsSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/utils.js'), 'utf8');

function extractFunction(name: string): string {
  const marker = `function ${name}`;
  const markerStart = source.indexOf(marker);
  const start = source.slice(markerStart - 6, markerStart) === 'async ' ? markerStart - 6 : markerStart;
  if (markerStart < 0) throw new Error(`missing ${name}`);
  const braceStart = source.indexOf('{', start);
  if (braceStart < 0) throw new Error(`missing body for ${name}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

/** Pull a `const NAME = [...]` line straight from production so the kind
 *  tables under test are the shipped ones, not a copy that can drift. */
function extractConstLine(name: string): string {
  const line = source.split('\n').find((row) => row.startsWith(`const ${name} = `));
  if (!line) throw new Error(`missing const ${name}`);
  return line;
}

type ProducedRenderers = {
  renderMedia: (paths: string[], alreadyShown: Set<string>) => string;
  renderChips: (paths: string[]) => string;
  mediaPathKey: (absPath: string) => string;
  supportingFlags: (paths: Array<string | undefined>) => boolean[];
};

/** The production constants and classifier behind the folded "supporting
 *  files" row, extracted in dependency order. */
const SUPPORTING_SOURCES = () => [
  ...['_PRODUCED_PACKAGE_MANIFEST', '_PRODUCED_PACKAGE_META_NAMES', '_PRODUCED_PACKAGE_PAGE_EXTS',
    '_PRODUCED_PACKAGE_READABLE_EXTS', '_PRODUCED_PACKAGE_RUNTIME_EXTS'].map(extractConstLine),
  extractFunction('_producedSupportingFlags'),
].join('\n');

function loadProducedRenderers(): ProducedRenderers {
  const context: Record<string, unknown> = {
    // Real implementations — the media shapes and the URL encoding are the
    // behaviour under test, not fixtures.
    _normalizeLocalMediaSrc: utils._normalizeLocalMediaSrc,
    _markdownImageHtml: utils._markdownImageHtml,
    _markdownVideoHtml: utils._markdownVideoHtml,
    _markdownAudioHtml: utils._markdownAudioHtml,
    escapeHtml: utils.escapeHtml,
    // Chrome the chip row needs but whose content carries no contract here.
    t: (key: string, params?: { count?: number }) => (params ? `${key}|${params.count}` : key),
    _uiIconHtml: () => '',
    _iconForProduced: () => '',
  };
  vm.createContext(context);
  vm.runInContext(`
    ${extractConstLine('CHAT_IMAGE_EXTS')}
    ${extractConstLine('CHAT_VIDEO_EXTS')}
    ${extractConstLine('CHAT_AUDIO_EXTS')}
    ${extractFunction('_chatAttachExtOf')}
    ${extractFunction('_chatAttachKindFromExt')}
    ${extractFunction('_producedBaseName')}
    ${extractFunction('_producedMediaPathKey')}
    ${SUPPORTING_SOURCES()}
    ${extractFunction('_renderProducedMediaHtml')}
    ${extractFunction('_renderMessageProducedHtml')}
  `, context);
  return {
    renderMedia: context._renderProducedMediaHtml as ProducedRenderers['renderMedia'],
    renderChips: context._renderMessageProducedHtml as ProducedRenderers['renderChips'],
    mediaPathKey: context._producedMediaPathKey as ProducedRenderers['mediaPathKey'],
    supportingFlags: context._producedSupportingFlags as ProducedRenderers['supportingFlags'],
  };
}

describe('conversation produced chips', () => {
  it('renders every deliverable inside a height-capped scrolling footer', () => {
    expect(source).not.toContain('_PRODUCED_VISIBLE_LIMIT');
    expect(source).not.toContain('chat-msg-produced-more');
    expect(styleSource).toContain('max-height: min(102px, 36vh);');
    expect(styleSource).toContain('overflow-y: auto;');
    expect(styleSource).toContain('overscroll-behavior: auto;');
  });

  it('mounts compact file rows with a separate trailing menu at the bottom of the bubble', () => {
    expect(source).toContain('function _mountMessageProducedFooter');
    expect(source).toContain('const appendBeforeCreatedResources = (child) => {');
    expect(source).toContain('appendBeforeCreatedResources(node);');
    expect(source).toContain('<div class="chat-msg-produced-item"');
    expect(source).toContain('class="chat-msg-produced-main"');
    expect(source).toContain('class="chat-msg-produced-menu-btn"');
    expect(styleSource).toContain('.chat-msg-produced {');
    expect(styleSource).toContain('flex-direction: column;');
    expect(styleSource).toContain('border-top: 1px solid rgba(148, 163, 184, 0.2);');
    expect(styleSource).toContain('width: 100%;');
  });

  it('reuses the task-detail Files menu for produced-file actions', () => {
    expect(source).toContain('window.ConversationInfo.openFileMenu(menuBtn, p, base');
    expect(conversationInfoSource).toContain('function openFileMenu(anchorBtn, absPath, displayName, options = {})');
    expect(conversationInfoSource).toContain("data-action=\"add-to-chat\"");
    expect(conversationInfoSource).toContain("data-action=\"add-to-library\"");
    expect(conversationInfoSource).toContain("data-action=\"delete\"");
  });

  // The regression this replaces: basename de-duplication kept ONE of these
  // and the other file had no chip, no menu, and no way to be opened.
  it('keeps same-basename deliverables from different directories reachable', () => {
    const { renderChips } = loadProducedRenderers();

    const html = renderChips(['/workspace/a/report.md', '/workspace/b/report.md']);

    expect(html.match(/chat-msg-produced-item/g) || []).toHaveLength(2);
    expect(html).toContain('data-produced-path="/workspace/a/report.md"');
    expect(html).toContain('data-produced-path="/workspace/b/report.md"');
  });

  it('preserves the main process deliverable order instead of re-ranking it', () => {
    const { renderChips } = loadProducedRenderers();

    const html = renderChips(['/workspace/notes.md', '/workspace/deck.pptx']);

    // `notes.md` led on input, so it must lead on screen. The removed renderer
    // ranking floated Office/PDF/archive extensions to the front, contradicting
    // features/produced_files.ts::selectVisibleProducedFiles.
    expect(html.indexOf('notes.md')).toBeLessThan(html.indexOf('deck.pptx'));
  });
});

describe('produced media preview', () => {
  it('renders a player for generated media the reply text never embedded', () => {
    const { renderMedia } = loadProducedRenderers();

    const html = renderMedia(
      ['/workspace/cover.png', '/workspace/promo.mp4', '/workspace/vo.mp3'],
      new Set(),
    );

    expect(html).toContain('chat-msg-produced-media');
    expect(html).toContain('class="chat-md-img"');
    expect(html).toContain('class="chat-md-video"');
    expect(html).toContain('class="chat-md-audio"');
    expect(html).toContain('chat-media://local/workspace/cover.png');
  });

  it('skips a file the bubble already presents so the model does not get a duplicate', () => {
    const { renderMedia, mediaPathKey } = loadProducedRenderers();

    const html = renderMedia(
      ['/workspace/cover.png', '/workspace/second.png'],
      new Set([mediaPathKey('/workspace/cover.png')]),
    );

    expect(html).not.toContain('cover.png');
    expect(html).toContain('second.png');
  });

  // The duplicate check compares decoded absolute paths because the main
  // process and the renderer percent-encode differently: main escapes `!'()*`
  // (util/chat-media-url.ts) while `_normalizeLocalMediaSrc` leaves them alone.
  // Comparing URL strings would let a parenthesised filename through twice.
  it('matches the same file across both media URL encoders', () => {
    const { mediaPathKey } = loadProducedRenderers();
    const abs = '/workspace/report(1).png';

    const rendererUrl = utils._normalizeLocalMediaSrc(abs);
    const mainStyleUrl = `chat-media://local/workspace/report%281%29.png?v=17-19-42`;

    expect(rendererUrl).not.toBe(mainStyleUrl);
    expect(mediaPathKey(utils._chatMediaLocalPathFromUrl(rendererUrl))).toBe(mediaPathKey(abs));
    expect(mediaPathKey(utils._chatMediaLocalPathFromUrl(mainStyleUrl))).toBe(mediaPathKey(abs));
  });

  it('leaves documents and archives to the chip row', () => {
    const { renderMedia } = loadProducedRenderers();

    expect(renderMedia(['/workspace/TARGETS.md', '/workspace/plan.pdf', '/workspace/out.zip'], new Set()))
      .toBe('');
  });

  // Quote and share carry the reply's own content. The chip row was already
  // excluded as host chrome; the host-rendered preview is the same chrome for
  // the same files, and `_markdownAudioHtml` renders a visible filename, so
  // leaving it in would put a stray file name into a quoted or shared reply.
  it('stays out of quoted reply content, like the chip row', () => {
    const quoteSelectors = source
      .split('\n')
      .filter((line) => line.includes('.chat-msg-produced,'));
    expect(quoteSelectors.length).toBeGreaterThan(0);
    for (const line of quoteSelectors) {
      expect(line).toContain('.chat-msg-produced-media');
    }
  });

  it('mounts the preview above the deliverable rows, guarded by the same idempotency marker', () => {
    expect(source).toContain('function _renderProducedMediaHtml');
    expect(source).toContain('function _bubbleRenderedMediaPaths');
    // Reuse the existing media group or insert one immediately before the file rows.
    expect(source).toContain("if (group?.classList.contains('chat-msg-produced-media')) group.prepend(...mediaNode.childNodes);");
    expect(source).toContain('else bubble.insertBefore(mediaNode, node);');
    expect(source).toContain("if (!bubble || bubble.querySelector('.chat-msg-produced')) return;");
    expect(styleSource).toContain('.chat-msg-produced-media {');
  });
});

// A minimal element graph with real parent/child links. `closest` and
// `querySelector` are implemented generically over that graph rather than
// answering for the case under test — the repo has no DOM implementation and
// PC/CLAUDE.md rules out adding one for a test.
type El = {
  classes: string[];
  parent: El | null;
  children: El[];
  closest(selector: string): El | null;
  querySelector(selector: string): El | null;
  remove(): void;
  attached(): boolean;
};

function el(classes: string, children: El[] = []): El {
  const node: El = {
    classes: classes.split(/\s+/).filter(Boolean),
    parent: null,
    children,
    closest(selector) {
      const wanted = selector.split(',').map((s) => s.trim().replace(/^\./, ''));
      let cursor: El | null = this;
      while (cursor) {
        if (wanted.some((cls) => cursor!.classes.includes(cls))) return cursor;
        cursor = cursor.parent;
      }
      return null;
    },
    querySelector(selector) {
      const wanted = selector.split(',').map((s) => s.trim().replace(/^\./, ''));
      for (const child of this.children) {
        if (wanted.some((cls) => child.classes.includes(cls))) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    },
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter((c) => c !== this);
      this.parent = null;
    },
    attached() {
      let cursor: El | null = this;
      while (cursor.parent) cursor = cursor.parent;
      return cursor !== this;
    },
  };
  for (const child of children) child.parent = node;
  return node;
}

describe('produced preview that cannot load', () => {
  // Reopening an old conversation whose workspace was since cleaned must not
  // grow one "Image missing" tombstone per generated file. The chip row below
  // is the durable record and reports the deletion when clicked.
  it('removes the host preview instead of leaving a placeholder', () => {
    const img = el('chat-md-img');
    const shell = el('chat-image-shell chat-md-img-shell', [img]);
    const host = el('chat-msg-produced-media', [shell]);
    const bubble = el('chat-bubble', [host]);

    expect(utils._dropFailedProducedPreview(img)).toBe(true);
    expect(host.attached()).toBe(false);
    expect(bubble.children).toHaveLength(0);
  });

  it('keeps the host block when a sibling preview still loads', () => {
    const failing = el('chat-md-video');
    const failingShell = el('chat-md-video-shell', [failing]);
    const healthyShell = el('chat-image-shell', [el('chat-md-img')]);
    const host = el('chat-msg-produced-media', [failingShell, healthyShell]);

    expect(utils._dropFailedProducedPreview(failing)).toBe(true);
    expect(host.children).toEqual([healthyShell]);
  });

  // Media the model wrote into its own prose keeps the placeholder: the
  // surrounding sentence refers to it, so its absence has to stay visible.
  it('leaves model-authored markdown media to the placeholder path', () => {
    const img = el('chat-md-img');
    const body = el('markdown-body', [el('chat-image-shell', [img])]);

    expect(utils._dropFailedProducedPreview(img)).toBe(false);
    expect(body.querySelector('.chat-md-img')).not.toBeNull();
  });

  it('routes audio failures through the same guard', () => {
    // The listener only recognised IMG and VIDEO before; a produced `.mp3`
    // that had been deleted left a dead player in the bubble.
    expect(utilsSource).toContain("target.tagName === 'AUDIO' && target.classList?.contains('chat-md-audio')");
    expect(utilsSource).toContain('if (_dropFailedProducedPreview(target)) return;');
  });
});

describe('chat video layout', () => {
  it('reserves a stable 16:9 slot for markdown videos', () => {
    expect(styleSource).toContain('.chat-md-video-shell');
    expect(styleSource).toContain('aspect-ratio: 16 / 9;');
    expect(styleSource).toContain('width: min(640px, 100%);');
    expect(styleSource).not.toContain('.chat-msg-attach-video-shell');
  });

  it('wires expanded markdown surfaces to the shared playback toggle', () => {
    expect(source).not.toContain('data-chat-video-playback-surface="attachment_bubble"');
    expect(utilsSource).toContain('data-chat-video-playback-surface="markdown_bubble"');
    // Local and URL viewer entry points are exercised through their real DOM
    // mount in video-viewer-lifecycle.test.ts.
    expect(utilsSource).toContain("target.closest('[data-chat-video-playback-surface]')");
    expect(utilsSource).toContain('_toggleChatVideoFromSurface(e, surface)');
  });
});

// Exercise the shared mount used by history append and live finalization. Only
// DOM insertion/query mechanics and IPC are fixtures; Markdown, media markup,
// identity collection, footer mounting and repeat-mount guards are production.
function footerHarness(markdown: string, resolve: (payload: { cid: string; name: string }) => Promise<unknown>) {
  type Node = { html: string; parentNode: unknown };
  const nodes: Node[] = [];
  const body = utils.renderMarkdown(markdown);
  const sources = Array.from(body.matchAll(/<(?:img|video|audio)\b[^>]*src="([^"]+)"/g), (m: any) => m[1]);
  const bubble = {
    querySelectorAll: () => sources.map(src => ({ getAttribute: () => src })),
    querySelector: (selector: string) => selector === '.chat-msg-produced'
      ? nodes.find(node => node.html.startsWith('<div class="chat-msg-produced">')) || null
      : selector.startsWith('[src') ? sources.some(src => src.startsWith('chat-media://cid/')) : null,
    appendChild(node: Node) { node.parentNode = bubble; nodes.push(node); },
    insertBefore(node: Node, before: Node) {
      node.parentNode = bubble;
      nodes.splice(nodes.indexOf(before), 0, node);
    },
  };
  let currentBubble: typeof bubble | null = bubble;
  const message = { dataset: {}, querySelector: () => currentBubble };
  const invoke = vi.fn((_channel: string, payload: { cid: string; name: string }) => resolve(payload));
  const context = vm.createContext({
    ...utils, URL, window: { orkas: { invoke } },
    document: { createElement: () => ({
      value: '',
      set innerHTML(value: string) { this.value = value; },
      get firstElementChild() { return { html: this.value, parentNode: null }; },
    }) },
    t: (key: string) => key, _uiIconHtml: () => '', _iconForProduced: () => '',
    _hydrateMessageProducedChips: () => {},
  });
  vm.runInContext([
    ...['CHAT_IMAGE_EXTS', 'CHAT_VIDEO_EXTS', 'CHAT_AUDIO_EXTS'].map(extractConstLine),
    SUPPORTING_SOURCES(),
    ...['_chatAttachExtOf', '_chatAttachKindFromExt', '_producedBaseName', '_producedMediaPathKey',
      '_bubbleRenderedMediaPaths', '_resolveBubbleAttachmentMediaPaths', '_renderProducedMediaHtml',
      '_renderMessageProducedHtml', '_mountMessageProducedFooter'].map(extractFunction),
  ].join('\n'), context);
  return {
    invoke, body, nodes,
    mount: (paths: string[]) => context._mountMessageProducedFooter(message, paths),
    settle: () => new Promise(resolve => setTimeout(resolve, 0)),
    replace: () => { currentBubble = null; },
    html: () => body + nodes.map(node => node.html).join(''),
  };
}

describe('attachment media in the produced footer', () => {
  it('keeps the two body images but removes the third preview in the shared live/history mount', async () => {
    const attachment = '/pool/chat/generated.png';
    const h = footerHarness(
      '[Download](chat-media://local/workspace/cover.png)\n\n![generated](chat-media://cid/chat/generated.png)',
      async () => ({ ok: true, path: attachment }),
    );
    h.mount(['/workspace/cover.png', attachment]);
    h.mount(['/workspace/cover.png', attachment]);
    await h.settle();
    expect(h.html().match(/<img\b/g)).toHaveLength(2);
    expect(h.html().match(/chat-msg-produced-item/g)).toHaveLength(2);
    expect(h.html()).toContain('data-produced-path="/pool/chat/generated.png"');
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith('attachments.absPath', { cid: 'chat', name: 'generated.png' });
  });

  it.each(['mp4', 'mp3'])('preserves the same attachment deduplication for %s players', async ext => {
    const h = footerHarness(`![media](chat-media://cid/chat/output.${ext})`, async () => ({ ok: true, path: `/pool/chat/output.${ext}` }));
    h.mount([`/pool/chat/output.${ext}`]);
    await h.settle();
    expect(h.html()).not.toContain('chat-msg-produced-media');
    expect(h.html()).toContain('chat-msg-produced-item');
  });

  it('keeps same-name attachments from different conversations distinct', async () => {
    const h = footerHarness('![one](chat-media://cid/one/cover.png)\n\n![two](chat-media://cid/two/cover.png)',
      async ({ cid }) => ({ ok: true, path: `/pool/${cid}/cover.png` }));
    h.mount(['/pool/one/cover.png', '/pool/two/cover.png', '/pool/three/cover.png']);
    await h.settle();
    expect(h.html().match(/<img\b/g)).toHaveLength(3);
    expect(h.html().match(/chat-msg-produced-item/g)).toHaveLength(3);
    expect(h.invoke).toHaveBeenCalledTimes(2);
  });

  it.each(['/pool/other/same.png', '/workspace/same.png', 'C:\\workspace\\same.png'])(
    'retains a same-name file at a different full path: %s', async (other) => {
      const h = footerHarness('![image](chat-media://cid/chat/same.png)', async () => ({ ok: true, path: '/pool/chat/same.png' }));
      h.mount(['/pool/chat/same.png', other]);
      await h.settle();
      expect(h.html().match(/<img\b/g)).toHaveLength(2);
      expect(h.html().match(/chat-msg-produced-item/g)).toHaveLength(2);
    },
  );

  it('matches encoded attachment names and Windows separators, resolving repeated references once', async () => {
    const h = footerHarness(
      '![one](chat-media://cid/chat/%E5%B0%81%E9%9D%A2%281%29.png?v=1)\n\n![two](chat-media://cid/chat/%E5%B0%81%E9%9D%A2%281%29.png?v=2)',
      async () => ({ ok: true, path: 'C:/pool/chat/封面(1).png' }),
    );
    h.mount(['C:\\pool\\chat\\封面(1).png']);
    await h.settle();
    expect(h.html().match(/<img\b/g)).toHaveLength(2);
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.html()).not.toContain('chat-msg-produced-media');
  });

  it.each(['missing', 'rejected'])('keeps the preview and chip when resolution is %s', async failure => {
    const h = footerHarness('![image](chat-media://cid/chat/cover.png)', async () => {
      if (failure === 'rejected') throw new Error('unavailable');
      return { ok: false };
    });
    h.mount(['/workspace/cover.png']);
    await h.settle();
    expect(h.html().match(/<img\b/g)).toHaveLength(2);
    expect(h.html()).toContain('data-produced-path="/workspace/cover.png"');
  });

  it('does not delay local-only previews or send IPC for unrelated attachment names', async () => {
    const h = footerHarness('![local](chat-media://local/workspace/shown.png)', async () => { throw new Error('unexpected'); });
    h.mount(['/workspace/shown.png', '/workspace/new.png']);
    expect(h.html().match(/<img\b/g)).toHaveLength(2);
    expect(h.invoke).not.toHaveBeenCalled();
    const unrelated = footerHarness('![attachment](chat-media://cid/chat/other.png)', async () => { throw new Error('unexpected'); });
    unrelated.mount(['/workspace/new.png']);
    await unrelated.settle();
    expect(unrelated.invoke).not.toHaveBeenCalled();
    expect(unrelated.html().match(/<img\b/g)).toHaveLength(2);
  });

  it.each(['chat-media://cid/chat/a%2Fb.png', 'chat-media://cid/chat/%ZZ.png', 'chat-media://cid/chat/extra/cover.png'])(
    'does not infer identity from malformed attachment route %s', async url => {
      const h = footerHarness(`![image](${url})`, async () => { throw new Error('unexpected'); });
      h.mount(['/workspace/cover.png']);
      await h.settle();
      expect(h.invoke).not.toHaveBeenCalled();
      expect(h.html()).toContain('chat-msg-produced-media');
    },
  );

  it('does not mount a stale preview after a streaming bubble has been replaced', async () => {
    let finish!: (result: unknown) => void;
    const h = footerHarness('![image](chat-media://cid/chat/cover.png)', () => new Promise(resolve => { finish = resolve; }));
    h.mount(['/workspace/cover.png']);
    expect(h.html()).not.toContain('chat-msg-produced-media');
    h.replace();
    finish({ ok: false });
    await h.settle();
    expect(h.html()).not.toContain('chat-msg-produced-media');
  });
});

describe('supporting files of a web artifact package', () => {
  const PACKAGE = '/workspace/ui-artifacts/videostudio-web-comparison';
  const CLIPS = ['afterglow', 'coast', 'jelly', 'overview', 'perfume-v', 'read', 'read-v', 'squat-a', 'squat-b'];
  const STILLS = ['coast', 'glass', 'jelly', 'perfume', 'perfume-v', 'read', 'read-v', 'squat', 'squat-b', 'sun'];
  // The 27 outputs of the delivery this was reported on, in manifest order.
  const DELIVERY = [
    'DESIGN.md', 'artifact.json',
    ...CLIPS.map(name => `assets/${name}.mp4`), ...STILLS.map(name => `assets/${name}.webp`), 'assets/orkas.png',
    'index.html', 'orkas-app.json', 'studio.css', 'studio.js', '验证记录.md',
  ];
  const labels = (html: string) => Array.from(html.matchAll(/chat-msg-produced-label"[^>]*>([^<]*)</g), m => m[1]);
  const split = (html: string) => {
    const at = html.indexOf('<details');
    return at < 0 ? { top: labels(html), folded: [] as string[] }
      : { top: labels(html.slice(0, at)), folded: labels(html.slice(html.indexOf('</summary>'))) };
  };

  it('keeps the page and the notes on top and folds what the page loads into one counted row', () => {
    const { renderChips } = loadProducedRenderers();

    const html = renderChips(DELIVERY.map(file => `${PACKAGE}/${file}`));
    const { top, folded } = split(html);

    expect(top).toEqual(['DESIGN.md', 'index.html', '验证记录.md']);
    expect(folded).toHaveLength(24);
    expect(folded).toEqual(expect.arrayContaining(['artifact.json', 'orkas-app.json', 'studio.css', 'studio.js', 'overview.mp4', 'orkas.png']));
    expect(html).toContain('chat.produced_supporting_files|24');
    // Folded is not dropped: every output keeps an openable row in the bubble.
    expect(html.match(/data-produced-path="/g)).toHaveLength(27);
  });

  it('does not stack an inline player for each folded clip and image', () => {
    const h = footerHarness('Prototype is ready.', async () => null);

    h.mount([...DELIVERY.map(file => `${PACKAGE}/${file}`), '/workspace/cover.png']);

    expect(h.html()).not.toContain('<video');
    // The one image that is a result in its own right still gets its preview.
    expect(h.html().match(/<img\b/g)).toHaveLength(1);
    expect(h.html()).toContain('chat-media://local/workspace/cover.png');
  });

  // Without the manifest the same file types are the deliverable: card images
  // referenced by a preview page, and a coding task's own script and styles.
  it.each([
    ['card images beside a preview page', ['/w/xhs/preview.html', '/w/xhs/assets/card-1.png', '/w/xhs/assets/card-2.png']],
    ['a coding task', ['/w/snake/index.html', '/w/snake/index.js', '/w/snake/style.css']],
    ['a manifest with no page beside it', ['/w/pkg/artifact.json', '/w/pkg/assets/a.png', '/w/pkg/app.js']],
    ['generated media only', ['/w/cover.png', '/w/promo.mp4']],
    // The most common delivery by far. One folded row for one file saves
    // nothing and costs a click, so it must stay exactly as it was.
    ['a page whose only companion is the manifest', ['/w/pkg/index.html', '/w/pkg/DESIGN.md', '/w/pkg/artifact.json']],
  ])('folds nothing for %s', (_label, paths) => {
    const { renderChips, supportingFlags } = loadProducedRenderers();

    expect(supportingFlags(paths)).toEqual(paths.map(() => false));
    expect(renderChips(paths)).not.toContain('<details');
  });

  it('keeps an image exported beside the page, and a second page, on top', () => {
    const { supportingFlags } = loadProducedRenderers();
    const paths = ['artifact.json', 'index.html', 'pricing.html', 'preview.png', 'assets/hero.png', 'docs/handoff.pdf', 'fonts/inter.woff2']
      .map(file => `${PACKAGE}/${file}`);

    expect(supportingFlags(paths)).toEqual([true, false, false, false, true, false, true]);
  });

  it('leaves outputs outside the package folder alone', () => {
    const { supportingFlags } = loadProducedRenderers();

    expect(supportingFlags([
      `${PACKAGE}/artifact.json`, `${PACKAGE}/index.html`, `${PACKAGE}/studio.js`,
      '/workspace/report.md', '/workspace/export/chart.png', '/workspace/ui-artifacts/videostudio-web-comparison-notes/app.js',
    ])).toEqual([true, false, true, false, false, false]);
  });

  it('reads Windows paths the same way', () => {
    const { supportingFlags } = loadProducedRenderers();

    expect(supportingFlags([
      'C:\\work\\demo\\artifact.json', 'C:\\work\\demo\\index.html', 'C:\\work\\demo\\assets\\clip.mp4', 'C:\\work\\cover.png',
    ])).toEqual([true, false, true, false]);
  });
});
