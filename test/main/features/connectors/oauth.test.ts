import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const oauthProgress = vi.fn();
const logInfo = vi.fn();
const logWarn = vi.fn();
const connectorApiKeyHeaders = vi.fn<() => Record<string, string>>();

function mockElectron() {
  vi.doMock('electron', () => ({
    app: {
      isPackaged: false,
      getVersion: () => '1.5.1',
      getAppPath: () => process.cwd(),
    },
    shell: { openExternal: vi.fn(async () => {}) },
  }));
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  connectorApiKeyHeaders.mockReset();
  connectorApiKeyHeaders.mockReturnValue({ Authorization: 'Bearer orkas-connector-key' });
  mockElectron();
  vi.doMock('../../../../src/main/features/connectors/_server_bridge', () => ({
    accountApiBase: () => 'https://api.test',
    tokenStore: {
      getDeviceId: () => 'device-1',
      authHeaders: () => ({}),
    },
  }));
  vi.doMock('../../../../src/main/features/config', () => ({
    getLanguage: () => 'en',
  }));
  vi.doMock('../../../../src/main/features/connectors/oauth-events', () => ({
    broadcastOAuthConnectProgress: oauthProgress,
  }));
  vi.doMock('../../../../src/main/features/connectors/api-key', () => ({
    connectorApiKeyHeaders,
  }));
  vi.doMock('../../../../src/main/logger', () => ({
    createLogger: () => ({
      error: vi.fn(),
      warn: logWarn,
      info: logInfo,
      debug: vi.fn(),
    }),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock('electron');
  vi.doUnmock('../../../../src/main/features/connectors/_server_bridge');
  vi.doUnmock('../../../../src/main/features/config');
  vi.doUnmock('../../../../src/main/features/connectors/oauth-events');
  vi.doUnmock('../../../../src/main/features/connectors/api-key');
});

describe('features/connectors/oauth', () => {
  it('does not infer broader, unrelated or lookalike permissions from a Search Console read grant', async () => {
    const { missingRequiredOAuthScopes } = await import('../../../../src/main/features/connectors/oauth-scopes');
    const read = 'https://www.googleapis.com/auth/webmasters.readonly';
    const full = 'https://www.googleapis.com/auth/webmasters';
    expect(missingRequiredOAuthScopes([full], [read])).toEqual([full]);
    expect(missingRequiredOAuthScopes([read], [full + '.invalid'])).toEqual([read]);
    expect(missingRequiredOAuthScopes([read], [full.toUpperCase()])).toEqual([read]);
    expect(missingRequiredOAuthScopes(['https://www.googleapis.com/auth/calendar'], [full]))
      .toEqual(['https://www.googleapis.com/auth/calendar']);
    expect(missingRequiredOAuthScopes([read], [])).toEqual([read]);
  });

  it.each(['webmasters.readonly', 'webmasters'])(
    'accepts Search Console read capability from an existing %s grant', async permission => {
      const scope = 'https://www.googleapis.com/auth/' + permission;
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({
        code: 0, access_token: 'fixture-access', scope, expires_in: 3600,
      }) })));
      const oauth = await import('../../../../src/main/features/connectors/oauth');
      const catalog = await import('../../../../src/main/features/connectors/catalog');
      const result = oauth.startOAuth('u1', catalog.findCatalogEntry('gsearch-console')!);
      const observed = result.then(value => ({ value }), error => ({ error }));
      await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=fixture');
      expect(await observed).toMatchObject({ value: { access_token: 'fixture-access', scopes: [scope] } });
    },
  );

  it.each([
    ['connector_oauth', 1, false, 'rejected'],
    ['connector_oauth', 0, false, 'success'],
    ['connector_oauth', 'private-code-canary', true, 'invalid'],
    ['composio', 1, false, 'rejected'],
    ['composio', 0, false, 'success'],
  ] as const)('diagnoses %s exchange API result %s with safe field presence only', async (kind, code, present, apiResult) => {
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(
      String(url).endsWith('/composio/start')
        ? { code: 0, redirect_url: 'https://connect.test/oauth' }
        : { code, msg: 'private-message-canary',
          ...(present ? { access_token: 'private-access-canary' } : {}),
          refresh_token: 'private-refresh-canary' },
    )));
    vi.stubGlobal('fetch', fetchMock);
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const pending = kind === 'composio'
      ? oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any)
      : oauth.startOAuth('u1', catalog.findCatalogEntry('bing-webmaster')!);
    // Composio must finish its start request before the deep link arrives.
    const { shell } = await import('electron');
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalled());
    const rejected = expect(pending).rejects.toMatchObject({ code: kind === 'composio' && code !== 0 ? 'exchange_http_4xx' : 'invalid_exchange_response' });
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=private-exchange-canary');
    await rejected;
    expect(logWarn).toHaveBeenCalledWith('connector OAuth exchange failed', expect.objectContaining({
      exchange_response: { kind, api_result: apiResult, required_fields_present: present },
    }));
    expect(JSON.stringify(logWarn.mock.calls)).not.toMatch(/private-/);
    expect(fetchMock).toHaveBeenCalledTimes(kind === 'composio' ? 2 : 1);
  });


  it.each(['missing_key', 'interrupted_body'] as const)('releases the pending start after %s and allows a fresh flow', async (failure) => {
    if (failure === 'missing_key') {
      // Keep the module binding stable across dynamic imports; vary only this call.
      connectorApiKeyHeaders.mockImplementationOnce(() => {
        throw Object.assign(new Error('Configure an Orkas API Key.'), { code: 'orkas_api_key_required' });
      });
    }
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200,
      text: async () => { throw new Error('Controlled interrupted start body'); } }));
    vi.stubGlobal('fetch', fetchMock);
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const { shell } = await import('electron');
    const error = await oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any).catch(error => error);
    expect(connectorApiKeyHeaders).toHaveBeenCalledOnce();
    if (failure === 'missing_key') expect(error).toMatchObject({ code: 'orkas_api_key_required' });
    else expect(error).toMatchObject({ message: 'Controlled interrupted start body' });
    expect(fetchMock).toHaveBeenCalledTimes(failure === 'missing_key' ? 0 : 1);
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(oauth.cancelInFlightOAuth()).toBe(false);
    const retry = oauth.startOAuth('u1', catalog.findCatalogEntry('bing-webmaster')!)
      .then(value => ({ value }), error => ({ error }));
    expect(oauth.cancelInFlightOAuth()).toBe(true);
    await expect(retry).resolves.toMatchObject({ error: { code: 'user_cancelled' } });
  });

  it('keeps the full consent timeout after the Composio start completes and permits retry after expiry', async () => {
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const { shell } = await import('electron');
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
    vi.useFakeTimers();
    try {
      let result: unknown;
      void oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any)
        .then(value => { result = { value }; }, error => { result = { error }; });
      await vi.advanceTimersByTimeAsync(1000);
      finish(new Response(JSON.stringify({ code: 0, redirect_url: 'https://provider.example/connect' })));
      await vi.advanceTimersByTimeAsync(0);
      expect(shell.openExternal).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toMatchObject({ error: { code: 'flow_timeout' } });
      expect(oauth.cancelInFlightOAuth()).toBe(false);
      const retry = oauth.startOAuth('u1', catalog.findCatalogEntry('bing-webmaster')!)
        .then(value => ({ value }), error => ({ error }));
      expect(oauth.cancelInFlightOAuth()).toBe(true);
      await expect(retry).resolves.toMatchObject({ error: { code: 'user_cancelled' } });
    } finally {
      oauth.cancelInFlightOAuth();
      vi.useRealTimers();
    }
  });

  it('cancels an unfinished Composio start without opening its late consent URL', async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const { shell } = await import('electron');
    const result = oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any)
      .then(value => ({ value }), error => ({ error }));
    const cancelled = oauth.cancelInFlightOAuth();
    finish(new Response(JSON.stringify({ code: 0, redirect_url: 'https://provider.example/old' })));
    await new Promise<void>(resolve => setImmediate(resolve));
    const opened = vi.mocked(shell.openExternal).mock.calls.length;
    oauth.cancelInFlightOAuth();
    expect(await result).toMatchObject({ error: { code: 'user_cancelled' } });
    expect(cancelled).toBe(true);
    expect(opened).toBe(0);
  });

  it.each(['success', 'failure'] as const)('preserves the current authorization after a late Composio start %s', async (outcome) => {
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => String(url).endsWith('/composio/start')
      ? new Promise<Response>(resolve => { finish = resolve; })
      : Promise.resolve(new Response(JSON.stringify({ code: 0, access_token: 'current-access', scope: 'webmaster.read',
        connection_id: 'old-connection', connection_token: 'a'.repeat(43), toolkit: 'gmail', auth_config_id: 'ac_public' })))));
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const { shell } = await import('electron');
    const outcomes: unknown[] = [];
    try {
      void oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any).then(
        () => outcomes.push(['old', 'success']), error => outcomes.push(['old', error.code]));
      void oauth.startOAuth('u1', catalog.findCatalogEntry('bing-webmaster')!).then(
        grant => outcomes.push(['current', grant.access_token]), error => outcomes.push(['current', error.code]));
      finish(new Response(JSON.stringify(outcome === 'success'
        ? { code: 0, redirect_url: 'https://provider.example/old' } : { code: 1, msg: 'Controlled old start failure' }),
      { status: outcome === 'success' ? 200 : 400 }));
      await new Promise<void>(resolve => setImmediate(resolve));
      await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=current');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(outcomes).toEqual([['old', 'superseded'], ['current', 'current-access']]);
      expect(shell.openExternal).toHaveBeenCalledTimes(1);
    } finally {
      oauth.cancelInFlightOAuth();
      for (const result of timers.mock.results) if (result.type === 'return') clearTimeout(result.value);
      timers.mockRestore();
    }
  });

  it.each(['connector_oauth', 'google_picker', 'composio'] as const)(
    'ignores an obsolete %s browser-open failure', async (kind) => {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
        String(url).endsWith('/composio/start') ? { code: 0, redirect_url: 'https://provider.example/old' }
          : { code: 0, access_token: 'current-access', scope: 'webmaster.read' }))));
      const oauth = await import('../../../../src/main/features/connectors/oauth');
      const catalog = await import('../../../../src/main/features/connectors/catalog');
      const { shell } = await import('electron');
      let failOpen!: (error: Error) => void;
      vi.mocked(shell.openExternal).mockImplementationOnce(() => new Promise((_resolve, reject) => { failOpen = reject; }));
      const old = (kind === 'composio' ? oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any)
        : kind === 'google_picker' ? oauth.startGoogleSheetsPicker(['sheet-1'])
          : oauth.startOAuth('u1', catalog.findCatalogEntry('bing-webmaster')!))
        .then(value => ({ value }), error => ({ error }));
      await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(1));
      const current = oauth.startOAuth('u1', catalog.findCatalogEntry('bing-webmaster')!)
        .then(value => ({ value }), error => ({ error }));
      failOpen(new Error('Controlled browser-open failure'));
      await new Promise<void>(resolve => setImmediate(resolve));
      await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=current');
      expect(await old).toMatchObject({ error: { code: 'superseded' } });
      expect(await current).toMatchObject({ value: { access_token: 'current-access' } });
      oauth.cancelInFlightOAuth();
    });

  it('ignores callbacks while Composio is starting and exchanges only after consent opens', async () => {
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn((url: string) => String(url).endsWith('/composio/start')
      ? new Promise<Response>(resolve => { finish = resolve; })
      : Promise.resolve(new Response(JSON.stringify({ code: 0, connection_id: 'current-connection',
        connection_token: 'a'.repeat(43), toolkit: 'gmail', auth_config_id: 'ac_public' }))));
    vi.stubGlobal('fetch', fetchMock);
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const { shell } = await import('electron');
    const pending = oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any);
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=obsolete');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finish(new Response(JSON.stringify({ code: 0, redirect_url: 'https://provider.example/current' })));
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(1));
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=current');
    await expect(pending).resolves.toMatchObject({ connection_id: 'current-connection' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['connector_oauth', 'success'], ['connector_oauth', 'failure'],
    ['google_picker', 'success'], ['google_picker', 'failure'],
    ['composio', 'success'], ['composio', 'failure'],
  ] as const)('keeps a replacement %s flow active when its old exchange returns %s', async (kind, outcome) => {
    let finishOld!: (response: Response) => void;
    let exchanges = 0;
    const grant = (access: string) => ({ code: 0, access_token: access,
      scope: 'webmaster.read https://www.googleapis.com/auth/drive.file', picked_file_ids: 'sheet-1',
      connection_id: access, connection_token: 'a'.repeat(43), toolkit: 'gmail', auth_config_id: 'ac_public' });
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (String(url).endsWith('/composio/start')) return Promise.resolve(new Response(JSON.stringify({
        code: 0, redirect_url: 'https://provider.example/connect',
      })));
      if (++exchanges === 1) return new Promise<Response>(resolve => { finishOld = resolve; });
      return Promise.resolve(new Response(JSON.stringify(grant('current-access'))));
    }));
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const { shell } = await import('electron');
    const start = () => kind === 'composio'
      ? oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any)
      : kind === 'google_picker' ? oauth.startGoogleSheetsPicker(['sheet-1'])
        : oauth.startOAuth('u1', catalog.findCatalogEntry('bing-webmaster')!);
    const old = start().then(value => ({ value }), error => ({ error }));
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(1));
    const oldCallback = oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=old');
    await vi.waitFor(() => expect(finishOld).toBeTypeOf('function'));
    const settled = vi.fn();
    let currentResult: unknown;
    void start().then(value => { settled('success'); currentResult = { value }; },
      error => { settled('failure'); currentResult = { error }; });
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(2));
    await expect(old).resolves.toMatchObject({ error: { code: 'superseded' } });
    finishOld(new Response(JSON.stringify(outcome === 'success' ? grant('stale-access') : { code: 1, msg: 'old exchange rejected' })));
    await oldCallback;
    const settledByOld = settled.mock.calls.length;
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=current');
    await new Promise<void>(resolve => setImmediate(resolve));
    // Clean up even a broken implementation that loses the replacement handle.
    oauth.cancelInFlightOAuth();
    expect(settledByOld).toBe(0);
    expect(currentResult).toMatchObject({ value: kind === 'composio'
      ? { connection_id: 'current-access', connection_token: 'a'.repeat(43) }
      : kind === 'google_picker' ? { grant: { access_token: 'current-access' }, pickedFileIds: ['sheet-1'] }
        : { access_token: 'current-access' } });
  });

  it.each(['connector_oauth', 'google_picker', 'composio'] as const)(
    'redeems a %s callback only once and ignores duplicate terminal callbacks during exchange', async (kind) => {
      const finishes: Array<(response: Response) => void> = [];
      const fetchMock = vi.fn((url: string) => String(url).endsWith('/composio/start')
        ? Promise.resolve(new Response(JSON.stringify({ code: 0, redirect_url: 'https://provider.example/connect' })))
        : new Promise<Response>(resolve => { finishes.push(resolve); }));
      vi.stubGlobal('fetch', fetchMock);
      const oauth = await import('../../../../src/main/features/connectors/oauth');
      const catalog = await import('../../../../src/main/features/connectors/catalog');
      const { shell } = await import('electron');
      const pending = kind === 'composio'
        ? oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any, { attemptId: 'one-attempt' })
        : kind === 'google_picker' ? oauth.startGoogleSheetsPicker(['sheet-1'])
          : oauth.startOAuth('u1', catalog.findCatalogEntry('bing-webmaster')!, { attemptId: 'one-attempt' });
      const result = pending.then(value => ({ value }), error => ({ error }));
      await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(1));
      const callback = 'orkas://connectors/oauth/callback?exchange_code=one-time-code';
      const first = oauth.handleCallbackUrl(callback);
      await vi.waitFor(() => expect(finishes).toHaveLength(1));
      const duplicate = oauth.handleCallbackUrl(callback);
      await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?status=cancelled');
      const exchangeCount = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/exchange')).length;
      for (const finish of finishes) finish(new Response(JSON.stringify({ code: 0, access_token: 'access-1',
        scope: 'webmaster.read https://www.googleapis.com/auth/drive.file', picked_file_ids: 'sheet-1',
        connection_id: 'conn-1', connection_token: 'a'.repeat(43), toolkit: 'gmail', auth_config_id: 'ac_public' })));
      await Promise.all([first, duplicate]);
      const outcome = await result;
      expect(exchangeCount).toBe(1);
      expect(outcome).toMatchObject({ value: kind === 'composio'
        ? { connection_id: 'conn-1', connection_token: 'a'.repeat(43) }
        : kind === 'google_picker' ? { grant: { access_token: 'access-1' }, pickedFileIds: ['sheet-1'] }
          : { access_token: 'access-1' } });
      expect(oauthProgress).toHaveBeenCalledTimes(kind === 'google_picker' ? 0 : 1);
      expect(oauth.cancelInFlightOAuth()).toBe(false);
    });

  it('never logs callback URL components even when a stale deep link is malformed', async () => {
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback/private_callback_canary#private_fragment_canary');
    const logs = JSON.stringify([logInfo.mock.calls, logWarn.mock.calls]);
    expect(logs).not.toMatch(/private_callback_canary|private_fragment_canary/);
    expect(logWarn).toHaveBeenCalledWith('connector callback arrived with no pending flow');
  });

  it('rejects an unsafe Composio redirect without opening it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      code: 0, redirect_url: 'javascript:alert(document.domain)',
    }))));

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const { shell } = await import('electron');
    const entry = catalog.findCatalogEntry('gmail');
    expect(entry).toBeTruthy();

    await expect(oauth.startComposioConnect(entry!)).rejects.toMatchObject({
      message: 'invalid Composio redirect URL',
      code: 'invalid_redirect_url',
    });
    expect(shell.openExternal).not.toHaveBeenCalled();
  });


  it('uses Bearer auth for the existing Composio start and exchange routes', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: 0,
        redirect_url: 'https://provider.example/connect',
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: 0,
        connection_id: 'conn-1',
        connection_token: 'a'.repeat(43),
        toolkit: 'gmail',
        auth_config_id: 'auth-config-public-id',
        account_label: 'user@example.com',
      }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const { shell } = await import('electron');
    const pending = oauth.startComposioConnect({
      id: 'gmail',
      display_name: 'Gmail',
      auth_mode: 'composio',
      composio: { toolkit: 'gmail', auth_config_id: 'auth-config-public-id', tools: [] },
    } as any);
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledWith('https://provider.example/connect'));
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=exchange-1');

    await expect(pending).resolves.toMatchObject({
      connection_id: 'conn-1',
      connection_token: 'a'.repeat(43),
      toolkit: 'gmail',
      auth_config_id: 'auth-config-public-id',
      account_label: 'user@example.com',
    });
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.headers).toMatchObject({ Authorization: 'Bearer orkas-connector-key' });
    }
    expect(JSON.stringify(logInfo.mock.calls)).not.toContain('a'.repeat(43));
  });

  it.each([
    ['missing', undefined], ['empty', ''], ['short', 'a'.repeat(42)], ['long', 'a'.repeat(44)],
    ['whitespace', 'a'.repeat(42) + ' '], ['non-ASCII', 'a'.repeat(42) + '中'], ['non-string', { token: 'a'.repeat(43) }],
  ])('requires reconnect when a consumed exchange credential is %s', async (_kind, connectionToken) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, redirect_url: 'https://provider.example/connect' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, connection_id: 'legacy', toolkit: 'gmail', auth_config_id: 'ac_public', connection_token: connectionToken })));
    vi.stubGlobal('fetch', fetchMock);
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const { shell } = await import('electron');
    const pending = oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'connector_reconnect_required' });
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalled());
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=consumed-code');
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(oauth.cancelInFlightOAuth()).toBe(false);
  });

  it.each(['http_503', 'truncated_body'])('requires fresh authorization after %s without retrying the consumed exchange', async (failure) => {
    const start = () => new Response(JSON.stringify({ code: 0, redirect_url: 'https://provider.example/connect' }));
    const broken = failure === 'http_503'
      ? new Response(JSON.stringify({ code: 1, msg: 'Temporarily unavailable' }), { status: 503 })
      : { ok: true, status: 200, text: async () => { throw new Error('response body interrupted'); } };
    const fetchMock = vi.fn()
      .mockImplementationOnce(start)
      .mockResolvedValueOnce(broken)
      .mockImplementationOnce(start)
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: 0, connection_id: 'replacement', connection_token: 'b'.repeat(43), toolkit: 'gmail', auth_config_id: 'ac_public',
      })));
    vi.stubGlobal('fetch', fetchMock);
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const { shell } = await import('electron');
    const entry = { id: 'gmail', auth_mode: 'composio' } as any;
    const first = oauth.startComposioConnect(entry);
    const failed = expect(first).rejects.toMatchObject({ code: failure === 'http_503' ? 'exchange_http_5xx' : 'exchange_failed' });
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(1));
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=consumed');
    await failed;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(oauth.cancelInFlightOAuth()).toBe(false);
    const replacement = oauth.startComposioConnect(entry);
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(2));
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=fresh');
    await expect(replacement).resolves.toMatchObject({ connection_id: 'replacement', connection_token: 'b'.repeat(43) });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/connectors/composio/start', '/connectors/composio/exchange',
      '/connectors/composio/start', '/connectors/composio/exchange',
    ]);
    expect(JSON.parse(fetchMock.mock.calls[3][1].body).exchange_code).toBe('fresh');
  });

  it('does not retry a lost credential exchange response or duplicate callback', async () => {
    let failExchange!: (error: Error) => void;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, redirect_url: 'https://provider.example/connect' })))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failExchange = reject; }));
    vi.stubGlobal('fetch', fetchMock);
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const { shell } = await import('electron');
    const pending = oauth.startComposioConnect({ id: 'gmail', auth_mode: 'composio' } as any);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'exchange_failed' });
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalled());
    const callback = oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=lost-response');
    await vi.waitFor(() => expect(failExchange).toBeTypeOf('function'));
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=lost-response');
    failExchange(new Error('response lost'));
    await callback;
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(['success', 'failure'])('ignores a cancelled exchange completing with %s while reconnecting', async (outcome) => {
    let finishOld!: (value: Response) => void;
    let failOld!: (error: Error) => void;
    const startResponse = () => new Response(JSON.stringify({ code: 0, redirect_url: 'https://provider.example/connect' }));
    const grantResponse = (token: string) => new Response(JSON.stringify({
      code: 0, connection_id: 'conn-1', connection_token: token, toolkit: 'gmail', auth_config_id: 'ac_public',
    }));
    const fetchMock = vi.fn()
      .mockImplementationOnce(startResponse)
      .mockImplementationOnce(() => new Promise<Response>((resolve, reject) => { finishOld = resolve; failOld = reject; }))
      .mockImplementationOnce(startResponse)
      .mockImplementationOnce(() => grantResponse('b'.repeat(43)));
    vi.stubGlobal('fetch', fetchMock);
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const { shell } = await import('electron');
    const entry = { id: 'gmail', auth_mode: 'composio' } as any;
    const first = oauth.startComposioConnect(entry);
    const cancelled = expect(first).rejects.toMatchObject({ code: 'user_cancelled' });
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(1));
    const oldCallback = oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=old');
    await vi.waitFor(() => expect(finishOld).toBeTypeOf('function'));
    expect(oauth.cancelInFlightOAuth()).toBe(true);
    await cancelled;
    const replacement = oauth.startComposioConnect(entry);
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(2));
    if (outcome === 'success') finishOld(grantResponse('a'.repeat(43)));
    else failOld(new Error('old response lost'));
    await oldCallback;
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=new');
    await expect(replacement).resolves.toMatchObject({ connection_token: 'b'.repeat(43) });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('rejects a server-bridge connector grant when the user unchecked a required scope', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        provider: 'bing',
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'openid email',
        account_label: 'user@example.com',
      }),
    })));

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!);
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=exchange-1');

    await expect(pending).rejects.toMatchObject({
      message: 'missing_required_scopes',
      code: 'missing_required_scopes',
    });
  });

  it('resolves a server-bridge connector grant when all required scopes are present', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        provider: 'bing',
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'openid email webmaster.read',
        account_label: 'user@example.com',
      }),
    })));

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!);
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=exchange-1');

    await expect(pending).resolves.toMatchObject({
      access_token: 'access-1',
      scopes: expect.arrayContaining(['webmaster.read']),
    });
    const successLog = logInfo.mock.calls.find(([message]) => message === 'connector OAuth grant resolved');
    expect(successLog?.[1]).toMatchObject({ catalog_id: 'bing-webmaster', has_account_label: true });
    expect(successLog?.[1]).not.toHaveProperty('account_label');
    expect(JSON.stringify(successLog)).not.toContain('user@example.com');
  });

  it('announces the app return before starting callback exchange work', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        provider: 'bing',
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'openid email webmaster.read',
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!, { attemptId: 'attempt-return' });
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=exchange-1');
    await pending;

    expect(oauthProgress).toHaveBeenCalledWith({
      attempt_id: 'attempt-return',
      catalog_id: 'bing-webmaster',
    });
    expect(oauthProgress.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
  });

  it('rejects and preserves the server reason when the callback reports a non-scope OAuth error', async () => {
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('github');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!);
    await oauth.handleCallbackUrl(
      'orkas://connectors/oauth/callback?status=error&reason=github_app_not_installed',
    );

    await expect(pending).rejects.toThrow(/server error: github_app_not_installed/);
  });

  // The exchange redeems a one-time code AFTER the user already granted consent at the provider.
  // A structured session-store 503 is emitted by the auth dependency before the exchange handler
  // runs, so the code is definitely still present and the retry must recover transparently.
  it('retries the token exchange on a pre-handler session-store 503 and then succeeds', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: 1,
        msg: '系统繁忙',
        error_code: 'session_store_unavailable',
        retryable: true,
      }), { status: 503 }))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          code: 0,
          provider: 'bing',
          access_token: 'access-1',
          refresh_token: 'refresh-1',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'openid email webmaster.read',
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!);
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=exchange-1');

    await expect(pending).resolves.toMatchObject({ access_token: 'access-1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('surfaces exchange_http_5xx only after exhausting retries when the server stays busy', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      code: 1,
      msg: '系统繁忙',
      error_code: 'session_store_unavailable',
      retryable: true,
    }), { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!);
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=exchange-1');

    await expect(pending).rejects.toMatchObject({ code: 'exchange_http_5xx' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries a token exchange when the first network attempt does not get through', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          code: 0,
          provider: 'bing',
          access_token: 'access-after-retry',
          refresh_token: 'refresh-after-retry',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'openid email webmaster.read',
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!);
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=exchange-1');

    await expect(pending).resolves.toMatchObject({ access_token: 'access-after-retry' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // 4xx means the code itself was rejected (expired / device mismatch / already consumed).
  // Replaying it cannot help and would just delay the error the user needs to see.
  it('does not retry the token exchange on a 4xx', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 400,
      text: async () => '{"code":1,"msg":"oauth_code_invalid","detail":"private-message-canary"}',
    }));
    vi.stubGlobal('fetch', fetchMock);

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!);
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=exchange-1');

    await expect(pending).rejects.toMatchObject({ code: 'exchange_http_4xx', message: expect.not.stringContaining('private-') });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, JSON.stringify({ code: 1, error: { code: 'connector_reconnect_required', message: 'private-detail' } }), 'exchange_http_4xx', 'connector_reconnect_required'],
    [200, 'private-invalid-json', 'exchange_failed', 'exchange'],
  ] as const)('keeps only safe rejection details for HTTP %s', async (status, text, code, marker) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(text, { status })));
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const pending = oauth.startOAuth('u1', catalog.findCatalogEntry('bing-webmaster')!);
    const failed = expect(pending).rejects.toMatchObject({ code, message: expect.not.stringContaining('private-') });
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=fixture');
    await failed;
    await expect(pending).rejects.toThrow(marker);
  });

  // The renderer keys `result:'cancelled'` off these codes now, not off English substrings.
  it('tags a provider-side cancel as user_cancelled', async () => {
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!);
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?status=cancelled');

    await expect(pending).rejects.toMatchObject({ code: 'user_cancelled' });
  });

  it('tags a callback with no exchange_code as missing_exchange_code', async () => {
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const pending = oauth.startOAuth('u1', entry!);
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback');

    await expect(pending).rejects.toMatchObject({ code: 'missing_exchange_code' });
  });

  it('tags a superseding connect as superseded', async () => {
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('bing-webmaster');
    expect(entry).toBeTruthy();

    const first = oauth.startOAuth('u1', entry!);
    const second = oauth.startOAuth('u1', entry!);

    await expect(first).rejects.toMatchObject({ code: 'superseded' });
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?status=cancelled');
    await expect(second).rejects.toMatchObject({ code: 'user_cancelled' });
  });

  // The two halves of the root-cause fix have to meet here: Server now sends
  // `{error_code, retryable}` on the auth layer's 503 (Server/utils/auth.py::check_login), and the
  // non-OK path must read them instead of stringifying the body into a message that downstream then
  // has to regex — in four languages — to guess intent.
  it('reads error_code/retryable off a structured 503 instead of stringifying the body', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 503,
      text: async () => JSON.stringify({
        code: 1,
        msg: '系统繁忙，请稍后重试',
        error_code: 'session_store_unavailable',
        retryable: true,
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('gsearch-console');
    expect(entry).toBeTruthy();

    const grant = {
      access_token: 'stale',
      refresh_token: 'rt-1',
      expires_at: Date.now() - 1,
      scopes: ['https://www.googleapis.com/auth/webmasters.readonly'],
      token_type: 'Bearer',
    };

    const err = await oauth.refreshIfStale('u1', entry!, grant as never).catch((e) => e);

    // Structured verdict, carried on the Error — this is what manager.ts::_isTransientConnectorFailure
    // branches on (`retryable === true`) instead of pattern-matching a localized string.
    expect(err.code).toBe('session_store_unavailable');
    expect(err.retryable).toBe(true);
    // Status stays in the message for diagnosis + the log.
    expect(err.message).toContain('503');
  });

  it('still classifies a 5xx as retryable when the server predates the structured fields', async () => {
    // PC ships independently of Server, so a new client can talk to an old one. A bare legacy 503
    // must not silently become "not retryable" — that would turn a backend blip into a dead card.
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 503,
      text: async () => '{"code":1,"msg":"系统繁忙"}',
    }));
    vi.stubGlobal('fetch', fetchMock);

    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const entry = catalog.findCatalogEntry('gsearch-console');

    const grant = {
      access_token: 'stale',
      refresh_token: 'rt-1',
      expires_at: Date.now() - 1,
      scopes: ['https://www.googleapis.com/auth/webmasters.readonly'],
      token_type: 'Bearer',
    };

    const err = await oauth.refreshIfStale('u1', entry!, grant as never).catch((e) => e);
    // No structured fields to read → falls back to the legacy shape, which manager.ts still
    // classifies transient via its `refresh HTTP 5xx` regex.
    expect(err.message).toMatch(/refresh HTTP 503/);
  });
});

describe('server-managed Bing grants', () => {
  it('refreshes an expired grant by its server id without a local refresh token', async () => {
    const request = vi.fn(async () => ({ ok: true, json: async () => ({ code: 0, access_token: 'new-access', grant_id: 'bing-grant', expires_in: 3600 }) }));
    vi.stubGlobal('fetch', request);
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const result = await oauth.refreshIfStale('u1', catalog.findCatalogEntry('bing-webmaster')!, {
      access_token: 'expired', refresh_token: null, server_managed: true, server_grant_id: 'bing-grant', expires_at: 1,
      scopes: ['webmaster.read'], token_type: 'Bearer',
    });
    expect(result).toMatchObject({ access_token: 'new-access', refresh_token: null, server_grant_id: 'bing-grant' });
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({ provider: 'bing', grant_id: 'bing-grant', device_id: 'device-1' });
  });
});


describe('Composio exchange refusal diagnosis', () => {
  const body = (msg: unknown, code: unknown = 1) => JSON.stringify({ code, msg,
    exchange_code: 'private-exchange-canary', device_id: 'private-device-canary',
    access_token: 'private-token-canary', account_label: 'private-label-canary' });
  it.each([
    [400, body('param_missing'), 'param_missing'],
    [400, body('exchange_code_missing'), 'exchange_code_missing'],
    [400, body('exchange_code_expired'), 'exchange_code_expired'],
    [400, body('exchange_code_expired private-message-canary'), 'unknown'],
    [400, body('private-message-canary'), 'unknown'],
    [400, body('exchange_code_expired', 0), 'unknown'],
    [400, body('exchange_code_expired', '1'), 'unknown'],
    [400, '{invalid private-message-canary', 'unknown'],
    [400, JSON.stringify({ code: 1, error: { message: 'exchange_code_expired' } }), 'unknown'],
    [400, body('exchange_code_expired') + ' '.repeat(4096), 'unknown'],
    [403, body('exchange_code_expired'), 'unknown'],
  ] as const)('retains only a closed reason for HTTP%s without retry or private values [case %#]', async (status, text, reason) => {
    const fetchMock = vi.fn(async (url: string) => String(url).endsWith('/composio/start')
      ? new Response(JSON.stringify({ code: 0, redirect_url: 'https://connect.test/oauth' }))
      : new Response(text, { status, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const oauth = await import('../../../../src/main/features/connectors/oauth');
    const catalog = await import('../../../../src/main/features/connectors/catalog');
    const { shell } = await import('electron');
    const pending = oauth.startComposioConnect(catalog.findCatalogEntry('gmail')!);
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalled());
    const failed = expect(pending).rejects.toMatchObject({ code: 'exchange_http_4xx', message: expect.not.stringContaining('private-') });
    await oauth.handleCallbackUrl('orkas://connectors/oauth/callback?exchange_code=private-exchange-canary');
    await failed;
    expect(logWarn).toHaveBeenCalledWith('connector OAuth exchange failed', expect.objectContaining({
      exchange_http: { kind: 'composio', http_status: status, reason },
    }));
    expect(JSON.stringify(logWarn.mock.calls)).not.toMatch(/private-/);
    expect(fetchMock).toHaveBeenCalledTimes(2); // Start plus one rejected redemption.
  });
});
