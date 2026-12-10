import { describe, expect, it } from 'vitest';
import type { GroupMessage } from '../../../../src/main/features/group_chat/visibility';
import { buildPriorFailureContext } from '../../../../src/main/features/group_chat/recovery-evidence';

const row = (value: Partial<GroupMessage>): GroupMessage => ({
  id: 'row', ts: '2026-12-08T00:00:00Z', from: 'user', to: ['commander'], text: '', ...value,
} as GroupMessage);
const original = row({ id: 'original', text: 'Produce three files' });
const next = row({ id: 'next', text: 'Continue' });
const failure = row({ id: 'failed', from: 'commander', to: ['user'], source_message_id: original.id,
  turn_id: 'previous-turn', turn_end: true, failure_kind: 'model', failure_code: 'provider_error',
  process: [{ type: 'event', event: { stream: 'tool', data: { phase: 'end', id: 'call-1', name: 'bash', isError: false, result_preview: 'saved files' } } }] as GroupMessage['process'],
});
const fileChanges = () => [{ toolCallId: 'call-1', fileChanges: [{ operation: 'create', sourcePath: '/workspace/result.csv', afterExists: true }] },
  { toolCallId: 'unrelated', fileChanges: [{ operation: 'create', sourcePath: '/workspace/unrelated.csv', afterExists: true }] }];

describe('ordinary follow-up uses prior failure evidence', () => {
  it('provides the same factual receipt regardless of the latest user wording, with only matching file observations', () => {
    const build = (text: string) => buildPriorFailureContext([original, failure, { ...next, text }], next.id, 'commander', fileChanges);
    const context = build('继续');
    expect(context).toContain('saved files');
    expect(context).toContain('/workspace/result.csv');
    expect(context).not.toContain('/workspace/unrelated.csv');
    expect(context).toContain('Produce three files');
    expect(build('Start a different task')).toBe(context);
  });
  it('does not attach receipts from other actors, unrelated prior requests, or a superseded failure', () => {
    expect(buildPriorFailureContext([original, failure, next], next.id, 'writer')).toBe('');
    expect(buildPriorFailureContext([original, { ...failure, source_message_id: 'different' }, next], next.id, 'commander')).toBe('');
    expect(buildPriorFailureContext([original, failure, row({id:'done',from:'commander',source_message_id: original.id,turn_end:true}), next], next.id, 'commander')).toBe('');
    expect(buildPriorFailureContext([original, failure, row({id:'other-user'}), next], next.id, 'commander')).toBe('');
    expect(buildPriorFailureContext([original, failure, { ...next, from:'writer' }], next.id, 'commander')).toBe('');
  });
  it('does not treat a successful tool receipt as proof that the entire task is complete', () => {
    const context = buildPriorFailureContext([original, failure, next], next.id, 'commander');
    expect(context).toContain('not proof of current state or task completion');
    expect(context).toContain('latest user request');
    expect(context).toContain('Do not repeat work already verified as successful');
  });
});
