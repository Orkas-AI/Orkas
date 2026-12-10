import { createLogger } from '../logger';

export type LiveCliQuestion = { cid: string; at: number; question?: string };

const log = createLogger('cli-question-updates');
const listeners: Set<(uid: string) => void> =
  ((globalThis as any)[Symbol.for('orkas.cli-question-updates.listeners')] ??= new Set());

export function onCliQuestionsChanged(listener: (uid: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyCliQuestionsChanged(uid: string): void {
  for (const listener of listeners) {
    try { listener(uid); }
    catch { log.warn('CLI question update listener failed'); }
  }
}
