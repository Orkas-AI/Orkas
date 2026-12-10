import { it, expect, vi } from 'vitest';
import { existsSync } from 'node:fs';
import AdmZip from 'adm-zip';
import { spawn, type ChildProcess } from 'node:child_process';
import { rm } from 'node:fs/promises';
import sharp from 'sharp';

const doubles = vi.hoisted(() => ({ warn: vi.fn(), render: vi.fn(), close: vi.fn() }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ warn: doubles.warn }) }));
vi.mock('../../../../src/main/features/office/office_page_renderer', () => ({ renderOfficePageToPng: doubles.render }));
vi.mock('../../../../src/main/features/office/office_engine', () => ({ closeOfficeFile: doubles.close }));
import { renderRegionWordPage } from '../../../../src/main/features/group_chat/region-question-document';

it.each([
  { code: 'E_OFFICE_RENDER_CAPTURE_TIMEOUT', exitCode: 7, expected: 'E_OFFICE_RENDER_CAPTURE_TIMEOUT', exit: 7 },
  { code: 'PRIVATE_DOCUMENT_LOCATOR', exitCode: Infinity, expected: 'word_render_failed', exit: null },
])('keeps failed Word evidence closed, sanitizes diagnostics and releases temporary state: $expected', async sample => {
  doubles.warn.mockClear(); doubles.render.mockClear(); doubles.close.mockClear();
  const zip = new AdmZip();
  zip.addFile('word/document.xml', Buffer.from('<document/>'));
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  const bytes = zip.toBuffer();
  doubles.render.mockRejectedValue(Object.assign(new Error('PRIVATE_DOCUMENT_TEXT'), { code: sample.code, exitCode: sample.exitCode }));
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(renderRegionWordPage(bytes, 1)).rejects.toMatchObject({ code: 'unsupported_document' });
    const root = doubles.render.mock.calls[attempt][1];
    expect(existsSync(root)).toBe(false);
  }
  expect(doubles.warn.mock.calls).toEqual(Array.from({ length: 2 }, () => ['Word region rendering failed', {
    error_code: sample.expected, exit_code: sample.exit,
  }]));
  expect(JSON.stringify(doubles.warn.mock.calls)).not.toContain('PRIVATE');
  expect(doubles.close).toHaveBeenCalledTimes(2);
});

it.skipIf(process.platform !== 'win32')('finishes valid evidence after a briefly locked Windows temporary source is released', async () => {
  const zip = new AdmZip();
  zip.addFile('word/document.xml', Buffer.from('<document/>'));
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  let child: ChildProcess | undefined, closed: Promise<void> | undefined, root: string | undefined;
  doubles.render.mockImplementation(async (file: string, directory: string, _page: string, _signal: unknown, deps: any) => {
    root = directory;
    const script = `$f=[System.IO.File]::Open('${file.replace(/'/g, "''")}',[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::None); Write-Output 'ready'; Start-Sleep -Milliseconds 450; $f.Dispose()`;
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['ignore','pipe','pipe'] });
    closed = new Promise(resolve => child!.once('close', () => resolve()));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Temporary lock fixture did not become ready')), 5000);
      child!.once('error', error => { clearTimeout(timer); reject(error); });
      child!.stdout!.on('data', bytes => { if (String(bytes).includes('ready')) { clearTimeout(timer); resolve(); } });
    });
    deps.regionLayout.onLayout({ pageCount: 1 });
    deps.regionLayout.onText([]);
    return sharp({ create: { width: 40, height: 40, channels: 3, background: '#ffffff' } }).png().toBuffer();
  });
  try {
    await expect(renderRegionWordPage(zip.toBuffer(), 1)).resolves.toMatchObject({ format: 'docx', page: 1, pageCount: 1 });
    expect(root && existsSync(root)).toBe(false);
  } finally {
    if (child?.exitCode === null) child.kill();
    await closed;
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 15_000);
