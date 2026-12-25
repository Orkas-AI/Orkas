import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const PROMPTS_DIR = path.join(
  __dirname,
  '..',
  '..',
  '..',
  'src',
  'main',
  'prompts',
);
const COMMANDER_PROMPT = path.join(PROMPTS_DIR, 'chat_commander.md');
const PROJECT_TASK_RULES = path.join(PROMPTS_DIR, 'chat_project_tasks_rules.md');
const SHARED_RULES = path.join(PROMPTS_DIR, 'chat_shared_rules.md');
const USER_INTENT_RULES = path.join(PROMPTS_DIR, 'chat_user_intent_rules.md');

// Historical source measurements, not capacity limits. The uniform assembled
// prompt + tool estimate lives in agent-initial-overhead.test.ts (test-case
// policy section 5.1); retain these references without resetting for growth.
const HISTORICAL_WHOLE_SOURCE_CHARS = 12_500;
// Includes the previously uncounted input-confirmation fragment, the
// resident execution/manual-entry decision approved in October 2026, and the
// project-recall line (check project memory, then chat_history) confirmed on
// 2026-11-26 (+280 characters), and the review-decision and user-set-status
// task clauses confirmed on 2026-11-28 (+294 characters), and the
// pause-writes-nothing clause confirmed later that day (+117 characters), and
// the delegated app-update clauses merged from the remote branch on
// 2026-11-29 (b1c79ce4fb, f7e86c3b3d; +105 characters), and the shared
// reader-expertise and user-decision reply clauses confirmed on 2026-12-02
// (+921 characters).
// The earlier local reference was 22,800; retain the remote's newer reference.
const HISTORICAL_COMBINED_STATIC_CHARS = 23_720;
// Review alarm, not a semantic limit: raise deliberately when a proven
// resident decision is added. The ceiling must not force system-level routing
// or recovery rules into a Skill, tool schema, or lower-priority runtime data.
// Raised from 6,500 on 2026-12-15 for the confirmed routing-note clause: a
// named Agent gets its part and missing context, never a rewording of the
// user's requirements (a 2026-12-14 brief turned "same format as before" into
// a format the user never asked for).
// Raised to 6,750 on 2026-12-17 for the confirmed async-dispatch clause
// (+180): while an async task runs Commander reports only its own part, and a
// later result adds only what it changes (one request had ended with two
// Commander replies that recommended different next steps).
const ROUTING_SECTION_CEILING = 6_750;

function readSurfaces(): { whole: string; routing: string } {
  const template = fs.readFileSync(COMMANDER_PROMPT, 'utf8');
  const projectTasksRules = fs.readFileSync(PROJECT_TASK_RULES, 'utf8').trim();
  // Budget the largest resident variant. A conditional static fragment must
  // not disappear from the review surface merely because it moved files.
  const whole = template.replace('$project_tasks_rules', projectTasksRules);
  expect(whole).not.toContain('$project_tasks_rules');
  const start = whole.indexOf('## Routing-first algorithm');
  const end = whole.indexOf('\n---\n\n## Creating or editing an agent / skill', start);
  expect(start, 'routing section heading must remain present').toBeGreaterThanOrEqual(0);
  expect(end, 'resource-change section must remain after routing').toBeGreaterThan(start);
  return { whole, routing: whole.slice(start, end) };
}

describe('Commander resident prompt surface', () => {
  it('keeps execution versus manual assistance in the resident owner decision', () => {
    const { whole, routing } = readSurfaces();
    const combined = whole
      + fs.readFileSync(SHARED_RULES, 'utf8')
      + fs.readFileSync(path.join(PROMPTS_DIR, 'chat_rich_output_rules.md'), 'utf8')
      + fs.readFileSync(path.join(PROMPTS_DIR, 'chat_input_interaction_rules.md'), 'utf8')
      + fs.readFileSync(USER_INTENT_RULES, 'utf8');
    console.info('[commander-source-growth]', {
      whole_chars: whole.length, whole_reference: HISTORICAL_WHOLE_SOURCE_CHARS,
      whole_delta: whole.length - HISTORICAL_WHOLE_SOURCE_CHARS,
      combined_chars: combined.length, combined_reference: HISTORICAL_COMBINED_STATIC_CHARS,
      combined_delta: combined.length - HISTORICAL_COMBINED_STATIC_CHARS,
    });
    const decision = routing.slice(routing.indexOf('Otherwise Commander owns the outcome'), routing.indexOf('### Delegate'));
    expect(decision).toMatch(/Commander-owned action requests, use tools to finish authorized work/i);
    expect(decision).toMatch(/preserving required confirmation and protected input/i);
    expect(decision).toMatch(/Give instructions on request or if no workflow can advance the work/i);
    expect(decision).toMatch(/remaining step needs the user in a supported app view[\s\S]*pair concise instructions with its entry card/i);
    expect(decision).not.toContain('instructions or a manual entry');
    const guide = fs.readFileSync(path.join(PROMPTS_DIR, '../../../resources/builtin/system/skills/orkas-guide/SKILL.md'), 'utf8');
    expect(guide).not.toContain('If no dedicated operation exists');
    expect(guide).toContain('this guide supplies product facts');
    expect(guide).toContain('navigation and diagnostic results are not mutation evidence');
  });

  it('distinguishes callable connections from support without imposing setup discovery on ordinary use', () => {
    const { whole } = readSurfaces();
    const connectorRule = whole.split('### Connectors (third-party services)')[1].split('### Attachments and files')[0];
    expect(connectorRule).toContain('callable connections, not all supported services');
    expect(connectorRule).not.toMatch(/list_connector_tools|call_connector_tool/);
    expect(connectorRule).toContain('Never fake missing actions via web or shell');
    expect(connectorRule).toContain('Install custom MCP only for explicitly requested configurations');
    expect(connectorRule).not.toMatch(/connector_setup|inspect|search|guide|browser/i);
  });

  it('keeps routing and delegation in one compact decision kernel', () => {
    const { routing } = readSurfaces();
    expect(routing.length).toBeLessThanOrEqual(ROUTING_SECTION_CEILING);
    expect(routing).not.toContain('## Dispatch tools');
    expect(routing).toContain('`hand_off_to`');
    expect(routing).toContain('`dispatch_to`');
    expect(routing).toContain('`run_worker`');
    expect(routing).not.toMatch(/(?:hand_off_to|dispatch_to|run_worker)\(\{/);
  });

  it('keeps the complete route-and-recovery journey inside the resident kernel', () => {
    const { routing } = readSurfaces();

    // A compact prompt still has to take Commander from current intent through
    // ownership, execution, and recovery. Scoping these assertions to this
    // section catches clauses being moved to a lazy or lower-priority surface.
    expect(routing).toMatch(/resolve the current intent[\s\S]{0,100}before choosing an owner/i);
    expect(routing).toMatch(/light outcome\*\* with Commander: one low-stakes deliverable/i);
    expect(routing).toMatch(/Prefer a high-confidence enabled Agent match/i);
    expect(routing).toMatch(/Do not read a regular Skill for Agent-owned work/i);
    expect(routing).toMatch(/single Agent-owned direct delivery/i);
    expect(routing).toMatch(/consume the result[\s\S]{0,140}combined deliverable the user asked for/i);
    expect(routing).toMatch(/unrequested repetition is not a next action/i);
    expect(routing).toMatch(/owns input sufficiency and execution/i);
    expect(routing).not.toMatch(/Commander Plan|execution Plan|Use a Plan/i);
    expect(routing).toMatch(/Tool schemas own parameters and lifecycle details/i);
    expect(routing).toMatch(/bounded, self-contained, anonymous scan/i);
    expect(routing).toMatch(/independent outcomes[\s\S]{0,120}parallel `dispatch_to`/i);
    expect(routing).toMatch(/dependent outcomes one at a time/i);
    expect(routing).toMatch(/<blocked-on-form \.\.\.\/>/i);
    expect(routing).toMatch(/<worker-error \.\.\.>/i);
  });

  it('keeps routing decisions ordered and recovery gates single-sourced', () => {
    const { routing } = readSurfaces();
    const orderedMarkers = [
      '### Choose the owner',
      'Resolve the current intent',
      'Honor an explicit agent / skill / connector pick',
      '**light outcome**',
      'Prefer a high-confidence enabled Agent match',
      'Otherwise Commander owns the outcome',
      '### Delegate',
      '### Sequence and recover',
    ];
    const positions = orderedMarkers.map((marker) => routing.indexOf(marker));

    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(routing.match(/host or workspace blocker/g)).toHaveLength(1);
    expect(routing.match(/Fresh user evidence/g)).toHaveLength(1);
    // The three-stage kernel keeps selection, execution and recovery resident
    // without a second fallback route or a second blocked-input rule.
    expect(routing.match(/^### /gm)).toHaveLength(3);
    expect(routing.match(/light outcome/g)).toHaveLength(1);
    expect(routing.match(/stop dependent work/g)).toHaveLength(1);
    expect(routing).not.toContain('Answer directly after routing');
    expect(routing).not.toContain('Use anonymous workers only for generic isolated work');
  });

  it('would reject re-adding the removed duplicate delegation block', () => {
    const { routing } = readSurfaces();
    const duplicated = `${routing}\n\n${routing}`;
    expect(duplicated.length).toBeGreaterThan(ROUTING_SECTION_CEILING);
  });

  it('keeps one resident owner for worker, spec-reading and Library rules', () => {
    const { whole, routing } = readSurfaces();
    // Owners: the run_worker route, the hand-off inspection rule, and the
    // Library resource section. Their former restatements stay removed.
    expect(routing).toMatch(/Use `run_worker` only for a bounded, self-contained, anonymous scan/);
    expect(routing).toMatch(/Do not inspect an Agent spec or workspace files solely to prepare a terminal hand-off/);
    expect(whole).toMatch(/Use `library` for durable Library documents/);
    expect(whole).not.toContain('`run_worker` creates an anonymous private helper');
    expect(whole).not.toContain('reading a spec is not a dispatch prerequisite');
    expect(whole).not.toContain('Library files use `library`');
    expect(whole).not.toContain('Help directly, accurately, and usefully');
  });
});
