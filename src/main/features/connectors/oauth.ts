/**
 * Connector OAuth — Server-bridge flow (mirror of `features/account/oauth_flow.ts`).
 *
 * Flow:
 *   1. PC `startOAuth(catalog_id)` → opens system browser to
 *      `<accountApiBase>/connectors/oauth/<provider>/start?d=<device_id>&lang=<lang>`
 *   2. Server picks `client_id` / `client_secret` (Orkas-registered OAuth App; **NOT** in PC
 *      binary), redirects browser through the provider consent screen.
 *   3. Provider callback lands on the Server's `<base>/connectors/oauth/<provider>/callback`,
 *      Server runs the token exchange, stores `{provider, tokens}` against a one-time
 *      `exchange_code` (short TTL, `device_id`-bound), 302s the browser through a landing page
 *      that deep-links `orkas://connectors/oauth/callback?exchange_code=...`.
 *   4. PC's protocol handler routes the deep link here → POST
 *      `<base>/connectors/oauth/exchange` → gets `{provider, access_token, refresh_token,
 *      expires_in, scopes, account_label}`. For GitHub, Server keeps the rotating refresh grant
 *      and returns `{refresh_token:null, grant_id, server_managed:true}`. PC persists only the
 *      local grant handle + current access token (encrypted via local-secret-store) → brings the
 *      MCP connection up.
 *
 * Token data normally does not persist on Server beyond `EXCHANGE_TTL`; GitHub is the exception
 * because GitHub App refresh tokens rotate and multiple synced devices can invalidate each other.
 * GitHub refresh is therefore serialized by Server, while other server-bridge providers still
 * refresh through the generic proxy path.
 *
 * The public build never creates an HTTP callback listener. Authorization returns through the
 * production HTTPS bridge and the connector-only `orkas://` receiver.
 */
import { shell } from 'electron';
import { cancelDcrOAuth } from './oauth-dcr';
import { logErrorSummary } from '../../util/log-redact';

import { accountApiBase, tokenStore } from './_server_bridge';
import { withCommonHeaders } from '../api_common';
import { getLanguage } from '../config';
import { t } from '../../i18n';
import { createLogger } from '../../logger';
import { missingRequiredOAuthScopes } from './oauth-scopes';
import { fetchWithTimeout } from '../../util/abort';
import { safeExternalHttpUrl } from '../../util/window-security';
import { broadcastOAuthConnectProgress } from './oauth-events';
import { connectorApiKeyHeaders } from './api-key';
import type { CatalogEntry, ComposioGrant, OAuthGrant } from './types';

const log = createLogger('connectors:oauth');

// 10 minutes — comfortably covers a slow provider consent screen + 2FA. The Server side enforces
// its own short TTLs on state / exchange_code (see Server/biz/connectors/oauth_flow_mgr.py).
const FLOW_TIMEOUT_MS = 10 * 60 * 1000;
const OAUTH_HTTP_TIMEOUT_MS = 60_000;
const REFRESH_BUFFER_MS = 5 * 60 * 1000;
const OAUTH_RETRY_MAX_ATTEMPTS = 3;
const OAUTH_RETRY_BASE_DELAY_MS = 400;

interface PendingFlow {
  kind: 'connector_oauth' | 'google_picker' | 'composio';
  phase: 'starting' | 'authorizing' | 'exchanging';
  catalogId: string;
  attemptId?: string;
  requiredScopes: string[];
  resolve: (result: OAuthGrant | GooglePickerResult | ComposioGrant) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ConnectorRefreshErrorBody {
  msg?: string;
  error_code?: string;
  retryable?: boolean;
}

export interface GooglePickerResult {
  grant: OAuthGrant;
  pickedFileIds: string[];
}

// At most one connector OAuth flow in flight per app instance. The protocol handler reads from
// this to fulfill the right Promise when the deep link arrives.
let _pending: PendingFlow | null = null;

function _flowError(reason: string, code?: string): Error {
  const err = new Error(reason);
  if (code) (err as Error & { code?: string }).code = code;
  return err;
}

function _isRetryableBridgeStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}

function _exchangeHttpCode(status: number): string {
  return _isRetryableBridgeStatus(status) ? 'exchange_http_5xx' : 'exchange_http_4xx';
}

// The manager broadcasts rejected flow messages to renderer windows. Preserve the
// recovery markers understood there, never a bridge body or JSON parser excerpt.
function exchangeMarker(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const { msg, error } = body as { msg?: unknown; error?: { code?: unknown } };
  for (const value of [error?.code, msg]) {
    if (value === 'connector_reconnect_required' || value === 'oauth_code_invalid'
        || value === 'refresh_failed' || value === 'missing_required_scopes' || value === 'invalid_grant') {
      return ': ' + value;
    }
  }
  return '';
}

function exchangeHttpError(status: number, text: string): Error {
  let marker = '';
  try {
    if (text.length <= 4096) marker = exchangeMarker(JSON.parse(text));
  } catch { /* HTTP status alone is sufficient for an unrecognized body. */ }
  return _flowError(`exchange HTTP ${status}${marker}`, _exchangeHttpCode(status));
}

type ComposioExchangeReason = 'param_missing' | 'exchange_code_missing' | 'exchange_code_expired' | 'unknown';

function _composioExchangeReason(status: number, text: string): ComposioExchangeReason {
  if (status !== 400 || text.length > 4096) return 'unknown';
  try {
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'unknown';
    const { code, msg } = body as { code?: unknown; msg?: unknown };
    if (code === 1 && (msg === 'param_missing' || msg === 'exchange_code_missing' || msg === 'exchange_code_expired')) {
      // The last reason also covers missing or already-consumed codes; it does not prove expiry.
      return msg;
    }
  } catch { /* Unrecognized response bodies carry no diagnostic reason. */ }
  return 'unknown';
}

function _parseJsonObject(raw: string): Record<string, any> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, any>
      : {};
  } catch {
    return {};
  }
}

function _friendlyComposioStartError(body: Record<string, unknown>, fallback: string): Error {
  const error = body.error && typeof body.error === 'object' && !Array.isArray(body.error)
    ? body.error as Record<string, unknown>
    : {};
  const code = String(error.code || error.type || body.code || '').trim();
  const rawMessage = String(error.message || body.msg || body.message || fallback || '').trim();
  if (code === 'composio_not_configured' || /Composio API key is not configured/i.test(rawMessage)) {
    const message = t('connectors.oauth.composio_not_configured', {}, getLanguage());
    return _flowError(message, 'composio_not_configured');
  }
  return _flowError(rawMessage || fallback || 'Composio connector start failed', code || undefined);
}

function _cancelPending(reason: string, code?: string): void {
  if (!_pending) return;
  const p = _pending;
  _pending = null;
  clearTimeout(p.timer);
  p.reject(_flowError(reason, code));
}

function _missingRequiredScopes(requiredScopes: string[] | undefined, grantedScopes: string[]): string[] {
  return missingRequiredOAuthScopes(requiredScopes, grantedScopes);
}

function _refreshErrorFromBody(body: ConnectorRefreshErrorBody, fallback: string): Error {
  const errorCode = typeof body.error_code === 'string' ? body.error_code : '';
  const message = body.msg || fallback;
  const err = new Error(errorCode ? `${errorCode}: ${message}` : message) as Error & {
    code?: string;
    retryable?: boolean;
  };
  if (errorCode) err.code = errorCode;
  if (typeof body.retryable === 'boolean') err.retryable = body.retryable;
  return err;
}

async function _bridgeErrorFromResponse(res: Response, label: string): Promise<Error> {
  const text = await res.text().catch(() => '');
  let body: ConnectorRefreshErrorBody | null = null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') body = parsed as ConnectorRefreshErrorBody;
  } catch { /* non-JSON error body */ }
  if (body && (typeof body.error_code === 'string' || typeof body.retryable === 'boolean')) {
    const err = _refreshErrorFromBody(body, `${label} HTTP ${res.status}`) as Error & { retryable?: boolean };
    err.message = `refresh HTTP ${res.status}: ${err.message}`;
    if (typeof err.retryable !== 'boolean' && _isRetryableBridgeStatus(res.status)) err.retryable = true;
    return err;
  }
  return new Error(`refresh HTTP ${res.status}: ${text}`);
}

function fetchOAuthJson(label: string, url: string, init: RequestInit): Promise<Response> {
  return fetchWithTimeout(
    url,
    init,
    OAUTH_HTTP_TIMEOUT_MS,
    undefined,
    `${label} timed out after ${Math.round(OAUTH_HTTP_TIMEOUT_MS / 1000)}s`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function _bridgeRetryBackoff(attempt: number): Promise<void> {
  const base = OAUTH_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  await sleep(base + Math.floor(Math.random() * OAUTH_RETRY_BASE_DELAY_MS));
}

async function postConnectorBridgeJson(
  label: string,
  url: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  maxAttempts = OAUTH_RETRY_MAX_ATTEMPTS,
): Promise<Response> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const last = attempt === maxAttempts;
    let res: Response;
    try {
      res = await fetchOAuthJson(label, url, {
        method: 'POST',
        headers: withCommonHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...tokenStore.authHeaders(),
          ...extraHeaders,
        }),
        body: JSON.stringify(body),
      });
    } catch (err) {
      if (last) throw err;
      log.warn('connector bridge fetch failed; retrying', { label, attempt, error: logErrorSummary(err) });
      await _bridgeRetryBackoff(attempt);
      continue;
    }
    if (!last && _isRetryableBridgeStatus(res.status)) {
      await res.text().catch(() => undefined);
      log.warn('connector bridge returned transient status; retrying', { label, attempt, status: res.status });
      await _bridgeRetryBackoff(attempt);
      continue;
    }
    return res;
  }
  throw new Error(`${label} exhausted attempts`);
}

/** Start the same Server-owned Composio flow used by the hosted desktop, authenticated with the
 * user-owned Orkas API Key instead of an Orkas login session. */
export async function startComposioConnect(
  entry: CatalogEntry,
  opts: { attemptId?: string } = {},
): Promise<ComposioGrant> {
  if (entry.auth_mode !== 'composio') throw new Error(`catalog entry ${entry.id} is not Composio-backed`);
  _cancelPending('superseded by a new OAuth start', 'superseded');
  return new Promise<ComposioGrant>((resolve, reject) => {
    const expire = () => {
      if (_pending === pending) _cancelPending('OAuth flow timed out', 'flow_timeout');
    };
    const timer = setTimeout(expire, FLOW_TIMEOUT_MS);
    timer.unref?.();
    const pending: PendingFlow = {
      kind: 'composio',
      phase: 'starting',
      catalogId: entry.id,
      ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
      requiredScopes: [],
      resolve: resolve as PendingFlow['resolve'],
      reject,
      timer,
    };
    _pending = pending;
    void (async () => {
      const res = await postConnectorBridgeJson(
        'Composio connector start',
        `${accountApiBase()}/connectors/composio/start`,
        { catalog_id: entry.id, device_id: tokenStore.getDeviceId(), lang: getLanguage() },
        connectorApiKeyHeaders(),
      );
      if (_pending !== pending) return;
      const body = _parseJsonObject(await res.text());
      if (_pending !== pending) return;
      if (!res.ok || Number(body.code || 0) !== 0 || typeof body.redirect_url !== 'string') {
        throw _friendlyComposioStartError(body, `Composio start HTTP ${res.status}`);
      }
      const redirectUrl = safeExternalHttpUrl(body.redirect_url);
      if (!redirectUrl) throw _flowError('invalid Composio redirect URL', 'invalid_redirect_url');
      // Preserve the full consent budget after the bounded start request.
      clearTimeout(pending.timer);
      pending.timer = setTimeout(expire, FLOW_TIMEOUT_MS);
      pending.timer.unref?.();
      pending.phase = 'authorizing';
      await shell.openExternal(redirectUrl).catch((err) => {
        throw _flowError(`failed to open browser: ${(err as Error).message}`, 'browser_open_failed');
      });
    })().catch((err) => {
      if (_pending !== pending) return;
      _pending = null;
      clearTimeout(pending.timer);
      pending.reject(err);
    });
  });
}

/** Externally callable cancel — wired to the renderer's "取消" link so a user who closed the
 *  browser without completing OAuth can unfreeze the card without waiting for the timeout. */
export function cancelInFlightOAuth(): boolean {
  const cancelledDcr = cancelDcrOAuth();
  if (!_pending) return cancelledDcr;
  _cancelPending('cancelled by user', 'user_cancelled');
  return true;
}

/** Drive the full OAuth flow for a catalog entry. Resolves with the OAuthGrant or rejects. */
export async function startOAuth(
  _uid: string,
  entry: CatalogEntry,
  opts: { reauthorize?: boolean; attemptId?: string } = {},
): Promise<OAuthGrant> {
  if (!entry.oauth) throw new Error(`catalog entry ${entry.id} has no oauth config`);
  // Pre-empt any prior in-flight flow — the user clicking another card while one is open is a
  // legitimate UX path (cancel the old one and start over).
  _cancelPending('superseded by a new OAuth start', 'superseded');

  const providerId = entry.oauth.provider_id;
  const startUrl = new URL(`${accountApiBase()}/connectors/oauth/${encodeURIComponent(providerId)}/start`);
  startUrl.searchParams.set('d', tokenStore.getDeviceId());
  startUrl.searchParams.set('lang', getLanguage());
  startUrl.searchParams.set('catalog_id', entry.id);
  if (opts.reauthorize) {
    startUrl.searchParams.set('mode', 'reauthorize');
  }

  log.info('opening connector OAuth start url', {
    provider: providerId,
    catalog_id: entry.id,
    mode: opts.reauthorize ? 'reauthorize' : 'install',
  });
  return new Promise<OAuthGrant>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (_pending === pending) _cancelPending('OAuth flow timed out', 'flow_timeout');
    }, FLOW_TIMEOUT_MS);
    timer.unref?.();
    const pending: PendingFlow = {
      kind: 'connector_oauth',
      phase: 'authorizing',
      catalogId: entry.id,
      ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
      requiredScopes: Array.isArray(entry.required_oauth_scopes) ? entry.required_oauth_scopes.slice() : [],
      resolve: resolve as PendingFlow['resolve'],
      reject,
      timer,
    };
    _pending = pending;
    shell.openExternal(startUrl.toString()).catch((err) => {
      if (_pending === pending) _cancelPending(`failed to open browser: ${(err as Error).message}`, 'browser_open_failed');
    });
  });
}

/** Open Google's desktop Picker so the user can explicitly grant Orkas access to an existing
 *  spreadsheet under the narrow `drive.file` scope. Google requires this Picker flow to request
 *  `drive.file` by itself (`trigger_onepick=true`), so it is separate from the normal connector
 *  sign-in flow that also asks for `openid email` for account labeling. */
export async function startGoogleSheetsPicker(fileIds?: string[]): Promise<GooglePickerResult> {
  _cancelPending('superseded by a new OAuth start', 'superseded');

  const startUrl = new URL(`${accountApiBase()}/connectors/oauth/google/picker/start`);
  startUrl.searchParams.set('d', tokenStore.getDeviceId());
  startUrl.searchParams.set('lang', getLanguage());
  startUrl.searchParams.set('catalog_id', 'gsheets');
  const cleanFileIds = (fileIds || []).map((x) => String(x || '').trim()).filter(Boolean);
  if (cleanFileIds.length) startUrl.searchParams.set('file_ids', cleanFileIds.join(','));

  log.info('opening Google Sheets picker url', { file_id_count: cleanFileIds.length });
  return new Promise<GooglePickerResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (_pending === pending) _cancelPending('OAuth flow timed out', 'flow_timeout');
    }, FLOW_TIMEOUT_MS);
    timer.unref?.();
    const pending: PendingFlow = {
      kind: 'google_picker',
      phase: 'authorizing',
      catalogId: 'gsheets',
      requiredScopes: ['https://www.googleapis.com/auth/drive.file'],
      resolve: resolve as PendingFlow['resolve'],
      reject,
      timer,
    };
    _pending = pending;
    shell.openExternal(startUrl.toString()).catch((err) => {
      if (_pending === pending) _cancelPending(`failed to open browser: ${(err as Error).message}`, 'browser_open_failed');
    });
  });
}

/** Called by the protocol handler when `orkas://connectors/oauth/callback?...` arrives. */
export async function handleCallbackUrl(rawUrl: string): Promise<void> {
  log.info('connector callback received');
  if (!_pending) {
    log.warn('connector callback arrived with no pending flow');
    return;
  }
  const pending = _pending;
  // The landing page and its return link can deliver the same callback twice.
  // Once exchange starts, only that exchange may settle this flow.
  if (pending.phase !== 'authorizing') return;
  let url: URL;
  try { url = new URL(rawUrl); }
  catch (err) {
    _cancelPending(`malformed callback URL: ${(err as Error).message}`, 'malformed_callback');
    return;
  }
  void pending;
  const status = url.searchParams.get('status');
  const reason = url.searchParams.get('reason') || '';
  if (status === 'cancelled') { _cancelPending('user cancelled at provider', 'user_cancelled'); return; }
  if (status === 'error') {
    const code = reason === 'missing_required_scopes' ? 'missing_required_scopes' : undefined;
    const message = reason === 'missing_required_scopes' ? reason : `server error: ${reason || 'unknown'}`;
    _cancelPending(message, code);
    return;
  }
  const exchangeCode = url.searchParams.get('exchange_code');
  if (!exchangeCode) { _cancelPending('missing exchange_code', 'missing_exchange_code'); return; }
  pending.phase = 'exchanging';
  if (pending.attemptId) {
    broadcastOAuthConnectProgress({
      attempt_id: pending.attemptId,
      catalog_id: pending.catalogId,
    });
  }

  let exchangeResponse: { kind: PendingFlow['kind']; api_result: 'success' | 'rejected' | 'invalid'; required_fields_present: boolean } | undefined;
  let exchangeHttp: { kind: 'composio'; http_status: number; reason: ComposioExchangeReason } | undefined;
  try {
    if (pending.kind === 'composio') {
      const res = await postConnectorBridgeJson(
        'Composio connector exchange',
        `${accountApiBase()}/connectors/composio/exchange`,
        { exchange_code: exchangeCode, device_id: tokenStore.getDeviceId() },
        connectorApiKeyHeaders(),
        1, // A lost one-time credential response requires reconnect, never a retrieval retry.
      );
      const raw = await res.text();
      if (_pending !== pending) return;
      const body = _parseJsonObject(raw);
      if (!res.ok || Number(body.code || 0) !== 0) {
        exchangeResponse = { kind: pending.kind,
          api_result: body.code === 0 ? 'success' : typeof body.code === 'number' ? 'rejected' : 'invalid',
          required_fields_present: !!(body.connection_id && body.toolkit && body.auth_config_id),
        };
        if (Number.isInteger(res.status) && res.status >= 400 && res.status <= 599) {
          exchangeHttp = { kind: 'composio', http_status: res.status, reason: _composioExchangeReason(res.status, raw) };
        }
        throw exchangeHttpError(res.status, raw);
      }
      const connectionId = String(body.connection_id || '');
      const connectionToken = typeof body.connection_token === 'string' ? body.connection_token : '';
      const toolkit = String(body.toolkit || '');
      const authConfigId = String(body.auth_config_id || '');
      if (!connectionId || !toolkit || !authConfigId) {
        exchangeResponse = { kind: pending.kind,
          api_result: body.code === 0 ? 'success' : typeof body.code === 'number' ? 'rejected' : 'invalid',
          required_fields_present: false,
        };
        throw _flowError('invalid Composio exchange response', 'invalid_exchange_response');
      }
      if (!/^[A-Za-z0-9_-]{43}$/.test(connectionToken)) {
        throw _flowError('connector_reconnect_required', 'connector_reconnect_required');
      }
      const grant: ComposioGrant = {
        connection_id: connectionId,
        connection_token: connectionToken,
        toolkit,
        auth_config_id: authConfigId,
        ...(body.account_label ? { account_label: String(body.account_label) } : {}),
      };
      _pending = null;
      clearTimeout(pending.timer);
      pending.resolve(grant);
      return;
    }
    const res = await postConnectorBridgeJson(
      'connector OAuth exchange',
      `${accountApiBase()}/connectors/oauth/exchange`,
      {
        exchange_code: exchangeCode,
        device_id: tokenStore.getDeviceId(),
      },
    );
    if (!res.ok) {
      const text = await res.text();
      throw exchangeHttpError(res.status, text);
    }
    // Server's `api/response.py::json_response(code, msg, data)` **spreads** the data dict into
    // the top-level body (see Web/CLAUDE.md §3 "Read res.code, not res.data.code"); the payload
    // fields hang directly off the body, NOT under a nested `data` key.
    const body = await res.json() as {
      code: number;
      msg?: string;
      provider?: string;
      access_token?: string;
      refresh_token?: string;
      grant_id?: string;
      server_managed?: boolean;
      expires_in?: number;
      token_type?: string;
      scope?: string;
      account_label?: string;
      picked_file_ids?: string;
      zoho_context?: OAuthGrant['zoho_context'];
    };
    // A cancelled or superseded exchange must not settle the replacement flow.
    if (_pending !== pending) return;
    if (body.code !== 0 || !body.access_token) {
      exchangeResponse = { kind: pending.kind,
        api_result: body.code === 0 ? 'success' : typeof body.code === 'number' ? 'rejected' : 'invalid',
        required_fields_present: !!body.access_token,
      };
      throw _flowError('invalid exchange response' + exchangeMarker(body), 'invalid_exchange_response');
    }
    const expires_at = typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : null;
    const scopes = body.scope ? body.scope.split(/[\s,]+/).filter(Boolean) : [];
    const missingScopes = _missingRequiredScopes(pending.requiredScopes, scopes);
    if (missingScopes.length) {
      _pending = null;
      clearTimeout(pending.timer);
      log.warn('connector OAuth missing required scopes', {
        catalog_id: pending.catalogId,
        missing_count: missingScopes.length,
      });
      pending.reject(_flowError('missing_required_scopes', 'missing_required_scopes'));
      return;
    }
    const grant: OAuthGrant = {
      access_token: body.access_token,
      refresh_token: body.server_managed ? null : (body.refresh_token || null),
      expires_at,
      scopes,
      token_type: body.token_type || 'Bearer',
      ...(body.server_managed ? { server_managed: true } : {}),
      ...(body.grant_id ? { server_grant_id: body.grant_id } : {}),
      ...(body.account_label ? { account_label: body.account_label } : {}),
      ...(body.zoho_context ? { zoho_context: body.zoho_context } : {}),
    };
    _pending = null;
    clearTimeout(pending.timer);
    log.info('connector OAuth grant resolved', {
      catalog_id: pending.catalogId,
      has_refresh: !!grant.refresh_token,
      expires_in: typeof body.expires_in === 'number' ? body.expires_in : null,
      has_account_label: !!grant.account_label,
    });
    if (pending.kind === 'google_picker') {
      const pickedFileIds = String(body.picked_file_ids || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      pending.resolve({ grant, pickedFileIds });
    } else {
      pending.resolve(grant);
    }
  } catch (err) {
    if (_pending !== pending) return;
    log.warn('connector OAuth exchange failed', {
      error: logErrorSummary(err),
      ...(exchangeResponse ? { exchange_response: exchangeResponse } : {}),
      ...(exchangeHttp ? { exchange_http: exchangeHttp } : {}),
    });
    const code = (err as { code?: unknown }).code;
    // A thrown network/timeout error carries no code of its own — still tag the stage so these do
    // not fall into the untyped bucket. The renderer's error_type derives network/timeout from the
    // message, so `exchange_failed` + error_type is enough to tell them apart.
    _cancelPending(
      err instanceof SyntaxError ? 'exchange failed: malformed response' : `exchange failed: ${(err as Error).message}`,
      typeof code === 'string' && code ? code : 'exchange_failed',
    );
  }
}

/** Refresh the access_token if it's expired or about to expire. Calls the provider directly
 *  through the Server's refresh proxy. */
export async function refreshIfStale(
  uid: string,
  entry: CatalogEntry,
  grant: OAuthGrant,
  opts: { force?: boolean } = {},
): Promise<OAuthGrant> {
  if (entry.oauth?.provider_id && ['github', 'bing'].includes(entry.oauth.provider_id)) {
    return refreshServerManaged(entry, grant, opts);
  }
  if (!grant.expires_at) return grant;
  if (grant.expires_at - Date.now() > REFRESH_BUFFER_MS) return grant;
  if (!grant.refresh_token) {
    throw new Error('access_token expired and no refresh_token available; reconnect required');
  }
  if (!entry.oauth) throw new Error('no oauth config');
  const res = await postConnectorBridgeJson(
    'connector OAuth refresh',
    `${accountApiBase()}/connectors/oauth/refresh`,
    {
      provider: entry.oauth.provider_id,
      refresh_token: grant.refresh_token,
      device_id: tokenStore.getDeviceId(),
    },
  );
  if (!res.ok) {
    throw await _bridgeErrorFromResponse(res, 'connector OAuth refresh');
  }
  // Same flat shape as the exchange endpoint — see comment above.
  const body = await res.json() as {
    code: number;
    msg?: string;
    error_code?: string;
    retryable?: boolean;
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    token_type?: string;
    scope?: string;
  };
  if (body.code !== 0) throw _refreshErrorFromBody(body, 'invalid refresh response');
  if (!body.access_token) throw new Error('invalid refresh response');
  const expires_at = typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : null;
  const scopes = body.scope ? body.scope.split(/[\s,]+/).filter(Boolean) : grant.scopes;
  void uid;
  const next: OAuthGrant = {
    access_token: body.access_token,
    refresh_token: body.refresh_token || grant.refresh_token,
    expires_at,
    scopes,
    token_type: body.token_type || 'Bearer',
    ...(grant.account_label ? { account_label: grant.account_label } : {}),
  };
  return next;
}

async function fetchServerManagedRefresh(body: Record<string, unknown>): Promise<Response> {
  return postConnectorBridgeJson(
    'connector OAuth refresh',
    `${accountApiBase()}/connectors/oauth/refresh`,
    body,
  );
}

async function refreshServerManaged(
  entry: CatalogEntry,
  grant: OAuthGrant,
  opts: { force?: boolean } = {},
): Promise<OAuthGrant> {
  const hasServerGrant = !!grant.server_grant_id;
  const hasLegacyRefresh = !!grant.refresh_token;
  const stale = !!(grant.expires_at && grant.expires_at - Date.now() <= REFRESH_BUFFER_MS);

  // Existing installations may still have the old cloud-synced GitHub refresh_token. Adopt it
  // into Server immediately, even if the current access_token is still fresh, so future devices
  // stop racing on GitHub's rotating refresh token.
  if (!hasServerGrant && !hasLegacyRefresh) {
    if (!grant.expires_at || !stale) return grant;
    throw new Error('connector grant expired and has no server grant; reconnect required');
  }
  if (hasServerGrant && !stale && !opts.force) return grant;

  if (!entry.oauth) throw new Error('no oauth config');
  const res = await fetchServerManagedRefresh({
    provider: entry.oauth.provider_id,
    device_id: tokenStore.getDeviceId(),
    ...(opts.force ? { force_refresh: true } : {}),
    ...(grant.server_grant_id ? { grant_id: grant.server_grant_id } : {}),
    ...(!grant.server_grant_id && grant.refresh_token ? {
      refresh_token: grant.refresh_token,
      access_token: grant.access_token,
      expires_at_ms: grant.expires_at || 0,
      token_type: grant.token_type || 'Bearer',
      scope: grant.scopes.join(' '),
      account_label: grant.account_label || '',
    } : {}),
  });
  if (!res.ok) {
    throw await _bridgeErrorFromResponse(res, "connector OAuth refresh");
  }
  const body = await res.json() as {
    code: number;
    msg?: string;
    error_code?: string;
    retryable?: boolean;
    access_token?: string;
    grant_id?: string;
    server_managed?: boolean;
    expires_in?: number;
    token_type?: string;
    scope?: string;
    account_label?: string;
    zoho_context?: OAuthGrant['zoho_context'];
  };
  if (body.code !== 0) throw _refreshErrorFromBody(body, 'invalid server-managed refresh response');
  if (!body.access_token || !body.grant_id) throw new Error('invalid server-managed refresh response');
  const expires_at = typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : null;
  return {
    access_token: body.access_token,
    refresh_token: null,
    server_managed: true,
    server_grant_id: body.grant_id,
    expires_at,
    scopes: body.scope ? body.scope.split(/[\s,]+/).filter(Boolean) : grant.scopes,
    token_type: body.token_type || grant.token_type || 'Bearer',
    ...(body.zoho_context ? { zoho_context: body.zoho_context } : {}),
    ...(body.account_label || grant.account_label ? { account_label: body.account_label || grant.account_label } : {}),
  };
}
