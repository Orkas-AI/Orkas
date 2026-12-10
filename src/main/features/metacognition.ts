/**
 * Agent experience — one free-form note per agent (EXPERIENCE.md): methods,
 * tool pitfalls and limits learned by background reflection.
 *
 * Storage (follows the agent directory layout, `<uid>/cloud/agents/<aid>/meta/`):
 *   EXPERIENCE.md                          — the note since 2026-11-26
 *   COMPETENCE.md, LEARNING_STRATEGIES.md  — the two notes before; older app
 *                                            versions still read and write them
 *   `_default`                             — Commander and unbound conversations
 *
 * The first read after upgrade converts the two old notes into EXPERIENCE.md
 * by concatenation, without a model call. This version never writes the old
 * files, so an older device keeps its view and does not see new lessons.
 *
 * Deleting an agent → `agents.deleteCustomAgent` runs `rm -rf agents/<aid>/`
 * directly, so the `meta/` subdirectory disappears with it; `purgeAgent`
 * remains as an explicit cleanup entry point (used by tests / recovery).
 */

import { logErrorSummary } from '../util/log-redact';
import * as fs from 'node:fs';
import { agentCompetenceFile, agentStrategiesFile, agentExperienceFile, agentMetaDir, userAgentsDir } from '../paths';
import { writeTextAtomicSync } from '../storage';
import { createLogger } from '../logger';
import { scanForInjection, memoryRejectionError } from './memory';
import { getActiveUserId } from './users';
import { getMetacognitionEnabledForUser } from './config';
import {
  EXPERIENCE_CHAR_LIMIT, mergeMetacognition,
  publishMetacognition, readSmallText, retainMetacognitionDraft,
} from './metacognition-state';
export { EXPERIENCE_CHAR_LIMIT } from './metacognition-state';

const log = createLogger('metacognition');
/** Sentinel agent id for conversations not bound to a specific agent. */
export const DEFAULT_AGENT_ID = '_default';

type Review = { snapshot: string | null; deferred: boolean; onDeferred?: (pending: boolean) => void };
const reviewKey = Symbol.for('orkas.metacognition-reviews');
const reviewRoot = globalThis as typeof globalThis & { [reviewKey]?: Map<string, Review> };
const reviews = reviewRoot[reviewKey] ??= new Map<string, Review>();
const reviewId = (uid: string, agentId: string) => JSON.stringify([uid, normalizeAgentId(agentId)]);

/** The same snapshot feeds the review prompt and guards its write.
 * Shared across host adapters; lifecycle is owned by the reflection lease. */
export function beginMetacognitionReview(uid: string, agentId: string, onDeferred?: (pending: boolean) => void) {
  const key = reviewId(uid, agentId);
  if (reviews.has(key)) throw new Error('metacognition review already active');
  convertLegacyNotes(uid, agentId);
  const review: Review = { snapshot: readSmallText(agentExperienceFile(uid, normalizeAgentId(agentId))), deferred: false, onDeferred };
  reviews.set(key, review);
  return {
    experience: review.snapshot?.trim() ?? '',
    hasDeferredWrites: () => review.deferred,
    close: () => { if (reviews.get(key) === review) reviews.delete(key); },
  };
}

// ── Feature gate (single source of truth) ────────────────────────────────
// Master switch for metacognition / self-evolution. Two layers ANDed together:
//   1. env `ORKAS_METACOGNITION='0'` — dev/CI kill switch, hard off.
//   2. user preference `preferences.json::metacognition_enabled` — UI setting;
//      undefined (never written) → treated as on, preserving historical default.
// runner.ts and reflection-orchestrator.ts both read from here; don't sprinkle the
// env check around again.
export function isFeatureEnabled(): boolean {
  return isFeatureEnabledForUser(getActiveUserId());
}

/** Account-explicit feature gate for background/model work. */
export function isFeatureEnabledForUser(uid: string): boolean {
  if (process.env.ORKAS_METACOGNITION === '0') return false;
  return getMetacognitionEnabledForUser(uid);
}

// ── Types ────────────────────────────────────────────────────────────────
export interface MetacognitionOpResult {
  ok: boolean;
  error?: string;
  content: string;
  usage: { current: number; limit: number };
}

// ── Helpers ──────────────────────────────────────────────────────────────

/** Normalize empty/undefined agent id to the default sentinel. */
function normalizeAgentId(agentId: string | undefined | null): string {
  return agentId || DEFAULT_AGENT_ID;
}

function experienceRelPath(agentId: string): string {
  return `cloud/agents/${normalizeAgentId(agentId)}/meta/EXPERIENCE.md`;
}

/** One-time conversion: the two old notes, competence first, joined by a
 *  blank line. Their own headings stay; no labels are added. Runs only while
 *  EXPERIENCE.md does not exist, so a cleared note is not rebuilt. */
function convertLegacyNotes(uid: string, agentId: string): void {
  const id = normalizeAgentId(agentId);
  const target = agentExperienceFile(uid, id);
  if (fs.existsSync(target)) return;
  let parts: string[];
  try {
    parts = [agentCompetenceFile(uid, id), agentStrategiesFile(uid, id)]
      .map((file) => (readSmallText(file) ?? '').trim())
      .filter(Boolean);
  } catch (err) {
    log.warn('experience conversion skipped: old notes unreadable', { code: (err as NodeJS.ErrnoException).code ?? 'unknown' });
    return;
  }
  if (!parts.length) return;
  const content = parts.join('\n\n');
  try {
    if (!publishMetacognition(uid, experienceRelPath(id), null, content)) return;
  } catch (err) {
    log.warn('experience conversion failed', { code: (err as NodeJS.ErrnoException).code ?? 'unknown' });
    return;
  }
  log.info('converted the two old notes into one experience note', { chars: content.length });
}

// ── Public API ───────────────────────────────────────────────────────────

/** Read an agent's experience note for an explicit account. */
export function readExperienceForUser(uid: string, agentId: string): MetacognitionOpResult {
  convertLegacyNotes(uid, agentId);
  let content = '';
  try {
    content = (readSmallText(agentExperienceFile(uid, normalizeAgentId(agentId))) ?? '').trim();
  } catch {
    // Unreadable note: treat as empty for prompts; writes stay guarded.
  }
  return { ok: true, content, usage: { current: content.length, limit: EXPERIENCE_CHAR_LIMIT } };
}

/** Replace an agent's experience note for an explicit account. */
export function writeExperienceForUser(uid: string, agentId: string, content: string): MetacognitionOpResult {
  const trimmed = content.trim();
  const limit = EXPERIENCE_CHAR_LIMIT;
  const id = normalizeAgentId(agentId);

  if (!trimmed) {
    return { ok: false, error: 'empty content', content: '', usage: { current: 0, limit } };
  }

  const threat = scanForInjection(trimmed);
  if (threat) {
    log.warn('blocked metacognition write', { threat, chars: trimmed.length });
    return { ok: false, error: memoryRejectionError(trimmed, threat), content: '', usage: { current: 0, limit } };
  }

  // Reject oversize writes so the model sees the overflow and condenses,
  // instead of silently losing the tail of its note.
  if (trimmed.length > limit) {
    log.warn(`experience write rejected for agent ${id}: ${trimmed.length} > ${limit}`);
    return {
      ok: false,
      error: `content exceeds limit: ${trimmed.length}/${limit} chars — condense and retry`,
      content: '',
      usage: { current: trimmed.length, limit },
    };
  }

  convertLegacyNotes(uid, id);
  const filePath = agentExperienceFile(uid, id);
  const relPath = experienceRelPath(id);
  const review = reviews.get(reviewId(uid, id));
  const current = readSmallText(filePath);
  const base = review ? review.snapshot : null;
  const final = review && current !== base
    ? mergeMetacognition(relPath, base, current ?? '', trimmed)
    : trimmed;
  const defer = (): MetacognitionOpResult => {
    if (review) {
      review.deferred = true;
      review.onDeferred?.(true);
    }
    retainMetacognitionDraft(uid, relPath, base, trimmed);
    return { ok: false, error: 'notes changed during reflection; candidate retained; no update committed',
      content: '', usage: { current: current?.length ?? 0, limit } };
  };
  // A concurrent deletion is an intentional state change, not an empty base.
  if (final === null || (review && base !== null && current === null)) return defer();
  const mergedThreat = final === trimmed ? null : scanForInjection(final);
  if (mergedThreat) return defer();
  if (!publishMetacognition(uid, relPath, current, final)) return defer();
  if (review) {
    review.snapshot = final;
    review.deferred = false;
    review.onDeferred?.(false);
  }

  log.info(`updated experience for agent ${id} (${final.length}/${limit} chars)`);
  return { ok: true, content: final, usage: { current: final.length, limit } };
}

/** Clear an agent's experience note for an explicit account. The empty file
 *  stays, so the old notes are not converted again. */
export function clearExperienceForUser(uid: string, agentId: string): boolean {
  const id = normalizeAgentId(agentId);
  try {
    fs.mkdirSync(agentMetaDir(uid, id), { recursive: true });
    writeTextAtomicSync(agentExperienceFile(uid, id), '');
    return true;
  } catch (err) {
    log.warn('clearExperience failed', { error: logErrorSummary(err, { closed: true }) });
    return false;
  }
}

/** Metadata directories that may contain experience. The caller resolves the
 *  Agent before reading or converting its notes. `_default` is Commander. */
export function listExperienceCandidateIdsForUser(uid: string): string[] {
  let names: string[] = [];
  try { names = fs.readdirSync(userAgentsDir(uid)); } catch { return []; }
  return names.filter((id) => /^[A-Za-z0-9_-]+$/.test(id) && fs.existsSync(agentMetaDir(uid, id)));
}

/** Remove all metacognition data for an agent (used on agent deletion). */
export function purgeAgent(agentId: string): void {
  purgeAgentForUser(getActiveUserId(), agentId);
}

/** Remove all metacognition data for one agent in an explicit account. */
export function purgeAgentForUser(uid: string, agentId: string): void {
  const dir = agentMetaDir(uid, normalizeAgentId(agentId));
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    log.info(`purged metacognition for agent ${agentId}`);
  } catch (err) {
    log.warn(`purgeAgent(${agentId}) failed: ${(err as Error).message}`);
  }
}

// ── System prompt formatting ─────────────────────────────────────────────

export const EXPERIENCE_PROMPT_HEADING = '## Your experience (learned from earlier work)';

/** The experience note for a model turn owned by an explicit account; empty
 *  when the agent has none. */
export function formatForSystemPromptForUser(uid: string, agentId: string): string {
  const { content } = readExperienceForUser(uid, agentId);
  return content ? `${EXPERIENCE_PROMPT_HEADING}\n\n${content}` : '';
}
