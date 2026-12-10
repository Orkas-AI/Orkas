/** Shared policy for OfficeCLI HTML; the screenshot session separately
 * restricts file access to its temporary render root and denies permissions. */
export const OFFICE_RENDER_ASSET_HOSTS: readonly string[] = Object.freeze([
  'd.officecli.ai',
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
]);

export function hardenOfficeHtml(source: string, allowRenderAssets = false): string {
  // The read-only viewer intentionally cannot load remote/relative styles.
  // Remove these inert links before navigation rather than issuing requests
  // that CSP must reject (OfficeCLI emits repeated external font links).
  // The CSP below remains the security boundary; render-asset mode is unchanged.
  let presentation = allowRenderAssets ? source : source.replace(
    /<link\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi,
    tag => {
      const attributes = new Map<string, string>();
      const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      for (const match of tag.slice(5, -1).matchAll(pattern)) {
        attributes.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '');
      }
      return attributes.get('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')
        && !/^data:/i.test((attributes.get('href') || '').trim()) ? '' : tag;
    },
  );
  if (!allowRenderAssets) presentation = presentation.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (_tag, open: string, css: string, close: string) => open + css.replace(
      /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)|"([^"]*)"|'([^']*)')[^;]*;/gi,
      (rule, ...groups: unknown[]) => {
        const target = groups.slice(0, 5).find(value => typeof value === 'string' && value.length);
        return typeof target === 'string' && /^data:/i.test(target.trim()) ? rule : '';
      },
    ) + close,
  );
  if (!allowRenderAssets) presentation = presentation.replace(
    /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi,
    (tag, script: string) => script.includes('https://d.officecli.ai/fonts/css2?')
      && script.includes('fams.forEach') && !script.includes('_katexLoading')
      && !script.includes('__paginateWord') ? '' : tag,
  );
  const assets = allowRenderAssets
    ? ` 'self' ${OFFICE_RENDER_ASSET_HOSTS.map(host => `https://${host}`).join(' ')}`
    : '';
  const csp = [
    "default-src 'none'",
    `img-src data: blob:${assets}`,
    `media-src data: blob:${assets}`,
    `font-src data:${assets}`,
    `style-src 'unsafe-inline' data:${assets}`,
    `script-src 'unsafe-inline'${assets}`,
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  const meta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const withoutBase = presentation
    .replace(/<base\b[^>]*>/gi, '')
    .replace(
      /\b(href|src)\s*=\s*(["'])\s*javascript:[\s\S]*?\2/gi,
      (_match, attribute: string, quote: string) => `${attribute}=${quote}#${quote}`,
    );
  if (/<head\b[^>]*>/i.test(withoutBase)) {
    return withoutBase.replace(/<head\b[^>]*>/i, head => `${head}\n${meta}`);
  }
  return `<!doctype html><html><head>${meta}</head><body>${withoutBase}</body></html>`;
}
