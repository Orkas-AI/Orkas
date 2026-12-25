/** Renderer-only IPC adapter for the platform Web Assist component. */

import type { WebContents } from 'electron';

import {
  activateWebAssistTab,
  addWebAssistTab,
  closeWebAssistTab,
  closeWebAssist,
  handBackWebAssist,
  resetWebAssistPermissions,
  setWebAssistPageSize,
  answerWebAssistPermission,
  answerWebAssistDialog,
  setWebAssistOverlayState,
  layoutWebAssist,
  navigateWebAssist,
  navigateWebAssistTo,
  openWebAssist,
  openWebAssistChatLink,
  openWebAssistLocalPage,
  annotateWebAssistPage,
  cancelWebAssistAnnotation,
  addWebAssistPageToChat,
  reopenWebAssistTab,
  findInWebAssistPage,
  stopFindInWebAssistPage,
  suggestWebAssistAddresses,
  listWebAssistBrowsingHistory,
  deleteWebAssistBrowsingHistory,
  clearWebAssistBrowsingData,
  listWebAssistSitePermissions,
  resetWebAssistSitePermissionsFor,
  openWebAssistInDefaultBrowser,
  setActiveWebAssistConversation,
  webAssistDownloads,
  webAssistNavigations,
  webAssistState,
} from '../features/web_assist';
import { isPreviewContents } from '../features/preview_windows';

interface WebAssistIpcContext {
  userId: string;
  sender: WebContents;
}

export const invokeHandlers = {
  'webAssist.open': async (
    payload: { url?: unknown; label?: unknown; conversationId?: unknown; tabId?: unknown },
    ctx: WebAssistIpcContext,
  ) => openWebAssist(ctx.userId, ctx.sender, payload || {}),

  'webAssist.openChatLink': async (
    payload: { url?: unknown; conversationId?: unknown },
    ctx: WebAssistIpcContext,
  ) => openWebAssistChatLink(ctx.userId, ctx.sender, payload || {}),

  // A local HTML page from its preview; the main window owns the task browser,
  // so a preview window asks it through `previewWindows.requestOwner`.
  'webAssist.openLocalPage': async (
    payload: { path?: unknown; artifactId?: unknown; conversationId?: unknown },
    ctx: WebAssistIpcContext,
  ) => (isPreviewContents(ctx.sender)
    ? { ok: false, code: 'window_unavailable', error: 'Open local pages from the main window.' }
    : openWebAssistLocalPage(ctx.userId, ctx.sender, payload || {})),

  // The user brings the selected page of this task into its chat input.
  'webAssist.annotate': async (
    payload: { tabId?: unknown; conversationId?: unknown; number?: unknown },
    ctx: WebAssistIpcContext,
  ) => annotateWebAssistPage(ctx.userId, ctx.sender, payload || {}),

  'webAssist.cancelAnnotation': async (_payload: unknown, ctx: WebAssistIpcContext) => cancelWebAssistAnnotation(ctx.sender),

  'webAssist.addPageToChat': async (
    payload: { tabId?: unknown; conversationId?: unknown },
    ctx: WebAssistIpcContext,
  ) => addWebAssistPageToChat(ctx.userId, ctx.sender, payload || {}),

  'webAssist.reopenTab': async (payload: { conversationId?: unknown }, ctx: WebAssistIpcContext) =>
    reopenWebAssistTab(ctx.userId, ctx.sender, payload || {}),

  'webAssist.find': async (
    payload: { tabId?: unknown; text?: unknown; forward?: unknown; newSearch?: unknown },
    ctx: WebAssistIpcContext,
  ) => findInWebAssistPage(ctx.sender, payload || {}),

  'webAssist.stopFind': async (payload: { tabId?: unknown }, ctx: WebAssistIpcContext) => stopFindInWebAssistPage(ctx.sender, payload || {}),

  // Address-bar suggestions and Settings > General > Browser.
  'webAssist.suggest': async (payload: { query?: unknown }, ctx: WebAssistIpcContext) =>
    suggestWebAssistAddresses(ctx.userId, payload?.query),
  'webAssist.history': async (payload: { query?: unknown; limit?: unknown; before?: unknown }, ctx: WebAssistIpcContext) =>
    listWebAssistBrowsingHistory(ctx.userId, payload || {}),
  'webAssist.deleteHistory': async (payload: { ids?: unknown }, ctx: WebAssistIpcContext) =>
    deleteWebAssistBrowsingHistory(ctx.userId, payload || {}),
  'webAssist.clearData': async (payload: { history?: unknown; cookies?: unknown; cache?: unknown }, ctx: WebAssistIpcContext) =>
    clearWebAssistBrowsingData(ctx.userId, payload || {}),
  'webAssist.sitePermissions': async (_payload: unknown, ctx: WebAssistIpcContext) => listWebAssistSitePermissions(ctx.userId),
  'webAssist.resetSitePermissions': async (payload: { origin?: unknown }, ctx: WebAssistIpcContext) =>
    resetWebAssistSitePermissionsFor(ctx.userId, payload || {}),

  'webAssist.addTab': async (
    payload: { conversationId?: unknown; label?: unknown; ifEmpty?: unknown },
    ctx: WebAssistIpcContext,
  ) => addWebAssistTab(ctx.userId, ctx.sender, payload || {}),

  'webAssist.activateTab': async (
    payload: { tabId?: unknown },
    ctx: WebAssistIpcContext,
  ) => activateWebAssistTab(ctx.sender, payload?.tabId),

  'webAssist.closeTab': async (
    payload: { tabId?: unknown },
    ctx: WebAssistIpcContext,
  ) => closeWebAssistTab(ctx.sender, payload?.tabId),

  'webAssist.navigateTo': async (
    payload: { tabId?: unknown; url?: unknown },
    ctx: WebAssistIpcContext,
  ) => navigateWebAssistTo(ctx.sender, payload || {}),

  'webAssist.setContext': async (
    payload: { conversationId?: unknown },
    ctx: WebAssistIpcContext,
  ) => setActiveWebAssistConversation(ctx.sender, payload?.conversationId),

  'webAssist.layout': async (
    payload: { x?: unknown; y?: unknown; width?: unknown; height?: unknown; visible?: unknown; overlayRevision?: unknown; overlayEpoch?: unknown },
    ctx: WebAssistIpcContext,
  ) => layoutWebAssist(ctx.sender, payload),

  'webAssist.overlayState': async (payload: { blocked?: unknown; revision?: unknown; epoch?: unknown }, ctx: WebAssistIpcContext) => (
    setWebAssistOverlayState(ctx.sender, payload || {})
  ),

  'webAssist.navigate': async (
    payload: { action?: unknown },
    ctx: WebAssistIpcContext,
  ) => navigateWebAssist(ctx.sender, payload?.action),

  'webAssist.openExternal': async (_payload: unknown, ctx: WebAssistIpcContext) => (
    openWebAssistInDefaultBrowser(ctx.sender)
  ),

  'webAssist.close': async (_payload: unknown, ctx: WebAssistIpcContext) => closeWebAssist(ctx.sender),

  'webAssist.resetPermissions': async (payload: { tabId?: unknown }, ctx: WebAssistIpcContext) => resetWebAssistPermissions(ctx.sender, payload?.tabId),
  'webAssist.setPageSize': async (payload: { tabId?: unknown; size?: unknown }, ctx: WebAssistIpcContext) => setWebAssistPageSize(ctx.sender, payload || {}),

  'webAssist.permissionResponse': async (payload: { tabId?: unknown; requestId?: unknown; allowed?: unknown }, ctx: WebAssistIpcContext) => answerWebAssistPermission(ctx.sender, payload || {}),

  'webAssist.dialogResponse': async (payload: { tabId?: unknown; requestId?: unknown; accepted?: unknown; value?: unknown; editing?: unknown }, ctx: WebAssistIpcContext) => answerWebAssistDialog(ctx.sender, payload || {}),

  'webAssist.handback': async (payload: { tabId?: unknown }, ctx: WebAssistIpcContext) => handBackWebAssist(ctx.sender, payload?.tabId),

  'webAssist.state': async (_payload: unknown, ctx: WebAssistIpcContext) => webAssistState(ctx.sender),

  /** Where this task's browser has been under model control. Read-only, and
   *  chrome rather than model output, so it may carry full addresses. */
  'webAssist.navigations': async (
    payload: { conversation_id?: unknown },
    ctx: WebAssistIpcContext,
  ) => webAssistNavigations(
    ctx.userId,
    typeof payload?.conversation_id === 'string' ? payload.conversation_id : '',
  ),

  /** What this task downloaded, and what it was refused. */
  'webAssist.downloads': async (
    payload: { conversation_id?: unknown },
    ctx: WebAssistIpcContext,
  ) => webAssistDownloads(
    ctx.userId,
    typeof payload?.conversation_id === 'string' ? payload.conversation_id : '',
  ),

  // Compatibility for a renderer from before browser page-action gates were removed.
  'webAssist.actionConfirmResponse': async () => ({ handled: false }),
};
