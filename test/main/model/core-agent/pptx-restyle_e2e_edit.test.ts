import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { createOfficeTools } from '../../../../src/main/model/core-agent/office-tools';

// 2026-12-05 (requester decision): ppt-craft tells PptMaker to restyle an
// existing deck after another deck by `set` on `/theme` with the create_pptx
// theme fields and `set` on each `/slide[N]` `background`, plus native shapes,
// on a working copy. The sentence is only true if edit_office does exactly that
// on the bundled OfficeCLI (desktop macOS and Windows only). Since 2026-12-06 it
// names the accepted fields, East Asian fonts included, and warns against the
// theme.* names office_read reports, which OfficeCLI refuses.
describe.skipIf(!['darwin', 'win32'].includes(process.platform))('Restyling an existing deck with edit_office', () => {
  let workspace = '';

  beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-pptx-restyle-')); });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });

  function tool(name: string) {
    const found = createOfficeTools({ userId: 'pptx-restyle-fixture', extraRoots: [workspace],
      creationStateDir: path.join(workspace, '.creation-state') }).find(candidate => candidate.name === name);
    if (!found) throw new Error(`missing ${name}`);
    return found;
  }

  it('sets the theme fonts and colors, a slide background and a motif on a working copy without changing a native chart', async () => {
    const created = await tool('create_pptx').execute({ path: 'draft.pptx', preview: false,
      theme: { headingFont: 'Georgia', dk1: '1B5E20' },
      slides: [{ title: '产线视觉质检', body: 'Jetson Orin NX\n缺陷知识图谱' }, { title: '试点结果', body: '漏检率 0.4%', charts: [{ type: 'column', data: '漏检率:3.2,0.4', categories: '修复前,修复后', x: '7in', y: '2.2in', width: '5in', height: '3in' }] }],
    }, { workingDir: workspace, state: {} });
    expect(created.isError, created.content).toBeUndefined();
    // A user-supplied source, not this conversation's own deck.
    fs.renameSync(path.join(workspace, 'draft.pptx'), path.join(workspace, 'source.pptx'));
    const before = fs.readFileSync(path.join(workspace, 'source.pptx'));

    const result = await tool('edit_office').execute({ path: 'source.pptx', output_path: 'restyled.pptx', preview: false,
      operations: [
        { action: 'set', path: '/theme', props: { headingFont: 'Arial', bodyFont: 'Arial',
          'headingFont.ea': 'Microsoft YaHei', 'bodyFont.ea': 'DengXian', dk1: '1F2A44', accent1: 'C8102E' } },
        { action: 'set', path: '/slide[1]', props: { background: '1F2A44' } },
        { action: 'set', path: '/slide[2]', props: { background: 'F7F5F2' } },
        { action: 'add', parent: '/slide[2]', type: 'shape', props: { x: '0in', y: '7in', width: '13.333in', height: '0.5in', fill: 'C8102E' } },
      ] }, { workingDir: workspace, state: {} });

    expect(result.isError, result.content).toBeUndefined();
    expect(fs.readFileSync(path.join(workspace, 'source.pptx'))).toEqual(before);
    const zip = new AdmZip(path.join(workspace, 'restyled.pptx'));
    const beforeZip = new AdmZip(before);
    const chartParts = beforeZip.getEntries().filter(entry => /(?:^|\/)charts\/[^/]+\.xml$/.test(entry.entryName));
    expect(chartParts, beforeZip.getEntries().map(entry => entry.entryName).join("\n")).toHaveLength(1);
    for (const entry of chartParts) {
      expect(zip.getEntry(entry.entryName)?.getData()).toEqual(entry.getData());
    }
    const theme = zip.getEntries().find(entry => /^ppt\/theme\/theme\d+\.xml$/.test(entry.entryName))!.getData().toString('utf8');
    expect(theme).toMatch(/<a:dk1>\s*<a:srgbClr val="1F2A44"/);
    expect(theme).toMatch(/<a:accent1>\s*<a:srgbClr val="C8102E"/);
    expect(theme).toMatch(/<a:majorFont>\s*<a:latin typeface="Arial"[^>]*\/>\s*<a:ea typeface="Microsoft YaHei"/);
    expect(theme).toMatch(/<a:minorFont>\s*<a:latin typeface="Arial"[^>]*\/>\s*<a:ea typeface="DengXian"/);
    expect(zip.readAsText('ppt/slides/slide1.xml')).toMatch(/<p:bg>[\s\S]*?val="1F2A44"/);
    const second = zip.readAsText('ppt/slides/slide2.xml');
    expect(second).toMatch(/<p:bg>[\s\S]*?val="F7F5F2"/);
    expect(second).toContain('val="C8102E"');
    expect(second).toContain('漏检率 0.4%');
  }, 90_000);

  it('reports theme.* names on read that /theme does not accept on set', async () => {
    const created = await tool('create_pptx').execute({ path: 'source.pptx', preview: false,
      slides: [{ title: '产线视觉质检' }] }, { workingDir: workspace, state: {} });
    expect(created.isError, created.content).toBeUndefined();
    const before = fs.readFileSync(path.join(workspace, 'source.pptx'));

    const read = await tool('office_read').execute({ path: 'source.pptx', mode: 'get' }, { workingDir: workspace, state: {} });
    expect(read.isError, read.content).toBeUndefined();
    // The direct read lists presentation properties on the root line.
    const root = read.content.split('\n')[0];
    expect(root).toMatch(/^\/ presentation\b/);
    expect(root).toMatch(/ theme\.color\.accent1=\S/);
    expect(root).toMatch(/ theme\.font\.major\.eastAsia=\S/);

    const refused = await tool('edit_office').execute({ path: 'source.pptx', output_path: 'restyled.pptx', preview: false,
      operations: [{ action: 'set', path: '/theme', props: { 'theme.color.accent1': 'C8102E' } }] },
    { workingDir: workspace, state: {} });
    expect(refused.isError).toBe(true);
    expect(fs.readFileSync(path.join(workspace, 'source.pptx'))).toEqual(before);
    expect(fs.existsSync(path.join(workspace, 'restyled.pptx'))).toBe(false);
  }, 90_000);
});
