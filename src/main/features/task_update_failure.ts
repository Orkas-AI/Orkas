// The bus and Activity can be loaded through different module loaders. Keep
// local display text off serializable run/terminal objects and their copies.
type ActivityFailure = { messageId: string; note: string };
const key = Symbol.for('orkas.activity.failureByOwner');
const failures: WeakMap<object, ActivityFailure> = ((globalThis as any)[key] ??= new WeakMap());

export function setActivityFailure(owner: object, failure: ActivityFailure | undefined): void {
  if (failure) failures.set(owner, failure);
  else failures.delete(owner);
}

export function activityFailureFor(owner: object): ActivityFailure | undefined {
  return failures.get(owner);
}

const reasonByCode = new Map([
  ['provider_network', 'network'],
  ['provider_managed_certificate', 'network'],
  ['provider_managed_tls_protocol', 'network'],
  ['provider_timeout', 'timeout'],
  ['provider_no_first_event', 'timeout'],
  ['provider_rate_limit', 'rate_limit'],
  ['provider_unavailable', 'unavailable'],
] as const);

type FailureCode = Parameters<typeof reasonByCode.get>[0];
export type TaskUpdateFailureReason = NonNullable<ReturnType<typeof reasonByCode.get>>;

export function taskUpdateFailureReason(code: unknown): TaskUpdateFailureReason | undefined {
  if (typeof code === 'string' && /^provider_http_5\d\d(?:_after_quota)?$/.test(code)) return 'unavailable';
  return typeof code === 'string' ? reasonByCode.get(code as FailureCode) : undefined;
}
