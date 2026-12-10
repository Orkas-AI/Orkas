/**
 * Read the element markers an inner_browser observation writes in its text,
 * e.g. `[e12 input:email "Email" placeholder="you@example.com" sensitive]`,
 * into rows that end-to-end cases can select by label, kind or state.
 */
export interface ObservedElement {
  ref: string;
  kind: string;
  /** The marker's kind, also exposed as `role` for role-based selection. */
  role: string;
  label: string;
  tag?: string;
  input_type?: string;
  href?: string;
  placeholder?: string;
  options?: string[];
  option_count?: number;
  sensitive?: boolean;
  disabled?: boolean;
  checked?: boolean;
  fillable?: boolean;
  requires_user_action?: boolean;
}

const MARKER = /\[(e[1-9][0-9]*) ((?:"(?:[^"\\\n]|\\.)*"|[^\]"\n])*)\]/g;
const TOKEN = /placeholder="(?:[^"\\]|\\.)*"|options:(?:"(?:[^"\\]|\\.)*",?)+|"(?:[^"\\]|\\.)*"|\+\d+ more|\S+/g;
const FLAGS = new Set(['disabled', 'checked', 'unchecked', 'mixed', 'selected', 'pressed', 'expanded', 'collapsed',
  'sensitive', 'readonly', 'multiple', 'requires_user_action', 'no']);
const TEXT_ENTRY = new Set(['input', 'textarea', 'editable']);

function parseMarker(ref: string, body: string): ObservedElement {
  const tokens = body.match(TOKEN) || [];
  const kindWords: string[] = [];
  let index = 0;
  while (index < tokens.length && !tokens[index].startsWith('"') && !FLAGS.has(tokens[index])
    && !/^(?:placeholder=|options:|href=)/.test(tokens[index])) kindWords.push(tokens[index++]);
  const kind = kindWords.join(' ');
  const element: ObservedElement = { ref, kind, role: kind, label: '' };
  if (tokens[index]?.startsWith('"')) element.label = JSON.parse(tokens[index++]);
  let readonly = false;
  for (; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.startsWith('placeholder=')) element.placeholder = JSON.parse(token.slice('placeholder='.length));
    else if (token.startsWith('href=')) element.href = token.slice('href='.length);
    else if (token.startsWith('options:')) {
      element.options = JSON.parse(`[${token.slice('options:'.length).replace(/,$/, '')}]`);
      element.option_count = element.options!.length;
    } else if (/^\+\d+ more$/.test(token)) element.option_count = (element.option_count || 0) + Number(token.slice(1, token.indexOf(' ')));
    else if (token === 'no' && tokens[index + 1] === 'options') { element.options = []; element.option_count = 0; index += 1; }
    else if (token === 'checked') element.checked = true;
    else if (token === 'unchecked') element.checked = false;
    else if (token === 'sensitive') element.sensitive = true;
    else if (token === 'disabled') element.disabled = true;
    else if (token === 'readonly') readonly = true;
    else if (token === 'requires_user_action') element.requires_user_action = true;
  }
  const base = kind.split(' ')[0];
  if (kind.startsWith('input')) {
    element.tag = 'input';
    element.input_type = kind.includes(':') ? kind.slice(kind.indexOf(':') + 1) : 'text';
  } else if (base === 'checkbox' || base === 'radio') {
    element.tag = 'input';
    element.input_type = base;
  } else if (kind === 'file input') {
    element.tag = 'input';
    element.input_type = 'file';
  } else if (base === 'select') element.tag = 'select';
  else if (base === 'link') element.tag = 'a';
  else if (base === 'textarea') element.tag = 'textarea';
  element.fillable = !readonly && (TEXT_ENTRY.has(base) || base.startsWith('input')) && element.input_type !== 'file';
  return element;
}

export function elementsOf(observation: { text?: unknown } | null | undefined): ObservedElement[] {
  const text = typeof observation?.text === 'string' ? observation.text : '';
  return [...text.matchAll(MARKER)].map(match => parseMarker(match[1], match[2]));
}
