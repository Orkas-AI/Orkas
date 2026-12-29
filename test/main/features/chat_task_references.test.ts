import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/main/features/project_tasks', () => ({ getTask: vi.fn(), listTaskSearchRows: vi.fn() }));
vi.mock('../../../src/main/features/auto_tasks', () => ({ listTasks: vi.fn(), listTaskSearchRows: vi.fn(), activeRunTaskId: vi.fn() }));

import { getTask, listTaskSearchRows } from '../../../src/main/features/project_tasks';
import { listTasks, listTaskSearchRows as listAutoTaskSearchRows, activeRunTaskId } from '../../../src/main/features/auto_tasks';
import { resolveChatTaskReferences, conversationTaskLinks } from '../../../src/main/features/chat_task_references';

const todo = { kind: 'todo', task_id: 't_e4fe5478466d', project_id: 'p_one' };
const auto = { kind: 'automation', task_id: 'at_1234abcd', project_id: '' };

beforeEach(() => { vi.resetAllMocks(); });

describe('chat task reference resolution', () => {
  it('uses the active account and exact scope, including completed tasks', async () => {
    vi.mocked(getTask).mockResolvedValue({ content: 'Review the completed release', status: 'done' } as any);
    expect(await resolveChatTaskReferences('account-a', [todo, todo])).toEqual([
      { ...todo, title: 'Review the completed release' },
    ]);
    expect(getTask).toHaveBeenCalledExactlyOnceWith('account-a', 'p_one', todo.task_id);
    expect(listTasks).not.toHaveBeenCalled();
  });

  it('allows global fallback only for references without an authoritative source scope', async () => {
    vi.mocked(getTask).mockImplementation(async (_uid, pid) => pid ? null : { content: 'Global review' } as any);
    expect(await resolveChatTaskReferences('account-a', [todo])).toEqual([]);
    expect(await resolveChatTaskReferences('account-a', [{ ...todo, fallback_global: true }])).toEqual([
      { ...todo, project_id: '', title: 'Global review' },
    ]);
  });

  it('reads automations once per batch and keeps the actual destination project', async () => {
    vi.mocked(listTasks).mockResolvedValue([
      { id: auto.task_id, title: 'Daily digest', content: 'Collect news', project_id: 'p_two' },
      { id: 'at_abcdef12', title: '', content: 'Unnamed automation content' },
    ] as any);
    expect(await resolveChatTaskReferences('account-a', [auto, { ...auto, task_id: 'at_abcdef12' }])).toEqual([
      { ...auto, project_id: 'p_two', title: 'Daily digest' },
      { ...auto, task_id: 'at_abcdef12', title: 'Unnamed automation content' },
    ]);
    expect(listTasks).toHaveBeenCalledExactlyOnceWith('account-a');
  });

  it.each([
    null, {}, Array(51).fill(todo), [{ ...todo, task_id: '../task' }],
    [{ ...todo, project_id: '../other' }], [{ ...auto, task_id: todo.task_id }],
    [{ ...todo, kind: 'unknown' }], [{ ...todo, fallback_global: 'yes' }],
  ])('rejects malformed or oversized batches before reading private data (%#)', async input => {
    await expect(resolveChatTaskReferences('account-a', input)).rejects.toThrow('invalid task references');
    expect(getTask).not.toHaveBeenCalled();
    expect(listTasks).not.toHaveBeenCalled();
  });

  it('does not invent a label or destination when the task is missing or deleted', async () => {
    vi.mocked(getTask).mockResolvedValue(null);
    vi.mocked(listTasks).mockResolvedValue([]);
    expect(await resolveChatTaskReferences('account-a', [todo, auto])).toEqual([]);
  });
});

describe('conversation task navigation projection', () => {
  it('joins existing and completed to-dos and automations in their exact conversation scopes', async () => {
    vi.mocked(listTaskSearchRows).mockImplementation(async (_uid, pid) => [
      { id: todo.task_id, content: 'Completed review', status: 'done', origin_cid: pid ? 'project' : 'global' },
    ] as any);
    vi.mocked(listAutoTaskSearchRows).mockResolvedValue([
      { id: auto.task_id, title: 'Daily review', conversation_id: 'global' },
    ] as any);
    vi.mocked(activeRunTaskId).mockImplementation((_uid, cid) => cid === 'active' ? auto.task_id : '');
    const result = await conversationTaskLinks('account-a', [
      { conversation_id: 'global' }, { conversation_id: 'project', project_id: 'p_one' },
      { conversation_id: 'ordinary', project_id: 'p_one' },
      { conversation_id: 'origin', origin_auto_task_id: auto.task_id },
      { conversation_id: 'active' },
    ]);
    expect(result.get('global')).toEqual([
      { ...auto, title: 'Daily review', header_only: true },
      { ...todo, project_id: '', title: 'Completed review' },
    ]);
    expect(result.get('project')).toEqual([{ ...todo, title: 'Completed review' }]);
    expect(result.get('ordinary')).toEqual([]);
    expect(result.get('origin')).toEqual([{ ...auto, title: 'Daily review' }]);
    expect(result.get('active')).toEqual([{ ...auto, title: 'Daily review' }]);
    expect(vi.mocked(listTaskSearchRows).mock.calls.map(args => args.slice(0, 2))).toEqual([
      ['account-a', ''], ['account-a', 'p_one'],
    ]);
    expect(listAutoTaskSearchRows).toHaveBeenCalledExactlyOnceWith('account-a');
    vi.mocked(activeRunTaskId).mockReturnValue('');
    expect((await conversationTaskLinks('account-a', [{ conversation_id: 'active' }])).get('active')).toEqual([]);
  });

  it('keeps all bound shortcuts across run end and pause, without duplicates or cross-project links', async () => {
    const rows = [{ conversation_id: 'chat', project_id: 'p_one' }];
    const first = { id: auto.task_id, title: 'Daily', content: '', enabled: true,
      project_id: 'p_one', conversation_id: 'chat' };
    const second = { ...first, id: 'at_1234abce', title: 'Weekly', enabled: false };
    const moved = { ...first, id: 'at_1234abcf', project_id: 'p_two' };
    vi.mocked(listTaskSearchRows).mockResolvedValue([]);
    vi.mocked(listAutoTaskSearchRows).mockResolvedValue([second, moved, first]);
    const links = async () => (await conversationTaskLinks('account-a', rows)).get('chat');
    const daily = { ...auto, project_id: 'p_one', title: first.title };
    const weekly = { ...daily, task_id: second.id, title: second.title, header_only: true };
    vi.mocked(activeRunTaskId).mockReturnValue(first.id);
    expect(await links()).toEqual([daily, weekly]);
    vi.mocked(activeRunTaskId).mockReturnValue('');
    expect(await links()).toEqual([{ ...daily, header_only: true }, weekly]);
    vi.mocked(listAutoTaskSearchRows).mockResolvedValue([second, moved]);
    expect(await links()).toEqual([weekly]);
    vi.mocked(listAutoTaskSearchRows).mockResolvedValue([moved]);
    expect(await links()).toEqual([]);
  });
});
