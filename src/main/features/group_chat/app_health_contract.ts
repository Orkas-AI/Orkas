/** Shared result semantics for the host probe and its evaluation fixture. The
 * default snapshot omits external CLI version probes. */
export const APP_HEALTH_DOMAINS = ['model', 'connectors', 'kb', 'tasks'] as const;
export const APP_HEALTH_QUERY_DOMAINS = [...APP_HEALTH_DOMAINS, 'local_agents'] as const;
export type AppHealthDomain = typeof APP_HEALTH_QUERY_DOMAINS[number];
export const APP_HEALTH_DOMAIN_DESCRIPTION = 'Optional single domain; tasks checks running conversations; local_agents checks detected CLI versions, compatibility and saved Agent configuration, not login or execution. Omit for model, connectors, kb and tasks.';

export const APP_HEALTH_TOOL_DESCRIPTION =
  'Read-only Orkas health snapshot. Model: saved chat models in priority order (first 50; entries_truncated flags more), availability, credential presence, custom protocol/limits; no live test. '
  + 'Tasks: other phase counts can overlap; unknown means unobserved work. '
  + 'ok means collection completed; diagnostic_status succeeded means facts returned, not healthy; failed means actual state unknown. '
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
