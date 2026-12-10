import { listAutomationRunsForUpdates } from '../auto_tasks';
import { readProjectGoal } from '../project_goal';
import { listTasksForUpdates } from '../project_tasks';
import { getProject, listProjectNameRows, readProjectInstructions } from '../projects';
import { activityProjectCandidates, type ProjectSummary } from './batch';
import type { ActivityProjectWork } from './model-digest';

const excerpt = (value: string, max: number) => value.replace(/\s+/g, ' ').trim().slice(0, max);

export async function loadActivityProjectSummaries(uid: string): Promise<ProjectSummary[]> {
  const rows = activityProjectCandidates(await listProjectNameRows(uid));
  const result: ProjectSummary[] = [];
  for (let i = 0; i < rows.length; i += 8) {
    result.push(...await Promise.all(rows.slice(i, i + 8).map(async row => {
      const id = row.project_id;
      const [goal, rules] = await Promise.all([readProjectGoal(uid, id), readProjectInstructions(uid, id)]);
      return { id, name: excerpt(row.name, 64), goal: excerpt(goal?.goal ?? '', 100), rules: rules.ok ? excerpt(rules.content, 80) : '' };
    })));
  }
  return result;
}

export async function readActivityProjectWork(uid: string, projectId: string): Promise<ActivityProjectWork | null> {
  const project = await getProject(uid, projectId);
  if (!project) return null;
  const [todos, automations] = await Promise.all([
    listTasksForUpdates(uid, projectId, [project]), listAutomationRunsForUpdates(uid, projectId),
  ]);
  const current = await getProject(uid, projectId);
  if (!current) return null;
  const touched = (row: { updated_at?: string; created_at?: string }) => row.updated_at || row.created_at || '';
  return { projectId,
    todos: todos.filter(row => row.status !== 'done').sort((a, b) => touched(b).localeCompare(touched(a))).slice(0, 3)
      .map(row => ({ title: excerpt(row.content, 100), status: row.status, ...(row.due_at ? { dueAt: row.due_at.slice(0, 32) } : {}) })),
    automations: automations.sort((a, b) => b.last_run.started_at.localeCompare(a.last_run.started_at)).slice(0, 2)
      .map(row => ({ title: excerpt(row.title, 100), status: row.last_run.status, at: row.last_run.started_at.slice(0, 32) })),
  };
}
