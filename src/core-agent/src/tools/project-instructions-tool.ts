/**
 * Project instructions tool — edits the project's standing rules
 * (the "Project instructions" block in the system prompt, backed by ORKAS.md).
 *
 * Split out from todo_tasks so each project-state layer is ONE focused tool
 * (see plan project-work-state.md):
 *   - project_instructions (here)    = the project's standing rules
 *   - cross_session_memory (project) = durable facts/decisions/learnings
 *   - todo_tasks                  = concrete work items + their STATUS
 * The goal has its own record, written by project_setup set_goal.
 *
 * A call replaces one exact passage or appends; it never replaces the whole
 * file, so a stray call cannot erase rules the user wrote (ORKAS.md keeps no
 * history). The host injects this tool for authorized project actors. All IO
 * is delegated to a host-provided handler — core-agent never touches
 * business-layer files directly.
 */

import type { AgentTool, ToolContext, ToolResult } from "./base.js";
import {
  PROJECT_INSTRUCTIONS_EDIT_DESCRIPTION,
  PROJECT_INSTRUCTIONS_NEW_TEXT_DESCRIPTION,
  PROJECT_INSTRUCTIONS_OLD_TEXT_DESCRIPTION,
  PROJECT_INSTRUCTIONS_RETIRED_FIELDS,
  projectInstructionsEditInput,
} from '../../../../bin/project-instructions-contract.cjs';
import { parameterError } from '../../../../bin/tool-parameter-errors.cjs';

export interface ProjectInstructionsToolHandler {
  /** Replace one exact passage (`oldText`), or append when it is undefined. */
  edit(oldText: string | undefined, newText: string): Promise<{ ok: boolean; error?: string } & Record<string, unknown>>;
}

const TOOL_DESCRIPTION =
  PROJECT_INSTRUCTIONS_EDIT_DESCRIPTION + ' Set or close the project goal with project_setup set_goal, use todo_tasks for work status and project memory for durable facts or decisions.';

export function createProjectInstructionsTool(handler: ProjectInstructionsToolHandler): AgentTool {
  return {
    name: 'project_instructions',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        old_text: {
          type: 'string',
          description: PROJECT_INSTRUCTIONS_OLD_TEXT_DESCRIPTION,
        },
        new_text: {
          type: 'string',
          description: PROJECT_INSTRUCTIONS_NEW_TEXT_DESCRIPTION,
        },
      },
      required: ['new_text'],
    },
    // Carried through input projection only so the retired whole-file field is
    // refused instead of silently ignored.
    compatibilityInputFields: PROJECT_INSTRUCTIONS_RETIRED_FIELDS,

    async execute(input: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
      const edit = projectInstructionsEditInput(input);
      if (edit.ok === false) {
        return parameterError(edit.message, [edit.field], edit.reason, { ok: false, error: edit.message });
      }
      try {
        const r = await handler.edit(edit.oldText, edit.newText);
        return { content: JSON.stringify(r), isError: !r.ok };
      } catch (err) {
        return { content: JSON.stringify({ ok: false, error: (err as Error)?.message || String(err) }), isError: true };
      }
    },
  };
}
