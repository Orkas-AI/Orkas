import { beforeEach, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({
  mode: 'all_files_approval',
  approve: vi.fn(),
  download: vi.fn(),
}));

vi.mock('../../../../src/main/features/permissions', () => ({ getLocalExecMode: () => fixtures.mode }));
vi.mock('../../../../src/main/model/core-agent/bash-permissions', () => ({ requestBashDecision: fixtures.approve }));
vi.mock('../../../../src/main/util/proxy-dispatcher', () => ({
  downloadBinaryWithProxyPolicy: fixtures.download,
  isPublicRemoteIp: () => true,
}));

import { createPublicMetadataRead } from '../../../../src/main/model/core-agent/public-metadata-read';
import { createWebFetchTool } from '../../../../src/core-agent/src/tools/web-fetch';

const read = createPublicMetadataRead({ userId: 'fixture-user', cid: 'fixture-task', agentId: 'fixture-actor' });
const packageVersionUrl = 'https://registry.npmjs.org/react/latest';
const repositoryRefUrl = 'https://api.github.com/repos/example/repo/git/ref/heads/main';

beforeEach(() => {
  fixtures.mode = 'all_files_approval';
  fixtures.approve.mockReset().mockResolvedValue('allow_once');
  fixtures.download.mockReset().mockResolvedValue({ status: 200, body: Buffer.from('{"version":"1.2.3"}') });
});

it.each([packageVersionUrl, repositoryRefUrl])('reads reviewed public metadata without confirmation in Standard: %s', async url => {
  await expect(read(url, { state: {} })).resolves.toMatchObject({ content: expect.stringContaining('"version"'), webSourceUrl: url });
  expect(fixtures.approve).not.toHaveBeenCalled();
  expect(fixtures.download).toHaveBeenCalledWith(url, expect.objectContaining({
    redirect: 'error', credentials: 'omit', retries: 0, isAllowedDirectAddress: expect.any(Function),
  }));
});

it('waits for an exact Cautious target decision and never dispatches a denied request', async () => {
  fixtures.mode = 'workspace_approval';
  let decide!: (result: string) => void;
  fixtures.approve.mockImplementation(() => new Promise(resolve => { decide = resolve; }));
  const pending = read(packageVersionUrl, { state: {} });
  expect(fixtures.approve).toHaveBeenCalledWith(expect.objectContaining({
    taskTarget: packageVersionUrl, uid: 'fixture-user', cid: 'fixture-task', reasons: ['network_egress'],
  }));
  expect(fixtures.download).not.toHaveBeenCalled();
  decide('deny');
  await expect(pending).resolves.toMatchObject({ isError: true, content: expect.stringContaining('E_WEB_FETCH_PERMISSION_DENIED') });
  expect(fixtures.download).not.toHaveBeenCalled();
});

it('preserves the web_fetch result window and cached reads after Cautious approval', async () => {
  fixtures.mode = 'workspace_approval';
  const tool = createWebFetchTool(read);
  const ctx = { state: {} };
  const first = await tool.execute({ url: packageVersionUrl, maxChars: 5 }, ctx);
  expect(first.content).toContain('"offset": 5');
  const next = await tool.execute({ url: packageVersionUrl, offset: 5 }, ctx);
  expect(next.content).toContain(JSON.stringify({ version: '1.2.3' }, null, 2).slice(5));
  expect(fixtures.approve).toHaveBeenCalledTimes(1);
  expect(fixtures.download).toHaveBeenCalledTimes(1);
});

it.each([
  'http://registry.npmjs.org/react/latest',
  'https://registry.npmjs.org:444/react/latest',
  'https://registry.npmjs.org/react/latest?include=local',
  'https://user:secret@registry.npmjs.org/react/latest',
  'https://example.invalid/react/latest',
  'https://api.github.com/repos/example/repo/issues',
])('leaves other Web fetches on their existing path: %s', url => {
  expect(read(url, { state: {} })).toBeUndefined();
  expect(fixtures.approve).not.toHaveBeenCalled();
  expect(fixtures.download).not.toHaveBeenCalled();
});

it('returns failure through the managed path with no browser or generic fetch retry', async () => {
  const directFetch = vi.spyOn(globalThis, 'fetch');
  fixtures.download.mockRejectedValue(new Error('redirect was rejected'));
  try {
    const tool = createWebFetchTool(read);
    await expect(tool.execute({ url: repositoryRefUrl }, { state: {} })).resolves.toMatchObject({ isError: true });
    expect(fixtures.download).toHaveBeenCalledTimes(1);
    expect(directFetch).not.toHaveBeenCalled();
  } finally {
    directFetch.mockRestore();
  }
});
