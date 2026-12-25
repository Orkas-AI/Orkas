import { splitMarkdownProseCode } from '../../util/markdown-prose-code';
import type { GroupMessage } from './visibility';

/** One native message's text as a process item. */
export function nativeCommentaryItem(text: string, seg: number | undefined): NonNullable<GroupMessage['process']>[number] {
  return { type: 'progress', text,
    event: { stream: 'assistant', data: { phase: 'commentary', native_segment: seg } } };
}

/** Called at the native successor boundary, before persistence. Classification
 * never edits source prose or model history, and is idempotent on reload. */
export function classifyNativeCommentary(record: GroupMessage): GroupMessage {
  if (record.display_phase === 'commentary') return record;
  return { ...record, display_phase: 'commentary', process: [
    ...(record.text.trim() ? [nativeCommentaryItem(record.text, record.seg)] : []),
    ...(record.process || []),
  ] };
}

/** A native message that closed a completed result before the run moved to
 * live background tasks is a reply. It stays in the turn's body above later
 * segments instead of becoming process commentary; `turn_end` still belongs
 * only to the turn's last record. */
export function classifyNativeSegment(record: GroupMessage, answered: boolean): GroupMessage {
  if (!answered || !record.text.trim()) return classifyNativeCommentary(record);
  return { ...record, display_phase: 'final_answer' };
}

/** Compatibility for the old persisted segmented-record contract: flushed
 * native messages always stored an array (including empty); official terminal
 * records include a runtime end receipt. Commander dispatches are distinct
 * public messages. Unknown shapes and active snapshots remain untouched.
 * Runs in the history projection owner and is retained in its disk cache. */
export function normalizeNativeMessageDisplay(record: GroupMessage): GroupMessage {
  // A host interruption receipt is already public reply content, not an
  // unfinished native segment. Its clock may be absent or recovered later.
  if (record.system_kind === 'reply_interrupted') return record;
  if (record.display_phase || !record.id || !record.source_message_id || !record.turn_id
      || typeof record.text !== 'string'
      || !record.from || record.from === 'user' || record.from === 'commander'
      || !Number.isInteger(record.seg) || Number(record.seg) < 0 || record.dispatch
      || !Array.isArray(record.process)) return record;
  const terminal = record.process.some(item => item?.type === 'event'
    && item.event?.stream === 'runtime'
    && (item.event.data as { phase?: unknown } | undefined)?.phase === 'end');
  return terminal ? { ...record, display_phase: 'final_answer' } : classifyNativeCommentary(record);
}

/** Composer provenance, captured before automatic recipient-prefix injection.
 * Absence retains the legacy behavior of hiding every Commander marker. */
export type CommanderMentionDisplay = 'preserve' | 'hide_generated_prefix';

export function commanderMentionDisplayText(text: string, mode: unknown): string | undefined {
  if (mode === 'preserve') return text;
  if (mode !== 'hide_generated_prefix') return undefined;
  // Only the exact prefix emitted by the composer is transport-only.
  const prefix = ['@commander ', '@commander\n'].find((value) => text.startsWith(value));
  return prefix ? text.slice(prefix.length) : text;
}

/** Preserve the existing canonical cleanup, including code and punctuation. */
export function stripReservedRoutingMentions(text: string, tokens: Set<string>): string {
  if (!tokens.size) return text;
  return splitMarkdownProseCode(text).map((segment) => {
    if (segment.kind === 'code') return segment.text;
    let prose = segment.text;
    for (const tok of tokens) {
      const safeTok = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(
        `(^|\\s|[,，:：。！？!?])@${safeTok}(?=$|\\s|[,，:：。！？!?])`,
        'g',
      );
      prose = prose.replace(re, (_full, prev) => prev);
    }
    prose = prose.replace(/[ \t]+([,，:：。！？!?])/g, '$1');
    prose = prose.replace(/[ \t]{2,}/g, ' ');
    prose = prose.replace(/\n[ \t]+/g, '\n');
    return prose;
  }).join('').trim();
}
