// Pin the `:::dashboard` directive renderer behavior in
// `src/renderer/modules/utils.js`.
//
// Set A — shapes the renderer MUST handle:
//   - every component type (Stack / Grid / Card / Separator / Metric /
//     Chart / Table / Alert / Timeline / Code / Markdown / Image)
//   - nested trees (Stack wrapping Grid wrapping Metric)
//   - props enum coercion (gap=md, columns=3, tone=positive, level=warning)
//   - $-prefixed escaping in text (no regex-replacement footgun)
//
// Set B — shapes the renderer MUST NOT break:
//   - existing `:::chart-bar` directive still renders alongside `:::dashboard`
//   - plain markdown (headings, lists, tables) around a `:::dashboard` block
//     parses normally
//   - malformed JSON falls back to `.dashboard-parse-error` code block,
//     does NOT silently drop the block and does NOT throw
//   - unknown component `type` renders an inert `<div class="db-unknown">`
//     (no exception, surrounding tree continues)
//
// Per PC/CLAUDE.md §9 (LLM-output text munging): adding any guard / new
// component / new enum value requires extending these fixtures and
// keeping every prior fixture green.

import sharp from '../helpers/fixture-sharp';
import { describe, it, expect } from 'vitest';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const utils = require('../../src/renderer/modules/utils.js');
const { renderMarkdown, renderDashboard, _parseDashboardSpec } = utils as {
  renderMarkdown: (md: string) => string;
  renderDashboard: (spec: unknown) => string;
  _parseDashboardSpec: (body: string) => unknown;
};

function fence(spec: unknown): string {
  return '```fence-placeholder```\n\n:::dashboard\n' + JSON.stringify(spec) + '\n:::\n';
}

describe('renderDashboard — component coverage (set A)', () => {
  it('keeps the axis and points finite at both ends of the numeric range', () => {
    const data = [{ x: 'Low', y: -Number.MAX_VALUE }, { x: 'High', y: Number.MAX_VALUE }];
    const html = renderDashboard({ root: { type: 'Chart', props: { kind: 'line', data } } });
    expect(html).not.toMatch(/NaN|Infinity/);
    expect(html.match(/<circle /g)).toHaveLength(2);
    const ticks = [...html.matchAll(/class="db-chart-ylabel"[^>]*>([^<]*)</g)].map(m => Number(m[1]));
    expect(ticks).toEqual([-Number.MAX_VALUE, 0, Number.MAX_VALUE]);
  });

  it('renders the root wrapper with theme data attrs', () => {
    const html = renderDashboard({ schema_version: 1, theme: { color: 'brand', style: 'card' }, root: null });
    expect(html).toMatch(/class="dashboard"/);
    expect(html).toMatch(/data-theme-color="brand"/);
    expect(html).toMatch(/data-theme-style="card"/);
  });

  it('Stack: respects direction + gap', () => {
    const html = renderDashboard({ root: { type: 'Stack', props: { direction: 'horizontal', gap: 'lg' }, children: [] } });
    expect(html).toMatch(/data-direction="horizontal"/);
    expect(html).toMatch(/data-gap="lg"/);
  });

  it('Grid: clamps columns to 1..4 and applies gap', () => {
    const html = renderDashboard({ root: { type: 'Grid', props: { columns: 99, gap: 'sm' }, children: [] } });
    expect(html).toMatch(/data-columns="4"/);
    expect(html).toMatch(/data-gap="sm"/);
  });

  it('Card: emits title + tone', () => {
    const html = renderDashboard({ root: { type: 'Card', props: { title: 'Status', tone: 'warning' }, children: [] } });
    expect(html).toMatch(/data-tone="warning"/);
    expect(html).toContain('Status');
  });

  it('Separator: renders <hr>', () => {
    const html = renderDashboard({ root: { type: 'Separator' } });
    expect(html).toMatch(/<hr class="db-separator">/);
  });

  it('Metric: label / value / delta with tone', () => {
    const html = renderDashboard({ root: { type: 'Metric', props: { label: 'Revenue', value: '$164B', delta: '+18%', tone: 'positive' } } });
    expect(html).toContain('Revenue');
    expect(html).toContain('$164B');
    expect(html).toContain('+18%');
    expect(html).toMatch(/db-metric-delta[^>]*data-tone="positive"/);
  });

  it('Alert: level + title + body', () => {
    const html = renderDashboard({ root: { type: 'Alert', props: { level: 'error', title: 'Down', body: 'Check uplink' } } });
    expect(html).toMatch(/data-level="error"/);
    expect(html).toContain('class="db-alert-icon"');
    expect(html).toContain('class="db-alert-content"');
    expect(html).toContain('Down');
    expect(html).toContain('Check uplink');
  });

  it.each(['node', 'props'])('Alert: retains title and nested body from %s children', (location) => {
    const children = [{ type: 'Markdown', props: { text: '**完整内容** with details' } }];
    const node = { type: 'Alert', props: { title: '<Status>', ...(location === 'props' ? { children } : {}) },
      ...(location === 'node' ? { children } : {}) };
    const html = renderMarkdown(fence({ root: node }));
    expect(html).toContain('class="db-alert-title">&lt;Status&gt;</div>');
    expect(html).toContain('class="db-alert-body"');
    expect(html).toContain('<strong>完整内容</strong> with details');
    expect(html).not.toContain('<Status>');
  });

  it('Alert: explicit body keeps precedence over fallback children', () => {
    const html = renderDashboard({ root: { type: 'Alert', props: { title: 'Status', body: 'Authoritative body' },
      children: [{ type: 'Markdown', props: { text: 'Fallback duplicate' } }] } });
    expect(html).toContain('Authoritative body');
    expect(html).not.toContain('Fallback duplicate');
  });

  it('Alert: accepts common model-guess text aliases', () => {
    const html = renderDashboard({ root: { type: 'Alert', props: { level: 'warning', message: 'Quota near limit' } } });
    expect(html).toMatch(/data-level="warning"/);
    expect(html).toContain('Quota near limit');
    expect(html).not.toContain('db-alert-body');
  });

  it('Table: emits columns + rows with numeric alignment', () => {
    const html = renderDashboard({ root: { type: 'Table', props: {
      columns: [{ key: 'host', label: 'Host' }, { key: 'rtt', label: 'RTT', numeric: true }],
      rows: [{ host: '10.0.0.1', rtt: 12 }, { host: '10.0.0.2', rtt: 84 }],
    } } });
    expect(html).toContain('<th>Host</th>');
    expect(html).toContain('<th data-numeric="1">RTT</th>');
    expect(html).toContain('10.0.0.1');
    expect(html).toMatch(/<td data-numeric="1">12<\/td>/);
  });

  it('Timeline: enumerates items', () => {
    const html = renderDashboard({ root: { type: 'Timeline', props: { items: [
      { time: '09:00', label: 'Deploy', body: 'rollout v3.4' },
      { time: '09:12', label: 'Smoke OK' },
    ] } } });
    expect(html).toContain('09:00');
    expect(html).toContain('Deploy');
    expect(html).toContain('rollout v3.4');
    expect(html).toContain('Smoke OK');
  });

  it('Code: emits language attr', () => {
    const html = renderDashboard({ root: { type: 'Code', props: { lang: 'bash', code: 'ls -la' } } });
    expect(html).toMatch(/data-lang="bash"/);
    expect(html).toContain('ls -la');
  });

  it('Markdown: re-enters markdown renderer for nested text', () => {
    const html = renderDashboard({ root: { type: 'Markdown', props: { text: '## hi\n- one\n- two' } } });
    expect(html).toContain('<h2>hi</h2>');
    expect(html).toContain('<li>one');
    expect(html).toContain('<li>two');
  });

  it('Markdown: accepts `content` as an alias for `text` (model-guess shape)', () => {
    const html = renderDashboard({ root: { type: 'Markdown', props: { content: '## body\nparagraph' } } });
    expect(html).toContain('<h2>body</h2>');
    expect(html).toContain('paragraph');
  });

  it('Markdown: `text` wins when both fields are present', () => {
    const html = renderDashboard({ root: { type: 'Markdown', props: { text: 'from-text', content: 'from-content' } } });
    expect(html).toContain('from-text');
    expect(html).not.toContain('from-content');
  });

  it('Markdown: strips nested :::dashboard to prevent infinite recursion', () => {
    const html = renderDashboard({ root: { type: 'Markdown', props: { text: 'before\n:::dashboard\n{}\n:::\nafter' } } });
    expect(html).toContain('before');
    expect(html).toContain('after');
    // The stripped nested directive must not produce a second .dashboard wrap.
    expect(html.match(/class="dashboard"/g)).toHaveLength(1);
  });

  // Double-escaped line breaks (`\\n` in the JSON source → literal `\` `n`
  // after parse). Matching shapes become real breaks; look-alikes stay as is.
  it('Markdown: literal \\n\\n from double-escaped JSON becomes paragraph breaks', () => {
    const text = '**小范围试点：**甚至可能偏正面。\\n\\n**大范围持有：**估值也可能承压。';
    const html = renderDashboard({ root: { type: 'Markdown', props: { text } } });
    expect(html).not.toContain('\\n');
    expect((html.match(/<p>/g) || []).length).toBe(2);
    expect(html).toContain('<strong>大范围持有：</strong>');
  });

  it('Markdown: literal \\n before list markers becomes a list', () => {
    const text = '要点：\\n- 第一条\\n- 第二条';
    const html = renderDashboard({ root: { type: 'Markdown', props: { text } } });
    expect(html).toContain('<li>第一条');
    expect(html).toContain('<li>第二条');
  });

  it('Markdown: a one-line fence with literal \\n becomes a real code block', () => {
    const text = '示例：\\n```js\\nconst a = 1;\\n```';
    const html = renderDashboard({ root: { type: 'Markdown', props: { text } } });
    expect(html).toContain('const a = 1;');
    expect(html).not.toContain('\\n');
  });

  it('Markdown look-alike: literal \\n inside inline code stays as written', () => {
    const text = '换行写成 `\\n`，不要写成 `\\\\n`。\\n\\n第二段。';
    const html = renderDashboard({ root: { type: 'Markdown', props: { text } } });
    expect(html).toContain('<code>\\n</code>');
    expect(html).toContain('第二段');
  });

  it('Markdown look-alike: a Windows path with \\n is not split', () => {
    const text = '日志在 C:\\new\\notes.txt 里';
    const html = renderDashboard({ root: { type: 'Markdown', props: { text } } });
    expect(html).toContain('C:\\new\\notes.txt');
  });

  it('preserves Windows paths alongside escaped paragraphs in Markdown and Alert', () => {
    for (const type of ['Markdown', 'Alert']) {
      const text = '路径 C:\\new\\notes.txt。\\n\\n另见 D:\\work\\notes.txt\\n\\n**结束**';
      const html = renderDashboard({ root: { type, props: { text } } });
      expect(html).toContain('C:\\new\\notes.txt');
      expect(html).toContain('D:\\work\\notes.txt');
      for (const suffix of ['\\r\\n\\r\\n后文', '\\n**状态**']) {
        const body = '说明。\\n\\nD:\\work\\notes.txt' + suffix;
        const mixed = renderDashboard({ root: { type, props: { text: body } } });
        expect(mixed).toContain('D:\\work\\notes.txt');
        expect(mixed).not.toContain('\\r');
        expect(mixed).not.toContain('txt\\n');
      }
      expect(html).not.toContain('\\n\\n');
      expect(html).toContain('结束');
    }
  });

  it('Markdown look-alike: text with real newlines keeps its literal \\n', () => {
    const text = '第一行\n正则 a\\nb 匹配换行。\\n';
    const html = renderDashboard({ root: { type: 'Markdown', props: { text } } });
    expect(html).toContain('a\\nb');
  });

  it('Alert: literal \\n\\n in body no longer shows verbatim', () => {
    const html = renderDashboard({ root: { type: 'Alert', props: { level: 'warning', title: 't', body: '第一句。\\n\\n第二句。' } } });
    expect(html).not.toContain('\\n');
    expect(html).toContain('第二句。');
  });

  it('Image: src + alt + caption', () => {
    const html = renderDashboard({ root: { type: 'Image', props: { src: 'https://x.test/a.png', alt: 'A', caption: 'fig 1' } } });
    expect(html).toContain('src="https://x.test/a.png"');
    expect(html).toContain('alt="A"');
    expect(html).toContain('fig 1');
  });

  it('Chart bar: emits one <rect> per data point', () => {
    const html = renderDashboard({ root: { type: 'Chart', props: { kind: 'bar', data: [
      { x: 'a', y: 3 }, { x: 'b', y: 5 }, { x: 'c', y: 1 },
    ] } } });
    expect(html).toMatch(/data-kind="bar"/);
    expect((html.match(/<rect /g) || []).length).toBe(3);
  });

  it('Chart line: emits a <path class="db-chart-line">', () => {
    const html = renderDashboard({ root: { type: 'Chart', props: { kind: 'line', data: [
      { x: 't0', y: 0 }, { x: 't1', y: 4 },
    ] } } });
    expect(html).toMatch(/class="db-chart-line"/);
  });

  it('Chart bar: keeps every signed bar inside the plot without changing its value', () => {
    // Users must see the full first and last category, including negative
    // values. The zero line is shared and equal magnitudes have equal heights.
    const html = renderDashboard({ root: { type: 'Chart', props: { kind: 'bar', data: [
      { x: 'Negative', y: -10 }, { x: 'Zero', y: 0 }, { x: 'Positive', y: 10 },
    ] } } });
    const bars = [...html.matchAll(/<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/g)]
      .map(m => ({ x: Number(m[1]), y: Number(m[2]), width: Number(m[3]), height: Number(m[4]) }));
    const axis = html.match(/<line x1="([\d.-]+)" y1="[\d.-]+" x2="([\d.-]+)" y2="[\d.-]+" class="db-chart-axis"/)!;
    expect(bars).toHaveLength(3);
    expect(bars.every(bar => bar.x >= Number(axis[1]) && bar.x + bar.width <= Number(axis[2]))).toBe(true);
    expect(bars[0].height).toBeGreaterThan(0);
    expect(bars[0].height).toBeCloseTo(bars[2].height, 2);
    expect(bars[1].height).toBe(0);
    expect(bars[0].y).toBeCloseTo(bars[2].y + bars[2].height, 2);
    for (const label of ['Negative', 'Zero', 'Positive']) expect(html).toContain(label);
  });

  describe('desktop dashboard series', () => {
    const renderer = utils;
    it.each([[100], [100, 0], [99999, 1], [1, 99999], [1e12, 1], [60, 40]].map(values => ({ values })))(
      'paints the whole pie and keeps the original legend for $values', async ({ values }) => {
        const data = values.map((value, i) => ({ label: 'Category ' + i, value }));
        const html = renderer.renderMarkdown(fence({ root: { type: 'Chart', props: { kind: 'pie', data } } }));
        const svg = html.match(/<svg\b[^>]*>[\s\S]*?<\/svg>/)[0];
        const positive = data.filter(d => d.value > 0);
        expect(html.match(/class="db-chart-slice"/g)).toHaveLength(positive.length);
        for (const { label, value } of positive) {
          expect(html).toContain(label + ' <span class="db-chart-val">' + value + '</span>');
        }
        // SVG paths can exist with zero painted area. Check the rendered 90%-diameter disk.
        const alpha: Buffer = await sharp(Buffer.from(svg))
          .resize(200, 200).ensureAlpha().extractChannel(3).raw().toBuffer();
        const filled = alpha.filter(pixel => pixel >= 128).length;
        expect(Math.abs(filled - Math.PI * 90 ** 2)).toBeLessThan(300);
      },
    );

    function chart(kind: string, values: unknown[]): string {
      const data = values.map((y, i) => ({ x: 'T' + i, y }));
      return renderer.renderMarkdown(fence({ schema_version: 1, root: { type: 'Chart', props: { kind, data } } }));
    }

    it.each(['line', 'area', 'bar'])('distinguishes missing samples from zero in %s', kind => {
      const html = chart(kind, [1, 0, null, '2', 3]);
      expect(html).toContain('T2');
      expect(html).toContain('—');
      expect(html).not.toMatch(/NaN|Infinity/);
      if (kind === 'bar') {
        expect(html.match(/<rect /g)).toHaveLength(4);
        expect(html).toContain('height="0.00"');
      } else {
        const lines = [...html.matchAll(/<path d="([^"]+)" class="db-chart-line"/g)].map(m => m[1]).join(' ');
        expect(lines.match(/M/g)).toHaveLength(2);
        expect(lines.match(/L/g)).toHaveLength(2);
        if (kind === 'area') expect(html.match(/class="db-chart-area"/g)).toHaveLength(2);
      }
    });

    it('keeps isolated measurements visible even in an area series', () => {
      for (const values of [[7], [undefined, ' ', -2, false, []], [0, null, 3]]) {
        const html = chart('area', values);
        expect(html.match(/<circle /g)).toHaveLength(values.length === 3 ? 2 : 1);
        expect(html).not.toContain('class="db-chart-area"');
      }
    });

    it('does not invent a scale or measurements for an entirely missing series', () => {
      const html = chart('line', [null, '', 'unavailable']);
      expect(html).not.toMatch(/<circle |db-chart-ylabel|db-chart-line/);
      expect(html).toContain('—');
      for (const x of ['T0', 'T1', 'T2']) expect(html).toContain(x);
    });
  });

  it('keeps Y ticks distinct for small fractions and signed series', () => {
    for (const [lo, hi] of [[0, 0.02], [-0.02, 0.02], [-0.001, 0], [0, 2e-8], [0, 20]]) {
      const data = [{ x: 'a', y: lo }, { x: 'b', y: hi }];
      const html = renderDashboard({ root: { type: 'Chart', props: { kind: 'line', data } } });
      const ticks = [...html.matchAll(/class="db-chart-ylabel"[^>]*>([^<]*)</g)].map(m => Number(m[1]));
      expect(ticks).toEqual([lo, (lo + hi) / 2, hi]);
    }
  });

  it('Chart pie: emits one slice per item and a legend', () => {
    const html = renderDashboard({ root: { type: 'Chart', props: { kind: 'pie', data: [
      { label: 'A', value: 1 }, { label: 'B', value: 2 }, { label: 'C', value: 3 },
    ] } } });
    expect((html.match(/db-chart-slice/g) || []).length).toBe(3);
    expect(html).toContain('class="db-chart-legend"');
  });

  it('Chart pie: a single category paints a complete disk and retains its legend', () => {
    const html = renderDashboard({ root: { type: 'Chart', props: { kind: 'pie', data: [
      { label: 'Complete', value: 100 },
    ] } } });
    const path = html.match(/<path d="([^"]+)" class="db-chart-slice"/)![1];
    // One SVG arc with identical endpoints paints nothing. Opposing endpoints
    // joined by two arcs cover the circle, without inventing another category.
    const start = path.match(/^M([\d.-]+),([\d.-]+)/)!;
    const arcs = [...path.matchAll(/A([\d.-]+),([\d.-]+) 0 1 1 ([\d.-]+),([\d.-]+)/g)];
    expect(arcs).toHaveLength(2);
    expect(Number(arcs[0][1])).toBeGreaterThan(0);
    expect(Number(arcs[0][1])).toBe(Number(arcs[0][2]));
    expect(Math.hypot(Number(arcs[0][3]) - Number(start[1]), Number(arcs[0][4]) - Number(start[2])))
      .toBeCloseTo(2 * Number(arcs[0][1]), 2);
    expect(arcs[1].slice(1, 3)).toEqual(arcs[0].slice(1, 3));
    expect(arcs[1].slice(3)).toEqual(start.slice(1));
    expect((html.match(/class="db-chart-slice"/g) || [])).toHaveLength(1);
    expect(html).toContain('Complete');
    expect(html).toContain('>100</span>');
  });

  it('nested tree: Stack → Grid → Metric × 3', () => {
    const html = renderDashboard({ root: { type: 'Stack', props: { gap: 'md' }, children: [
      { type: 'Grid', props: { columns: 3 }, children: [
        { type: 'Metric', props: { label: 'A', value: '1' } },
        { type: 'Metric', props: { label: 'B', value: '2' } },
        { type: 'Metric', props: { label: 'C', value: '3' } },
      ] },
    ] } });
    expect((html.match(/db-metric"/g) || []).length).toBe(3);
    expect(html).toMatch(/data-columns="3"/);
  });

  it('children nested under props (React-style) still render', () => {
    const html = renderDashboard({ root: { type: 'Stack', props: { gap: 'md', children: [
      { type: 'Card', props: { children: [
        { type: 'Metric', props: { label: 'Stars', value: '103k' } },
      ] } },
      { type: 'Grid', props: { columns: 2, children: [
        { type: 'Metric', props: { label: 'A', value: '1' } },
        { type: 'Metric', props: { label: 'B', value: '2' } },
      ] } },
    ] } } });
    expect((html.match(/db-metric"/g) || []).length).toBe(3);
    expect(html).toContain('Stars');
    expect(html).toContain('103k');
    expect(html).toMatch(/data-columns="2"/);
  });

  it('node-level children win over props.children when both present', () => {
    const html = renderDashboard({ root: { type: 'Card', props: { children: [
      { type: 'Metric', props: { label: 'FromProps', value: 'x' } },
    ] }, children: [
      { type: 'Metric', props: { label: 'FromNode', value: 'y' } },
    ] } });
    expect(html).toContain('FromNode');
    expect(html).not.toContain('FromProps');
  });

  it('Alert: renders child nodes as body when no text prop is present', () => {
    const html = renderDashboard({ root: { type: 'Alert', props: { level: 'info', children: [
      { type: 'Markdown', props: { text: '**one-liner** summary' } },
    ] } } });
    expect(html).toMatch(/data-level="info"/);
    expect(html).toContain('class="db-alert-body"');
    expect(html).toContain('<strong>one-liner</strong>');
    expect(html).toContain('summary');
  });
});

describe('renderDashboard — defensive / unknown shapes (set A safety)', () => {
  it('unknown component type → inert placeholder, no throw', () => {
    const html = renderDashboard({ root: { type: 'Nonsense', props: {} } });
    expect(html).toContain('class="db-unknown"');
    expect(html).toContain('data-type="Nonsense"');
  });

  it('missing props on Metric → still renders empty fields, no throw', () => {
    expect(() => renderDashboard({ root: { type: 'Metric' } })).not.toThrow();
  });

  it('non-object spec → empty string', () => {
    expect(renderDashboard(null)).toBe('');
    expect(renderDashboard(42)).toBe('');
  });

  it('escapes HTML in user-supplied text', () => {
    const html = renderDashboard({ root: { type: 'Metric', props: { label: '<script>x</script>', value: '"q"' } } });
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&quot;q&quot;');
  });

  it('handles $ in value without regex-replacement breakage', () => {
    const html = renderDashboard({ root: { type: 'Metric', props: { label: 'Cost', value: '$1,234' } } });
    expect(html).toContain('$1,234');
  });

  it('empty Alert → no blank colored block', () => {
    const html = renderDashboard({ root: { type: 'Alert', props: { level: 'info' } } });
    expect(html).toContain('class="dashboard"');
    expect(html).not.toContain('class="db-alert"');
    expect(html).not.toContain('class="db-alert-icon"');
  });
});

describe('_parseDashboardSpec — tolerant parse (matching + look-alike non-matching)', () => {
  it('strict-valid JSON parses unchanged', () => {
    expect(_parseDashboardSpec('{"root":{"type":"Separator"}}'))
      .toEqual({ root: { type: 'Separator' } });
  });

  it('repair 1: one extra trailing `}` after the root close', () => {
    expect(_parseDashboardSpec('{"a":1}\n}')).toEqual({ a: 1 });
  });

  it('repair 1: trailing prose after a complete object is dropped', () => {
    expect(_parseDashboardSpec('{"a":1}\n\nhope this helps!')).toEqual({ a: 1 });
  });

  it('repair 2: truncated tail gets the missing closers appended (innermost first)', () => {
    expect(_parseDashboardSpec('{"a":1,"b":[1,2')).toEqual({ a: 1, b: [1, 2] });
  });

  it('string-aware: a `}` inside a string value never shifts the depth count', () => {
    // Without string-awareness the brace in the body would be counted as a
    // close and the real extra `}` would be mis-located.
    expect(_parseDashboardSpec('{"body":"done 100% } ok"}\n}'))
      .toEqual({ body: 'done 100% } ok' });
  });

  it('escaped quote inside a string does not end the string early', () => {
    expect(_parseDashboardSpec('{"q":"a\\"b"}\n}')).toEqual({ q: 'a"b' });
  });

  it('quote repair: unescaped quote pair inside a string value is escaped', () => {
    const body = `{"root":{"type":"Table","props":{"columns":[{"key":"title","label":"标题"}],"rows":[{"title":"【TF家族练习生】挑战给爸爸打电话说出"我爱你""}]}}}`;
    expect(_parseDashboardSpec(body)).toEqual({
      root: {
        type: 'Table',
        props: {
          columns: [{ key: 'title', label: '标题' }],
          rows: [{ title: '【TF家族练习生】挑战给爸爸打电话说出"我爱你"' }],
        },
      },
    });
  });

  it('repair: extra child-closing brace before the next sibling is dropped', () => {
    const body = `{
"root": { "type": "Stack", "children": [
{ "type": "Table", "props": { "columns": [{"key":"x","label":"X"}], "rows": [{"x":"A"}] } } },
{ "type": "Table", "props": { "columns": [{"key":"y","label":"Y"}], "rows": [{"y":"B"}] } } }
] }
}`;
    expect(_parseDashboardSpec(body)).toEqual({
      root: {
        type: 'Stack',
        children: [
          { type: 'Table', props: { columns: [{ key: 'x', label: 'X' }], rows: [{ x: 'A' }] } },
          { type: 'Table', props: { columns: [{ key: 'y', label: 'Y' }], rows: [{ y: 'B' }] } },
        ],
      },
    });
  });

  it('non-matching: leading non-JSON garbage is NOT repaired → undefined', () => {
    expect(_parseDashboardSpec('not { valid: json }')).toBeUndefined();
  });

  it('non-matching: empty / whitespace body → undefined', () => {
    expect(_parseDashboardSpec('   ')).toBeUndefined();
    expect(_parseDashboardSpec('')).toBeUndefined();
  });

  it('non-matching: irreparable junk → undefined (caller shows fallback)', () => {
    expect(_parseDashboardSpec('{{{')).toBeUndefined();
  });
});

describe('renderMarkdown integration — set B (must not break existing surfaces)', () => {
  const workBuddySpec = {
    schema_version: 1,
    root: {
      type: 'Stack',
      props: { gap: 'md' },
      children: [
        {
          type: 'Grid',
          props: { columns: 3 },
          children: [
            { type: 'Metric', props: { label: '内测期留存率', value: '~60%', tone: 'positive' } },
            { type: 'Metric', props: { label: 'PC端月访问量', value: '885万', tone: 'positive' } },
            { type: 'Metric', props: { label: '全平台DAU(估)', value: '1300万+', tone: 'positive' } },
          ],
        },
        { type: 'Separator', props: {} },
        {
          type: 'Alert',
          props: {
            level: 'info',
            children: [
              {
                type: 'Markdown',
                props: {
                  text: '以上为公开报道汇总，非腾讯官方精确披露。',
                },
              },
            ],
          },
        },
      ],
    },
  };

  it(':::chart-bar still renders alongside :::dashboard', () => {
    const md = ':::chart-bar\n[{"label":"x","value":5}]\n:::\n\n:::dashboard\n' +
      JSON.stringify({ root: { type: 'Metric', props: { label: 'A', value: '1' } } }) + '\n:::';
    const html = renderMarkdown(md);
    expect(html).toContain('chart-bar-container');
    expect(html).toContain('db-metric');
  });

  it('plain markdown around a dashboard block parses normally', () => {
    const md = '# Title\n\nSome **bold** text.\n\n' +
      ':::dashboard\n' + JSON.stringify({ root: { type: 'Separator' } }) + '\n:::\n\n' +
      '- item 1\n- item 2\n';
    const html = renderMarkdown(md);
    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('db-separator');
    expect(html).toContain('<li>item 1');
  });

  it('dashboard JSON emitted as a json code fence renders as a dashboard', () => {
    const md = '基于公开资料搜索，以下是关于 WorkBuddy 用户留存的全景分析。\n\n```json\n' +
      JSON.stringify(workBuddySpec, null, 2) +
      '\n```\n\n---\n\n## 一、已知的留存相关数据';
    const html = renderMarkdown(md);
    expect(html).toMatch(/class="dashboard"/);
    expect(html).toContain('内测期留存率');
    expect(html).toContain('1300万+');
    expect(html).toContain('以上为公开报道汇总');
    expect(html).toContain('<h2>一、已知的留存相关数据</h2>');
    expect(html).not.toContain('<pre><code>');
  });

  it('dashboard JSON still renders when a json fence opener misses the newline before JSON', () => {
    const md = '```json' + JSON.stringify(workBuddySpec, null, 2) + '\n```';
    const html = renderMarkdown(md);
    expect(html).toMatch(/class="dashboard"/);
    expect(html).toContain('内测期留存率');
    expect(html).toContain('以上为公开报道汇总');
    expect(html).not.toContain('<pre><code>');
  });

  it('dashboard JSON still renders when the fence info string is the JSON itself', () => {
    const md = '```' + JSON.stringify(workBuddySpec, null, 2) + '\n```';
    const html = renderMarkdown(md);
    expect(html).toMatch(/class="dashboard"/);
    expect(html).toContain('PC端月访问量');
    expect(html).not.toContain('<pre><code>');
  });

  it('dashboard directive accepts an inner json code fence', () => {
    const md = ':::dashboard\n```json\n' + JSON.stringify(workBuddySpec) + '\n```\n:::';
    const html = renderMarkdown(md);
    expect(html).not.toContain('dashboard-parse-error');
    expect(html.match(/class="dashboard"/g)).toHaveLength(1);
    expect(html).toContain('PC端月访问量');
  });

  it('standalone dashboard JSON block renders when the model omits fences', () => {
    const md = '# WorkBuddy 用户留存深度分析\n\n' +
      JSON.stringify(workBuddySpec, null, 2) +
      '\n\n## 一、已知的留存相关数据';
    const html = renderMarkdown(md);
    expect(html).toContain('<h1>WorkBuddy 用户留存深度分析</h1>');
    expect(html).toMatch(/class="dashboard"/);
    expect(html).toContain('全平台DAU(估)');
    expect(html).toContain('<h2>一、已知的留存相关数据</h2>');
  });

  it('ordinary json code blocks stay as code', () => {
    const md = '```json\n{"root":{"type":"NotDashboard"},"value":1}\n```';
    const html = renderMarkdown(md);
    expect(html).toContain('<pre><code>');
    expect(html).toContain('&quot;NotDashboard&quot;');
    expect(html).not.toMatch(/class="dashboard"/);
  });

  it('ordinary same-line fenced json stays code when it is not dashboard-shaped', () => {
    const md = '```json{"root":{"type":"NotDashboard"},"value":1}\n```';
    const html = renderMarkdown(md);
    expect(html).toContain('<pre><code>');
    expect(html).not.toMatch(/class="dashboard"/);
  });

  it('malformed JSON in :::dashboard falls back to code-view, no throw', () => {
    const md = ':::dashboard\nnot { valid: json }\n:::';
    const html = renderMarkdown(md);
    expect(html).toContain('dashboard-parse-error');
    // raw body is preserved (HTML-escaped) so the user can copy it
    expect(html).toContain('not { valid: json }');
    // and NO .dashboard wrapper was emitted
    expect(html).not.toMatch(/class="dashboard"/);
  });

  it('extra trailing `}` (the DeepSeek miscount) still renders the dashboard', () => {
    // Reproduces the field report: a structurally complete tree with one
    // surplus `}` after the root close. Strict JSON.parse rejects it; the
    // repair drops the trailing brace so the Alert renders instead of
    // collapsing to a raw code-view block.
    const md = ':::dashboard\n' +
      '{\n"schema_version": 1,\n' +
      '"root": { "type": "Stack", "props": { "gap": "md" }, "children": [\n' +
      '{ "type": "Alert", "props": { "level": "warning", "title": "Funding", "body": "x" } }\n' +
      '] } }\n}\n:::';
    const html = renderMarkdown(md);
    expect(html).not.toContain('dashboard-parse-error');
    expect(html).toMatch(/class="dashboard"/);
    expect(html).toMatch(/data-level="warning"/);
    expect(html).toContain('Funding');
  });

  it('missing child object close before parent array still renders the dashboard', () => {
    const md = `:::dashboard
{
"schema_version": 1,
"root": { "type": "Stack", "props": { "gap": "md" }, "children": [
{ "type": "Grid", "props": { "columns": 3 }, "children": [
{ "type": "Metric", "props": { "label": "内测期留存率", "value": "~60%", "tone": "positive" } },
{ "type": "Metric", "props": { "label": "PC端月访问量", "value": "885万", "tone": "positive" } },
{ "type": "Metric", "props": { "label": "全平台DAU(估)", "value": "1300万+", "tone": "positive" } }
]},
{ "type": "Separator", "props": {} },
{ "type": "Alert", "props": { "level": "info", "children": [ { "type": "Markdown", "props": { "text": "以上为公开报道汇总，非腾讯官方精确披露。" } } ] }
]
}
}
:::`;
    const html = renderMarkdown(md);
    expect(html).not.toContain('dashboard-parse-error');
    expect(html).toMatch(/class="dashboard"/);
    expect(html).toContain('内测期留存率');
    expect(html).toContain('以上为公开报道汇总');
  });

  it('unescaped quotes inside a dashboard string still render the dashboard', () => {
    const md = `:::dashboard
{"root":{"type":"Table","props":{"columns":[{"key":"title","label":"标题"}],"rows":[{"title":"【TF家族练习生】挑战给爸爸打电话说出"我爱你""}]}}}
:::`;
    const html = renderMarkdown(md);
    expect(html).not.toContain('dashboard-parse-error');
    expect(html).toContain('class="db-table"');
    expect(html).toContain('说出&quot;我爱你&quot;');
  });

  it('extra child-closing brace between dashboard siblings still renders the dashboard', () => {
    const md = `:::dashboard
{
"schema_version": 1,
"root": { "type": "Stack", "children": [
{ "type": "Table", "props": { "columns": [{"key":"x","label":"X"}], "rows": [{"x":"A"}] } } },
{ "type": "Table", "props": { "columns": [{"key":"y","label":"Y"}], "rows": [{"y":"B"}] } } }
] }
}
:::`;
    const html = renderMarkdown(md);
    expect(html).not.toContain('dashboard-parse-error');
    expect(html).toMatch(/class="dashboard"/);
    expect((html.match(/class="db-table"/g) || []).length).toBe(2);
    expect(html).toContain('<td>A</td>');
    expect(html).toContain('<td>B</td>');
  });

  it('double-escaped \\n in a dashboard Markdown card renders as paragraphs (2026-12-13 case)', () => {
    // Source JSON carries `\\n` (escaped twice), exactly as the model wrote it.
    const md = String.raw`:::dashboard
{"schema_version":1,"root":{"type":"Stack","props":{"gap":"md"},"children":[{"type":"Card","props":{"title":"对股票的含义","tone":"neutral"},"children":[{"type":"Markdown","props":{"text":"**小范围试点：**甚至可能偏正面。\\n\\n**大范围由英伟达出资并持有设备：**估值也可能承压。"}}]}]}}
:::`;
    const html = renderMarkdown(md);
    expect(html).not.toContain('dashboard-parse-error');
    expect(html).not.toContain('\\n');
    expect(html).toContain('<strong>大范围由英伟达出资并持有设备：</strong>');
  });

  it('unclosed :::dashboard at end of doc → not a dashboard, body kept', () => {
    const md = ':::dashboard\n{ "root": null }\n';
    const html = renderMarkdown(md);
    // The regex requires a closing :::, so an unclosed block stays as text.
    expect(html).not.toMatch(/class="dashboard"/);
    // The literal `:::dashboard` line ends up as paragraph text — that's fine,
    // the test pins the no-crash + no-wrong-render behavior, not the verbatim
    // pre-paragraph output (markdown phase 2 may shape it).
    expect(html.length).toBeGreaterThan(0);
  });
});
