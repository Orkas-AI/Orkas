export const PROJECT_INSTRUCTIONS_CHAR_LIMIT: number;
export const PROJECT_INSTRUCTIONS_EDIT_DESCRIPTION: string;
export const PROJECT_INSTRUCTIONS_OLD_TEXT_DESCRIPTION: string;
export const PROJECT_INSTRUCTIONS_NEW_TEXT_DESCRIPTION: string;
export const PROJECT_INSTRUCTIONS_RETIRED_FIELDS: readonly string[];
export const PROJECT_INSTRUCTIONS_NEW_TEXT_REQUIRED: string;
export function projectInstructionsEditInput(input: unknown):
  | { ok: true; oldText: string | undefined; newText: string }
  | { ok: false; field: 'instructions' | 'new_text' | 'old_text'; reason: string; message: string };
export function applyProjectInstructionsEdit(current: string, oldText: string | undefined, newText: string):
  | { ok: true; content: string }
  | { ok: false; error: 'old_text_not_found'; message: string; current: string }
  | { ok: false; error: 'old_text_ambiguous'; message: string; occurrences: number };
