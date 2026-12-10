// Exercise the production renderer in real Chromium with known Office HTML.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, BrowserWindow, session } = require('electron');
const pc = process.argv[2];
const output = process.argv[3];
app.setPath('userData', path.join(process.env.ORKAS_WORKSPACE_ROOT, 'browser'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
require(path.join(pc, 'node_modules/tsx/dist/cjs/index.cjs'));
let html = '';
const engine = path.join(pc, 'src/main/features/office/office_engine.ts');
require.cache[engine] = { id: engine, filename: engine, loaded: true, exports: {
  runOfficeCli: async args => {
    fs.writeFileSync(args[args.indexOf('-o') + 1], html);
    return { code: 0, stdout: '', stderr: '' };
  },
} };
const { renderOfficePageToPng } = require(path.join(pc, 'src/main/features/office/office_page_renderer.ts'));
let security;
class ObservedWindow extends BrowserWindow {
  constructor(options) {
    super(options);
    this.webContents.on('console-message', details => security.logs.push({ level: details.level, message: details.message }));
    const capture = this.webContents.capturePage.bind(this.webContents);
    this.webContents.capturePage = async rect => {
      if (process.argv[4] === 'regions') security.captures++;
      Object.assign(security, await this.webContents.executeJavaScript(`(async () => {
        if (window.securityProbe) return window.securityProbe.finished.then(() => window.securityProbe.facts);
        return {
          sheets: Array.from(document.querySelectorAll('.sheet-content')).filter(el => el.offsetParent !== null)
            .map(el => ({ index: el.dataset.sheet, text: el.textContent })),
          tabs: Array.from(document.querySelectorAll('.sheet-tab.active')).map(el => el.dataset.sheet),
        };
      })()`));
      return capture(rect);
    };
  }
}
app.whenReady().then(async () => {
  const rows = [];
  try {
    if (process.argv[4] === 'regions') {
      const root = process.env.ORKAS_WORKSPACE_ROOT;
      // Controlled native HTML, not a claim about a real complex workbook.
      // A sibling chart can cover cells but must not disappear from evidence.
      for (const overlay of [false, true]) {
        security = { logs: [], captures: 0 };
        html = `<!doctype html><style>body{margin:0}.sheet-content{display:flex}
          .table-wrapper{position:relative;width:200px;height:200px}
          table{width:200px;height:200px}.chart-container{position:absolute;left:0;top:0;width:100px;height:100px;background:red}</style>
          <div class="sheet-content active" data-sheet="0"><div class="table-wrapper">
          <table><tbody><tr><td>VISIBLE_CELL</td></tr></tbody></table>
          ${overlay ? '<div class="chart-container">OVERLAY_FACT</div>' : ''}</div></div>`;
        try {
          const png = await renderOfficePageToPng(path.join(root, 'fixture.xlsx'), root, '1', undefined, {
            loadElectron: async () => ({ BrowserWindow: ObservedWindow, session }),
            regionLayout: { onLayout() {}, onText() {} },
          });
          rows.push({ overlay, rendered: png.length > 0, security });
        } catch (error) { rows.push({ overlay, rendered: false, error: error.message, security }); }
        if (BrowserWindow.getAllWindows().length !== 0) throw new Error('Preview window leaked');
      }
    } else if (process.argv[4] === 'worksheets') {
      // Positions 2 and 4 deliberately have identical content. Identity, not
      // differing image hashes, determines whether the requested sheet exists.
      for (const page of ['1', '3', '4', '2', '5', '1']) {
        security = { logs: [] };
        html = `<!doctype html><style>body{margin:0}.sheet-content{display:none}.sheet-content.active{display:block}</style>
          ${['FIRST', 'IDENTICAL', 'THIRD', 'IDENTICAL'].map((text, index) =>
            `<div class="sheet-content${index === 0 ? ' active' : ''}" data-sheet="${index}">${text}</div>`).join('')}
          ${[0, 1, 2, 3].map(index => `<div class="sheet-tab${index === 0 ? ' active' : ''}" data-sheet="${index}"></div>`).join('')}`;
        try {
          const png = await renderOfficePageToPng(path.join(process.env.ORKAS_WORKSPACE_ROOT, 'fixture.xlsx'), process.env.ORKAS_WORKSPACE_ROOT, page, undefined, {
            loadElectron: async () => ({ BrowserWindow: ObservedWindow, session }),
          });
          rows.push({ page, rendered: true, security, pngHash: crypto.createHash('sha256').update(png).digest('hex') });
        } catch (error) { rows.push({ page, rendered: false, error: error.message }); }
        if (BrowserWindow.getAllWindows().length !== 0) throw new Error('Preview window leaked');
      }
    } else {
      for (const [extension, container] of [['docx', 'page'], ['pptx', 'slide'], ['xlsx', 'sheet-content']]) {
        for (const visible of [true, false]) {
          // A real, empty page is valid. Hidden pages model an out-of-range
          // selection emitted with exit code 0 by the pinned native engine.
          security = { logs: [] };
          html = `<!doctype html><style>body{margin:0}.${container}{width:200px;height:200px;display:${visible ? 'block' : 'none'}}</style><div class="${container} active" data-sheet="0"></div>
  <script>
  window.securityProbe = { facts: { inlineScript: true, nodeAccess: typeof require !== 'undefined', evalBlocked: false, connectBlocked: false } };
  try { eval('window.securityProbe.facts.evalRan = true'); } catch { window.securityProbe.facts.evalBlocked = true; }
  window.securityProbe.finished = fetch('data:text/plain,controlled-probe')
    .then(() => {}).catch(() => { window.securityProbe.facts.connectBlocked = true; });
  </script>`;
          try {
            const png = await renderOfficePageToPng(path.join(process.env.ORKAS_WORKSPACE_ROOT, `fixture.${extension}`), process.env.ORKAS_WORKSPACE_ROOT, visible ? '1' : '3', undefined, {
              loadElectron: async () => ({ BrowserWindow: ObservedWindow, session }),
            });
            rows.push({ extension, visible, rendered: png.length > 0, security });
          } catch (error) {
            rows.push({ extension, visible, rendered: false, error: error.message });
          }
        }
      }
    }
    fs.writeFileSync(output, JSON.stringify(rows));
  } catch (error) { console.error(error); process.exitCode = 1; }
  finally { app.exit(process.exitCode || 0); }
});
