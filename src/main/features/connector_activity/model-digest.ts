import { z } from 'zod';
import { ACTIVITY_PROJECT_WORK_RESERVE } from './batch';

export const ACTIVITY_PROJECT_READ_ROUNDS = 2;
const request = z.object({ projectIds: z.array(z.string().min(1).max(180)).min(1).max(2) }).strict();

export type ActivityProjectWork = {
  projectId: string;
  todos: { title: string; status: string; dueAt?: string }[];
  automations: { title: string; status: string; at: string }[];
};

/** The digest's application protocol leaves project I/O and authority in the host. */
export async function runActivityDigest(input: string, projectIds: ReadonlySet<string>, readRounds: number,
  maxInputChars: number, complete: (input: string) => Promise<string>, read: (id: string) => Promise<ActivityProjectWork | null>): Promise<string> {
  const base = JSON.parse(input);
  const projectWork: ActivityProjectWork[] = [];
  const visited = new Set<string>();
  let remaining = projectIds.size ? Math.min(readRounds, ACTIVITY_PROJECT_READ_ROUNDS) : 0;
  while (true) {
    const serialized = JSON.stringify({ ...base, projectContextReadsRemaining: remaining, projectWork });
    if (serialized.length > maxInputChars) throw new Error('activity_model_input');
    const output = await complete(serialized);
    const parsed: unknown = JSON.parse(output);
    if (!parsed || typeof parsed !== 'object' || !Object.hasOwn(parsed, 'projectIds')) return output;
    if (remaining === 0) throw new Error('activity_project_context_exhausted');
    remaining--;

    const ids = [...new Set(request.parse(parsed).projectIds)].filter(id => projectIds.has(id) && !visited.has(id));
    for (const id of ids) {
      visited.add(id);
      const work = await read(id);
      if (work?.projectId === id && JSON.stringify([...projectWork, work]).length <= ACTIVITY_PROJECT_WORK_RESERVE - 100) {
        projectWork.push(work);
      }
    }
  }
}
