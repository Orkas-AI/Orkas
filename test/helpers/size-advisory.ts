import { expect } from 'vitest';

/**
 * Requester decision 2026-12-13 (Common/docs/test-case-design.md section 5.1):
 * tool-definition size budgets and description-length review triggers are
 * advisory. Exceeding one emits a structured warning with the measured surface
 * and threshold; it never fails the suite. Capability, inventory, semantic and
 * forbidden-exposure assertions stay hard failures in their owning tests.
 */
export function adviseSize(surface: string, tokens: number, limitTokens: number): boolean {
  expect(tokens, `${surface} measurement must be positive`).toBeGreaterThan(0);
  if (tokens <= limitTokens) return false;
  // eslint-disable-next-line no-console
  console.warn('[tool-size] advisory', { surface, tokens, limit_tokens: limitTokens });
  return true;
}

/** Report detector findings (for example every over-length field) as one warning. */
export function adviseFindings(check: string, findings: readonly string[]): boolean {
  if (findings.length === 0) return false;
  // eslint-disable-next-line no-console
  console.warn('[tool-size] advisory', { check, findings });
  return true;
}
