import { z } from 'zod';

const graphId = '(?!\\.{1,2}(?:/|$))[A-Za-z0-9_!,.\\-]{1,300}';
const squareLocation = /^[A-Za-z0-9_-]{1,180}$/;
const libraryScope = new RegExp(`^drive:(${graphId})$`);
const listScope = new RegExp(`^list:(${graphId})/(${graphId})$`);

export const activityResourceScopeSchema = z.string().trim().min(1).max(606);
export const SCOPED_ACTIVITY_IDS = ['square', 'sharepoint'] as const;
export type ScopedActivityId = typeof SCOPED_ACTIVITY_IDS[number];

export function isScopedActivity(id: string): id is ScopedActivityId {
  return id === 'square' || id === 'sharepoint';
}

export function sharePointActivityResource(scope: string) {
  const library = libraryScope.exec(scope);
  if (library) return { tool: 'read_library_changes', args: { driveId: library[1] } } as const;
  const list = listScope.exec(scope);
  return list ? { tool: 'read_list_changes', args: { siteId: list[1], listId: list[2] } } as const : null;
}

export function validActivityResourceScope(id: string, scope: string): boolean {
  return id === 'square' ? squareLocation.test(scope) : id === 'sharepoint' && sharePointActivityResource(scope) !== null;
}
