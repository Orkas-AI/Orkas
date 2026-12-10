'use strict';

// Shared by native tools, the MCP bridge and the authoritative host writer.
// Model writes edit the rules in place: replace one exact passage, or append.
// A whole-file replacement from a model call could erase every user-authored
// rule with one stray value, and ORKAS.md keeps no history.
const PROJECT_INSTRUCTIONS_CHAR_LIMIT = 4000;
const PROJECT_INSTRUCTIONS_EDIT_DESCRIPTION =
  "Edit only the project's standing rules: replace an exact passage or append nonblank text. Read rules from project context; this is not a task or goal status tool.";
const PROJECT_INSTRUCTIONS_OLD_TEXT_DESCRIPTION =
  'Exact passage of the current rules to replace; it must occur once. Omit to append new_text at the end.';
const PROJECT_INSTRUCTIONS_NEW_TEXT_DESCRIPTION =
  `Replacement for old_text (empty deletes it), or nonblank text to append. The resulting rules may be at most ${PROJECT_INSTRUCTIONS_CHAR_LIMIT} UTF-16 code units; a supplementary Unicode character counts as two.`;
/** The retired whole-file field: carried to the executor only to be refused. */
const PROJECT_INSTRUCTIONS_RETIRED_FIELDS = Object.freeze(['instructions']);
const PROJECT_INSTRUCTIONS_NEW_TEXT_REQUIRED =
  '"new_text" is required ("instructions" is no longer accepted): use this tool only for a rule edit. Set old_text to an exact passage or omit it to append. Read rules from project context.';
const PROJECT_INSTRUCTIONS_NOTHING_TO_APPEND = '"new_text" is blank: nothing to append. Read rules from project context; retry only for an actual rule edit. To delete a passage, supply exact old_text.';

/**
 * Validate one model edit. Returns the normalized edit or the refused field.
 * An empty `old_text` means no passage, i.e. an append.
 */
function projectInstructionsEditInput(input) {
  const value = input && typeof input === 'object' ? input : {};
  if (Object.prototype.hasOwnProperty.call(value, 'instructions')) {
    return { ok: false, field: 'instructions', reason: 'unsupported', message: PROJECT_INSTRUCTIONS_NEW_TEXT_REQUIRED };
  }
  if (typeof value.new_text !== 'string') {
    return { ok: false, field: 'new_text', reason: 'required', message: PROJECT_INSTRUCTIONS_NEW_TEXT_REQUIRED };
  }
  if (value.old_text !== undefined && typeof value.old_text !== 'string') {
    return { ok: false, field: 'old_text', reason: 'invalid_type', message: '"old_text" must be text copied from the current rules.' };
  }
  const oldText = typeof value.old_text === 'string' && value.old_text !== '' ? value.old_text : undefined;
  if (oldText === undefined && !value.new_text.trim()) {
    return { ok: false, field: 'new_text', reason: 'required', message: PROJECT_INSTRUCTIONS_NOTHING_TO_APPEND };
  }
  return { ok: true, oldText, newText: value.new_text };
}

function countOccurrences(text, passage) {
  let count = 0;
  for (let at = text.indexOf(passage); at !== -1; at = text.indexOf(passage, at + 1)) count++;
  return count;
}

/**
 * Apply one validated edit to the current rules text. The caller enforces the
 * length limit on the result and owns the write.
 */
function applyProjectInstructionsEdit(current, oldText, newText) {
  if (oldText === undefined) {
    if (!current.trim()) return { ok: true, content: newText };
    // Reuse a single separator without removing Markdown's trailing hard break.
    const trailingLines = /(\r\n|[\r\n])\s*$/u.exec(current);
    const base = trailingLines ? current.slice(0, trailingLines.index) : current;
    const separator = trailingLines?.[1] ?? (current.includes('\r\n') ? '\r\n' : '\n');
    return { ok: true, content: base + separator + newText };
  }
  const occurrences = countOccurrences(current, oldText);
  if (occurrences === 0) {
    return {
      ok: false,
      error: 'old_text_not_found',
      message: 'old_text does not occur in the current rules; copy the passage exactly from current.',
      current,
    };
  }
  if (occurrences > 1) {
    return {
      ok: false,
      error: 'old_text_ambiguous',
      message: `old_text occurs ${occurrences} times; include more surrounding text so it occurs once.`,
      occurrences,
    };
  }
  const at = current.indexOf(oldText);
  return { ok: true, content: current.slice(0, at) + newText + current.slice(at + oldText.length) };
}

module.exports = {
  PROJECT_INSTRUCTIONS_CHAR_LIMIT,
  PROJECT_INSTRUCTIONS_EDIT_DESCRIPTION,
  PROJECT_INSTRUCTIONS_OLD_TEXT_DESCRIPTION,
  PROJECT_INSTRUCTIONS_NEW_TEXT_DESCRIPTION,
  PROJECT_INSTRUCTIONS_RETIRED_FIELDS,
  PROJECT_INSTRUCTIONS_NEW_TEXT_REQUIRED,
  projectInstructionsEditInput,
  applyProjectInstructionsEdit,
};
