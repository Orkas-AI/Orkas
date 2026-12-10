import { createHash } from 'node:crypto';
import { z } from 'zod';
import { activityResourceScopeSchema } from './resource-scope';
import { activitySourceUrls, activityUrlsSchema, larkDocumentCandidates, larkSourceExcerpt } from './links';
import { ACTIVITY_REFERENCE_ID_PATTERN, type ActivityCard, type ActivityItem, type ActivitySelection } from './state';

const prose = z.string().trim().min(1).max(1200);
const calendarDate = z.iso.date();
export const suggestedAction = z.object({ kind: z.enum(['reply', 'review', 'verify', 'follow_up']), text: prose,
  dueDate: z.string().nullable().transform(value => calendarDate.safeParse(value).success ? value : null) }).strict().nullable();
const id = z.string().regex(/^[A-Za-z0-9._:-]{1,180}$/);
const isLarkChat = (sourceId: string) => sourceId === 'feishu' || sourceId === 'lark';
export const activityCardSchema = z.object({ id, source: z.object({ id, connection: z.string().regex(/^[a-f0-9]{64}$/), resourceScope: activityResourceScopeSchema.optional() }),
  messageIds: z.array(id).min(1).max(60), threadId: id,
  referenceIds: z.array(z.string().regex(ACTIVITY_REFERENCE_ID_PATTERN)).min(1).max(60).optional(),
  urls: activityUrlsSchema,
  sourceExcerpt: z.string().trim().min(1).max(600).optional().catch(undefined),
  projectId: id.nullable(), group: z.enum(['attention', 'recent']), title: z.string().max(180), summary: z.string().max(1200),
  reason: z.string().max(1200), action: suggestedAction, at: z.number().int().nonnegative() })
  .transform(({ sourceExcerpt, ...row }) => {
    const urls = activitySourceUrls(row.source.id, row.urls ?? []);
    const excerpt = sourceExcerpt && row.group === 'attention' && isLarkChat(row.source.id) ? larkSourceExcerpt(sourceExcerpt) : '';
    return { ...row, urls: urls.length ? urls : undefined,
      ...(excerpt ? { sourceExcerpt: excerpt } : {}),
    } as ActivityCard;
  });
const response = z.object({ cards: z.array(z.object({
  sourceIds: z.array(z.string()).min(1).max(60), projectId: z.string().nullable(), group: z.enum(['attention', 'recent']),
  title: prose, summary: prose, reason: prose, action: suggestedAction,
}).strict()).max(20) }).strict();

export function digestCards(output: string, source: ActivitySelection & Pick<ActivityCard['source'], 'resourceScope'>, batch: ActivityItem[], visibleProjects: Set<string>): ActivityCard[] {
  const data = response.parse(JSON.parse(output));
  const items = new Map(batch.map(item => [item.id, item]));
  const cards = new Map<string, ActivityCard>();
  for (const row of data.cards) {
    const sources = [...new Set(row.sourceIds)].map(id => items.get(id));
    if (sources.some(item => !item) || (row.group === 'recent') !== (row.action === null)) throw new Error('activity_model_invalid');
    const ordered = (sources as ActivityItem[]).sort((a, b) => b.at - a.at);
    const latest = ordered[0];
    const id = createHash('sha256').update(JSON.stringify([source.id, source.connection, latest.threadId])).digest('hex').slice(0, 32);
    if (cards.has(id)) throw new Error('activity_model_duplicate');
    const { group, title, summary, reason, action } = row;
    const retainSource = group === 'attention' && isLarkChat(source.id);
    const urls = activitySourceUrls(source.id, ordered.flatMap(item => retainSource ? larkDocumentCandidates(item.preview) : item.urls ?? []));
    const sourceExcerpt = retainSource ? larkSourceExcerpt(latest.preview) : '';
    cards.set(id, { id, source: { id: source.id, connection: source.connection, resourceScope: source.resourceScope }, at: latest.at, threadId: latest.threadId, messageIds: ordered.map(item => item.id),
      ...(ordered.some(item => item.referenceId) ? { referenceIds: ordered.map(item => item.referenceId ?? item.id) } : {}),
      ...(urls.length ? { urls } : {}),
      ...(sourceExcerpt ? { sourceExcerpt } : {}),
      projectId: row.projectId && visibleProjects.has(row.projectId) ? row.projectId : null,
      group, title: title.slice(0, 180), summary, reason, action: action ? { ...action, dueDate: action.dueDate ?? null } : null });
  }
  return [...cards.values()];
}
