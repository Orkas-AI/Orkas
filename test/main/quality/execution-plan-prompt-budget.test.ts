import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const PROJECT_ROOT = path.resolve(__dirname, '../../..');
const SHARED_PROMPT = path.join(PROJECT_ROOT, 'src/main/prompts/chat_shared_rules.md');
const COMMANDER_PROMPT = path.join(PROJECT_ROOT, 'src/main/prompts/chat_commander.md');
const AGENT_PROMPT = path.join(PROJECT_ROOT, 'src/main/prompts/chat_agent_in_group.md');
const RESEARCH_ROOT = path.join(PROJECT_ROOT, 'resources/builtin/marketplace/skills/ee99fbb42964');

describe('execution-plan resident request surface', () => {
  it('spends no resident prompt surface on the disabled Orkas Plan', () => {
    const surfaces = [SHARED_PROMPT, COMMANDER_PROMPT, AGENT_PROMPT]
      .map((file) => fs.readFileSync(file, 'utf8'));
    expect(surfaces[0]).not.toMatch(/execution Plan|manage_execution_plan/i);
    expect(surfaces[1]).not.toMatch(/Commander Plan|execution Plan|Use a Plan|manage_execution_plan/i);
    expect(surfaces[2]).not.toMatch(/current-task execution Plan|manage_execution_plan/i);
  });

  it.each(['SKILL.md', 'references/compact-landscape.md', 'references/operations-and-report.md'])(
    'allows verified research delivery without a retired plan operation (%s)', (relative) => {
      const body = fs.readFileSync(path.join(RESEARCH_ROOT, relative), 'utf8');
      expect(body).not.toMatch(/manage_execution_plan|execution-plan milestones|final plan(?:-status)? update|plan-status update/i);
      expect(body).toContain('citations');
      expect(body).toContain('RESEARCH-<topic>.md');
      expect(body).toMatch(/publish|publication/);
      expect(body).toContain('fetch_ledger.jsonl');
    },
  );

  it('keeps research checkpoints and budgets independent of runtime plans', () => {
    const compact = fs.readFileSync(path.join(RESEARCH_ROOT, 'references/compact-landscape.md'), 'utf8');
    const resume = fs.readFileSync(path.join(RESEARCH_ROOT, 'references/resume-and-ledgers.md'), 'utf8');
    expect(compact).toMatch(/fetch-only checkpoint[\s\S]*pause without extracting/);
    expect(resume).toContain('caps_plan.json');
    expect(resume).toContain('resume only unfinished subquestions');
    expect(resume).toContain('Never reset prior accounting');
  });

  it('does not imply that larger UI tasks should use a retired runtime plan', () => {
    const body = fs.readFileSync(path.join(PROJECT_ROOT,
      'resources/builtin/marketplace/agents/bcfcb4921dce/skills/ui-design-executor/SKILL.md'), 'utf8');
    expect(body).not.toMatch(/formal execution plan|manage_execution_plan/i);
    expect(body).toContain('internal compact brief');
    expect(body).toContain('## Fast Gate');
  });
});
