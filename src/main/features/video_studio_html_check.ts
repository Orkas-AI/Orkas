import { TextDecoder } from 'node:util';
import { XMLParser } from 'fast-xml-parser';

export type HtmlStartTag = {
  tagName: string;
  attrs: Record<string, string>;
  start: number;
  end: number;
  rawText?: string;
};

export type HtmlStructure = {
  tags: HtmlStartTag[];
  diagnostics: string[];
  textContent: string;
};

export type HtmlResourceRef = {
  attr: 'src' | 'href' | 'poster' | 'style-url' | 'css-import' | 'importmap' | 'import';
  ref: string;
};

function decodeHtmlAttribute(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

// Numeric references 0x80-0x9F mean windows-1252. Node 24's TextDecoder returns them undecoded.
const legacyHtmlControls = '\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f'
  + '\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178';

function decodeHtmlText(value: string, parser: XMLParser): string {
  // Escape actual markup before using the existing parser's common HTML names.
  // Numeric references follow HTML scalar/control rules and are XML-escaped so
  // a decoded ampersand cannot start a second round of entity expansion.
  const escapeText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const text = value.replace(/[<>]|&(?:AMP|QUOT|LT|GT);|&#([xX][\da-fA-F]+|\d+);/g, (reference, digits: string | undefined) => {
    if (!digits) return reference.startsWith('&') ? reference.toLowerCase() : escapeText(reference);
    const point = digits[0].toLowerCase() === 'x' ? parseInt(digits.slice(1), 16) : Number(digits);
    const character = !point || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? '\ufffd'
      : point >= 0x80 && point <= 0x9f ? legacyHtmlControls[point - 0x80] : String.fromCodePoint(point);
    return escapeText(character);
  });
  return parser.parse(`<text>${text}</text>`).text;
}

function findTagEnd(html: string, start: number): number {
  let quote = '';
  for (let i = start + 1; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote && html[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') return i;
  }
  return -1;
}

function parseStartTag(raw: string, start: number, end: number): HtmlStartTag | null {
  let i = 1;
  while (/\s/.test(raw[i] || '')) i += 1;
  if (!raw[i] || raw[i] === '/' || raw[i] === '!' || raw[i] === '?') return null;

  const nameStart = i;
  while (/[A-Za-z0-9:_-]/.test(raw[i] || '')) i += 1;
  const tagName = raw.slice(nameStart, i).toLowerCase();
  if (!tagName) return null;

  const attrs: Record<string, string> = {};
  while (i < raw.length - 1) {
    while (/\s/.test(raw[i] || '')) i += 1;
    if (i >= raw.length - 1 || raw[i] === '/' || raw[i] === '>') break;

    const attrStart = i;
    while (i < raw.length - 1 && !/[\s=/>]/.test(raw[i] || '')) i += 1;
    const attrName = raw.slice(attrStart, i).toLowerCase();
    if (!attrName) {
      i += 1;
      continue;
    }
    while (/\s/.test(raw[i] || '')) i += 1;
    let value = '';
    if (raw[i] === '=') {
      i += 1;
      while (/\s/.test(raw[i] || '')) i += 1;
      const quote = raw[i] === '"' || raw[i] === "'" ? raw[i] : '';
      if (quote) {
        i += 1;
        const valueStart = i;
        while (i < raw.length - 1 && raw[i] !== quote) i += 1;
        value = raw.slice(valueStart, i);
        if (raw[i] === quote) i += 1;
      } else {
        const valueStart = i;
        while (i < raw.length - 1 && !/[\s>]/.test(raw[i] || '')) i += 1;
        value = raw.slice(valueStart, i);
      }
    }
    attrs[attrName] = decodeHtmlAttribute(value);
  }
  return { tagName, attrs, start, end };
}

const TEXT_BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'dd', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'header', 'hgroup', 'hr', 'html', 'li', 'main', 'nav', 'ol', 'p',
  'pre', 'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
  'svg', 'text',
]);

export function parseHtmlStructure(html: string): HtmlStructure {
  const tags: HtmlStartTag[] = [];
  const diagnostics: string[] = [];
  const textParts: string[] = [];
  let textParser: XMLParser | undefined;
  const appendText = (text: string) => {
    if (!text.includes('&')) { textParts.push(text); return; }
    // Reuse one decoder per document rather than allocate one per price/label.
    textParser ??= new XMLParser({
      htmlEntities: true, parseTagValue: false, trimValues: false,
      processEntities: { maxExpandedLength: Math.max(1024, html.length * 2) },
    });
    textParts.push(decodeHtmlText(text, textParser));
  };
  const lower = html.toLowerCase();
  let i = 0;
  while (i < html.length) {
    const start = html.indexOf('<', i);
    if (start < 0) {
      appendText(html.slice(i));
      break;
    }
    if (start > i) appendText(html.slice(i, start));
    if (html.startsWith('<!--', start)) {
      const commentEnd = html.indexOf('-->', start + 4);
      if (commentEnd < 0) {
        diagnostics.push('unclosed HTML comment');
        break;
      }
      i = commentEnd + 3;
      continue;
    }
    const end = findTagEnd(html, start);
    if (end < 0) {
      diagnostics.push(`unclosed HTML tag near offset ${start}`);
      break;
    }
    const rawTag = html.slice(start, end + 1);
    const tag = parseStartTag(rawTag, start, end + 1);
    const closingName = !tag ? /^<\/\s*([A-Za-z][A-Za-z0-9:_-]*)\s*>$/.exec(rawTag)?.[1].toLowerCase() : undefined;
    // Inline styling and explicit <br>/SVG <tspan> line breaks do not add copy
    // characters. Keep separate blocks/labels apart and retain authored spaces.
    if (TEXT_BLOCK_TAGS.has(tag?.tagName || closingName || '')) textParts.push(' ');
    if (!tag) {
      i = end + 1;
      continue;
    }
    tags.push(tag);
    if ((tag.tagName === 'script' || tag.tagName === 'style') && !html.slice(start, end + 1).trimEnd().endsWith('/>')) {
      const closeStart = lower.indexOf(`</${tag.tagName}`, end + 1);
      if (closeStart < 0) {
        diagnostics.push(`unclosed <${tag.tagName}> element`);
        tag.rawText = html.slice(end + 1);
        break;
      }
      tag.rawText = html.slice(end + 1, closeStart);
      i = closeStart;
      continue;
    }
    i = end + 1;
  }
  return {
    tags,
    diagnostics,
    // Decode per node: joining first could invent a character reference that
    // was split across elements, or decode an escaped ampersand a second time.
    textContent: textParts.join('').replace(/\s+/g, ' ').trim(),
  };
}

export function extractCssUrls(css: string): string[] {
  const refs: string[] = [];
  let i = 0;
  while (i < css.length) {
    if (css.startsWith('/*', i)) {
      const commentEnd = css.indexOf('*/', i + 2);
      i = commentEnd < 0 ? css.length : commentEnd + 2;
      continue;
    }
    if (css.slice(i, i + 3).toLowerCase() !== 'url') {
      i += 1;
      continue;
    }
    const before = i > 0 ? css[i - 1] : '';
    if (before && /[A-Za-z0-9_-]/.test(before)) {
      i += 3;
      continue;
    }
    let cursor = i + 3;
    while (/\s/.test(css[cursor] || '')) cursor += 1;
    if (css[cursor] !== '(') {
      i += 3;
      continue;
    }
    cursor += 1;
    while (/\s/.test(css[cursor] || '')) cursor += 1;
    const quote = css[cursor] === '"' || css[cursor] === "'" ? css[cursor] : '';
    if (quote) cursor += 1;
    const valueStart = cursor;
    while (cursor < css.length) {
      const ch = css[cursor];
      if (ch === '\\') {
        cursor += 2;
        continue;
      }
      if ((quote && ch === quote) || (!quote && ch === ')')) break;
      cursor += 1;
    }
    const value = css.slice(valueStart, cursor).trim();
    if (value) refs.push(value);
    if (quote && css[cursor] === quote) cursor += 1;
    while (cursor < css.length && css[cursor] !== ')') cursor += 1;
    i = cursor < css.length ? cursor + 1 : css.length;
  }
  return refs;
}

export function extractCssImports(css: string): string[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const refs: string[] = [];
  const pattern = /@import\s+(?:url\(\s*)?(?:([\"'])(.*?)\1|([^\s;)'\"]+))\s*\)?[^;]*;/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(withoutComments))) {
    const value = String(match[2] || match[3] || '').trim();
    if (value) refs.push(value);
  }
  return refs;
}

export function extractHtmlResourceRefs(structure: HtmlStructure): HtmlResourceRef[] {
  const refs: HtmlResourceRef[] = [];
  const seen = new Set<string>();
  const add = (attr: HtmlResourceRef['attr'], ref: string) => {
    const value = String(ref || '').trim();
    const key = `${attr}\0${value}`;
    if (!value || seen.has(key)) return;
    seen.add(key);
    refs.push({ attr, ref: value });
  };
  for (const tag of structure.tags) {
    for (const attr of ['src', 'href', 'poster'] as const) {
      if (tag.attrs[attr]) add(attr, tag.attrs[attr]);
    }
    if (tag.attrs.style) extractCssUrls(tag.attrs.style).forEach((ref) => add('style-url', ref));
    if (tag.tagName === 'style' && tag.rawText) extractCssUrls(tag.rawText).forEach((ref) => add('style-url', ref));
  }
  return refs;
}

type JsToken = { kind: 'word' | 'string' | 'template' | 'number' | 'regex' | 'punct'; text: string };

function skipQuoted(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length && source[i] !== quote && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1;
  return i + 1;
}

/** Index just past a template literal's closing backtick, and its text when it has no ${}. */
function skipTemplate(source: string, start: number): { end: number; plain: string | null } {
  let i = start + 1;
  let text = '';
  let plain = true;
  while (i < source.length && source[i] !== '`') {
    if (source[i] === '\\') {
      text += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (source[i] === '$' && source[i + 1] === '{') {
      plain = false;
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        const ch = source[i];
        if (ch === '"' || ch === "'") { i = skipQuoted(source, i); continue; }
        if (ch === '`') { i = skipTemplate(source, i).end; continue; }
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        i += 1;
      }
      continue;
    }
    text += source[i];
    i += 1;
  }
  return { end: i + 1, plain: plain ? text : null };
}

const REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/** Enough of a JavaScript lexer to tell code from comments, strings, templates and regexes. */
function jsTokens(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      const eol = source.indexOf('\n', i);
      i = eol < 0 ? source.length : eol;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = skipQuoted(source, i);
      tokens.push({ kind: 'string', text: source.slice(i + 1, end - 1).replace(/\\(.)/g, '$1') });
      i = end;
      continue;
    }
    if (ch === '`') {
      const { end, plain } = skipTemplate(source, i);
      // A template with ${} has no fixed text; it never names a module.
      tokens.push({ kind: 'template', text: plain ?? '' });
      i = end;
      continue;
    }
    const prev = tokens[tokens.length - 1];
    if (ch === '/' && (!prev
      || (prev.kind === 'punct' && !/^[)\]}]$/.test(prev.text))
      || (prev.kind === 'word' && REGEX_AFTER_WORDS.has(prev.text)))) {
      let j = i + 1;
      let inClass = false;
      while (j < source.length && source[j] !== '\n') {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        else if (source[j] === '/' && !inClass) break;
        j += 1;
      }
      j += 1;
      while (/[a-z]/i.test(source[j] || '')) j += 1;
      tokens.push({ kind: 'regex', text: '' });
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[\w$]/.test(source[j])) j += 1;
      tokens.push({ kind: 'word', text: source.slice(i, j) });
      i = j;
      continue;
    }
    if (/\d/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[\w.]/.test(source[j])) j += 1;
      tokens.push({ kind: 'number', text: source.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: 'punct', text: ch });
    i += 1;
  }
  return tokens;
}

/** The specifier of `... from '<spec>'` in a statement starting at `start`, if it has one. */
function fromSpecifier(tokens: JsToken[], start: number): string | null {
  for (let i = start; i < tokens.length - 1 && i < start + 400; i += 1) {
    const token = tokens[i];
    if (token.kind === 'punct' && token.text === ';') return null;
    if (token.kind === 'word' && (token.text === 'import' || token.text === 'export') && i > start) return null;
    if (token.kind === 'word' && token.text === 'from' && tokens[i + 1].kind === 'string') return tokens[i + 1].text;
  }
  return null;
}

/** Module specifiers a page module imports with a literal string: static imports,
 *  re-exports and import('<literal>'). Imports that are only mentioned, in comments,
 *  strings, templates or regexes, are not imports. */
export function moduleImportSpecifiers(source: string): string[] {
  const tokens = jsTokens(source);
  const specs = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind !== 'word' || (token.text !== 'import' && token.text !== 'export')) continue;
    const prev = tokens[i - 1];
    if (prev && prev.kind === 'punct' && prev.text === '.') continue;
    const next = tokens[i + 1];
    if (!next) continue;
    if (token.text === 'import') {
      if (next.kind === 'string') specs.add(next.text);
      else if (next.kind === 'punct' && next.text === '(') {
        const arg = tokens[i + 2];
        const close = tokens[i + 3];
        if (arg && (arg.kind === 'string' || (arg.kind === 'template' && arg.text)) && close?.kind === 'punct' && close.text === ')') specs.add(arg.text);
      } else if (next.kind === 'word' || (next.kind === 'punct' && (next.text === '{' || next.text === '*'))) {
        const spec = fromSpecifier(tokens, i + 1);
        if (spec !== null) specs.add(spec);
      }
    } else if (next.kind === 'punct' && (next.text === '{' || next.text === '*')) {
      const spec = fromSpecifier(tokens, i + 1);
      if (spec !== null) specs.add(spec);
    }
  }
  return [...specs];
}

/** Where a module specifier points under the page's import map, as the browser
 *  resolves it: an exact entry, else the longest matching entry ending in "/". */
export function resolveModuleSpecifier(spec: string, imports: Record<string, string>): string | null {
  if (Object.prototype.hasOwnProperty.call(imports, spec)) return imports[spec];
  if (/^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(spec)) return spec;
  let prefix = '';
  for (const key of Object.keys(imports)) {
    if (key.endsWith('/') && spec.startsWith(key) && key.length > prefix.length) prefix = key;
  }
  return prefix ? imports[prefix] + spec.slice(prefix.length) : null;
}

export type ModuleScriptRefs = {
  /** Import map targets and what inline module imports resolve to. */
  refs: HtmlResourceRef[];
  /** Bare specifiers the import map does not map. The browser refuses them. */
  unresolved: string[];
  importmapErrors: string[];
};

function scriptType(tag: HtmlStartTag): string {
  return String(tag.attrs.type || '').trim().toLowerCase();
}

/** What a page's import maps and inline module scripts load, read from the page. */
export function extractModuleScriptRefs(structure: HtmlStructure): ModuleScriptRefs {
  const imports: Record<string, string> = {};
  const refs: HtmlResourceRef[] = [];
  const seen = new Set<string>();
  // An import resolving to a mapped file is the same file: report it once.
  const add = (attr: 'importmap' | 'import', ref: string) => {
    if (!ref || seen.has(ref)) return;
    seen.add(ref);
    refs.push({ attr, ref });
  };
  const importmapErrors: string[] = [];
  for (const tag of structure.tags) {
    if (tag.tagName !== 'script' || scriptType(tag) !== 'importmap') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(tag.rawText || '');
    } catch {
      importmapErrors.push('The <script type="importmap"> is not valid JSON, so the browser ignores it.');
      continue;
    }
    const map = (parsed as { imports?: unknown } | null)?.imports;
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      importmapErrors.push('The <script type="importmap"> has no "imports" object.');
      continue;
    }
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        importmapErrors.push(`Import map entry "${key}" is not a string.`);
        continue;
      }
      imports[key] = value;
      add('importmap', value);
    }
  }
  const unresolved = new Set<string>();
  for (const tag of structure.tags) {
    if (tag.tagName !== 'script' || scriptType(tag) !== 'module' || tag.attrs.src) continue;
    for (const spec of moduleImportSpecifiers(tag.rawText || '')) {
      const resolved = resolveModuleSpecifier(spec, imports);
      if (resolved === null) unresolved.add(spec);
      else add('import', resolved);
    }
  }
  return { refs, unresolved: [...unresolved], importmapErrors };
}

/** Quoted relative file paths in page markup or script that name a file a scene can
 *  load: models, textures, data and modules. A path built at run time is not here. */
export function scriptAssetLiterals(text: string): string[] {
  const out = new Set<string>();
  const pattern = /(['"`])([^'"`\s]+?\.(?:glb|gltf|bin|hdr|exr|ktx2|png|jpe?g|webp|avif|gif|svg|json|m?js|css))\1/gi;
  for (const match of text.matchAll(pattern)) {
    const ref = match[2];
    if (ref.includes('${') || ref.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(ref)) continue;
    out.add(ref);
  }
  return [...out];
}
