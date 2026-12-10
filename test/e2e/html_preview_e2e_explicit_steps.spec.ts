import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from './fixtures/web-app-eval';
import { expect } from './fixtures/orkas';
import type { HtmlPreviewStep } from '../../src/main/features/html_preview_steps';

const modulePath = path.resolve(__dirname, '../../src/main/features/html_preview.ts');

const steps: HtmlPreviewStep[] = [
  { action: 'select', selector: '#seat', value: 'A' },
  { action: 'fill', selector: '#name', value: 'Test visitor' },
  { action: 'click', selector: '#reserve' },
  { action: 'read_text', selector: '#status', expected: 'Already reserved' },
  { action: 'read_text', selector: '#count', expected: '1' },
  { action: 'select', selector: '#seat', value: 'B' },
  { action: 'fill', selector: '#name', value: 'Test visitor' },
  { action: 'click', selector: '#reserve' },
  { action: 'read_text', selector: '#status', expected: 'Reserved B' },
  { action: 'read_text', selector: '#count', expected: '2' },
  { action: 'read_value', selector: '#name', expected: '' },
];

for (const broken of [false, true]) {
  test(`explicit local form verification checks the real requested sequence (${broken ? 'duplicate bug' : 'working'})`, async ({ sdkOrkas: orkas }) => {
    const html = `<!doctype html><html><body>
      <form id="form"><select id="seat"><option value="A">A</option><option disabled value="B">Retired B</option><optgroup hidden><option value="B">Hidden B</option></optgroup><option value="B">B</option></select>
      <input id="name" required><button id="reserve">Reserve</button></form>
      <p id="status">Ready</p><p id="count">1</p>
      <script>
      const reserved = new Set(['A']);
      document.querySelector('form').addEventListener('submit', event => {
        event.preventDefault();
        const selected = document.querySelector('#seat').selectedOptions[0];
        const seat = selected.textContent;
        const status = document.querySelector('#status');
        ${broken ? '' : "if (reserved.has(seat)) { status.textContent = 'Already reserved'; return; }"}
        reserved.add(seat);
        status.textContent = 'Reserved ' + seat;
        document.querySelector('#count').textContent = reserved.size;
        document.querySelector('#name').value = '';
      });
      </script></body></html>`;
    const entry = orkas.createWorkspaceFile('explicit-steps/index.html', html);
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const preview = (process as any).mainModule.require(args.modulePath);
      return (await preview.renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }],
        {}, { fileViewer: true, steps: args.steps })).evidence;
    }, { entry, modulePath, steps });
    expect(readFileSync(entry, 'utf8')).toBe(html);
    expect(evidence.interactions.performed).toBe(false);
    expect(evidence.stepEvidence).toMatchObject({
      status: broken ? 'failed' : 'passed', requested: steps.length, viewport: 'desktop',
    });
    expect(evidence.ok).toBe(!broken);
    if (broken) {
      expect(evidence.stepEvidence.results).toHaveLength(4);
      expect(evidence.stepEvidence.results[3]).toMatchObject({ status: 'failed', actual: 'Reserved A', reason: 'expected_mismatch' });
    } else {
      expect(evidence.stepEvidence.results).toHaveLength(steps.length);
      expect(evidence.stepEvidence.results.filter((r: any) => r.actual !== undefined).map((r: any) => r.actual))
        .toEqual(['Already reserved', '1', 'Reserved B', '2', '']);
    }
  });
}

const layoutScenarios: Array<{
  name: string;
  width: number;
  fits: boolean;
  html: string;
  steps: HtmlPreviewStep[];
}> = [
  {
    name: 'long German billing labels',
    width: 320,
    fits: false,
    html: `<!doctype html><meta charset="utf-8"><style>body { margin: 0 } .long { min-width: 350px; white-space: nowrap }</style>
      <label>Language <select id="language"><option value="en">English</option><option value="de">Deutsch</option></select></label>
      <button id="save">Save</button>
      <script>document.querySelector('select').onchange = () => {
        const save = document.querySelector('#save');
        save.classList.add('long');
        save.textContent = 'Zahlungseinstellungen speichern und übernehmen';
      };</script>`,
    steps: [
      { action: 'select', selector: '#language', value: 'de' },
      { action: 'read_text', selector: '#save', expected: 'Zahlungseinstellungen speichern und übernehmen' },
    ],
  },
  {
    name: 'expanded navigation that wraps',
    width: 360,
    fits: true,
    html: `<!doctype html><style>body { margin: 0 } nav:not([hidden]) { display: flex; flex-wrap: wrap; gap: 12px }</style>
      <button aria-expanded="false" aria-controls="menu">Menu</button>
      <nav id="menu" hidden><a href="#orders">Recent orders</a><a href="#reports">Monthly reports</a><a href="#settings">Account settings</a></nav>
      <script>document.querySelector('button').onclick = event => {
        document.querySelector('nav').hidden = false;
        event.currentTarget.setAttribute('aria-expanded', 'true');
      };</script>`,
    steps: [
      { action: 'click', selector: 'button' },
      { action: 'read_attribute', selector: 'button', attribute: 'aria-expanded', expected: 'true' },
    ],
  },
];

for (const scenario of layoutScenarios) {
  test(`measures the reached state at ${scenario.width}px for ${scenario.name}`, async ({ sdkOrkas: orkas }) => {
    const entry = orkas.createWorkspaceFile('explicit-layout/index.html', scenario.html);
    const { evidence, hasChangedScreenshot } = await orkas.electronApp!.evaluate(async (_, args) => {
      const preview = (process as any).mainModule.require(args.modulePath);
      const result = await preview.renderResponsiveHtmlPreview(args.entry, [{ name: 'mobile', width: args.width, height: 640 }],
        {}, { fileViewer: true, steps: args.steps, captureAfterSteps: true });
      return {
        evidence: result.evidence,
        hasChangedScreenshot: !!result.afterStepsScreenshot && !result.afterStepsScreenshot.equals(result.screenshots[0]),
      };
    }, { entry, modulePath, width: scenario.width, steps: scenario.steps });
    expect(evidence.stepEvidence.status, JSON.stringify(evidence.stepEvidence)).toBe('passed');
    expect(evidence.basePreview.status).toBe('passed');
    expect(evidence.viewports[0]).toMatchObject({ width: scenario.width, horizontalOverflowPx: 0 });
    expect(evidence.afterSteps).toMatchObject({
      status: 'captured', viewport: { name: 'mobile', width: scenario.width, height: 640 },
    });
    expect(evidence.afterSteps.viewport.horizontalOverflowPx > 1).toBe(!scenario.fits);
    expect(evidence.ok).toBe(scenario.fits);
    expect(hasChangedScreenshot).toBe(true);
    expect(readFileSync(entry, 'utf8')).toBe(scenario.html);
  });
}

test('explicit preview blocks real loopback requests and cannot claim completed verification', async ({ sdkOrkas: orkas }) => {
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end('unexpected'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/synthetic`;
    const entry = orkas.createWorkspaceFile('explicit-offline/index.html', `<!doctype html><button id="send">Submit</button><p id="status">Ready</p>
      <script>document.querySelector('button').onclick = () => {
        fetch(${JSON.stringify(url)}, {method: 'POST', body:'synthetic'}).catch(() => {});
        document.querySelector('#status').textContent='Attempted';
      };</script>`);
    const checkpoint = orkas.rendererDiagnosticCheckpoint();
    const result = await orkas.electronApp!.evaluate(async (_, args) => {
      const preview = (process as any).mainModule.require(args.modulePath);
      return (await preview.renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }],
        {}, { fileViewer: true, captureAfterSteps: true, steps: [
          { action: 'click', selector: '#send' },
          { action: 'read_text', selector: '#status', expected: 'Attempted' },
        ] })).evidence;
    }, { entry, modulePath });
    expect(requests).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.stepEvidence.status).toBe('incomplete');
    expect(result.afterSteps).toEqual({ status: 'incomplete', reason: 'steps_not_passed' });
    // Prove the exact denied request had no effect and the isolated browser
    // remains usable, then classify only its expected Chromium diagnostic.
    const recovered = orkas.createWorkspaceFile('explicit-offline/recovered.html', '<!doctype html><p id="status">Ready</p>');
    const healthy = await orkas.electronApp!.evaluate(async (_, args) => {
      const preview = (process as any).mainModule.require(args.modulePath);
      return (await preview.renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1280,height:800}],
        {}, {fileViewer:true,steps:[{action:'read_text',selector:'#status',expected:'Ready'}]})).evidence;
    }, {entry:recovered,modulePath});
    expect(healthy.stepEvidence.status).toBe('passed');
    await orkas.acknowledgeRendererFailure({after: checkpoint, count: 1,
      detail: `Fetch API cannot load ${url}. Refused to connect because it violates the document's Content Security Policy.`});
    // Chromium also emits the matching CSP console error.
    const csp = result.viewports[0].consoleErrors.find((line: string) => line.startsWith('Connecting to') && line.includes(url));
    if (csp) await orkas.acknowledgeRendererFailure({after: checkpoint, count: 1, detail: csp});
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('rejects ambiguous, disabled, hidden, and unavailable controls rather than claiming a pass', async ({ sdkOrkas: orkas }) => {
  const entry = orkas.createWorkspaceFile('explicit-targets/index.html', `<!doctype html>
    <button class="duplicate">A</button><button class="duplicate">B</button><button id="disabled" disabled>Disabled</button>
    <p id="hidden" hidden>Hidden</p><select id="select"><option value="available">Available</option></select>`);
  const results = await orkas.electronApp!.evaluate(async (_, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    const cases = [
      { action: 'click', selector: '.duplicate' },
      { action: 'click', selector: '#disabled' },
      { action: 'read_text', selector: '#hidden' },
      { action: 'select', selector: '#select', value: 'missing' },
    ];
    const out = [];
    for (const step of cases) {
      const result = await preview.renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }],
        {}, { fileViewer: true, steps: [step] });
      out.push(result.evidence.stepEvidence);
    }
    return out;
  }, { entry, modulePath });
  expect(results.map((r: any) => [r.status, r.results[0].reason])).toEqual([
    ['failed', 'ambiguous_selector'], ['failed', 'element_disabled'], ['failed', 'element_not_visible'], ['failed', 'option_unavailable'],
  ]);
});

for (const broken of [false, true]) {
  test(`explicit edit and downstream verification observes the final data (${broken ? 'stale download' : 'working'})`, async ({ sdkOrkas: orkas }) => {
    const entry = orkas.createWorkspaceFile('explicit-edit/index.html', `<!doctype html>
      <p id="email" contenteditable="true">old@example.com</p>
      <a id="contact" href="mailto:old@example.com">Contact</a>
      <a id="resume" download="resume.txt" href="data:text/plain,Contact%3A%20old%40example.com">Resume</a>
      <script>
      const email = document.getElementById('email');
      email.addEventListener('blur', () => {
        const current = email.textContent;
        document.getElementById('contact').href = 'mailto:' + current;
        ${broken ? '' : "document.getElementById('resume').href = 'data:text/plain;charset=utf-8,' + encodeURIComponent('Contact: ' + current);"}
      });
      </script>`);
    const steps = [
      { action: 'fill', selector: '#email', value: 'new@example.com' },
      { action: 'read_text', selector: '#email', expected: 'new@example.com' },
      { action: 'read_attribute', selector: '#contact', attribute: 'href', expected: 'mailto:new@example.com' },
      { action: 'read_inline_download', selector: '#resume', contains: 'new@example.com' },
    ];
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const preview = (process as any).mainModule.require(args.modulePath);
      return (await preview.renderResponsiveHtmlPreview(args.entry, [{name: 'desktop', width: 1280, height: 800}],
        {}, {fileViewer: true, steps: args.steps})).evidence;
    }, {entry, modulePath, steps});
    expect(evidence.stepEvidence.status).toBe(broken ? 'failed' : 'passed');
    expect(evidence.stepEvidence.results[2]).toMatchObject({actual: 'mailto:new@example.com', status: 'passed'});
    expect(evidence.stepEvidence.results[3]).toMatchObject({
      status: broken ? 'failed' : 'passed', actual: `Contact: ${broken ? 'old' : 'new'}@example.com`,
      download: {kind: 'inline_data_declaration', filename: 'resume.txt', mimeType: 'text/plain'},
    });
    expect(evidence.interactions.downloads).toEqual([]);
    expect(evidence.ok).toBe(!broken);
  });
}

test('does not mistake a non-inline download declaration for an observed payload or browser download', async ({ sdkOrkas: orkas }) => {
  orkas.createWorkspaceFile('explicit-unavailable/resume.txt', 'old@example.com');
  const entry = orkas.createWorkspaceFile('explicit-unavailable/index.html', '<!doctype html><a id="resume" download="resume.txt" href="resume.txt">Resume</a>');
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    return (await preview.renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1280,height:800}],
      {}, {fileViewer:true,steps:[{action:'read_inline_download',selector:'#resume',contains:'old@example.com'}]})).evidence;
  }, {entry,modulePath});
  expect(evidence.stepEvidence).toMatchObject({status:'incomplete',results:[{status:'incomplete',reason:'inline_download_unavailable'}]});
  expect(evidence.interactions.downloads).toEqual([]);
  expect(evidence.ok).toBe(false);
});

test('inline download observations compare complete bounded text and do not click download links', async ({ sdkOrkas: orkas }) => {
  const content = 'A'.repeat(1200) + '中文末尾';
  const entry = orkas.createWorkspaceFile('inline-declaration/index.html', `<!doctype html>
    <a id="resume" download="resume.txt" href="data:text/plain;charset=utf-8;base64,${Buffer.from(content).toString('base64')}">Resume</a>`);
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    return (await preview.renderResponsiveHtmlPreview(args.entry,[{name:'desktop',width:1280,height:800}],{},
      {fileViewer:true,steps:[
        {action:'read_inline_download',selector:'#resume',contains:'中文末尾'},
        {action:'click',selector:'#resume'},
        {action:'read_text',selector:'#resume'},
      ]})).evidence;
  }, {entry,modulePath});
  expect(evidence.stepEvidence).toMatchObject({status:'incomplete', summary:{passed:1,failed:0,incomplete:1,notRun:1},
    results:[
      {status:'passed',contains:'中文末尾',truncated:true,download:{kind:'inline_data_declaration',totalBytes:Buffer.byteLength(content)}},
      {status:'incomplete',reason:'download_not_supported_in_steps'},
    ]});
  expect(evidence.stepEvidence.results[0].actual).toHaveLength(1000);
  expect(evidence.interactions.downloads).toEqual([]);
});

test('contenteditable fill respects a page-canceled edit and does not invent a passed assertion', async ({ sdkOrkas: orkas }) => {
  const html = `<!doctype html><p id="value" contenteditable="true">Original</p>
    <script>document.querySelector('p').addEventListener('beforeinput',e=>e.preventDefault());</script>`;
  const entry = orkas.createWorkspaceFile('explicit-canceled/index.html', html);
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    return (await preview.renderResponsiveHtmlPreview(args.entry,[{name:'desktop',width:1280,height:800}],{},
      {fileViewer:true,steps:[{action:'fill',selector:'#value',value:'Replacement'},{action:'read_text',selector:'#value',expected:'Replacement'}]})).evidence;
  }, {entry,modulePath});
  expect(evidence.stepEvidence).toMatchObject({status:'failed',summary:{passed:0,failed:1,incomplete:0,notRun:1},
    results:[{action:'fill',status:'failed',reason:'value_not_accepted'}]});
  expect(readFileSync(entry,'utf8')).toBe(html);
});
