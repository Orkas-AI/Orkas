/**
 * MCP client wrapper.
 *
 * Owns the underlying `@modelcontextprotocol/sdk` `Client` for one connector instance.
 * Local stdio and remote Streamable HTTP use the official SDK transports. Custom remote
 * servers can fall back to the SDK's legacy SSE transport when their endpoint rejects the
 * Streamable HTTP handshake with a transport-shape 4xx response.
 *
 * Why this file is the sole spawn site for MCP child processes: PC/CLAUDE.md §1 calls out
 * `features/local_agents/` as the only spawn entry for coding-CLI dispatches. MCP servers are
 * a different class (tool-providing daemons, not job runners), but the same single-entry
 * discipline applies: the SDK's StdioClientTransport `spawn`s a node/python child here and
 * nowhere else under `features/connectors/`. Any other module that wants to talk to an MCP
 * server goes through `manager.ts`.
 *
 * Lazy SDK import — the SDK's package.json marks `type: module` even though it exposes CJS
 * `require` entries; `await import(...)` keeps the loader path identical regardless of which
 * resolver is active and avoids surprise top-level await issues during tsx transpile.
 */
import * as path from 'node:path';
import type { Transport, ToolSchema } from './types';

type McpToolLike = {
  name: string;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: unknown;
  _meta?: unknown;
};

/** Preserve the standardized trust hints that the Host needs for
 * programmatic child-call authorization; discard non-standard metadata. */
export function normalizeMcpToolSchema(tool: McpToolLike): ToolSchema {
  const annotations = tool.annotations && typeof tool.annotations === 'object'
    ? tool.annotations as Record<string, unknown>
    : null;
  const metadata = tool._meta && typeof tool._meta === 'object'
    ? tool._meta as Record<string, unknown>
    : null;
  const orkasMetadata = metadata?.orkas && typeof metadata.orkas === 'object'
    ? metadata.orkas as Record<string, unknown>
    : null;
  const rawPolicy = orkasMetadata?.actionPolicy && typeof orkasMetadata.actionPolicy === 'object'
    ? orkasMetadata.actionPolicy as Record<string, unknown>
    : null;
  const risk = String(rawPolicy?.risk || '') as 'R' | 'W' | 'H' | 'D';
  const confirmation = String(rawPolicy?.confirmation || '') as 'none' | 'preview' | 'fresh' | 'destructive';
  const validPolicy = !!rawPolicy
    && ['R', 'W', 'H', 'D'].includes(risk)
    && ['none', 'preview', 'fresh', 'destructive'].includes(confirmation)
    && Number.isInteger(rawPolicy.maxBatchSize)
    && Number(rawPolicy.maxBatchSize) > 0;
  return {
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    input_schema: (tool.inputSchema && typeof tool.inputSchema === 'object')
      ? tool.inputSchema as Record<string, unknown>
      : { type: 'object', properties: {} },
    ...(annotations ? {
      annotations: {
        ...(typeof annotations.title === 'string' ? { title: annotations.title } : {}),
        ...(typeof annotations.readOnlyHint === 'boolean' ? { readOnlyHint: annotations.readOnlyHint } : {}),
        ...(typeof annotations.destructiveHint === 'boolean' ? { destructiveHint: annotations.destructiveHint } : {}),
        ...(typeof annotations.idempotentHint === 'boolean' ? { idempotentHint: annotations.idempotentHint } : {}),
        ...(typeof annotations.openWorldHint === 'boolean' ? { openWorldHint: annotations.openWorldHint } : {}),
      },
    } : {}),
    ...(validPolicy ? {
      orkas_action_policy: {
        risk,
        confirmation,
        ...(typeof rawPolicy?.sensitiveOperation === 'string' && rawPolicy.sensitiveOperation
          ? { sensitive_operation: rawPolicy.sensitiveOperation }
          : {}),
        max_batch_size: Number(rawPolicy?.maxBatchSize),
      },
    } : {}),
  };
}
import { createLogger } from '../../logger';
import { buildChildProxyEnvironment } from '../../util/proxy-dispatcher';
import { logErrorSummary } from '../../util/log-redact';
import { captureWindowsShutdownProcesses, hasCapturedWindowsAppProcess } from '../../util/windows-shutdown-processes';
import type { ShutdownProcesses } from '../../util/shutdown';

const log = createLogger('connectors:mcp');

interface SdkBundle {
  Client: typeof import('@modelcontextprotocol/sdk/client/index.js').Client;
  StreamableHTTPError: typeof import('@modelcontextprotocol/sdk/client/streamableHttp.js').StreamableHTTPError;
  SseError: typeof import('@modelcontextprotocol/sdk/client/sse.js').SseError;
  StdioClientTransport: typeof import('@modelcontextprotocol/sdk/client/stdio.js').StdioClientTransport;
  StreamableHTTPClientTransport: typeof import('@modelcontextprotocol/sdk/client/streamableHttp.js').StreamableHTTPClientTransport;
  SSEClientTransport: typeof import('@modelcontextprotocol/sdk/client/sse.js').SSEClientTransport;
}

let _sdk: SdkBundle | null = null;

async function _loadSdk(): Promise<SdkBundle> {
  if (_sdk) return _sdk;
  const [clientMod, stdioMod, httpMod, sseMod] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/client/sse.js'),
  ]);
  _sdk = {
    Client: clientMod.Client,
    StreamableHTTPError: httpMod.StreamableHTTPError,
    SseError: sseMod.SseError,
    StdioClientTransport: stdioMod.StdioClientTransport,
    StreamableHTTPClientTransport: httpMod.StreamableHTTPClientTransport,
    SSEClientTransport: sseMod.SSEClientTransport,
  };
  return _sdk;
}

/** Preserve HTTP meaning from SDK-owned error classes without parsing provider text.
 * The SDK numeric code remains untouched for its transport fallback decisions. */
function tagTransportFailure(error: unknown): void {
  if (error instanceof Error && Object.isExtensible(error)) {
    try { Object.defineProperty(error, 'orkasMcpFailure', { value: true, configurable: true }); }
    catch { /* Diagnostic annotation must not replace the original failure. */ }
  }
  if (!_sdk || !(error instanceof _sdk.StreamableHTTPError || error instanceof _sdk.SseError)) return;
  const status = error.code;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 && Object.isExtensible(error)) {
    try { Object.defineProperty(error, 'orkasHttpStatus', { value: status, configurable: true }); }
    catch { /* Preserve the original transport failure. */ }
  }
  const diagnosticCode = status === 401 || status === 403 ? 'E_TOOL_CALL_AUTH'
    : status === 429 ? 'E_TOOL_CALL_RATE_LIMIT'
    : status === 408 || status === 504 ? 'E_TOOL_CALL_TIMEOUT'
    : typeof status === 'number' && status >= 500 && status <= 599 ? 'E_TOOL_CALL_UPSTREAM'
    : undefined;
  if (diagnosticCode && Object.isExtensible(error)) {
    Object.defineProperty(error, 'orkasErrorCode', { value: diagnosticCode, configurable: true });
  }
}

const CLIENT_INFO = { name: 'orkas-pc', version: '0.1.0' };
const DEFAULT_CONNECT_TIMEOUT_MS = 30 * 1000;
const DEFAULT_LIST_TOOLS_TIMEOUT_MS = 30 * 1000;
const DEFAULT_CALL_TOOL_TIMEOUT_MS = 10 * 60 * 1000;

function resolveBoundedTimeout(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 5_000) return fallback;
  return Math.min(Math.trunc(n), 10 * 60 * 1000);
}

function resolveMcpConnectTimeoutMs(kind: Transport['kind']): number {
  const specific = kind === 'stdio'
    ? process.env.ORKAS_MCP_STDIO_CONNECT_TIMEOUT_MS
    : process.env.ORKAS_MCP_HTTP_CONNECT_TIMEOUT_MS;
  return resolveBoundedTimeout(specific || process.env.ORKAS_MCP_CONNECT_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS);
}

export interface McpRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Host-owned staging directory, supplied only to the local CLI adapter. */
  localFileOutputDirectory?: string;
}

async function closeOwnedTransport(
  transport: import('@modelcontextprotocol/sdk/shared/transport.js').Transport,
  close: () => Promise<void>,
): Promise<void> {
  let processes: ShutdownProcesses | undefined;
  try {
    try {
      if (process.platform === 'win32' && _sdk && transport instanceof _sdk.StdioClientTransport
          && transport.pid && !hasCapturedWindowsAppProcess(transport.pid)) {
        // SDK close ends stdin before killing its direct child. Pin descendants
        // first: an EOF-aware wrapper can otherwise orphan a persistent server
        // long before the application's final shutdown snapshot is taken.
        processes = await captureWindowsShutdownProcesses('win32', transport.pid);
      }
    } finally {
      // Always release the SDK channel, including when discovery is unavailable.
      await close();
    }
    await processes?.terminate();
  } finally {
    processes?.dispose();
  }
}

export class McpConnection {
  private _client: import('@modelcontextprotocol/sdk/client/index.js').Client | null = null;
  private _closing: Promise<void> | null = null;
  private _toolsDirty = false;
  private _refreshTimer?: NodeJS.Timeout;
  private _refreshing = false;
  private _refresh?: () => Promise<void>;
  onDisconnect?: () => void;

  constructor(private readonly id: string, private readonly transport: Transport) {}

  get isConnected(): boolean { return !!this._client; }

  // Discovery can race a notification, including while bootstrap is batching
  // its first write. Keep one pending change until the manager is ready.
  set onToolsChanged(refresh: () => Promise<void>) {
    this._refresh = refresh;
    this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (!this._toolsDirty || !this._refresh || this._refreshTimer || this._refreshing) return;
    // Fixed window: bursts cannot postpone discovery indefinitely. A change
    // during a paged read gets one follow-up, never an overlapping read.
    this._refreshTimer = setTimeout(async () => {
      this._refreshTimer = undefined;
      this._toolsDirty = false;
      this._refreshing = true;
      try { await this._refresh?.(); }
      catch (error) {
        if (this.isConnected) log.warn('MCP tool list refresh failed', { error: logErrorSummary(error, { closed: true }) });
      } finally {
        this._refreshing = false;
        this.scheduleRefresh();
      }
    }, 300);
    this._refreshTimer.unref();
  }

  private detach(): void {
    this._client = null;
    clearTimeout(this._refreshTimer);
    this._refreshTimer = undefined;
    this._refresh = undefined;
    this._toolsDirty = false;
    this.onDisconnect = undefined;
  }

  async connect(): Promise<void> {
    if (this._closing) await this._closing;
    if (this.isConnected) return;
    const startedAt = Date.now();
    const sdk = await _loadSdk();
    let activeTransportKind: Transport['kind'] | 'sse' = this.transport.kind;
    let transport: import('@modelcontextprotocol/sdk/shared/transport.js').Transport;
    let spawnFailure: Error | undefined;
    if (this.transport.kind === 'stdio') {
      const proxyEnv = await buildChildProxyEnvironment(this.transport.proxyTargetUrl);
      const envFull: Record<string, string> = { ...this.transport.env, ...proxyEnv };
      // Custom connectors can legitimately carry secrets in argv (e.g.
      // `--api-key sk-…`); log only the command basename + arg count so a key
      // never lands in the persistent app log.
      log.info('spawning stdio MCP server', {
        id: this.id.startsWith('custom-') ? 'custom' : this.id,
        command: this.id.startsWith('custom-') ? 'custom' : path.basename(this.transport.command),
        argCount: this.transport.args.length,
        proxyMode: proxyEnv.ORKAS_PROXY_MODE || 'unmanaged',
      });
      const stdioTransport = new sdk.StdioClientTransport({
        command: this.transport.command,
        args: this.transport.args,
        env: envFull,
        stderr: 'pipe',
        ...(this.transport.cwd ? { cwd: this.transport.cwd } : {}),
      });
      // On Windows the command shell can start before cross-spawn reports
      // ENOENT. The SDK then rejects initialization as "Connection closed",
      // losing the actionable launch error. Its protocol chains this handler.
      stdioTransport.onerror = error => {
        const systemError = error as NodeJS.ErrnoException;
        if (['ENOENT', 'EACCES', 'EPERM'].includes(systemError.code || '')
          && systemError.syscall?.startsWith('spawn')) spawnFailure = error;
      };
      if (process.platform === 'win32') {
        const close = stdioTransport.close.bind(stdioTransport);
        let closing: Promise<void> | null = null;
        // The SDK also closes on failed initialization, before connect rejects.
        // Guard the transport itself so every close pins the same process tree.
        stdioTransport.close = () => closing ||= closeOwnedTransport(stdioTransport, close).catch(err => {
          log.warn('stdio process cleanup failed', {
            id: this.id.startsWith('custom-') ? 'custom' : this.id,
            error: logErrorSummary(err),
          });
        });
      }
      // Provider diagnostics can contain credentials or user data. Drain without
      // retaining them; lifecycle and request errors use the host's structured logs.
      stdioTransport.stderr?.on('data', () => {});
      transport = stdioTransport;
    } else {
      const url = new URL(this.transport.url);
      // Custom URLs may embed credentials in any URL component. The transport
      // class is sufficient for diagnostics; never log the endpoint.
      log.info('connecting streamable-http MCP server', { id: this.id.startsWith('custom-') ? 'custom' : this.id, transport: 'streamable-http' });
      const opts: { requestInit?: { headers?: Record<string, string> } } = {};
      if (this.transport.headers && Object.keys(this.transport.headers).length) {
        opts.requestInit = { headers: this.transport.headers };
      }
      transport = new sdk.StreamableHTTPClientTransport(url, opts);
    }
    // Let the SDK negotiate listChanged. Its automatic refresh only reads
    // the first page, so use the manager's bounded, policy-filtered discovery.
    const createClient = () => {
      const next = new sdk.Client(CLIENT_INFO, {
        listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: () => {
          if (this._client !== next) return;
          this._toolsDirty = true;
          this.scheduleRefresh();
        } } },
      });
      return next;
    };
    let client = createClient();
    const connectTimeoutMs = resolveMcpConnectTimeoutMs(this.transport.kind);
    let connectDeadline = 0;
    const connectAttempt = async (
      nextClient: typeof client,
      nextTransport: typeof transport,
    ): Promise<void> => {
      const now = Date.now();
      if (!connectDeadline) connectDeadline = now + connectTimeoutMs;
      const remaining = Math.max(1, connectDeadline - now);
      let to: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        const seconds = Math.round(connectTimeoutMs / 1000);
        to = setTimeout(() => reject(new Error(`MCP connect timed out (>${seconds}s); likely npx/network is slow or the server crashed on launch`)), remaining);
      });
      try {
        await Promise.race([nextClient.connect(nextTransport, { timeout: remaining }), timeout]);
      } finally {
        if (to) clearTimeout(to);
      }
    };
    try {
      try {
        await connectAttempt(client, transport);
      } catch (error) {
        const status = (error as { code?: unknown } | null)?.code;
        // A legacy SSE endpoint commonly rejects the initial JSON-RPC POST. A 401/403
        // is authorization, and 5xx/network failures are not evidence of legacy SSE.
        // Catalog entries declare their own protocol and must not silently change it.
        if (this.id.startsWith('custom-') && this.transport.kind === 'streamable-http'
          && (status === 400 || status === 404 || status === 405)) {
          try { await transport.close?.(); } catch { /* preserve the original handshake result */ }
          log.info('retrying custom MCP endpoint with legacy SSE', { id: 'custom' });
          const url = new URL(this.transport.url);
          const headers = this.transport.headers;
          transport = new sdk.SSEClientTransport(url, {
            ...(headers && Object.keys(headers).length ? { requestInit: { headers } } : {}),
          });
          activeTransportKind = 'sse';
          client = createClient();
          await connectAttempt(client, transport);
        } else {
          throw error;
        }
      }
      if (!client.transport) throw new Error('MCP connection closed during initialization');
      this._client = client;
      client.onclose = () => {
        if (this._client !== client) return;
        const notify = this.onDisconnect;
        this.detach();
        notify?.();
      };
      log.info('MCP connect ok', {
        id: this.id.startsWith('custom-') ? 'custom' : this.id,
        transport: activeTransportKind,
        duration_ms: Date.now() - startedAt,
        timeout_ms: connectTimeoutMs,
      });
    } catch (err) {
      if (spawnFailure) err = spawnFailure;
      tagTransportFailure(err);
      log.warn('connect failed', {
        id: this.id.startsWith('custom-') ? 'custom' : this.id,
        transport: activeTransportKind,
        duration_ms: Date.now() - startedAt,
        error: logErrorSummary(err),
      });
      try { await transport.close(); } catch (closeErr) {
        log.warn('transport close after connect failure failed', {
          id: this.id.startsWith('custom-') ? 'custom' : this.id,
          error: logErrorSummary(closeErr),
        });
      }
      throw err;
    }
  }

  async listTools(opts: McpRequestOptions = {}): Promise<ToolSchema[]> {
    const client = this._client;
    if (!client) throw new Error('not connected');
    // Collect the complete remote catalog before manager publishes its cache.
    // All pages share one deadline; a server must not extend it with cursors.
    const deadline = Date.now() + (opts.timeoutMs || DEFAULT_LIST_TOOLS_TIMEOUT_MS);
    const tools: ToolSchema[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      opts.signal?.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('MCP tools/list discovery timed out');
      const res = await client.listTools(cursor === undefined ? undefined : { cursor }, {
        timeout: remaining,
        ...(opts.signal ? { signal: opts.signal } : {}),
      }).catch(error => { tagTransportFailure(error); throw error; });
      for (const tool of res.tools || []) tools.push(normalizeMcpToolSchema(tool));
      cursor = res.nextCursor;
      if (cursor !== undefined) {
        if (seen.has(cursor)) throw new Error('MCP tools/list repeated a pagination cursor');
        seen.add(cursor);
      }
    } while (cursor !== undefined);
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, opts: McpRequestOptions = {}): Promise<unknown> {
    if (!this._client) throw new Error('not connected');
    const res = await this._client.callTool(
      { name, arguments: args, ...(opts.localFileOutputDirectory ? {
        _meta: { 'orkas/local-file-output-directory': opts.localFileOutputDirectory },
      } : {}) },
      undefined,
      {
        timeout: opts.timeoutMs || DEFAULT_CALL_TOOL_TIMEOUT_MS,
        // Accept progress notifications without extending the fixed operation deadline.
        onprogress: () => {},
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    ).catch(error => { tagTransportFailure(error); throw error; });
    return res;
  }

  close(): Promise<void> {
    if (this._closing) return this._closing;
    const client = this._client;
    if (!client) return Promise.resolve();
    this.detach();
    // Share the whole cleanup lifetime across disconnect/shutdown callers.
    this._closing = Promise.resolve().then(() => client.close())
      .catch(err => {
        log.warn('close failed', { id: this.id.startsWith('custom-') ? 'custom' : this.id, error: logErrorSummary(err) });
      }).finally(() => { this._closing = null; });
    return this._closing;
  }
}
