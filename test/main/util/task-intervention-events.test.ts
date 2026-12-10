import { beforeEach, describe, expect, it, vi } from 'vitest';

const loggerMocks = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: loggerMocks.warn,
    error: vi.fn(),
  }),
}));

import {
  _resetTaskInterventionsForTest,
  captureDeliveredTaskIntervention,
  subscribeTaskInterventions,
  withTaskInterventionOrigin,
} from '../../../src/main/util/task-intervention-events';

describe('delivered task intervention signals', () => {
  beforeEach(() => {
    _resetTaskInterventionsForTest();
    loggerMocks.warn.mockReset();
  });

  it.each([
    ['bash:permission', { request_id: 'req-1', cid: 'c1' }, 'sensitive_operation'],
    ['local-agent:permission', { request_id: 'req-cli', cid: 'c-cli' }, 'sensitive_operation'],
    ['local-agent:user-input', { request_id: 'req-question', cid: 'c-question' }, 'interactive_cli_input'],
    ['local-agent:permission', { request_id: 'req-2', cid: 'c2', permission_kind: 'connector' }, 'connector_permission'],
    ['connectors:install-confirm', { request_id: 'req-3', cid: 'c3' }, 'connector_install'],
    ['delete_file.confirmation_required', { confirm_id: 'req-4', cid: 'c4' }, 'delete_confirmation'],
  ] as const)('maps the delivered %s action surface without copying private prompt content', (channel, payload, kind) => {
    const listener = vi.fn();
    subscribeTaskInterventions(listener);
    const expectedId = 'request_id' in payload ? payload.request_id : payload.confirm_id;

    expect(captureDeliveredTaskIntervention(channel, {
      ...payload,
      command: 'private command',
      path: '/private/path',
      questions: [{ question: 'Private question', options: [{ label: 'Private option' }] }],
    }, 'u1')).toBe(true);

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith({
      attention_id: `${kind}:${expectedId}`,
      ...(channel === 'bash:permission' ? { bash_request_id: expectedId } : {}),
      user_id: 'u1',
      conversation_id: payload.cid,
      kind,
    });
    expect(JSON.stringify(listener.mock.calls)).not.toContain('private command');
    expect(JSON.stringify(listener.mock.calls)).not.toContain('/private/path');
    expect(JSON.stringify(listener.mock.calls)).not.toContain('Private question');
  });

  it('rejects malformed or unroutable look-alikes instead of raising false attention', () => {
    const listener = vi.fn();
    subscribeTaskInterventions(listener);

    expect(captureDeliveredTaskIntervention('bash:permission_cancelled', {
      request_id: 'req-1', cid: 'c1',
    }, 'u1')).toBe(false);
    expect(captureDeliveredTaskIntervention('local-agent:user-input_cancelled', {
      request_id: 'req-question', cid: 'c-question',
    }, 'u1')).toBe(false);
    expect(captureDeliveredTaskIntervention('bash:permission', {
      request_id: 'req-1',
    }, 'u1')).toBe(false);
    expect(captureDeliveredTaskIntervention('local-agent:permission', {
      request_id: 'req-2', cid: 'c2', permission_kind: 'connector',
    }, '')).toBe(false);
    expect(listener).not.toHaveBeenCalled();
  });

  it('attributes an asynchronous gate to its originating run across overlapping executions', async () => {
    const listener = vi.fn();
    subscribeTaskInterventions(listener);
    const scope = { user_id: 'u1', conversation_id: 'c1' };
    let finishOlder!: () => void;
    const olderMayFinish = new Promise<void>(resolve => { finishOlder = resolve; });
    const capture = (requestId: string, cid = 'c1', uid = 'u1') =>
      captureDeliveredTaskIntervention('local-agent:user-input', { request_id: requestId, cid }, uid);

    const older = withTaskInterventionOrigin({ ...scope, run_id: 'older' }, async () => {
      await olderMayFinish;
      capture('older');
    });
    await withTaskInterventionOrigin({ ...scope, run_id: 'newer' }, async () => {
      await Promise.resolve();
      capture('newer');
      capture('different-conversation', 'c2');
      capture('different-account', 'c1', 'u2');
    });
    finishOlder();
    await older;
    capture('unscoped');

    expect(listener.mock.calls.map(([event]) => [event.attention_id, event.run_id])).toEqual([
      ['interactive_cli_input:newer', 'newer'],
      ['interactive_cli_input:different-conversation', undefined],
      ['interactive_cli_input:different-account', undefined],
      ['interactive_cli_input:older', 'older'],
      ['interactive_cli_input:unscoped', undefined],
    ]);
  });

  it('emits one signal for repeated interactive CLI waiting frames and resets after the session ends', () => {
    const listener = vi.fn();
    subscribeTaskInterventions(listener);
    const waiting = {
      type: 'waiting_input',
      session_id: 'session-1',
      user_id: 'u1',
      conversation_id: 'c1',
      prompt_kind: 'secret',
    };

    expect(captureDeliveredTaskIntervention('interactive-cli:event', waiting, 'u1')).toBe(true);
    expect(captureDeliveredTaskIntervention('interactive-cli:event', waiting, 'u1')).toBe(false);
    expect(captureDeliveredTaskIntervention('interactive-cli:event', {
      type: 'exited', session_id: 'session-1', user_id: 'u1', conversation_id: 'c1',
    }, 'u1')).toBe(false);
    expect(captureDeliveredTaskIntervention('interactive-cli:event', waiting, 'u1')).toBe(true);

    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith({
      attention_id: 'interactive_cli_input:session-1',
      user_id: 'u1',
      conversation_id: 'c1',
      kind: 'interactive_cli_input',
    });
  });

  it('isolates a failing listener so the gated operation and later consumers still receive the signal', () => {
    const listenerError = new Error('notification consumer failed');
    const failingListener = vi.fn(() => { throw listenerError; });
    const healthyListener = vi.fn();
    subscribeTaskInterventions(failingListener);
    subscribeTaskInterventions(healthyListener);

    expect(() => captureDeliveredTaskIntervention('bash:permission', {
      request_id: 'req-resilient',
      cid: 'c-resilient',
    }, 'u1')).not.toThrow();

    expect(failingListener).toHaveBeenCalledOnce();
    expect(healthyListener).toHaveBeenCalledWith({
      attention_id: 'sensitive_operation:req-resilient',
      bash_request_id: 'req-resilient',
      user_id: 'u1',
      conversation_id: 'c-resilient',
      kind: 'sensitive_operation',
    });
    expect(loggerMocks.warn).toHaveBeenCalledOnce();
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      'task intervention listener failed',
      { error: listenerError },
    );
  });
});
