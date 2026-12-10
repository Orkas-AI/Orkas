import type { ActivityItem } from './state';

const SOURCE_ITEM_LIMIT = 60;
export const ACTIVITY_SOURCE_MODEL_LIMIT = 5;
export const ACTIVITY_SOURCE_TOKEN_LIMIT = 300_000;
export const ACTIVITY_PROJECT_WORK_RESERVE = 2_700;
const BATCH_THREAD_LIMIT = 12;
const PROJECT_CANDIDATE_LIMIT = 50;

export type ProjectSummary = { id: string; name: string; goal: string; rules: string };

export function activityProjectCandidates<T>(projects: T[]): T[] {
  return projects.slice(0, PROJECT_CANDIDATE_LIMIT);
}

function toModelItem(item: ActivityItem, connector: string) {
  const { id, threadId, at, subject, sender, preview } = item;
  return { id, threadId, at, connector, subject, body: `${sender}\n${preview.slice(0, 400)}` };
}

export function planActivityBatches(language: string, projects: ProjectSummary[], connector: string,
  items: ActivityItem[], maxInputChars: number, readStates?: ReadonlyMap<string, boolean | null>) {
  const unread = (item: ActivityItem) => Number(readStates?.get(item.id) === false || item.unread === true);
  const candidates = [...items].sort((a, b) => unread(b) - unread(a) || b.at - a.at).slice(0, SOURCE_ITEM_LIMIT);
  const sizes = new Map(candidates.map(item => [item, JSON.stringify(toModelItem(item, connector)).length]));
  const context = { language, projects: [] as ProjectSummary[] };
  let contextSize = JSON.stringify({ ...context, items: [] }).length;
  const batchInputLimit = maxInputChars - ACTIVITY_PROJECT_WORK_RESERVE;
  const largest = Math.max(0, ...sizes.values());
  const contextLimit = Math.min(Math.floor(maxInputChars * 0.7), batchInputLimit - largest);
  // Leave enough of the serialized input for source evidence even when project text needs escaping.
  for (const project of projects) {
    const size = JSON.stringify(project).length + Number(context.projects.length > 0);
    if (contextSize + size > contextLimit) break;
    context.projects.push(project);
    contextSize += size;
  }

  const groups = new Map<string, ActivityItem[]>();
  for (const item of candidates) {
    const group = groups.get(item.threadId);
    if (group) group.push(item);
    else groups.set(item.threadId, [item]);
  }

  const batches: { input: string; items: ActivityItem[] }[] = [];
  let batch: ActivityItem[] = [];
  let batchSize = contextSize;
  let threads = 0;
  const flush = () => {
    if (batch.length) batches.push({ input: JSON.stringify({ ...context, items: batch.map(item => toModelItem(item, connector)) }), items: batch });
    batch = [];
    batchSize = contextSize;
    threads = 0;
  };

  for (const group of groups.values()) {
    const selected: ActivityItem[] = [];
    let groupSize = 0;
    for (const item of group) {
      const size = sizes.get(item)! + Number(selected.length > 0);
      if (contextSize + groupSize + size > batchInputLimit) break;
      selected.push(item);
      groupSize += size;
    }
    if (!selected.length) continue;
    if (threads === BATCH_THREAD_LIMIT || batchSize + groupSize + Number(batch.length > 0) > batchInputLimit) {
      flush();
      if (batches.length === ACTIVITY_SOURCE_MODEL_LIMIT) break;
    }
    batchSize += groupSize + Number(batch.length > 0);
    batch.push(...selected);
    threads++;
  }
  flush();
  return { batches, projectIds: new Set(context.projects.map(project => project.id)) };
}
