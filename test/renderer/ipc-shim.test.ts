import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function loadShim(
  streamImpl: ((...args: any[]) => { promise: Promise<void>; cancel: () => void }) | undefined,
  invokeImpl: (...args: any[]) => Promise<any> = vi.fn(),
) {
  const loggerWarn = vi.fn();
  const sandbox: any = {
    console,
    URL,
    URLSearchParams,
    ArrayBuffer,
    Uint8Array,
    TextEncoder,
    ReadableStream,
    btoa,
    fetch: vi.fn(),
    createLogger: () => ({ warn: loggerWarn, info() {}, error() {} }),
    window: {
      orkas: {
        invoke: invokeImpl,
        stream: streamImpl,
      },
    },
  };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  const source = readFileSync(resolve(__dirname, '../../src/renderer/modules/ipc-shim.js'), 'utf8');
  vm.runInContext(source, sandbox, { filename: 'ipc-shim.js' });
  return { apiFetch: sandbox.apiFetch as Function, apiLibraryFetch: sandbox.apiLibraryFetch as Function, loggerWarn };
}

describe('ipc-shim streams', () => {
  it('distinguishes an absent stream bridge from a stream whose delivery is uncertain', async () => {
    const { apiFetch } = loadShim(undefined);
    const response = await apiFetch('/api/conversations/c1/send/stream', { method: 'POST' });
    expect(response).toMatchObject({ ok: false, streamNotDispatched: true });
  });

  it('closes renderer-cancelled streams without reporting ipc_stream errors', async () => {
    let rejectStream: (err: Error) => void = () => {};
    const { apiFetch, loggerWarn } = loadShim(() => ({
      promise: new Promise<void>((_resolve, reject) => { rejectStream = reject; }),
      cancel: () => {
        const err = Object.assign(new Error('stream cancelled'), { name: 'AbortError' });
        rejectStream(err);
      },
    }));
    const controller = new AbortController();

    const res = await apiFetch('/api/conversations/c1/events/stream', {
      method: 'POST',
      signal: controller.signal,
    });
    const reader = res.body.getReader();

    controller.abort();

    await expect(reader.read()).resolves.toEqual({ value: undefined, done: true });
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('still reports unexpected stream failures', async () => {
    const boom = new Error('boom');
    const { apiFetch, loggerWarn } = loadShim(() => ({
      promise: Promise.reject(boom),
      cancel: () => {},
    }));

    const res = await apiFetch('/api/conversations/c1/events/stream', { method: 'POST' });
    const reader = res.body.getReader();

    await expect(reader.read()).rejects.toThrow('ipc stream failed');
    expect(loggerWarn).toHaveBeenCalledWith('IPC bridge failure', {
      kind: 'ipc_stream',
      channel: 'groupChat.events',
      error_name: 'Error',
    });
    expect(JSON.stringify(loggerWarn.mock.calls)).not.toContain('boom');
  });
});

describe('ipc-shim invoke results', () => {
  const idleStream = () => ({ promise: Promise.resolve(), cancel: () => {} });

  it('keeps internal developer routes outside public IPC', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const { apiFetch } = loadShim(idleStream, invoke);
    for (const url of ['/api/devtools/reload', '/api/devtools/android-pairing']) {
      expect((await apiFetch(url, { method: 'POST' })).ok).toBe(false);
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it('resolves task previews through the bounded host reference route', async () => {
    const invoke = vi.fn(async () => ({ ok: true, references: [] }));
    const { apiFetch } = loadShim(idleStream, invoke);
    const references = [{ kind: 'todo', task_id: 't_e4fe5478466d', project_id: 'p_one' }];
    await apiFetch('/api/chat/task-references', { method: 'POST', body: JSON.stringify({ references }) });
    expect(invoke).toHaveBeenCalledWith('chatTaskReferences.resolve', { references });
  });

  it('routes compact conversation-turn pages independently from history', async () => {
    const invoke = vi.fn(async () => ({ ok: true, turns: [], total: 0 }));
    const { apiFetch } = loadShim(idleStream, invoke);

    const response = await apiFetch(
      '/api/conversations/c1/turns?limit=15&before=20&project_id=p1',
    );

    expect(response.ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith('conversations.turns', {
      cid: 'c1',
      limit: '15',
      before: '20',
      project_id: 'p1',
    });
  });

  it.each([['begin-edit', 'beginEdit'], ['cancel-edit', 'cancelEdit']])('routes composer %s with the queued task identity', async (path, channel) => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const { apiFetch } = loadShim(idleStream, invoke);
    await apiFetch(`/api/conversations/c1/tasks/${path}`, { method: 'POST', body: JSON.stringify({ task_id: 'q1' }) });
    expect(invoke).toHaveBeenCalledWith(`groupChat.tasks.${channel}`, { cid: 'c1', task_id: 'q1' });
  });

  it('routes queued edits with their original content precondition', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const { apiFetch } = loadShim(idleStream, invoke);
    await apiFetch('/api/conversations/c1/tasks/edit', {
      method: 'POST', body: JSON.stringify({ task_id: 'q1', instruction: 'new\ntext', expected_instruction: 'old' }),
    });
    expect(invoke).toHaveBeenCalledWith('groupChat.tasks.edit', {
      cid: 'c1', task_id: 'q1', instruction: 'new\ntext', expected_instruction: 'old',
    });
  });

  it('routes a task-board Send now action with the queued task identity', async () => {
    const invoke = vi.fn(async () => ({ ok: true, turn_id: 'live-turn' }));
    const { apiFetch } = loadShim(idleStream, invoke);

    const response = await apiFetch('/api/conversations/c1/tasks/send-now', {
      method: 'POST',
      body: JSON.stringify({ task_id: 'queued-task' }),
    });

    expect(response.ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith('groupChat.tasks.sendNow', {
      cid: 'c1',
      task_id: 'queued-task',
    });
  });

  it('does not classify expected business failures as IPC transport errors', async () => {
    const invoke = vi.fn(async () => ({ ok: false, error: 'conversation not found', code: 'E_NOT_FOUND' }));
    const { apiFetch, loggerWarn } = loadShim(idleStream, invoke);

    const response = await apiFetch('/api/conversations/c1/history');

    await expect(response.json()).resolves.toMatchObject({ ok: false, code: 'E_NOT_FOUND' });
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('does not classify upload validation results as IPC transport errors', async () => {
    const invoke = vi.fn(async () => ({ ok: false, error: 'binary too large', code: 'E_TOO_LARGE' }));
    const { apiFetch, loggerWarn } = loadShim(idleStream, invoke);

    const response = await apiFetch('/api/contexts/upload', {
      method: 'POST',
      headers: { 'X-Filename': 'large.bin' },
      body: new Uint8Array([1, 2, 3]),
    });

    await expect(response.json()).resolves.toMatchObject({ ok: false, code: 'E_TOO_LARGE' });
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('still reports rejected bridge invocations', async () => {
    const invoke = vi.fn(async () => { throw new Error('/Users/test/private/bridge.sock disconnected'); });
    const { apiFetch, loggerWarn } = loadShim(idleStream, invoke);

    const response = await apiFetch('/api/conversations/list');

    expect(response.ok).toBe(false);
    await expect(response.json()).resolves.toEqual({ ok: false, error: 'ipc request failed' });
    expect(loggerWarn).toHaveBeenCalledWith('IPC bridge failure', expect.objectContaining({
      kind: 'ipc_invoke',
      channel: 'conversations.list',
      error_name: 'Error',
    }));
    expect(JSON.stringify(loggerWarn.mock.calls)).not.toContain('/Users/test');
  });

  it('collapses repeated bridge failures for the same channel and cause', async () => {
    const invoke = vi.fn(async () => { throw Object.assign(new Error('disconnected'), { code: 'E_PIPE' }); });
    const { apiFetch, loggerWarn } = loadShim(idleStream, invoke);

    await apiFetch('/api/conversations/list');
    await apiFetch('/api/conversations/list');

    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith('IPC bridge failure', {
      kind: 'ipc_invoke',
      channel: 'conversations.list',
      error_name: 'Error',
      error_code: 'E_PIPE',
    });
  });

  it('uses the canonical invoke diagnostic for rejected binary uploads', async () => {
    const invoke = vi.fn(async () => { throw new Error('bridge disconnected'); });
    const { apiFetch, loggerWarn } = loadShim(idleStream, invoke);

    const response = await apiFetch('/api/contexts/upload', {
      method: 'POST',
      headers: { 'X-Filename': 'report.bin' },
      body: new Uint8Array([1, 2, 3]),
    });

    expect(response.ok).toBe(false);
    expect(loggerWarn).toHaveBeenCalledWith('IPC bridge failure', {
      kind: 'ipc_invoke',
      channel: 'contexts.upload',
      error_name: 'Error',
      transport: 'upload',
    });
    expect(loggerWarn).not.toHaveBeenCalledWith('IPC bridge failure', expect.objectContaining({ kind: 'ipc_upload' }));
  });

  it('uploads only the selected typed-array bytes and accepts Fetch Headers casing', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const { apiFetch } = loadShim(idleStream, invoke);
    const backing = new Uint8Array([9, 1, 2, 8]);

    const response = await apiFetch('/api/contexts/upload', {
      method: 'POST',
      headers: new Headers({ 'x-filename': 'report%20final.bin' }),
      body: backing.subarray(1, 3),
    });

    expect(response.ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith('contexts.upload', {
      name: 'report final.bin',
      data: 'AQI=',
    });
  });

  it('rejects malformed filename encoding before invoking Main', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const { apiFetch } = loadShim(idleStream, invoke);

    const response = await apiFetch('/api/contexts/upload', {
      method: 'POST',
      headers: { 'x-filename': '%E0%A4%A' },
      body: new Uint8Array([1]),
    });

    expect(response.ok).toBe(false);
    await expect(response.json()).resolves.toEqual({ ok: false, error: 'invalid filename encoding' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps decoded path ownership outside body updates', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const { apiFetch } = loadShim(idleStream, invoke);

    await apiFetch('/api/agents/agent%20one/update?force=1', {
      method: 'PUT',
      body: JSON.stringify({ agent_id: 'body-owner', name: 'Updated' }),
    });

    expect(invoke).toHaveBeenCalledWith('agents.update', {
      agent_id: 'agent one',
      updates: { agent_id: 'body-owner', name: 'Updated' },
      force: '1',
    });
  });

  it('turns an empty Main result into a stable failed response', async () => {
    const { apiFetch } = loadShim(idleStream, vi.fn(async () => undefined));

    const response = await apiFetch('/api/conversations/list');

    expect(response).toMatchObject({ ok: false, status: 502 });
    await expect(response.json()).resolves.toEqual({ ok: false, error: 'invalid ipc response' });
  });

  it('does not echo unmatched route identifiers to logs or the UI response', async () => {
    const { apiFetch, loggerWarn } = loadShim(idleStream);

    const response = await apiFetch('/api/conversations/private-conversation-id/unknown');
    const body = await response.json();
    const diagnostics = JSON.stringify([loggerWarn.mock.calls, body]);

    expect(response.status).toBe(404);
    expect(body).toEqual({ ok: false, error: 'unknown API route' });
    expect(loggerWarn).toHaveBeenCalledWith('IPC bridge failure', {
      kind: 'ipc_unmatched_route',
      channel: 'unmatched',
      method: 'GET',
    });
    expect(diagnostics).not.toContain('private-conversation-id');
  });
});


describe('scoped Library IPC', () => {
  it('uses relative project paths in the tree and targets project file operations', async () => {
    const invoke = vi.fn(async (channel) => channel === 'projects.files.tree' ? {
      ok: true, tree: [{ name: 'Notes', relPath: 'Notes', path: '/private/project/Notes', type: 'dir', children: [
        { name: 'same.md', relPath: 'Notes/same.md', path: '/private/project/Notes/same.md', type: 'file' },
      ] }],
    } : { ok: true });
    const { apiLibraryFetch } = loadShim(vi.fn(), invoke);
    const result = await (await apiLibraryFetch('p1', '/api/contexts/tree')).json();
    expect(result.tree[0].path).toBe('Notes');
    expect(result.tree[0].children[0].path).toBe('Notes/same.md');
    await apiLibraryFetch('p1', '/api/contexts/rename', {
      method: 'POST', body: JSON.stringify({ src: 'Notes/same.md', dst: 'Notes/renamed.md' }),
    });
    expect(invoke).toHaveBeenLastCalledWith('projects.files.rename', {
      projectId: 'p1', oldName: 'Notes/same.md', name: 'Notes/renamed.md',
    });
    await apiLibraryFetch('p1', '/api/contexts/delete?path=Notes%2Frenamed.md', { method: 'DELETE' });
    expect(invoke).toHaveBeenLastCalledWith('projects.files.delete', { projectId: 'p1', name: 'Notes/renamed.md' });
  });

  it('creates project text with its content and keeps global writes on their existing channel', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const { apiLibraryFetch } = loadShim(vi.fn(), invoke);
    const options = { method: 'POST', body: JSON.stringify({ path: 'notes.md', content: 'Scoped note' }) };
    await apiLibraryFetch('p1', '/api/contexts/write', options);
    expect(invoke).toHaveBeenLastCalledWith('projects.files.upload', {
      projectId: 'p1', name: 'notes.md', data: Buffer.from('Scoped note').toString('base64'),
    });
    await apiLibraryFetch('', '/api/contexts/write', options);
    expect(invoke).toHaveBeenLastCalledWith('contexts.write', { path: 'notes.md', content: 'Scoped note' });
  });

  it('never falls back to the global Library after a project request fails', async () => {
    const invoke = vi.fn(async () => { throw new Error('project unavailable'); });
    const { apiLibraryFetch, loggerWarn } = loadShim(vi.fn(), invoke);
    const result = await (await apiLibraryFetch('p1', '/api/contexts/read?path=same.md')).json();
    expect(result).toMatchObject({ ok: false, error: 'ipc request failed' });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('projects.files.readText', { projectId: 'p1', name: 'same.md' });
    expect(loggerWarn).toHaveBeenCalledOnce();
  });
});
