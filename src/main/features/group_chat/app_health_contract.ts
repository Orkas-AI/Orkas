/** Shared result semantics for the host probe and its evaluation fixture. The
 * default snapshot omits external CLI versions and operation permissions. */
export const APP_HEALTH_DOMAINS = ['model', 'connectors', 'kb', 'tasks'] as const;
export const APP_HEALTH_QUERY_DOMAINS = [...APP_HEALTH_DOMAINS, 'local_agents', 'permissions'] as const;
export type AppHealthDomain = typeof APP_HEALTH_QUERY_DOMAINS[number];
export const APP_HEALTH_DOMAIN_DESCRIPTION = 'Omit for model, connectors, kb and tasks. tasks checks running conversations. local_agents checks CLI versions, compatibility and saved Agents, not login or execution. permissions reports the current Orkas operation mode, excluding native CLI permissions.';

export const APP_HEALTH_TOOL_DESCRIPTION =
  'Read-only Orkas health. Model: first 50 saved chat models in priority order, availability, credential presence and custom protocol/limits. entries_truncated flags more. No live test. '
  + 'Task phase counts can overlap. ok means collected. diagnostic_status succeeded means facts, not healthy; failed means unknown. '
  + 'No credentials, paths, provider error text or conversation content.';

export function appHealthProbeSucceeded<T extends object>(facts: T) {
  return { ...facts, diagnostic_status: 'succeeded' as const };
}

export function appHealthProbeFailed() {
  return {
    diagnostic_status: 'failed' as const,
    state: 'unknown' as const,
    error_code: 'diagnostic_probe_failed' as const,
    message: 'The diagnostic check failed. The actual state of this domain and the cause of any problem are unknown.',
  };
}
