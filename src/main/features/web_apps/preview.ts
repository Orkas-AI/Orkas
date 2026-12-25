/** Isolated authoring preview: real SDK/runtime, temporary storage, no account services. */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Session, WebContents } from 'electron';
import { safeExternalHttpUrl } from '../../util/window-security';
import { getLanguage } from '../config';
import { SRC_ROOT } from '../../paths';
import { serveFileRange } from '../../util/http-range';
import { isPathAllowed } from '../../util/path-sandbox';
import { mimeFor } from '../chat_artifacts';
import { bundleRevision } from './bundle-revision';
import { MANIFEST_FILE, MAX_MANIFEST_BYTES, SDK_PATH, isAppDataDefinitionMissing, manifestSchema } from './catalog';
import { declarationError, describeDeclarationIssues } from './manifest-diagnostics';
import { AppError, WebAppRuntime, type Bundle } from './runtime';
import { normalizeAppType } from './data-contract';
import { appResource } from './resources';
import { storedAppType } from './commercial-entry';

export const previewPreload = path.join(SRC_ROOT, 'main/features/web_apps/preview-preload.js');
export interface PreviewSdkEvidence {
  mode: 'preview';
  storage: 'temporary';
  unavailableCapabilities: string[];
  calls: Array<{ method: string; code: string }>;
}

export class PreviewManifestError extends AppError {
  constructor(detail: string) {
    super('E_MANIFEST');
    this.message = `E_MANIFEST: ${declarationError(detail)}. See @skill/web-app-sdk.`;
  }
}

/** Absence preserves legacy HTML; an invalid opt-in must never downgrade. */
export async function previewBundle(entry: string): Promise<Bundle | null> {
  const root = path.dirname(entry);
  const appType = storedAppType(root) ?? 'local';
  const manifestPath = path.join(root, MANIFEST_FILE);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(manifestPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!stat.isFile()) throw new PreviewManifestError('must be a regular file');
  if (stat.size > MAX_MANIFEST_BYTES) throw new PreviewManifestError(`must be at most ${MAX_MANIFEST_BYTES} bytes`);
  let manifestBytes: Buffer;
  try { manifestBytes = fs.readFileSync(manifestPath); }
  catch { throw new PreviewManifestError('could not read the file'); }
  let declaration: unknown;
  try { declaration = JSON.parse(manifestBytes.toString('utf8')); }
  catch { throw new PreviewManifestError('content must be valid JSON'); }
  const parsed = manifestSchema.safeParse(declaration, { reportInput: true });
  if (!parsed.success) throw new PreviewManifestError(describeDeclarationIssues(parsed.error.issues));
  const manifest = parsed.data;
  if (isAppDataDefinitionMissing(manifest)) throw new PreviewManifestError('data definition is required when capabilities includes data');
  let revision: Awaited<ReturnType<typeof bundleRevision>>;
  try { revision = await bundleRevision(root, [entry, manifestPath], new Map([[manifestPath, manifestBytes]])); }
  catch { throw new AppError('E_BUNDLE'); }
  return { appType, key: 'preview', title: 'HTML preview', entry: path.basename(entry), manifest,
    current: () => revision.current(), valid: signal => revision.valid(signal),
    resolve(rel) {
      if (!rel || rel.includes('\\') || rel.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) return null;
      const file = path.resolve(root, rel);
      if (!isPathAllowed(file, [root])) return null;
      try {
        if (!fs.lstatSync(file).isFile() || !isPathAllowed(fs.realpathSync(file), [root]) || !revision.accept(file)) return null;
        return { absPath: file, mime: mimeFor(file) };
      } catch { return null; }
    },
  };
}

export async function createPreviewSdk(ses: Session, contents: WebContents, bundle: Bundle) {
  const storageRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orkas-preview-storage-'));
  // This identity belongs only to this in-memory runtime; no account is created/read.
  const uid = 'preview';
  const unavailable = (): never => { throw new AppError('E_UNAVAILABLE'); };
  const runtime = new WebAppRuntime({ activeUser: () => uid, language: getLanguage, modelAvailable: () => false,
    pick: unavailable, save: unavailable, generate: unavailable, tools: unavailable,
  }, { storageRoot });
  const pending = new Set<Promise<unknown>>();
  const evidence: PreviewSdkEvidence = { mode: 'preview', storage: 'temporary',
    unavailableCapabilities: ['files', 'ai', 'library', 'connectors', 'tasks'], calls: [] };
  let open: ReturnType<WebAppRuntime['open']>;
  let installed = false;
  const channel = 'orkas.web-app-preview';
  let listener: ((event: Electron.IpcMainEvent, channel: string, request: unknown) => void) | undefined;
  async function dispose() {
    runtime.closeOwner(contents.id);
    if (listener) contents.removeListener('ipc-message', listener);
    await Promise.allSettled([...pending]);
    await runtime.drainData();
    if (installed) { ses.protocol.unhandle('chat-app'); installed = false; }
    await fsp.rm(storageRoot, { recursive: true, force: true });
  }
  try {
    open = runtime.open(uid, contents.id, bundle);
    const url = new URL(open.url);
    const origin = url.protocol + '//' + url.host;
    const bridge = fs.readFileSync(path.join(SRC_ROOT, 'renderer/modules/web-app-host.js'), 'utf8');
    const shellUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html><head>
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${origin}">
      <style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style>
      </head><body><iframe title="Application preview" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"></iframe>
      <script>${bridge}</script></body></html>`);
    listener = (async (event: Electron.IpcMainEvent, received: string, request: any) => {
      if (received !== channel || event.senderFrame !== contents.mainFrame || contents.getURL() !== shellUrl) return;
      if (!request || !/^[0-9]{1,12}$/.test(request.id) || request.payload?.token !== open.token) return;
      const reply = (ev: unknown) => {
        try {
          if (!contents.isDestroyed() && event.senderFrame && !event.senderFrame.detached) event.senderFrame.send(channel, { id: request.id, event: ev });
        } catch { /* A closing frame has no reply recipient. */ }
      };
      const payload = request.payload;
      const run = async () => {
        try {
          let value: unknown;
          if (request.operation === 'webApps.close') { runtime.close(uid, contents.id, open.token); value = { closed: true }; }
          else if (request.operation === 'webApps.cancel') { runtime.cancel(uid, contents.id, open.token, payload.requestId); value = { cancelled: true }; }
          else if (request.operation === 'webApps.call') {
            value = await runtime.call(uid, contents.id, open.token, payload.requestId, payload.method, payload.args,
              value => reply({ type: 'progress', value }));
            if (evidence.calls.length < 64) evidence.calls.push({ method: payload.method, code: 'OK' });
          } else throw new AppError('E_METHOD');
          reply({ type: 'result', ok: true, value });
        } catch (error) {
          const code = error instanceof AppError ? error.code : 'E_FAILED';
          if (request.operation === 'webApps.call' && evidence.calls.length < 64) evidence.calls.push({ method: String(payload.method).slice(0, 64), code });
          reply({ type: 'result', ok: false, value: { code } });
        }
      };
      const task = run(); pending.add(task);
      try { await task; } finally { pending.delete(task); }
    });
    contents.on('ipc-message', listener);
    contents.on('will-frame-navigate', event => {
      if (event.isMainFrame) { event.preventDefault(); return; }
      if (event.frame?.parent && event.frame.parent !== contents.mainFrame && safeExternalHttpUrl(event.url)) return;
      const source = event.frame ? event.frame.url : event.initiator?.url || '';
      if (runtime.canNavigate(contents.id, source, event.url)) {
        runtime.cancelOriginRequests(contents.id, source);
        return;
      }
      // Automated playback cannot leave the inspected bundle. A blocked link
      // does not close the document or interrupt subsequent SDK checks.
      if (event.url !== open.url) event.preventDefault();
    });
    ses.protocol.handle('chat-app', async request => {
      const resource = await appResource(request, runtime);
      if (!resource || resource.status !== 200) return new Response(null, { status: resource?.status ?? 403 });
      try {
        if ('body' in resource) {
          // Only isolated authoring previews expose this read-only count. It
          // includes requests/replies in transit, without exposing their data
          // or adding an application capability or privileged handle.
          const body = decodeURIComponent(new URL(request.url).pathname) === '/' + SDK_PATH
            ? resource.body.replace('/* PREVIEW_PENDING */',
              'Object.defineProperty(window, "__orkasPreviewPending", { configurable: true, get: () => pending.size });')
            : resource.body;
          return new Response(body, { headers: { ...resource.headers, 'Content-Type': resource.mime } });
        }
        const stat = await fsp.stat(resource.file);
        const response = serveFileRange(request, resource.file, resource.mime, stat.size, stat.mtimeMs);
        const headers = new Headers(response.headers);
        for (const [key, value] of Object.entries(resource.headers)) headers.set(key, value);
        return new Response(response.body, { status: response.status, headers });
      } catch { return new Response(null, { status: 404 }); }
    });
    installed = true;
    return { shellUrl, origin, evidence, dispose,
      async settle() {
        // Let replies reach the document and its promise continuations enqueue
        // any follow-up calls. A quiet painted frame, not merely load, ends
        // startup work. The renderer owns the existing preview timeout.
        for (;;) {
          const frame = contents.mainFrame.frames.find(frame => runtime.canNavigate(contents.id, open.url, frame.url));
          if (!frame) throw new AppError('E_BUNDLE');
          const documentPending = await frame.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.__orkasPreviewPending || 0))))');
          if (!documentPending && !pending.size) return;
          await Promise.allSettled([...pending]);
        }
      },
      async attach() {
        await contents.executeJavaScript(`new Promise((resolve, reject) => {
          const frame = document.querySelector('iframe');
          frame.addEventListener('load', resolve, { once: true });
          frame.addEventListener('error', () => reject(new Error('Preview frame load failed')), { once: true });
          window.OrkasWebAppHost.attach(frame, ${JSON.stringify(open)});
        })`);
        const frame = contents.mainFrame.frames.find(frame => frame.url === open.url);
        if (!frame) throw new AppError('E_BUNDLE');
        return frame;
      },
    };
  } catch (error) { await dispose(); throw error; }
}
