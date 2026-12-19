import { describe, expect, it } from 'vitest';

const { renderMarkdown } = require('../../src/renderer/modules/utils.js');

// A streamed prefix must keep the established renderer's interpretation even
// when the next token retroactively closes syntax or suppresses earlier media.
// Real DOMPurify/context parsing and live-node continuity are covered by the
// owning chat_e2e_streaming_markdown browser cases.
const scenarios = [
  ['nested lists and quotes', '# Plan\n\n- one\n  - child\n\n  3. nested\n- [x] done\n\n> quote\n> second\n\nend'],
  ['growing tables', '| A | B |\n| :--- | ---: |\n| **one** | `two` |\n| three | four |\n\nend'],
  ['unequal fences and inline code', 'Mention ```` ``` ````.\n\n````js\n```\n$x$\n<div>literal</div>\n````\n\nend'],
  ['code spanning blank lines', 'before `one\n\ntwo` after\n\n```text\none\n\ntwo\n```'],
  ['math and currency', 'Cost $50 / $100.\n\n$$a\n\n+b$$\n\\[c\n+d\\]\n\\(e+f\\) and $g$ and `$h$`'],
  ['media dedup across blocks', '[image](chat-media://fixture/image.png)\n\ntext\n\n![image](chat-media://fixture/image.png)'],
  ['raw HTML context', 'before\n\n<div class="box">\n\n**inside**\n\n</div>\n\nend'],
  ['frontmatter and directives', '---\ntitle: sample\n---\n# Result\n\n:::chart-bar\n[{"label":"A","value":2}]\n:::'],
  ['protected block indexes shift', 'before $a$\n\n`$b$`\n\n$$c$$\n\n```txt\nx\n```'],
];

describe('streamed Markdown block compatibility', () => {
  it.each(['directive', 'json-fence', 'standalone'])('keeps the source and surrounding reply when a %s dashboard cannot be rendered', kind => {
    const sources = [
      '{"root":' + '{"type":"Stack","children":['.repeat(10_000)
        + '{"type":"Markdown","props":{"text":"<deep & leaf>"}}' + ']}'.repeat(10_000) + '}',
      '{"root":{"type":"Grid","props":{"columns":{"toString":null,"valueOf":null}}}}',
      '{"root":{"type":"Metric","props":{"value":{"toString":null}}}}',
    ];
    for (const source of sources) {
      const body = kind === 'directive' ? `:::dashboard\n${source}\n:::`
        : kind === 'json-fence' ? `\`\`\`json\n${source}\n\`\`\`` : source;
      const markdown = `Before\n\n${body}\n\nAfter`;
      const cache: any = {};
      for (const blockCache of [undefined, cache]) {
        let html = '';
        expect(() => { html = renderMarkdown(markdown, blockCache); }).not.toThrow();
        expect(html).toContain('<p>Before</p>');
        expect(html).toContain('<p>After</p>');
        expect(html).toContain('dashboard-render-error');
        expect(html).toContain(source.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
        if (blockCache) expect(blockCache.blocks.join('')).toBe(html);
      }
      expect(renderMarkdown('Recovered `$x$` and $y$', cache)).toBe(renderMarkdown('Recovered `$x$` and $y$'));
    }
  });

  it.each(scenarios)('preserves %s through every split and replacement', (_name, source) => {
    const cache: any = {};
    for (let end = 1; end <= source.length; end++) {
      const prefix = source.slice(0, end);
      expect(renderMarkdown(prefix, cache), `prefix ${end}`).toBe(renderMarkdown(prefix));
      expect(cache.blocks.join('')).toBe(renderMarkdown(prefix));
    }
    for (const replacement of ['replacement $z$', source.slice(0, 15), source, '']) {
      expect(renderMarkdown(replacement, cache)).toBe(renderMarkdown(replacement));
    }
  });

  it('waits for resolved chat media without changing standalone document paths', () => {
    const cache = {};
    for (const file of ['sales-weekly/versions/demo.mp4', 'cover.png', './take.wav']) {
      for (const prefix of ['', '!']) {
        const source = prefix + '[演示](' + file + ')';
        const preview = renderMarkdown(source, cache);
        expect(preview).toContain('演示');
        expect(preview).not.toContain('src=');
        expect(renderMarkdown(source)).toContain('src="' + file + '"');
        expect(renderMarkdown(prefix + '[演示](chat-media://local/dir/' + file + ')', cache))
          .toContain('src="chat-media://local/dir/' + file + '"');
      }
    }
    for (const source of ['[cut](/Users/test/a.mp4)', '![clip](https://example.test/a.webm)',
      '[clip](sandbox:/Users/test/a.mp4)', '![absolute](chat-media://cid/clip.mp4)']) {
      expect(renderMarkdown(source, cache)).toBe(renderMarkdown(source));
    }
  });

  it('keeps code literal and deduplicates a link and embed when the media URL arrives', () => {
    const cache = {};
    const partial = '[cut](chat-media://local/tmp/clip';
    const code = '`' + partial + '`';
    expect(renderMarkdown(code, cache)).toContain(partial);
    expect(renderMarkdown(partial)).toContain(partial);
    expect(renderMarkdown(partial, cache)).not.toContain('chat-media:');
    const pair = '[cut](clip.mp4)\n\n![cut](clip.mp4)';
    const preview = renderMarkdown(pair, cache);
    expect(preview.match(/cut/g)).toHaveLength(1);
    expect(preview).not.toContain('<video');
    const resolved = pair.replaceAll('clip.mp4', 'chat-media://local/tmp/clip.mp4?v=1');
    expect(renderMarkdown(resolved, cache).match(/<video /g)).toHaveLength(1);
    expect(renderMarkdown(resolved, cache)).toBe(renderMarkdown(resolved));
  });

  it('retains only the current document as a reply grows and is replaced', () => {
    const cache: any = {};
    const prefix = '# Stable\n\nParagraph **one**.\n\n';
    for (let i = 0; i < 120; i++) renderMarkdown(prefix + `tail-${i}`, cache);
    const retained = [...cache.inline.keys(), ...cache.sanitized.keys()].join('\n');
    expect(retained).toContain('tail-119');
    expect(retained).not.toContain('tail-118');
    renderMarkdown('Replacement', cache);
    expect([...cache.inline.keys(), ...cache.sanitized.keys()].join('\n')).not.toContain('Stable');
    renderMarkdown('', cache);
    expect(cache.inline.size + cache.sanitized.size + cache.blocks.length).toBe(0);
  });
});
