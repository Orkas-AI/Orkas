/** The task browser's local-page scheme (see `features/web_assist_local_page.ts`).
 * Dependency-free so the entry point can register it before app ready. */
export const LOCAL_PAGE_SCHEME = 'orkas-page';
/** Same privileges as the file preview's `chat-media` scheme: a real origin,
 * streamed ranges, and CORS so the sandboxed page can load module scripts,
 * fonts and fetch() data from its folder. */
export const LOCAL_PAGE_SCHEME_PRIVILEGES = {
  standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true,
} as const;
