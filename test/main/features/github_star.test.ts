import { describe, it, expect, vi } from 'vitest';
import { GitHubStar, ghEnvironment, ghPaths } from '../../../src/main/features/github_star';

function fixture() {
  const state = { now: 1, login: 'demo', starred: false, version: '2.88.1', code: 0, put: 0 };
  const run = vi.fn(async (_file: string, args: string[]) => {
    if (args[0] === '--version') return { code: 0, stdout: 'gh version ' + state.version + ' (date)' };
    if (args.includes('PUT')) {
      if (!state.put) state.starred = true;
      return { code: state.put, stdout: state.put ? '' : 'HTTP/2.0 204 No Content\r\n' };
    }
    return { code: state.code, stdout: JSON.stringify({ data: {
      viewer: { login: state.login }, repository: { viewerHasStarred: state.starred },
    } }) };
  });
  const service = new GitHubStar(run, () => state.now, async () => '/usr/bin/gh');
  return { state, service, run };
}
describe('Fixed GitHub repository support', () => {
  it('only uses known executable paths and leaves ambient credential overrides out', () => {
    expect(ghPaths('darwin')).toContain('/opt/homebrew/bin/gh');
    expect(ghPaths('win32').some(p => p.endsWith('GitHub CLI\\gh.exe'))).toBe(true);
    const env = ghEnvironment({ GH_TOKEN: 'fake', GITHUB_TOKEN: 'fake', GH_HOST: 'x', GH_CONFIG_DIR: 'x', HOME: '/tmp' });
    expect(env).toMatchObject({ HOME: '/tmp', GH_PROMPT_DISABLED: '1' });
    expect(Object.keys(env)).not.toEqual(expect.arrayContaining(['GH_TOKEN']));
    expect(env.GITHUB_TOKEN ?? env.GH_HOST ?? env.GH_CONFIG_DIR).toBeUndefined();
  });
  it('coalesces reads, expires cached state, and isolates the active owner', async () => {
    const { state, service, run } = fixture();
    const replies = await Promise.all(Array.from({ length: 20 }, () => service.inspect('a')));
    expect(replies.every(r => r.state === 'ready' && r.login === 'demo')).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    await service.inspect('a');
    expect(run).toHaveBeenCalledTimes(2);
    state.starred = true;
    expect((await service.inspect('b')).state).toBe('starred');
    state.now += 301000;
    state.starred = false;
    expect((await service.inspect('b')).state).toBe('ready');
    expect(run.mock.calls.some(([,args]) => args.includes('PUT'))).toBe(false);
  });
  it('falls back for an absent or old CLI, missing login and ambiguous failures', async () => {
    const { state, service, run } = fixture();
    expect((await new GitHubStar(run, Date.now, async () => null).inspect('a')).state).toBe('missing');
    state.version = '2.39.9';
    expect((await service.inspect('a')).state).toBe('unsupported');
    expect(run).toHaveBeenCalledTimes(1);
    state.version = '2.40.0'; state.code = 4;
    expect((await service.inspect('b')).state).toBe('signed_out');
    state.code = 1;
    expect((await service.inspect('c')).state).toBe('unknown');
    state.code = 0; state.login = '';
    expect((await service.inspect('d')).state).toBe('unknown');
  });
  it('requires an offered action, rechecks identity and existing Star before submitting', async () => {
    const { state, service, run } = fixture();
    const apply = () => service.star('a', 'demo', () => true);
    expect(await apply()).toBe('changed');
    await service.inspect('a');
    state.login = 'other';
    expect(await apply()).toBe('changed');
    state.login = 'demo';
    await service.inspect('b'); await service.inspect('a');
    state.starred = true;
    expect(await apply()).toBe('already');
    expect(run.mock.calls.every(([,args]) => !args.includes('PUT'))).toBe(true);
  });
  it('pins one request to github.com and suppresses duplicate clicks', async () => {
    const { service, run } = fixture();
    await service.inspect('a');
    const results = await Promise.all([service.star('a','demo',()=>true),service.star('a','demo',()=>true)]);
    expect(results.sort()).toEqual(['busy','success']);
    expect(run.mock.calls.filter(([,args])=>args.includes('PUT')).map(([,args])=>args)).toEqual([
      ['api','--hostname','github.com','--method','PUT','--include','--silent','/user/starred/Orkas-AI/Orkas'],
    ]);
    expect((await service.inspect('a')).state).toBe('starred');
  });
  it('stops on revocation and never retries a timed out write', async () => {
    const { service, state, run } = fixture();
    await service.inspect('a');
    expect(await service.star('a','demo',()=>false)).toBe('changed');
    state.put = -1;
    expect(await service.star('a','demo',()=>true)).toBe('unknown');
    expect(run.mock.calls.filter(([,args])=>args.includes('PUT'))).toHaveLength(1);
  });
});
