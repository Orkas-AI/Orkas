import { expect, it, vi } from 'vitest';
import { activateUser } from '../../../../src/main/features/users';
import * as bus from '../../../../src/main/features/group_chat/bus';
import { readMessages } from '../../../../src/main/features/group_chat';
import { maxTaskTokens, recordUsageTokens, resetTaskTokens } from '../../../../src/main/util/conversation-cost-meter';
import { t } from '../../../../src/main/i18n';

const errors = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: errors }),
}));

it.each(['turn', 'cost'] as const)('stops once when the %s limit drops work after an earlier delivery', async limit => {
  const uid = 'queue-limit-user';
  const cid = limit === 'turn' ? 'c12345678901' : 'c12345678902';
  activateUser(uid);
  const terminals: bus.TaskTerminalEvent[] = [];
  const unsubscribe = bus.subscribeTaskTerminals(event => {
    if (event.user_id === uid && event.conversation_id === cid) terminals.push(event);
  });
  errors.mockClear();
  try {
    await bus.enqueue({
      uid, cid, fromActorId: 'user', text: 'Also prepare the second part.',
      beforeDispatch: async () => {
        // Another recipient finishes while the next user request is being admitted.
        await bus.enqueue({ uid, cid, fromActorId: 'commander', forceTo: ['user'], turn_end: true, text: 'First part delivered.' });
        if (limit === 'turn') bus._cidStateForTest(uid, cid)!.turnsThisActivation = 100;
        else recordUsageTokens(cid, { inputTokens: maxTaskTokens() });
      },
    });
    await vi.waitFor(() => expect(terminals).toHaveLength(1));
    const history = await readMessages(uid, cid);
    expect(history.map(message => message.text)).toContain('First part delivered.');
    expect(history.filter(message => message.text === t('chat.' + limit + '_limit_reached'))).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(limit === 'turn' ? 'MAX_WORKER_TURNS' : 'task cost backstop'));
    expect(bus.isQuiescent(uid, cid)).toBe(true);
    expect(terminals.map(event => event.status)).toEqual(['stopped']);
    expect(terminals[0].recovered).toBeUndefined();
  } finally {
    unsubscribe();
    resetTaskTokens(cid);
    await bus.dropConv(uid, cid);
  }
});
