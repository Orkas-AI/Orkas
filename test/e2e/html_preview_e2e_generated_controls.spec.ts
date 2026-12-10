import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from './fixtures/web-app-eval';
import { expect } from './fixtures/orkas';
import type { HtmlPreviewDesignEvidence } from '../../src/main/features/html_preview';

for (const visibleFocus of [true, false]) {
  test(`checks a transparent radio through its associated label focus indicator (${visibleFocus})`, async ({ sdkOrkas: orkas }) => {
    const style = visibleFocus ? 'input:focus-visible + label' : 'label';
    const entry = orkas.createWorkspaceFile('native-choice-focus/index.html', `<!doctype html>
      <style>input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0}
        .choice{position:relative;width:12rem;margin:1rem}.choice label{display:block;padding:1rem}
        ${style}{outline:3px solid #082645}button:focus-visible{outline:2px solid #082645}</style>
      <div class="choice"><input type="radio" name="room" id="cedar"><label for="cedar">Cedar room</label></div>
      <button type="button">Continue</button>`);
    const result = await orkas.electronApp!.evaluate(async (_, args) => {
      const owner = (process as any).mainModule.require(args.modulePath);
      return (await owner.renderInteractiveHtmlSmoke(args.entry)).evidence.interactions.keyboard;
    }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
    if (visibleFocus) {
      expect(result.sequence).toEqual(['Cedar room', 'Continue']);
      expect(result.visibleFocusIndicators).toBe(2);
      expect(result.failures).toEqual([]);
    } else {
      expect(result.failures).toContain('Tab reached a non-visible control: room');
    }
  });
}

for (const broken of [false, true]) {
  test(`audits fragment links by exact element ID when the targets are ${broken ? 'broken' : 'valid'}`, async ({ sdkOrkas: orkas }) => {
    const entry = orkas.createWorkspaceFile('fragment-audit/index.html', `<!doctype html>
      <meta charset="utf-8">
      <nav>
        <a href="#intro">Introduction</a>
        <a href="#release:notes">Release notes</a>
        <a href="#%E5%AF%BC%E8%88%AA">Navigation</a>
        ${broken ? '<a href="#intro.note">Look-alike</a><a href="#%GG">Malformed</a>' : ''}
      </nav>
      <h1 id="intro" class="note">Introduction</h1>
      <h2 id="release:notes">Release notes</h2>
      <h2 id="导航">Navigation</h2>
      <button onclick="document.getElementById('details').hidden = false">Show details</button>
      <p id="details" hidden>Additional notes</p>`);
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const { renderInteractiveHtmlSmoke } = (process as any).mainModule.require(args.modulePath);
      return (await renderInteractiveHtmlSmoke(args.entry)).evidence;
    }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
    expect(evidence.interactions.hashLinksChecked).toBe(3);
    expect(evidence.interactions.failures).toEqual(broken ? [
      'missing hash target for Look-alike',
      'invalid hash target for Malformed',
    ] : []);
    expect(evidence.interactions.stateChangesObserved).toBe(1);
    expect(evidence.ok, evidence.blockers.join('; ')).toBe(!broken);
  });
}

for (const [variant, submitStyle, indicators] of [
  ['no focus paint', '', 1],
  ['static shadow', '#submit{box-shadow:0 0 0 2px #082645}', 1],
  ['focus border', '#submit:focus-visible{border-color:#0062c4}', 2],
] as const) {
  test(`separates per-button focus from working click responses (${variant})`, async ({ sdkOrkas: orkas }) => {
    const entry = orkas.createWorkspaceFile('button-focus/index.html', `<!doctype html>
      <style>button{appearance:none;outline:none;box-shadow:none;border:2px solid #999}
        #draft:focus-visible{outline:3px solid #082645}${submitStyle}</style>
      <button id="draft" type="button">Save draft</button>
      <button id="submit" type="button">Send form</button>
      <output>Ready</output><script>
        const status = document.querySelector('output');
        document.getElementById('draft').onclick = () => { status.textContent = 'Draft saved'; };
        document.getElementById('submit').onclick = () => { status.textContent = 'Sent'; };
      </script>`);
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const preview = (process as any).mainModule.require(args.modulePath);
      return (await preview.renderInteractiveHtmlSmoke(args.entry)).evidence;
    }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
    expect(evidence.interactions).toMatchObject({
      stateTransitionsObserved: 2,
      stateTransitionControls: ['Save draft', 'Send form'],
      failures: [],
      keyboard: { sequence: ['Save draft', 'Send form'], visibleFocusIndicators: indicators, failures: [] },
    });
    const focusWarnings = evidence.warnings.filter((warning: string) => warning.includes('visible focus indicator'));
    expect(focusWarnings).toEqual(indicators === 1
      ? ['Tab reached Send form without an observed visible focus indicator'] : []);
    expect(evidence.ok).toBe(true);
  });
}

for (const label of ['Resume', 'Continue', 'Download resume']) {
  test(`observes the same state change regardless of the button label: ${label}`, async ({ sdkOrkas: orkas }, info) => {
    const entry = orkas.createWorkspaceFile('state-action/index.html', `<!doctype html>
      <style>button:focus-visible{outline:2px solid blue}</style>
      <button onclick="document.querySelector('output').textContent='Running'">${label}</button><output>Paused</output>`);
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const { renderResponsiveHtmlPreview } = (process as any).mainModule.require(args.modulePath);
      return (await renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }])).evidence;
    }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
    writeFileSync(info.outputPath('state-action.json'), JSON.stringify({ ...evidence, entryPath: undefined }, null, 2));
    expect(evidence.interactions).toMatchObject({
      stateControlsExercised: 1,
      stateTransitionsObserved: 1,
      stateTransitionControls: [label],
      downloadCandidates: [],
      downloads: [],
    });
    expect(evidence.ok).toBe(true);
  });
}

test('reports a declared download link and the absence of a browser download as observations', async ({ sdkOrkas: orkas }) => {
  const entry = orkas.createWorkspaceFile('declared-download/index.html', `<!doctype html>
    <style>a:focus-visible{outline:2px solid blue}</style>
    <a download="report.txt" href="data:text/plain,Report" onclick="event.preventDefault()">Export report</a>`);
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    const { renderResponsiveHtmlPreview } = (process as any).mainModule.require(args.modulePath);
    return (await renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }])).evidence;
  }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
  expect(evidence.screenshotCaptures).toMatchObject([{ captured: true }]);
  expect(evidence.interactions).toMatchObject({
    controlsExercised: 1,
    downloadCandidates: ['report.txt'],
    downloads: [],
  });
  expect(evidence.blockers).toEqual([]);
});

test('submits bounded native temporal fields without reporting a false form failure', async ({ sdkOrkas: orkas }, info) => {
  const entry = orkas.createWorkspaceFile('temporal-form/index.html', `<!doctype html>
    <style>input:focus-visible,button:focus-visible{outline:2px solid blue}</style>
    <form><label>Date<input id="date" type="date" min="2026-11-20" max="2026-11-22" required></label>
    <label>Time<input id="time" type="time" min="10:30" max="11:30" required></label>
    <label>Month<input id="month" type="month" min="2026-11" max="2026-12" required></label>
    <label>Week<input id="week" type="week" min="2026-W47" max="2026-W48" required></label>
    <label>Appointment<input id="appointment" type="datetime-local" min="2026-11-20T10:30" max="2026-11-22T11:30" required></label>
    <button>Confirm appointment</button></form><output></output><script>
    document.querySelector('form').onsubmit=e=>{e.preventDefault();
      const values=['date','time','month','week','appointment'].map(id=>document.getElementById(id).value);
      document.querySelector('output').textContent=values.join('|');
      const a=document.createElement('a');a.download=values.join('_')+'.txt';a.href='data:text/plain,Confirmed';a.click();};</script>`);
  for (const artifact of [false, true]) {
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const preview = (process as any).mainModule.require(args.modulePath);
      return (await (args.artifact ? preview.renderInteractiveHtmlSmoke(args.entry)
        : preview.renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1280,height:800}]))).evidence;
    }, {entry,artifact,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
    writeFileSync(info.outputPath(`temporal-${artifact}.json`), JSON.stringify({...evidence,entryPath:undefined},null,2));
    expect(evidence.ok).toBe(true);
    expect(evidence.interactions.formsSubmitted).toBe(1);
    expect(evidence.interactions.failures).toEqual([]);
    expect(evidence.interactions.downloads).toEqual([{filename:'2026-11-20_10_30_2026-11_2026-W47_2026-11-20T10_30.txt',mimeType:'text/plain',totalBytes:9,urlKind:'data'}]);
    expect(evidence.warnings.some(w=>w.includes('does not conform'))).toBe(false);
  }
});

test('changes a standalone date within its constraints and keeps impossible date forms blocked', async ({ sdkOrkas: orkas }, info) => {
  for (const impossible of [false,true]) {
    const entry = orkas.createWorkspaceFile('date-check/index.html', impossible
      ? '<!doctype html><form><label>Appointment<input type="date" min="2026-11-22" max="2026-11-20" required></label><button>Confirm</button></form>'
      : '<!doctype html><style>input:focus-visible{outline:2px solid blue}</style><label>Appointment<input id="date" type="date" min="2026-11-20" max="2026-11-22"></label><output></output><script>document.getElementById("date").onchange=e=>{document.querySelector("output").textContent=e.target.validity.valid&&e.target.value?"Selected "+e.target.value:"Invalid selection";};</script>');
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      return (await (process as any).mainModule.require(args.modulePath).renderResponsiveHtmlPreview(args.entry,[{name:'desktop',width:1280,height:800}])).evidence;
    }, {entry,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
    writeFileSync(info.outputPath(`date-${impossible}.json`),JSON.stringify({...evidence,entryPath:undefined},null,2));
    expect(evidence.ok).toBe(!impossible);
    expect(evidence.interactions.formsSubmitted).toBe(0);
    if (impossible) expect(evidence.interactions.failures).toHaveLength(1);
    else {
      expect(evidence.interactions.stateChangesObserved).toBeGreaterThan(0);
      expect(evidence.warnings.some(w=>w.includes('does not conform'))).toBe(false);
    }
  }
});

test('submits a native text field constrained to digits without treating its valid form as broken', async ({ sdkOrkas: orkas }, info) => {
  const entry = orkas.createWorkspaceFile('numeric-pattern/index.html', `<!doctype html>
    <style>input:focus-visible,button:focus-visible{outline:2px solid blue}</style>
    <form><label>Count<input id="count" inputmode="numeric" pattern="[0-9]+" required></label><button>Save</button></form>
    <output></output><script>document.querySelector('form').onsubmit=e=>{e.preventDefault();
    const n=document.getElementById('count').value;document.querySelector('output').textContent='Saved '+n;
    const a=document.createElement('a');a.download='count-'+n+'.txt';a.href='data:text/plain,Saved';a.click();};</script>`);
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    return (await (process as any).mainModule.require(args.modulePath).renderResponsiveHtmlPreview(args.entry,[{name:'desktop',width:1280,height:800}])).evidence;
  }, {entry,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
  writeFileSync(info.outputPath('numeric-pattern.json'),JSON.stringify({...evidence,entryPath:undefined},null,2));
  expect(evidence.ok).toBe(true);
  expect(evidence.interactions.formsSubmitted).toBe(1);
  expect(evidence.interactions.downloads).toEqual([{filename:'count-1.txt',mimeType:'text/plain',totalBytes:5,urlKind:'data'}]);
});

test('exercises SVG diagram controls and downloads without losing native controls or disabled exclusions', async ({ sdkOrkas: orkas }, info) => {
  const entry = orkas.createWorkspaceFile('svg-controls/index.html', `<!doctype html>
    <style>button:focus-visible,[tabindex]:focus-visible{outline:2px solid blue}</style>
    <button onclick="document.getElementById('detail').textContent='Native selected'">Native control</button>
    <svg viewBox="0 0 420 180" width="420" style="max-width:100%;height:auto" aria-label="Architecture">
      <g role="button" tabindex="0" aria-label="Diagram detail" onclick="document.getElementById('detail').textContent='Diagram selected'">
        <rect width="120" height="40" fill="blue"/><text y="20" fill="white">Diagram</text>
      </g>
      <g role="tab" tabindex="0" aria-label="Unwired detail" transform="translate(140 0)">
        <rect width="120" height="40" fill="gray"/>
      </g>
      <g role="button" tabindex="0" aria-label="Download diagram" transform="translate(0 60)"
        onclick="const a=document.createElement('a');a.download='diagram.txt';a.href='data:text/plain,Diagram';a.click()">
        <rect width="120" height="40" fill="green"/>
      </g>
      <g role="button" aria-disabled="true" aria-label="Disabled detail" transform="translate(140 60)"
        onclick="console.error('Disabled control was activated')"><rect width="120" height="40"/></g>
      <g role="button" aria-label="Hidden detail" style="display:none"
        onclick="console.error('Hidden control was activated')"><rect width="120" height="40"/></g>
    </svg><p id="detail">Choose a component</p>`);
  for (const artifact of [false, true]) {
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const preview = (process as any).mainModule.require(args.modulePath);
      return (await (args.artifact ? preview.renderInteractiveHtmlSmoke(args.entry)
        : preview.renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }]))).evidence;
    }, { entry, artifact, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
    writeFileSync(info.outputPath(`svg-controls-${artifact}.json`), JSON.stringify({ ...evidence, entryPath: undefined }, null, 2));
    expect(evidence.ok).toBe(true);
    expect(evidence.blockers).toEqual([]);
    expect(evidence.viewports.every(view => view.consoleErrors.length === 0)).toBe(true);
    expect(evidence.interactions).toMatchObject({ controlsExercised: 4, stateControlsExercised: 4,
      stateTransitionsObserved: 2, failures: [], downloadCandidates: [] });
    expect(evidence.interactions.warnings).toContain('enabled control produced no observable outcome: Unwired detail');
    expect(evidence.interactions.downloads).toEqual([{
      filename: 'diagram.txt', mimeType: 'text/plain', totalBytes: 7, urlKind: 'data',
    }]);
  }
});

for (const empty of [false, true]) {
  test(`measures an inline resume download (${empty ? 'empty' : 'nonempty'})`, async ({ sdkOrkas: orkas }, info) => {
    const content = empty ? '' : '简历\nProduct designer\nExperience and contact details.';
    const entry = orkas.createWorkspaceFile('inline-resume/index.html', `<!doctype html>
      <style>a:focus-visible{outline:2px solid blue}</style>
      <a download="resume.txt" href="data:text/plain;charset=utf-8,${encodeURIComponent(content)}">Download resume</a>`);
    for (const artifact of [false, true]) {
      const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
        const preview = (process as any).mainModule.require(args.modulePath);
        return (await (args.artifact ? preview.renderInteractiveHtmlSmoke(args.entry)
          : preview.renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }], {},
            { fileViewer: true }))).evidence;
      }, { entry, artifact, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
      writeFileSync(info.outputPath(`inline-resume-${artifact}.json`), JSON.stringify({ ...evidence, entryPath: undefined }, null, 2));
      expect(evidence.interactions.downloads).toEqual([{
        filename: 'resume.txt', mimeType: 'text/plain', totalBytes: Buffer.byteLength(content), urlKind: 'data',
      }]);
      expect(evidence.ok).toBe(!empty);
    }
  });
}

test('observes a published standalone resume download in an offline local browser', async ({ sdkOrkas: orkas }) => {
  const content = 'Sample resume: Product designer';
  orkas.createWorkspaceFile('standalone-resume/resume.txt', content);
  const entry = orkas.createWorkspaceFile('standalone-resume/index.html', `<!doctype html>
    <style>a:focus-visible{outline:2px solid blue}</style>
    <a href="resume.txt" download="resume.txt">Download resume</a>`);
  const evidence = await orkas.electronApp!.evaluate(async ({ BrowserWindow, session }, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    return (await preview.renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1440, height: 900 }],
      { loadElectron: async () => ({BrowserWindow, session: {fromPartition: (partition: string) => {
        const isolated = session.fromPartition(partition);
        isolated.enableNetworkEmulation({ offline: true });
        return isolated;
      }}}) }, { fileViewer: false, designAudit: false })).evidence;
  }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
  expect(evidence.interactions.downloads).toEqual([{
    filename: 'resume.txt', mimeType: 'text/plain', totalBytes: Buffer.byteLength(content), urlKind: 'file',
  }]);
  expect(evidence.ok).toBe(true);
});

for (const broken of [false, true]) {
  test(`fills an editor before download and retains empty-payload rejection (${broken ? 'broken' : 'working'})`, async ({ sdkOrkas: orkas }, info) => {
    const entry = orkas.createWorkspaceFile('editor/index.html', `<!doctype html>
      <style>button:focus-visible,textarea:focus-visible{outline:2px solid blue}</style>
      <label>Draft<textarea id="draft"></textarea></label><button id="download">Download</button>
      <script>
        let edits=0;
        const draft=document.getElementById('draft');
        draft.addEventListener('input',()=>edits++);
        document.getElementById('download').onclick=()=>{
          const a=document.createElement('a');
          a.download='draft-'+edits+'.txt';
          a.href=URL.createObjectURL(new Blob([${broken ? "''" : 'draft.value'}],{type:'text/plain'}));
          a.click();
        };
      </script>`);
    for (const artifact of [false, true]) {
      const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
        const preview = (process as any).mainModule.require(args.modulePath);
        return (await (args.artifact ? preview.renderInteractiveHtmlSmoke(args.entry)
          : preview.renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1280,height:800}]))).evidence;
      }, {entry,artifact,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
      writeFileSync(info.outputPath(`editor-${artifact}.json`), JSON.stringify({...evidence,entryPath:undefined},null,2));
      expect(evidence.interactions.downloads).toHaveLength(1);
      expect(evidence.interactions.downloads[0]).toMatchObject({filename:'draft-1.txt',mimeType:'text/plain'});
      expect(evidence.interactions.downloads[0].totalBytes > 0).toBe(!broken);
      expect(evidence.ok).toBe(!broken);
      expect(evidence.blockers).toEqual(broken
        ? ['1 observed download(s) lacked a filename, MIME type, or non-empty payload'] : []);
    }
  });
}

test('fills newly revealed fields before their action without editing earlier fields twice', async ({ sdkOrkas: orkas }, info) => {
  const entry = orkas.createWorkspaceFile('revealed-editor/index.html', `<!doctype html>
    <style>button:focus-visible,input:focus-visible{outline:2px solid blue}</style>
    <input id="title" aria-label="Title"><button id="open">Open editor</button><div id="editor"></div>
    <script>
      let edits=0;
      document.getElementById('title').addEventListener('input',()=>edits++);
      document.getElementById('open').onclick=()=>{
        document.getElementById('editor').innerHTML='<input id="body" aria-label="Body"><button id="save">Save</button>';
        document.getElementById('save').onclick=()=>{
          const a=document.createElement('a');
          a.download='saved-'+edits+'.txt';
          a.href=URL.createObjectURL(new Blob([document.getElementById('body').value],{type:'text/plain'}));
          a.click();
        };
      };
    </script>`);
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    const { renderResponsiveHtmlPreview } = (process as any).mainModule.require(args.modulePath);
    return (await renderResponsiveHtmlPreview(args.entry,[{name:'desktop',width:1280,height:800}])).evidence;
  }, {entry,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
  writeFileSync(info.outputPath('revealed-editor.json'),JSON.stringify({...evidence,entryPath:undefined},null,2));
  expect(evidence.interactions.downloads).toHaveLength(1);
  expect(evidence.interactions.downloads[0]).toMatchObject({filename:'saved-1.txt',mimeType:'text/plain'});
  expect(evidence.interactions.downloads[0].totalBytes).toBeGreaterThan(0);
  expect(evidence.interactions.stateControlsExercised).toBe(2);
  expect(evidence.blockers).toEqual([]);
  expect(evidence.ok).toBe(true);
});

test('reports low contrast for equivalent legacy and CSS Color 4 paints', async ({ sdkOrkas: orkas }) => {
  const entry = orkas.createWorkspaceFile('color-audit/index.html', `<!doctype html>
    <style>body{background:white;font:16px sans-serif}button{color:black}
    #legacy{color:#ccc}#srgb{color:color(srgb 0.8 0.8 0.8)}#lch{color:oklch(0.9 0 0)}</style>
    <button>Focusable</button><p id="legacy">Light text</p><p id="srgb">Equivalent light text</p>
    <p id="lch">Light neutral text</p>`);
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    const { renderResponsiveHtmlPreview } = (process as any).mainModule.require(args.modulePath);
    return (await renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }], {},
      { interactions: false })).evidence;
  }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
  const design = evidence.viewports[0].design as HtmlPreviewDesignEvidence;
  expect(design.lowContrastText.map(item => item.selector).sort()).toEqual(['#lch', '#legacy', '#srgb']);
  const legacy = design.lowContrastText.find(item => item.selector === '#legacy');
  const equivalent = design.lowContrastText.find(item => item.selector === '#srgb');
  expect(equivalent).toMatchObject({ color: legacy!.color, background: legacy!.background, ratio: legacy!.ratio });
  expect(design.lowContrastText.some(item => item.selector === 'button')).toBe(false);
  expect(evidence.ok).toBe(true);
});

test('retains measured findings and marks a large document audit as partial', async ({ sdkOrkas: orkas }) => {
  const entry = orkas.createWorkspaceFile('bounded-audit/index.html', `<!doctype html>
    <style>body{background:white;font:16px sans-serif}p{color:#ccc}</style>
    <button>Focusable</button><p id="early">Known light text</p>${'<i hidden></i>'.repeat(6000)}
    <p id="late">Light text after the scan boundary</p>`);
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    const { renderResponsiveHtmlPreview } = (process as any).mainModule.require(args.modulePath);
    return (await renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }], {},
      { interactions: false })).evidence;
  }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
  const design = evidence.viewports[0].design as HtmlPreviewDesignEvidence & { incomplete?: string[] };
  expect(design.lowContrastText.map(item => item.selector)).toContain('#early');
  expect(design.incomplete).toContain('element_limit');
  expect(design.error).toBeUndefined();
  expect(evidence.ok).toBe(true);
});

test('discovers post-submit controls and identifies an ineffective generated flip', async ({ sdkOrkas: orkas }, info) => {
  const source = readFileSync(path.join(__dirname, 'fixtures/app-template-flashcards/list-inline-defect.html'), 'utf8');
  orkas.createWorkspaceFile('web-app/orkas-app.json', '{"sdkVersion":1,"capabilities":["storage"]}');
  const results=[];
  for (const repaired of [false,true]) {
    const entry = orkas.createWorkspaceFile('web-app/index.html', repaired ? source.replace('.inner { position:relative;', '.inner { display:block; position:relative;') : source);
    for (const interactions of [false,true]) {
      const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
        const { renderResponsiveHtmlPreview } = (process as any).mainModule.require(args.modulePath);
        return (await renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1440,height:900}], {}, {interactions:args.interactions})).evidence;
      }, {entry,interactions,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
      results.push({repaired,interactions,evidence:{...evidence,entryPath:undefined}});
      expect(evidence.ok).toBe(repaired || !interactions);
      if (interactions) {
        expect(evidence.interactions.stateControlsExercised).toBeGreaterThan(0);
        expect(evidence.interactions.failures).toEqual(repaired ? [] : [
          'CSS transform does not apply to non-replaced inline box: span.inner',
        ]);
      } else {
        expect(evidence.interactions.performed).toBe(false);
        expect(evidence.interactions.controlsExercised).toBe(0);
      }
    }
  }
  writeFileSync(info.outputPath('probe.json'),JSON.stringify(results,null,2));
});

test('audits controls enabled by a form and reports an unobserved next action as inconclusive', async ({ sdkOrkas: orkas }, info) => {
  for (const working of [false, true]) {
    const entry = orkas.createWorkspaceFile('dynamic/index.html', `<!doctype html>
      <style>button:focus-visible,input:focus-visible{outline:2px solid blue}</style>
      <form onsubmit="event.preventDefault();document.getElementById('next').disabled=false;this.hidden=true">
        <label>Name<input required></label><button>Create</button>
      </form>
      <button id="next" disabled onclick="${working ? "document.getElementById('result').textContent='Completed'" : ''}">Next</button>
      <p id="result"></p>`);
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const { renderResponsiveHtmlPreview } = (process as any).mainModule.require(args.modulePath);
      return (await renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1280,height:800}])).evidence;
    }, {entry,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
    writeFileSync(info.outputPath(`dynamic-${working}.json`), JSON.stringify({...evidence, entryPath:undefined},null,2));
    expect(evidence.ok).toBe(true);
    expect(evidence.interactions.formsSubmitted).toBe(1);
    expect(evidence.interactions.stateControlsExercised).toBe(1);
    expect(evidence.interactions.failures).toEqual([]);
    expect(evidence.interactions.warnings).toEqual(working ? [] : ['enabled control produced no observable outcome: Next']);
    expect(evidence.interactions.stateTransitionsObserved).toBe(working ? 1 : 0);
  }
});

test('keeps no-change observations advisory and never edits readonly fields', async ({ sdkOrkas: orkas }, info) => {
  const entry = orkas.createWorkspaceFile('inconclusive/index.html', `<!doctype html>
    <style>button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid blue}</style>
    <button aria-pressed="true">Priority review</button>
    <input aria-label="Result" readonly value="42">
    <textarea aria-label="Explanation" readonly>Fixed explanation</textarea>
    <input id="query" aria-label="Query">
    <form onsubmit="event.preventDefault()">
      <input aria-label="Record" readonly required value="existing record"><button>Save</button>
    </form>
    <script>document.querySelectorAll('[readonly]').forEach(field => {
      field.addEventListener('input', () => console.error('Readonly input was modified'));
      field.addEventListener('change', () => console.error('Readonly input was modified'));
    });</script>`);
  for (const artifact of [false, true]) {
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const preview = (process as any).mainModule.require(args.modulePath);
      return (await (args.artifact ? preview.renderInteractiveHtmlSmoke(args.entry)
        : preview.renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1280,height:800}]))).evidence;
    }, {entry,artifact,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
    writeFileSync(info.outputPath(`inconclusive-${artifact}.json`), JSON.stringify({...evidence, entryPath:undefined},null,2));
    expect(evidence.ok).toBe(true);
    expect(evidence.blockers).toEqual([]);
    expect(evidence.viewports.every(view => view.consoleErrors.length === 0)).toBe(true);
    expect(evidence.interactions).toMatchObject({ controlsExercised:3, formsSubmitted:1,
      stateChangesObserved:0, failureCount:0, failures:[], warningCount:3 });
    expect(evidence.interactions.warnings).toEqual(expect.arrayContaining([
      'enabled control produced no observable outcome: Priority review',
      'standalone field produced no observable outcome: Query',
    ]));
    expect(evidence.warnings.join(' ')).toContain('does not establish a functional failure');
    if (artifact) expect(evidence.warnings.join(' ')).toContain('functional behavior remains unverified');
  }
});

test('distinguishes ignored inline transforms from transformable and hidden boxes', async ({ sdkOrkas: orkas }) => {
  for (const broken of [false, true]) {
    const entry = orkas.createWorkspaceFile('transforms/index.html', `<!doctype html>
      <style>button:focus-visible{outline:2px solid blue}.rotate{transform:rotate(15deg)}</style>
      <button>Focusable</button>
      <span id="target" class="rotate" style="display:${broken ? 'inline' : 'inline-block'}">Text</span>
      <span style="transform:rotate(0deg)">Identity</span>
      <span class="rotate" hidden>Hidden</span>
      <div style="display:flex"><span class="rotate">Flex child</span></div>
      <img class="rotate" alt="pixel" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10'%3E%3C/svg%3E">
      <svg width="40" height="40"><rect class="rotate" x="15" y="15" width="10" height="10"/></svg>`);
    const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
      const { renderResponsiveHtmlPreview } = (process as any).mainModule.require(args.modulePath);
      return (await renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1280,height:800}], {}, {interactions:false})).evidence;
    }, {entry,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
    expect(evidence.ok).toBe(!broken);
    expect(evidence.viewports[0].ineffectiveTransforms).toEqual(broken ? ['#target'] : []);
  }
});

for (const destination of ['anchor', 'missing-anchor', 'selector-sensitive-anchor', 'route'] as const) {
  test(`audits a browser-verified link destination: ${destination}`, async ({ sdkOrkas: orkas }, info) => {
    const routed = destination === 'route';
    const target = routed ? '/details' : destination === 'selector-sensitive-anchor' ? 'chapter:one' : 'details';
    const entry = orkas.createWorkspaceFile('link-destination/index.html', `<!doctype html>
      <style>a:focus-visible{outline:2px solid blue}</style>
      <a href="#${target}">Open details</a>
      ${routed ? '<output>Home</output>' : destination === 'missing-anchor' ? '' : `<section id="${target}">Details</section>`}
      <button onclick="document.getElementById('action').textContent='Updated'">Refresh detail</button><p id="action">Idle</p>
      ${routed ? `<script>addEventListener('hashchange',()=>{
        document.querySelector('output').textContent=location.hash==='#/details'?'Details':'Home';
      });</script>` : ''}`);
    const browser = await orkas.electronApp!.evaluate(async ({ BrowserWindow }, args) => {
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
      try {
        await win.loadFile(args.entry);
        await win.webContents.executeJavaScript("document.querySelector('a').click()");
        await new Promise(resolve => setTimeout(resolve, 100));
        return await win.webContents.executeJavaScript(`({ hash: location.hash,
          reached: ${args.routed ? "document.querySelector('output').textContent==='Details'" : 'Boolean(document.getElementById(decodeURIComponent(location.hash.slice(1))))'} })`);
      } finally { win.destroy(); }
    }, { entry, routed });
    expect(browser).toEqual({ hash: '#' + target, reached: destination !== 'missing-anchor' });
    for (const artifact of [false, true]) {
      const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
        const preview = (process as any).mainModule.require(args.modulePath);
        return (await (args.artifact ? preview.renderInteractiveHtmlSmoke(args.entry)
          : preview.renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }], {}, { fileViewer: true }))).evidence;
      }, { entry, artifact, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
      const receipt = JSON.stringify({ browser, evidence: { ...evidence, entryPath: undefined } }, null, 2);
      writeFileSync(info.outputPath(`link-${artifact}.json`), receipt);
      await info.attach(`link-${artifact}`, { body: Buffer.from(receipt), contentType: 'application/json' });
      expect(evidence.viewports.every(view => view.consoleErrors.length === 0)).toBe(true);
      expect(evidence.interactions.stateTransitionsObserved).toBeGreaterThan(0);
      expect.soft(evidence.interactions.hashLinksChecked).toBe(destination === 'missing-anchor' ? 0 : 1);
      expect(evidence.interactions.hashRoutesUnverified).toBeUndefined();
      expect.soft(evidence.ok, `${artifact ? 'artifact' : 'responsive'} preview must agree with the browser destination`).toBe(browser.reached);
    }
  });
}
test('keeps routes with only progress feedback or external data unverified without sending the request', async ({ sdkOrkas: orkas }, info) => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*' }).end('Details');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/details`;
    const entry = orkas.createWorkspaceFile('route-inconclusive/index.html', `<!doctype html>
      <style>a:focus-visible{outline:2px solid blue}</style>
      <a href="#/external" role="button">Open remote details</a>
      <a href="#!/wait">Wait for details</a>
      <main><h1>Home</h1><p role="status"></p></main>
      <script>addEventListener('hashchange', async () => {
        document.querySelector('[role=status]').textContent='Loading details';
        if (location.hash === '#/external') {
          const result = await fetch(${JSON.stringify(url)}).catch(() => null);
          if (result?.ok) document.querySelector('h1').textContent=await result.text();
        } else {
          setTimeout(() => { document.querySelector('h1').textContent='Delayed details'; }, 5000);
        }
      });</script>`);
    const checkpoint = orkas.rendererDiagnosticCheckpoint();
    for (const artifact of [false, true]) {
      const actual = await orkas.electronApp!.evaluate(async (_, args) => {
        const preview = (process as any).mainModule.require(args.modulePath);
        return (await (args.artifact ? preview.renderInteractiveHtmlSmoke(args.entry)
          : preview.renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }], {}, { fileViewer: true }))).evidence;
      }, { entry, artifact, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
      await info.attach(`unverified-routes-${artifact}`, {
        body: JSON.stringify({ ...actual, entryPath: undefined }), contentType: 'application/json',
      });
      expect(requests).toBe(0);
      expect(actual.ok).toBe(true);
      expect(actual.interactions.hashLinksChecked).toBe(0);
      expect(actual.interactions.controlsExercised).toBe(0);
      expect(actual.interactions.hashRoutesUnverified).toBe(2);
      expect(actual.warnings).toContain('2 same-document hash routes could not be verified in the offline preview.');
    }
    // Each isolated browser reports its policy denial. Retain both diagnostics
    // per entry point after checking that the server received no request.
    for (const detail of [
      `Connecting to '${url}' violates the following Content Security Policy directive: "connect-src chat-media://local". The action has been blocked.`,
      `Fetch API cannot load ${url}. Refused to connect because it violates the document's Content Security Policy.`,
    ]) {
      await orkas.acknowledgeRendererFailure({ after: checkpoint, detail, count: 2 });
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('bounds the number of isolated hash routes that can be verified', async ({ sdkOrkas: orkas }) => {
  const links = Array.from({ length: 5 }, (_, index) => `<a href="#/details-${index}">Details ${index}</a>`).join('');
  const entry = orkas.createWorkspaceFile('route-budget/index.html', `<!doctype html>
    <style>a:focus-visible{outline:2px solid blue}</style>
    <nav>${links}</nav><main><h1>Home</h1></main>
    <script>addEventListener('hashchange', () => {
      document.querySelector('h1').textContent = 'Opened ' + location.hash;
    });</script>`);
  const actual = await orkas.electronApp!.evaluate(async (_, args) => {
    const { renderResponsiveHtmlPreview } = (process as any).mainModule.require(args.modulePath);
    return (await renderResponsiveHtmlPreview(args.entry, [{ name: 'desktop', width: 1280, height: 800 }],
      {}, { fileViewer: true })).evidence;
  }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
  const verified = actual.interactions.hashLinksChecked;
  expect(actual.ok).toBe(true);
  expect(verified).toBeGreaterThan(0);
  expect(verified).toBeLessThanOrEqual(3);
  expect(actual.interactions.hashRoutesUnverified).toBe(5 - verified);
});

test('download_check compares an actual canceled inline text receipt and rejects stale content', async ({ sdkOrkas: orkas }) => {
  const text = 'Resume: sample@example.com';
  const entry = orkas.createWorkspaceFile('download-check/index.html', `<!doctype html>
    <style>a:focus-visible{outline:2px solid blue}</style>
    <a download="resume.txt" href="data:text/plain;charset=utf-8,${encodeURIComponent(text)}">Download resume</a>`);
  const outcomes = await orkas.electronApp!.evaluate(async (_, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    const results = [];
    for (const expected of ['sample@example.com', 'stale@example.com']) {
      const result = await preview.renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1280,height:800}],
        {}, {fileViewer:true,downloadCheck:{filename:'resume.txt',mime_type:'text/plain',text_contains:expected}});
      results.push(result.evidence);
    }
    return results;
  }, {entry, modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
  expect(outcomes[0].ok).toBe(true);
  expect(outcomes[0].downloadCheck).toMatchObject({status:'passed', observedCount:1, textMatched:true,
    actual:{filename:'resume.txt',mimeType:'text/plain',totalBytes:Buffer.byteLength(text),urlKind:'data'}});
  expect(outcomes[1].ok).toBe(false);
  expect(outcomes[1].downloadCheck).toMatchObject({status:'failed',reason:'download_text_mismatch',textMatched:false});
});

test('download_check does not treat an absent receipt or an unobserved Blob payload as verified text', async ({ sdkOrkas: orkas }) => {
  const entry = orkas.createWorkspaceFile('download-check-unavailable/index.html', `<!doctype html>
    <button id="download">Download</button><script>
    document.querySelector('button').onclick=()=>{
      const a=document.createElement('a');a.download='resume.txt';
      a.href=URL.createObjectURL(new Blob(['Sample resume'],{type:'text/plain'}));a.click();
    };</script>`);
  const outcomes = await orkas.electronApp!.evaluate(async (_, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    const results = [];
    for (const filename of ['resume.txt','missing.txt']) {
      const result = await preview.renderResponsiveHtmlPreview(args.entry, [{name:'desktop',width:1280,height:800}],
        {}, {fileViewer:true,downloadCheck:{filename,text_contains:'Sample'}});
      results.push(result.evidence);
    }
    return results;
  }, {entry,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
  expect(outcomes[0].downloadCheck).toMatchObject({status:'incomplete',reason:'download_text_unavailable',observedCount:1});
  expect(outcomes[0].ok).toBe(false);
  expect(outcomes[1].downloadCheck).toMatchObject({status:'incomplete',reason:'download_not_observed',observedCount:0});
  expect(outcomes[1].ok).toBe(false);
});

test('download_check permits metadata-only Blob receipts and rejects ambiguous matches', async ({ sdkOrkas: orkas }) => {
  const blob = orkas.createWorkspaceFile('download-check-boundary/blob.html', `<!doctype html><button>Download</button><script>
    document.querySelector('button').onclick=()=>{const a=document.createElement('a');a.download='resume.txt';
      a.href=URL.createObjectURL(new Blob(['Sample'],{type:'text/plain'}));a.click();};</script>`);
  const duplicates = orkas.createWorkspaceFile('download-check-boundary/duplicates.html', `<!doctype html>
    <a href="data:text/plain,One" download="resume.txt">First</a>
    <a href="data:text/plain,Two" download="resume.txt">Second</a>`);
  const outcomes = await orkas.electronApp!.evaluate(async (_, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    const results = [];
    for (const entry of [args.blob,args.duplicates]) {
      const result = await preview.renderResponsiveHtmlPreview(entry,[{name:'desktop',width:1280,height:800}],{},
        {fileViewer:true,downloadCheck:{filename:'resume.txt',mime_type:'text/plain'}});
      results.push(result.evidence);
    }
    return results;
  }, {blob,duplicates,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
  expect(outcomes[0].downloadCheck).toMatchObject({status:'passed',observedCount:1,actual:{urlKind:'blob',totalBytes:6}});
  expect(outcomes[0].downloadCheck.textMatched).toBeUndefined();
  expect(outcomes[1].downloadCheck).toMatchObject({status:'incomplete',observedCount:2,reason:'ambiguous_download_receipts'});
  expect(outcomes[1].ok).toBe(false);
});

test('separates the absent viewer download receipt from actual responsive render blockers', async ({ sdkOrkas: orkas }) => {
  orkas.createWorkspaceFile('split-preview/resume.txt', 'Sample resume');
  const makePage = (overflow: boolean) => `<!doctype html><meta charset="utf-8">
    <style>a:focus-visible{outline:2px solid blue} ${overflow ? 'main{width:2000px}' : ''}</style>
    <main><a href="mailto:sample@example.com">Contact</a><a href="resume.txt" download="resume.txt">Download</a></main>`;
  const valid = orkas.createWorkspaceFile('split-preview/working.html', makePage(false));
  const broken = orkas.createWorkspaceFile('split-preview/overflow.html', makePage(true));
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    const results = [];
    for (const entry of [args.valid,args.broken]) {
      const result = await preview.renderResponsiveHtmlPreview(entry,
        [{name:'desktop',width:1440,height:900},{name:'mobile',width:390,height:844}], {},
        {fileViewer:true,downloadCheck:{filename:'resume.txt'}});
      results.push(result.evidence);
    }
    return results;
  }, {valid,broken,modulePath:path.resolve(__dirname,'../../src/main/features/html_preview.ts')});
  expect(evidence[0]).toMatchObject({ok:false,basePreview:{status:'passed',blockerCount:0},
    downloadCheck:{status:'incomplete',reason:'download_not_observed',observedCount:0}});
  expect(evidence[0].blockers).toEqual(['Requested download check did not pass']);
  expect(evidence[0].interactions.downloads).toEqual([]);
  expect(evidence[1]).toMatchObject({ok:false,basePreview:{status:'failed'},downloadCheck:{status:'incomplete'}});
  expect(evidence[1].basePreview.blockerCount).toBeGreaterThan(0);
});

test('ordinary sampling selects the available option in standalone fields and forms', async ({ sdkOrkas: orkas }) => {
  const options = '<option value="">Choose</option><optgroup disabled><option value="x">Retired</option></optgroup>'
    + '<option hidden value="x">Hidden</option><option value="x">Current</option>';
  const entry = orkas.createWorkspaceFile('sample-select/index.html', `<!doctype html>
    <label>Plan<select id="plan">${options}</select></label>
    <form><label>Term<select id="term">${options}</select></label><button>Export</button></form>
    <output>Ready</output><script>
    document.querySelector('form').onsubmit = event => {
      event.preventDefault();
      const selected = Array.from(document.querySelectorAll('select'), field => field.selectedOptions[0].text);
      const link = document.createElement('a');
      link.download = selected.join('-') + '.txt';
      link.href = 'data:text/plain,receipt';
      link.click();
      document.querySelector('output').textContent = link.download;
    };
    </script>`);
  const evidence = await orkas.electronApp!.evaluate(async (_, args) => {
    const preview = (process as any).mainModule.require(args.modulePath);
    return (await preview.renderInteractiveHtmlSmoke(args.entry)).evidence;
  }, { entry, modulePath: path.resolve(__dirname, '../../src/main/features/html_preview.ts') });
  expect(evidence.interactions.downloads.map((item: { filename: string }) => item.filename)).toContain('Current-Current.txt');
});
