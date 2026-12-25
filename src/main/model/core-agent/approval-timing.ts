import type { ToolContext } from '#core-agent';

// The first heartbeat follows delivery of an actual approval request. Keep
// its interval in the host only. The runner forwards the data object by
// reference, even when a parallel call queues progress until after resolution.
type Interval = { start: number; end?: number };
const approvalByProgress = new WeakMap<object, Interval>();

export async function withApprovalProgress<T>(
  ctx: ToolContext | undefined,
  message: string,
  request: (onWaiting: (elapsedMs: number) => void) => Promise<T>,
): Promise<T> {
  let wait: Interval | undefined;
  try {
    return await request(elapsedMs => {
      if (!ctx?.emitProgress) return;
      wait ??= { start: Date.now() - elapsedMs };
      const data = { heartbeat: true, userAction: true, elapsedMs, timeoutMs: elapsedMs + 60_000 };
      approvalByProgress.set(data, wait);
      ctx.emitProgress({ phase: 'permission', message, data });
    });
  } finally {
    if (wait) wait.end = Date.now();
  }
}

export class ToolApprovalTimings {
  private readonly pending = new Map<string, Set<Interval>>();

  observe(id: string, data?: object): void {
    const interval = data && approvalByProgress.get(data);
    if (!interval) return;
    let waits = this.pending.get(id);
    if (!waits) this.pending.set(id, waits = new Set());
    waits.add(interval);
  }

  finish(id: string): number | undefined {
    const waits = this.pending.get(id);
    if (!waits) return;
    this.pending.delete(id);
    // Heartbeats maintain insertion order. Count simultaneous prompts inside
    // one call once, without merging different tools or the task-wide clock.
    let total = 0;
    let lastEnd = 0;
    for (const { start, end } of waits) {
      if (end === undefined || end < start) return;
      total += Math.max(0, end - Math.max(start, lastEnd));
      lastEnd = Math.max(lastEnd, end);
    }
    return total;
  }
}
