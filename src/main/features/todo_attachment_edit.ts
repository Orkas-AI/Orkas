import { projectTaskAttachmentsDir, taskAttachmentEditDir, userTaskAttachmentsDir } from '../paths';
import { commitAttachmentFiles } from './attachment_edit';
import { orderTaskAttachments, sanitiseTaskAttachmentName } from './project_task_record';

export { requireTaskAttachmentDirectory } from './attachment_edit';

const DRAFT_ID = /^t_[a-f0-9]{12}$/;

export interface TodoAttachmentEdit {
  draftId?: string;
  added: string[];
  removed: string[];
}

export function validateTodoAttachmentDraftId(id: unknown): string {
  if (typeof id !== 'string' || !DRAFT_ID.test(id)) throw new Error('invalid attachment draft');
  return id;
}

export function parseTodoAttachmentEdit(input: unknown): TodoAttachmentEdit | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object') throw new Error('invalid attachment edit');
  const { draftId, added, removed } = input as Partial<TodoAttachmentEdit>;
  const validNames = (names: unknown): names is string[] => Array.isArray(names) && names.length <= 200
    && names.every(name => typeof name === 'string' && !!name && !name.includes('\0')
      && sanitiseTaskAttachmentName(name) === name);
  if (!validNames(added) || !validNames(removed) || added.some(name => removed.includes(name))) {
    throw new Error('invalid attachment edit');
  }
  const id = draftId === undefined && !added.length ? undefined : validateTodoAttachmentDraftId(draftId);
  return added.length || removed.length ? { draftId: id, added: [...new Set(added)], removed: [...new Set(removed)] } : undefined;
}

export function editedAttachmentNames(available: string[], order: string[] | undefined, edit: TodoAttachmentEdit): string[] {
  return orderTaskAttachments([...available.filter(name => !edit.removed.includes(name)), ...edit.added], order);
}

export async function commitTodoAttachmentEdit<T>(uid: string, pid: string, tid: string, edit: TodoAttachmentEdit,
  writeRecord: () => Promise<T>): Promise<T> {
  const attachmentDir = pid ? projectTaskAttachmentsDir(uid, pid, tid) : userTaskAttachmentsDir(uid, tid);
  return commitAttachmentFiles(uid, attachmentDir, taskAttachmentEditDir(uid, pid, tid, edit.draftId || tid), edit, writeRecord);
}
