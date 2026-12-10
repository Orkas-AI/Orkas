const reasonByCode = new Map([
  ['provider_network', 'network'],
  ['provider_timeout', 'timeout'],
  ['provider_no_first_event', 'timeout'],
  ['provider_rate_limit', 'rate_limit'],
  ['provider_unavailable', 'unavailable'],
] as const);

type FailureCode = Parameters<typeof reasonByCode.get>[0];
export type TaskUpdateFailureReason = NonNullable<ReturnType<typeof reasonByCode.get>>;

export function taskUpdateFailureReason(code: unknown): TaskUpdateFailureReason | undefined {
  return typeof code === 'string' ? reasonByCode.get(code as FailureCode) : undefined;
}
