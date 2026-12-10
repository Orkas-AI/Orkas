import { createHash } from 'node:crypto';
import { z } from 'zod';
import { userActivityLocalHandoffFile } from '../../paths';
import { readJson, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';

const record = z.discriminatedUnion('status', [
  z.object({ status: z.literal('claimed'), token: z.string(), until: z.number() }),
  z.object({ status: z.literal('dispatching'), token: z.string() }),
  z.object({ status: z.literal('accepted'), task: z.string() }),
  z.object({ status: z.literal('ignored') }),
  z.object({ status: z.literal('released') }),
]);
type CardVersion = { id: string; at: number };
type Intent = 'claim' | 'dispatch' | 'ignore' | 'accepted' | 'release' | 'reconcile';
type Outcome = 'claimed' | 'dispatch' | 'busy' | 'accepted' | 'ignored' | 'cleared' | 'released';
type Transition = { value: Outcome; next?: z.infer<typeof record> };

export function activityTaskId({ id, at }: CardVersion): string {
  return 'activity_' + createHash('sha256').update(`${id}:${at}`).digest('hex').slice(0, 32);
}

function decide(snapshot: unknown, now: number, card: CardVersion, token: string, intent: Intent): Transition {
  const decoded = snapshot == null ? null : record.parse(snapshot);
  const before = decoded?.status === 'released' ? null : decoded;
  if (before?.status === 'accepted' || before?.status === 'ignored') return { value: before.status };
  if (intent === 'reconcile' || (intent === 'accepted' && before?.status === 'dispatching' && before.token === token)) {
    return { value: 'accepted', next: { status: 'accepted', task: activityTaskId(card) } };
  }
  if (intent === 'release') {
    return before?.token === token ? { value: 'released', next: { status: 'released' } } : { value: 'busy' };
  }
  if (intent === 'dispatch') {
    return before?.status === 'claimed' && before.token === token && before.until > now
      ? { value: 'dispatch', next: { status: 'dispatching', token } } : { value: 'busy' };
  }
  // An expired claim can be retried. A dispatched task requires stronger
  // evidence: a transport timeout does not mean task creation failed.
  if (before?.status === 'dispatching' || (before?.status === 'claimed' && before.until > now)) return { value: 'busy' };
  if (intent === 'ignore') return { value: 'ignored', next: { status: 'ignored' } };
  return intent === 'claim'
    ? { value: 'claimed', next: { status: 'claimed', token, until: now + 60_000 } } : { value: 'busy' };
}

export async function transitionDeviceActivityHandoff(uid: string, card: CardVersion, token: string, intent: Intent,
  canCommit: () => boolean, checkClearedAt: () => Promise<number>): Promise<Outcome> {
  const file = userActivityLocalHandoffFile(uid, card.id, card.at);
  return fileEditLock(file).runExclusive(async () => {
    if (!canCommit() || await checkClearedAt() >= card.at) return 'cleared';
    const before = await readJson(file, { strict: true }).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!canCommit()) return 'cleared';
    const result = decide(before, Date.now(), card, token, intent);
    if (!result.next) return result.value;
    let committed = false;
    await writeJson(file, result.next, { shouldCommit: () => committed = canCommit() });
    return committed ? result.value : 'cleared';
  });
}
