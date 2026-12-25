import { describe, expect, it } from 'vitest';
import {
  appendPhasedText,
  createPhasedTextState,
  resolvedPhasedText,
  resolvedUnsuccessfulPhasedText,
} from '../../../../src/main/features/local_agents/text-phase';

describe('local_agents/text-phase', () => {
  it('finalizes commentary exactly once when final_answer begins', () => {
    const state = createPhasedTextState();
    expect(appendPhasedText(state, 'Inspecting ', 'commentary')).toEqual({ phase: 'commentary' });
    expect(appendPhasedText(state, 'the code.', 'commentary')).toEqual({ phase: 'commentary' });
    expect(appendPhasedText(state, 'Done', 'final_answer')).toEqual({
      phase: 'final_answer',
      commentaryToFinalize: 'Inspecting the code.',
    });
    expect(appendPhasedText(state, '.', 'final_answer')).toEqual({ phase: 'final_answer' });
    expect(resolvedPhasedText(state)).toBe('Done.');
  });

  it('keeps commentary as partial output when no final answer arrives', () => {
    const state = createPhasedTextState();
    appendPhasedText(state, 'Still working', 'commentary');
    expect(resolvedPhasedText(state)).toBe('Still working');
  });

  it('keeps commentary out of an unsuccessful final body', () => {
    const commentaryOnly = createPhasedTextState();
    appendPhasedText(commentaryOnly, 'Still working', 'commentary');
    expect(resolvedUnsuccessfulPhasedText(commentaryOnly, 'Still working')).toBe('');

    const withFinal = createPhasedTextState();
    appendPhasedText(withFinal, 'Inspecting', 'commentary');
    appendPhasedText(withFinal, 'Partial answer', 'final_answer');
    expect(resolvedUnsuccessfulPhasedText(withFinal)).toBe('Partial answer');

    const unphased = createPhasedTextState();
    appendPhasedText(unphased, 'Legacy partial answer', undefined);
    expect(resolvedUnsuccessfulPhasedText(unphased)).toBe('Legacy partial answer');
  });

  it('preserves the legacy concatenation for unphased CLIs', () => {
    const state = createPhasedTextState();
    appendPhasedText(state, 'one ', undefined);
    appendPhasedText(state, 'two', null);
    expect(resolvedPhasedText(state)).toBe('one two');
  });

  it('uses a terminal phase when the stream never carried the answer marker', () => {
    const state = createPhasedTextState();
    appendPhasedText(state, 'Checking…', 'commentary');
    appendPhasedText(state, 'Do not release.', undefined);
    expect(resolvedUnsuccessfulPhasedText(state, 'Do not release.', 'final_answer')).toBe('Do not release.');

    const lateNote = createPhasedTextState();
    appendPhasedText(lateNote, 'Checking…', undefined);
    expect(resolvedUnsuccessfulPhasedText(lateNote, 'Checking…', 'commentary')).toBe('');
  });

  it('prefers a canonical terminal body when the backend supplies one', () => {
    const state = createPhasedTextState();
    appendPhasedText(state, 'streamed', 'final_answer');
    expect(resolvedPhasedText(state, 'canonical')).toBe('canonical');
  });

});
