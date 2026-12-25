/** Explicit, bounded DOM verification for a disposable offline HTML preview.
 *  The caller supplies data only; the host owns every executable operation. */
// A native select cannot offer hidden options or choices under a disabled group.
export const HTML_PREVIEW_UNAVAILABLE_CHOICE = ':disabled, [hidden], [inert], [aria-disabled="true"]';
export const HTML_PREVIEW_STEP_LIMIT = 12;
export const HTML_PREVIEW_STEP_SELECTOR_LIMIT = 256;
export const HTML_PREVIEW_STEP_VALUE_LIMIT = 1000;
const VALUE_LIMIT = HTML_PREVIEW_STEP_VALUE_LIMIT;
const INLINE_TEXT_BYTES = 16 * 1024;
const INLINE_URL_CHARS = 64 * 1024;
export const HTML_PREVIEW_STEP_ATTRIBUTES = [
  'href', 'aria-checked', 'aria-expanded', 'aria-selected', 'aria-disabled', 'aria-pressed', 'aria-current',
] as const;
export const HTML_PREVIEW_STEP_ACTIONS = ['fill', 'select', 'click', 'read_text', 'read_value', 'read_attribute', 'read_inline_download'] as const;
const actionSpecificFields = new Set(['value', 'expected', 'attribute', 'contains']);
export type HtmlPreviewStepAction = typeof HTML_PREVIEW_STEP_ACTIONS[number];
export type HtmlPreviewStep =
  | { action: 'fill' | 'select'; selector: string; value: string }
  | { action: 'click'; selector: string }
  | { action: 'read_text' | 'read_value'; selector: string; expected?: string }
  | { action: 'read_attribute'; selector: string; attribute: typeof HTML_PREVIEW_STEP_ATTRIBUTES[number]; expected?: string }
  | { action: 'read_inline_download'; selector: string; expected?: string; contains?: string };

export interface HtmlPreviewStepResult {
  index: number;
  action: HtmlPreviewStepAction;
  status: 'passed' | 'failed' | 'incomplete';
  actual?: string;
  expected?: string;
  contains?: string;
  download?: {
    kind: 'inline_data_declaration';
    filename: string;
    mimeType: string;
    totalBytes: number;
  };
  truncated?: true;
  reason?: string;
}
export interface HtmlPreviewStepEvidence {
  status: 'passed' | 'failed' | 'incomplete';
  viewport: 'desktop' | 'mobile' | 'embed';
  requested: number;
  summary?: { passed: number; failed: number; incomplete: number; notRun: number };
  results: HtmlPreviewStepResult[];
  reason?: string;
}

interface StepError {
  field: string;
  reason: string;
  message: string;
  expected: string;
}

export function parseHtmlPreviewSteps(raw: unknown): HtmlPreviewStep[] | StepError {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > HTML_PREVIEW_STEP_LIMIT)
    return { field: 'steps', reason: 'invalid_arguments', message: 'steps must contain 1 to 12 actions',
      expected: `Supply 1 to ${HTML_PREVIEW_STEP_LIMIT} actions.` };
  const steps: HtmlPreviewStep[] = [];
  for (const [index, item] of raw.entries()) {
    const stepPath = `steps[${index}]`;
    const error = (field: string, expected: string): StepError => ({
      field: field ? `${stepPath}.${field}` : stepPath, reason: 'invalid_value',
      message: `${stepPath}: ${expected}`, expected,
    });
    if (!item || typeof item !== 'object' || Array.isArray(item)) return error('', 'expected an action object');
    const { action, selector, value, expected, attribute, contains } = item;
    if (!HTML_PREVIEW_STEP_ACTIONS.includes(action)) return error('action', `action must be one of ${HTML_PREVIEW_STEP_ACTIONS.join(', ')}`);
    if (typeof selector !== 'string' || !selector.trim() || selector.length > HTML_PREVIEW_STEP_SELECTOR_LIMIT)
      return error('selector', 'selector must be a non-empty CSS selector up to 256 characters');
    const input = action === 'fill' || action === 'select';
    const read = ['read_text', 'read_value', 'read_attribute', 'read_inline_download'].includes(action);
    const keys = new Set(['action', 'selector', ...(input ? ['value'] : read ? ['expected'] : []),
      ...(action === 'read_attribute' ? ['attribute'] : []),
      ...(action === 'read_inline_download' ? ['contains'] : [])]);
    const unexpectedField = Object.keys(item).find(key => !keys.has(key));
    if (unexpectedField !== undefined) {
      // Only declared field names are safe to return. Keep unknown keys and all values private.
      const known = actionSpecificFields.has(unexpectedField);
      const field = known ? `${stepPath}.${unexpectedField}` : stepPath;
      return {
        field, reason: 'unsupported_field',
        message: known ? `${field} is not supported for action ${action}.` : `${stepPath}: unexpected field for action ${action}.`,
        expected: `Allowed fields for ${action}: ${[...keys].join(', ')}.`
          + (read && action !== 'read_inline_download' ? ' Use expected for an exact match or omit it to read the result.' : ''),
      };
    }
    if (input && (typeof value !== 'string' || value.length > VALUE_LIMIT)) return error('value', 'value must be a string up to 1000 characters');
    if (read && expected !== undefined && (typeof expected !== 'string' || expected.length > VALUE_LIMIT))
      return error('expected', 'expected must be a string up to 1000 characters');
    if (action === 'read_attribute' && !HTML_PREVIEW_STEP_ATTRIBUTES.includes(attribute))
      return error('attribute', `attribute must be one of ${HTML_PREVIEW_STEP_ATTRIBUTES.join(', ')}`);
    if (action === 'read_inline_download' && contains !== undefined
      && (typeof contains !== 'string' || !contains.length || contains.length > VALUE_LIMIT || expected !== undefined))
      return error('contains', 'contains must be a non-empty string up to 1000 characters and cannot be combined with expected');
    const expectation = expected === undefined ? {} : { expected };
    if (input) steps.push({ action, selector, value });
    else if (action === 'read_attribute') steps.push({ action, selector, attribute, ...expectation });
    else if (action === 'read_inline_download') steps.push({ action, selector, ...expectation, ...(contains === undefined ? {} : { contains }) });
    else if (read) steps.push({ action, selector, ...expectation });
    else steps.push({ action, selector });
  }
  return steps;
}

/** A static host-owned script in an isolated world. The page receives only DOM
 * events, not script text or host capabilities. No user gestures are granted. */
export function htmlPreviewStepsScript(steps: readonly HtmlPreviewStep[]): string {
  return `(async () => {
    const steps = ${JSON.stringify(steps)};
    const results = [];
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const visible = element => {
      if (!(element instanceof HTMLElement) || element.closest('[hidden],[inert]')) return false;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return false;
      for (let current = element; current instanceof HTMLElement; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    const resolve = selector => {
      let matches;
      try { matches = document.querySelectorAll(selector); } catch { return { reason: 'invalid_selector' }; }
      if (matches.length !== 1) return { reason: matches.length ? 'ambiguous_selector' : 'missing_element' };
      const element = matches[0];
      return visible(element) ? { element } : { reason: 'element_not_visible' };
    };
    const disabled = el => el.matches(':disabled') || !!el.closest('[aria-disabled="true"],[inert]');
    const allowedValue = el => el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
      || (el instanceof HTMLInputElement && ['text','search','email','tel','url','number','range','date','time','month','week','datetime-local','color'].includes(el.type));
    const editableHost = el => el.isContentEditable && !el.parentElement?.isContentEditable;
    const readInlineDownload = el => {
      if (!(el instanceof HTMLAnchorElement) || !el.hasAttribute('download')) return { reason: 'unsupported_download_target' };
      const href = el.getAttribute('href') || '';
      if (!href.startsWith('data:')) return { reason: 'inline_download_unavailable' };
      if (href.length > ${INLINE_URL_CHARS}) return { reason: 'inline_download_limit' };
      try {
        const url = new URL(href);
        if (url.hash || url.search) return { reason: 'inline_download_unavailable' };
        const comma = url.pathname.indexOf(',');
        if (comma < 0) return { reason: 'inline_download_invalid' };
        const parts = url.pathname.slice(0, comma).split(';');
        const mimeType = (parts.shift() || 'text/plain').toLowerCase();
        if (mimeType.length > 100 || (!(mimeType.startsWith('text/') && /^[a-z0-9.+-]+$/.test(mimeType.slice(5))) && mimeType !== 'application/json'))
          return { reason: 'inline_download_not_text' };
        if (parts.filter(part => part.toLowerCase().startsWith('charset=')).length > 1
          || parts.some((part, index) => !part.toLowerCase().startsWith('charset=')
            && !(part.toLowerCase() === 'base64' && index === parts.length - 1)))
          return { reason: 'inline_download_invalid' };
        const charset = parts.find(part => part.toLowerCase().startsWith('charset='))?.slice(8).toLowerCase();
        if (charset && !['utf-8', 'utf8', 'us-ascii'].includes(charset)) return { reason: 'inline_download_charset' };
        const encoded = decodeURIComponent(url.pathname.slice(comma + 1));
        const bytes = parts.at(-1)?.toLowerCase() === 'base64'
          ? Uint8Array.from(atob(encoded), c => c.charCodeAt(0))
          : new TextEncoder().encode(encoded);
        if (bytes.length > ${INLINE_TEXT_BYTES}) return { reason: 'inline_download_limit' };
        const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        if (charset === 'us-ascii' && bytes.some(byte => byte > 127)) return { reason: 'inline_download_charset' };
        if (!bytes.length) return { reason: 'inline_download_empty', failed: true };
        const filename = el.getAttribute('download') || '';
        if (filename.length > ${VALUE_LIMIT}) return { reason: 'inline_download_limit' };
        return { value, download: { kind: 'inline_data_declaration',
          filename,
          mimeType, totalBytes: bytes.length } };
      } catch { return { reason: 'inline_download_invalid' }; }
    };
    const read = (el, step) => {
      if (step.action === 'read_text') return { value: el.innerText.trim() };
      if (step.action === 'read_attribute') {
        if (step.attribute === 'href' && !(el instanceof HTMLAnchorElement)) return { reason: 'unsupported_attribute_target', failed: true };
        const value = el.getAttribute(step.attribute);
        return value === null ? { reason: 'attribute_missing', failed: true } : { value };
      }
      if (step.action === 'read_inline_download') return readInlineDownload(el);
      return allowedValue(el) ? { value: el.value } : { reason: 'unsupported_value_control', failed: true };
    };
    const notify = el => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    for (const [offset, step] of steps.entries()) {
      const result = { index: offset + 1, action: step.action, status: 'passed' };
      results.push(result);
      const fail = (reason, status = 'failed') => { result.status = status; result.reason = reason; };
      const compare = step.expected !== undefined || step.contains !== undefined;
      const recordExpectation = () => {
        if (step.expected !== undefined) result.expected = step.expected;
        if (step.contains !== undefined) result.contains = step.contains;
      };
      try {
        const isRead = ['read_text', 'read_value', 'read_attribute', 'read_inline_download'].includes(step.action);
        if (isRead) {
          // An explicit expectation may settle asynchronously. Do not wait
          // indefinitely or retry any mutating action.
          for (let attempt = 0; attempt <= 10; attempt++) {
            const {element, reason} = resolve(step.selector);
            if (element) {
              const observation = read(element, step);
              if (observation.value === undefined) {
                fail(observation.reason, observation.failed ? 'failed' : 'incomplete'); recordExpectation(); break;
              }
              const value = observation.value;
              if (observation.download) result.download = observation.download;
              result.actual = value.slice(0, ${VALUE_LIMIT});
              if (value.length > ${VALUE_LIMIT}) result.truncated = true; else delete result.truncated;
              if (!compare) break;
              // Inline text is already fully decoded under the byte cap. The
              // displayed prefix is not the comparison input.
              const fullInline = step.action === 'read_inline_download';
              const matched = step.contains !== undefined ? value.includes(step.contains) : value === step.expected;
              if ((fullInline || !result.truncated) && matched) {
                if (fullInline) recordExpectation();
                break;
              }
              if (attempt === 10) {
                fail(!fullInline && result.truncated ? 'read_limit' : 'expected_mismatch');
                recordExpectation();
              }
            } else if (!compare || attempt === 10 || reason === 'invalid_selector' || reason === 'ambiguous_selector') {
              fail(reason); recordExpectation(); break;
            }
            await sleep(100);
          }
        } else {
          const {element: el, reason} = resolve(step.selector);
          if (!el) fail(reason);
          else if (disabled(el)) fail('element_disabled');
          else if (step.action === 'click') {
            const fileControl = el instanceof HTMLInputElement && el.type === 'file'
              || el instanceof HTMLLabelElement && el.control instanceof HTMLInputElement && el.control.type === 'file';
            if (fileControl) fail('unsupported_file_control');
            else if (el.closest('a[download]')) fail('download_not_supported_in_steps', 'incomplete');
            else { el.click(); await sleep(100); }
          } else if (el.readOnly) fail('element_readonly');
          else if (step.action === 'select') {
            const option = el instanceof HTMLSelectElement && !el.multiple
              ? [...el.options].find(o => o.value === step.value && !o.closest(${JSON.stringify(HTML_PREVIEW_UNAVAILABLE_CHOICE)})) : undefined;
            if (!option) fail('option_unavailable');
            else { el.selectedIndex = option.index; notify(el); await sleep(100); }
          } else if (editableHost(el)) {
            el.focus();
            if (document.activeElement !== el) { fail('focus_unavailable', 'incomplete'); break; }
            const before = new InputEvent('beforeinput', { bubbles: true, cancelable: true,
              inputType: 'insertReplacementText', data: step.value });
            if (!el.dispatchEvent(before)) fail('value_not_accepted');
            else {
              el.textContent = step.value;
              el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: step.value }));
              el.blur();
              await sleep(100);
            }
          } else if (el instanceof HTMLSelectElement || !allowedValue(el)) fail('unsupported_fill_control');
          else {
            const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, step.value);
            if (el.value !== step.value) fail('value_not_accepted');
            else { notify(el); await sleep(100); }
          }
        }
      } catch { fail('interaction_error'); }
      if (result.status !== 'passed') break;
    }
    return { status: results.at(-1)?.status || 'incomplete', results };
  })()`;
}
