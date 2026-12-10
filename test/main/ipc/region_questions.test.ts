import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ active: 'owner-a', read: vi.fn(), inspect: vi.fn(), status: vi.fn(), locate: vi.fn(), hasDrafts: vi.fn(), log: vi.fn() }));
vi.mock('../../../src/main/features/users', () => ({ getActiveUserId: () => state.active }));
vi.mock('../../../src/main/logger', () => ({ createLogger: () => ({ info: state.log }) }));
vi.mock('../../../src/main/features/group_chat/region-question-source', () => ({
  loadSourceDraft: state.read, locateSourceRegion: state.locate, readSourcePreview: state.read,
  hasSavedRegionQuestions: state.hasDrafts,
  regionSourceExecutionAllowed: async () => true,
  validateRegionSourceConversation: async () => {},
  regionSourceErrorCode: () => 'source_unavailable',
}));
vi.mock('../../../src/main/features/group_chat/region-question-store', () => ({
  loadBatch: async () => ({ source: { conversationId: 'chat-a' } }),
}));
vi.mock('../../../src/main/features/group_chat/region-question-session', () => ({
  inspectSourceBatchView: state.inspect,
  inspectSourceBatchStatus: state.status,
  sourceSessionState: async () => ({ marks: [], pending: [] }),
}));
import { invokeHandlers } from '../../../src/main/ipc/region_questions';
const context = { userId: 'owner-a', sender: {} as any };
const source = { conversationId: 'chat-a', fileId: 'a'.repeat(64), contentHash: 'b'.repeat(64),
  layoutHash: 'c'.repeat(64), format: 'pdf', rendererVersion: 'layout-1' };
beforeEach(() => { state.active = 'owner-a'; vi.clearAllMocks(); });

it.each(['draft', 'batch', 'batch_status', 'locate'] as const)('does not deliver prior-account private %s data after an account change during the request', async action => {
  const privateValue = { privateCanary: 'old-account-only' };
  const read = async () => { state.active = 'owner-b'; return privateValue; };
  state.read.mockImplementation(read); state.inspect.mockImplementation(read); state.status.mockImplementation(read); state.locate.mockImplementation(read);
  const result = await invokeHandlers['regionQuestions.call']({ action, ...(action === 'draft' ? { source }
    : { cid: 'chat-a', batchId: 'batch-a', regionId: 'region-a' }) }, context);
  expect(result).toEqual({ ok: false, code: 'permission_denied' });
  expect(JSON.stringify(result)).not.toContain('old-account-only');
});

it('delivers an authorized draft normally while the account remains unchanged', async () => {
  state.read.mockResolvedValue({ items: [] });
  const result = await invokeHandlers['regionQuestions.call']({ action: 'draft', source }, context);
  expect(result).toMatchObject({ draft: { items: [] }, executionAllowed: true });
});

it('returns only the availability of saved questions and drops it after an account switch', async () => {
  const payload = { action: 'has_drafts', cid: 'chat-a' };
  state.hasDrafts.mockResolvedValueOnce(true);
  expect(await invokeHandlers['regionQuestions.call'](payload, context)).toEqual({ hasDrafts: true });
  state.hasDrafts.mockImplementationOnce(async () => { state.active = 'owner-b'; return true; });
  expect(await invokeHandlers['regionQuestions.call'](payload, context)).toEqual({ ok: false, code: 'permission_denied' });
});

it('keeps asynchronous native-preview failures inside the closed response boundary and only retries when called again', async () => {
  const payload = { action: 'view_page', source: { ...source, format: 'preview' }, page: 1 };
  state.read.mockRejectedValueOnce(new Error('PRIVATE_DOCUMENT_TEXT'));
  expect(await invokeHandlers['regionQuestions.call'](payload, context)).toEqual({ ok: false, code: 'source_unavailable' });
  expect(state.read).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(state.log.mock.calls)).not.toContain('PRIVATE');
  state.read.mockResolvedValueOnce({ page: { pageHash: 'a'.repeat(64) } });
  expect(await invokeHandlers['regionQuestions.call'](payload, context)).toEqual({ page: { pageHash: 'a'.repeat(64) } });
  expect(state.read).toHaveBeenCalledTimes(2);
});

it.each(['EPERM', 'PRIVATE_DOCUMENT_LOCATOR'])('keeps native failure diagnostics closed: %s', async native => {
  state.read.mockRejectedValue(Object.assign(new Error('PRIVATE_DOCUMENT_TEXT'), { code: native, path: 'PRIVATE_DOCUMENT_PATH' }));
  expect(await invokeHandlers['regionQuestions.call']({ action: 'draft', source }, context)).toEqual({ ok: false, code: 'source_unavailable' });
  expect(state.log.mock.calls).toEqual([['region request unavailable', {
    action: 'draft', code: 'source_unavailable', ...(native === 'EPERM' ? { native_code: 'EPERM' } : {}),
  }]]);
  expect(JSON.stringify(state.log.mock.calls)).not.toContain('PRIVATE');
});

it('routes lightweight history status separately from the full source view', async () => {
  const status = { batch: { items: [{ region: { id: 'region-a', page: 1, hasText: true }, status: 'completed' }] } };
  state.status.mockResolvedValueOnce(status);
  const payload = { action: 'batch_status', cid: 'chat-a', batchId: 'batch-a' };
  expect(await invokeHandlers['regionQuestions.call'](payload, context)).toEqual(status);
  expect(state.status).toHaveBeenCalledTimes(1);
  expect(state.inspect).not.toHaveBeenCalled();
});
