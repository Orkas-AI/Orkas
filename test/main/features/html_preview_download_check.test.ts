import { describe, expect, it } from 'vitest';
import { matchObservedInlineText, parseHtmlPreviewDownloadCheck } from '../../../src/main/features/html_preview_download_check';
import { htmlPreviewStepsScript, parseHtmlPreviewSteps } from '../../../src/main/features/html_preview_steps';

describe('bounded browser download observation', () => {
  it('matches complete UTF-8 inline bytes, including text beyond a diagnostic prefix', async () => {
    const text = 'a'.repeat(1200) + '中文末尾';
    expect(await matchObservedInlineText('data:text/plain;charset=utf-8;base64,' + Buffer.from(text).toString('base64'),
      'text/plain', '中文末尾')).toEqual({ matched: true, totalBytes: Buffer.byteLength(text) });
    expect(await matchObservedInlineText('data:text/plain,old', 'text/plain', 'new')).toEqual({ matched: false, totalBytes: 3 });
  });

  it('leaves non-inline, non-text, invalid or over-budget bytes unverified', async () => {
    for (const [url, mime] of [
      ['https://example.invalid/resume.txt', 'text/plain'],
      ['file:///resume.txt', 'text/plain'],
      ['blob:opaque', 'text/plain'],
      ['data:application/octet-stream,Sample', 'application/octet-stream'],
      ['data:text/plain;base64,/w==', 'text/plain'],
      ['data:text/plain,' + 'x'.repeat(16 * 1024 + 1), 'text/plain'],
    ]) expect(await matchObservedInlineText(url, mime, 'Sample')).toBeUndefined();
  });

  it('accepts only an explicit bounded receipt assertion and preserves old step shapes', () => {
    const valid = { filename: 'resume.txt', text_contains: 'sample' };
    expect(parseHtmlPreviewDownloadCheck(valid)).toEqual(valid);
    for (const invalid of [null, [], {}, {filename:'x',text_contains:''}, {filename:'x',url:'data:text/plain,x'}, {filename:'x'.repeat(1001)}])
      expect(typeof parseHtmlPreviewDownloadCheck(invalid)).toBe('string');
    const old = [{ action: 'fill', selector: '#email', value: 'sample@example.com' }, {action:'read_text',selector:'output',expected:'Saved'}];
    expect(parseHtmlPreviewSteps(old)).toEqual(old);
    const script = htmlPreviewStepsScript(parseHtmlPreviewSteps(old) as any);
    expect(() => new Function('return ' + script)).not.toThrow();
  });
});
