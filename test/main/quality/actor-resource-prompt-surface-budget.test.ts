import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const PROMPTS = path.join(__dirname, '..', '..', '..', 'src', 'main', 'prompts');
const COMMANDER_CALL_MECHANICS = /\b(?:charStart|charEnd|E_NEED_STAT|stat_file)\b|\b(?:page mode|before paging)\b/i;
// 2026-11-19: its line repeating the Core task input pointer was removed
// (67 characters); the ceiling keeps the same headroom.
const AGENT_CONTEXT_CEILING = 933;

function section(file: string, heading: string): string {
  const body = fs.readFileSync(path.join(PROMPTS, file), 'utf8');
  const start = body.indexOf(`## ${heading}`);
  expect(start, `${heading} must remain present`).toBeGreaterThanOrEqual(0);
  const end = body.indexOf('\n---', start);
  return body.slice(start, end < 0 ? body.length : end);
}

describe('actor resource-policy prompt surfaces', () => {
  it('keeps Commander resource selection resident without tool call manuals', () => {
    const body = section('chat_commander.md', 'Resources you can use');
    for (const tool of ['library', 'chat_history', 'read_files', 'run_program']) {
      expect(body).toContain('`' + tool + '`');
    }
    // The scoped runner exposes tool_load alongside the generated group directory.
    expect(body).not.toContain('`tool_load`');
    expect(body).not.toMatch(COMMANDER_CALL_MECHANICS);
  });

  it.each([
    'Use charStart/charEnd for ranges. On E_NEED_STAT call stat_file.',
    'Search history with a discriminative query, otherwise read page mode latest at count 10 and follow before paging.',
  ])('detects schema-owned mechanics added to the Commander resources section: %s', mechanics => {
    const body = section('chat_commander.md', 'Resources you can use');
    expect(`${body}\n${mechanics}`).toMatch(COMMANDER_CALL_MECHANICS);
  });

  it('keeps Agent context lookup policy compact', () => {
    const body = section('chat_agent_in_group.md', 'Context / isolation');
    expect(body.length).toBeLessThanOrEqual(AGENT_CONTEXT_CEILING);
  });

  it('rejects re-adding Agent history call mechanics', () => {
    const body = section('chat_agent_in_group.md', 'Context / isolation');
    const regrown = `${body}\nUse chat_history search only with a discriminative phrase; otherwise read page mode latest with count 10 and follow the returned before hint.`;
    expect(regrown.length).toBeGreaterThan(AGENT_CONTEXT_CEILING);
  });
});
