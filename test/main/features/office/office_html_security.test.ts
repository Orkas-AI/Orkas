import { describe, it, expect } from 'vitest';
import { hardenOfficeHtml } from '../../../../src/main/features/office/office_html_security';

describe('Office HTML offline presentation policy', () => {
  it.each([
    '<link rel="stylesheet" href="https://d.officecli.ai/fonts/css2?family=Example">',
    "<LINK HREF='//fonts.googleapis.com/css?family=Example' REL='alternate stylesheet'>",
    '<link rel=stylesheet href=styles.css>',
    '<link rel="stylesheet" href="https://fonts.example/a>b">',
  ])('removes a stylesheet that the existing offline CSP cannot load: %s', tag => {
    const html = hardenOfficeHtml(`<html><head>${tag}<style>p { color: black }</style></head><body><p>Local text</p></body></html>`);
    expect(html).not.toContain(tag);
    expect(html).toContain('<p>Local text</p>');
    expect(html).toContain('<style>p { color: black }</style>');
    expect(html).toContain("style-src 'unsafe-inline' data:");
    expect(html).toContain("connect-src 'none'");
  });
  it('preserves allowed data stylesheets and inline pagination without granting network access', () => {
    const tag = '<link rel="stylesheet" href="data:text/css,p%7Bcolor:black%7D">';
    const html = hardenOfficeHtml(`<head>${tag}</head><script>window.paginate = true;</script>`);
    expect(html).toContain(tag);
    expect(html).toContain('window.paginate = true;');
    expect(html).not.toContain("style-src 'unsafe-inline' data: 'self'");
  });
  it('does not alter the existing explicit render-asset mode', () => {
    const tag = '<link rel="stylesheet" href="https://d.officecli.ai/fonts/css2?family=Example">';
    expect(hardenOfficeHtml(`<head>${tag}</head>`, true)).toContain(tag);
  });
  it('removes unavailable CSS imports without weakening CSP or changing unrelated styles', () => {
    const source = '<head><style>@import url("https://d.officecli.ai/fonts/css"); @import "https://fonts.example/style"; p { color: black }</style></head>';
    const html = hardenOfficeHtml(source);
    expect(html).not.toContain('@import');
    expect(html).toContain('p { color: black }');
    expect(html).toContain("font-src data:");
    expect(hardenOfficeHtml(source, true)).toContain('@import');
  });
  it('omits only the pinned standalone remote-font bootstrap, retaining the inline paginator', () => {
    const fonts = '<script>fams.forEach(function(f){var l=document.createElement(\"link\");l.href=\"https://d.officecli.ai/fonts/css2?\"+f;document.head.appendChild(l);});</script>';
    const paginator = '<script>window.__paginateWord = function() { return 4; };</script>';
    expect(hardenOfficeHtml(`<head>${fonts}</head>${paginator}`)).not.toContain('fams.forEach');
    expect(hardenOfficeHtml(`<head>${fonts}</head>${paginator}`)).toContain(paginator);
    expect(hardenOfficeHtml(`<head>${fonts}</head>${paginator}`, true)).toContain(fonts);
  });
});
