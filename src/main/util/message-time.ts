export function isMessageTimeMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= 8_640_000_000_000_000;
}

/** Preserve the compatibility parser for records written before ts_ms. */
export function messageTimeMs(message: { ts: string; ts_ms?: number }): number {
  return isMessageTimeMs(message.ts_ms) ? message.ts_ms : Date.parse(message.ts);
}
