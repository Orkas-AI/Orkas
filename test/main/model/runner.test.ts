import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { expectTestLog } from '../../helpers/test-log-analysis';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { captureMainLogWorkers } from '../../helpers/capture-main-log-workers';

import type { AgentSummary } from '../../../src/main/features/agents';
import { TOOL_CATALOG_REVISION } from '../../../src/main/model/core-agent/tool-catalog-revision';

// runner.ts dynamically imports core-agent when building a real runner, but
// the auth gate fires BEFORE that import — so these tests can exercise the
// missing-credential path without core-agent being resolvable/installed.

let tmpDir: string;
let prevWs: string | undefined;
let prevAnthropicKey: string | undefined;
let prevToolLoadingMode: string | undefined;
let closeLogWorkers: () => Promise<void>;

const CONTENT_WRITER_AGENT_ID = '173d4235a431';
const CITATION_VERIFY_AGENT_IDS = [
  '78900d8758bc',
  '5dd962efb425',
  '17c0a2e95df3',
  '7083ff63b398',
] as const;
const OFFICE_WORKER_AGENT_ID = 'a19101ba698a';
const IMAGE_STUDIO_AGENT_ID = '814b61b027f0';
const VIDEO_STUDIO_AGENT_ID = '79df9cc89f5f';
const RUNNER_TEST_UID = 'runner-test';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-runner-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
  prevToolLoadingMode = process.env.ORKAS_TOOL_LOADING_MODE;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  delete process.env.ANTHROPIC_API_KEY;
  vi.resetModules();
  closeLogWorkers = await captureMainLogWorkers();
  // Missing-model cases must reach the account's empty store, not fail earlier
  // because no account was activated in this isolated main-process fixture.
  const users = await import('../../../src/main/features/users');
  users.activateUser(RUNNER_TEST_UID);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.doUnmock('../../../src/main/features/auth');
  await (await import('../../../src/main/features/search/indexer')).flushAll();
  await closeLogWorkers();
  vi.doUnmock('@earendil-works/pi-ai/oauth');
  vi.doUnmock('#core-agent');
  vi.doUnmock('../../../src/main/model/core-agent/video-studio-tool');
  vi.doUnmock('../../../src/main/model/core-agent/image-studio-tool');
  vi.doUnmock('../../../src/main/model/core-agent/connector-meta-tools');
  vi.doUnmock('../../../src/main/features/project_library_indexer');
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
  if (prevToolLoadingMode === undefined) delete process.env.ORKAS_TOOL_LOADING_MODE;
  else process.env.ORKAS_TOOL_LOADING_MODE = prevToolLoadingMode;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadRunner() {
  return import('../../../src/main/model/core-agent/runner');
}

function mockOAuthRefreshFailure(providerId: string, providerName: string): void {
  vi.doMock('@earendil-works/pi-ai/oauth', () => {
    const registry = new Map<string, any>();
    registry.set(providerId, {
      id: providerId,
      name: providerName,
      usesCallbackServer: true,
      login: vi.fn(),
      refreshToken: vi.fn(async () => {
        throw new Error('refresh grant expired');
      }),
      getApiKey: (credentials: any) => credentials.access,
    });
    return {
      getOAuthProvider: (id: string) => registry.get(id),
      getOAuthProviders: () => Array.from(registry.values()),
      registerOAuthProvider: (provider: any) => {
        registry.set(provider.id, provider);
      },
    };
  });
}

async function writeExpiredOAuthEntry({
  providerId,
  model,
  uid,
}: {
  providerId: string;
  model: string;
  uid: string;
}): Promise<void> {
  const paths = await import('../../../src/main/paths');
  const localSecrets = await import('../../../src/main/util/local-secret-store');
  const file = paths.userAuthProfilesFile(uid);
  const ctx = { namespace: 'auth.profiles', ownerId: uid, recordId: 'auth-profiles.json' };
  const profileId = `${providerId}:default`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, localSecrets.encryptLocalSecret(ctx, JSON.stringify({
    version: 4,
    profiles: {
      [profileId]: {
        type: 'oauth',
        provider: providerId,
        label: 'default',
        access: 'expired-access-token',
        refresh: 'expired-refresh-token',
        expires: Date.now() - 1000,
        createdAt: 1,
        lastUsed: 0,
        accountId: 'acct-test',
      },
    },
    entries: [{
      entryId: `entry-${providerId}`,
      provider: providerId,
      model,
      profileId,
      createdAt: 1,
      lastUsed: 0,
    }],
    searchProfiles: [],
    imageProfiles: [],
    videoProfiles: [],
    ttsProfiles: [],
  })), 'utf8');
}

it('uses the replacement API key immediately even when an old request is rejected late', async () => {
  const uid = 'runner-replaced-key';
  const users = await import('../../../src/main/features/users');
  users.activateUser(uid);
  const auth = await import('../../../src/main/features/auth');
  const { getCooldown } = await import('../../../src/main/model/core-agent/profile-cooldown');
  const save = (key: string) => auth.addApiKeyEntry('openai', 'gpt-5.6-sol', key, 'fixture');
  const { profileId } = await save('fixture-old');
  const attempts: string[] = [];
  const createPiProvider = ({ apiKey }: { apiKey: string }) => ({
    id: 'openai', name: 'OpenAI',
    async *stream() {
      attempts.push(apiKey === 'fixture-new' ? 'new' : 'old');
      if (apiKey !== 'fixture-new') {
        if (attempts.length === 2) await save('fixture-new');
        throw Object.assign(new Error('Invalid key'), { status: 401 });
      }
      yield { type: 'text_delta', text: 'served' };
      yield { type: 'message_end', model: 'gpt-5.6-sol', stopReason: 'end_turn' };
    },
  });
  vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
  const { buildRunner } = await loadRunner();
  const run = async (retryLocalCooldown = false) => {
    const built = await buildRunner({ sessionId: 'gconv-key-change', userId: uid, retryLocalCooldown });
    const provider = (built.runner as any).providers.get('openai');
    let text = '';
    for await (const event of provider.stream({ model: built.modelId,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] })) {
      if (event.type === 'text_delta') text += event.text;
    }
    return text;
  };
  await expect(run()).rejects.toMatchObject({ code: 'PROVIDER_AUTH_EXHAUSTED' });
  expect(getCooldown(profileId)?.kind).toBe('auth');
  await expect(run(true)).rejects.toMatchObject({ code: 'PROVIDER_AUTH_EXHAUSTED' });
  expect(getCooldown(profileId)).toBeUndefined();
  expect(await run()).toBe('served');
  expect(attempts).toEqual(['old', 'old', 'new']);
});

it('checks the final narration in a separate tool-free request on the selected task model', async () => {
  const complete = vi.fn().mockResolvedValue({
    content: [{ type: 'text', text: '{"issues":[]}' }], stopReason: 'end_turn',
    usage: { inputTokens: 120, outputTokens: 6 },
  });
  const createPiProvider = vi.fn(({ provider }: any) => ({ id: provider, name: 'review fixture',
    complete, async *stream() {}, validateAuth: async () => true }));
  vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
  const auth = await import('../../../src/main/features/auth');
  const profile = await auth.addApiKey('anthropic', 'review-fixture-never-sent', 'Review fixture');
  await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-5', profileId: profile.profileId });
  const { userMarketplaceAgentDir } = await import('../../../src/main/paths');
  const installDir = userMarketplaceAgentDir(RUNNER_TEST_UID, VIDEO_STUDIO_AGENT_ID);
  fs.mkdirSync(installDir, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../../../resources/builtin/marketplace/agents', VIDEO_STUDIO_AGENT_ID, 'agent.json'),
    path.join(installDir, 'agent.json'));
  const { buildRunner } = await loadRunner();
  const usage = vi.fn();
  const built = await buildRunner({ sessionId: `gmember-review-${VIDEO_STUDIO_AGENT_ID}`, userId: RUNNER_TEST_UID,
    cid: 'review-cid', turnId: 'review-turn', agentId: VIDEO_STUDIO_AGENT_ID, toolList: ['media.video'],
    userMessage: 'Private planning history', systemPrompt: 'Planning assumptions', onRequestUsage: usage });
  const tool = (built.runner as any).tools.get('video_studio');
  const script = 'The trial is pending.';
  const source_text = 'No decision was made.';
  const result = await tool.execute({ op: 'speech.review', script, source_text }, { workingDir: tmpDir, state: {} });
  expect(JSON.parse(result.content)).toMatchObject({ advisory: true, issues: [] });
  expect(complete).toHaveBeenCalledTimes(1);
  const request = complete.mock.calls[0][0];
  expect(request).toMatchObject({ model: 'claude-opus-5', tools: [] });
  expect(request.messages).toHaveLength(1);
  const payload = JSON.stringify(request.messages);
  expect(payload).toContain(script);
  expect(payload).toContain(source_text);
  expect(payload.indexOf(source_text)).toBeLessThan(payload.indexOf(script));
  expect(payload + request.systemPrompt).not.toMatch(/Private planning history|Planning assumptions/);
  expect(usage).toHaveBeenCalledTimes(1);
});

describe('runner › host execution primitives', () => {
  it('uses local execution and preserves tool result spooling', async () => {
    const auth = await import('../../../src/main/features/auth');
    const key = await auth.addApiKey('anthropic', 'synthetic-no-network-key', 'Fixture');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: key.profileId });
    const { buildRunner } = await loadRunner();

    const desktop = await buildRunner({ userId: RUNNER_TEST_UID, sessionId: 'gmember-host-exec-desktop' });
    const desktopState = (desktop.runner as any).toolContextState as Record<string, unknown>;
    expect(desktopState.commandExecutorFactory).toBeUndefined();
    expect(desktopState.processLauncher).toBeUndefined();
    expect(typeof desktopState.toolResultSpoolDir).toBe('string');
  }, process.platform === 'win32' ? 45_000 : 15_000); // Includes a cold import of the production tool catalog.
});

describe('runner › buildRunner auth gate', () => {
  it('connects a created project to the host shortcut observer', async () => {
    const auth = await import('../../../src/main/features/auth');
    const key = await auth.addApiKey('anthropic', 'synthetic-no-network-key', 'Fixture');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: key.profileId });
    const chats = await import('../../../src/main/features/chats');
    const cid = (await chats.createConversation(RUNNER_TEST_UID, {})).conversation_id;
    const state = await import('../../../src/main/features/group_chat/state');
    const onProjectCreated = vi.fn();
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ userId: RUNNER_TEST_UID, cid,
      sessionId: state.buildGconvSessionId(cid), onProjectCreated });
    const executor = (built.runner as any).tools.get('project_setup');
    const receipt = JSON.parse((await executor.execute({ action: 'create', name: 'Launch shortcut' }, { state: {} })).content);
    expect(receipt.ok).toBe(true);
    expect(onProjectCreated.mock.calls).toEqual([[receipt.project_id]]);
    expect((await (await import('../../../src/main/features/projects')).getProject(RUNNER_TEST_UID, receipt.project_id))?.name)
      .toBe('Launch shortcut');
  }, 15_000);

  it('retains the explicit user across active-account switches before deferred native/custom construction', async () => {
    const createPiProvider = vi.fn(({ provider }: any) => ({ id: provider, name: 'Scope fixture',
      complete: async () => ({ content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' }),
      async *stream() {}, validateAuth: async () => true }));
    vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
    const auth = await import('../../../src/main/features/auth');
    const users = await import('../../../src/main/features/users');
    const choices = ['openai', 'custom'].map(provider => ({ provider, model: provider === 'openai' ? 'gpt-6.1-sol' : 'fixture',
      entryId: provider, profileId: provider, apiKey: 'shared-fixture-key',
      ...(provider === 'custom' ? { customConfig: { protocol: 'responses' as const,
        baseUrl: 'https://fixture.invalid/v1', contextWindow: 128000, maxTokens: 1024 } } : {}) }));
    const pick = vi.spyOn(auth, 'pickChatEntryGroup');
    const { buildRunner } = await loadRunner();
    const keys: string[][] = [];
    for (const uid of ['scope-user-a', 'scope-user-a', 'scope-user-b']) {
      users.activateUser(uid);
      const row: string[] = [];
      for (const choice of choices) {
        users.activateUser(uid);
        pick.mockResolvedValue([choice]);
        const built = await buildRunner({ sessionId: `gconv-scope-${keys.length}-${choice.provider}`, userId: uid });
        users.activateUser('different-active-account');
        await (built.runner as any).providers.get(choice.provider).complete({ model: choice.model,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] });
        const config = createPiProvider.mock.calls.at(-1)![0];
        expect(config.userCacheKey).toMatch(/^[a-f0-9]{64}$/);
        expect(config.userCacheKey).not.toContain(uid);
        row.push(config.userCacheKey);
      }
      expect(row[0]).toBe(row[1]);
      keys.push(row);
    }
    expect(keys[0]).toEqual(keys[1]);
    expect(keys[0][0]).not.toBe(keys[2][0]);
  });


  it('forwards the caller failure observer through its real rotating provider without adding model metadata', async () => {
    const failure = { code: 'rate_limit_error', phase: 'after_response', elapsedMs: 12,
      httpStatus: 429, aborted: false, source: 'http', lastEvent: 'none', requestSequence: 1 };
    const createPiProvider = vi.fn(() => ({
      id: 'custom', name: 'Diagnostic fixture',
      async *stream(params: any) {
        params.onRequestFailure?.(failure);
        yield { type: 'text_delta' as const, text: 'ok' };
        yield { type: 'message_end' as const, model: 'fixture-alias', stopReason: 'end_turn' as const };
      },
      complete: vi.fn(), validateAuth: vi.fn(),
    }));
    vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
    const uid = 'runner-local-diagnostic';
    (await import('../../../src/main/features/users')).activateUser(uid);
    const auth = await import('../../../src/main/features/auth');
    await auth.addCustomModelEntry({ protocol: 'anthropic', baseUrl: 'https://gateway.example.test', model: 'fixture-alias',
      apiKey: 'synthetic-diagnostic-key', contextWindow: 200000, maxTokens: 8192 });
    const onRequestFailure = vi.fn();
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gconv-local-diagnostic', userId: uid, onRequestFailure });
    const provider = (built.runner as any).providers.get('custom');
    for await (const _ of provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) { }
    expect(onRequestFailure).toHaveBeenCalledExactlyOnceWith(failure);
    expect(built.resolvedSystemPrompt).not.toContain('rate_limit_error');
  });

  it.each([true, false])('preserves only the first skipped model unless retrying a cooldown probe (%s)', async probe => {
    const calls: any[] = [];
    const createPiProvider = vi.fn(() => ({
      id: 'custom', name: 'Serving model',
      async *stream(input: any) {
        calls.push(input);
        yield { type: 'text_delta', text: 'done' };
        yield { type: 'message_end', model: 'serving', stopReason: 'end_turn' };
      },
      complete: vi.fn(), validateAuth: vi.fn(),
    }));
    vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
    const auth = await import('../../../src/main/features/auth');
    const pick = vi.spyOn(auth, 'pickChatEntryGroup').mockImplementation(async options => {
      options?.onSkippedAhead?.({ provider: 'openai', model: 'original', reason: 'rate_limit' });
      options?.onSkippedAhead?.({ provider: 'openai', model: 'secondary', reason: 'auth' });
      return [{
        entryId: 'switch-fixture', profileId: 'switch-fixture', provider: 'custom',
        model: 'serving', apiKey: 'synthetic-secret',
        ...(probe ? { cooldownProbe: true as const } : {}),
        customConfig: { protocol: 'openai' as const, baseUrl: 'https://switch.invalid/v1', contextWindow: 64000, maxTokens: 1024 },
      }];
    });
    try {
      const { buildRunner } = await loadRunner();
      const built = await buildRunner({ sessionId: 'gconv-switch-wiring', userId: RUNNER_TEST_UID });
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'Inspect' }] }];
      for await (const _ of (built.runner as any).providers.get('custom').stream({
        model: 'serving', messages, requestMetadata: { outputLimitSource: 'model_default' },
      })) { }
      expect(calls).toHaveLength(1);
      const outgoing = JSON.stringify(calls[0].messages);
      if (probe) expect(outgoing).not.toContain('<model-switch');
      else {
        expect(outgoing).toContain('<model-switch');
        expect(outgoing).toContain('original (OpenAI)');
        expect(outgoing).toContain('limiting requests shortly before');
        expect(outgoing).not.toContain('secondary');
      }
      expect(outgoing).not.toContain('synthetic-secret');
      expect(messages).toHaveLength(1);
    } finally { pick.mockRestore(); }
  });

  it('uses configured candidate windows to skip an oversized prompt before constructing the provider', async () => {
    const calls: any[] = [];
    const createPiProvider = vi.fn(({ customModel }: any) => ({
      id: 'custom', name: 'Capacity fixture',
      async *stream(params: any) { calls.push(params); yield { type: 'text_delta', text: 'done' };
        yield { type: 'message_end', model: customModel.id, stopReason: 'end_turn' }; },
      complete: vi.fn(), validateAuth: vi.fn(),
    }));
    vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
    const auth = await import('../../../src/main/features/auth');
    const entries = [32000, 64000].map((contextWindow, index) => ({
      entryId: `capacity-${index}`, profileId: `capacity-${index}`, provider: 'custom',
      model: `capacity-${index}`, apiKey: 'synthetic',
      customConfig: { protocol: 'openai' as const, baseUrl: 'https://capacity-fixture.invalid/v1', contextWindow, maxTokens: 1024 },
    }));
    const pick = vi.spyOn(auth, 'pickChatEntryGroup').mockResolvedValue(entries);
    try {
      const { buildRunner } = await loadRunner();
      const built = await buildRunner({ sessionId: 'gconv-capacity-wiring', userId: RUNNER_TEST_UID });
      const provider = (built.runner as any).providers.get('custom');
      const systemPrompt = '汉'.repeat(20000);
      for await (const _ of provider.stream({ model: entries[0].model, systemPrompt,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Complete the task' }] }] })) { }
      expect(createPiProvider).toHaveBeenCalledTimes(1);
      expect(createPiProvider).toHaveBeenCalledWith(expect.objectContaining({ customModel:
        expect.objectContaining({ id: entries[1].model, contextWindow: 64000 }) }));
      expect(calls[0].systemPrompt).toBe(systemPrompt);
      expect(calls[0].requestMetadata.contextBudgetDiagnostics).toMatchObject({ budget_context_window: 64000, output_reservation: 1024 });
    } finally { pick.mockRestore(); }
  });

  it('prices a same-name gateway fallback with its own limits instead of the first catalog row', async () => {
    const createPiProvider = vi.fn(({ customModel }: any) => ({
      id: 'custom', name: 'Capacity fixture',
      async *stream() {
        if (customModel.contextWindow === 272000) throw Object.assign(new Error('Synthetic throttle'), { status: 429 });
        yield { type: 'text_delta', text: 'done' };
        yield { type: 'message_end', model: customModel.id, stopReason: 'end_turn' };
      }, complete: vi.fn(), validateAuth: vi.fn(),
    }));
    vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
    const auth = await import('../../../src/main/features/auth');
    const entries = [272000, 131072].map((contextWindow, index) => ({
      entryId: `capacity-${index}`, profileId: `capacity-${index}`, provider: 'custom',
      model: 'shared-model', apiKey: 'synthetic',
      customConfig: { protocol: 'openai' as const, baseUrl: `https://capacity-${index}.invalid/v1`,
        contextWindow, maxTokens: index === 0 ? 32000 : 32768 },
    }));
    const pick = vi.spyOn(auth, 'pickChatEntryGroup').mockResolvedValue(entries);
    try {
      const { buildRunner } = await loadRunner();
      const built = await buildRunner({ sessionId: 'gconv-same-name-capacity', userId: RUNNER_TEST_UID });
      const runner = built.runner as any;
      const provider = runner.providers.get('custom');
      for await (const _ of provider.stream({ model: 'shared-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Complete the task' }] }] })) { }
      const nextBudget = provider.contextBudget?.() ?? runner.config.models.catalog[provider.contextBudgetModel()];
      expect(nextBudget).toMatchObject({ contextWindow: 131072, maxOutputTokens: 32768 });
      expect(createPiProvider).toHaveBeenCalledTimes(2);
    } finally { pick.mockRestore(); }
  });

  it.each(['the same running task', 'another configured endpoint'] as const)(
    'applies an upstream context rejection to %s using that configuration’s window',
    async scenario => {
      const model = 'context-recovery-fixture';
      const sent: Array<{ endpoint: string; window: number; admission?: number }> = [];
      vi.doMock('#core-agent', async () => {
        const core = await vi.importActual<typeof import('#core-agent')>('#core-agent');
        return { ...core, createPiProvider: vi.fn(({ customModel }: any) => ({
          id: 'custom', name: 'Capacity fixture',
          async *stream(params: any) {
            sent.push({ endpoint: customModel.baseUrl, window: customModel.contextWindow,
              admission: params.requestMetadata?.contextBudgetDiagnostics?.budget_context_window });
            if (sent.length === 1) throw new core.ContextOverflowError('Upstream rejected the prompt');
            yield { type: 'text_delta', text: 'done' };
            yield { type: 'message_end', model, stopReason: 'end_turn' };
          },
          complete: vi.fn(), validateAuth: vi.fn(),
        })) };
      });
      const { primeCustomModelWindows, _resetCustomModelWindowsForTest } =
        await import('../../../src/main/model/core-agent/custom-model-window');
      primeCustomModelWindows({ listPiProviders: () => ['fixture'],
        listPiModels: () => [{ id: model, contextWindow: 1_000_000 }] });
      const entries = ['primary', 'other'].map(id => ({
        entryId: id, profileId: id, cooldownId: id, provider: 'custom', model, apiKey: 'fixture',
        customConfig: { protocol: 'openai' as const, baseUrl: `https://${id}.invalid/v1`,
          contextWindow: 131_072, maxTokens: 16_384 },
      }));
      const auth = await import('../../../src/main/features/auth');
      const pick = vi.spyOn(auth, 'pickChatEntryGroup').mockResolvedValue([entries[0]]);
      const { buildRunner } = await loadRunner();
      const getProvider = async (sessionId: string) => {
        const { runner } = await buildRunner({ sessionId, userId: RUNNER_TEST_UID });
        return (runner as unknown as { providers: import('#core-agent').ProviderRegistry }).providers.get('custom')!;
      };
      const short = { model, messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Continue' }] }] };
      const long = { ...short, systemPrompt: '汉'.repeat(145_000) };
      const drain = async (stream: AsyncIterable<unknown>) => { for await (const _ of stream) { } };
      try {
        const first = await getProvider('gconv-window-recovery');
        await expect(drain(first.stream(long))).rejects.toMatchObject({ name: 'ContextOverflowError' });
        expect(sent).toEqual([{ endpoint: entries[0].customConfig.baseUrl, window: 1_000_000, admission: 1_000_000 }]);

        if (scenario === 'the same running task') {
          expect(first.contextBudget?.()?.contextWindow).toBe(131_072);
          await expect(drain(first.stream(long))).rejects.toMatchObject({ admissionChecked: true });
          expect(sent).toHaveLength(1);
          await drain(first.stream(short));
          expect(sent[1]).toEqual({ endpoint: entries[0].customConfig.baseUrl, window: 131_072, admission: 131_072 });
        } else {
          pick.mockResolvedValue([entries[1]]);
          const other = await getProvider('gconv-other-window');
          expect(other.contextBudget?.()?.contextWindow).toBe(1_000_000);
          await drain(other.stream(long));
          expect(sent[1]).toEqual({ endpoint: entries[1].customConfig.baseUrl, window: 1_000_000, admission: 1_000_000 });
          pick.mockResolvedValue([entries[0]]);
          const reopened = await getProvider('gconv-reopened-window');
          expect(reopened.contextBudget?.()?.contextWindow).toBe(131_072);
        }
      } finally { pick.mockRestore(); _resetCustomModelWindowsForTest(); }
    },
  );

  it('propagates custom Anthropic metadata to the runner provider without catalog lookup', async () => {
    const createPiProvider = vi.fn(({ customModel }: any) => ({
      id: 'custom', name: 'Protocol fixture',
      async *stream() { yield { type: 'text_delta' as const, text: 'ok' }; yield { type: 'message_end' as const, model: customModel.id, stopReason: 'end_turn' as const }; },
      complete: vi.fn(), validateAuth: vi.fn(),
    }));
    vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
    const uid = 'review-custom-anthropic';
    const users = await import('../../../src/main/features/users'); users.activateUser(uid);
    const auth = await import('../../../src/main/features/auth');
    await auth.addCustomModelEntry({ protocol: 'anthropic', baseUrl: 'https://gateway.example.test', model: 'claude-gateway-alias', apiKey: 'synthetic-runner-review', contextWindow: 200000, maxTokens: 8192 });
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gconv-review-custom-anthropic', userId: uid });
    const provider = (built.runner as any).providers.get('custom');
    for await (const _ of provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) { }
    expect(createPiProvider).toHaveBeenCalledWith(expect.objectContaining({ provider: 'custom', customModel: expect.objectContaining({ api: 'anthropic-messages', contextWindow: 200000, maxTokens: 8192 }) }));
  });


  it('keeps BYO provider windows aligned with the public catalog across a remote refresh', async ({ signal }) => {
    const createPiProvider = vi.fn(({ customModel }: any) => ({
      id: 'anthropic', name: 'Anthropic',
      async *stream() {
        yield { type: 'text_delta' as const, text: 'ok' };
        yield { type: 'message_end' as const, model: customModel.id, stopReason: 'end_turn' as const };
      },
      complete: vi.fn(), validateAuth: vi.fn(),
    }));
    vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
    const uid = 'runner-public-windows';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    const { clientConfig } = await import('../../../src/main/features/client_config');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', 'fixture-key', 'Fixture');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-5', profileId: profile.profileId });
    const apply = (window: number) => clientConfig.applyServerPayload({ immediate: { model_catalog: { providers: {
      anthropic: [{ id: 'claude-opus-5', contextWindow: window, maxTokens: 32_000 }],
    } } }, restart: {} }, 'public-window-fixture');
    apply(272_000);
    const { buildRunner } = await loadRunner();
    signal.throwIfAborted();
    const first = await buildRunner({ sessionId: 'gconv-public-window', userId: uid });
    expect((first.runner as any).config.models.catalog).toMatchObject({
      'claude-opus-5': { contextWindow: 272_000, maxOutputTokens: 32_000 },
    });
    apply(192_000);
    const next = await buildRunner({ sessionId: 'gconv-public-window', userId: uid });
    expect((next.runner as any).config.models.catalog).toMatchObject({
      'claude-opus-5': { contextWindow: 192_000, maxOutputTokens: 32_000 },
    });
  });

  it('throws a clear "no model configured" error when no entries exist and no env fallback', async () => {
    // The isolated active account has no saved profiles, so pickChatEntry
    // returns null. ANTHROPIC_API_KEY is cleared in beforeEach.
    const { buildRunner } = await loadRunner();
    await expect(buildRunner({ sessionId: 'u1-gconv-x' })).rejects.toThrow(
      /No model configured/,
    );
  });

  it('does not report an unreadable model configuration as absent or start a model request', async () => {
    const auth = await import('../../../src/main/features/auth');
    const profile = await auth.addApiKey('anthropic', 'synthetic-recovery-key');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-5', profileId: profile.profileId });
    const paths = await import('../../../src/main/paths');
    const file = paths.userAuthProfilesFile(RUNNER_TEST_UID);
    const original = fs.readFileSync(file, 'utf8');
    const corrupt = 'invalid-config-fixture';
    fs.writeFileSync(file, corrupt, 'utf8');
    const { buildRunner } = await loadRunner();
    await expect(buildRunner({ sessionId: 'gconv-read-recovery', userId: RUNNER_TEST_UID }))
      .rejects.toMatchObject({ code: 'MODEL_CONFIG_READ_FAILED',
        message: 'Unable to read model configuration right now. Please try again.' });
    expect(fs.readFileSync(file, 'utf8')).toBe(corrupt);
    fs.writeFileSync(file, original, 'utf8');
    await expect(buildRunner({ sessionId: 'gconv-read-recovery', userId: RUNNER_TEST_UID })).resolves.toBeDefined();
  });

  it('includes a hint pointing the user to the settings page', async () => {
    const { buildRunner } = await loadRunner();
    await expect(buildRunner({ sessionId: 'u1-gconv-x' })).rejects.toThrow(
      /API key.*Settings|Settings.*API key/i,
    );
  });

  it('requires a configured candidate for image understanding even when a development key exists', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-placeholder';
    const { buildRunner } = await loadRunner();
    await expect(buildRunner({ sessionId: 'extract-img-empty-list', requireImageInput: true }))
      .rejects.toThrow(/credential is not currently usable/);
  });

  it('skips the auth gate when ANTHROPIC_API_KEY is set (dev fallback)', async () => {
    // With the env var set, the gate passes through to core-agent init.
    // We only need to verify the gate's error is NOT raised — any later
    // failure (e.g. core-agent module resolution, session file IO) means
    // the gate already let this request through.
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-placeholder';
    const { buildRunner } = await loadRunner();
    let err: unknown;
    try {
      await buildRunner({ sessionId: 'u1-gconv-x' });
    } catch (e) {
      err = e;
    }
    // Either it succeeded (unlikely in unit test) or failed for a reason
    // OTHER than the auth gate.
    if (err) expect((err as Error).message).not.toMatch(/No model configured/);
  });

  it('throws the "no model configured" error when auth-profiles.json has empty entries', async () => {
    // Simulate a user who opened settings, saved nothing, ended up with an
    // empty profiles file — pickChatEntry still returns null.
    const paths = await import('../../../src/main/paths');
    const profileFile = paths.userAuthProfilesFile(RUNNER_TEST_UID);
    fs.mkdirSync(path.dirname(profileFile), { recursive: true });
    fs.writeFileSync(
      profileFile,
      JSON.stringify({ profiles: {}, entries: [] }),
    );
    const { buildRunner } = await loadRunner();
    await expect(buildRunner({ sessionId: 'u1-gconv-x' })).rejects.toThrow(
      /No model configured/,
    );
  });

  it('reports a temporary model pause without a retry countdown when the only configured entry has credential cooldown', async () => {
    const users = await import('../../../src/main/features/users');
    users.activateUser('runnercooldown');
    const i18n = await import('../../../src/main/i18n');
    i18n.setCurrentLang('en');
    const auth = await import('../../../src/main/features/auth');
    const cooldown = await import('../../../src/main/model/core-agent/profile-cooldown');

    const profile = await auth.addApiKey('anthropic', 'k-cooldown-xxxxxxxx');
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      profileId: profile.profileId,
    });
    cooldown.markCooldown(profile.profileId, 'auth', 'invalid key', 30_000);

    const { buildRunner } = await loadRunner();
    let message = '';
    try {
      await buildRunner({ sessionId: 'u1-gconv-x' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/model credential is not usable/i);
    expect(message).not.toMatch(/30s|30 seconds|seconds?/i);
  });

  it('reports a temporary model pause when no fresh provider request was sent', async () => {
    const users = await import('../../../src/main/features/users');
    users.activateUser('runnerbalance');
    const i18n = await import('../../../src/main/i18n');
    i18n.setCurrentLang('zh');
    const auth = await import('../../../src/main/features/auth');
    const cooldown = await import('../../../src/main/model/core-agent/profile-cooldown');

    const profile = await auth.addApiKey('anthropic', 'k-balance-xxxxxxxx');
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      profileId: profile.profileId,
    });
    cooldown.markCooldown(profile.profileId, 'balance', '402 积分不足', 30_000);

    const { buildRunner } = await loadRunner();
    let message = '';
    try {
      await buildRunner({ sessionId: 'u1-gconv-x' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe(i18n.t('errors.model_temporarily_unavailable'));
    expect(message).not.toContain('402');
    expect(message).not.toMatch(/\d+\s*秒/);
  });

  it.each(['rate_limit', 'auth', 'permission', 'balance', 'unavailable'] as const)(
    'preserves the %s cause when a configured model is blocked before dispatch', async (kind) => {
      // The preflight block is asserted as the single error event below.
      expectTestLog({ level: 'error', source: 'model', message: /^model turn stream error \{/ });
      const createPiProvider = vi.fn();
      vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
      const users = await import('../../../src/main/features/users');
      users.activateUser('preflight-cause');
      const auth = await import('../../../src/main/features/auth');
      const cooldown = await import('../../../src/main/model/core-agent/profile-cooldown');
      const profile = await auth.addApiKey('anthropic', 'fixture-preflight-key');
      await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
      if (kind === 'unavailable') cooldown.markCooldown(profile.profileId, kind, 'HTTP 503', 30_000, 503);
      else cooldown.markCooldown(profile.profileId, kind, 'fixture', 30_000);
      const expectedCode = kind === 'unavailable' ? 'provider_http_503' : `provider_${kind}`;

      const { streamChatWithModel } = await import('../../../src/main/model/core-agent/client');
      const events = [];
      for await (const event of streamChatWithModel({
        userId: 'preflight-cause', sessionId: 'gconv-preflight-cause', message: 'fixture',
      })) events.push(event);

      // An unavailable configured credential is still a preflight block,
      // but diagnostics must retain the reason without parsing localized prose.
      expect(events.filter((event) => event.type === 'error')).toEqual([
        expect.objectContaining({
          failureKind: 'config', failurePhase: 'preflight', failureCode: expectedCode,
        }),
      ]);
      expect(events.some((event) => event.type === 'final' || event.type === 'delta')).toBe(false);
      const result = events.find((event) => event.type === 'event' && event.event?.stream === 'agent_run_terminal');
      expect(result?.event?.data).toMatchObject({ error_code: expectedCode, terminal_status: 'error', failure_phase: 'preflight' });
      expect(events.at(-1)?.type).toBe('done');
      expect(createPiProvider).not.toHaveBeenCalled();
    },
  );

  it('reports expired OAuth authorization as preflight auth without dispatching a model request', async () => {
    expectTestLog({ level: 'error', source: 'model', message: /^model turn stream error \{/ });
    mockOAuthRefreshFailure('anthropic', 'Anthropic');
    const uid = 'runneroauthauth';
    const users = await import('../../../src/main/features/users');
    users.activateUser(uid);
    const i18n = await import('../../../src/main/i18n');
    i18n.setCurrentLang('en');
    await writeExpiredOAuthEntry({ providerId: 'anthropic', model: 'claude-opus-4-8', uid });

    const { streamChatWithModel } = await import('../../../src/main/model/core-agent/client');
    const events = [];
    for await (const event of streamChatWithModel({
      userId: uid, sessionId: 'gconv-expired-authorization', message: 'fixture',
    })) events.push(event);

    const errors = events.filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].text).toMatch(/Anthropic authorization has expired/i);
    expect(errors[0].text).toMatch(/Reauthorize this account in Settings/i);
    expect(errors[0].text).not.toMatch(/could not be refreshed|无法自动刷新/i);
    expect(errors[0]).toMatchObject({ failureKind: 'config', failurePhase: 'preflight', failureCode: 'provider_auth' });
    const result = events.find(event => event.type === 'event' && event.event?.stream === 'agent_run_terminal');
    expect(result?.event?.data).toMatchObject({ error_code: 'provider_auth', failure_phase: 'preflight', provider_ms: 0 });
    expect(events.some(event => event.type === 'final' || event.type === 'delta')).toBe(false);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('snapshots one turn model while a later runner build reads the reordered selection', async () => {
    const uid = 'runner-model-switch';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);

    const anthropic = await auth.addApiKey('anthropic', 'k-anthropic-model-switch', 'Anthropic');
    const openai = await auth.addApiKey('openai', 'k-openai-model-switch', 'OpenAI');
    const modelA = await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-5',
      profileId: anthropic.profileId,
    });
    const modelB = await auth.addEntry({
      provider: 'openai',
      model: 'gpt-5.6-sol',
      profileId: openai.profileId,
    });
    await auth.reorderEntries([modelA.entryId, modelB.entryId]);

    const { buildRunner } = await loadRunner();
    const activeTurn = await buildRunner({
      sessionId: 'gconv-model-switch-active',
      userId: uid,
    });
    expect(activeTurn).toMatchObject({
      entryId: modelA.entryId,
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
    });

    await auth.reorderEntries([modelB.entryId, modelA.entryId]);
    expect(activeTurn).toMatchObject({
      entryId: modelA.entryId,
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
    });

    const nextTurn = await buildRunner({
      sessionId: 'gconv-model-switch-next',
      userId: uid,
    });
    expect(nextTurn).toMatchObject({
      entryId: modelB.entryId,
      providerId: 'openai',
      modelId: 'gpt-5.6-sol',
    });
  });

  it('reuses transient failure guidance scope only for the same persisted model session', async () => {
    // Repeated guidance must survive normal turns in one session, while a
    // different conversation starts clean. Object identity is the contract
    // consumed by event-mapper; session-store's existing uid+session cache
    // cases independently protect cross-account identity.
    const uid = 'runner-failure-guidance-scope';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', 'k-failure-guidance-scope', 'Anthropic');
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-5',
      profileId: profile.profileId,
    });

    const { buildRunner } = await loadRunner();
    const firstTurn = await buildRunner({
      sessionId: 'gconv-failure-guidance-a',
      userId: uid,
    });
    const nextTurn = await buildRunner({
      sessionId: 'gconv-failure-guidance-a',
      userId: uid,
    });
    const otherConversation = await buildRunner({
      sessionId: 'gconv-failure-guidance-b',
      userId: uid,
    });

    expect(nextTurn.failureTrackingScope).toBe(firstTurn.failureTrackingScope);
    expect(otherConversation.failureTrackingScope).not.toBe(firstTurn.failureTrackingScope);
  });

  it('builds one run-scoped Skill ref table and reuses it in read_files', async () => {
    const uid = 'runner-skill-ref';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    const paths = await import('../../../src/main/paths');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', 'k-runner-skill-ref', 'Anthropic');
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-5',
      profileId: profile.profileId,
    });

    const skillRoot = path.join(paths.userSkillsDir(uid), 'internal-skill-id');
    fs.mkdirSync(path.join(skillRoot, 'references'), { recursive: true });
    fs.writeFileSync(
      path.join(skillRoot, 'SKILL.md'),
      '---\nname: readable-skill\ndescription: Runtime binding test\n---\nmain body',
    );
    fs.writeFileSync(path.join(skillRoot, 'references', 'guide.md'), 'nested guide');

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gconv-runner-skill-ref',
      userId: uid,
      skillList: ['internal-skill-id'],
    });

    expect(built.resolvedSystemPrompt).toContain('read ref: @skill/readable-skill');
    expect(built.resolvedSystemPrompt).not.toContain(paths.userSkillsDir(uid));
    expect(built.skillMetadataByReadRef.get('readable-skill')).toEqual({
      id: 'internal-skill-id',
      name: 'readable-skill',
      source: 'custom',
    });
    expect(built.skillMetadataByReadRef.get('internal-skill-id')).toEqual({
      id: 'internal-skill-id',
      name: 'readable-skill',
      source: 'custom',
    });
    expect(JSON.stringify([...built.skillMetadataByReadRef]))
      .not.toContain(skillRoot);
    const readFile = (built.runner as unknown as { tools: Map<string, any> }).tools.get('read_files');
    const entry = await readFile.execute(
      { paths: [{ path: '@skill/readable-skill' }] },
      { workingDir: tmpDir, state: new Map(), signal: undefined } as any,
    );
    const reference = await readFile.execute(
      { paths: [{ path: '@skill/readable-skill/references/guide.md' }] },
      { workingDir: tmpDir, state: new Map(), signal: undefined } as any,
    );
    expect(entry.isError).toBeFalsy();
    expect(built.resolvedSystemPrompt).not.toContain('## Skill runtime requirements');
    expect(entry.content.indexOf('## Skill runtime requirements')).toBeGreaterThanOrEqual(0);
    expect(entry.content).toContain('never install or upgrade those runtimes');
    expect(entry.content).toContain('creator protocol still applies');
    expect(entry.content).toContain('main body');
    expect(reference.isError).toBeFalsy();
    expect(reference.content).toContain('nested guide');
    expect(reference.content).not.toContain('## Skill runtime requirements');
  });

  it('loads a Skill through its run-scoped ref and executes its resource-dependent script through the standard runner', async () => {
    const uid = 'runner-skill-execution';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    const paths = await import('../../../src/main/paths');
    const permissions = await import('../../../src/main/features/permissions');
    users.activateUser(uid);
    permissions.setLocalExecMode('all_files_auto');
    const profile = await auth.addApiKey('anthropic', 'k-runner-skill-execution', 'Anthropic');
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-5',
      profileId: profile.profileId,
    });

    const skillRoot = path.join(paths.userSkillsDir(uid), 'internal-executable-id');
    fs.mkdirSync(path.join(skillRoot, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(skillRoot, 'templates'), { recursive: true });
    fs.mkdirSync(path.join(skillRoot, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(skillRoot, 'SKILL.md'),
      [
        '---',
        'name: executable-skill',
        'description: Runtime read and execution integration test',
        '---',
        'Read templates/report.md, then run:',
        '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" executable-skill render -- --topic <topic>',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(skillRoot, 'templates', 'report.md'), 'Report: {{topic}}\n');
    fs.writeFileSync(path.join(skillRoot, 'assets', 'settings.json'), JSON.stringify({ mode: 'strict' }));
    fs.writeFileSync(
      path.join(skillRoot, 'scripts', 'render.js'),
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'module.exports = async ({ args, skillId, skillDir }) => ({',
        '  topic: args.at(-1),',
        '  skillId,',
        '  template: fs.readFileSync(path.join(skillDir, "templates", "report.md"), "utf8").trim(),',
        '  mode: JSON.parse(fs.readFileSync(path.join(skillDir, "assets", "settings.json"), "utf8")).mode,',
        '});',
      ].join('\n'),
    );

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gconv-runner-skill-execution',
      userId: uid,
      skillList: ['internal-executable-id'],
    });
    const tools = (built.runner as unknown as { tools: Map<string, any> }).tools;
    const readFile = tools.get('read_files');
    const bash = tools.get('bash');
    const toolContext = {
      workingDir: path.join(tmpDir, 'execution-workspace'),
      state: {
        sandboxEnv: (await import('../../../src/main/model/core-agent/client')).buildSkillSandboxEnv(uid),
      },
      signal: undefined,
    } as any;
    fs.mkdirSync(toolContext.workingDir, { recursive: true });

    const entry = await readFile.execute({ paths: [{ path: '@skill/executable-skill' }] }, toolContext);
    const template = await readFile.execute(
      { paths: [{ path: '@skill/executable-skill/templates/report.md' }] },
      toolContext,
    );
    const script = await readFile.execute(
      { paths: [{ path: '@skill/executable-skill/scripts/render.js' }] },
      toolContext,
    );
    const command = process.platform === 'win32'
      ? '& "$env:ORKAS_NODE" "$env:ORKAS_PC_DIR/bin/run-skill.cjs" executable-skill render -- --topic regression'
      : '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" executable-skill render -- --topic regression';
    const execution = await bash.execute({ command }, toolContext);

    expect(built.resolvedSystemPrompt).toContain('read ref: @skill/executable-skill');
    expect(built.resolvedSystemPrompt).not.toContain(skillRoot);
    expect(entry.isError).toBeFalsy();
    expect(entry.content).toContain('run-skill.cjs');
    expect(template.isError).toBeFalsy();
    expect(template.content).toContain('Report: {{topic}}');
    expect(script.isError).toBeFalsy();
    expect(script.content).toContain('templates');
    expect(execution.isError).toBeFalsy();
    expect(execution.content).toContain('"topic":"regression"');
    expect(execution.content).toContain('"skillId":"executable-skill"');
    expect(execution.content).toContain('"template":"Report: {{topic}}"');
    expect(execution.content).toContain('"mode":"strict"');
  });

  it('binds the native provider backstop to the conversation before the next request', async ({ onTestFinished }) => {
    const oldLimit = process.env.ORKAS_MAX_TASK_TOKENS;
    process.env.ORKAS_MAX_TASK_TOKENS = '500';
    onTestFinished(() => {
      if (oldLimit === undefined) delete process.env.ORKAS_MAX_TASK_TOKENS;
      else process.env.ORKAS_MAX_TASK_TOKENS = oldLimit;
    });
    const physicalCall = vi.fn();
    vi.doMock('#core-agent', async () => ({ ...await vi.importActual<any>('#core-agent'),
      createPiProvider: () => ({ id: 'anthropic', name: 'Fixture', validateAuth: async () => true,
        async *stream() {
          physicalCall();
          yield { type: 'text_delta', text: 'completed' };
          yield { type: 'message_end', stopReason: 'end_turn', model: 'fixture',
            usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 } };
        },
      }),
    }));
    const uid = 'runner-task-budget';
    const users = await import('../../../src/main/features/users');
    users.activateUser(uid);
    const auth = await import('../../../src/main/features/auth');
    const profile = await auth.addApiKey('anthropic', 'fixture-key', 'Fixture');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-5', profileId: profile.profileId });
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gconv-task-budget', userId: uid, cid: 'budget-fixture' });
    const provider = (built.runner as any).providers.get('anthropic');
    const request = { model: built.modelId, messages: [{ role: 'user', content: [{ type: 'text', text: 'Continue' }] }] };
    const call = async () => { for await (const _ of provider.stream(request)) { /* Drain the fixture response. */ } };
    const meter = await import('../../../src/main/util/conversation-cost-meter');
    onTestFinished(() => meter.resetTaskTokens('budget-fixture'));
    await call();
    expect(meter.taskTokens('budget-fixture')).toBe(500);
    await expect(call()).rejects.toMatchObject({ code: 'TASK_TOKEN_LIMIT_REACHED' });
    expect(physicalCall).toHaveBeenCalledTimes(1);
  });

  it('preserves omitted native reasoning and explicit per-request precedence on the SDK wire', async () => {
    const payloads: any[] = [];
    vi.doMock('#core-agent', async () => {
      const actual = await vi.importActual<any>('#core-agent');
      return { ...actual, createPiProvider: (config: any) => actual.createPiProvider({ ...config,
        onPayload: (...args: any[]) => { payloads.push(args[0]); return config.onPayload?.(...args) ?? args[0]; },
      }) };
    });
    const users = await import('../../../src/main/features/users');
    users.activateUser('runner-reasoning-parity');
    const { clientConfig } = await import('../../../src/main/features/client_config');
    // Exercise the real SDK wire with a model it supports. Advertising only a
    // retired ID prevents auth admission before the reasoning oracle runs.
    const modelId = 'gpt-6.1-sol';
    clientConfig.applyServerPayload({ immediate: { model_catalog: { providers: {
      'openai-codex': [{ id: modelId, name: 'Reasoning wire fixture' }],
    } } } }, 'reasoning-parity-fixture');
    const token = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64url');
    const auth = await import('../../../src/main/features/auth');
    await auth.addApiKeyEntry('openai-codex', modelId, `fixture.${token}.fixture`, 'Fixture');
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gconv-reasoning-parity', userId: 'runner-reasoning-parity' });
    const provider = (built.runner as any).providers.get('openai-codex');
    const request = { model: built.modelId, messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] };
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({ error: {
      message: 'fixture request rejected', type: 'invalid_request_error', code: 'invalid_request_error',
    } }), { status: 400, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchStub);
    try {
      await expect(provider.complete(request)).rejects.toThrow(/fixture request rejected/);
      await expect(provider.complete({ ...request, reasoning: 'low' })).rejects.toThrow(/fixture request rejected/);
      expect(fetchStub).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
    expect(payloads).toHaveLength(2);
    expect(payloads.map(payload => payload.model)).toEqual([modelId, modelId]);
    expect(payloads[0].reasoning?.effort).toBeUndefined();
    expect(payloads[0].input.some((item: any) => item.type === 'configuration_update')).toBe(false);
    expect(payloads[1].reasoning).toMatchObject({ effort: 'low' });
    expect(payloads[1].input.some((item: any) => item.type === 'configuration_update')).toBe(false);
  });

  it('passes an arbitrary OpenRouter ID to pi-ai as the resolved custom model', async () => {
    const createPiProvider = vi.fn(() => ({
      id: 'openrouter',
      name: 'OpenRouter',
      async *stream() {
        yield { type: 'text_delta' as const, text: 'ok' };
      },
      async complete() {
        throw new Error('not used');
      },
      async validateAuth() {
        return true;
      },
    }));
    vi.doMock('#core-agent', async () => ({
      ...(await vi.importActual<any>('#core-agent')),
      createPiProvider,
    }));

    const uid = 'runner-openrouter-custom-id';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('openrouter', 'sk-or-runtime-test', 'Relay');
    await auth.addEntry({
      provider: 'openrouter',
      model: 'future-lab/frontier-2:free',
      profileId: profile.profileId,
    });

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gconv-openrouter-custom-id', userId: uid });
    const provider = (built.runner as any).providers.get('openrouter');
    const iterator = provider.stream({
      model: built.modelId,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
    })[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();

    expect(createPiProvider).toHaveBeenCalledTimes(1);
    expect(createPiProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'openrouter',
      apiKey: 'sk-or-runtime-test',
      customModel: expect.objectContaining({
        id: 'future-lab/frontier-2:free',
        api: 'openai-completions',
        baseUrl: 'https://openrouter.ai/api/v1',
      }),
    }));
  });

  it.each([false, true])('routes configured providers through the registry with required image input %s', async requireImageInput => {
    const createPiProvider = vi.fn(() => ({
      id: 'acme',
      name: 'Acme AI',
      async *stream() {
        yield { type: 'text_delta' as const, text: 'ok' };
      },
      async complete() {
        throw new Error('not used');
      },
      async validateAuth() {
        return true;
      },
    }));
    vi.doMock('#core-agent', async () => ({
      ...(await vi.importActual<any>('#core-agent')),
      createPiProvider,
    }));

    const uid = 'runner-server-configured-provider';
    const users = await import('../../../src/main/features/users');
    const { clientConfig } = await import('../../../src/main/features/client_config');
    users.activateUser(uid);
    clientConfig.applyServerPayload({
      immediate: {
        model_catalog: {
          providers: {
            acme: [
              {
                id: 'acme-vision',
                name: 'Acme Vision',
                contextWindow: 262_144,
                maxTokens: 16_384,
                maxInputImages: 12,
              },
              {
                id: 'acme-text',
                name: 'Acme Text',
                contextWindow: 262_144,
                maxTokens: 16_384,
                maxInputImages: 0,
              },
            ],
          },
          openai_compatible_providers: {
            acme: {
              label: 'Acme AI',
              baseUrl: 'https://api.acme.example/v1',
            },
          },
        },
      },
      restart: {},
      config_hash: 'sha256:runner-server-configured-provider',
    }, '"runner-server-configured-provider"');

    const auth = await import('../../../src/main/features/auth');
    await auth.addApiKeyEntry(
      'acme',
      'acme-vision',
      'sk-acme-runtime-test',
      'Acme primary',
    );
    // New entries are inserted first, so the text-only candidate must be added last.
    if (requireImageInput) await auth.addApiKeyEntry('acme', 'acme-text', 'sk-text', 'Text primary');

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gconv-server-configured-provider',
      userId: uid,
      requireImageInput,
    });
    const provider = (built.runner as any).providers.get('acme');
    const iterator = provider.stream({
      model: built.modelId,
      messages: [{ role: 'user', content: [{ type: 'image', data: 'pixels', mediaType: 'image/png' }] }],
    })[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();

    expect(built.modelId).toBe(requireImageInput ? 'acme-text' : 'acme-vision');
    expect(createPiProvider).toHaveBeenCalledTimes(1);
    expect(createPiProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'acme',
      apiKey: 'sk-acme-runtime-test',
      customModel: expect.objectContaining({
        id: 'acme-vision',
        api: 'openai-completions',
        baseUrl: 'https://api.acme.example/v1',
        input: ['text', 'image'],
        contextWindow: 262_144,
        maxTokens: 16_384,
      }),
    }));
  });

  it.each([false, true])('routes public native candidates through the registry with required image input %s', async requireImageInput => {
    const createPiProvider = vi.fn(() => ({id:'anthropic',name:'Image requirement fixture',
      async *stream() {yield {type:'text_delta' as const,text:'ok'};},
      complete:vi.fn(),validateAuth:async () => true,
    }));
    vi.doMock('#core-agent',async () => ({...(await vi.importActual<any>('#core-agent')),createPiProvider}));
    const uid='runner-image-requirement';
    const users=await import('../../../src/main/features/users'); users.activateUser(uid);
    const auth=await import('../../../src/main/features/auth');
    const catalog=await import('../../../src/main/model/provider_catalog');
    const limit=vi.spyOn(catalog,'modelInputImageLimit').mockImplementation((_provider,model) => model==='claude-sonnet-5'?0:12);
    const choices=[{provider:'anthropic',model:'claude-opus-5',entryId:'vision',profileId:'vision',apiKey:'fixture-vision-key'}];
    if(requireImageInput) choices.unshift({provider:'anthropic',model:'claude-sonnet-5',entryId:'text',profileId:'text',apiKey:'fixture-text-key'});
    const pick=vi.spyOn(auth,'pickChatEntryGroup').mockResolvedValue(choices);
    try {
      const {buildRunner}=await loadRunner();
      const built=await buildRunner({sessionId:'gconv-image-requirement',userId:uid,requireImageInput});
      const provider=(built.runner as any).providers.get('anthropic');
      const iterator=provider.stream({model:built.modelId,messages:[{role:'user',content:[{type:'image',data:'pixels',mediaType:'image/png'}]}]})[Symbol.asyncIterator]();
      await iterator.next(); await iterator.return?.();
      expect(built.modelId).toBe(requireImageInput?'claude-sonnet-5':'claude-opus-5');
      expect(createPiProvider).toHaveBeenCalledTimes(1);
      expect(createPiProvider).toHaveBeenCalledWith(expect.objectContaining({provider:'anthropic',apiKey:'fixture-vision-key',
        customModel:expect.objectContaining({id:'claude-opus-5',input:['text','image']})}));
    } finally {pick.mockRestore();limit.mockRestore();}
  });
});

// Exhausting the user-configured candidates reports the public recovery result.
describe('runner › all configured models rate limited', () => {
  it('reports exhaustion of the user-configured model list', async () => {
    const createPiProvider = vi.fn(() => ({
      id: 'acme', name: 'Acme AI',
      async *stream() { throw Object.assign(new Error('Too Many Requests'), { status: 429 }); },
      async complete() { throw new Error('not used'); },
      async validateAuth() { return true; },
    }));
    vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
    const uid = 'runner-all-throttled';
    const users = await import('../../../src/main/features/users');
    const { clientConfig } = await import('../../../src/main/features/client_config');
    users.activateUser(uid);
    clientConfig.applyServerPayload({
      immediate: { model_catalog: {
        providers: { acme: [{ id: 'acme-free', name: 'Acme Free', contextWindow: 262_144, maxTokens: 16_384 }] },
        openai_compatible_providers: { acme: { label: 'Acme AI', baseUrl: 'https://api.acme.example/v1' } },
      } },
      restart: {},
      config_hash: `sha256:${uid}`,
    }, `"${uid}"`);
    const auth = await import('../../../src/main/features/auth');
    await auth.addApiKeyEntry('acme', 'acme-free', 'sk-acme-free', 'Acme free');

    const { buildRunner } = await loadRunner();
    const { ALL_CONFIGURED_RATE_LIMITED_MESSAGE } =
      await import('../../../src/main/model/core-agent/rotating-provider');
    const built = await buildRunner({ sessionId: `gconv-${uid}`, userId: uid });
    const provider = (built.runner as any).providers.get('acme');
    const drain = async () => { for await (const _ of provider.stream({ model: built.modelId,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] })) { /* drain */ } };
    await expect(drain()).rejects.toMatchObject({
      code: 'PROVIDER_RATE_LIMIT_EXHAUSTED',
      message: ALL_CONFIGURED_RATE_LIMITED_MESSAGE,
    });
  });
});


describe('runner › metacognition closed loop', () => {
  it('injects the originating account experience read-only after the active account changes', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-placeholder';
    const users = await import('../../../src/main/features/users');
    const metacognition = await import('../../../src/main/features/metacognition');
    users.activateUser('reflection-owner');
    metacognition.writeExperienceForUser('reflection-owner', '', 'WHEN summarizing incidents, ALWAYS lead with customer impact.');
    users.activateUser('other-account');
    metacognition.writeExperienceForUser('other-account', '', 'WHEN summarizing incidents, ALWAYS lead with internal ticket IDs.');

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gconv-metacognition-scope',
      userId: 'reflection-owner',
      systemPrompt: 'You are Commander.',
    });

    expect(built.resolvedSystemPrompt).toContain('## Your experience (learned from earlier work)\n\nWHEN summarizing incidents, ALWAYS lead with customer impact.');
    expect(built.resolvedSystemPrompt).not.toContain('lead with internal ticket IDs');
    expect(built.resolvedSystemPrompt).not.toMatch(/Metacognition \(self-assessment|Competence profile|Learning strategies/);
    expect(built.toolDefs.some((tool) => tool.name === 'metacognition')).toBe(false);
  });
});

describe('runner › retired OCR tool exposure', () => {
  it('retains one Office creation across actor rebuilds and refuses foreign conversation recovery', async () => {
    const uid = 'runner-office-recovery';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', 'synthetic-never-sent', 'Recovery fixture');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
    const engine = await import('../../../src/main/features/office/office_engine');
    vi.spyOn(engine, 'officeCliAvailable').mockReturnValue(true);
    vi.spyOn(engine, 'closeOfficeFile').mockResolvedValue(undefined);
    let reject = true;
    const native = vi.spyOn(engine, 'runOfficeCli').mockImplementation(async (args, options) => {
      if (args[0] === 'create') fs.writeFileSync(args[1], 'editable-fixture');
      if (args[0] === 'batch' && reject) {
        const ops = JSON.parse(options.stdin!);
        return { code: 1, stderr: '', stdout: JSON.stringify({ success: false, data: {
          results: ops.map((_: unknown, index: number) => ({ index, success: false, code: 'invalid_value' })),
          summary: { total: ops.length, executed: ops.length, succeeded: 0, failed: ops.length, skipped: 0, atomicRolledBack: true },
        } }) };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const { getWorkspacePath } = await import('../../../src/main/features/user_workspace');
    const { buildRunner } = await loadRunner();
    const build = async (cid: string, actor: string) => {
      const built = await buildRunner({ sessionId: `gmember-${cid}-${actor}`, userId: uid,
        cid, agentId: actor, toolList: ['office.presentation'] });
      expect((built.toolDefs.find(tool => tool.name === 'create_pptx')!.inputSchema as any).properties.retry_of.type).toBe('string');
      return (built.runner as any).tools.get('create_pptx');
    };
    const context = { workingDir: getWorkspacePath(uid), state: {} };
    const input = { path: 'recovered.pptx', slides: [{ title: 'Initial' }], preview: false };
    const receipt = (result: { content: string }) => JSON.parse(result.content.match(/<office-creation>(.+)<\/office-creation>/)![1]);
    const failed = await (await build('office-flow', OFFICE_WORKER_AGENT_ID)).execute(input, context);
    expect(receipt(failed).retry_available).toBe(true);
    reject = false;
    const corrected = { ...input, slides: [{ title: 'Corrected' }], retry_of: receipt(failed).operation_id };
    const resumed = await (await build('office-flow', 'other-office-actor')).execute(corrected, context);
    expect(resumed.isError).toBeUndefined();
    expect(fs.readFileSync(path.join(context.workingDir, input.path), 'utf8')).toBe('editable-fixture');
    fs.unlinkSync(path.join(context.workingDir, input.path));
    const calls = native.mock.calls.length;
    expect((await (await build('office-flow', OFFICE_WORKER_AGENT_ID)).execute(input, context)).isError).toBe(true);
    expect((await (await build('other-conversation', OFFICE_WORKER_AGENT_ID)).execute(corrected, context)).isError).toBe(true);
    expect(native.mock.calls).toHaveLength(calls);
    expect(fs.existsSync(path.join(context.workingDir, input.path))).toBe(false);
  });

  it('keeps document and image tools without OCR for images, PDFs, explicit requests and rich steer', async () => {
    const uid = 'runner-ocr-policy';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', 'k-anthropic-ocr-policy', 'Anthropic');
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      profileId: profile.profileId,
    });

    const { buildRunner } = await loadRunner();
    const imageTurn = await buildRunner({
      sessionId: `gmember-ocr-image-${OFFICE_WORKER_AGENT_ID}`,
      userId: uid,
      agentId: OFFICE_WORKER_AGENT_ID,
      toolList: ['workspace.read', 'office'],
      userMessage: '这张图有什么区别？',
      attachmentMetadata: { hasAttachments: true, attachmentTypes: ['image'] },
    });
    expect(imageTurn.toolDefs.some((tool) => tool.name === 'ocr_file')).toBe(false);
    expect(imageTurn.toolDefs.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'create_docx',
      'create_xlsx',
      'create_pptx',
      'office_read',
      'edit_office',
      'office_review',
      'create_pdf',
      'edit_pdf',
      'pdf_render',
    ]));

    const pdfTurn = await buildRunner({
      sessionId: `gmember-ocr-pdf-${OFFICE_WORKER_AGENT_ID}`,
      userId: uid,
      agentId: OFFICE_WORKER_AGENT_ID,
      toolList: ['workspace.read', 'office'],
      userMessage: '读取这个文件',
      attachmentMetadata: { hasAttachments: true, attachmentTypes: ['pdf'] },
    });
    expect(pdfTurn.toolDefs.some((tool) => tool.name === 'ocr_file')).toBe(false);

    const explicitOcrTurn = await buildRunner({
      sessionId: `gmember-ocr-explicit-${OFFICE_WORKER_AGENT_ID}`,
      userId: uid,
      agentId: OFFICE_WORKER_AGENT_ID,
      toolList: ['workspace.read', 'office'],
      userMessage: '请从这张截图中提取表格文字',
      attachmentMetadata: { hasAttachments: true, attachmentTypes: ['image'] },
    });
    expect(explicitOcrTurn.toolDefs.some((tool) => tool.name === 'ocr_file')).toBe(false);

    const richSteerTurn = await buildRunner({
      sessionId: `gmember-ocr-rich-steer-${OFFICE_WORKER_AGENT_ID}`,
      userId: uid,
      agentId: OFFICE_WORKER_AGENT_ID,
      toolList: ['workspace.read', 'office'],
      userMessage: '先处理当前任务',
      attachmentMetadata: { hasAttachments: false, attachmentTypes: [] },
      richSteerEnabled: true,
    });
    expect(richSteerTurn.toolDefs.some((tool) => tool.name === 'ocr_file')).toBe(false);
  });
});

describe('runner › generic host capabilities for built-in Agents', () => {
  it('gives ContentWriter its authored initial surface plus a low-priority fallback', async () => {
    const uid = 'runner-content-writer-host-tools';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey(
      'anthropic',
      'k-anthropic-content-writer-host-tools',
      'Anthropic',
    );
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      profileId: profile.profileId,
    });

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: `gmember-content-writer-host-tools-${CONTENT_WRITER_AGENT_ID}`,
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      toolList: ['workspace.read', 'workspace.write.output', 'workspace.execute.command', 'web'],
      userMessage: '写一篇有来源约束的文章',
    });
    const publicToolNames = built.toolDefs.map((tool) => tool.name);
    const runnerToolNames = [
      ...((built.runner as unknown as { tools: Map<string, unknown> }).tools.keys()),
    ];

    expect(publicToolNames).toEqual(expect.arrayContaining([
      'read_files', 'write_file', 'bash', 'web_search', 'web_fetch',
    ]));
    expect(publicToolNames).toContain('tool_load');
    expect(publicToolNames).not.toContain('read_file');
    expect(publicToolNames).not.toContain('stat_file');
    expect(publicToolNames).not.toContain('library');
    expect(publicToolNames).not.toContain('create_pptx');
    expect(publicToolNames).not.toContain('edit_file');
    expect(publicToolNames).toContain('process_session');
    expect(publicToolNames).not.toContain('interactive_cli');
    expect(built.resolvedSystemPrompt).toContain('## Loadable tool groups');
    expect(built.resolvedSystemPrompt).toContain('Fallback only');
    expect(built.turnEphemeral).not.toContain('## Active tool groups');
    expect(runnerToolNames).toEqual(expect.arrayContaining(publicToolNames));
    expect(runnerToolNames).toEqual(expect.arrayContaining([
      'library', 'create_pptx', 'edit_file', 'process_session', 'tool_load',
    ]));
    expect(runnerToolNames).not.toContain('read_file');
    expect(runnerToolNames).not.toContain('stat_file');
  });
});

describe('runner › scoped tool loading', () => {
  it('isolates desktop capture on the actual task runner, including stale injected tools', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'capture-owner';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const fake = { name: 'screen_capture', description: 'untrusted', inputSchema: { type: 'object' }, execute: vi.fn() };
    for (const [sessionId, agentId, allowed] of [
      ['gconv-camera', '', true], ['gmember-camera', '79df9cc89f5f', true],
      ['gmember-other', '814b61b027f0', false], ['gmember-spoof', 'VideoStudio', false],
      ['gworker-camera', '', false], ['agent-camera', '79df9cc89f5f', false],
    ] as const) {
      const built = await buildRunner({ userId: uid, cid: 'test_camera', sessionId, agentId,
        ...(agentId ? { toolList: ['media'] } : {}), extraTools: [fake] });
      const runner = built.runner as any;
      const visible = () => runner.getActiveToolDefinitions().map(t => t.name).includes('screen_capture');
      expect(runner.tools.has('screen_capture'), sessionId).toBe(allowed);
      expect(runner.tools.get('screen_capture')).not.toBe(fake);
      if (sessionId === 'gconv-camera') {
        expect(visible()).toBe(false);
        await runner.tools.get('tool_load').execute({ groups: ['media.video'] }, { state: {} });
      }
      expect(visible(), sessionId).toBe(allowed);
    }
  });
  it.each(['gconv', 'gmember', 'gworker'])('starts %s with an explicit unavailable-project status and recovers the next turn', async kind => {
    const uid = 'instructions-read-actor';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const created = await projects.createProject(uid, 'Project');
    if (!created.ok) throw new Error('project fixture failed');
    const pid = created.project.project_id;
    const rule = 'Keep public APIs stable.';
    await projects.writeProjectInstructions(uid, pid, rule);
    const file = path.join(tmpDir, uid, 'cloud', 'projects', pid, 'ORKAS.md');
    const { buildRunner } = await loadRunner();
    const options = { userId: uid, projectId: pid, systemPrompt: 'Role.\n\n## Runtime injection\nRuntime facts.',
      ...(kind !== 'gconv' ? { agentId: 'named-agent', toolList: [] } : {}) };
    let unavailableSurfaceChars = 0;
    // Make only this test project's instructions unreadable as a file.
    const savedFile = file + '.saved';
    fs.renameSync(file, savedFile);
    fs.mkdirSync(file);
    try {
      expectTestLog({ level: 'warn', source: 'projects', message: /project instructions unavailable for prompt/ });
      const built = await buildRunner({ ...options, sessionId: `${kind}-instructions-unavailable` });
      expect(built.runner).toBeDefined();
      const prompt = built.resolvedSystemPrompt;
      expect(prompt).toContain('Status: unavailable (read_failed)');
      expect(prompt).toContain('Continue the task');
      expect(prompt.match(/## Project instructions \(user-authored\)/g)).toHaveLength(1);
      expect(prompt.indexOf('Status: unavailable')).toBeLessThan(prompt.indexOf('## Runtime injection'));
      expect(prompt).not.toContain(rule);
      expect(prompt).not.toContain(file);
      expect(prompt).not.toContain('EISDIR');
      // Combined host prompt + active tool definitions, measured at the actual
      // build boundary; the conditional status replaces a <=4K instruction body.
      expect(prompt.length + JSON.stringify(built.toolDefs).length).toBeLessThan(160_000);
      unavailableSurfaceChars = prompt.length + JSON.stringify(built.toolDefs).length;
    } finally {
      fs.rmdirSync(file);
      fs.renameSync(savedFile, file);
    }
    const recovered = await buildRunner({ ...options, sessionId: `${kind}-instructions-recovered` });
    expect(recovered.resolvedSystemPrompt).toContain(rule);
    expect(recovered.resolvedSystemPrompt).not.toContain('Status: unavailable');
    await projects.writeProjectInstructions(uid, pid, 'x'.repeat(projects.PROJECT_INSTRUCTIONS_CHAR_LIMIT));
    const maximal = await buildRunner({ ...options, sessionId: `${kind}-instructions-maximal` });
    const maximalSurfaceChars = maximal.resolvedSystemPrompt.length + JSON.stringify(maximal.toolDefs).length;
    expect(maximalSurfaceChars).toBeLessThan(160_000);
    expect(unavailableSurfaceChars).toBeLessThan(maximalSurfaceChars);
    const unrelated = await buildRunner({ ...options, projectId: undefined, sessionId: `${kind}-no-project` });
    expect(unrelated.resolvedSystemPrompt).not.toContain('## Project instructions');
    const edit = await buildRunner({ ...options, sessionId: 'agent-instructions-absence' });
    expect(edit.resolvedSystemPrompt).not.toContain('## Project instructions');
  });

  it.each(['gconv', 'gmember'])('allows %s to update current-project context and create bound tasks', async (kind) => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'project-context-parity';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const memory = await import('../../../src/main/features/memory');
    const created = await projects.createProject(uid, 'Context parity');
    if (!created.ok) throw new Error('project fixture failed');
    const projectId = created.project.project_id;
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: `${kind}-context-parity`, userId: uid,
      projectId, ...(kind === 'gmember' ? { agentId: 'named-agent', toolList: [] } : {}) });
    const tools = (built.runner as unknown as { tools: Map<string, any> }).tools;
    expect(built.toolDefs.map((tool) => tool.name)).toContain('project_instructions');
    const ctx = { workingDir: tmpDir, state: {} } as any;
    expect((await tools.get('project_instructions').execute({ new_text: 'Use accessible controls.' }, ctx)).isError).toBe(false);
    expect(await projects.readProjectInstructions(uid, projectId)).toMatchObject({ content: 'Use accessible controls.' });
    expect((await tools.get('cross_session_memory').execute({ action: 'add', target: 'project', content: 'The audience uses keyboard navigation.' }, ctx)).isError).toBe(false);
    expect(memory.listEntries(uid, { project: projectId }).entries).toEqual(['The audience uses keyboard navigation.']);
    await projects.writeProjectInstructions(uid, projectId, 'Newer user rule.');
    // The user replaced the rules in the UI: the passage this turn saw is gone.
    const stale = await tools.get('project_instructions').execute({ old_text: 'Use accessible controls.', new_text: 'Stale edit.' }, ctx);
    expect(stale.isError).toBe(true);
    expect(JSON.parse(stale.content)).toMatchObject({ error: 'old_text_not_found', current: 'Newer user rule.' });
    expect((await tools.get('project_instructions').execute({ instructions: 'Whole-file replacement.' }, ctx)).isError).toBe(true);
    expect(await projects.readProjectInstructions(uid, projectId)).toMatchObject({ content: 'Newer user rule.' });
    if (kind === 'gmember') {
      const added = await tools.get('todo_tasks').execute({ action: 'create', content: 'Authorized project item' }, ctx);
      expect(added.isError).toBeFalsy();
      const tasks = await import('../../../src/main/features/project_tasks');
      expect((await tasks.listTasks(uid, projectId)).map((task) => task.content)).toContain('Authorized project item');
      expect((await tools.get('todo_tasks').execute({ action: 'create', title: 'Wrong scope', project: '__global__' }, ctx)).isError).toBe(true);
    }
  });

  async function configureUser(uid: string): Promise<void> {
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', `k-${uid}-tool-loading`, 'Anthropic');
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      profileId: profile.profileId,
    });
  }

  it('binds Commander review batches to live task projects, account and exact memory revision', async () => {
    const uid = 'review-batch-writer';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const projects = await import('../../../src/main/features/projects');
    const chats = await import('../../../src/main/features/chats');
    const memory = await import('../../../src/main/features/memory');
    const project = await projects.createProject(uid, 'Review');
    if (!project.ok) throw new Error('missing fixture project');
    const pid = project.project.project_id;
    const conv = await chats.createConversation(uid, { projectId: pid, title: 'Discuss' });
    const { runner } = await buildRunner({ sessionId: 'reflect-batch', userId: uid, agentId: '',
      reflectionMemoryProjectIds: [pid, 'p_unbound'], reflectionWindows: [
        { cid: conv.conversation_id, projectId: pid, stamp: '', before: 0 },
      ] });
    const tool = (runner as any).tools.get('cross_session_memory');
    const execute = async (input: object) => tool.execute(input, { state: {} });
    for (const scope of [{ target: 'user' }, { target: 'project', project_id: pid }]) {
      const listed = JSON.parse((await execute({ action: 'list', ...scope })).content);
      expect(listed.revision).toMatch(/^[a-f0-9]{64}$/);
      const batch = { action: 'batch', ...scope, expected_revision: listed.revision,
        operations: [{ action: 'add', content: scope.target + ' guidance' }] };
      expect((await execute(batch)).isError).toBeFalsy();
      expect((await execute({ ...batch, operations: [{ action: 'add', content: 'stale' }] })).isError).toBe(true);
      const current = JSON.parse((await execute({ action: 'list', ...scope })).content);
      expect(current.entries).toHaveLength(1);
      expect((await execute({ ...batch, expected_revision: current.revision,
        operations: [{ action: 'replace', id: current.entries[0].id, content: 'updated ' + scope.target },
          { action: 'add', content: 'second fact' }] })).isError).toBeFalsy();
    }
    expect(memory.listEntries(uid, 'user').entries.sort()).toEqual(['second fact', 'updated user']);
    expect(memory.listEntries(uid, { project: pid }).entries.sort()).toEqual(['second fact', 'updated project']);
    expect((await execute({ action: 'list', target: 'project', project_id: 'p_unbound' })).isError).toBe(true);
    expect(await chats.deleteConversation(uid, conv.conversation_id, pid)).toBe(true);
    expect((await execute({ action: 'list', target: 'project', project_id: pid })).isError).toBe(true);
    await configureUser('different-review-account');
    expect((await execute({ action: 'list', target: 'user' })).isError).toBe(true);
  });

  it('keeps Commander filename discovery focused on task inputs without revoking catalog reads', async () => {
    const uid = 'runner-discovery';
    const sessionId = 'gconv-discovery';
    await configureUser(uid);
    const paths = await import('../../../src/main/paths');
    const workspace = await import('../../../src/main/features/user_workspace');
    const { toolResultsDirForSession } = await import('../../../src/main/model/core-agent/session-store');
    const cwd = path.join(tmpDir, 'workspace');
    const ref = path.join(tmpDir, 'reference');
    const catalogs = [paths.userAgentsDir(uid), paths.userMarketplaceAgentsDir(uid),
      paths.userSkillsDir(uid), paths.userMarketplaceSkillsDir(uid)];
    const results = toolResultsDirForSession(uid, sessionId);
    for (const dir of [cwd, ref, ...catalogs, results]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'receipt.txt'), 'source');
    }
    expect(workspace.setWorkspacePath(uid, cwd).ok).toBe(true);
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ userId: uid, sessionId, cid: 'discovery',
      readOnlyExtraRoots: [...catalogs, ref] });
    const tools = (built.runner as unknown as { tools: Map<string, import('#core-agent').AgentTool> }).tools;
    const ctx = { workingDir: cwd, state: {} };
    const search = tools.get('search_files')!;
    const found = await search.execute({ query: 'receipt.txt', max_results: 2 }, ctx);
    expect(found.content).toContain('complete=true');
    const { roots, files } = JSON.parse(found.content.slice(found.content.indexOf('{'))) as {
      roots: string[];
      files: Array<{ root: number; path: string }>;
    };
    expect(roots).toHaveLength(2);
    expect(roots).toEqual(expect.arrayContaining([cwd, ref]));
    expect(files.map(({ root, path: relativePath }) => [roots[root], relativePath])).toEqual(expect.arrayContaining([
      [cwd, 'receipt.txt'], [ref, 'receipt.txt'],
    ]));
    expect((search.inputSchema as any).properties.root.description).toMatch(/visible task roots/);
    expect((await search.execute({ root: catalogs[0], query: 'receipt.txt' }, ctx)).content).toContain('receipt.txt');
    expect((await tools.get('read_files')!.execute({
      paths: [{ path: path.join(catalogs[0], 'receipt.txt') }],
    }, ctx)).content).toContain('source');
  });

  it('omits generic file-reading advice for persisted tool results on the real runner surface', async () => {
    const uid = 'runner-protected-result-feedback';
    const sessionId = 'gconv-protected-result-feedback';
    await configureUser(uid);
    const { toolResultsDirForSession } = await import('../../../src/main/model/core-agent/session-store');
    const permissions = await import('../../../src/main/features/permissions');
    const workspace = await import('../../../src/main/features/user_workspace');
    const workspaceDir = path.join(tmpDir, 'feedback-workspace');
    const referenceDir = path.join(tmpDir, 'feedback-reference');
    const resultDir = toolResultsDirForSession(uid, sessionId);
    const resultFile = path.join(resultDir, 'stored-result.txt');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(referenceDir, { recursive: true });
    fs.mkdirSync(resultDir, { recursive: true });
    fs.writeFileSync(resultFile, 'persisted result');
    expect(workspace.setWorkspacePath(uid, workspaceDir).ok).toBe(true);

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ userId: uid, sessionId, cid: 'protected-result-feedback',
      readOnlyExtraRoots: [referenceDir] });
    const tools = (built.runner as unknown as { tools: Map<string, import('#core-agent').AgentTool> }).tools;
    const ctx = { workingDir: workspaceDir, state: {} };
    for (const mode of ['workspace_approval', 'all_files_approval', 'all_files_auto'] as const) {
      permissions.setLocalExecMode(mode);
      const result = await tools.get('bash')!.execute({ command: `cd "${resultDir}"` }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_PROTECTED_PATH_READ_ONLY');
      expect(result.content).toContain('runs only when it is provably read-only');
      expect(result.content).not.toMatch(/read_files|list_files/);
      const read = await tools.get('read_files')!.execute({ paths: [{ path: resultFile }] }, ctx);
      expect(read.content).toContain('E_TOOL_RESULT_REF_REQUIRED');
      expect(fs.readFileSync(resultFile, 'utf8')).toBe('persisted result');

      const ordinary = await tools.get('bash')!.execute({ command: `cd "${referenceDir}"` }, ctx);
      expect(ordinary.content).toContain('E_PROTECTED_PATH_READ_ONLY');
      expect(ordinary.content).toContain('use read_files');
      expect(ordinary.content).toContain('use list_files');
    }
  });

  it('injects one shared idle clock into every desktop actor, including direct reflection builds', async () => {
    const uid = 'shared-agent-idle-clock';
    await configureUser(uid);
    const { getAgentIdleClock } = await import('../../../src/main/util/system-activity');
    const clock = await getAgentIdleClock();
    const { buildRunner } = await loadRunner();
    for (const kind of ['gconv', 'gmember', 'gworker', 'agent', 'reflect']) {
      const { runner } = await buildRunner({ sessionId: `${kind}-idle-clock`, userId: uid });
      // Verify the host/runtime dependency boundary without invoking a model.
      expect((runner as any).idleNow, kind).toBe(clock);
    }
  });

  it('keeps learned Skill creation pending until host Agent metadata is saved', async () => {
    const uid = 'learned-skill-drain';
    await configureUser(uid);
    const agents = await import('../../../src/main/features/agents');
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const append = vi.spyOn(agents, 'appendAgentSkill').mockImplementation(async () => {
      entered(); await gate; return true;
    });
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gmember-learned-drain', userId: uid, agentId: 'learner', toolList: [] });
    const tool = (built.runner as any).tools.get('skill_manage');
    let returned = false;
    const create = tool.execute({ action: 'create', id: 'saved-lesson', name: 'Lesson', description: 'Test', body: 'Reusable lesson' }, { state: {} })
      .then((value: { isError?: boolean }) => { returned = true; return value; });
    try {
      await ready;
      await Promise.resolve();
      expect(returned).toBe(false);
      expect(append).toHaveBeenCalledWith('learner', 'saved-lesson');
    } finally { release(); append.mockRestore(); }
    expect((await create).isError).toBeFalsy();
  });

  async function projectActor(uid: string, projectId: string, agentId: string, kind = 'gmember') {
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: `${kind}-${agentId}`, userId: uid, projectId,
      ...(kind === 'gmember' ? { agentId, toolList: ['workspace.write.output'] } : {}),
    });
    const runner = built.runner as unknown as {
      activeTools(): Array<{
        name: string;
        execute(input: Record<string, unknown>, ctx: unknown): Promise<{ content: string; isError?: boolean }>;
      }>;
    };
    // Execute only provider-visible tools, not dormant executors in the runner map.
    return async (name: string, input: Record<string, unknown>) => {
      const tool = runner.activeTools().find((entry) => entry.name === name);
      expect(tool, `${kind}/${agentId} must expose ${name}`).toBeDefined();
      return tool!.execute(input, { workingDir: tmpDir, state: {} });
    };
  }

  it.each([
    { kind: 'gconv', inProject: false }, { kind: 'gmember', inProject: false },
    { kind: 'gconv', inProject: true }, { kind: 'gmember', inProject: true },
  ])('reserves user memory writes for Commander and keeps $kind project writes (project=$inProject)', async ({ kind, inProject }) => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'global-memory-actors';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const memory = await import('../../../src/main/features/memory');
    const project = await projects.createProject(uid, 'Memory boundary');
    if (!project.ok) throw new Error('project fixture failed');
    const actor = await projectActor(uid, inProject ? project.project.project_id : '', 'editor', kind);
    const summaries = async (target: string) =>
      JSON.parse((await actor('cross_session_memory', { action: 'list', target })).content).entries.map((e: { summary: string }) => e.summary);
    memory.addEntry(uid, 'user', 'Original global fact');
    expect(await summaries('user')).toEqual(['Original global fact']);
    for (const input of [
      { action: 'add', content: 'Added global fact' },
      { action: 'replace', old_text: 'Original global fact', content: 'Corrected global fact' },
      { action: 'remove', old_text: 'Added global fact' },
    ]) {
      const result = await actor('cross_session_memory', { ...input, target: 'user' });
      expect(result.isError).toBe(kind !== 'gconv');
    }
    expect(memory.listEntries(uid, 'user').entries).toEqual([kind === 'gconv' ? 'Corrected global fact' : 'Original global fact']);
    const current = memory.listEntries(uid, 'user');
    expect((await actor('cross_session_memory', { action: 'batch', target: 'user', expected_revision: current.revision,
      operations: [{ action: 'replace', old_text: current.entries[0], content: current.entries[0] }] })).isError).toBe(kind !== 'gconv');
    // The retired scopes are parameter errors naming the valid ones.
    for (const target of ['shared', 'agent']) {
      const retired = await actor('cross_session_memory', { action: 'add', target, content: 'Retired scope fact' });
      expect(retired.isError).toBe(true);
      expect(retired.content).toContain('target must be one of');
    }
    expect(memory.listAgentEntries(uid, 'editor').entries).toEqual([]);
    if (inProject) {
      expect((await actor('cross_session_memory', { action: 'add', content: 'Local reusable fact' })).isError).toBe(false);
      expect(await summaries('project')).toEqual(['Local reusable fact']);
      const snapshot = JSON.parse((await actor('cross_session_memory', { action: 'list', target: 'project' })).content);
      expect((await actor('cross_session_memory', { action: 'batch', target: 'project', expected_revision: snapshot.revision,
        operations: [{ action: 'replace', old_text: 'Local reusable fact', content: 'Updated local fact' }, { action: 'add', content: 'Another local fact' }] })).isError).toBe(false);
      expect((await summaries('project')).sort()).toEqual(['Another local fact', 'Updated local fact']);
    } else {
      expect((await actor('cross_session_memory', { action: 'list', target: 'project' })).isError).toBe(true);
    }
  });

  it.each(['gconv', 'gmember'])('lets %s correct another Agent project memory without changing private or other-project records', async (kind) => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'memory-edit-actors';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const memory = await import('../../../src/main/features/memory');
    const project = await projects.createProject(uid, 'Shared project');
    const other = await projects.createProject(uid, 'Unrelated project');
    if (!project.ok || !other.ok) throw new Error('project fixture failed');
    const original = 'The release channel is preview.';
    const corrected = 'The release channel is stable.';
    const retained = 'The interface supports keyboard navigation.';
    memory.addEntry(uid, { project: other.project.project_id }, original);
    memory.addAgentEntry(uid, 'author', 'Private author preference.');
    memory.addEntry(uid, 'user', 'User prefers concise explanations.');
    memory.addEntry(uid, 'memory', 'Shared organization convention.');
    const author = await projectActor(uid, project.project.project_id, 'author');
    const editor = await projectActor(uid, project.project.project_id, 'editor', kind);
    for (const content of [original, retained]) {
      expect((await author('cross_session_memory', { action: 'add', target: 'project', content })).isError).toBe(false);
    }
    const listed = async (actor: typeof editor) => JSON.parse((await actor('cross_session_memory', { action: 'list', target: 'project' })).content)
      .entries.map((e: { summary: string }) => e.summary).sort();
    expect(await listed(editor)).toEqual([retained, original].sort());
    expect((await editor('cross_session_memory', { action: 'replace', target: 'project', old_text: original, content: corrected })).isError).toBe(false);
    expect([...memory.listEntries(uid, { project: project.project.project_id }).entries].sort()).toEqual([corrected, retained].sort());
    // A stale removal must neither erase the correction nor report false success.
    const stale = await author('cross_session_memory', { action: 'remove', target: 'project', old_text: original });
    expect(stale.isError).toBe(true);
    expect(JSON.parse(stale.content).error).toContain('old_text not found');
    expect([...memory.listEntries(uid, { project: project.project.project_id }).entries].sort()).toEqual([corrected, retained].sort());
    expect((await editor('cross_session_memory', { action: 'remove', target: 'project', old_text: corrected })).isError).toBe(false);
    expect(await listed(author)).toEqual([retained]);
    expect(memory.listEntries(uid, { project: other.project.project_id }).entries).toEqual([original]);
    expect(memory.listAgentEntries(uid, 'author').entries).toEqual(['Private author preference.']);
    expect(memory.listAgentEntries(uid, kind === 'gconv' ? 'commander' : 'editor').entries).toEqual([]);
    // "About the user" now holds both the old profile and the old shared facts.
    expect([...memory.listEntries(uid, 'user').entries].sort()).toEqual(['Shared organization convention.', 'User prefers concise explanations.']);
  });

  it('lets two named Agents edit the same rules without losing each other\'s changes', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'instructions-edit-actors';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const project = await projects.createProject(uid, 'Shared instructions');
    if (!project.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    const original = 'Preserve accessible controls.';
    await projects.writeProjectInstructions(uid, pid, original);
    // Both actors start from the same rules; their edits land on the file as it is now.
    const author = await projectActor(uid, pid, 'author');
    const editor = await projectActor(uid, pid, 'editor');
    expect((await author('project_instructions', { new_text: 'Support keyboard shortcuts.' })).isError).toBe(false);
    expect((await editor('project_instructions', { new_text: 'Document focus order.' })).isError).toBe(false);
    const both = `${original}\nSupport keyboard shortcuts.\nDocument focus order.`;
    expect(await projects.readProjectInstructions(uid, pid)).toMatchObject({ content: both });
    // The author rewords a rule; the editor's copy of it is now stale and is
    // refused with the current rules, then succeeds on the passage it is given.
    expect((await author('project_instructions', { old_text: 'Support keyboard shortcuts.', new_text: 'Support keyboard shortcuts everywhere.' })).isError).toBe(false);
    const rejected = await editor('project_instructions', { old_text: 'Support keyboard shortcuts.', new_text: 'Support shortcuts.' });
    expect(rejected.isError).toBe(true);
    const current = `${original}\nSupport keyboard shortcuts everywhere.\nDocument focus order.`;
    expect(JSON.parse(rejected.content)).toMatchObject({ error: 'old_text_not_found', current });
    expect((await editor('project_instructions', { old_text: 'Document focus order.', new_text: 'Document the focus order.' })).isError).toBe(false);
    expect(await projects.readProjectInstructions(uid, pid))
      .toMatchObject({ content: `${original}\nSupport keyboard shortcuts everywhere.\nDocument the focus order.` });
  });

  it.each(['gconv', 'gmember'])('lets %s publish a Library file that another Agent edits with conflict recovery', async (kind) => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    // This case owns actor wiring and real file persistence. Embedding has its
    // own indexer suite; only its scheduling boundary belongs in this journey.
    const indexUpdates: unknown[][] = [];
    vi.doMock('../../../src/main/features/project_library_indexer', () => ({
      enqueue: (...args: unknown[]) => { indexUpdates.push(args); },
    }));
    const uid = 'library-edit-actors';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const workspace = await import('../../../src/main/features/user_workspace');
    const files = await import('../../../src/main/features/project_files');
    const project = await projects.createProject(uid, 'Shared deliverable');
    const other = await projects.createProject(uid, 'Unrelated deliverable');
    if (!project.ok || !other.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    expect(workspace.setWorkspacePath(uid, tmpDir, pid).ok).toBe(true);
    await files.uploadProjectFile(uid, other.project.project_id, 'report.md', Buffer.from('Other project content.'));
    const author = await projectActor(uid, pid, 'author', kind);
    if (kind === 'gconv') expect((await author('tool_load', { groups: ['workspace.write.output'] })).isError).toBeFalsy();
    const editor = await projectActor(uid, pid, 'editor');
    fs.writeFileSync(path.join(tmpDir, 'report.md'), 'Original deliverable.');
    expect((await author('library_save', { source_path: 'report.md' })).isError).toBeFalsy();
    const checkout = async (call: typeof editor, source_path: string) => {
      const result = await call('library_save', { action: 'checkout', name: 'report.md', source_path });
      expect(result.isError).toBe(false);
      expect(fs.readFileSync(path.join(tmpDir, source_path), 'utf8')).toBe('Original deliverable.');
      return JSON.parse(result.content).revision as string;
    };
    const authorRevision = await checkout(author, 'author-edit.md');
    const editorRevision = await checkout(editor, 'editor-edit.md');
    fs.writeFileSync(path.join(tmpDir, 'author-edit.md'), 'First correction.');
    expect((await author('library_save', { source_path: 'author-edit.md', name: 'report.md', expected_revision: authorRevision })).isError).toBe(false);
    fs.writeFileSync(path.join(tmpDir, 'editor-edit.md'), 'Stale second correction.');
    const rejected = await editor('library_save', { source_path: 'editor-edit.md', name: 'report.md', expected_revision: editorRevision });
    expect(rejected.isError).toBe(true);
    expect(JSON.parse(rejected.content).error).toContain('checkout again');
    expect(await files.readProjectTextFile(uid, pid, 'report.md')).toMatchObject({ content: 'First correction.' });
    const copy = await editor('library_save', { source_path: 'editor-edit.md', name: 'report.md' });
    expect(JSON.parse(copy.content)).toMatchObject({ ok: true, path: 'report-2.md' });
    expect(await files.readProjectTextFile(uid, pid, 'report-2.md')).toMatchObject({ content: 'Stale second correction.' });
    const fresh = await editor('library_save', { action: 'checkout', name: 'report.md', source_path: 'fresh-edit.md' });
    expect(fresh.isError).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, 'fresh-edit.md'), 'utf8')).toBe('First correction.');
    fs.writeFileSync(path.join(tmpDir, 'fresh-edit.md'), 'First correction.\nSecond Agent addition.');
    expect((await editor('library_save', { source_path: 'fresh-edit.md', name: 'report.md', expected_revision: JSON.parse(fresh.content).revision })).isError).toBe(false);
    expect(await files.readProjectTextFile(uid, pid, 'report.md')).toMatchObject({ content: 'First correction.\nSecond Agent addition.' });
    expect(await files.readProjectTextFile(uid, other.project.project_id, 'report.md')).toMatchObject({ content: 'Other project content.' });
    expect(indexUpdates).toEqual([
      [uid, other.project.project_id, 'report.md', 'upsert'],
      [uid, pid, 'report.md', 'upsert'],
      [uid, pid, 'report.md', 'upsert'],
      [uid, pid, 'report-2.md', 'upsert'],
      [uid, pid, 'report.md', 'upsert'],
    ]);
  });

  it('retains the automatic output grammar in the real Commander prompt', async () => {
    const chats = await import('../../../src/main/features/chats');
    await chats.createConversation(RUNNER_TEST_UID, { conversationId: 'rich-output-commander', title: 'Output grammar' });
    const { _buildCommanderSystemPromptForTest } = await import('../../../src/main/features/group_chat/bus');
    const prompt = await _buildCommanderSystemPromptForTest(RUNNER_TEST_UID, 'rich-output-commander', undefined, 'en');
    expect(prompt).toContain('Automatic layout');
    expect(prompt.match(/\{"schema_version":1,"root":\{"type":"Stack"/g)).toHaveLength(1);
    expect(prompt).toContain('**`create_artifact`** is a sandboxed app');
    expect(prompt.indexOf('**`:::dashboard`**')).toBeLessThan(prompt.indexOf('## Runtime injection'));
    const handoff = 'If the remaining step needs the user in a supported app view, pair concise instructions with its entry card.';
    expect(prompt).toContain(handoff);
    expect(prompt.indexOf(handoff)).toBeLessThan(prompt.indexOf('## Runtime injection'));
  });

  it.each([
    { agentId: CONTENT_WRITER_AGENT_ID, maximal: false, outputFormat: undefined },
    { agentId: VIDEO_STUDIO_AGENT_ID, maximal: true, outputFormat: undefined },
    { agentId: CONTENT_WRITER_AGENT_ID, maximal: false, outputFormat: 'text' },
    { agentId: CONTENT_WRITER_AGENT_ID, maximal: false, outputFormat: 'markdown_only' },
    { agentId: VIDEO_STUDIO_AGENT_ID, maximal: false, outputFormat: 'artifact' },
  ])('keeps progress guidance in the assembled Agent surface ($agentId, maximal=$maximal, output=$outputFormat)', async ({ agentId, maximal, outputFormat }) => {
    const uid = `runner-progress-surface-${agentId}`;
    await configureUser(uid);
    const paths = await import('../../../src/main/paths');
    const { normalizeAgent } = await import('../../../src/main/features/agents');
    const { _buildAgentInGroupSystemPromptForTest } = await import('../../../src/main/features/group_chat/bus');
    const { AGENT_FALLBACK_TOOL_GROUP_IDS } = await import('../../../src/main/model/core-agent/tool-catalog');
    const systemSkills = await import('../../../src/main/features/system_skills');
    await systemSkills.reconcileAllForUser(uid);
    const root = path.resolve(__dirname, '../../../resources/builtin/marketplace/agents', agentId);
    const agent = normalizeAgent(JSON.parse(fs.readFileSync(path.join(root, 'agent.json'), 'utf8')), 'builtin')!;
    const sourceSkills = path.join(root, 'skills');
    // Only the manifests enter this surface; no scripts/assets need installing.
    for (const skill of fs.existsSync(sourceSkills) ? fs.readdirSync(sourceSkills) : []) {
      const manifest = path.join(sourceSkills, skill, 'SKILL.md');
      if (!fs.existsSync(manifest)) continue;
      const dest = path.join(paths.userMarketplaceAgentSkillsDir(uid, agentId), skill);
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(manifest, path.join(dest, 'SKILL.md'));
    }
    const effectiveOutputFormat = outputFormat ?? agent.output_format;
    const base = await _buildAgentInGroupSystemPromptForTest({ ...agent, output_format: effectiveOutputFormat }, tmpDir, 'en');
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: `gmember-progress-surface-${agentId}`, userId: uid, agentId,
      systemPrompt: base, skillList: agent.skill_list,
      // Largest resident built-in workflow + every eligible fallback group.
      toolList: maximal ? [...AGENT_FALLBACK_TOOL_GROUP_IDS] : agent.tool_list,
    });
    const prompt = built.resolvedSystemPrompt;
    const richOutput = effectiveOutputFormat !== 'text' && effectiveOutputFormat !== 'markdown_only';
    expect(prompt.includes('**`:::dashboard`**')).toBe(richOutput);
    expect(prompt.includes('**`create_artifact`** is a sandboxed app')).toBe(richOutput);
    expect(prompt.match(/These updates are not final replies/g)).toHaveLength(1);
    expect(prompt).not.toContain('before the first tool call');
    expect(prompt).not.toContain('Once you output, your turn is done.');
    expect(prompt).toContain('Resolve inputs before dependent work');
    expect(prompt).toContain('<handback reason="capability_boundary" />');
    expect(prompt).not.toContain('completed_handoff');
    if (maximal) expect(prompt).toContain('## Available skills (skills)');
    expect(prompt.indexOf('These updates are not final replies')).toBeLessThan(prompt.indexOf('## Runtime injection'));
    expect(prompt.lastIndexOf('## User language')).toBeGreaterThan(prompt.indexOf('## Runtime injection'));
    expect(prompt).not.toMatch(/\$(?:workflow|inputs_schema|input_channel_protocol|plan_interaction_hint)/);
    const toolChars = JSON.stringify(built.toolDefs).length;
    const combined = prompt.length + built.turnEphemeral.length + toolChars;
    console.log(`[agent-effective-progress-surface] ${agent.name} output=${outputFormat ?? agent.output_format ?? 'auto'}: system=${prompt.length}, ephemeral=${built.turnEphemeral.length}, tools=${toolChars}, combined=${combined}`);
    // Preserve this historical character measurement, including ephemeral and
    // maximal explicit loading. The uniform default-initial token acceptance
    // lives in agent-initial-overhead.test.ts and excludes those later controls.
  });

  it('defers unbound Commander project tasks and exposes bound reads without injecting backlog records', async () => {
    const uid = 'runner-project-task-context-gate';
    await configureUser(uid);
    const systemSkills = await import('../../../src/main/features/system_skills');
    await systemSkills.reconcileAllForUser(uid);
    const { buildRunner } = await loadRunner();

    const nonProject = await buildRunner({
      sessionId: 'gconv-project-task-gate-none',
      userId: uid,
      cid: 'conversation-without-project',
    });
    const projects = await import('../../../src/main/features/projects');
    const tasks = await import('../../../src/main/features/project_tasks');
    const created = await projects.createProject(uid, 'On-demand backlog');
    if (!created.ok) throw new Error('project fixture failed');
    await tasks.createTask(uid, created.project.project_id, { content: 'BACKLOG_NOT_IN_PROMPT' });
    const project = await buildRunner({
      sessionId: 'gconv-project-task-gate-project',
      userId: uid,
      cid: 'conversation-in-project',
      projectId: created.project.project_id,
    });

    expect(nonProject.resolvedSystemPrompt).not.toContain('**todo-tasks**');
    expect(nonProject.toolDefs.map((tool) => tool.name)).not.toContain('todo_tasks');
    expect(nonProject.resolvedSystemPrompt).toContain('`management.todos`');
    expect(nonProject.resolvedSystemPrompt).toContain('`todo_tasks` —');
    expect(nonProject.turnEphemeral).not.toContain('## Project status');

    expect(project.resolvedSystemPrompt).not.toContain('**todo-tasks**');
    expect(project.toolDefs.map((tool) => tool.name)).toContain('todo_tasks');
    expect(project.toolDefs.map((tool) => tool.name)).not.toContain('project_tasks');
    expect((project.runner as any).tools.has('project_tasks')).toBe(false);
    expect(project.resolvedSystemPrompt).not.toContain('## Project status');
    expect(project.turnEphemeral).not.toContain('## Project status');
    expect(project.resolvedSystemPrompt + project.turnEphemeral).not.toContain('BACKLOG_NOT_IN_PROMPT');
    const listed = await (project.runner as any).tools.get('todo_tasks').execute({ action: 'list' }, { state: {} });
    expect(JSON.parse(listed.content).tasks).toContainEqual(expect.objectContaining({ content: 'BACKLOG_NOT_IN_PROMPT' }));

    const chats = await import('../../../src/main/features/chats');
    const existing = await chats.createConversation(uid, { title: 'Ordered project work', projectId: created.project.project_id });
    const withOpenWork = await buildRunner({
      sessionId: 'gconv-existing-project-work',
      userId: uid,
      cid: existing.conversation_id,
      projectId: created.project.project_id,
    });
    expect(withOpenWork.turnEphemeral).toContain('Actionable to-dos by due-date priority:');
    expect(withOpenWork.turnEphemeral).toMatch(/top to bottom[^\n]*\x60todo_tasks\x60 list order/);
    expect(withOpenWork.resolvedSystemPrompt).not.toContain('Actionable to-dos by due-date priority:');
    expect(nonProject.turnEphemeral).not.toContain('Actionable to-dos by due-date priority:');
  });

  it('stamps an automation handoff note the turn shows whole as already read, and only then', async () => {
    const uid = 'runner-automation-note-seed';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const chats = await import('../../../src/main/features/chats');
    const autoTasks = await import('../../../src/main/features/auto_tasks');
    const created = await autoTasks.createTask(uid, {
      content: 'Compare this week with last week', schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    if (!created.ok) throw new Error(created.error);
    const notePath = autoTasks.handoffNotePath(uid, created.task);
    fs.mkdirSync(path.dirname(notePath), { recursive: true });
    fs.writeFileSync(notePath, '# Week 41\nTotal 1,280 orders\n');
    const run = await chats.createConversation(uid, { title: 'Weekly digest', originAutoTaskId: created.task.id });
    await autoTasks.recordRunStart(uid, created.task.id, run.conversation_id, '2026-10-21T09:00:00.000Z');

    const built = await buildRunner({ sessionId: 'gconv-automation-note-seed', userId: uid, cid: run.conversation_id });
    expect(built.turnEphemeral).toContain('## This automation run');
    // The stamp carries the digest edit_file computes, so a note rewritten by
    // a command before the edit is still rejected as stale.
    const digest = `sha256:${createHash('sha256').update(fs.readFileSync(notePath, 'utf8'), 'utf8').digest('hex')}`;
    expect(built.initialReadFileState?.get(notePath)).toEqual({
      mtimeMs: fs.statSync(notePath).mtimeMs, size: fs.statSync(notePath).size, hash: digest,
    });
    expect([...built.initialReadFileState!.keys()]).toEqual([notePath]);

    // A note the turn had to cut is not stamped: its tail was never shown.
    fs.writeFileSync(notePath, 'detail '.repeat(400));
    const cut = await buildRunner({ sessionId: 'gconv-automation-note-seed-cut', userId: uid, cid: run.conversation_id });
    expect(cut.turnEphemeral).toContain('[cut; read the file for the rest]');
    expect(cut.initialReadFileState).toBeUndefined();
    // An ordinary conversation seeds nothing.
    const plain = await buildRunner({ sessionId: 'gconv-automation-note-seed-plain', userId: uid, cid: 'plain-conversation' });
    expect(plain.initialReadFileState).toBeUndefined();
  });

  it('lets non-project Commander read another project without gaining write access', async () => {
    // Plan §6, second phase R1-R4 (2026-11-18): read-only outside the project.
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-unbound-project-tasks';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const tasks = await import('../../../src/main/features/project_tasks');
    const goals = await import('../../../src/main/features/project_goal');
    const project = await projects.createProject(uid, 'PRIVATE_PROJECT');
    if (!project.ok) throw new Error('project fixture failed');
    const privateTask = await tasks.createTask(uid, project.project.project_id, { content: 'PRIVATE_PROJECT_TASK' });
    if (!privateTask.ok) throw new Error('task fixture failed');
    expect((await tasks.updateTask(uid, project.project.project_id, privateTask.task.id,
      { status: 'review', note: 'List in q4-list.xlsx' })).ok).toBe(true);
    expect((await goals.saveProjectGoal(uid, project.project.project_id,
      { goal: 'Reach 100k a month', success_criteria: ['Two months at 100k'] }, 'ui')).ok).toBe(true);
    const chats = await import('../../../src/main/features/chats');
    await chats.createConversation(uid, { conversationId: 'outside-project', title: 'Direct work' });
    const before = await tasks.listTasks(uid, project.project.project_id);
    const names = vi.spyOn(projects, 'listProjectNameRows');
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gconv-unbound-project-tasks', userId: uid, cid: 'outside-project' });
    // Building the turn lists no projects; only a read the model asks for does.
    expect(names).not.toHaveBeenCalled();
    const tools = (built.runner as any).tools;
    expect(built.runner.getActiveToolDefinitions().map(tool => tool.name)).not.toContain('todo_tasks');
    expect(built.turnEphemeral).not.toContain('## Global open work');
    const projectFacts = 'goal and to-dos';
    expect(built.turnEphemeral).toContain(`When the user asks how another project is going, read its ${projectFacts} with todo_tasks`);
    expect(built.turnEphemeral).toContain('and any goal and success criteria');
    expect(built.turnEphemeral).not.toContain('Commander can manage the project it creates');
    expect(built.turnEphemeral.match(/## Global to-do scope/g)).toHaveLength(1);
    const context = { workingDir: tmpDir, state: {} };
    expect((await tools.get('tool_load').execute({ groups: ['management.todos'] }, context)).isError).toBeFalsy();
    expect(built.runner.getActiveToolDefinitions().map(tool => tool.name)).not.toContain('project_setup');
    const tool = tools.get('todo_tasks');
    expect(tool.description).toContain(`or read another project's ${projectFacts}`);
    expect(tool.inputSchema.properties.project.description).toContain('For list and get only');
    expect(tool.inputSchema.properties.action.enum).toContain('list_projects');
    const call = async (request: Record<string, unknown>) => {
      const result = await tool.execute(request, context);
      return { isError: !!result.isError, body: JSON.parse(result.content) };
    };
    // Global work is unchanged.
    const created = (await call({ action: 'create', project: '__global__', content: 'Global work' })).body;
    expect(created).toMatchObject({ ok: true, outcome: 'task_created' });
    expect((await call({ action: 'complete', task_id: created.task.id })).isError).toBe(false);
    expect(await tasks.getTask(uid, '', created.task.id)).toMatchObject({ status: 'done' });
    // Reads of another project, by name or id, with its goal.
    expect((await call({ action: 'list_projects' })).body.projects)
      .toEqual(expect.arrayContaining([expect.objectContaining({ project_id: project.project.project_id, name: 'PRIVATE_PROJECT' })]));
    const listed = await call({ action: 'list', project: 'PRIVATE_PROJECT' });
    expect(listed.isError).toBe(false);
    expect(listed.body.tasks.map((task: any) => task.content)).toEqual(['PRIVATE_PROJECT_TASK']);
    expect(listed.body.project).toMatchObject({ project_id: project.project.project_id, name: 'PRIVATE_PROJECT' });
    expect(listed.body.project.goal).toEqual({ goal: 'Reach 100k a month', success_criteria: ['Two months at 100k'], status: 'active' });
    const got = await call({ action: 'get', project: project.project.project_id, task_id: privateTask.task.id });
    expect(got.body.task).toMatchObject({ content: 'PRIVATE_PROJECT_TASK', status: 'review', note: 'List in q4-list.xlsx' });
    expect(Object.hasOwn(got.body.project, 'goal')).toBe(true);
    // Every write to it is refused with the confirmed receipt, and nothing changes.
    for (const request of [
      { action: 'create', project: project.project.project_id, content: 'Forbidden' },
      { action: 'update', project: 'PRIVATE_PROJECT', task_id: privateTask.task.id, status: 'done' },
      { action: 'complete', project: 'PRIVATE_PROJECT', task_id: privateTask.task.id },
      { action: 'delete', project: 'PRIVATE_PROJECT', task_id: privateTask.task.id },
      { action: 'add_attachment', project: 'PRIVATE_PROJECT', task_id: privateTask.task.id, source_path: path.join(tmpDir, 'x.txt') },
    ]) {
      const refused = await call(request);
      expect(refused.isError, JSON.stringify(request)).toBe(true);
      expect(refused.body).toMatchObject({ ok: false, error: 'project_read_only',
        message: "Another project's to-dos are read-only here; changing them requires a conversation in that project." });
    }
    // A project task id without the project is still not a global task; unknown projects fail.
    expect((await call({ action: 'get', task_id: privateTask.task.id })).isError).toBe(true);
    expect((await call({ action: 'list', project: 'missing-project' })).body).toMatchObject({ ok: false, error: 'project_not_found' });
    // Programmatic reads use the same executor; programmatic writes stay refused.
    const program = tools.get('run_program');
    const read = await program.execute({ code: 'const result = await tools.todo_tasks({action:"get",project:"PRIVATE_PROJECT",task_id:"' + privateTask.task.id + '"}); json(result);' }, context);
    expect(read.content).toContain('PRIVATE_PROJECT_TASK');
    const write = await program.execute({ code: 'const result = await tools.todo_tasks({action:"complete",project:"PRIVATE_PROJECT",task_id:"' + privateTask.task.id + '"}); json(result);' }, context);
    expect(write.content).toContain('project_read_only');
    expect(await tasks.listTasks(uid, project.project.project_id)).toEqual(before);
    // Nothing from another project is injected without a read.
    expect(built.resolvedSystemPrompt + built.turnEphemeral).not.toContain('PRIVATE_PROJECT_TASK');
    names.mockRestore();
  }, 60_000); // Includes cold runner loading and QuickJS bridge startup.

  it('keeps a non-project named Agent on global to-dos with the original scope sentence', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-unbound-agent-tasks';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const project = await projects.createProject(uid, 'PRIVATE_PROJECT');
    if (!project.ok) throw new Error('project fixture failed');
    const chats = await import('../../../src/main/features/chats');
    await chats.createConversation(uid, { conversationId: 'outside-agent', title: 'Agent work' });
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gmember-unbound-agent', userId: uid, cid: 'outside-agent',
      agentId: 'a_writer', outputDelivery: 'final' } as any);
    expect(built.turnEphemeral).toContain('Project to-dos require a conversation in that project, except that Commander can manage the project it creates for this conversation during this turn immediately.');
    expect(built.turnEphemeral).not.toContain('When the user asks how another project is going');
  });

  it('keeps shared member discovery absent from each public global and private turn', async () => {
    const uid = 'runner-todo-local-scope';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const created = await projects.createProject(uid, 'Member assignment');
    if (!created.ok) throw new Error('project fixture failed');
    const projectId = created.project.project_id;
    const { buildRunner } = await loadRunner();
    const memberSchema = async (boundProject?: string) => {
      const built = await buildRunner({ sessionId: 'gconv-member-scope', userId: uid, projectId: boundProject });
      return (built.runner as any).tools.get('todo_tasks').inputSchema;
    };
    for (const boundProject of [undefined, projectId]) {
      const schema = await memberSchema(boundProject);
      expect(schema.properties.action.enum).not.toContain('list_members');
      expect(schema.properties).not.toHaveProperty('assignee_uid');
    }

  });

  it('preserves bound Agent backlog access and rejects other scopes', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-project-target-boundaries';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const tasks = await import('../../../src/main/features/project_tasks');
    const first = await projects.createProject(uid, 'A');
    const second = await projects.createProject(uid, 'B');
    if (!first.ok || !second.ok) throw new Error('project fixture failed');
    const { buildRunner } = await loadRunner();
    const context = { state: {} };
    const agentTask = await tasks.createTask(uid, first.project.project_id, { content: 'AGENT_BACKLOG_ON_DEMAND' });
    if (!agentTask.ok) throw new Error('agent task fixture failed');
    const agent = await buildRunner({
      sessionId: 'gmember-project-target-agent', userId: uid, agentId: 'reader', cid: 'agent-result',
      projectId: first.project.project_id, toolList: [],
    });
    const agentRunner = agent.runner as any;
    const bound = agentRunner.tools.get('todo_tasks');
    const automation = agentRunner.tools.get('auto_tasks');
    expect(agent.runner.getActiveToolDefinitions().map((tool) => tool.name)).toContain('auto_tasks');
    const scheduled = await automation.execute({ action: 'create', content: 'Daily report', schedule: { type: 'daily', hour: 9, minute: 0 }, enabled: false }, context);
    expect(scheduled.isError).toBe(false);
    const autoTasks = await import('../../../src/main/features/auto_tasks');
    expect(await autoTasks.getTask(uid, JSON.parse(scheduled.content).taskId)).toMatchObject({ project_id: first.project.project_id, enabled: false });
    expect((await automation.execute({ action: 'list', project_id: '__global__' }, context)).isError).toBe(true);
    expect(agent.resolvedSystemPrompt + agent.turnEphemeral).not.toContain('AGENT_BACKLOG_ON_DEMAND');
    expect(JSON.parse((await bound.execute({ action: 'list' }, context)).content).tasks)
      .toContainEqual(expect.objectContaining({ content: 'AGENT_BACKLOG_ON_DEMAND' }));
    expect(agent.runner.getActiveToolDefinitions().map((tool) => tool.name)).toContain('todo_tasks');
    expect(bound.inputSchema.properties.action.enum).toEqual(['list', 'get', 'create', 'update', 'complete', 'add_attachment', 'delete']);
    expect(bound.inputSchema.properties).not.toHaveProperty('assignee_uid');
    expect((await bound.execute({ action: 'update', task_id: agentTask.task.id, status: 'review' }, context)).isError).toBeFalsy();
    expect(await tasks.getTask(uid, first.project.project_id, agentTask.task.id)).toMatchObject({ status: 'review' });
    expect(await tasks.getTask(uid, first.project.project_id, agentTask.task.id)).not.toHaveProperty('origin_cid');
    expect((await bound.execute({ action: 'complete', task_id: agentTask.task.id }, context)).isError).toBeFalsy();
    expect((await tasks.getTask(uid, first.project.project_id, agentTask.task.id))?.status).toBe('done');
    expect((await bound.execute({ action: 'update', task_id: agentTask.task.id, status: 'todo', owner: 'other' }, context)).isError).toBe(true);
    expect((await bound.execute({ action: 'update', task_id: agentTask.task.id, status: 'todo', project: second.project.project_id }, context)).isError).toBe(true);
    expect((await tasks.getTask(uid, first.project.project_id, agentTask.task.id))?.status).toBe('done');
    expect(bound.inputSchema.properties.project).toBeUndefined();
    const added = await bound.execute({ action: 'create', content: 'Agent-created item' }, context);
    expect(added.isError).toBeFalsy();
    const addedId = JSON.parse(added.content).task.id;
    expect(await tasks.getTask(uid, first.project.project_id, addedId)).toMatchObject({ content: 'Agent-created item' });
    expect(await tasks.getTask(uid, first.project.project_id, addedId)).not.toHaveProperty('origin_cid');
    expect((await bound.execute({ action: 'update', task_id: addedId, content: 'Edited by Agent\nNew detail' }, context)).isError).toBeFalsy();
    expect(await tasks.getTask(uid, first.project.project_id, addedId)).toMatchObject({ content: 'Edited by Agent\nNew detail' });
    for (const project of [second.project.project_id, '__global__']) {
      expect((await bound.execute({ action: 'create', content: 'forbidden', project }, context)).isError).toBe(true);
    }
    const activeBeforeRetiredLoad = agent.runner.getActiveToolDefinitions().map(tool => tool.name);
    const retiredLoad = await agentRunner.tools.get('tool_load').execute({ groups: ['management.projects'] }, context);
    expect(retiredLoad.isError).toBe(true);
    expect(JSON.parse(retiredLoad.content)).toMatchObject({
      ok: false, error: 'E_TOOL_GROUP_INVALID', unavailable: ['management.projects'],
    });
    expect(agent.runner.getActiveToolDefinitions().map(tool => tool.name)).toEqual(activeBeforeRetiredLoad);
    // The bound backlog remains active and cannot be redundantly loaded.
    expect((await agentRunner.tools.get('tool_load').execute({ groups: ['management.todos'] }, context)).isError).toBe(true);
    expect(agent.runner.getActiveToolDefinitions().map(tool => tool.name)).toEqual(activeBeforeRetiredLoad);
    const unboundAgent = await buildRunner({ sessionId: 'gmember-unbound-reader', userId: uid, agentId: 'reader', toolList: [] });
    const globalTools = (unboundAgent.runner as any).tools;
    expect((await globalTools.get('tool_load').execute({ groups: ['management.todos', 'management.automation'] }, context)).isError).toBeFalsy();
    const globalTodo = globalTools.get('todo_tasks');
    const createdGlobal = JSON.parse((await globalTodo.execute({ action: 'create', content: 'Global work' }, context)).content);
    expect(createdGlobal.ok).toBe(true);
    expect(await tasks.getTask(uid, '', createdGlobal.task.id)).toMatchObject({ content: 'Global work' });
    expect((await globalTodo.execute({ action: 'complete', task_id: createdGlobal.task.id, project: '__global__' }, context)).isError).toBeFalsy();
    expect((await tasks.getTask(uid, '', createdGlobal.task.id))?.status).toBe('done');
    const foreign = await tasks.createTask(uid, second.project.project_id, { content: 'OTHER_PROJECT_TASK' });
    if (!foreign.ok) throw new Error('foreign task fixture failed');
    const projectCommander = await buildRunner({
      sessionId: 'gconv-project-target-boundaries', userId: uid, projectId: first.project.project_id,
    });
    for (const tool of [bound, (projectCommander.runner as any).tools.get('todo_tasks')]) {
      const listed = JSON.parse((await tool.execute({ action: 'list' }, context)).content).tasks;
      expect(listed).not.toContainEqual(expect.objectContaining({ id: createdGlobal.task.id }));
      expect(listed).not.toContainEqual(expect.objectContaining({ id: foreign.task.id }));
      for (const task_id of [createdGlobal.task.id, foreign.task.id]) {
        expect((await tool.execute({ action: 'get', task_id }, context)).isError).toBe(true);
        expect((await tool.execute({ action: 'complete', task_id }, context)).isError).toBe(true);
      }
      expect((await tool.execute({ action: 'list', project: '__global__' }, context)).isError).toBe(true);
    }
    expect(await tasks.getTask(uid, second.project.project_id, foreign.task.id)).toMatchObject({ status: 'todo' });
    expect(await tasks.getTask(uid, '', createdGlobal.task.id)).toMatchObject({ status: 'done' });
    for (const input of [
      { action: 'get', task_id: agentTask.task.id },
      { action: 'complete', task_id: agentTask.task.id },
      { action: 'create', content: 'forbidden', project: first.project.project_id },
    ]) expect((await globalTodo.execute(input, context)).isError).toBe(true);
    expect((await tasks.getTask(uid, first.project.project_id, agentTask.task.id))?.status).toBe('done');
    const auto = JSON.parse((await globalTools.get('auto_tasks').execute({ action: 'create', content: 'Global automation', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 } }, context)).content);
    expect(auto.ok).toBe(true);
    const autoStore = await import('../../../src/main/features/auto_tasks');
    expect(await autoStore.getTask(uid, auto.taskId)).not.toHaveProperty('project_id');

  });

  it('learns privately in Commander review and exposes only lookup in later Commander tasks', async () => {
    const uid = 'commander-learning';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const build = async (sessionId: string, agentId = '', review = false) => {
      const { runner } = await buildRunner({ sessionId, userId: uid, agentId,
        ...(review ? { reflectionMemoryProjectIds: ['p_one'], reflectionWindows: [] } : {}) });
      return runner as any;
    };
    const review = await build('reflect-commander', '', true);
    expect(review.getActiveToolDefinitions().map((tool: any) => tool.name).sort())
      .toEqual(['chat_history', 'cross_session_memory', 'metacognition', 'skill_manage']);
    const skill = review.tools.get('skill_manage');
    expect(skill).toBeDefined();
    expect(skill.inputSchema.properties.action.enum.sort()).toEqual(['create', 'list', 'patch', 'read']);
    const invoke = (tool: any, input: object) => tool.execute(input, { state: {} });
    const id = 'coordinate';
    expect((await invoke(skill, { action: 'list' })).content).toBe('Private learned skills: 0');
    const created = await invoke(skill, { action: 'create', id, name: 'Handoff', description: 'When dispatching', body: 'check delivery' });
    expect(created.content).toContain('Skill created: coordinate');
    expect((await invoke(skill, { action: 'patch', id, old_string: 'delivery', new_string: 'handoff' })).isError).toBeFalsy();
    expect((await invoke(skill, { action: 'delete', id })).isError).toBe(true);
    const task = await build('gconv-commander');
    expect(task.getActiveToolDefinitions().map((t: any) => t.name)).toContain('skill_manage');
    const read = task.tools.get('skill_manage');
    expect((await invoke(read, { action: 'list' })).content).toContain('Private learned skills: 1');
    expect(Object.keys(read.inputSchema.properties).sort()).toEqual(['action', 'id']);
    expect((await invoke(read, { action: 'patch', id, old_string: 'check', new_string: 'skip' })).isError).toBe(true);
    const prompt = await task.buildSystemPromptWithEvolution('base');
    expect(prompt).toContain('When dispatching');
    expect(prompt).not.toContain('check handoff');
    expect((await invoke(read, { action: 'read', id })).content).toContain('check handoff');
    const components = await import('../../../src/main/features/component_enabled');
    components.setSkillEnabled(uid, id, false);
    expect((await invoke(read, { action: 'list' })).content).toBe('Private learned skills: 0');
    expect((await invoke(read, { action: 'read', id })).isError).toBe(true);
    expect(await task.buildSystemPromptWithEvolution('base')).not.toContain('When dispatching');
    components.setSkillEnabled(uid, id, true);
    const named = await build('reflect-named', 'writer', true);
    expect((await invoke(named.tools.get('skill_manage'), { action: 'read', id })).isError).toBe(true);
    const memory = named.tools.get('cross_session_memory');
    expect(memory.inputSchema.properties.action.enum).toEqual(['read', 'search']);
    expect((await invoke(memory, { action: 'search', target: 'user', query: 'preferences' })).isError).toBeFalsy();
    expect((await invoke(memory, { action: 'search', target: 'project', project_id: 'p_one', query: 'secret' })).isError).toBe(true);
    for (const action of ['add', 'replace', 'remove', 'batch', 'list']) {
      expect((await invoke(memory, { action, target: 'project', project_id: 'p_one', content: 'forged' })).isError).toBe(true);
    }
    expect((await build('gworker-anon')).tools.has('skill_manage')).toBe(false);
    expect((await build('gmember-reserved', '_default')).tools.has('skill_manage')).toBe(false);
    await configureUser('another-learning-owner');
    expect((await invoke(read, { action: 'read', id })).isError).toBe(true);
  });

  it('keeps reflection on its fixed tools and skips ordinary Skills even under legacy rollback', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'legacy';
    const uid = 'runner-reflection-fixed-surface';
    await configureUser(uid);
    const paths = await import('../../../src/main/paths');
    const ordinarySkillRoot = path.join(paths.userSkillsDir(uid), 'ordinary-reflection-skill');
    fs.mkdirSync(ordinarySkillRoot, { recursive: true });
    fs.writeFileSync(
      path.join(ordinarySkillRoot, 'SKILL.md'),
      [
        '---',
        'name: ordinary-reflection-skill',
        'description: This ordinary Skill must not load in reflection.',
        '---',
        'Use read_files and bash to perform ordinary task work.',
      ].join('\n'),
    );
    const advertised = vi.fn();
    const { buildRunner } = await loadRunner();

    const namedAgent = await buildRunner({
      sessionId: 'reflect-fixed-named-agent',
      userId: uid,
      agentId: 'reflection-agent',
      skillList: ['ordinary-reflection-skill'],
      onSkillAdvertised: advertised,
    });
    const namedRunner = namedAgent.runner as unknown as {
      tools: Map<string, unknown>;
      getActiveToolDefinitions(): Array<{ name: string }>;
    };
    const namedActiveNames = namedRunner.getActiveToolDefinitions().map((tool) => tool.name).sort();

    expect(namedAgent.toolSurfaceMode).toBe('scoped');
    expect(namedActiveNames).toEqual(['metacognition', 'skill_manage']);
    expect(namedActiveNames).not.toContain('run_program');
    expect(namedAgent.toolDefs.map((tool) => tool.name)).toEqual(namedActiveNames);
    expect([...namedRunner.tools.keys()].sort()).toEqual(namedActiveNames);
    expect(namedAgent.resolvedSystemPrompt).not.toContain('ordinary-reflection-skill');
    expect(namedAgent.skillDisplayNameById.size).toBe(0);
    expect(namedAgent.skillMetadataByReadRef.size).toBe(0);
    expect(advertised).not.toHaveBeenCalled();

    const defaultAgent = await buildRunner({
      sessionId: 'reflect-fixed-default-agent',
      userId: uid,
    });
    const defaultActiveNames = (
      defaultAgent.runner as unknown as { getActiveToolDefinitions(): Array<{ name: string }> }
    ).getActiveToolDefinitions().map((tool) => tool.name);
    expect(defaultAgent.toolSurfaceMode).toBe('scoped');
    expect(defaultActiveNames).toEqual(['metacognition']);
    expect(defaultActiveNames).not.toContain('run_program');
    expect(defaultAgent.toolDefs.map((tool) => tool.name)).toEqual(defaultActiveNames);
  });

  it('imports owner-only Studio runtimes only for their matching Agent', async () => {
    const uid = 'runner-owner-studio-imports';
    await configureUser(uid);
    const videoModuleLoads = vi.fn();
    const videoOptions = vi.fn();
    const imageModuleLoads = vi.fn();
    vi.doMock('../../../src/main/model/core-agent/video-studio-tool', () => {
      videoModuleLoads();
      return {
        createVideoStudioTool: (opts: unknown) => { videoOptions(opts); return ({
          name: 'video_studio',
          description: 'Test owner-only VideoStudio runtime.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { return { content: 'ok' }; },
        }); },
      };
    });
    vi.doMock('../../../src/main/model/core-agent/image-studio-tool', () => {
      imageModuleLoads();
      return {
        createImageStudioTool: () => ({
          name: 'image_studio',
          description: 'Test owner-only ImageStudio runtime.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { return { content: 'ok' }; },
        }),
      };
    });

    const { buildRunner } = await loadRunner();
    const ordinary = await buildRunner({
      sessionId: 'gmember-owner-studio-ordinary',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      toolList: ['media'],
    });
    expect(videoModuleLoads).not.toHaveBeenCalled();
    expect(imageModuleLoads).not.toHaveBeenCalled();
    expect(ordinary.toolDefs.map((tool) => tool.name)).not.toContain('video_studio');
    expect(ordinary.toolDefs.map((tool) => tool.name)).not.toContain('image_studio');

    const image = await buildRunner({
      sessionId: 'gmember-owner-studio-image',
      userId: uid,
      agentId: IMAGE_STUDIO_AGENT_ID,
      toolList: ['media.image'],
    });
    expect(imageModuleLoads).toHaveBeenCalledTimes(1);
    expect(videoModuleLoads).not.toHaveBeenCalled();
    expect(image.toolDefs.map((tool) => tool.name)).toContain('image_studio');

    const referenceRoots = [path.join(tmpDir, 'referenced-attachments')];
    const runtimeRoots: string[] = [];
    const currentUserMessage = { text: '<msg from="user">approve</msg>' };
    const video = await buildRunner({
      sessionId: 'gmember-owner-studio-video',
      currentUserMessage,
      userId: uid,
      agentId: VIDEO_STUDIO_AGENT_ID,
      toolList: ['media.video'],
      readOnlyExtraRoots: referenceRoots,
      runtimeReadOnlyRoots: runtimeRoots,
    });
    expect(videoModuleLoads).toHaveBeenCalledTimes(1);
    expect(video.toolDefs.map((tool) => tool.name)).toContain('video_studio');
    expect(videoOptions.mock.calls[0][0].readOnlyExtraRoots).toEqual(referenceRoots);
    expect(videoOptions.mock.calls[0][0].runtimeReadOnlyRoots).toBe(runtimeRoots);
    expect(videoOptions.mock.calls[0][0].currentUserMessage).toBe(currentUserMessage);
    expect(videoOptions.mock.calls[0][0].extraRoots || []).not.toContain(referenceRoots[0]);
  });

  it('applies account mode and target-scoped task approval to registered web_fetch metadata requests', async () => {
    const uid = 'runner-public-metadata';
    await configureUser(uid);
    const permissions = await import('../../../src/main/features/permissions');
    const gate = await import('../../../src/main/model/core-agent/bash-permissions');
    const transport = await import('../../../src/main/util/proxy-dispatcher');
    const download = vi.spyOn(transport, 'downloadBinaryWithProxyPolicy')
      .mockResolvedValue({ status: 200, body: Buffer.from('{"version":"1.2.3"}') });
    const pending = vi.fn();
    let decision: 'deny' | 'allow_once' | 'allow_run' | undefined = 'deny';
    gate._setBroadcastForTest((channel, payload) => {
      if (channel !== 'bash:permission') return;
      const info = payload as import('../../../src/main/model/core-agent/bash-permissions').BashPermissionInfo;
      pending(info);
      if (decision) gate.respond(info.request_id, decision);
    });
    try {
      const { buildRunner } = await loadRunner();
      const built = await buildRunner({ sessionId: 'gconv-public-metadata', userId: uid, cid: 'public-metadata' });
      const fetchTool = (built.runner as unknown as { tools: Map<string, import('#core-agent').AgentTool> }).tools.get('web_fetch')!;
      const url = 'https://registry.npmjs.org/react/latest';
      const differentUrl = 'https://api.github.com/repos/example/project/git/ref/heads/release';
      // Fresh tool state avoids conflating a cached response with an active approval.
      const fetchMetadata = (target: string) => fetchTool.execute({ url: target }, { state: {} });
      permissions.setLocalExecMode('workspace_approval');
      const denied = await fetchMetadata(url);
      expect(denied.content).toContain('E_WEB_FETCH_PERMISSION_DENIED');
      expect(pending).toHaveBeenCalledWith(expect.objectContaining({
        subject: url, can_allow_run: true, reasons: ['network_egress'],
      }));
      expect(download).not.toHaveBeenCalled();

      decision = 'allow_once';
      await expect(fetchMetadata(url)).resolves.toMatchObject({ webSourceUrl: url });
      expect(pending).toHaveBeenCalledTimes(2);
      expect(download).toHaveBeenCalledTimes(1);

      decision = 'allow_run';
      await expect(fetchMetadata(url)).resolves.toMatchObject({ webSourceUrl: url });
      expect(pending).toHaveBeenCalledTimes(3);
      await expect(fetchMetadata(url)).resolves.toMatchObject({ webSourceUrl: url });
      expect(pending).toHaveBeenCalledTimes(3);
      expect(download.mock.calls.map(([target]) => target)).toEqual([url, url, url]);

      decision = undefined;
      const waiting = fetchMetadata(differentUrl);
      await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(4));
      const interrupted = pending.mock.lastCall?.[0];
      expect(interrupted).toMatchObject({ subject: differentUrl });
      expect(download).toHaveBeenCalledTimes(3);
      gate.cancelForCid('public-metadata');
      expect(gate.respond(interrupted.request_id, 'allow_run')).toBe(false);
      expect((await waiting).content).toContain('E_WEB_FETCH_PERMISSION_DENIED');
      expect(download).toHaveBeenCalledTimes(3);

      decision = 'deny';
      expect((await fetchMetadata(url)).content).toContain('E_WEB_FETCH_PERMISSION_DENIED');
      expect(pending).toHaveBeenCalledTimes(5);
      expect(download).toHaveBeenCalledTimes(3);

      for (const mode of ['all_files_approval', 'all_files_auto'] as const) {
        permissions.setLocalExecMode(mode);
        await expect(fetchMetadata(differentUrl)).resolves.toMatchObject({ webSourceUrl: differentUrl });
      }
      expect(pending).toHaveBeenCalledTimes(5);
      expect(download.mock.calls.map(([target]) => target)).toEqual([url, url, url, differentUrl, differentUrl]);
    } finally {
      gate._setBroadcastForTest(null);
      gate._resetForTest();
      download.mockRestore();
    }
  });

  it('exposes citation verification on the real runner surface only to its four web owners', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-citation-verifier-owners';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();

    for (const agentId of CITATION_VERIFY_AGENT_IDS) {
      const built = await buildRunner({
        sessionId: `gmember-citation-verifier-${agentId}`,
        userId: uid,
        agentId,
        toolList: ['web'],
      });
      const runner = built.runner as unknown as {
        tools: Map<string, unknown>;
        getActiveToolDefinitions(): Array<{ name: string }>;
      };
      const providerNames = runner.getActiveToolDefinitions()
        .map((tool) => tool.name)
        .sort();

      expect(providerNames, agentId).toEqual(expect.arrayContaining([
        'web_fetch',
        'research_verify_citations',
      ]));
      expect(runner.tools.has('research_verify_citations'), agentId).toBe(true);
      expect(built.toolDefs.map((tool) => tool.name).sort(), agentId).toEqual(providerNames);
    }

    const nonOwner = await buildRunner({
      sessionId: 'gmember-citation-verifier-non-owner',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      toolList: ['web'],
    });
    const nonOwnerRunner = nonOwner.runner as unknown as {
      tools: Map<string, unknown>;
      getActiveToolDefinitions(): Array<{ name: string }>;
    };
    expect(nonOwnerRunner.getActiveToolDefinitions().map((tool) => tool.name))
      .toContain('web_fetch');
    expect(nonOwnerRunner.getActiveToolDefinitions().map((tool) => tool.name))
      .not.toContain('research_verify_citations');
    expect(nonOwnerRunner.tools.has('research_verify_citations')).toBe(false);

    const commander = await buildRunner({
      sessionId: 'gconv-citation-verifier-owner-gate',
      userId: uid,
    });
    expect(commander.toolDefs.map((tool) => tool.name)).toContain('web_fetch');
    expect(commander.toolDefs.map((tool) => tool.name))
      .not.toContain('research_verify_citations');
  });

  it('lets a host-selected Connector expand a fixed Agent only for the current run', async () => {
    const uid = 'runner-runtime-connector-grant';
    await configureUser(uid);
    vi.doMock('../../../src/main/model/core-agent/connector-meta-tools', () => ({
      buildConnectorSurface: async (_opts: unknown, mode: 'full' | 'discover') => ({
        promptBlock: '## Connectors\n- notion: Notion',
        connectorDisplayNameById: new Map([['notion', 'Notion']]),
        tools: (mode === 'discover'
          ? ['list_connector_tools']
          : ['list_connector_tools', 'call_connector_tool']).map((name) => ({
          name,
          description: `Test ${name}.`,
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { return { content: 'ok' }; },
        })),
      }),
    }));
    const runtimeGrantedToolGroups: string[] = [];
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gmember-runtime-connector-grant',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      toolList: ['web'],
      richSteerEnabled: true,
      runtimeGrantedToolGroups,
    });
    const runner = built.runner as unknown as {
      activeTools(): Array<{ name: string }>;
      tools: Map<string, unknown>;
    };

    expect(built.connectorDisplayNameById.get('notion')).toBe('Notion');
    expect(built.resolvedSystemPrompt).not.toContain('## Connectors');
    expect(built.toolDefs.map((tool) => tool.name)).not.toContain('list_connector_tools');
    expect(runner.tools.has('list_connector_tools')).toBe(true);
    expect(runner.activeTools().map((tool) => tool.name)).not.toContain('list_connector_tools');
    expect(runner.tools.has('tool_load')).toBe(true);

    const lazy = await buildRunner({
      sessionId: 'gmember-runtime-connector-lazy-fallback',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      toolList: ['web'],
      richSteerEnabled: true,
    });
    const lazyRunner = lazy.runner as unknown as {
      activeTools(): Array<{ name: string }>;
      tools: Map<string, {
        execute(input: Record<string, unknown>, ctx: { state: Record<string, unknown> }): Promise<{
          content: string;
          isError?: boolean;
        }>;
      }>;
    };
    expect(lazy.resolvedSystemPrompt).not.toContain('## Connectors');
    expect(lazy.resolvedSystemPrompt).toContain('`connectors` — Connectors');
    const lazyLoad = await lazyRunner.tools.get('tool_load')!.execute(
      { groups: ['connectors'] },
      { state: {} },
    );
    expect(JSON.parse(lazyLoad.content)).toMatchObject({
      ok: true,
      newly_loaded: ['connectors'],
      loaded_group_context: {
        connectors: '## Connectors\n- notion: Notion',
      },
    });
    expect(lazyRunner.activeTools().map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'list_connector_tools',
      'call_connector_tool',
    ]));
    expect(await lazyRunner.tools.get('list_connector_tools')!.execute(
      { connector_id: 'notion' },
      { state: {} },
    ))
      .toMatchObject({ content: 'ok' });
    runtimeGrantedToolGroups.push('connectors');

    expect(runner.activeTools().map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'list_connector_tools',
      'call_connector_tool',
    ]));
    const selectedAtStart = await buildRunner({
      sessionId: 'gmember-runtime-connector-selected-at-start',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      toolList: ['web'],
      runtimeGrantedToolGroups: ['connectors'],
    });
    expect(selectedAtStart.resolvedSystemPrompt).toContain('## Connectors');
    expect(selectedAtStart.toolDefs.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'list_connector_tools',
      'call_connector_tool',
    ]));
    expect(selectedAtStart.toolDefs.map((tool) => tool.name)).toContain('tool_load');

    const editor = await buildRunner({
      sessionId: 'agent-runtime-connector-authoring',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
    });
    expect(editor.resolvedSystemPrompt).toContain('## Connectors');
    expect(editor.toolDefs.map((tool) => tool.name)).toContain('list_connector_tools');
    expect(editor.toolDefs.map((tool) => tool.name)).not.toContain('call_connector_tool');
  });

  it('keeps Connector fallback hidden when a rich-steer Agent starts with no visible connectors', async () => {
    const uid = 'runner-no-visible-connectors';
    await configureUser(uid);
    vi.doMock('../../../src/main/model/core-agent/connector-meta-tools', () => ({
      buildConnectorSurface: async () => ({
        promptBlock: '',
        connectorDisplayNameById: new Map(),
        // Rich steer retains these executors so a later explicit host
        // selection can activate a Connector without rebuilding the runner.
        tools: ['list_connector_tools', 'call_connector_tool'].map((name) => ({
          name,
          description: `Test ${name}.`,
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { return { content: 'ok' }; },
        })),
      }),
    }));
    const runtimeGrantedToolGroups: string[] = [];
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gmember-no-visible-connectors',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      // An authored dependency is still unavailable when there is no usable
      // Connector; it must not turn a dormant refresh executor model-visible.
      toolList: ['web', 'connectors'],
      richSteerEnabled: true,
      runtimeGrantedToolGroups,
    });
    const runner = built.runner as unknown as {
      activeTools(): Array<{ name: string }>;
      tools: Map<string, {
        inputSchema: {
          properties: { groups: { items: { enum: string[] } } };
        };
        execute(input: Record<string, unknown>, ctx: { state: Record<string, unknown> }): Promise<{
          content: string;
          isError?: boolean;
        }>;
      }>;
    };
    const toolLoad = runner.tools.get('tool_load')!;

    expect(built.resolvedSystemPrompt).not.toContain('`connectors` — Connectors');
    expect(toolLoad.inputSchema.properties.groups.items.enum).not.toContain('connectors');
    expect(built.toolDefs.map((tool) => tool.name)).not.toContain('list_connector_tools');
    expect(built.toolDefs.map((tool) => tool.name)).not.toContain('call_connector_tool');
    expect(runner.activeTools().map((tool) => tool.name)).not.toContain('list_connector_tools');
    expect(JSON.parse((await toolLoad.execute(
      { groups: ['connectors'] },
      { state: {} },
    )).content)).toMatchObject({
      ok: false,
      error: 'E_TOOL_GROUP_INVALID',
    });

    runtimeGrantedToolGroups.push('connectors');
    expect(runner.activeTools().map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'list_connector_tools',
      'call_connector_tool',
    ]));
  });

  it('lets a named Agent load and execute a missing Agent-dependency tool as a fallback', async () => {
    const uid = 'runner-agent-fallback-execution';
    await configureUser(uid);
    const permissions = await import('../../../src/main/features/permissions');
    const workspace = await import('../../../src/main/features/user_workspace');
    permissions.setLocalExecMode('all_files_auto');
    const workspaceDir = path.join(tmpDir, 'fallback-workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    expect(workspace.setWorkspacePath(uid, workspaceDir).ok).toBe(true);

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gmember-agent-fallback-execution',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      toolList: ['workspace.read'],
      userMessage: 'Use the selected Skill and save its result.',
    });
    const runner = built.runner as unknown as {
      activeTools(): Array<{ name: string }>;
      tools: Map<string, {
        execute: (input: unknown, ctx: unknown) => Promise<{ content: string; isError?: boolean }>;
      }>;
    };
    const ctx = { workingDir: workspaceDir, state: {}, signal: undefined };

    expect(built.toolDefs.map((tool) => tool.name)).toContain('tool_load');
    expect(built.toolDefs.map((tool) => tool.name)).not.toContain('write_file');
    expect(JSON.parse((await runner.tools.get('tool_load')!.execute(
      { groups: ['management'] },
      ctx,
    )).content)).toMatchObject({ ok: false, unavailable: ['management'] });
    expect(runner.activeTools().map((tool) => tool.name)).not.toContain('write_file');

    expect(JSON.parse((await runner.tools.get('tool_load')!.execute(
      { groups: ['workspace.write.output'] },
      ctx,
    )).content)).toMatchObject({
      ok: true,
      newly_loaded: ['workspace.write.output'],
    });
    expect(runner.activeTools().map((tool) => tool.name)).toContain('write_file');

    const write = await runner.tools.get('write_file')!.execute({
      path: 'out/fallback.txt',
      content: 'fallback executed',
    }, ctx);
    expect(write.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(workspaceDir, 'out', 'fallback.txt'), 'utf8'))
      .toBe('fallback executed');

    const nextTurn = await buildRunner({
      sessionId: 'gmember-agent-fallback-execution',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      toolList: ['workspace.read'],
      userMessage: 'Start the next user turn.',
    });
    expect(nextTurn.toolDefs.map((tool) => tool.name)).not.toContain('write_file');
    expect((nextTurn.runner as unknown as { activeTools(): Array<{ name: string }> })
      .activeTools().map((tool) => tool.name)).not.toContain('write_file');
  });

  it('lets an accepted rich-steer Skill binding become readable in the existing fixed Agent run', async () => {
    const uid = 'runner-runtime-skill-binding';
    await configureUser(uid);
    const runtimeSkillBindings = new Map<string, any>();
    const skillRoot = path.join(tmpDir, 'runtime-selected-skill');
    const skillEntry = path.join(skillRoot, 'SKILL.md');
    fs.mkdirSync(skillRoot, { recursive: true });
    fs.writeFileSync(skillEntry, '# Runtime selected\nUse this exact Skill.\n');
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gmember-runtime-skill-binding',
      userId: uid,
      agentId: CONTENT_WRITER_AGENT_ID,
      toolList: ['workspace.read'],
      runtimeSkillBindings,
    });
    const readFile = (built.runner as unknown as { tools: Map<string, any> }).tools.get('read_files');

    const before = await readFile.execute(
      { paths: [{ path: '@skill/runtime-review' }] },
      { workingDir: tmpDir, state: {} } as any,
    );
    expect(before).toMatchObject({ isError: true });
    expect(before.content).toContain('E_SKILL_NOT_AVAILABLE');

    runtimeSkillBindings.set('runtime-review', {
      id: 'runtime-review',
      name: 'Runtime review',
      root: skillRoot,
      entry: skillEntry,
      source: 'global',
    });

    const after = await readFile.execute(
      { paths: [{ path: '@skill/runtime-review' }] },
      { workingDir: tmpDir, state: {} } as any,
    );
    expect(after.isError).toBeFalsy();
    expect(after.content).toContain('## Skill runtime requirements');
    expect(after.content).toContain('Use this exact Skill.');
  });

  it('gives project follow-up guidance to final deliverers, never workers or intermediate Agents', async () => {
    const uid = 'runner-project-followup';
    await configureUser(uid);
    const chats = await import('../../../src/main/features/chats');
    const projects = await import('../../../src/main/features/projects');
    const created = await projects.createProject(uid, 'Recurring reports');
    if (!created.ok) throw new Error('project fixture failed');
    const conv = await chats.createConversation(uid, { title: 'Weekly report' });
    const cid = conv.conversation_id;
    expect((await chats.moveConversationToProject(uid, cid, created.project.project_id)).ok).toBe(true);
    const { buildRunner } = await loadRunner();
    for (const kind of ['gconv', 'gmember', 'gworker']) {
      const built = await buildRunner({
        sessionId: `${kind}-${cid}-${CONTENT_WRITER_AGENT_ID}`, userId: uid, cid,
        projectId: created.project.project_id,
        ...(kind === 'gmember' ? { agentId: CONTENT_WRITER_AGENT_ID, toolList: ['workspace.read'] } : {}),
      });
      expect(built.turnEphemeral.includes('schedule it in this reply')).toBe(kind !== 'gworker');
      expect(built.turnEphemeral).not.toContain('sentence offering a project for it');
      expect(built.turnEphemeral).not.toContain('this conversation belongs to no project');
      expect(built.resolvedSystemPrompt).not.toContain('## Keeping work going');
      expect(built.resolvedSystemPrompt).not.toContain('## Giving work a project');
    }
    const intermediate = await buildRunner({
      sessionId: `gmember-${cid}-${CONTENT_WRITER_AGENT_ID}`, userId: uid, cid,
      agentId: CONTENT_WRITER_AGENT_ID, outputDelivery: 'process',
      toolList: ['workspace.read'], projectId: created.project.project_id,
    });
    expect(intermediate.turnEphemeral).not.toContain('## Keeping work going');
    expect(intermediate.toolDefs.map(tool => tool.name)).not.toContain('create_project');
  });

  it('preloads Commander command, web, Skill search, and app navigation while mutation tools stay dormant', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-scoped-global-skill-discovery';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const commander = await buildRunner({
      sessionId: 'gconv-scoped-global-skill-discovery',
      userId: uid,
      extraTools: [
        {
          name: 'skill_search',
          description: 'Discover global Skills.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { return { content: JSON.stringify({ ok: true, rows: [] }) }; },
        },
        {
          name: 'import_skill_package',
          description: 'Import a selected package.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { throw new Error('Loading a group must not import a package'); },
        },
        {
          name: 'marketplace_search',
          description: 'Search marketplace resources.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { return { content: JSON.stringify({ ok: true, rows: [] }) }; },
        },
        {
          name: 'open_app_view',
          description: 'Stage app navigation.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { return { content: JSON.stringify({ ok: true }) }; },
        },
        {
          name: 'app_health',
          description: 'Inspect sanitized app health.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { return { content: JSON.stringify({ ok: true }) }; },
        },
      ],
    });

    const toolNames = commander.toolDefs.map((tool) => tool.name);
    expect(toolNames).toContain('skill_search');
    expect(toolNames).not.toContain('import_skill_package');
    expect(toolNames).toContain('open_app_view');
    expect(toolNames).toContain('write_file');
    for (const name of ['append_file', 'edit_file', 'apply_patch', 'library_save']) {
      expect(toolNames).not.toContain(name);
    }
    expect(toolNames).not.toContain('app_health');
    expect(toolNames).toEqual(expect.arrayContaining(['web_search', 'web_fetch']));
    expect(toolNames).toContain('bash');
    expect(toolNames).toContain('tool_load');
    expect(toolNames).toContain('run_program');
    expect(commander.toolDefs.find(tool => tool.name === 'read_files')?.description).toMatch(/\[run_program\]$/);
    expect(commander.toolDefs.find(tool => tool.name === 'web_search')?.description).toMatch(/\[run_program: conditional\]$/);
    expect(commander.toolDefs.find(tool => tool.name === 'tool_load')?.description).not.toContain('[run_program]');
    expect(commander.toolDefs.find(tool => tool.name === 'run_program')?.description).toContain('[run_program: conditional]');
    expect(toolNames).not.toContain('manage_execution_plan');
    expect(toolNames).not.toContain('marketplace_search');
    expect(toolNames).toEqual(
      commander.runner.getActiveToolDefinitions().map((tool) => tool.name).sort(),
    );
    expect(commander.resolvedSystemPrompt).toContain('## Loadable tool groups');
    expect(commander.resolvedSystemPrompt).not.toContain('Tools:');
    expect(commander.resolvedSystemPrompt).toContain('`marketplace_search` — Search the marketplace.');
    expect(commander.resolvedSystemPrompt).not.toContain('`manage_execution_plan`');
    expect(commander.resolvedSystemPrompt).not.toMatch(/execution Plan/i);
    expect(commander.resolvedSystemPrompt).toContain('`management.app`');
    expect(commander.resolvedSystemPrompt).toContain('`management.skills`');
    expect(commander.resolvedSystemPrompt).not.toContain('runtime only; not an Agent dependency');
    const directory = commander.resolvedSystemPrompt.split('## Loadable tool groups')[1].split('\n## ')[0];
    for (const name of ['bash', 'read_files', 'write_file', 'web_search', 'web_fetch', 'open_app_view']) {
      expect(directory).not.toContain(`- \`${name}\` —`);
    }
    const offered = commander.toolDefs.find(tool => tool.name === 'tool_load')!.inputSchema as any;
    for (const group of ['workspace.read', 'workspace.execute.command', 'web']) {
      expect(directory).not.toContain('`' + group + '`');
      expect(offered.properties.groups.items.enum).not.toContain(group);
    }
    expect(offered.properties.groups.items.enum).toContain('workspace.execute.session');
    expect(directory).toContain('`app_health` —');
    expect(directory).toContain('`append_file` —');
    expect(directory).not.toContain('`skill_search` —');
    expect(directory).not.toContain('Fallback only');
    expect(commander.toolDefs.find((tool) => tool.name === 'tool_load')?.description)
      .not.toContain('Fallback only');
    const initialPrompt = commander.resolvedSystemPrompt;
    expect(commander.turnEphemeral).not.toContain('## Active tool groups');
    const runner = commander.runner as unknown as {
      tools: Map<string, {
        execute: (input: unknown, ctx: unknown) => Promise<{ content: string }>;
      }>;
      getActiveToolDefinitions(): Array<{ name: string }>;
    };
    const loadResult = await runner.tools.get('tool_load')?.execute(
      { groups: ['management.skills'] },
      { workingDir: tmpDir, state: {}, signal: undefined },
    );
    expect(JSON.parse(loadResult?.content || '{}')).toMatchObject({
      ok: true,
      newly_loaded: ['management.skills'],
      newly_activated_tools: ['import_skill_package'],
    });
    const loadedNames = runner.getActiveToolDefinitions().map((tool) => tool.name);
    expect(loadedNames).toContain('skill_search');
    expect(loadedNames).toContain('import_skill_package');
    expect(loadedNames).not.toContain('marketplace_search');
    expect(loadedNames).not.toContain('app_health');
    const appLoadResult = await runner.tools.get('tool_load')?.execute(
      { groups: ['management.app'] },
      { workingDir: tmpDir, state: {}, signal: undefined },
    );
    expect(JSON.parse(appLoadResult?.content || '{}')).toMatchObject({
      ok: true,
      newly_loaded: ['management.app'],
    });
    const appLoadedNames = runner.getActiveToolDefinitions().map((tool) => tool.name);
    expect(appLoadedNames).toContain('open_app_view');
    expect(appLoadedNames).toContain('app_health');
    expect(appLoadedNames).toContain('skill_search');
    expect(appLoadedNames).not.toContain('marketplace_search');
    expect(commander.runner.getActiveToolDefinitions().find(tool => tool.name === 'app_health')?.description).toMatch(/\[run_program\]$/);
    expect(commander.resolvedSystemPrompt).toBe(initialPrompt);
  });

  it('delivers local app CSP dependencies in the loaded artifact schema before authoring', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-artifact-csp-contract';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gconv-artifact-csp-contract', userId: uid, cid: 'artifact-csp-contract',
      onArtifactCreated: () => {},
    });
    expect(built.runner.getActiveToolDefinitions().map(tool => tool.name)).not.toContain('create_artifact');
    const initialPrompt = built.resolvedSystemPrompt;
    const runner = built.runner as unknown as {
      tools: Map<string, { execute: (input: unknown, ctx: unknown) => Promise<{ isError?: boolean }> }>;
    };
    const loaded = await runner.tools.get('tool_load')!.execute(
      { groups: ['workspace.artifact'] }, { workingDir: tmpDir, state: {} },
    );
    expect(loaded.isError).toBeFalsy();
    const definition = built.runner.getActiveToolDefinitions().find(tool => tool.name === 'create_artifact')!;
    const schema = definition.inputSchema as { properties: { files: { description: string }; appType: { enum: string[] } } };
    expect(schema.properties.files.description).toMatch(/@skill\/web-app-sdk.*orkas-app\.json/);
    expect(schema.properties.files.description).toContain('Local apps receive __orkas/bridge.js');
    expect(schema.properties.files.description).toContain('unless provided or self-sizing');
    expect(schema.properties.files.description).toContain('for send/resize');
    expect(schema.properties.files.description).toContain('Allow same-origin script-src/script-src-elem');
    expect(schema.properties.files.description).toContain('keep rest of CSP');
    expect(schema.properties.appType.enum).toEqual(['local', 'web']);
    expect(built.resolvedSystemPrompt).toBe(initialPrompt);
  });

  it('does not serialize a deferred tool schema until its group is loaded', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-deferred-tool-definition';
    await configureUser(uid);
    let schemaReads = 0;
    const deferredTool = {
      name: 'marketplace_search',
      description: 'Search marketplace resources.',
      get inputSchema() {
        schemaReads += 1;
        return { type: 'object', properties: {}, additionalProperties: false };
      },
      async execute() { return { content: JSON.stringify({ ok: true }) }; },
    };
    const { buildRunner } = await loadRunner();

    const built = await buildRunner({
      sessionId: 'gconv-deferred-tool-definition',
      userId: uid,
      extraTools: [deferredTool],
    });

    expect(built.toolDefs.map((tool) => tool.name)).not.toContain('marketplace_search');
    expect(built.resolvedSystemPrompt).toContain('`marketplace_search` — Search the marketplace.');
    expect(schemaReads).toBe(0);

    const runner = built.runner as unknown as {
      tools: Map<string, {
        execute: (input: unknown, ctx: unknown) => Promise<{ content: string }>;
      }>;
      getActiveToolDefinitions(): Array<{ name: string }>;
    };
    await runner.tools.get('tool_load')?.execute(
      { groups: ['management'] },
      { workingDir: tmpDir, state: {}, signal: undefined },
    );
    expect(schemaReads).toBe(0);
    const activeNames = runner.getActiveToolDefinitions().map((tool) => tool.name);
    expect(schemaReads).toBe(1);
    expect(activeNames).toContain('marketplace_search');
  });

  it('builds process labels from lightweight Agent summaries without full enrichment', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-lightweight-agent-labels';
    await configureUser(uid);
    const agents = await import('../../../src/main/features/agents');
    const summary: AgentSummary = {
      agent_id: 'summary-agent',
      name: 'Summary Agent',
      source: 'custom',
      category: 'other',
      runtime: { kind: 'in_process' },
      enabled: true,
    };
    const summaries = vi.spyOn(agents, 'listAgentSummaries').mockResolvedValue([summary]);
    const enriched = vi.spyOn(agents, 'listAgents').mockResolvedValue([]);
    const { buildRunner } = await loadRunner();

    const built = await buildRunner({
      sessionId: 'gconv-lightweight-agent-labels',
      userId: uid,
    });

    expect(built.agentDisplayNameById.get('summary-agent')).toBe('Summary Agent');
    expect(summaries).toHaveBeenCalledOnce();
    expect(enriched).not.toHaveBeenCalled();
  });

  it('keeps legacy Commander compact and the dedicated Agent editor dependency-aware', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'legacy';
    const uid = 'runner-legacy-agent-authoring';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();

    const commander = await buildRunner({
      sessionId: 'gconv-legacy-agent-authoring',
      userId: uid,
    });
    const editor = await buildRunner({
      sessionId: 'agent-legacy-agent-authoring',
      userId: uid,
      agentId: 'custom-agent',
      agentToolDependencyAuthoring: true,
    });
    const ordinaryAgent = await buildRunner({
      sessionId: 'gmember-legacy-agent-authoring-custom-agent',
      userId: uid,
      agentId: 'custom-agent',
    });

    expect(commander.toolDefs.map((tool) => tool.name)).toContain('bash');
    expect(commander.toolDefs.map((tool) => tool.name)).not.toContain('tool_load');
    expect(commander.resolvedSystemPrompt).not.toContain('## Agent tool dependencies');
    expect(commander.resolvedSystemPrompt).not.toContain('## Loadable tool groups');
    expect(editor.toolDefs.map((tool) => tool.name)).not.toContain('bash');
    expect(editor.toolDefs.map((tool) => tool.name)).not.toContain('tool_load');
    expect(editor.resolvedSystemPrompt).toContain('## Agent tool dependencies');
    expect(editor.resolvedSystemPrompt).toContain('exact group ids');
    expect(editor.resolvedSystemPrompt).not.toContain('`management`');
    expect(ordinaryAgent.toolDefs.map((tool) => tool.name)).toContain('bash');
    // Older Agents without metadata start with every available dependency.
    expect(ordinaryAgent.toolDefs.map((tool) => tool.name)).not.toContain('tool_load');
    expect(ordinaryAgent.resolvedSystemPrompt).not.toContain('## Loadable tool groups');
  });

  it('returns the exact Agent dependency directory only when Commander reads agent-creator', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-agent-creator-on-demand-directory';
    await configureUser(uid);
    const paths = await import('../../../src/main/paths');
    const writeSystemSkill = (id: string, body: string) => {
      const dir = paths.userSystemSkillDir(uid, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${id}\ndescription: test protocol\n---\n${body}`,
      );
    };
    writeSystemSkill('agent-creator', 'agent authoring protocol');
    writeSystemSkill('orkas-guide', 'product usage guide');

    const { buildRunner } = await loadRunner();
    const commander = await buildRunner({
      sessionId: 'gconv-agent-creator-on-demand-directory',
      userId: uid,
      cid: 'agent-creator-on-demand-directory',
      richSteerEnabled: true,
      systemSkillList: ['agent-creator', 'orkas-guide'],
    });
    const readFile = (commander.runner as unknown as { tools: Map<string, any> }).tools.get('read_files');
    const toolContext = { workingDir: tmpDir, state: new Map(), signal: undefined } as any;

    const agentCreator = await readFile.execute({ paths: [{ path: '@skill/agent-creator' }] }, toolContext);
    const otherCreator = await readFile.execute({ paths: [{ path: '@skill/orkas-guide' }] }, toolContext);

    expect(commander.resolvedSystemPrompt).toContain('## Loadable tool groups');
    expect(commander.resolvedSystemPrompt).not.toContain('## Agent tool dependencies');
    expect(commander.resolvedSystemPrompt).not.toContain('Tools:');
    expect(agentCreator.isError).toBeFalsy();
    expect(agentCreator.content.indexOf('## Agent tool dependencies')).toBeGreaterThanOrEqual(0);
    expect(agentCreator.content.indexOf('## Agent tool dependencies'))
      .toBeLessThan(agentCreator.content.indexOf('<file '));
    expect(agentCreator.content).toContain('Tools: `read_files`');
    expect(agentCreator.content).toContain('Tools: `web_search`');
    expect(agentCreator.content).not.toContain('`connectors`');
    expect(agentCreator.content).not.toContain('`call_connector_tool`');
    expect(agentCreator.content).not.toContain('`add_custom_connector`');
    expect(agentCreator.content).not.toContain('`management`');
    expect(agentCreator.content).not.toContain('runtime only');
    expect(agentCreator.content).toContain('agent authoring protocol');
    expect(otherCreator.isError).toBeFalsy();
    expect(otherCreator.content).toContain('product usage guide');
    expect(otherCreator.content).not.toContain('## Agent tool dependencies');
    expect(otherCreator.content).not.toContain('## Skill runtime requirements');
  });

  it('offers only supported Skill and tool dependencies in both Agent authoring entry points', async () => {
    const uid = 'runner-agent-authoring-candidates';
    await configureUser(uid);
    const config = await import('../../../src/main/features/config');
    config.setGlobalSkillRootsEnabled(false);
    const paths = await import('../../../src/main/paths');
    for (const [root, id, extra] of [
      [paths.userSystemSkillsDir(uid), 'agent-creator', ''],
      [paths.userSystemSkillsDir(uid), 'package-installer', ''],
      [paths.userSystemSkillsDir(uid), 'skill-creator', ''],
      [paths.userSkillsDir(uid), 'shared-helper', ''],
      [paths.userSkillsDir(uid), 'foreign-helper', 'ownerAgent: another-agent\n'],
    ]) {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'),
        `---\nname: ${id}\ndescription: Synthetic helper\n${extra}---\n${id} body`);
    }
    const externalDir = path.join(paths.userPackagesDir(uid), 'helpers', 'skills', 'external-helper');
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'SKILL.md'),
      '---\nname: external-helper\ndescription: External helper\n---\nexternal helper body');
    fs.writeFileSync(paths.userPackagesRegistryFile(uid), JSON.stringify({ version: 1, packages: [
      { name: 'helpers', kind: 'skill', skill_roots: ['skills'], bin_entries: [], enabled: true },
    ] }));
    // The editor can inspect a connected service; the target Agent can call it.
    vi.doMock('../../../src/main/model/core-agent/connector-meta-tools', () => ({
      buildConnectorSurface: async (_opts: unknown, mode: string) => ({
        promptBlock: '## Connectors\n- notion: Notion',
        connectorDisplayNameById: new Map([['notion', 'Notion']]),
        tools: (mode === 'discover' ? ['list_connector_tools'] : ['list_connector_tools', 'call_connector_tool'])
          .map((name) => ({ name, description: 'Synthetic connector.',
            inputSchema: { type: 'object', properties: {} },
            async execute() { return { content: 'ok' }; } })),
      }),
    }));
    const { buildRunner } = await loadRunner();
    const forceOpenSkillRefs = [{ id: 'external-helper', source: 'external' as const }];
    const commander = await buildRunner({ sessionId: 'gconv-authoring-candidates', userId: uid, forceOpenSkillRefs });
    const editor = await buildRunner({ sessionId: 'agent-authoring-candidates', userId: uid,
      systemSkillList: ['agent-creator'], agentToolDependencyAuthoring: true, forceOpenSkillRefs });
    const ctx = { workingDir: tmpDir, state: new Map(), signal: undefined };
    const read = (commander.runner as any).tools.get('read_files');
    const result = await read.execute({ paths: [{ path: '@skill/agent-creator' }] }, ctx);
    expect(result.isError).toBeFalsy();
    const prelude = result.content.slice(0, result.content.indexOf('<file '));
    for (const surface of [prelude, editor.resolvedSystemPrompt]) {
      expect(surface).toContain('## Agent Skill dependencies');
      const skills = surface.split('## Agent Skill dependencies')[1].split(/\n## /)[0];
      expect(skills).toContain('shared-helper');
      expect(skills).not.toContain('package-installer');
      expect(skills).not.toContain('agent-creator');
      expect(skills).not.toContain('foreign-helper');
      expect(skills).not.toContain('external-helper');
      expect(surface).toContain('Tools: `read_files`');
      expect(surface).toContain('`call_connector_tool`');
      expect(surface).not.toContain('`add_custom_connector`');
      expect(surface).not.toContain('`hand_off_to`');
    }
    expect(commander.resolvedSystemPrompt).not.toContain('## Agent Skill dependencies');
    expect(commander.resolvedSystemPrompt).toContain('external-helper');
    expect(editor.resolvedSystemPrompt).not.toContain('external-helper');
    const shared = await read.execute({ paths: [{ path: '@skill/shared-helper' }] }, ctx);
    expect(shared.isError).toBeFalsy();
    expect(shared.content).toContain('shared-helper body');
    const editorRead = (editor.runner as any).tools.get('read_files');
    const unavailable = await editorRead.execute({ paths: [{ path: '@skill/external-helper' }] }, ctx);
    expect(unavailable.isError).toBe(true);
    expect(unavailable.content).toContain('E_SKILL_NOT_AVAILABLE');
    expect(editor.toolDefs.map((tool) => tool.name)).not.toContain('call_connector_tool');
    // Authoring restrictions describe the product; they must not remove the
    // creator's own installation protocol or Skill-editing capability.
    const installer = await read.execute({ paths: [{ path: '@skill/package-installer' }] }, ctx);
    expect(installer.isError).toBeFalsy();
    expect(installer.content).toContain('package-installer body');
    const skillEditor = await buildRunner({ sessionId: 'skill-authoring-candidates', userId: uid,
      skillList: [], systemSkillList: ['skill-creator', 'package-installer'] });
    expect(skillEditor.resolvedSystemPrompt).not.toContain('## Agent Skill dependencies');
    const skillEditorRead = (skillEditor.runner as any).tools.get('read_files');
    for (const ref of ['skill-creator', 'package-installer']) {
      const result = await skillEditorRead.execute({ paths: [{ path: `@skill/${ref}` }] }, ctx);
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain(`${ref} body`);
    }
  });

  it('lets named app authors discover and read SDK resources on demand without creator authority', async () => {
    const uid = 'runner-web-sdk-author';
    await configureUser(uid);
    const paths = await import('../../../src/main/paths');
    const systemRoot = paths.userSystemSkillsDir(uid);
    fs.cpSync(path.resolve(process.cwd(), 'resources/builtin/system/skills'), systemRoot, {recursive:true});
    const { buildRunner } = await loadRunner();
    const author = await buildRunner({sessionId:'gmember-web-sdk-author',userId:uid,agentId:'author',
      systemSkillList:['web-app-sdk','skill-creator','orkas-guide']});
    expect(author.resolvedSystemPrompt).toContain('@skill/web-app-sdk');
    expect(author.resolvedSystemPrompt).not.toContain('@skill/skill-creator');
    expect(author.resolvedSystemPrompt).not.toContain('@skill/orkas-guide');
    expect(author.resolvedSystemPrompt).not.toContain('32,000-character AI prompts');
    const read = (author.runner as any).tools.get('read_files');
    const context = {workingDir:tmpDir,state:new Map(),signal:undefined};
    const body = await read.execute({paths:[{path:'@skill/web-app-sdk'}]}, context);
    expect(body.isError).toBeFalsy();
    expect(body.content).toContain('references/api.json');
    let schema = await read.execute({paths:[{path:'@skill/web-app-sdk/references/api.json'}]}, context);
    let previousStart = -1;
    while (!schema.content.includes('ai.generate')) {
      expect(schema.isError).toBeFalsy();
      const continuation = /next_range="char:(\d+)-(\d+)"/.exec(schema.content);
      expect(continuation, 'SDK references remain readable through their declared continuation').toBeTruthy();
      const start = Number(continuation![1]), end = Number(continuation![2]);
      expect(start).toBeGreaterThan(previousStart);
      previousStart = start;
      schema = await read.execute({paths:[{path:'@skill/web-app-sdk/references/api.json', range:{unit:'char',start,end}}]}, context);
    }
    expect(schema.isError).toBeFalsy();
    expect(schema.content).toContain('ai.generate');
    const denied = await read.execute({paths:[{path:'@skill/skill-creator'}]}, context);
    expect(denied.isError).toBe(true);
    const next = await read.execute({paths:[{path:'@skill/web-app-sdk/assets/starter/index.html'}]}, context);
    expect(next.isError).toBeFalsy();
    expect(next.content).toContain('Text notebook');
    const anonymous = await buildRunner({sessionId:'gworker-sdk-anonymous',userId:uid,systemSkillList:['web-app-sdk']});
    expect(anonymous.resolvedSystemPrompt).not.toContain('@skill/web-app-sdk');
    const excluded = await buildRunner({sessionId:'gmember-sdk-excluded',userId:uid,agentId:'author',systemSkillList:[]});
    expect(excluded.resolvedSystemPrompt).not.toContain('@skill/web-app-sdk');
  });

  // Review 2026-11-16 S3-1: the app SDK guide was resident for every named Agent, about 246
  // tokens, although only those that declare app authoring can act on it.
  it('lists the app SDK guide only for named Agents that declare app authoring', async () => {
    const uid = 'runner-web-sdk-declared';
    await configureUser(uid);
    const paths = await import('../../../src/main/paths');
    fs.cpSync(path.resolve(process.cwd(), 'resources/builtin/system/skills'), paths.userSystemSkillsDir(uid), {recursive:true});
    const { buildRunner } = await loadRunner();
    const named = (agentId: string, toolList: string[]) => buildRunner({sessionId:`gmember-sdk-${agentId}`,userId:uid,agentId,
      toolList, systemSkillList:['web-app-sdk']});
    const designer = await named('designer', ['workspace.read', 'workspace.artifact']);
    expect(designer.resolvedSystemPrompt).toContain('@skill/web-app-sdk');
    // A parent group declares its children, app authoring included.
    expect((await named('builder', ['workspace'])).resolvedSystemPrompt).toContain('@skill/web-app-sdk');
    const office = await named('office', ['workspace.read', 'office.word']);
    expect(office.resolvedSystemPrompt).not.toContain('## System skills');
    expect(office.resolvedSystemPrompt).not.toContain('@skill/web-app-sdk');
    const read = (office.runner as any).tools.get('read_files');
    const unlisted = await read.execute({paths:[{path:'@skill/web-app-sdk'}]}, {workingDir:tmpDir,state:new Map(),signal:undefined});
    expect(unlisted.isError).toBe(true);
    const commander = await buildRunner({sessionId:'gconv-sdk-commander',userId:uid,systemSkillList:['web-app-sdk']});
    expect(commander.resolvedSystemPrompt).toContain('@skill/web-app-sdk');
  });

  it('keeps both LLM and CLI Agent editors on a fixed host-only surface', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-scoped-agent-editor-boundary';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();

    const llmEditor = await buildRunner({
      sessionId: 'agent-scoped-agent-editor',
      userId: uid,
      agentId: 'llm-agent',
      agentToolDependencyAuthoring: true,
      extraTools: [{
        name: 'skill_search',
        description: 'Test Agent Creator skill discovery boundary.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute() { return { content: JSON.stringify({ ok: true, skills: [] }) }; },
      }],
    });
    const cliEditor = await buildRunner({
      sessionId: 'agent-cli-agent-editor',
      userId: uid,
      agentId: 'cli-agent',
      extraTools: [{
        name: 'skill_search',
        description: 'Test CLI Agent editor skill discovery boundary.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute() { return { content: JSON.stringify({ ok: true, skills: [] }) }; },
      }],
    });

    expect(llmEditor.toolDefs.map((tool) => tool.name)).not.toContain('tool_load');
    expect(llmEditor.toolDefs.map((tool) => tool.name)).not.toContain('run_program');
    expect(llmEditor.toolDefs.map((tool) => tool.name)).not.toContain('skill_search');
    expect(llmEditor.resolvedSystemPrompt).toContain('## Agent tool dependencies');
    expect(llmEditor.resolvedSystemPrompt).toContain('Tools: `read_files`');
    expect(llmEditor.resolvedSystemPrompt).not.toContain('`management`');
    expect(llmEditor.turnEphemeral).not.toContain('## Active tool groups');
    expect(cliEditor.toolDefs.map((tool) => tool.name)).toContain('read_files');
    expect(cliEditor.toolDefs.map((tool) => tool.name)).not.toContain('skill_search');
    expect(cliEditor.toolDefs.map((tool) => tool.name)).not.toContain('bash');
    expect(cliEditor.toolDefs.map((tool) => tool.name)).not.toContain('tool_load');
    expect(cliEditor.toolDefs.map((tool) => tool.name)).not.toContain('run_program');
    expect(cliEditor.resolvedSystemPrompt).not.toContain('## Loadable tool groups');
  });

  it('advertises lazy shared Skills only to Commander and named-Agent task sessions', async () => {
    const { skillSearchExposureFromSessionId } = await loadRunner();

    expect(skillSearchExposureFromSessionId('gconv-open-skills')).toBe(true);
    expect(skillSearchExposureFromSessionId('gmember-open-skills')).toBe(true);
    expect(skillSearchExposureFromSessionId('gworker-open-skills')).toBe(false);
    expect(skillSearchExposureFromSessionId('agent-open-skills')).toBe(false);
    expect(skillSearchExposureFromSessionId('skill-open-skills')).toBe(false);
  });

  it('keeps read-only Skill search directly active for a named Agent without granting Skill management', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-agent-skill-search';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gmember-agent-skill-search-agent-a',
      userId: uid,
      agentId: 'agent-a',
      toolList: [],
      extraTools: [{
        name: 'skill_search',
        description: 'Search shared Skills.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute() { return { content: JSON.stringify({ ok: true, results: [] }) }; },
      }],
    });
    const names = built.toolDefs.map((tool) => tool.name);

    expect(names).toContain('skill_search');
    expect(names).not.toContain('import_skill_package');
    expect(built.resolvedSystemPrompt).toContain('skill_search');
  });

  it('uses Agent tool_list as the initial provider boundary and keeps fallback executors inactive', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-scoped-tools';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();

    const built = await buildRunner({
      sessionId: 'gmember-scoped-tools-agent-a',
      userId: uid,
      agentId: 'agent-a',
      toolList: ['web'],
      userMessage: 'research this',
    });
    const names = built.toolDefs.map((tool) => tool.name);

    expect(names).toEqual(expect.arrayContaining([
      'read_files',
      'web_search',
      'web_fetch',
    ]));
    expect(names).toContain('tool_load');
    expect(names).toContain('run_program');
    expect(names).not.toContain('manage_execution_plan');
    expect(names).toContain('skill_manage');
    expect(names).not.toContain('bash');
    expect(names).not.toContain('create_pdf');
    const activeRunnerTools = (
      built.runner as unknown as { getActiveToolDefinitions(): Array<{ name: string }> }
    )
      .getActiveToolDefinitions()
      .map((tool) => tool.name);
    expect(activeRunnerTools).toContain('skill_manage');
    expect([...names].sort()).toEqual([...activeRunnerTools].sort());
    expect(built.resolvedSystemPrompt).toContain('## Loadable tool groups');
    expect(built.turnEphemeral).not.toContain('## Active tool groups');
    expect(built.resolvedSystemPrompt).not.toContain('**bash**');
    expect(built.resolvedSystemPrompt).not.toMatch(/execution Plan/i);
    const runnerToolNames = [
      ...((built.runner as unknown as { tools: Map<string, unknown> }).tools.keys()),
    ];
    expect(runnerToolNames).toEqual(expect.arrayContaining(['bash', 'create_pdf', 'tool_load']));
    expect(runnerToolNames).not.toContain('manage_execution_plan');
    const refusal = (built.runner as unknown as { toolUnavailableMessage(name: string): string })
      .toolUnavailableMessage('bash');
    expect(refusal).toContain('E_TOOL_NOT_LOADED: bash is available but not active.');
    expect(refusal).toContain('workspace.execute.command');
  });

  it.each(['gconv', 'gmember'])('lets %s batch task reads and mutations through run_program with bound scope', async (kind) => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'programmatic-task-scope';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const todos = await import('../../../src/main/features/project_tasks');
    const automations = await import('../../../src/main/features/auto_tasks');
    const current = await projects.createProject(uid, 'Current');
    const other = await projects.createProject(uid, 'Other');
    if (!current.ok || !other.ok) throw new Error('project fixture failed');
    const pid = current.project.project_id;
    const otherPid = other.project.project_id;
    const foreignTodo = await todos.createTask(uid, otherPid, { title: 'Foreign todo' });
    const foreignAuto = await automations.createTask(uid, {
      content: 'Foreign automation', project_id: otherPid, enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    if (!foreignTodo.ok || !foreignAuto.ok) throw new Error('task fixture failed');
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: `${kind}-programmatic-tasks`, userId: uid, projectId: pid, cid: 'task-origin',
      ...(kind === 'gmember' ? { agentId: 'named-agent', toolList: [] } : {}),
    });
    const tools = (built.runner as any).tools;
    const result = await tools.get('run_program').execute({ code: `
      async function call(name, args) {
        const r = await tools[name](args);
        if (!r.ok) throw new Error(r.content);
        return JSON.parse(r.content);
      }
      const [todo, auto] = await Promise.all([
        call('todo_tasks', {action:'create', content:'Program todo\\nFull task detail'}),
        call('auto_tasks', {action:'create', content:'Full automation detail', enabled:false,
          schedule:{type:'daily',hour:9,minute:0}})
      ]);
      await Promise.all([
        call('todo_tasks', {action:'update', task_id:todo.task.id, status:'review'}),
        call('auto_tasks', {action:'update', task_id:auto.taskId, title:'Edited automation'})
      ]);
      const summaries = await Promise.all([
        call('todo_tasks', {action:'list', status:'review', limit:1}),
        call('auto_tasks', {action:'list', enabled:false, limit:1})
      ]);
      const details = await Promise.all([
        call('todo_tasks', {action:'get', task_id:todo.task.id}),
        call('auto_tasks', {action:'get', task_id:auto.taskId})
      ]);
      await call('todo_tasks', {action:'complete', task_id:todo.task.id});
      await call('auto_tasks', {action:'enable', task_id:auto.taskId});
      await call('auto_tasks', {action:'disable', task_id:auto.taskId});
      json({todoId:todo.task.id, autoId:auto.taskId, summaries, details});
    ` }, { workingDir: tmpDir, state: {} });
    expect(result.isError, result.content).not.toBe(true);
    const receipt = JSON.parse(result.content.slice(result.content.lastIndexOf('\n') + 1));
    expect(receipt.summaries).toMatchObject([
      { total: 1, next_offset: null, tasks: [{ status: 'review' }] },
      { total: 1, next_offset: null, tasks: [{ enabled: false }] },
    ]);
    expect(receipt.details).toMatchObject([
      { task: { content: 'Program todo\nFull task detail' } }, { task: { content: 'Full automation detail' } },
    ]);
    expect(await todos.getTask(uid, pid, receipt.todoId)).toMatchObject({
      status: 'done',
    });
    expect(await todos.getTask(uid, pid, receipt.todoId)).not.toHaveProperty('origin_cid');
    expect(await automations.getTask(uid, receipt.autoId)).toMatchObject({
      title: 'Edited automation', content: 'Full automation detail', project_id: pid, enabled: false,
    });
    const denied = await tools.get('run_program').execute({ code: `
      const attempts = await Promise.all([
        tools.todo_tasks({action:'get',task_id:${JSON.stringify(foreignTodo.task.id)}}),
        tools.todo_tasks({action:'update',task_id:${JSON.stringify(foreignTodo.task.id)},status:'done'}),
        tools.todo_tasks({action:'list',project:${JSON.stringify(otherPid)}}),
        tools.auto_tasks({action:'get',task_id:${JSON.stringify(foreignAuto.task.id)}}),
        tools.auto_tasks({action:'delete',task_id:${JSON.stringify(foreignAuto.task.id)}}),
        tools.auto_tasks({action:'list',project_id:${JSON.stringify(otherPid)}})
      ]);
      json(attempts.map(r=>({ok:r.ok,error:JSON.parse(r.content).error})));
    ` }, { workingDir: tmpDir, state: {} });
    const failures = JSON.parse(denied.content.slice(denied.content.lastIndexOf('\n') + 1));
    expect(failures).toHaveLength(6);
    for (const failure of failures) expect(failure).toMatchObject({ ok: false, error: expect.any(String) });
    expect(await todos.getTask(uid, otherPid, foreignTodo.task.id)).toEqual(foreignTodo.task);
    expect(await automations.getTask(uid, foreignAuto.task.id)).toEqual(foreignAuto.task);
    const deleted = await tools.get('run_program').execute({ code:
      `const r=await tools.auto_tasks({action:'delete',task_id:${JSON.stringify(receipt.autoId)}}); json({ok:r.ok});`,
    }, { workingDir: tmpDir, state: {} });
    expect(deleted.content).toContain('"ok":true');
    expect(await automations.getTask(uid, receipt.autoId)).toBeNull();
  });

  it('keeps anonymous workers read-only while global Agents use host-bound task executors', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'programmatic-task-readonly';
    await configureUser(uid);
    const projects = await import('../../../src/main/features/projects');
    const todos = await import('../../../src/main/features/project_tasks');
    const project = await projects.createProject(uid, 'Worker project');
    if (!project.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    const task = await todos.createTask(uid, pid, { content: 'Read only\nComplete detail' });
    if (!task.ok) throw new Error('task fixture failed');
    const { buildRunner } = await loadRunner();
    const worker = await buildRunner({ sessionId: 'gworker-programmatic-task', userId: uid, projectId: pid, agentId: 'scoped-worker' });
    const result = await (worker.runner as any).tools.get('run_program').execute({ code: `
      const read = await tools.todo_tasks({action:'get',task_id:${JSON.stringify(task.task.id)}});
      const write = await tools.todo_tasks({action:'update',task_id:${JSON.stringify(task.task.id)},status:'done'});
      json({read:JSON.parse(read.content),write:write.ok,writeError:JSON.parse(write.content).error,
        automationAvailable:typeof tools.auto_tasks !== 'undefined'});
    ` }, { workingDir: tmpDir, state: {} });
    expect(result.isError, result.content).not.toBe(true);
    expect(JSON.parse(result.content.slice(result.content.lastIndexOf('\n') + 1))).toMatchObject({
      read: { task: { content: 'Read only\nComplete detail' } }, write: false,
      writeError: expect.stringContaining('read-only'), automationAvailable: false,
    });
    expect(await todos.getTask(uid, pid, task.task.id)).toEqual(task.task);
    const anonymous = await buildRunner({ sessionId: 'gworker-programmatic-anonymous', userId: uid, projectId: pid });
    const anonymousTools = await (anonymous.runner as any).tools.get('run_program').execute({ code:
      "json({todo:typeof tools.todo_tasks,auto:typeof tools.auto_tasks});",
    }, { workingDir: tmpDir, state: {} });
    expect(anonymousTools.content).toContain('"todo":"undefined","auto":"undefined"');
    const agent = await buildRunner({ sessionId: 'gmember-programmatic-unbound', userId: uid, agentId: 'named-agent', toolList: [] });
    const absent = await (agent.runner as any).tools.get('run_program').execute({ code:
      "json({todo:typeof tools.todo_tasks,auto:typeof tools.auto_tasks});",
    }, { workingDir: tmpDir, state: {} });
    expect(absent.content).toContain('"todo":"function","auto":"function"');
    const executed = await (agent.runner as any).tools.get('run_program').execute({ code: `
      const created = await tools.todo_tasks({action:'create',content:'Global programmatic work'});
      const denied = await tools.todo_tasks({action:'complete',task_id:${JSON.stringify(task.task.id)}});
      json({created:JSON.parse(created.content),denied:JSON.parse(denied.content)});
    ` }, { workingDir: tmpDir, state: {} });
    expect(executed.isError, executed.content).not.toBe(true);
    const receipt = JSON.parse(executed.content.slice(executed.content.lastIndexOf('\n') + 1));
    expect(receipt).toMatchObject({ created: { ok: true }, denied: { ok: false } });
    expect(await todos.getTask(uid, '', receipt.created.task.id)).toMatchObject({ content: 'Global programmatic work' });
    expect(await todos.getTask(uid, pid, task.task.id)).toEqual(task.task);

  });

  it.each(['gconv', 'gmember'])('keeps run_program independent of the directly active tool surface for %s', async kind => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-programmatic-workspace-tools';
    await configureUser(uid);
    const userWorkspace = await import('../../../src/main/features/user_workspace');
    const workspace = path.join(tmpDir, 'programmatic-workspace');
    fs.mkdirSync(workspace, { recursive: true });
    expect(userWorkspace.setWorkspacePath(uid, workspace)).toMatchObject({ ok: true });
    const savedSource = "json({ executed_saved_program: true });\n";
    fs.writeFileSync(path.join(workspace, 'saved-program.js'), savedSource, 'utf8');
    const bulkBody = `${Array.from({ length: 2000 }, (_, index) => JSON.stringify({
      id: index,
      correction: `修订-${index}`,
      accepted: index % 3 !== 0,
    })).join('\n')}\n`;
    expect(Buffer.byteLength(bulkBody, 'utf8')).toBeGreaterThan(24 * 1024);
    fs.writeFileSync(path.join(workspace, 'bulk.jsonl'), bulkBody, 'utf8');
    const bulkProgramSource = [
      "const result = await tools.read_files({ paths: [{ path: 'bulk.jsonl' }], raw_text: true });",
      "if (!result.ok) throw new Error(result.content);",
      "const payload = JSON.parse(result.content);",
      "const file = payload.files[0];",
      "if (!file.ok) throw new Error(file.error);",
      "const rows = file.content.trim().split('\\n').map((line) => JSON.parse(line));",
      "json({ count: rows.length, last_id: rows[rows.length - 1].id, file_hash: file.file_hash });",
      '',
    ].join('\n');
    fs.writeFileSync(path.join(workspace, 'bulk-program.js'), bulkProgramSource, 'utf8');
    const sideEffectProgramSource = [
      "const result = await tools.write_file({ path: 'side-effect.txt', content: 'side effect complete' });",
      "if (!result.ok) throw new Error(result.content);",
      '',
    ].join('\n');
    fs.writeFileSync(path.join(workspace, 'side-effect-program.js'), sideEffectProgramSource, 'utf8');
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: `${kind}-programmatic-workspace-tools`,
      userId: uid,
      ...(kind === 'gmember' ? { agentId: CONTENT_WRITER_AGENT_ID, toolList: ['workspace.read'] } : {}),
    });
    const runner = built.runner as unknown as {
      tools: Map<string, { execute: (input: unknown, ctx: unknown) => Promise<{
        content: string;
        observations?: {
          programExecution?: {
            sourceKind: string;
            sourceSha256: string;
            childCalls: {
              attempted: number;
              succeeded: number;
              failed: number;
              failedTools: Array<{ name: string; count: number }>;
            };
          };
        };
      }> }>;
      getActiveToolDefinitions(): Array<{
        name: string;
        description: string;
        inputSchema: {
          properties?: Record<string, { description?: string }>;
          oneOf?: Array<{ required: string[] }>;
        };
      }>;
    };
    const programDefinition = () => runner.getActiveToolDefinitions()
      .find((tool) => tool.name === 'run_program')!;
    const initialProgramDefinition = programDefinition();

    expect(initialProgramDefinition.description)
      .toContain('tools.<name>(args)');
    expect(initialProgramDefinition.description)
      .toContain('tool_load reveals schemas, not permission');
    expect(initialProgramDefinition.description)
      .toContain('[run_program: conditional] needs per-call authorization; unmarked direct-only');
    expect(programDefinition().inputSchema.properties?.code?.description)
      .toContain('tools.<exact_snake_case_name>(direct args)');
    expect(programDefinition().inputSchema.properties?.code?.description)
      .toContain('text(value) or json(value)');
    expect(programDefinition().inputSchema.properties?.code?.description)
      .toContain('{ok,content}');
    expect(programDefinition().inputSchema.properties?.path?.description)
      .toContain('execute exactly as saved');
    expect(programDefinition().description).not.toContain('read_files raw_text:true');
    // Portable provider schema; the executor still enforces one source.
    expect(programDefinition().inputSchema.oneOf).toBeUndefined();
    const conflictingSource = await runner.tools.get('run_program')?.execute(
      { code: 'text("wrong source")', path: 'saved-program.js' },
      { workingDir: workspace, state: {}, signal: undefined },
    );
    expect(conflictingSource?.isError).toBe(true);
    expect(conflictingSource?.content).toContain('E_PROGRAM_BAD_INPUT');
    const savedResult = await runner.tools.get('run_program')?.execute(
      { path: 'saved-program.js' },
      { workingDir: workspace, state: {}, signal: undefined },
    );
    expect(savedResult?.content).toContain('{"executed_saved_program":true}');
    expect(savedResult?.observations?.programExecution).toEqual({
      sourceKind: 'file',
      sourceSha256: `sha256:${createHash('sha256').update(savedSource).digest('hex')}`,
      childCalls: { attempted: 0, succeeded: 0, failed: 0, failedTools: [] },
    });
    const bulkResult = await runner.tools.get('run_program')?.execute(
      { path: 'bulk-program.js' },
      { workingDir: workspace, state: {}, signal: undefined },
    );
    expect(bulkResult?.content).toContain('"count":2000');
    expect(bulkResult?.content).toContain('"last_id":1999');
    expect(bulkResult?.content).toContain(
      `"file_hash":"sha256:${createHash('sha256').update(bulkBody).digest('hex')}"`,
    );
    expect(bulkResult?.observations?.programExecution).toEqual({
      sourceKind: 'file',
      sourceSha256: `sha256:${createHash('sha256').update(bulkProgramSource).digest('hex')}`,
      childCalls: { attempted: 1, succeeded: 1, failed: 0, failedTools: [] },
    });

    expect(runner.getActiveToolDefinitions().some(tool => tool.name === 'write_file')).toBe(kind === 'gconv');
    const sideEffectResult = await runner.tools.get('run_program')?.execute(
      { path: 'side-effect-program.js' },
      { workingDir: workspace, state: {}, signal: undefined },
    );
    expect(sideEffectResult?.content)
      .toContain('Program completed after 1 tool call with no emitted output.');
    expect(sideEffectResult?.content).toContain('Execution receipt:');
    expect(sideEffectResult?.content).toContain('"changed_files":{"total":1');
    expect(sideEffectResult?.observations?.programExecution).toEqual({
      sourceKind: 'file',
      sourceSha256: `sha256:${createHash('sha256').update(sideEffectProgramSource).digest('hex')}`,
      childCalls: { attempted: 1, succeeded: 1, failed: 0, failedTools: [] },
    });
    expect(fs.readFileSync(path.join(workspace, 'side-effect.txt'), 'utf8'))
      .toBe('side effect complete');

    const loadResult = await runner.tools.get('tool_load')?.execute(
      { groups: [
        'workspace.write.output', 'workspace.write.edit',
        ...(kind === 'gconv' ? [] : ['workspace.execute.command']),
      ] },
      { workingDir: tmpDir, state: {}, signal: undefined },
    );
    expect(JSON.parse(loadResult?.content || '{}')).toMatchObject({ ok: true });

    const refreshed = programDefinition();
    expect(refreshed).toBe(initialProgramDefinition);
    expect(refreshed.inputSchema.properties?.code?.description)
      .toContain('{ok,content}');
    expect(runner.getActiveToolDefinitions().map((tool) => tool.name)).toContain('write_file');
  });

  it.each(['scoped', 'legacy'] as const)('exposes only apply_patch while keeping saved legacy scripts compatible in %s mode', async (mode) => {
    process.env.ORKAS_TOOL_LOADING_MODE = mode;
    const uid = 'runner-single-editor';
    await configureUser(uid);
    const userWorkspace = await import('../../../src/main/features/user_workspace');
    const workspace = path.join(tmpDir, 'single-editor');
    fs.mkdirSync(workspace);
    expect(userWorkspace.setWorkspacePath(uid, workspace).ok).toBe(true);
    const target = path.join(workspace, 'settings.txt');
    const initial = 'key=old\r\nkey=old\nkeep\n';
    fs.writeFileSync(target, initial);
    const expectedHash = `sha256:${createHash('sha256').update(initial).digest('hex')}`;
    fs.writeFileSync(path.join(workspace, 'existing-program.js'), [
      'const result = await tools.edit_file({',
      `  path: "settings.txt", old_string: "old", new_string: "new", replace_all: true, expected_hash: "${expectedHash}"`,
      '});',
      'if (!result.ok) throw new Error(result.content);',
      'text(result.content);',
    ].join('\n'));
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: `gconv-single-editor-${mode}`, userId: uid });
    const runner = built.runner as any;
    const ctx = { workingDir: workspace, state: {} };
    if (mode === 'scoped') {
      const loaded = await runner.tools.get('tool_load').execute({ groups: ['workspace.write.edit'] }, ctx);
      expect(JSON.parse(loaded.content).newly_activated_tools).toContain('apply_patch');
      expect(JSON.parse(loaded.content).newly_activated_tools).not.toContain('edit_file');
    }
    expect(runner.getActiveToolDefinitions().map((tool: { name: string }) => tool.name))
      .toContain('apply_patch');
    expect(runner.getActiveToolDefinitions().map((tool: { name: string }) => tool.name))
      .not.toContain('edit_file');
    expect(built.resolvedSystemPrompt).not.toMatch(/`edit_file` —/);
    expect(JSON.stringify(runner.getActiveToolDefinitions())).not.toContain('edit_file');
    expect(built.turnEphemeral).not.toContain('edit_file');
    expect(runner.isToolActive('edit_file')).toBe(false);
    const result = await runner.tools.get('run_program').execute({ path: 'existing-program.js' }, ctx);
    expect(result.isError, result.content).toBeFalsy();
    expect(result.content).toMatch(/edited="2".*revision="file_rev_/);
    expect(fs.readFileSync(target)).toEqual(Buffer.from('key=new\r\nkey=new\nkeep\n'));
    const editContext = { workingDir: workspace, state: { readFileState: new Map() } };
    const read = await runner.tools.get('read_files').execute({ paths: [{ path: 'settings.txt' }] }, editContext);
    expect(read.isError, read.content).toBeFalsy();
    const patched = await runner.tools.get('apply_patch').execute({ patch: [
      '*** Begin Patch', '*** Update File: settings.txt', '@@', '-keep', '+kept', '*** End Patch',
    ].join('\n') }, editContext);
    expect(patched.isError, patched.content).toBeFalsy();
    expect(JSON.parse(patched.content).files[0].revision).toMatch(/^file_rev_/);
    expect(fs.readFileSync(target)).toEqual(Buffer.from('key=new\r\nkey=new\nkept\n'));
  });

  it('keeps Commander Management schemas deferred until tool_load activates them', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-scoped-management';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const managementCalls: string[] = [];
    const managementTools = ['marketplace_search'].map((name) => ({
      name,
      description: `Test ${name} boundary.`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        managementCalls.push(name);
        return { content: JSON.stringify({ ok: true, name }) };
      },
    }));

    const built = await buildRunner({
      sessionId: 'gconv-scoped-management',
      userId: uid,
      extraTools: managementTools,
    });
    const runner = built.runner as unknown as {
      tools: Map<string, { execute: (input: unknown, ctx: unknown) => Promise<{ content: string }> }>;
      activeTools(): Array<{ name: string }>;
    };

    expect(runner.activeTools().map((tool) => tool.name)).not.toContain('marketplace_search');
    expect(runner.activeTools().map((tool) => tool.name)).toContain('run_program');
    expect(built.resolvedSystemPrompt)
      .toContain('`management.marketplace` — Marketplace management.');
    expect(built.resolvedSystemPrompt)
      .toContain('`management.automation`');
    expect(managementCalls).toEqual([]);

    const loadResult = await runner.tools.get('tool_load')?.execute(
      { groups: ['management.marketplace'] },
      { workingDir: tmpDir, state: {}, signal: undefined },
    );
    expect(JSON.parse(loadResult?.content || '{}')).toMatchObject({
      ok: true,
      newly_loaded: ['management.marketplace'],
    });
    expect(runner.activeTools().map((tool) => tool.name)).toContain('marketplace_search');
    expect(runner.activeTools().map((tool) => tool.name)).not.toContain('auto_tasks');
    expect(managementCalls).toEqual([]);

    const searchResult = await runner.tools.get('marketplace_search')?.execute(
      {},
      { workingDir: tmpDir, state: {}, signal: undefined },
    );
    expect(JSON.parse(searchResult?.content || '{}')).toMatchObject({
      ok: true,
      name: 'marketplace_search',
    });
    expect(managementCalls).toEqual(['marketplace_search']);
    expect(runner.tools.has('auto_tasks_list')).toBe(false);
    const automationLoad = await runner.tools.get('tool_load')?.execute(
      { groups: ['management.automation'] },
      { workingDir: tmpDir, state: {} },
    );
    expect(JSON.parse(automationLoad?.content || '{}')).toMatchObject({ ok: true });
    expect(runner.activeTools().map((tool) => tool.name)).toContain('auto_tasks');
    expect(runner.activeTools().map((tool) => tool.name)).not.toContain('auto_tasks_list');
    const schedules = await runner.tools.get('auto_tasks')?.execute(
      { action: 'list' }, { workingDir: tmpDir, state: {} },
    );
    expect(JSON.parse(schedules?.content || '{}')).toMatchObject({
      ok: true, tasks: [], total: 0, next_offset: null,
    });

    const sessions = await import('../../../src/main/model/core-agent/session-store');
    expect((await sessions.getSessionForUser(uid, 'gconv-scoped-management'))
      .getToolSurfaceState()).toMatchObject({
        version: 3,
        loadedGroups: [],
        catalogRevision: TOOL_CATALOG_REVISION,
      });

    const nextTurn = await buildRunner({
      sessionId: 'gconv-scoped-management',
      userId: uid,
      extraTools: managementTools,
    });
    expect(nextTurn.toolDefs.map((tool) => tool.name)).not.toContain('marketplace_search');
  });

  it('recomputes configured groups each turn without retaining removed Agent dependencies', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-reconfigured-tools';
    const sessionId = 'gmember-reconfigured-tools-agent-a';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();

    const before = await buildRunner({
      sessionId,
      userId: uid,
      agentId: 'agent-a',
      toolList: ['web'],
    });
    expect(before.toolDefs.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'read_files',
      'web_search',
    ]));
    expect(before.resolvedSystemPrompt).toContain('## Loadable tool groups');
    expect(before.resolvedSystemPrompt).not.toContain('(loaded)');
    expect(before.turnEphemeral).not.toContain('## Active tool groups');
    expect(before.turnEphemeral).not.toContain('`web`');

    const sessions = await import('../../../src/main/model/core-agent/session-store');
    const persistedBefore = (await sessions.getSessionForUser(uid, sessionId)).getToolSurfaceState();
    expect(persistedBefore?.loadedGroups).toEqual([]);

    const after = await buildRunner({
      sessionId,
      userId: uid,
      agentId: 'agent-a',
      toolList: [],
    });
    const afterNames = after.toolDefs.map((tool) => tool.name);
    expect(afterNames).toContain('read_files');
    expect(afterNames).not.toContain('web_search');
    expect(after.resolvedSystemPrompt).toContain('## Loadable tool groups');
    const webLine = /^- `web` .*$/m;
    expect(before.resolvedSystemPrompt).not.toMatch(webLine);
    expect(after.resolvedSystemPrompt).toMatch(webLine);
    expect(after.resolvedSystemPrompt.replace(/^- `web` .*\n/m, '')).toBe(before.resolvedSystemPrompt);
    expect(after.turnEphemeral).not.toContain('## Active tool groups');
    expect((await sessions.getSessionForUser(uid, sessionId)).getToolSurfaceState()?.loadedGroups)
      .toEqual([]);
  });

  it('drops an ambiguous v1 union after restart when an Agent dependency was removed', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-migrate-v1-tools';
    const sessionId = 'gmember-migrate-v1-tools-agent-a';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const sessions = await import('../../../src/main/model/core-agent/session-store');

    const legacySession = await sessions.getSessionForUser(uid, sessionId);
    legacySession.setToolSurfaceState({
      version: 1,
      mode: 'scoped',
      loadedGroups: ['workspace.read', 'web'],
      catalogRevision: '1',
    });
    sessions.evictSession(sessionId);

    const migrated = await buildRunner({
      sessionId,
      userId: uid,
      agentId: 'agent-a',
      toolList: [],
    });
    const names = migrated.toolDefs.map((tool) => tool.name);
    expect(names).toContain('read_files');
    expect(names).not.toContain('web_search');
    expect(migrated.resolvedSystemPrompt).not.toContain('(loaded)');
    expect(migrated.turnEphemeral).not.toContain('`web`');
    expect((await sessions.getSessionForUser(uid, sessionId)).getToolSurfaceState())
      .toMatchObject({ version: 3, loadedGroups: [], catalogRevision: TOOL_CATALOG_REVISION });
  });

  it('drops restored dynamic groups when an Agent uses a fixed dependency list', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-dynamic-tools';
    const sessionId = 'gmember-dynamic-tools-agent-a';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();

    const sessions = await import('../../../src/main/model/core-agent/session-store');
    const prior = await sessions.getSessionForUser(uid, sessionId);
    prior.setToolSurfaceState({
      version: 2,
      mode: 'scoped',
      loadedGroups: ['web'],
      catalogRevision: '4',
    });

    const after = await buildRunner({
      sessionId,
      userId: uid,
      agentId: 'agent-a',
      toolList: ['library'],
    });
    const afterNames = after.toolDefs.map((tool) => tool.name);
    expect(afterNames).toEqual(expect.arrayContaining([
      'read_files',
      'library',
    ]));
    expect(afterNames).not.toContain('web_search');
    expect(afterNames).toContain('tool_load');
    expect(afterNames).not.toContain('create_pdf');
    expect((await sessions.getSessionForUser(uid, sessionId)).getToolSurfaceState()?.loadedGroups)
      .toEqual([]);
  });

  it('does not let pre-feature history restore legacy-all for an Agent', async () => {
    const uid = 'runner-old-tool-session';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();
    const sessionId = 'gmember-old-tool-session-agent-a';

    delete process.env.ORKAS_TOOL_LOADING_MODE;
    await buildRunner({
      sessionId,
      userId: uid,
      agentId: 'agent-a',
      conversationHistory: {
        source: 'group-main-v2:old-tool-session',
        messages: [
          { role: 'user', turnId: 1, content: [{ type: 'text', text: 'old request' }] },
          { role: 'assistant', turnId: 1, content: [{ type: 'text', text: 'old reply' }] },
        ],
      },
    });

    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const restored = await buildRunner({
      sessionId,
      userId: uid,
      agentId: 'agent-a',
      toolList: ['web'],
    });
    const names = restored.toolDefs.map((tool) => tool.name);
    expect(names).toContain('web_search');
    expect(names).not.toContain('bash');
    expect(names).not.toContain('create_pdf');
    expect(names).toContain('tool_load');
    expect(restored.resolvedSystemPrompt).toContain('## Loadable tool groups');
  });

  it('gives an anonymous worker one fixed generic profile without specialist groups', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'legacy';
    const uid = 'runner-fixed-gworker';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();

    const built = await buildRunner({
      sessionId: 'gworker-fixed-profile-worker-a',
      userId: uid,
    });
    const names = built.toolDefs.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([
      'read_files', 'write_file', 'bash', 'html_preview',
      'web_search', 'web_fetch', 'library', 'run_program',
    ]));
    expect(names).not.toContain('tool_load');
    expect(names).not.toContain('create_xlsx');
    expect(names).not.toContain('generate_image');
    expect(names).not.toContain('list_connector_tools');
  });

  it('honors an explicit least-privilege profile for a host-owned internal worker', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-scoped-internal-worker';
    await configureUser(uid);
    const { buildRunner } = await loadRunner();

    const built = await buildRunner({
      sessionId: 'gworker-writer-grounding-review-a',
      userId: uid,
      toolList: ['workspace.read'],
    });
    const names = built.toolDefs.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([
      'read_files', 'list_files', 'search_files', 'grep_files',
    ]));
    expect(names).not.toContain('write_file');
    expect(names).not.toContain('bash');
    expect(names).not.toContain('web_search');
    expect(names).not.toContain('library');
    expect(names).not.toContain('publish_outputs');
  });
});

describe('runner › ImageStudio turn-scoped generation accounting', () => {
  it('threads the host turn id into the private ImageStudio recovery tool', async () => {
    const uid = 'runner-image-studio-turn';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    const permissions = await import('../../../src/main/features/permissions');
    const workspace = await import('../../../src/main/features/user_workspace');
    const generation = await import('../../../src/main/features/image_production_control');
    users.activateUser(uid);
    permissions.setLocalExecMode('all_files_auto');
    const profile = await auth.addApiKey('anthropic', 'k-image-studio-turn', 'Anthropic');
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      profileId: profile.profileId,
    });

    const projectDir = path.join(workspace.getWorkspacePath(uid), 'turn-budget-project');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'image-manifest.json'), JSON.stringify({
      schema_version: 1,
      route: 'generate',
      canvas: { width: 1024, height: 1024 },
      brief: {
        purpose: 'Turn-scoped generation regression',
        audience: 'Test users',
        required_copy: [],
        must_include: ['one subject'],
        must_avoid: ['unbounded retries'],
      },
      art_direction: {
        subject_world: 'A simple daylight scene',
        one_job: 'Show one clear subject',
        visual_tradition: 'Natural editorial photography',
        composition: 'Centered subject with negative space',
        signature_device: 'A single warm reflection',
        typography: 'No text',
        color_light_material: 'Soft daylight and natural materials',
      },
      generation_budget: { max_calls: 1 },
    }));
    const generationStatePath = generation.imageGenerationControlStatePath(uid, projectDir);
    await generation.beginImageStudioGeneration({
      stateAbsPath: generationStatePath,
      projectDirAbs: projectDir,
      requestId: 'previous-turn-attempt',
      outputAbsPath: path.join(projectDir, 'previous.png'),
      turnId: 'previous-turn',
    });

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gmember-runner-image-studio-turn',
      userId: uid,
      agentId: IMAGE_STUDIO_AGENT_ID,
      turnId: 'current-turn',
    });
    const imageStudio = (built.runner as unknown as { tools: Map<string, any> }).tools.get('image_studio');
    expect(imageStudio).toBeDefined();
    const inspected = await imageStudio.execute(
      { op: 'project.inspect', project_dir: projectDir },
      { workingDir: projectDir, state: new Map(), signal: undefined } as any,
    );
    expect(JSON.parse(inspected.content)).toMatchObject({
      recovery_context: {
        generation: {
          attempts_recorded: 0,
          calls_started: 0,
          calls_remaining: 1,
          budget_exhausted: false,
        },
      },
    });
  });
});

describe('runner › conversation-history scope exposure', () => {
  it('preserves revised and unchanged requirements through the real history projector and provider request', async () => {
    // The provider is scripted only to observe input. This does not grade
    // whether a live model generates or obeys the delegated instruction.
    const requests: any[] = [];
    vi.doMock('#core-agent', async () => ({
      ...(await vi.importActual<any>('#core-agent')),
      createPiProvider: ({ provider }: any) => ({
        id: provider, name: 'Input observer', validateAuth: async () => true,
        async complete() { throw new Error('Unexpected nonstream request'); },
        async *stream(params: any) {
          requests.push(JSON.parse(JSON.stringify(params)));
          yield { type: 'message_start' };
          yield { type: 'message_end', stopReason: 'end_turn', model: params.model,
            usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
            content: [{ type: 'text', text: 'Input observed.' }] };
        },
      }),
    }));
    const uid = RUNNER_TEST_UID;
    const auth = await import('../../../src/main/features/auth');
    const profile = await auth.addApiKey('anthropic', 'synthetic-observer-key', 'Fixture');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
    const { buildGroupConversationHistory } = await import('../../../src/main/features/group_chat/visibility');
    const { _buildAgentInGroupSystemPromptForTest } = await import('../../../src/main/features/group_chat/bus');
    const initial = 'Inspect the archive. Return JSON with status and size; use at most two requests.';
    const update = 'Change only the read scope: keep the archive without inspecting its contents.';
    const staleBrief = 'Inspect the archive source and return prose.';
    const rows = [
      { id: 'first', ts: '2026-11-09T01:00:00', from: 'user', to: ['commander'], text: initial },
      { id: 'ack', ts: '2026-11-09T01:00:01', from: 'commander', to: ['user'], text: 'Noted.' },
      { id: 'update', ts: '2026-11-09T01:00:02', from: 'user', to: ['commander'], text: update },
      { id: 'delegate', ts: '2026-11-09T01:00:03', from: 'commander', to: ['reader'], text: staleBrief, dispatch: true },
    ];
    const history = buildGroupConversationHistory(rows, 'delegate', new Map([
      ['user', 'User'], ['commander', 'Commander'], ['reader', 'Reader'],
    ]), undefined, 'reader');
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: 'gmember-requirement-continuity-reader', userId: uid, agentId: 'reader', toolList: [],
      systemPrompt: await _buildAgentInGroupSystemPromptForTest({ agent_id: 'reader', name: 'Reader' }, tmpDir, 'en'),
      conversationHistory: { source: 'group-main-v4:requirement-continuity:reader', messages: history },
      userMessage: staleBrief,
    });
    for await (const _event of built.runner.runStream({
      message: `<msg from="commander" to="reader">${staleBrief}</msg>`,
      turnEphemeral: built.turnEphemeral,
    })) { /* Provider requests, not the scripted answer, are the oracle. */ }
    expect(requests).toHaveLength(1);
    const wireInput = JSON.stringify(requests[0].messages);
    expect(wireInput).toContain(initial);
    expect(wireInput).toContain(update);
    expect(wireInput).toContain(staleBrief);
    expect(wireInput.indexOf(initial)).toBeLessThan(wireInput.indexOf(update));
    expect(wireInput.indexOf(update)).toBeLessThan(wireInput.indexOf(staleBrief));
  });

  it.each(['gworker', 'agent', 'reflect'])('does not add history access to %s sessions', async (kind) => {
    const uid = 'runner-history-non-conversation';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', 'fixture-key', 'Anthropic');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: `${kind}-history-isolation`, userId: uid, agentId: 'reader', toolList: [] });
    expect(built.toolDefs.map(tool => tool.name)).not.toContain('chat_history');
    expect((built.runner as unknown as { tools: Map<string, unknown> }).tools.has('chat_history')).toBe(false);
  });

  it('assembles the shared retrieval gate and callable guidance with each actor scope', async () => {
    process.env.ORKAS_TOOL_LOADING_MODE = 'scoped';
    const uid = 'runner-chat-history-scopes';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey(
      'anthropic',
      'k-anthropic-chat-history-scopes',
      'Anthropic',
    );
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      profileId: profile.profileId,
    });

    const { buildRunner } = await loadRunner();
    const { _buildCommanderSystemPromptForTest, _buildAgentInGroupSystemPromptForTest } = await import('../../../src/main/features/group_chat/bus');
    const chats = await import('../../../src/main/features/chats');
    const projects = await import('../../../src/main/features/projects');
    const created = await projects.createProject(uid, 'History retrieval');
    if (!created.ok) throw new Error('project fixture failed');
    const projectId = created.project.project_id;
    await chats.createConversation(uid, { conversationId: 'current-chat', title: 'Project history', projectId });
    await chats.createConversation(uid, { conversationId: 'current-chat-non-project', title: 'Current history' });
    const agent = await buildRunner({
      sessionId: 'gmember-current-chat-agent-a',
      toolList: [],
      userId: uid,
      agentId: 'agent-a',
      cid: 'current-chat',
      historyBoundaryMessageId: 'trigger-message',
      userMessage: 'continue',
      systemPrompt: await _buildAgentInGroupSystemPromptForTest({ agent_id: 'agent-a', name: 'Writer' }, tmpDir, 'en'),
    });
    const nonProjectCommander = await buildRunner({
      sessionId: 'gconv-current-chat-non-project',
      userId: uid,
      cid: 'current-chat-non-project',
      historyBoundaryMessageId: 'trigger-message-non-project',
      userMessage: 'continue',
      systemPrompt: await _buildCommanderSystemPromptForTest(uid, 'current-chat-non-project', undefined, 'en'),
    });
    const projectCommander = await buildRunner({
      sessionId: 'gconv-current-chat',
      userId: uid,
      cid: 'current-chat',
      projectId,
      historyBoundaryMessageId: 'trigger-message',
      userMessage: 'continue',
      systemPrompt: await _buildCommanderSystemPromptForTest(uid, 'current-chat', projectId, 'en'),
    });
    const summaryCid = 'shared-summary-chat';
    await buildRunner({
      sessionId: `gmember-${summaryCid}-agent-a`,
      userId: uid,
      agentId: 'agent-a',
      cid: summaryCid,
      conversationHistory: {
        source: `group-main-v4:${summaryCid}`,
        messages: [
          { role: 'user', turnId: 1, content: [{ type: 'text', text: 'canonical request' }] },
          { role: 'assistant', turnId: 1, content: [{ type: 'text', text: 'canonical response' }] },
        ],
      },
      userMessage: 'continue',
    });

    const agentHistory = agent.toolDefs.find((tool) => tool.name === 'chat_history');
    const nonProjectCommanderHistory = nonProjectCommander.toolDefs.find(
      (tool) => tool.name === 'chat_history',
    );
    const projectCommanderHistory = projectCommander.toolDefs.find(
      (tool) => tool.name === 'chat_history',
    );
    expect(agentHistory).toBeTruthy();
    // The approved grouped-history contract keeps all four retrieval modes
    // while the host still binds an Agent to its current conversation.
    expect((agentHistory?.inputSchema as any).properties.action.enum).toEqual(['search', 'read', 'read_process', 'read_output']);
    expect((agentHistory?.inputSchema as any).properties.scope.enum).toEqual(['current']);
    expect((agentHistory?.inputSchema as any).properties.read.properties.page).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['latest', 'around', 'before', 'from'] },
        index: { type: 'integer', minimum: 0 },
        count: { type: 'integer', minimum: 0 },
      },
      required: ['mode'],
    });
    expect((agentHistory?.inputSchema as any).properties.search.properties.include_current).toBeUndefined();
    expect((agentHistory?.inputSchema as any).properties.cid).toBeUndefined();
    expect((nonProjectCommanderHistory?.inputSchema as any).properties.scope.enum)
      .toEqual(['current', 'all']);
    expect(nonProjectCommanderHistory?.description)
      .not.toContain('project stays in this project');
    expect((projectCommanderHistory?.inputSchema as any).properties.scope.enum)
      .toEqual(['current', 'project', 'all']);
    for (const built of [agent, nonProjectCommander, projectCommander]) {
      expect(built.toolDefs.map(tool => tool.name)).toContain('chat_history');
      expect(built.resolvedSystemPrompt).not.toContain('`chat_history` —');
      // Inspect the final host surface, not helper descriptions discarded by
      // the consolidated tool factory. Semantic choices need live model cases.
      const prompt = built.resolvedSystemPrompt;
      expect(prompt.match(/even without a user lookup request/g)).toHaveLength(1);
      expect(prompt).toContain('Skip history for self-contained tasks or sufficient supplied evidence');
      expect(prompt).toContain('Read a known file/result reference directly');
      expect(prompt).toContain('verify current state at its source');
      expect(prompt.match(/Stop when the dependency is resolved/g)).toHaveLength(1);
      expect(prompt.indexOf('Use supplied context first')).toBeLessThan(prompt.indexOf('## Runtime injection'));
      expect(built.turnEphemeral).not.toContain('even without a user lookup request');
      const schema = built.toolDefs.find((tool) => tool.name === 'chat_history')!.inputSchema as any;
      expect(schema.properties.action.description).toMatch(/(?:follow|copy) next_read unchanged/i);
      for (const group of ['read', 'process', 'output']) {
        expect(schema.properties[group].properties).toHaveProperty('cursor');
        expect(schema.properties[group].properties).toHaveProperty('max_tokens');
      }
      expect(schema.properties.read.properties).toHaveProperty('record_id');
      expect(schema.properties.process.required).toEqual(['record_id', 'process_index']);
      expect(schema.properties.process.properties.process_index.minimum).toBe(0);
      expect(schema.properties.output.required).toEqual(['record_id', 'tool_call_id']);
      expect(schema.properties.search.required).toEqual(['query']);
      expect(schema.properties.search.properties.query.type).toBe('string');
      for (const legacy of ['page', 'query', 'record_id', 'process_index', 'tool_call_id', 'output_cursor', 'cursor', 'max_tokens']) {
        expect(schema.properties).not.toHaveProperty(legacy);
      }
    }
  });

  it('lets a non-project Commander recover an older decision through current-history pages', async () => {
    const uid = 'runner-chat-history-recovery';
    const cid = 'current-chat-recovery';
    const boundaryMessageId = 'trigger-message-recovery';
    const decision = '固定组合、主体、客体、动作、场景；每面 1–5 个；短链 [[词根]]，不加面前缀。';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey(
      'anthropic',
      'k-anthropic-chat-history-recovery',
      'Anthropic',
    );
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      profileId: profile.profileId,
    });

    const prior = Array.from({ length: 34 }, (_, index) => ({
      id: `history-${index}`,
      ts: new Date(Date.parse('2026-08-05T00:00:00Z') + index * 1_000).toISOString(),
      from: index % 2 === 0 ? 'user' : 'commander',
      to: index % 2 === 0 ? ['commander'] : ['user'],
      text: index === 0 ? decision : `history filler ${index}`,
    }));
    const messages = [
      ...prior,
      {
        id: boundaryMessageId,
        ts: '2026-08-05T00:10:00Z',
        from: 'user',
        to: ['commander'],
        text: '这个问题之前已经回答过',
      },
      {
        id: 'expected-delivery', from: 'agent-a', task_id: 'draft-task',
        text: 'Exact draft text for the planned merge.',
      },
    ];
    const historyDir = path.join(tmpDir, uid, 'cloud', 'chats');
    fs.mkdirSync(historyDir, { recursive: true });
    fs.writeFileSync(
      path.join(historyDir, `${cid}.jsonl`),
      `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`,
    );
    fs.writeFileSync(path.join(historyDir, '_index.json'), JSON.stringify([{
      conversation_id: cid,
      title: 'Current history recovery',
      kind: 'normal',
      agent_id: '',
      skill_id: '',
      session_id: `gconv-${cid}`,
      created_at: '2026-08-05T00:00:00Z',
      updated_at: '2026-08-05T00:10:00Z',
    }]));

    const { buildRunner } = await loadRunner();
    const built = await buildRunner({
      sessionId: `gconv-${cid}`,
      userId: uid,
      cid,
      historyBoundaryMessageId: boundaryMessageId,
      predecessorHistoryRecords: [{ messageId: 'expected-delivery', taskId: 'draft-task', actorId: 'agent-a' }],
      userMessage: '这个问题之前已经回答过',
    });
    const chatHistoryDefinition = built.toolDefs.find((tool) => tool.name === 'chat_history');
    const chatHistory = (built.runner as unknown as { tools: Map<string, any> }).tools.get('chat_history');
    expect(chatHistoryDefinition).toBeTruthy();
    expect(chatHistory).toBeTruthy();
    expect((chatHistoryDefinition?.inputSchema as any).properties.scope.enum)
      .toEqual(['current', 'all']);
    const predecessor = await chatHistory.execute({
      action: 'read', scope: 'current', read: { record_id: 'expected-delivery' },
    }, { state: {} } as any);
    expect(predecessor.isError).toBeFalsy();
    expect(predecessor.content).toContain('Exact draft text for the planned merge.');

    const records = await import('../../../src/main/features/chat-history-records');
    const historyIndex = vi.spyOn(records, 'historyMessageIndex');
    const invalidProject = await chatHistory.execute(
      { action: 'read', scope: 'project', read: {} },
      { state: {} } as any,
    );
    expect(invalidProject.isError).toBe(true);
    expect(JSON.parse(invalidProject.content)).toMatchObject({
      tool: 'chat_history', code: 'invalid_arguments', invalid_fields: ['scope'],
    });
    expect(historyIndex).not.toHaveBeenCalled();
    historyIndex.mockRestore();

    const pages: string[] = [];
    let beforeMsgIndex: number | undefined;
    for (let page = 0; page < 4; page += 1) {
      const result = await chatHistory.execute({
        action: 'read',
        scope: 'current',
        read: { page: beforeMsgIndex === undefined
          ? { mode: 'latest', count: 10 }
          : { mode: 'before', index: beforeMsgIndex, count: 10 } },
      }, { state: {} } as any);
      expect(result.isError).toBeFalsy();
      pages.push(result.content);
      const next = result.content.match(/"mode":"before","index":(\d+)/);
      beforeMsgIndex = next ? Number(next[1]) : undefined;
    }

    expect(pages).toHaveLength(4);
    expect(pages.slice(0, 3).join('\n')).not.toContain(decision);
    expect(pages[3]).toContain(decision);
    expect(pages.join('\n')).not.toContain('这个问题之前已经回答过');
    expect(pages.join('\n')).not.toContain('expected-delivery');
  });
});

describe('splitCommanderOrchestrationBlock (cache-prefix hygiene)', () => {
  // The ledger and its event-specific handling rules are emitted only when a
  // suspended orchestration exists. Keep the whole conditional block out of
  // the cached resident prefix.
  it('moves the conditional orchestration rules and ledger out of the stable prefix', async () => {
    const { _splitCommanderOrchestrationBlock } = await loadRunner();
    const prompt = [
      '# Commander',
      'Stable rules here.',
      '',
      '---',
      '',
      '## Orchestration continuity',
      '',
      'Do not re-ask for information already supplied by the agent or form.',
      '',
      '---',
      '',
      '## Orchestration state',
      '',
      '<orchestration-ledger>{"status":"interrupted","updated_at":123}</orchestration-ledger>',
      '',
      '---',
      '',
      '## Routing-first algorithm',
      '',
      'More stable rules.',
    ].join('\n');

    const { stable, orchestrationBlock } = _splitCommanderOrchestrationBlock(prompt);

    // The event-specific rules and volatile ledger leave the stable prefix.
    expect(orchestrationBlock).toContain('## Orchestration state');
    expect(orchestrationBlock).toContain('orchestration-ledger');
    expect(orchestrationBlock).toContain('## Orchestration continuity');
    expect(orchestrationBlock).toContain('Do not re-ask for information already supplied by the agent or form.');
    expect(stable).not.toContain('orchestration-ledger');
    expect(stable).not.toContain('## Orchestration state');
    expect(stable).not.toContain('## Orchestration continuity');
    expect(stable).not.toContain('Do not re-ask for information already supplied by the agent or form.');
    // Unrelated rules on either side remain stable.
    expect(stable).toContain('Stable rules here.');
    expect(stable).toContain('## Routing-first algorithm');
    expect(stable).toContain('More stable rules.');
  });

  it('is a no-op for a prompt without an orchestration block', async () => {
    const { _splitCommanderOrchestrationBlock } = await loadRunner();
    const prompt = 'You are an agent.\n\n## Runtime injection\n\nfoo';
    const { stable, orchestrationBlock } = _splitCommanderOrchestrationBlock(prompt);
    expect(orchestrationBlock).toBe('');
    expect(stable).toBe(prompt);
  });
});

describe('runner › conversation task board turn block (D8/P3)', () => {
  it('preloads only app creation for Commander across rebuilds and clears the preload when the entry association is removed', async () => {
    const uid = 'app-context-runner';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', `k-${uid}`, 'Anthropic');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
    const chats = await import('../../../src/main/features/chats');
    const conv = await chats.createConversation(uid, { title: 'Create an app with create_artifact' });
    const artifactSink = vi.fn();
    const cid = conv.conversation_id;
    const { buildRunner } = await loadRunner();
    const plain = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid, onArtifactCreated: artifactSink });
    expect(plain.turnEphemeral).not.toContain('## App creation');
    const plainNames = plain.toolDefs.map(tool => tool.name);
    expect(plainNames).not.toContain('create_artifact');
    let appSystemPrompt: string | undefined;
    await chats.updateConversation(uid, cid, { assistance: { kind: 'app_creation', appType:'web' } });
    const unavailable = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid });
    expect(unavailable.toolDefs.map(tool => tool.name)).not.toContain('create_artifact');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      chats.invalidateConversationCaches(uid);
      const bound = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid, onArtifactCreated: artifactSink });
      expect(bound.turnEphemeral).toContain('## App creation');
      expect(bound.turnEphemeral).toContain('Commander owns delivery');
      expect(bound.turnEphemeral).toContain('workspace.artifact with tool_load');
      expect(bound.turnEphemeral).toContain('call create_artifact');
      const appTool = bound.toolDefs.find(tool => tool.name === 'create_artifact');
      expect(appTool?.inputSchema).toMatchObject({
        type: 'object', required: ['files'], properties: { files: { type: 'array' } },
      });
      expect(appTool?.inputSchema.properties.appType.enum).toEqual(['web']);
      expect(bound.toolDefs.map(tool => tool.name).filter(name => !plainNames.includes(name))).toEqual(['create_artifact']);
      expect(bound.toolDefs.filter(tool => tool.name === 'create_artifact')).toHaveLength(1);
      expect(bound.resolvedSystemPrompt).not.toContain('## App creation');
      if (appSystemPrompt !== undefined) expect(bound.resolvedSystemPrompt).toBe(appSystemPrompt);
      appSystemPrompt = bound.resolvedSystemPrompt;
    }
    for (const sessionId of [`gmember-${cid}-agent-x`, `agent-${cid}`, `reflect-${cid}`]) {
      const other = await buildRunner({ sessionId, userId: uid, cid, onArtifactCreated: artifactSink, toolList: [] });
      expect(other.turnEphemeral).not.toContain('## App creation');
      expect(other.toolDefs.map(tool => tool.name)).not.toContain('create_artifact');
    }
    expect(artifactSink).not.toHaveBeenCalled();
    await chats.updateConversation(uid, cid, { assistance: undefined });
    const cleared = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid, onArtifactCreated: artifactSink });
    expect(cleared.toolDefs.map(tool => tool.name)).toEqual(plainNames);
    expect(cleared.turnEphemeral).not.toContain('## App creation');
    expect(fs.readFileSync(path.join(tmpDir, uid, 'cloud', 'chats', `${cid}.jsonl`), 'utf8')).toBe('');
  });

  it.each(['web', 'local'] as const)('offers create_artifact only the original %s type inside an application editing task', async appType => {
    const uid = `app-edit-runner-${appType}`;
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', `k-${uid}`, 'Anthropic');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
    const artifacts = await import('../../../src/main/features/chat_artifacts');
    const saved = await import('../../../src/main/features/saved_apps');
    const created = await artifacts.createArtifact(uid, 'edit-source', 'helper', { appType, files: [{ path: 'index.html', content: '<h1>Original</h1>' }] });
    if (!created.ok) throw new Error(created.error);
    const kept = await saved.saveFromArtifact(uid, 'edit-source', created.artifactId);
    if (!kept.ok) throw new Error(kept.error);
    const edited = await saved.openForEditing(uid, kept.id);
    if (!edited.ok) throw new Error(edited.error);
    const cid = (edited.conversation as any).conversation_id;
    // The full rollback surface exposes create_artifact without a model tool_load.
    process.env.ORKAS_TOOL_LOADING_MODE = 'legacy';
    const { buildRunner } = await loadRunner();
    const runner = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid, onArtifactCreated: vi.fn() });
    const tool = runner.toolDefs.find(definition => definition.name === 'create_artifact');
    expect(tool?.inputSchema.properties.appType.enum).toEqual([appType]);
    const ordinary = await buildRunner({ sessionId: 'gconv-unbound', userId: uid, cid: 'unbound', onArtifactCreated: vi.fn() });
    expect(ordinary.toolDefs.find(definition => definition.name === 'create_artifact')?.inputSchema.properties.appType.enum).toEqual(['local', 'web']);
  });

  it.each(['damaged', 'invalid', 'deleted'] as const)('keeps an editing conversation usable but fails create_artifact closed when the binding is %s', async failure => {
    const uid = `app-edit-binding-${failure}`;
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', `k-${uid}`, 'Anthropic');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
    const artifacts = await import('../../../src/main/features/chat_artifacts');
    const saved = await import('../../../src/main/features/saved_apps');
    const created = await artifacts.createArtifact(uid, 'edit-source', 'helper', { appType: 'local', files: [{ path: 'index.html', content: '<h1>Original</h1>' }] });
    if (!created.ok) throw new Error(created.error);
    const kept = await saved.saveFromArtifact(uid, 'edit-source', created.artifactId);
    if (!kept.ok) throw new Error(kept.error);
    const edited = await saved.openForEditing(uid, kept.id);
    if (!edited.ok) throw new Error(edited.error);
    const cid = (edited.conversation as any).conversation_id;
    const contextFile = path.join(tmpDir, uid, 'local/app-edits', cid, 'context.json');
    const appDir = path.join(tmpDir, uid, 'cloud/saved_apps', kept.id);
    if (failure === 'damaged') fs.writeFileSync(contextFile, '{ damaged');
    else {
      const context = JSON.parse(fs.readFileSync(contextFile, 'utf8')); delete context.appType;
      fs.writeFileSync(contextFile, JSON.stringify(context));
      if (failure === 'deleted') fs.rmSync(appDir, { recursive: true, force: true });
      else fs.writeFileSync(path.join(appDir, '__orkas-meta.json'), '{ damaged');
    }
    process.env.ORKAS_TOOL_LOADING_MODE = 'legacy';
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid, onArtifactCreated: vi.fn() });
    expect(built.toolDefs.map(definition => definition.name)).toEqual(expect.arrayContaining(['create_artifact', 'read_files']));
    const tool = (built.runner as unknown as { tools: Map<string, any> }).tools.get('create_artifact');
    for (const appType of [undefined, 'local', 'web']) {
      const result = await tool.execute({ ...(appType ? { appType } : {}), files: [{ path: 'index.html', content: '<h1>Revised</h1>' }] }, { workingDir: tmpDir, state: new Map() } as any);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('reopen editing from the app or save as a new app');
    }
    expect(fs.existsSync(path.join(tmpDir, uid, 'cloud/chat_artifacts', cid))).toBe(false);
  });

  it('passes setup guidance only through Commander turn context without loading connector tools or changing the system prefix', async () => {
    const uid = 'setup-context-runner';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', `k-${uid}`, 'Anthropic');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
    const chats = await import('../../../src/main/features/chats');
    const setup = await import('../../../src/main/features/connector_setup_context');
    const conv = await chats.createConversation(uid);
    const cid = conv.conversation_id;
    const { buildConnectorSetupTool } = await import('../../../src/main/features/group_chat/connector_setup_tool');
    const extraTools = [buildConnectorSetupTool({ uid, language: 'en', stageConfigure: () => ({ ok: true }) })];
    const { buildRunner } = await loadRunner();
    const plain = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid, extraTools });
    expect(plain.turnEphemeral).not.toContain('## Connector setup assistance');
    await setup.bindConnectorSetupAssistance(uid, cid, 'xiaohongshu-seller');
    const bound = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid, extraTools });
    expect(bound.turnEphemeral).toContain(setup.connectorSetupGuidance());
    expect(bound.turnEphemeral).toContain('xiaohongshu-seller');
    expect(bound.turnEphemeral).toContain('"setup_guide_id":"xiaohongshu-ark"');
    expect(bound.turnEphemeral).not.toContain('## Credentials');
    expect(bound.resolvedSystemPrompt).toBe(plain.resolvedSystemPrompt);
    expect(bound.resolvedSystemPrompt).not.toContain(setup.connectorSetupGuidance());
    expect(bound.resolvedSystemPrompt).toContain('`connector_setup`');
    const active = (bound.runner as any).getActiveToolDefinitions().map((tool: any) => tool.name);
    expect(active).not.toContain('connector_setup');
    const member = await buildRunner({ sessionId: `gmember-${cid}-agent-x`, userId: uid, cid });
    expect(member.turnEphemeral).not.toContain('## Connector setup assistance');
    expect(fs.readFileSync(path.join(tmpDir, uid, 'cloud', 'chats', `${cid}.jsonl`), 'utf8')).toBe('');
  });

  it('rides the conversation task board on commander turn-ephemeral only while live rows exist', async () => {
    const uid = 'runner-conversation-board-gate';
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser(uid);
    const profile = await auth.addApiKey('anthropic', `k-${uid}`, 'Anthropic');
    await auth.addEntry({
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      profileId: profile.profileId,
    });
    const tb = await import('../../../src/main/features/group_chat/task_board');
    tb._resetForTest();
    const { buildRunner } = await loadRunner();
    const cid = 'conversation-board-cid';

    // Empty board → no block at all: the lightweight chat path pays nothing.
    const empty = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid });
    expect(empty.turnEphemeral).not.toContain('## Conversation task board');

    const running = await tb.createTask(uid, cid, {
      assignee: 'agent-x', instruction: 'draft the launch plan for tomorrow', createdBy: 'user',
    });
    await tb.claimTask(uid, cid, running.task_id);
    await tb.createTask(uid, cid, {
      assignee: 'agent-y', instruction: 'research the market first', createdBy: 'commander',
    });

    // Commander sees the live board on the uncached turn tail, never in the
    // cached system prefix; a member (agent) session never sees it.
    const withBoard = await buildRunner({ sessionId: `gconv-${cid}`, userId: uid, cid });
    expect(withBoard.turnEphemeral).toContain('## Conversation task board');
    expect(withBoard.turnEphemeral).toContain('[running]');
    expect(withBoard.turnEphemeral).toContain('draft the launch plan');
    expect(withBoard.turnEphemeral).toContain('(dispatched)');
    expect(withBoard.resolvedSystemPrompt).not.toContain('## Conversation task board');
    const member = await buildRunner({ sessionId: `gmember-${cid}-agent-x`, userId: uid, cid });
    expect(member.turnEphemeral).not.toContain('## Conversation task board');
  });
});

// D29: the planner uses only the user's primary candidate with no retries,
// because a planning failure falls back to Commander and must never move a
// bring-your-own-key user onto another provider.
describe('runner › single-request cache affinity', () => {
  it.for([
    ['custom', 'custom-responses', 'responses'],
    ['custom', 'custom-chat', 'unmarked'],
    ['moonshot', 'kimi-k3', 'chat'],
    ['moonshot', 'kimi-k3.1-pro', 'chat'],
    ['doubao', 'doubao-seed-2-1-pro-260915', 'chat'],
    ['zai', 'glm-5.2', 'chat'],
    ['kimi-coding', 'kimi-for-coding', 'chat'],
    ['openrouter', 'openai/gpt-6.1-sol', 'chat'],
    ['openrouter', 'openrouter/auto', 'unmarked'],
    ['deepseek', 'deepseek-v4-flash', 'unmarked'],
  ])('keeps %s/%s request identity separate from cache scope and lifetime', async ([provider, model, protocol], { signal, onTestFinished }) => {
    const auth = await import('../../../src/main/features/auth');
    const users = await import('../../../src/main/features/users');
    const pick = vi.spyOn(auth, 'pickChatEntryGroup').mockResolvedValue([{
      provider, model, entryId: 'entry', profileId: 'fixture', cooldownId: 'fixture',
      apiKey: 'fixture',
      customConfig: provider === 'custom' ? { protocol: protocol === 'responses' ? 'responses' : 'openai',
        baseUrl: 'https://fixture.invalid/v1', contextWindow: 128000, maxTokens: 8192 } : undefined,
    }]);
    onTestFinished(() => { vi.unstubAllGlobals(); pick.mockRestore(); });
    const wire: Array<{ body: any; headers: Headers }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input, init) => {
      const request = new Request(input, init);
      const bytes = Buffer.from(await request.arrayBuffer());
      wire.push({ body: JSON.parse(bytes.toString()), headers: request.headers });
      const item = { type: 'message', id: 'msg_answer', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Answer', annotations: [] }] };
      const events = protocol === 'responses'
        ? [{ type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Answer' },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'resp_answer', status: 'completed', output: [item],
            usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } }]
        : [{ choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer' }, finish_reason: 'stop' }] }];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    }));
    const { completeDispatchPlan, completeSkillCreationCorrection, generateWebAppText } = await loadRunner();
    const input = { userId: RUNNER_TEST_UID, cid: 'private-task', turnId: 'private-turn', message: 'Plan', signal };
    expect(await completeDispatchPlan(input)).toBe('Answer');
    expect(await completeSkillCreationCorrection({ ...input, cid: 'other-task', message: 'Repair' })).toBe('Answer');
    expect(await generateWebAppText(input.userId, { prompt: 'Generate' }, signal, () => {})).toMatchObject({ text: 'Answer' });
    users.activateUser('second-owner');
    expect(await completeDispatchPlan({ ...input, userId: 'second-owner' })).toBe('Answer');

    expect(wire).toHaveLength(4);
    for (const { body, headers } of wire) {
      expect(body.prompt_cache_retention).toBeUndefined();
      expect(body.prompt_cache_options).toBeUndefined();
      if (protocol === 'responses') expect(headers.get('session-id')).toBe(body.prompt_cache_key);
    }
    const keys = wire.map(({ body }) => body.prompt_cache_key);
    if (protocol === 'unmarked') {
      expect(keys).toEqual([undefined, undefined, undefined, undefined]);
      return;
    }
    expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(keys.slice(0, 3)).toEqual([keys[0], keys[0], keys[0]]);
    expect(keys[3]).toMatch(/^[a-f0-9]{64}$/);
    expect(keys[3]).not.toBe(keys[0]);
    if (protocol === 'responses') {
      const ids = wire.map(({ headers }) => headers.get('x-client-request-id'));
      expect(new Set(ids).size).toBe(4);
      for (const id of ids) expect(id).toMatch(/^[a-f0-9-]{36}$/);
    }
  });
});

describe('runner › tools-free dispatch planning call', () => {
  async function setup(result: any) {
    const complete = vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    vi.doMock('#core-agent', async () => ({
      ...(await vi.importActual<any>('#core-agent')),
      createPiProvider: () => ({ id: 'openrouter', name: 'test', complete, validateAuth: async () => true }),
    }));
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser('dispatch-planner-owner');
    const profile = await auth.addApiKey('openrouter', 'sk-or-planner-fixture', 'Fixture');
    // A new entry goes on top of the priority list, so the primary is added last.
    await auth.addEntry({ provider: 'openrouter', model: 'future-lab/fallback-model', profileId: profile.profileId });
    await auth.addEntry({ provider: 'openrouter', model: 'future-lab/primary-model', profileId: profile.profileId });
    const { completeDispatchPlan } = await loadRunner();
    const input = { userId: 'dispatch-planner-owner', cid: 'planner-task', turnId: 'planner-turn',
      message: 'Split this message into tasks.', signal: new AbortController().signal };
    return { complete, run: completeDispatchPlan, input };
  }

  it('uses only complete plan text when a provider retains structured thinking', async () => {
    const answer = '{"tasks":[{"assignee":"a1","part":"Review","after":[]}]}';
    const content = [
      { type: 'thinking', thinking: 'PRIVATE_REASONING_SENTINEL', thinkingSignature: 'PRIVATE_SIGNATURE' },
      { type: 'text', text: answer.slice(0, 15) },
      { type: 'text', text: answer.slice(15) },
    ];
    const original = JSON.stringify(content);
    const { complete, run, input } = await setup({ content, stopReason: 'end_turn' });
    expect(await run(input)).toBe(answer);
    expect(JSON.stringify(content)).toBe(original);
    expect(complete).toHaveBeenCalledTimes(1);
    const { validateDispatchPlan } = await import('../../../src/main/features/group_chat/dispatch_planner');
    expect(validateDispatchPlan(answer, { keyToId: new Map([['a1', 'agent-a']]), mentioned: ['agent-a'] }))
      .toMatchObject({ ok: true, plan: { tasks: [{ assignee: 'agent-a', part: 'Review' }] } });
  });

  it.each([
    ['max_tokens', [{ type: 'text', text: 'PRIVATE_PARTIAL' }, { type: 'thinking', thinking: 'PRIVATE_REASONING' }], 'text|thinking'],
    ['end_turn', [{ type: 'tool_use', id: 'PRIVATE_ID', name: 'PRIVATE_TOOL', input: {} }], 'tool_use'],
    ['end_turn', [{ type: 'text', text: '{"tasks":[]}' }, { type: 'image', data: 'PRIVATE_IMAGE' }], 'text|other'],
  ])('keeps only closed completion facts for rejected output: %s/%s', async (stopReason, content, types) => {
    const { complete, run, input } = await setup({ content, stopReason });
    let error: any;
    try { await run(input); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: 'dispatch_output_incomplete',
      completion: { stop_reason: stopReason, output_block_types: types } });
    expect(JSON.stringify(error.completion)).not.toContain('PRIVATE');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('does not turn thinking-only output into a plan', async () => {
    const { complete, run, input } = await setup({
      content: [{ type: 'thinking', thinking: 'PRIVATE_REASONING_ONLY' }], stopReason: 'end_turn',
    });
    await expect(run(input)).rejects.toThrow();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('offers no tools or reasoning, keeps billing attribution and charges the task token backstop', async () => {
    const { complete, run, input } = await setup({
      content: [{ type: 'text', text: ' {"tasks":[]} ' }], stopReason: 'end_turn',
      usage: { inputTokens: 20, outputTokens: 10 }, model: 'primary-model',
    });
    const meter = await import('../../../src/main/util/conversation-cost-meter');
    meter.resetTaskTokens(input.cid);
    expect(await run(input)).toBe('{"tasks":[]}');
    expect(complete).toHaveBeenCalledTimes(1);
    const request = complete.mock.calls[0][0] as any;
    expect(request.tools).toEqual([]);
    expect(request.maxTokens).toBe(2048);
    expect(request.reasoning).toBe('off');
    expect(request.model).toContain('primary-model');
    expect(request.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: input.message }] }]);
    expect(request.systemPrompt).toBeUndefined();
    expect(request.sessionId).toBeUndefined();
    expect(request.requestMetadata.creditContext).toEqual({ conversationId: input.cid, turnId: input.turnId });
    expect(meter.taskTokens(input.cid)).toBe(30);
    await expect(run({ ...input, userId: 'another-account' })).rejects.toThrow('cancelled');
    await expect(run({ ...input, message: 'x'.repeat(64_001) })).rejects.toThrow('input limit');
    const controller = new AbortController(); controller.abort();
    await expect(run({ ...input, signal: controller.signal })).rejects.toThrow('cancelled');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['truncated', { content: [{ type: 'text', text: '{"tasks":' }], stopReason: 'max_tokens' }],
    ['tool request', { content: [{ type: 'tool_use', id: 't', name: 'bash', input: {} }], stopReason: 'tool_use' }],
    ['network failure', Object.assign(new Error('network fixture'), { code: 'ECONNRESET' })],
  ])('rejects %s without retrying or trying the fallback model', async (_, result) => {
    const { complete, run, input } = await setup(result);
    await expect(run(input)).rejects.toThrow();
    expect(complete).toHaveBeenCalledTimes(1);
    expect((complete.mock.calls[0][0] as any).model).toContain('primary-model');
  });
});

describe('runner › configured connector activity', () => {
  it.each(['unmarked', 'phased', 'commentary only', 'invalid final'] as const)(
    'handles %s completion replies without treating commentary as an activity request', async variant => {
      const wire: string[] = [];
      const text = (value: string, phase?: 'commentary' | 'final_answer') => ({
        type: 'text', text: value, ...(phase ? { textSignature: JSON.stringify({ v: 1, phase }) } : {}),
      });
      const complete = vi.fn(async (request: { messages: Array<{ content: unknown }> }) => {
        wire.push(JSON.stringify(request.messages));
        const lookup = '{"projectIds":["project-one"]}';
        const first = wire.length === 1;
        const output = first ? lookup : '{"cards":[]}';
        let content = [text(output)];
        if (variant === 'phased') {
          content = [text('{"projectIds":["project-two"]}', 'commentary'),
            ...(first ? [text(lookup, 'final_answer')]
              : [text('{"cards":', 'final_answer'), text('[]}', 'final_answer')])];
        } else if (variant === 'commentary only') {
          content = [text(lookup, 'commentary')];
        } else if (variant === 'invalid final') {
          content = [text(lookup, 'commentary'), text('{', 'final_answer')];
        }
        return { content, stopReason: 'end_turn', model: 'fixture', usage: { inputTokens: 10, outputTokens: 3 } };
      });
      vi.doMock('#core-agent', async () => ({
        ...(await vi.importActual<object>('#core-agent')),
        createPiProvider: () => ({ id: 'openrouter', name: 'fixture', complete, validateAuth: async () => true }),
      }));
      const auth = await import('../../../src/main/features/auth');
      const profile = await auth.addApiKey('openrouter', 'sk-or-activity-fixture', 'Fixture');
      await auth.addEntry({ provider: 'openrouter', model: 'future-lab/test-model', profileId: profile.profileId });
      const { completeConnectorActivity } = await loadRunner();
      const { runActivityDigest } = await import('../../../src/main/features/connector_activity/model-digest');
      const { createScopedTaskBudget } = await import('../../../src/main/util/conversation-cost-meter');
      const signal = new AbortController().signal;
      const budget = createScopedTaskBudget(1000);
      const read = vi.fn(async (projectId: string) => ({ projectId, todos: [], automations: [] }));
      const digest = runActivityDigest('{"items":[]}', new Set(['project-one', 'project-two']), 1, 24_000,
        input => completeConnectorActivity(RUNNER_TEST_UID, 'Prepare activity cards.', input, signal, budget), read);
      if (variant === 'commentary only') {
        await expect(digest).rejects.toThrow('activity_model_incomplete');
      } else if (variant === 'invalid final') {
        await expect(digest).rejects.toBeInstanceOf(SyntaxError);
      } else {
        await expect(digest).resolves.toBe('{"cards":[]}');
        expect(read).toHaveBeenCalledExactlyOnceWith('project-one');
        expect(wire).toHaveLength(2);
        return;
      }
      expect(read).not.toHaveBeenCalled();
      expect(wire).toHaveLength(1);
    },
  );
});

describe('runner › bounded Skill creation correction', () => {
  async function setup(result: any) {
    const complete = vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    vi.doMock('#core-agent', async () => ({
      ...(await vi.importActual<any>('#core-agent')),
      createPiProvider: () => ({ id: 'openrouter', name: 'test', complete, validateAuth: async () => true }),
    }));
    const users = await import('../../../src/main/features/users');
    const auth = await import('../../../src/main/features/auth');
    users.activateUser('skill-correction-owner');
    const profile = await auth.addApiKey('openrouter', 'sk-or-correction-fixture', 'Fixture');
    await auth.addEntry({ provider: 'openrouter', model: 'future-lab/test-model', profileId: profile.profileId });
    const { completeSkillCreationCorrection } = await loadRunner();
    const input = { userId: 'skill-correction-owner', cid: 'correction-task', turnId: 'correction-turn',
      message: 'Repair only the supplied proposal.', signal: new AbortController().signal };
    return { complete, run: completeSkillCreationCorrection, input };
  }

  it('offers no tools or task session, retains billing attribution and charges the task token backstop', async () => {
    const { complete, run, input } = await setup({
      content: [{ type: 'text', text: '<skill>corrected</skill>' }], stopReason: 'end_turn',
      usage: { inputTokens: 20, outputTokens: 10 }, model: 'test-model',
    });
    const meter = await import('../../../src/main/util/conversation-cost-meter');
    meter.resetTaskTokens(input.cid);
    expect(await run(input)).toBe('<skill>corrected</skill>');
    expect(complete).toHaveBeenCalledTimes(1);
    const request = complete.mock.calls[0][0] as any;
    expect(request.tools).toEqual([]);
    expect(request.maxTokens).toBe(8192);
    expect(request.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: input.message }] }]);
    expect(request.systemPrompt).toBeUndefined();
    expect(request.requestMetadata.creditContext).toEqual({ conversationId: input.cid, turnId: input.turnId });
    expect(meter.taskTokens(input.cid)).toBe(30);
    await expect(run({ ...input, userId: 'another-account' })).rejects.toThrow('cancelled');
    await expect(run({ ...input, message: 'x'.repeat(64_001) })).rejects.toThrow('input limit');
    const controller = new AbortController(); controller.abort();
    await expect(run({ ...input, signal: controller.signal })).rejects.toThrow('cancelled');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['truncated', { content: [{ type: 'text', text: '<skill>partial</skill>' }], stopReason: 'max_tokens' }],
    ['tool request', { content: [{ type: 'tool_use', id: 't', name: 'bash', input: {} }], stopReason: 'tool_use' }],
    ['oversized', { content: [{ type: 'text', text: 'x'.repeat(64_001) }], stopReason: 'end_turn' }],
    ['empty', { content: [], stopReason: 'end_turn' }],
    ['network failure', Object.assign(new Error('network fixture'), { code: 'ECONNRESET' })],
  ])('rejects %s without another generation attempt', async (_, result) => {
    const { complete, run, input } = await setup(result);
    await expect(run(input)).rejects.toThrow();
    expect(complete).toHaveBeenCalledTimes(1);
  });
});

describe('runner public configured model and credential recovery', () => {
  it('builds a declared API-key provider with its configured endpoint and model budget', async () => {
    const createPiProvider = vi.fn(({ provider, customModel }: any) => ({ id: provider, name: 'Declared provider',
      async *stream() { yield { type: 'text_delta' as const, text: 'ok' }; yield { type: 'message_end' as const, model: customModel.id, stopReason: 'end_turn' as const }; },
      complete: vi.fn(), validateAuth: vi.fn() }));
    vi.doMock('#core-agent', async () => ({ ...await vi.importActual<any>('#core-agent'), createPiProvider }));
    const { clientConfig } = await import('../../../src/main/features/client_config');
    clientConfig.applyServerPayload({ immediate: { model_catalog: {
      providers: { acme: [{ id: 'acme-vision', contextWindow: 96000, maxTokens: 8192, supportsVision: true }] },
      openai_compatible_providers: { acme: { label: 'Acme', baseUrl: 'https://api.acme.example/v1' } },
    } }, restart: {}, config_hash: 'declared-runner' }, 'declared-runner');
    const auth = await import('../../../src/main/features/auth');
    await auth.addApiKeyEntry('acme', 'acme-vision', 'synthetic-declared-key');
    expect(await auth.getChatPreloadApi()).toBe('openai-completions');
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gconv-declared-runner', userId: RUNNER_TEST_UID });
    for await (const _ of (built.runner as any).providers.get('acme').stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) { }
    expect(createPiProvider).toHaveBeenCalledOnce();
    expect(createPiProvider).toHaveBeenCalledWith(expect.objectContaining({ provider: 'acme', apiKey: 'synthetic-declared-key',
      customModel: expect.objectContaining({ api: 'openai-completions', baseUrl: 'https://api.acme.example/v1', contextWindow: 96000, maxTokens: 8192, input: ['text', 'image'] }) }));
  });

  it('rebuilds the same OAuth candidate with the replacement key after one upstream 401', async () => {
    const used: string[] = [];
    const createPiProvider = vi.fn(({ provider, apiKey }: any) => ({ id: provider, name: 'OAuth recovery',
      complete: async () => { used.push(apiKey); if (apiKey === 'synthetic-old') throw Object.assign(new Error('Unauthorized'), { status: 401 });
        return { role: 'assistant', model: 'gpt-5.6-sol', content: [{ type: 'text', text: 'recovered' }], stopReason: 'end_turn' }; },
      stream: vi.fn(), validateAuth: vi.fn() }));
    vi.doMock('#core-agent', async () => ({ ...await vi.importActual<any>('#core-agent'), createPiProvider }));
    const auth = await import('../../../src/main/features/auth');
    const refreshApiKey = vi.fn(async (rejected: string) => rejected === 'synthetic-old' ? 'synthetic-new' : undefined);
    vi.spyOn(auth, 'pickChatEntryGroup').mockResolvedValue([{ entryId: 'refresh-entry', profileId: 'oauth-recovery-owner', provider: 'openai', model: 'gpt-5.6-sol', apiKey: 'synthetic-old', refreshApiKey }]);
    const { buildRunner } = await loadRunner();
    const built = await buildRunner({ sessionId: 'gconv-public-oauth-recovery', userId: RUNNER_TEST_UID });
    const result = await (built.runner as any).providers.get('openai').complete({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] });
    expect(result.content).toContainEqual({ type: 'text', text: 'recovered' });
    expect(used).toEqual(['synthetic-old', 'synthetic-new']);
    expect(refreshApiKey).toHaveBeenCalledExactlyOnceWith('synthetic-old');
    expect(createPiProvider).toHaveBeenCalledTimes(2);
    expect((await import('../../../src/main/model/core-agent/profile-cooldown')).getCooldown('oauth-recovery-owner')).toBeUndefined();
  });
});

describe('runner legacy capacity remediation', () => {
  it('explains an all-small saved configuration before constructing a model provider', async () => {
    const paths = await import('../../../src/main/paths');
    const secrets = await import('../../../src/main/util/local-secret-store');
    const file = paths.userAuthProfilesFile(RUNNER_TEST_UID);
    const context = { namespace: 'auth.profiles', ownerId: RUNNER_TEST_UID, recordId: 'auth-profiles.json' };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, secrets.encryptLocalSecret(context, JSON.stringify({ version: 6, profiles: {
      'custom:small': { type: 'api_key', provider: 'custom', label: 'small', key: 'synthetic-small', baseUrl: 'https://capacity.example/v1', contextWindow: 31999, maxTokens: 8192, createdAt: 1, lastUsed: 0 },
    }, entries: [{ entryId: 'small-entry', provider: 'custom', profileId: 'custom:small', model: 'small-fixture', createdAt: 1, lastUsed: 0 }] })));
    const before = fs.readFileSync(file, 'utf8');
    const { t } = await import('../../../src/main/i18n');
    const { buildRunner } = await loadRunner();
    await expect(buildRunner({ sessionId: 'gconv-small-remediation', userId: RUNNER_TEST_UID }))
      .rejects.toThrow(t('errors.model_context_too_small', { minimum: 32000 }));
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
});

it('applies the shared retry blacklist on runner load and after immediate configuration changes', async () => {
  const {clientConfig} = await import('../../../src/main/features/client_config');
  const errors = await import('../../../src/core-agent/src/shared/errors');
  const auth = await import('../../../src/main/features/auth');
  const key = await auth.addApiKey('anthropic', 'synthetic-retry-policy-key', 'Retry fixture');
  await auth.addEntry({provider: 'anthropic', model: 'claude-opus-5', profileId: key.profileId});
  const failure = () => Object.assign(new Error('Controlled request failure'), {status: 500});
  errors.configureRetryErrorPolicy();
  expect(errors.classifyRetryableError(failure())).not.toBeNull();
  const apply = (permanent: number[]) => clientConfig.applyServerPayload({immediate: {
    'model.retry_error_policy': {permanent_statuses: permanent},
  }, restart: {}}, '');
  try {
    apply([500]);
    const {buildRunner} = await loadRunner();
    await buildRunner({sessionId: 'gconv-retry-policy', userId: RUNNER_TEST_UID});
    expect(errors.classifyRetryableError(failure())).toBeNull();
    apply([400]);
    await vi.waitFor(() => expect(errors.classifyRetryableError(failure())).not.toBeNull());
    expect(errors.classifyRetryableError(Object.assign(new Error('Controlled request failure'), {status: 400}))).toBeNull();
  } finally { errors.configureRetryErrorPolicy(); }
});

it.each(['stream', 'complete'] as const)('shares an OAuth renewal across sibling models in %s', async mode => {
  const profileId = 'anthropic:shared';
  const models = ['claude-opus-5', 'claude-opus-4-8'];
  const refreshApiKey = vi.fn(async () => 'renewed');
  const calls: string[] = [];
  const createPiProvider = ({ apiKey }: { apiKey: string }) => {
    const request = (model: string) => {
      calls.push(model);
      if (apiKey !== 'renewed') throw Object.assign(new Error('Expired'), { status: 401 });
      if (model === models[0]) throw Object.assign(new Error('Forbidden'), { status: 403 });
      return { model, content: [{ type: 'text', text: 'served' }], stopReason: 'end_turn' };
    };
    return {
      id: 'anthropic', name: 'Fixture',
      complete: async ({ model }: any) => request(model),
      async *stream({ model }: any) { yield { type: 'message_end', ...request(model) }; },
    };
  };
  vi.doMock('#core-agent', async () => ({ ...(await vi.importActual<any>('#core-agent')), createPiProvider }));
  const auth = await import('../../../src/main/features/auth');
  const pick = vi.spyOn(auth, 'pickChatEntryGroup').mockResolvedValue(models.map(model => ({
    entryId: model, provider: 'anthropic', model, profileId, cooldownId: profileId, apiKey: 'stale', refreshApiKey,
  })));
  try {
    const { buildRunner } = await loadRunner();
    const { runner } = await buildRunner({ sessionId: 'gconv-sibling', userId: RUNNER_TEST_UID });
    const provider = (runner as any).providers.get('anthropic');
    const params = { model: models[0], messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] };
    let answer;
    if (mode === 'complete') answer = await provider.complete(params);
    else for await (const event of provider.stream(params)) {
      if (event.type === 'message_end') answer = event;
    }
    expect(answer?.content).toEqual([{ type: 'text', text: 'served' }]);
    expect(calls).toEqual([models[0], ...models]);
    expect(refreshApiKey).toHaveBeenCalledTimes(1);
    const { getCooldown } = await import('../../../src/main/model/core-agent/profile-cooldown');
    expect(getCooldown(profileId)).toBeUndefined();
  } finally { pick.mockRestore(); }
});
