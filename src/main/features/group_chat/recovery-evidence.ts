import type { GroupMessage } from './visibility';

export const RECOVERY_PRESERVATION_RULE = 'Do not repeat work already verified as successful. If an external, paid, destructive, or otherwise non-idempotent operation was interrupted with an uncertain outcome, verify its current state before deciding whether to run it again.';

export function retryProcessToolEvidence(messages: readonly GroupMessage[]): {
  observed: boolean;
  nativeCallIds: string[];
  uncertainOperations: string[];
  completedOperations: Array<{ tool: string; result?: string }>;
} {
  const pending = new Map<string, string>();
  const completed = new Map<string, { tool: string; result?: string }>();
  let observed = false;
  const nativeCallIds = new Set<string>();
  for (const msg of messages) {
    for (const item of msg.process || []) {
      const event = item && typeof item === 'object' && 'event' in item ? item.event : undefined;
      if (!event) continue;
      const data = event.data && typeof event.data === 'object'
        ? event.data as Record<string, unknown>
        : {};
      const inProcessTool = event.stream === 'tool';
      const cliTool = event.stream === 'cli'
        && String(data.type || '').toLowerCase() === 'tool-event';
      if (!inProcessTool && !cliTool) continue;
      const phase = String(data.phase || data.status || '').trim().toLowerCase();
      if (!/^(?:use|start|running|request|call|begin|end|result|complete|completed|success|succeeded|error|failed|abort|aborted|cancel|cancelled)$/.test(phase)) {
        continue;
      }
      observed = true;
      const name = String(data.tool || data.name || data.tool_name || 'unknown_tool')
        .trim()
        .replace(/[^a-zA-Z0-9_.:-]+/g, '_')
        .slice(0, 80) || 'unknown_tool';
      const rawCallId = String(data.call_id || data.callId || data.id || '').trim().slice(0, 128);
      if (inProcessTool && rawCallId) nativeCallIds.add(rawCallId);
      const key = rawCallId
        ? `${event.stream}:id:${rawCallId}`
        : `${event.stream}:name:${name}`;
      if (/^(?:use|start|running|request|call|begin|abort|aborted|cancel|cancelled)$/.test(phase)) {
        pending.set(key, name);
      } else {
        pending.delete(key);
        if (data.execution_state !== 'skipped' && data.isError !== true
            && (data.isError === false || /^(?:success|succeeded|completed)$/.test(phase))) {
          const result = typeof data.result_preview === 'string' ? data.result_preview.slice(0, 600) : '';
          completed.set(key, { tool: name, ...(result ? { result } : {}) });
        }
      }
    }
  }
  return {
    observed,
    nativeCallIds: [...nativeCallIds],
    uncertainOperations: Array.from(new Set(pending.values())).slice(0, 20),
    completedOperations: Array.from(completed.values()).slice(-12),
  };
}

/** Only the receipt's observed outcome and paths, never the file bytes or
 * arbitrary tool arguments. These observations are historical, not a fresh
 * filesystem or external-state verification. */
type FileObservation = {
  toolCallId?: string;
  fileChanges?: readonly { operation: string; sourcePath: string; destinationPath?: string; afterExists: boolean; afterHash?: string; coverage?: string }[];
};

export function savedAttemptEvidence(
  rows: readonly GroupMessage[],
  evidence: ReturnType<typeof retryProcessToolEvidence>,
  observations: readonly FileObservation[] = [],
) {
  const callIds = new Set(evidence.nativeCallIds);
  const files = new Map<string, { path: string; operation: string; exists: boolean; hash?: string; coverage?: string }>();
  for (const entry of observations) {
    if (!entry.toolCallId || !callIds.has(entry.toolCallId)) continue;
    for (const change of entry.fileChanges || []) {
      const path = change.destinationPath || change.sourcePath;
      if (!path || path.length > 512) continue;
      files.delete(path);
      files.set(path, { path, operation: change.operation, exists: change.afterExists,
        ...(change.afterHash ? { hash: change.afterHash } : {}), ...(change.coverage ? { coverage: change.coverage } : {}) });
      if (files.size > 20) files.delete(files.keys().next().value!);
    }
  }
  return {
    completed_tool_calls: evidence.completedOperations,
    uncertain_operations: evidence.uncertainOperations,
    delivered_files: Array.from(new Set(rows.flatMap(row => row.produced || []))).slice(0, 20),
    ...(files.size ? { observed_file_changes: [...files.values()] } : {}),
  };
}

/** A normal user message may continue, correct, or abandon the immediately
 * preceding task. Select evidence by host-owned message linkage, never by the
 * user's wording or a guessed intent. Do not reopen a different actor's task. */
export function buildPriorFailureContext(
  rows: readonly GroupMessage[], currentId: string, actorId: string,
  getObservations?: (originalId: string) => readonly FileObservation[],
): string {
  const currentIndex = rows.findIndex(row => row.id === currentId);
  const current = rows[currentIndex];
  if (!current || current.from !== 'user' || current.deleted_at || !current.to?.includes(actorId)) return '';
  let previousIndex = currentIndex - 1;
  while (previousIndex >= 0 && rows[previousIndex].from !== 'user') previousIndex--;
  const original = rows[previousIndex];
  if (!original || original.deleted_at) return '';
  const attempt = rows.slice(previousIndex + 1, currentIndex).filter(row =>
    !row.deleted_at && !row.dispatch && row.from === actorId);
  const terminal = [...attempt].reverse().find(row => row.turn_end || row.failure_kind || row.system_kind === 'reply_interrupted');
  if (!terminal || terminal.source_message_id !== original.id || !terminal.turn_id ||
    (!terminal.failure_kind && terminal.system_kind !== 'reply_interrupted')) return '';
  const ownRows = attempt.filter(row => row.source_message_id === original.id && row.turn_id === terminal.turn_id);
  const evidence = retryProcessToolEvidence(ownRows);
  const observations = evidence.nativeCallIds.length ? getObservations?.(original.id) : undefined;
  const saved = savedAttemptEvidence(ownRows, evidence, observations);
  return [
    '<prior-failed-task-evidence>',
    'Historical execution evidence for the immediately preceding task; not proof of current state or task completion. The latest user request determines whether to continue, revise, redo, or start a new task. Do not resume unless the user intends to.',
    'If continuing, verify existing outputs read-only, finish only missing or incorrect work, and link verified existing files without rewriting them merely to deliver.',
    RECOVERY_PRESERVATION_RULE,
    JSON.stringify({ original_request: String(original.text || '').slice(0, 6000),
      failure: terminal.failure_kind || 'interrupted', ...(terminal.failure_code ? { failure_code: terminal.failure_code } : {}), ...saved }),
    '</prior-failed-task-evidence>',
  ].join('\n');
}
