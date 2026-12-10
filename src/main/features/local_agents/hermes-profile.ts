const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface HermesProfileList {
  names: string[];
  active: string | null;
}

function profileSelectors(args: readonly string[]): Map<number, { length: number; name: string }> {
  const selectors = new Map<number, { length: number; name: string }>();
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const arg = args[i];
    if (arg === '--profile' || arg === '-p') {
      const name = args[i + 1] || '';
      const valid = PROFILE_ID.test(name);
      selectors.set(i, { length: valid ? 2 : 1, name: valid ? name : '' });
      if (valid) i++;
    } else if (arg.startsWith('--profile=')) {
      const name = arg.slice('--profile='.length);
      selectors.set(i, { length: 1, name: PROFILE_ID.test(name) ? name : '' });
    }
  }
  return selectors;
}

export function hermesProfileArgs(args: readonly string[] = []): string[] {
  const selected = [...profileSelectors(args).values()].find(selector => selector.name);
  return selected ? ['--profile', selected.name] : [];
}

/** The detail page edits the profile selector in the existing runtime args. */
export function updateHermesProfileArgs(args: string[], name: string): string[] {
  if (name && !PROFILE_ID.test(name)) return args;
  const selectors = profileSelectors(args);
  const remaining = [];
  for (let i = 0; i < args.length; i++) {
    const selector = selectors.get(i);
    if (selector) i += selector.length - 1;
    else remaining.push(args[i]);
  }
  return name ? ['--profile', name, ...remaining] : remaining;
}

/** Hermes provides a padded CLI table rather than a JSON profile inventory.
 * Recognize its header and rows, retaining only canonical profile IDs. */
export function parseHermesProfiles(stdout: string): HermesProfileList | null {
  const lines = stdout.split(/\r?\n/);
  const header = lines.findIndex(line => /^\s*Profile\s+Model\s+Gateway\s+Alias(?:\s+Distribution)?\s*$/.test(line));
  if (header < 0) {
    return stdout.trim() === 'No profiles found.' ? { names: [], active: null } : null;
  }
  if (!/^\s*(?:─+\s+){3,4}─+\s*$/.test(lines[header + 1] || '')) return null;
  const names = new Set<string>();
  let active: string | null = null;
  for (const line of lines.slice(header + 2)) {
    if (!line.trim()) break;
    const row = /^ (◆| )(.{15,}) (.{28}) (running|stopped|delete incomplete)(?:\s|$)/u.exec(line);
    if (!row) return null;
    if (row[4] === 'delete incomplete') continue;
    const label = row[2].trim();
    const name = / \(([a-z0-9][a-z0-9_-]{0,63})\)$/.exec(label)?.[1] || label;
    if (!PROFILE_ID.test(name) || names.has(name) || (row[1] === '◆' && active)) return null;
    names.add(name);
    if (row[1] === '◆') active = name;
  }
  return { names: [...names], active };
}
