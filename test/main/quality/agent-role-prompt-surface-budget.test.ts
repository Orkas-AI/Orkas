import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const AGENT_PROMPT = path.join(
  __dirname,
  '..',
  '..',
  '..',
  'src',
  'main',
  'prompts',
  'chat_agent_in_group.md',
);

// Measured below 6.8K after history, dependency, path, tool-catalog, and memory procedures
// moved to their production owners and the actor-authored result markers were
// retired (host-observed execution outcomes own status). Keep the explicit
// handback decision boundary resident: model regressions show that merging it
// into a terse branch table confuses capability, recoverable-failure, and
// missing-input outcomes. Execution-time communication now has one resident
// owner in shared rules, so its removed role-local copy releases this budget.
// 2026-09-08: the memory "when to write" rule moved to the tool contract
// (single owner), releasing ~250 characters; the ceiling follows the surface.
// Shared retrieval owns the trigger; removing the stale shared-history
// compaction claim and duplicate routing prose releases another 82 characters.
// The approved two-branch handback rewrite releases another 149 characters;
// retain the same headroom rather than allowing removed procedures to regrow.
// 2026-11-19: three lines repeating Core task, Group-chat mechanics and a
// missing "Shared rules" heading were removed (228 characters); same headroom.
// 2026-11-27: the requester-confirmed memory line (120 characters) says a
// statement about the user is saved later and is not a capability boundary;
// live runs showed the Writer handing such statements back before using any
// tool, so the tool description alone cannot own it. Same headroom.
// 2026-11-27: the requester-confirmed history line (+38 characters) says that
// in a project earlier work may be in this project's other conversations,
// now that a named Agent's chat_history admits project scope. Same headroom.
// 2026-11-30: the requester-confirmed `$workspace_scope` placeholder line
// (+17 characters). Its text lives in chat_workspace_scope.md and renders only
// when the working directory is the conversation's own child folder of the
// selected workspace. Same headroom.
// 2026-12-15: the requester-confirmed hand-off change removes the static
// completion-marker paragraph (a hand-off without Commander work keeps its
// floor; the resume reminder owns the marker) and rewords the inbound-text
// line so the user's own requirements outrank Commander's routing note
// (-295 characters). Same headroom.
const WHOLE_PROMPT_CEILING = 6_002;
// The tool owns durability, destinations and write permissions. The role keeps
// scope preservation, the success claim and the no-handback line above;
// generic mechanics own handback.
const MEMORY_SECTION_CEILING = 460;

function section(body: string, heading: string): string {
  const start = body.indexOf(`## ${heading}`);
  expect(start, `${heading} must remain present`).toBeGreaterThanOrEqual(0);
  const end = body.indexOf('\n---', start);
  return body.slice(start, end < 0 ? body.length : end);
}

describe('group Agent resident role prompt surface', () => {
  it('stays within the post-compaction budget', () => {
    const body = fs.readFileSync(AGENT_PROMPT, 'utf8');
    expect(body.length).toBeLessThanOrEqual(WHOLE_PROMPT_CEILING);
  });

  it('rejects re-adding the removed history lookup procedure', () => {
    const body = fs.readFileSync(AGENT_PROMPT, 'utf8');
    const regrown = `${body}\nUse chat_history search only with a discriminative phrase; otherwise read page mode latest with count 10, then follow the returned before hint until the relevant record is found.`;
    expect(regrown.length).toBeGreaterThan(WHOLE_PROMPT_CEILING);
  });

  it('keeps only pre-tool memory decisions resident', () => {
    const body = fs.readFileSync(AGENT_PROMPT, 'utf8');
    const memory = section(body, 'Cross-session memory');
    expect(memory.length).toBeLessThanOrEqual(MEMORY_SECTION_CEILING);
    expect(memory).toMatch(/tool contract owns durability, destination, and write permissions/i);
    expect(memory).toMatch(/Preserve the intended scope/i);
    // A statement about the user is saved later by reflection, so it is no
    // reason to hand back (requester-confirmed 2026-11-27).
    expect(memory).toContain('What the user tells you about themselves or for every Agent is saved from the conversation later; it is not a capability boundary.');
    expect(memory).not.toMatch(/use `(?:agent|user|shared)`/i);
    expect(memory).not.toContain('<handback');
    expect(memory).not.toMatch(/`target: "(?:agent|user|shared|project)"`\s*=/i);
  });

  it('rejects re-adding the removed target-selection manual', () => {
    const body = fs.readFileSync(AGENT_PROMPT, 'utf8');
    const memory = section(body, 'Cross-session memory');
    const regrown = `${memory}\n${[
      '`target: "agent"` = this Agent\'s reusable lessons and workflow corrections.',
      '`target: "user"` = stable global user profile, communication style, and preferences.',
      '`target: "shared"` = stable global non-user facts and shared conventions.',
      '`target: "project"` = project facts, decisions, outcomes, milestones, and conventions.',
    ].join('\n')}`;
    expect(regrown.length).toBeGreaterThan(MEMORY_SECTION_CEILING);
  });
});
