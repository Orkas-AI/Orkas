import { describe, it, expect } from 'vitest';
import { beginReflection } from '../../../src/main/features/reflection-coordination';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('reflection lifecycle', () => {
  it('keeps one cycle per account and blocks late tools after lifecycle cancellation', async () => {
    const parent = new AbortController();
    const first = beginReflection('one', parent.signal)!;
    const other = beginReflection('two')!;
    try {
      expect(beginReflection('one')).toBeNull();
      parent.abort(new Error('account switched'));
      expect(first.signal.aborted).toBe(true);
      expect(other.signal.aborted).toBe(false);
      let wrote = false;
      await expect(first.runTool(async () => { wrote = true; })).rejects.toThrow('account switched');
      expect(wrote).toBe(false);
    } finally { await first.close(); await other.close(); }
  });

  it('keeps the account reserved through a pending write and denies new tools during close', async () => {
    const lease = beginReflection('drain')!;
    const gate = deferred();
    const started = deferred();
    const write = lease.runTool(async () => { started.resolve(); await gate.promise; });
    await started.promise;
    const closing = lease.close();
    try {
      await expect(lease.runTool(async () => 'late')).rejects.toThrow('closed');
      expect(beginReflection('drain')).toBeNull();
    } finally {
      gate.resolve();
      await Promise.all([write, closing]);
    }
    const next = beginReflection('drain')!;
    expect(next).not.toBeNull();
    await next.close();
  });

  it('releases the account when an in-flight write fails while closing', async () => {
    const lease = beginReflection('failure')!;
    const gate = deferred();
    const write = lease.runTool(async () => { await gate.promise; throw new Error('disk failure'); });
    const rejected = expect(write).rejects.toThrow('disk failure');
    await Promise.resolve();
    const closing = lease.close();
    gate.resolve();
    await rejected;
    await closing;
    const next = beginReflection('failure')!;
    expect(next).not.toBeNull();
    await next.close();
  });
});
