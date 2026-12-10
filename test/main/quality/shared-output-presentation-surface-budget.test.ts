import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SHARED_PROMPT = path.join(
  __dirname,
  '..',
  '..',
  '..',
  'src',
  'main',
  'prompts',
  'chat_shared_rules.md',
);

// Output-format selection remains in the role-specific presentation hint;
// these fragments own the baseline and the conditionally loaded rich grammar.
// The margin permits small clarity fixes without restoring the removed full
// dashboard example or a second format-selection decision tree.
const OUTPUT_PRESENTATION_CEILING = 1_900;

function outputPresentationSurface(): string {
  const body = fs.readFileSync(SHARED_PROMPT, 'utf8');
  const start = body.indexOf('## Output formats');
  expect(start, 'shared output-format heading must remain present').toBeGreaterThanOrEqual(0);
  const [baseline] = body.slice(start).split(/\r?\n## /, 1);
  return baseline + fs.readFileSync(path.join(path.dirname(SHARED_PROMPT), 'chat_rich_output_rules.md'), 'utf8');
}

describe('shared output-presentation prompt surface', () => {
  it('keeps the resident grammar compact without dropping supported output modes', () => {
    const surface = outputPresentationSurface();
    expect(surface.length).toBeLessThanOrEqual(OUTPUT_PRESENTATION_CEILING);
    expect(surface).toContain('Baseline: standard text/Markdown.');
    expect(surface).toContain('**`:::dashboard`**');
    expect(surface).toContain('**`create_artifact`**');
    expect(surface).not.toMatch(/use `:::dashboard` for structured data/i);
  });

  it('would reject restoring the duplicate chooser and verbose dashboard example', () => {
    const example = {
      schema_version: 1,
      root: { type: 'Stack', props: { gap: 'md' }, children: [
        { type: 'Metric', props: { label: 'Hosts', value: '24', tone: 'positive' } },
        { type: 'Table', props: { columns: [{ key: 'host', label: 'Host' }, { key: 'status', label: 'Status' }],
          rows: [{ host: 'Primary', status: 'Healthy' }, { host: 'Secondary', status: 'Ready' }] } },
      ] },
    };
    const regrown = `${outputPresentationSurface()}\n${[
      'Choose plain text or Markdown for narrative answers and dashboards for structured data.',
      'Use create_artifact only when the user must interact with the result.',
      ':::dashboard',
      JSON.stringify(example, null, 2),
      ':::',
    ].join('\n')}`;
    expect(regrown.length).toBeGreaterThan(OUTPUT_PRESENTATION_CEILING);
  });
});
