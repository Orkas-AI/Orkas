/** Native adapters for the Web-only runtime. Never forwards arbitrary IPC. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { dialog, shell } from 'electron';
import { getActiveUserId } from '../users';
import { registerUserSwitchHook } from '../user-switch-hooks';
import { getLanguage } from '../config';
import { hasConfiguredModel } from '../auth';
import { t } from '../../i18n';
import * as artifacts from '../chat_artifacts';
import * as saved from '../saved_apps';
import { AppError, WebAppRuntime, type AppTool, type Bundle } from './runtime';
import { MANIFEST_FILE, MAX_MANIFEST_BYTES } from './catalog';
import type { AgentTool } from '#core-agent';
import { appResource as scopedAppResource } from './resources';
import { cancelForApp, type AppUsageScope } from '../connectors/action_confirm';
import { bundleRevision } from './bundle-revision';
import { acquireBuiltinApp, builtinAppRoot, setBuiltinAppUsageGuard } from '../builtin_apps';
import { BUILTIN_APP_NAMES } from '../builtin_apps';

let dialogBusy = false;
async function nativeDialog<T>(run: () => Promise<T>): Promise<T> {
  if (dialogBusy) throw new AppError('E_BUSY');
  dialogBusy = true;
  try { return await run(); } finally { dialogBusy = false; }
}

export async function appTools(uid: string, appUsage?: AppUsageScope): Promise<AppTool[]> {
  const [{ createLibraryTool }, { createConnectorMetaTools }] = await Promise.all([
    import('../../model/core-agent/kb-tools'), import('../../model/core-agent/connector-meta-tools'),
  ]);
  const library = createLibraryTool({ userId: uid });
  const connectors = await createConnectorMetaTools({ userId: uid, appUsage, allowCustomConnectorInstall: false }, 'full');
  const wrap = (tool: AgentTool, capability: 'library' | 'connectors'): AppTool => ({
    name: tool.name, capability, description: tool.description, inputSchema: tool.inputSchema,
    async execute(args, signal) {
      if (signal.aborted || getActiveUserId() !== uid) throw new AppError('E_CLOSED');
      // Read-only Library scope is always global. App source provenance never grants a project.
      if (capability === 'library' && args.scope !== undefined && args.scope !== 'global') throw new AppError('E_INPUT');
      const context = { signal, state: {} };
      const result = await tool.execute(args, context);
      if (signal.aborted || getActiveUserId() !== uid) throw new AppError('E_CLOSED');
      // Model-context budgets belong to AgentRunner, not application data.
      // Project only public tool content; never expose backing paths or observations.
      return { content: result.content, ...(result.isError ? { isError: true } : {}) };
    },
  });
  return [wrap(library, 'library'), ...connectors.map(tool => wrap(tool, 'connectors'))];
}

export const runtime = new WebAppRuntime({
  activeUser: getActiveUserId,
  language: getLanguage,
  openConnectors: async uid => (await import('./connector-navigation')).openConnectors(uid),
  configureModels: async (uid, kind) => (await import('./model-navigation')).configureModels(uid, kind),
  modelAvailable: () => hasConfiguredModel().configured,
  closed: cancelForApp,
  openFile: async (file, reveal) => {
    if (reveal) { shell.showItemInFolder(file); return; }
    if (await shell.openPath(file)) throw new AppError('E_FILE');
  },
  pick: () => nativeDialog(async () => {
    const r = await dialog.showOpenDialog({ title: t('web_apps.pick'), properties: ['openFile'] });
    return r.canceled ? null : r.filePaths[0] || null;
  }),
  save: name => nativeDialog(async () => {
    const r = await dialog.showSaveDialog({ title: t('web_apps.save'), defaultPath: name });
    return r.canceled ? null : r.filePath || null;
  }),
  generate: async (uid, args, signal, progress) => {
    const { generateWebAppText } = await import('../../model/core-agent/runner');
    return generateWebAppText(uid, args, signal, progress);
  },
  tools: appTools,
  uploadAsset:async(uid,key,args,usage,signal)=>{
    if(args.connectorId!=='shopify-admin')throw new AppError('E_UNAVAILABLE');
    const tools=await appTools(uid,usage),call=tools.find(tool=>tool.name==='call_connector_tool');if(!call)throw new AppError('E_TOOL');
    const {webAppSandboxRoot}=await import('../../paths');
    return (await import('./media-upload')).uploadProductAsset(path.join(webAppSandboxRoot(uid,key,'cloud'),'files'),args.path,parameters=>call.execute({connector_id:args.connectorId,tool_name:'execute_write',args:parameters},signal),signal);
  },
  tasks: async(uid,key,method,args,signal)=>(await import('./task-host')).appTaskCall(uid,key,method,args,signal),
  connectors:async(uid,args)=>{
    const visible=await (await import('../connectors/tools-adapter')).resolveVisibleConnectors(uid);
    const page=visible.slice(args.offset,args.offset+args.limit);
    return {connectors:page.map(({instance,tools})=>({id:instance.id,name:instance.display_name,tools:tools.map(tool=>tool.name)})),nextOffset:args.offset+page.length<visible.length?args.offset+page.length:null};
  },
});
registerUserSwitchHook('web-apps', previousUid => runtime.closeUser(previousUid));
setBuiltinAppUsageGuard((uid,id)=>runtime.hasSource(uid,crypto.createHash('sha256').update(JSON.stringify(['saved',id])).digest('hex')));

export type Source = { appId: string } | { cid: string; artifactId: string };
/** Also used by the protocol handler to reject shared-origin aliases. */
export function hasIsolatedBrowserStorage(uid: string, source: Source): boolean {
  return 'appId' in source ? saved.hasIsolatedBrowserStorage(uid, source.appId)
    : artifacts.readArtifactMeta(uid, source.cid, source.artifactId)?.browserStorage === 'isolated-v1';
}
export async function resolveBundle(uid: string, source: Source): Promise<{ bundle: Bundle | null; url: string; entry: string }> {
  const isSaved = 'appId' in source;
  const resolve = (rel: string) => {
    const result = isSaved ? saved.resolveSavedAppFilePath(uid, source.appId, rel)
      : artifacts.resolveArtifactFilePath(uid, source.cid, source.artifactId, rel);
    return result.ok ? result : null;
  };
  const initial = resolve('');
  if (!initial) throw new AppError('E_BUNDLE');
  const entry = 'entry' in initial && typeof initial.entry === 'string' ? initial.entry : 'index.html';
  const base = isSaved ? `chat-app://saved/${encodeURIComponent(source.appId)}`
    : `chat-app://cid/${encodeURIComponent(source.cid)}/${encodeURIComponent(source.artifactId)}`;
  const url = base + '/' + entry.split('/').map(encodeURIComponent).join('/');
  const manifestFile = resolve(MANIFEST_FILE);
  const builtinApp=isSaved && builtinAppRoot(uid,source.appId) && Object.hasOwn(BUILTIN_APP_NAMES,source.appId)
    ? BUILTIN_APP_NAMES[source.appId as keyof typeof BUILTIN_APP_NAMES] : undefined;
  // Packaged workspaces require the SDK; only legacy/custom pages may omit it.
  if(builtinApp && !manifestFile)throw new AppError('E_MANIFEST');
  // Publication governs online distribution, never local page availability.
  // Missing identity limits SDK authority without blocking the document.
  const appType = (isSaved ? saved.declaredSavedAppType(uid, source.appId)
    : await saved.declaredArtifactAppType(uid, source.cid, source.artifactId)) ?? 'unresolved';
  if (!manifestFile && appType !== 'web') {
    if (!hasIsolatedBrowserStorage(uid, source)) return { bundle: null, url, entry };
    const key = crypto.createHash('sha256').update(JSON.stringify(isSaved ? ['saved', source.appId] : ['artifact', source.cid, source.artifactId])).digest('hex');
    // Ordinary pages reuse resource lifetime tracking, without receiving SDK authority.
    return { url, entry, bundle: { browserOnly: true, kind: isSaved ? 'saved' : 'artifact',
      key, title: t('artifact.title'), entry, appType, manifest: { sdkVersion: 1, capabilities: [] }, resolve } };
  }
  if(!manifestFile) {
    const key=crypto.createHash('sha256').update(JSON.stringify(isSaved?['saved',source.appId]:['artifact',source.cid,source.artifactId])).digest('hex');
    return {url,entry,bundle:{kind:isSaved?'saved' as const:'artifact' as const,key,title:'Interactive app',entry,appType,manifest:{sdkVersion:1,capabilities:[]},resolve}};
  }
  const stat = fs.statSync(manifestFile.absPath);
  if (stat.size > MAX_MANIFEST_BYTES) throw new AppError('E_MANIFEST');
  let manifest: unknown;
  let manifestBytes: Buffer;
  try { manifestBytes = fs.readFileSync(manifestFile.absPath); manifest = JSON.parse(manifestBytes.toString('utf8')); } catch { throw new AppError('E_MANIFEST'); }
  const key = crypto.createHash('sha256').update(JSON.stringify(isSaved ? ['saved', source.appId] : ['artifact', source.cid, source.artifactId])).digest('hex');
  let title = t('artifact.title');
  try {
    const metaFile = path.join(path.dirname(manifestFile.absPath), '__orkas-meta.json');
    if (fs.statSync(metaFile).size > 64 * 1024) throw new AppError('E_BUNDLE');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (typeof meta.title === 'string') title = meta.title.slice(0, 120);
  } catch { /* A missing legacy title uses the localized default. */ }
  let revision: Awaited<ReturnType<typeof bundleRevision>>;
  try { revision = await bundleRevision(path.dirname(manifestFile.absPath), [initial.absPath, manifestFile.absPath], new Map([[manifestFile.absPath, manifestBytes]])); }
  catch { throw new AppError('E_BUNDLE'); }
  return { url, entry, bundle: { builtinApp, appType, kind: isSaved ? 'saved' : 'artifact', key, title, entry, manifest,
    current: () => revision.current(), valid: signal => revision.valid(signal),
    resolve: rel => { const file = resolve(rel); return file && revision.accept(file.absPath) ? file : null; } } };
}
export async function openApp(uid: string, owner: number, source: Source) {
  const release = 'appId' in source ? await acquireBuiltinApp(uid,source.appId) : () => {};
  try {
    if (getActiveUserId() !== uid) throw new AppError('E_CLOSED');
    if ('appId' in source) {
      const ready = await saved.prepareSavedAppForOpen(uid, source.appId);
      if (getActiveUserId() !== uid) throw new AppError('E_CLOSED');
      if (!ready) throw new AppError('E_BUSY');
    }
    const found = await resolveBundle(uid, source);
    if (getActiveUserId() !== uid) throw new AppError('E_CLOSED');
    return found.bundle ? runtime.open(uid, owner, found.bundle) : { url: found.url, entry: found.entry };
  } finally { release(); }
}
export { sdkScript, APP_CSP } from './resources';
export function appResource(request: Request) { return scopedAppResource(request, runtime); }
export function safeFailure(err: unknown) {
  const code = err instanceof AppError ? err.code : (err as NodeJS.ErrnoException)?.code === 'EEXIST' ? 'E_EXISTS' : 'E_FAILED';
  const key=`web_apps.error_${code}`, message=t(key);
  return { code, message:message===key?t('web_apps.error_E_FAILED'):message };
}
