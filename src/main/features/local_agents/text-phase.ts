import type { LocalEvent } from './backends/base.js';

/** Text phases exposed by CLIs that distinguish working commentary from the
 * canonical answer. Today Codex app-server is the only backend that emits
 * these values; keeping the accumulator backend-agnostic lets the group-chat
 * bridge preserve the same contract if another CLI adopts it later. */
export type LocalTextPhase = 'commentary' | 'final_answer';

/** ACP and ZCode stream public text before identifying the answer. A native
 * tool boundary settles the preceding draft as process text. Keep the same
 * pending/boundary events the chat renderer already uses for native runs. */
export function createPendingCliText(onEvent: (event: LocalEvent) => void) {
  let text = '';
  return {
    append(piece: string) {
      if (!piece) return;
      text += piece;
      onEvent({ type: 'text-delta', phase: 'pending', text: piece });
    },
    finalizeCommentary() {
      if (!text) return;
      const commentary = text;
      text = '';
      onEvent({ type: 'commentary-finalized', text: commentary });
    },
    output: () => text,
  };
}

export function normalizeLocalTextPhase(value: unknown): LocalTextPhase | undefined {
  return value === 'commentary' || value === 'final_answer' ? value : undefined;
}

export interface PhasedTextState {
  allText: string;
  commentaryText: string;
  finalAnswerText: string;
  sawFinalAnswer: boolean;
}

export function createPhasedTextState(): PhasedTextState {
  return {
    allText: '',
    commentaryText: '',
    finalAnswerText: '',
    sawFinalAnswer: false,
  };
}

/** Append one streamed text chunk. `commentaryToFinalize` is returned exactly
 * once, on the first final-answer chunk, so callers can atomically move the
 * live commentary preview into their process/history surface before painting
 * the final answer. */
export function appendPhasedText(
  state: PhasedTextState,
  text: string,
  rawPhase: unknown,
): { phase?: LocalTextPhase; commentaryToFinalize?: string } {
  const phase = normalizeLocalTextPhase(rawPhase);
  const commentaryToFinalize = phase === 'final_answer' && !state.sawFinalAnswer
    ? state.commentaryText
    : '';

  state.allText += text;
  if (phase === 'commentary') {
    state.commentaryText += text;
  } else if (phase === 'final_answer') {
    state.sawFinalAnswer = true;
    state.finalAnswerText += text;
  }

  return {
    ...(phase ? { phase } : {}),
    ...(commentaryToFinalize ? { commentaryToFinalize } : {}),
  };
}

/** Prefer the backend's terminal body when present. Otherwise a phased stream
 * resolves to final-answer text only; an unphased or successfully completed
 * commentary-only stream keeps the legacy full-text fallback. */
export function resolvedPhasedText(state: PhasedTextState, terminalText = ''): string {
  if (terminalText) return terminalText;
  return state.sawFinalAnswer ? state.finalAnswerText : state.allText;
}

/** Resolve text for an unsuccessful run without promoting working commentary
 * into a user-facing answer. A phase-aware CLI can fail or time out after
 * streaming only commentary; that text already belongs to process history.
 * Preserve a real final-answer phase when one began, and retain the legacy
 * full-text fallback for CLIs that expose no phases at all. */
export function resolvedUnsuccessfulPhasedText(
  state: PhasedTextState,
  terminalText = '',
  terminalPhase?: LocalTextPhase,
): string {
  // Codex can identify a fully streamed answer only at item completion.
  if (terminalPhase === 'final_answer') return terminalText;
  if (terminalPhase === 'commentary') return '';
  if (state.sawFinalAnswer) return terminalText || state.finalAnswerText;
  if (state.commentaryText) return '';
  return terminalText || state.allText;
}
