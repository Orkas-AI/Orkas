import type { ZodIssue } from 'zod';

// The author corrects and resubmits from this text, so it names the failing
// member and the schema-side expectation. It never echoes rejected values;
// unsupported keys appear only when they are identifier-shaped. Bounded so a
// pathological manifest cannot flood the tool result or the reject log.
const DECLARATION_ERROR_PREFIX = 'invalid application interface declaration in orkas-app.json: ';
const DECLARATION_ISSUE_LIMIT = 3;
const DECLARATION_ERROR_MAX = 600;
const IDENTIFIER_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;

export function declarationError(detail: string): string {
  const text = DECLARATION_ERROR_PREFIX + detail;
  return text.length <= DECLARATION_ERROR_MAX ? text : text.slice(0, DECLARATION_ERROR_MAX - 3) + '...';
}

function declarationPath(issuePath: ReadonlyArray<PropertyKey>): string {
  let out = '';
  for (const part of issuePath) {
    if (typeof part === 'number') out += `[${part}]`;
    else out += (out ? '.' : '') + (typeof part === 'string' && IDENTIFIER_KEY.test(part) ? part : '<key>');
  }
  return out || 'root';
}

/** The schema-side reason for one issue, without its location. */
function declarationReason(issue: ZodIssue): string {
  switch (issue.code) {
    case 'invalid_type': {
      const received = issue.input === null ? 'null' : Array.isArray(issue.input) ? 'array' : typeof issue.input;
      return received === 'undefined' ? 'is required' : `must be ${issue.expected}, received ${received}`;
    }
    case 'invalid_value':
      return issue.values.length === 1
        ? issue.input === undefined ? 'is required' : `must be ${JSON.stringify(issue.values[0])}`
        : `must be one of ${issue.values.join(', ')}`;
    case 'unrecognized_keys': {
      const named = issue.keys.filter(key => IDENTIFIER_KEY.test(key));
      const unnamed = issue.keys.length - named.length;
      const list = [...named.slice(0, 5), ...(named.length > 5 ? [`+${named.length - 5} more`] : []),
        ...(unnamed ? [`${unnamed} other key(s)`] : [])];
      return `has unsupported field(s) ${list.join(', ')}`;
    }
    case 'invalid_format':
      return 'has an invalid format';
    default:
      // Remaining zod messages and data-contract refinements are schema-authored.
      return `: ${issue.message}`;
  }
}

/** Group identical reasons; unsupported fields first because an invented
 *  member (e.g. `interfaces`) usually explains the missing required ones. */
export function describeDeclarationIssues(issues: readonly ZodIssue[]): string {
  const groups = new Map<string, string[]>();
  const ordered = [...issues].sort((a, b) => Number(b.code === 'unrecognized_keys') - Number(a.code === 'unrecognized_keys'));
  for (const issue of ordered) {
    const reason = declarationReason(issue);
    const paths = groups.get(reason) ?? [];
    paths.push(declarationPath(issue.path));
    groups.set(reason, paths);
  }
  const rendered = [...groups].map(([reason, paths]) => {
    const where = paths.slice(0, DECLARATION_ISSUE_LIMIT).join(', ') + (paths.length > DECLARATION_ISSUE_LIMIT ? ` (+${paths.length - DECLARATION_ISSUE_LIMIT} more)` : '');
    return reason.startsWith(':') ? where + reason : `${where} ${reason}`;
  });
  const shown = rendered.slice(0, DECLARATION_ISSUE_LIMIT).join('; ');
  return rendered.length > DECLARATION_ISSUE_LIMIT ? `${shown} (+${rendered.length - DECLARATION_ISSUE_LIMIT} more)` : shown;
}
