import { describe, expect, it } from 'vitest';
import { onTurnFinished, type TurnFinishedEvent } from '../../../../src/main/features/group_chat/plan_executor';
import { getCurrentLang, setCurrentLang } from '../../../../src/main/i18n';

function commanderEvent(overrides: Partial<TurnFinishedEvent> = {}): TurnFinishedEvent {
  return {
    actor: { id: 'commander', kind: 'commander' },
    finalText: '',
    errText: 'empty response',
    aborted: false,
    produced: [],
    activityEvents: 8,
    ...overrides,
  };
}

describe('group_chat plan executor terminal delivery', () => {
  it.each(['', 'Example:\n\n<span style="color:var(--danger)">Sample warning</span>\n\nKeep the conclusion.'])(
    'keeps the public failure separate from the reply %j', async replyText => {
      const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
        actor: { id: 'agent', kind: 'agent' }, finalText: replyText,
        errText: 'Service unavailable & please try again.', failureKind: 'dependency',
      }));
      expect(outcome).toMatchObject({ kind: 'persist', publicFailure: {
        replyText, message: 'Service unavailable & please try again.',
      } });
      expect(outcome).toHaveProperty('text', `${replyText ? `${replyText}\n\n` : ''}<span style="color:var(--danger)">Service unavailable &amp; please try again.</span>`);
    },
  );

  it.each(['commander', 'agent'] as const)('preserves a %s user-input boundary without inventing a reply', async (kind) => {
    const event = commanderEvent({ actor: { id: kind, kind }, errText: null, waitingForInput: true });
    await expect(onTurnFinished('u1', 'c1', event)).resolves.toEqual({ kind: 'persist', text: '' });
    await expect(onTurnFinished('u1', 'c1', { ...event, errText: 'provider failed', failureKind: 'model' }))
      .resolves.toMatchObject({ kind: 'persist', failureKind: 'model' });
  });

  it('keeps a successful hand_off_to empty tail silent', async () => {
    await expect(onTurnFinished('u1', 'c1', commanderEvent({ terminalDelivery: true })))
      .resolves.toEqual({ kind: 'silent' });
  });

  it('still persists an ordinary tool-only commander turn', async () => {
    await expect(onTurnFinished('u1', 'c1', commanderEvent()))
      .resolves.toEqual({ kind: 'persist', text: '' });
  });

  it('does not hide a user-facing side effect from a terminal-delivery turn', async () => {
    await expect(onTurnFinished('u1', 'c1', commanderEvent({
      terminalDelivery: true,
      errText: null,
      produced: ['/tmp/final.pdf'],
    }))).resolves.toEqual({
      kind: 'persist',
      text: '',
      produced: ['/tmp/final.pdf'],
    });
  });

  it('uses partial abort output only to retain the status row and side effects', async () => {
    await expect(onTurnFinished('u1', 'c1', commanderEvent({
      actor: { id: 'office-writer', kind: 'agent' },
      finalText: 'Working notes that are not a completed answer.',
      errText: 'aborted',
      aborted: true,
      produced: ['/tmp/draft.docx'],
    }))).resolves.toEqual({
      kind: 'persist',
      text: '',
      produced: ['/tmp/draft.docx'],
    });
  });

  it('preserves structured config failure metadata on the error bubble', async () => {
    const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
      errText: 'No model configured',
      activityEvents: 0,
      failureKind: 'config',
      failureCode: 'model_preflight',
    }));

    expect(outcome).toMatchObject({
      kind: 'persist',
      failureKind: 'config',
      failureCode: 'model_preflight',
    });
    expect(outcome.kind === 'persist' ? outcome.text : '').toContain('No model configured');
  });

  it('keeps the upstream HTTP status in the saved task bubble', async () => {
    const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
      errText: 'Custom · HTTP 413',
      providerResponse: true,
      failureKind: 'model',
      failureCode: 'provider_http_413',
    }));
    expect(outcome).toMatchObject({ kind: 'persist', failureCode: 'provider_http_413' });
    const text = outcome.kind === 'persist' ? outcome.text : '';
    expect(text).toContain('Custom · HTTP 413');
  });

  it('renders an external CLI dependency error without a model-failure wrapper', async () => {
    const message = '⚠️ Agent “Hermes” cannot run: its version could not be identified.';
    const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
      actor: { id: 'hermes', kind: 'agent' },
      errText: message,
      activityEvents: 0,
      failureKind: 'dependency',
      failureCode: 'version_unknown',
    }));

    expect(outcome).toMatchObject({
      kind: 'persist',
      failureKind: 'dependency',
      failureCode: 'version_unknown',
    });
    const text = outcome.kind === 'persist' ? outcome.text : '';
    expect(text).toContain(message);
    expect(text).not.toContain('Model call failed');
    expect(text.match(/⚠️/g)).toHaveLength(1);
  });

  it('turns an empty Agent result into a retryable model failure', async () => {
    const prevLang = getCurrentLang();
    setCurrentLang('zh');
    try {
      const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
        actor: { id: 'product-developer', kind: 'agent' },
        finalText: '',
        errText: null,
        activityEvents: 12,
      }));

      expect(outcome).toMatchObject({
        kind: 'persist',
        failureKind: 'model',
        failureCode: 'empty_response',
      });
      const text = outcome.kind === 'persist' ? outcome.text : '';
      expect(text).toContain('模型未返回内容');
      expect(text).not.toContain('(no reply)');
    } finally {
      setCurrentLang(prevLang);
    }
  });

  it('treats a control-only Agent handback that will resume Commander as a silent turn', async () => {
    const event = commanderEvent({
      actor: { id: 'writer', kind: 'agent' },
      errText: null,
      commanderResuming: true,
    });
    await expect(onTurnFinished('u1', 'c1', event)).resolves.toEqual({ kind: 'silent' });
    await expect(onTurnFinished('u1', 'c1', { ...event, finalText: 'Commander can continue.' }))
      .resolves.toEqual({ kind: 'persist', text: 'Commander can continue.' });
    await expect(onTurnFinished('u1', 'c1', { ...event, errText: 'Provider failed', failureKind: 'model' }))
      .resolves.toMatchObject({ kind: 'persist', failureKind: 'model' });
  });

  it('labels a local agent runtime error as an agent run failure', async () => {
    const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
      actor: { id: 'hermes', kind: 'agent' },
      errText: 'ACP handshake failed',
      activityEvents: 0,
      failureKind: 'runtime',
      failureCode: 'cli_failed',
    }));

    const text = outcome.kind === 'persist' ? outcome.text : '';
    expect(text).toContain('Agent run failed');
    expect(text).toContain('ACP handshake failed');
    expect(text).not.toContain('Model call failed');
  });

  it('shows a concise storage error without a model-failure wrapper', async () => {
    const prevLang = getCurrentLang();
    setCurrentLang('zh');
    try {
      const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
        errText: '存储空间不足，请释放空间后重试。',
        activityEvents: 0,
        failureKind: 'model',
        failureCode: 'storage_full',
      }));

      expect(outcome).toMatchObject({
        kind: 'persist',
        failureKind: 'model',
        failureCode: 'storage_full',
      });
      const text = outcome.kind === 'persist' ? outcome.text : '';
      expect(text).toBe('<span style="color:var(--danger)">存储空间不足，请释放空间后重试。</span>');
      expect(text).not.toContain('模型调用失败');
    } finally {
      setCurrentLang(prevLang);
    }
  });

  it('preserves host validation metadata alongside partial assistant text', async () => {
    await expect(onTurnFinished('u1', 'c1', commanderEvent({
      finalText: 'Draft created.\n\n<span style="color:var(--danger)">Rejected invalid skill file.</span>',
      errText: null,
      failureKind: 'validation',
      failureCode: 'skill_mutation_rejected',
    }))).resolves.toMatchObject({
      kind: 'persist',
      failureKind: 'validation',
      failureCode: 'skill_mutation_rejected',
    });
  });

  it.each([
    {
      label: 'insufficient credits',
      error: '积分不足',
      code: 'orkas_llm_quota_exceeded',
    },
    {
      label: 'network interruption',
      error: 'fetch failed',
      code: 'provider_network',
    },
  ])('keeps partial prose and produced files after $label', async ({ error, code }) => {
    const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
      actor: { id: 'office-writer', kind: 'agent' },
      finalText: '文档排版已完成，文件见下方。',
      errText: error,
      failureKind: 'model',
      failureCode: code,
      produced: ['/workspace/formatted.docx'],
    }));

    expect(outcome).toMatchObject({
      kind: 'persist',
      failureKind: 'model',
      failureCode: code,
      produced: ['/workspace/formatted.docx'],
    });
    const text = outcome.kind === 'persist' ? outcome.text : '';
    expect(text).toContain('文档排版已完成，文件见下方。');
    expect(text).toContain('color:var(--danger)');
  });

  it.each([
    { label: 'an empty reply', finalText: '' },
    { label: 'partial prose', finalText: 'Reading the document.' },
  ])('saves the failure status after $label', async ({ finalText }) => {
    const prevLang = getCurrentLang();
    setCurrentLang('en');
    try {
      const status = 'The model service rejected this request (HTTP 400). This request has been rejected repeatedly, so retrying as is will not change the result.';
      const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
        finalText,
        errText: status,
        activityEvents: 3,
        failureKind: 'model',
        failureCode: 'provider_http_400',
      }));

      const text = outcome.kind === 'persist' ? outcome.text : '';
      expect(text).toContain(`<span style="color:var(--danger)">⚠️ Model call failed: ${status}</span>`);
      if (finalText) expect(text).toContain(finalText);
    } finally {
      setCurrentLang(prevLang);
    }
  });
});
