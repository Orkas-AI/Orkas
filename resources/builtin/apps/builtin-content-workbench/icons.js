/* Generated from desktop icons; run node scripts/update-builtin-app-controls.cjs. */
// Shared inline SVG icons for the PC renderer.
// Keep all reusable app icons here; call sites render by name instead of
// hardcoding SVG paths or using emoji.
(function () {
  const root = typeof window !== 'undefined' ? window : globalThis;

  const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico']);
  const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv', 'avi', 'mkv']);
  const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'opus', 'flac', 'm4a', 'aac']);
  const TEXT_EXTS = new Set(['md', 'markdown', 'txt', 'log', 'rst', 'tex']);
  const DATA_EXTS = new Set(['json', 'yaml', 'yml', 'toml', 'csv', 'tsv', 'xlsx', 'xlsm', 'xls', 'xml', 'ini', 'conf']);
  const SPREADSHEET_EXTS = new Set(['xlsx', 'xlsm', 'xls', 'csv', 'tsv']);
  const PRESENTATION_EXTS = new Set(['pptx', 'pptm', 'ppt']);
  const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar']);
  const CODE_EXTS = new Set([
    'py', 'pyi', 'ipynb',
    'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
    'html', 'htm', 'css', 'scss', 'sass', 'less',
    'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
    'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala',
    'c', 'cpp', 'cc', 'cxx', 'h', 'hpp', 'hxx',
    'php', 'swift', 'lua', 'pl', 'pm', 'r', 'dart',
    'sql', 'graphql', 'gql', 'proto',
  ]);

  function wrapUiIcon(name, inner, className) {
    const tokens = String(className || 'ui-icon')
      .split(/\s+/)
      .filter((token) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(token));
    const cls = `${tokens.length ? tokens.join(' ') : 'ui-icon'} is-${name}`;
    return `<svg class="${cls}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  }

  function wrapFileIcon(kind, inner) {
    return `<svg class="chat-file-kind-icon is-${kind}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  }

  const FILE_SHEET = '<path d="M4 3h10l6 6v12H4z"></path><path d="M14 3v6h6"></path>';
  const FILE_TEXT_LINES = '<path d="M8 11h8M8 14h8M8 17h5"></path>';
  const TODO_STATUS_CIRCLE = '<circle cx="12" cy="12" r="10.875" stroke-width="2.25"></circle>';

  const UI_ICONS = {
    search: '<circle cx="11" cy="11" r="7"></circle><path d="m21 21-4.3-4.3"></path>',
    camera: '<path d="M14.5 4h-5L7 7H3v13h18V7h-4z"></path><circle cx="12" cy="13" r="4"></circle>',
    smartphone: '<rect x="6" y="2" width="12" height="20" rx="3"></rect><path d="M10 5h4M11 19h2"></path>',
    // Video-studio fine-tune drawer icons (lucide-style).
    film: '<rect x="3" y="3" width="18" height="18" rx="2"></rect><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"></path>',
    clapperboard: '<path d="M20.2 6 3 11l-.9-2.4c-.3-1.1.3-2.2 1.3-2.5l13.5-4c1.1-.3 2.2.3 2.5 1.3Z"></path><path d="m6.2 5.3 3.1 3.9M12.4 3.4l3.1 4"></path><path d="M3 11h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"></path>',
    music: '<path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle>',
    type: '<path d="M4 7V5h16v2M9 19h6M12 5v14"></path>',
    loader: '<path d="M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8"></path>',
    lock: '<path d="M5 11h14v9a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1z M8 11V7a4 4 0 0 1 8 0v4"></path>',
    scissors: '<circle cx="6" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="M8.1 8.1 20 20 M8.1 15.9 20 4"></path>',
    coin: '<circle cx="8" cy="8" r="6"></circle><path d="M18.09 10.37A6 6 0 1 1 10.34 18"></path><path d="M7 6h1v4"></path><path d="m16.71 13.88.7.71-2.82 2.82"></path>',
    'shopping-cart': '<circle cx="9" cy="20" r="1"></circle><circle cx="19" cy="20" r="1"></circle><path d="M3 4h2l2.4 11.2a2 2 0 0 0 2 1.6h7.9a2 2 0 0 0 2-1.6L21 8H6"></path>',
    crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14 M2 6h14a2 2 0 0 1 2 2v14"></path>',
    'aspect-any': '<rect x="3" y="3" width="18" height="18" rx="1" stroke-dasharray="3 3"></rect>',
    'aspect-1-1': '<rect x="3" y="3" width="18" height="18" rx="1"></rect>',
    'aspect-4-5': '<rect x="4.8" y="3" width="14.4" height="18" rx="1"></rect>',
    'aspect-9-16': '<rect x="6.9375" y="3" width="10.125" height="18" rx="1"></rect>',
    'aspect-16-9': '<rect x="3" y="6.9375" width="18" height="10.125" rx="1"></rect>',
    'aspect-3-2': '<rect x="3" y="6" width="18" height="12" rx="1"></rect>',
    undo: '<path d="M9 14 4 9l5-5 M4 9h11a5 5 0 0 1 0 10h-4"></path>',
    redo: '<path d="M15 14l5-5-5-5 M20 9H9a5 5 0 0 0 0 10h4"></path>',
    'message-square': '<path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"></path>',
    'message-circle': '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"></path>',
    target: '<circle cx="12" cy="12" r="9"></circle><circle cx="12" cy="12" r="5"></circle><circle cx="12" cy="12" r="1"></circle>',
    'message-circle-more': '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"></path><circle cx="8" cy="12" r="1" fill="currentColor" stroke="none"></circle><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"></circle><circle cx="16" cy="12" r="1" fill="currentColor" stroke="none"></circle>',
    'at-sign': '<circle cx="12" cy="12" r="3.5"></circle><path d="M15.5 8.5v4.9a2.6 2.6 0 0 0 5.2 0V12a8.7 8.7 0 1 0-3.4 6.9"></path>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M22 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path>',
    user: '<circle cx="12" cy="7" r="4"></circle><path d="M4 21v-2a8 8 0 0 1 16 0v2"></path>',
    monitor: '<rect x="2" y="3" width="20" height="14" rx="2"></rect><path d="M12 17v4M8 21h8"></path>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"></path><path d="M10 21h4"></path>',
    sparkles: '<path d="M12 3l1.4 3.6L17 8l-3.6 1.4L12 13l-1.4-3.6L7 8l3.6-1.4z"></path><path d="M19 13l.9 2.1L22 16l-2.1.9L19 19l-.9-2.1L16 16l2.1-.9z"></path><path d="M5 14l.8 1.7L7.5 16.5l-1.7.8L5 19l-.8-1.7-1.7-.8 1.7-.8z"></path>',
    plug: '<path d="M12 22v-5"></path><path d="M9 8V2"></path><path d="M15 8V2"></path><path d="M6 8h12v4a6 6 0 0 1-12 0z"></path>',
    connection: '<path d="M12 8v4m-6.5 4v-4h13v4"></path><rect x="9.5" y="3" width="5" height="5" rx="1"></rect><rect x="3" y="16" width="5" height="5" rx="1"></rect><rect x="16" y="16" width="5" height="5" rx="1"></rect>',
    'book-open': '<path d="M12 7v14"></path><path d="M3 5.5A3.5 3.5 0 0 1 6.5 2H12v19H6.5A3.5 3.5 0 0 1 3 17.5z"></path><path d="M21 5.5A3.5 3.5 0 0 0 17.5 2H12v19h5.5a3.5 3.5 0 0 0 3.5-3.5z"></path>',
    palette: '<path d="M12 22a10 10 0 1 1 10-10 5 5 0 0 1-5 5h-2.4a1.6 1.6 0 0 0-1.3 2.5l.3.4A1.4 1.4 0 0 1 12 22z"></path><circle cx="7.5" cy="10" r="1" fill="currentColor" stroke="none"></circle><circle cx="10" cy="6.8" r="1" fill="currentColor" stroke="none"></circle><circle cx="14" cy="6.8" r="1" fill="currentColor" stroke="none"></circle><circle cx="16.5" cy="10" r="1" fill="currentColor" stroke="none"></circle>',
    download: '<path d="M12 3v12m-5-5 5 5 5-5"></path><path d="M4 15v5h16v-5"></path>',
    cloud: '<path d="M18 18H6a4 4 0 0 1-.7-7.94A7 7 0 0 1 18.4 8.1 5 5 0 0 1 18 18z"></path>',
    globe: '<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18"></path><path d="M12 3a14 14 0 0 1 0 18"></path><path d="M12 3a14 14 0 0 0 0 18"></path>',
    database: '<ellipse cx="12" cy="5" rx="8" ry="3"></ellipse><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5"></path><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"></path>',
    'layout-grid': '<rect x="3" y="3" width="7" height="7" rx="1.5"></rect><rect x="14" y="3" width="7" height="7" rx="1.5"></rect><rect x="3" y="14" width="7" height="7" rx="1.5"></rect><rect x="14" y="14" width="7" height="7" rx="1.5"></rect>',
    'chart-spline': '<path d="M3 3v16a2 2 0 0 0 2 2h16"></path><path d="M7 15c6 0 5-8 14-8"></path>',
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5z"></path><path d="m3 12 9 5 9-5M3 16l9 5 9-5"></path>',
    settings: '<circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3 1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8 1.7 1.7 0 0 0 1.5 1h.1a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"></path>',
    terminal: '<path d="m8 8 4 4-4 4"></path><path d="M14 16h4"></path><rect x="3" y="4" width="18" height="16" rx="3"></rect>',
    x: '<path d="M18 6 6 18M6 6l12 12"></path>',
    trash: '<path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M19 6l-1 15H6L5 6"></path><path d="M10 11v6M14 11v6"></path>',
    pin: '<path d="M12 17v5"></path><path d="M5 17h14"></path><path d="M7 3h10l-1 8 3 6H5l3-6z"></path>',
    'pin-off': '<path d="M12 17v5"></path><path d="M5 17h12"></path><path d="M7 3h7"></path><path d="M16 11l3 6"></path><path d="M8 11l.6-4.8"></path><path d="M3 3l18 18"></path>',
    mic: '<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z"></path><path d="M19 11a7 7 0 0 1-14 0"></path><path d="M12 18v3"></path><path d="M8 21h8"></path>',
    send: '<path d="M22 2 11 13"></path><path d="m22 2-7 20-4-9-9-4 20-7z"></path>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"></rect>',
    'chevron-down': '<path d="m6 9 6 6 6-6"></path>',
    'grip-vertical': '<g fill="currentColor" stroke="none"><circle cx="9" cy="5" r="1.5"></circle><circle cx="15" cy="5" r="1.5"></circle><circle cx="9" cy="12" r="1.5"></circle><circle cx="15" cy="12" r="1.5"></circle><circle cx="9" cy="19" r="1.5"></circle><circle cx="15" cy="19" r="1.5"></circle></g>',
    'chevron-right': '<path d="m9 6 6 6-6 6"></path>',
    'chevron-left': '<path d="m15 6-6 6 6 6"></path>',
    'log-in': '<path d="m14 8-4 4 4 4m-4-4h11M11 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6"></path>',
    'log-out': '<path d="M10 17l5-5-5-5"></path><path d="M15 12H3"></path><path d="M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"></path>',
    plus: '<path d="M12 5v14M5 12h14"></path>',
    minus: '<path d="M5 12h14"></path>',
    'file-text': FILE_SHEET + FILE_TEXT_LINES,
    presentation: '<rect x="4" y="4" width="16" height="11" rx="2"></rect><path d="M12 15v5"></path><path d="M8 20h8"></path><path d="M8 9h8"></path><path d="M8 12h5"></path>',
    'arrow-right': '<path d="M5 12h14"></path><path d="m13 6 6 6-6 6"></path>',
    zap: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"></path>',
    external: '<path d="M14 4h6v6"></path><path d="M20 4 10 14"></path><path d="M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"></path>',
    maximize: '<path d="M8 3H5a2 2 0 0 0-2 2v3"></path><path d="M16 3h3a2 2 0 0 1 2 2v3"></path><path d="M8 21H5a2 2 0 0 1-2-2v-3"></path><path d="M16 21h3a2 2 0 0 0 2-2v-3"></path>',
    minimize: '<path d="M8 3v3a2 2 0 0 1-2 2H3"></path><path d="M16 3v3a2 2 0 0 0 2 2h3"></path><path d="M8 21v-3a2 2 0 0 0-2-2H3"></path><path d="M16 21v-3a2 2 0 0 1 2-2h3"></path>',
    'more-horizontal': '<circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none"></circle><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"></circle><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none"></circle>',
    'panel-list': '<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M15 4v16"></path><path d="M7 8h4"></path><path d="M7 12h4"></path><path d="M7 16h4"></path>',
    panel: '<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M15 4v16"></path>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>',
    'folder-open': '<path d="M3 8V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1"></path><path d="M3.2 10.5A2 2 0 0 1 5.1 9h14.2a1.5 1.5 0 0 1 1.4 1.9l-1.5 5.7A3 3 0 0 1 16.3 19H5.2a2 2 0 0 1-2-1.6L2 12.4a1.6 1.6 0 0 1 1.2-1.9z"></path>',
    file: FILE_SHEET,
    'clipboard-list': '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"></rect><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><path d="M12 11h4M12 16h4M8 11h.01M8 16h.01"></path>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="m4 7 8 6 8-6"></path>',
    hourglass: '<path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9"></path>',
    clock: '<circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 16 14"></polyline>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"></rect><path d="M8 3v4M16 3v4M3 10h18"></path>',
    play: '<circle cx="12" cy="12" r="9"></circle><path d="M10 8l6 4-6 4z"></path>',
    'play-triangle': '<path d="M8 5v14l11-7z" fill="currentColor" stroke="none"></path>',
    pause: '<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor" stroke="none"></path>',
    volume: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"></path><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.2 6.3a8 8 0 0 1 0 11.4"></path>',
    'volume-off': '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"></path><path d="m16 9.5 5 5M21 9.5l-5 5"></path>',
    check: '<path d="M5 12l4 4L19 6"></path>',
    'check-circle': '<circle cx="12" cy="12" r="9"></circle><path d="M8 12.5l2.6 2.6L16.5 9"></path>',
    // Pending: the status ring in eight dashes, centered at 12, 3, 6 and 9 o'clock.
    'todo-pending': '<circle cx="12" cy="12" r="10.875" stroke-width="2.25" stroke-dasharray="4.9 3.64" stroke-dashoffset="2.45"></circle>',
    // In progress: the solid status ring with its right half filled.
    'todo-progress': TODO_STATUS_CIRCLE + '<path d="M12 6.1A5.9 5.9 0 0 1 12 17.9Z" fill="currentColor" stroke="none"></path>',
    'todo-review': TODO_STATUS_CIRCLE + '<path d="M7.5 9.6h9M7.5 14.4h6.3" stroke-width="2.25"></path>',
    'x-circle': '<circle cx="12" cy="12" r="9"></circle><path d="M9 9l6 6M15 9l-6 6"></path>',
    'plus-circle': '<circle cx="12" cy="12" r="9"></circle><path d="M12 8v8M8 12h8"></path>',
    'skip-forward': '<path d="M5 7l6 5-6 5z"></path><path d="M13 7l6 5-6 5z"></path><path d="M21 6v12"></path>',
    'document-pencil': FILE_SHEET + '<path d="M8 18l1-3 6-6 2 2-6 6-3 1z"></path>',
    'edit-pencil': '<path d="M4 20h4.2L19.1 9.1a2.2 2.2 0 0 0 0-3.1L18 4.9a2.2 2.2 0 0 0-3.1 0L4 15.8V20z"></path><path d="M13.7 6.1l4.2 4.2"></path><path d="M4 20l4.2-1.1"></path>',
    refresh: '<path d="M20 12a8 8 0 0 1-13.7 5.7"></path><path d="M4 12A8 8 0 0 1 17.7 6.3"></path><path d="M17 3v4h-4M7 21v-4h4"></path>',
    warning: '<path d="M12 3l10 18H2z"></path><path d="M12 9v5"></path><path d="M12 18h.01"></path>',
    square: '<rect x="5" y="5" width="14" height="14" rx="3"></rect>',
    eye: '<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"></path><circle cx="12" cy="12" r="2.5"></circle>',
    command: '<path d="M9 9H6.5a3 3 0 1 1 3-3V18a3 3 0 1 1-3-3H18a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3H9z"></path>',
    shift: '<path d="M12 4 2 13h6v7h8v-7h6z"></path>',
    enter: '<path d="M20 4v6a5 5 0 0 1-5 5H4m5-5-5 5 5 5"></path>',
    link: '<path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"></path><path d="M14 11a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"></path>',
    'share-2': '<circle cx="18" cy="5" r="3"></circle><circle cx="6" cy="12" r="3"></circle><circle cx="18" cy="19" r="3"></circle><path d="m8.6 10.5 6.8-4M8.6 13.5l6.8 4"></path>',
    image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"></rect><circle cx="8.5" cy="9" r="1.6"></circle><path d="M5 17l4.4-4.4a1.5 1.5 0 0 1 2.1 0L14 15l2-2a1.5 1.5 0 0 1 2.1 0L20 14.9"></path>',
    list: '<path d="M9 6h11M9 12h11M9 18h11"></path><path d="M4 6h.01M4 12h.01M4 18h.01"></path>',
    'list-ordered': '<path d="M10 6h10M10 12h10M10 18h10"></path><path d="M4 5h1v3M4 8h2"></path><path d="M4 11.5h2L4 14h2"></path><path d="M4 17h2v3H4"></path>',
    quote: '<path d="M9 7H5v5h4v5H4"></path><path d="M20 7h-4v5h4v5h-5"></path>',
    code: '<path d="m9 8-4 4 4 4"></path><path d="m15 8 4 4-4 4"></path>',
    'code-block': '<path d="M8 9l-3 3 3 3"></path><path d="M16 9l3 3-3 3"></path><path d="M12 6l-2 12"></path><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"></rect>',
    circle: '<circle cx="12" cy="12" r="7"></circle>',
    squareFilled: '<rect x="6" y="6" width="12" height="12" rx="2"></rect>',
    diamond: '<path d="M12 4l8 8-8 8-8-8z"></path>',
    dot: '<circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"></circle>',
    output: '<path d="M5 7l6 5-6 5z"></path><path d="M13 7h6"></path><path d="M13 12h6"></path><path d="M13 17h6"></path>',
    info: '<circle cx="12" cy="12" r="9"></circle><path d="M12 11v5"></path><path d="M12 8h.01"></path>',
    paperclip: '<path d="M21 11.5 12.5 20a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 1 1-3-3L16 7"></path>',
    live: '<path d="M12 4a8 8 0 1 1-8 8"></path><path d="M12 4v8h8"></path>',
    box: '<path d="M21 16V8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><path d="M3.3 7 12 12l8.7-5"></path><path d="M12 22V12"></path>',
    star: '<path d="M12 2.5l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.1 20.9l1.1-6.5L2.5 9.8l6.5-.9z"></path>',
    // Credits/membership native pages (F1 topbar card + F2 usage). Lucide-style.
    gift: '<rect x="3" y="8" width="18" height="4" rx="1"></rect><path d="M12 8v13"></path><path d="M5 12v8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-8"></path><path d="M12 8H7.5a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8z"></path><path d="M12 8h4.5a2.5 2.5 0 0 0 0-5C13 3 12 8 12 8z"></path>',
    crown: '<path d="M3 8l4.5 4L12 5l4.5 7L21 8l-1.8 10H4.8z"></path><path d="M4 20h16"></path>',
    cpu: '<rect x="5" y="5" width="14" height="14" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"></path>',
  };

  const FILE_ICONS = {
    image: wrapFileIcon('image', '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"></rect><circle cx="8.5" cy="9" r="1.6"></circle><path d="M5 17l4.4-4.4a1.5 1.5 0 0 1 2.1 0L14 15l2-2a1.5 1.5 0 0 1 2.1 0L20 14.9"></path>'),
    video: wrapFileIcon('video', '<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"></rect><path d="M10 9.2v5.6l5-2.8-5-2.8z"></path>'),
    audio: wrapFileIcon('audio', '<path d="M9 18V6l9-2v12"></path><circle cx="6.5" cy="18" r="2.5"></circle><circle cx="15.5" cy="16" r="2.5"></circle>'),
    pdf: wrapFileIcon('pdf', FILE_SHEET + '<path d="M7.5 16h9M9 12h6"></path>'),
    doc: wrapFileIcon('doc', FILE_SHEET + FILE_TEXT_LINES),
    spreadsheet: wrapFileIcon('spreadsheet', FILE_SHEET + '<rect x="7" y="11" width="10" height="7" rx=".7"></rect><path d="M7 14.5h10M12 11v7"></path>'),
    presentation: wrapFileIcon('presentation', FILE_SHEET + '<rect x="7" y="11" width="10" height="5" rx=".7"></rect><path d="M12 16v3M9 19h6"></path>'),
    text: wrapFileIcon('text', '<path d="M4 3h16v18H4z"></path><path d="M8 8h8M8 12h8M8 16h5"></path>'),
    data: wrapFileIcon('data', '<rect x="4.5" y="5.5" width="15" height="13" rx="2"></rect><path d="M4.5 10h15"></path><path d="M9.5 5.5v13"></path><path d="M14.5 5.5v13"></path>'),
    archive: wrapFileIcon('archive', '<path d="M5 8.5 12 5l7 3.5-7 3.5L5 8.5z"></path><path d="M5 8.5v7L12 19l7-3.5v-7"></path><path d="M12 12v7"></path>'),
    code: wrapFileIcon('code', '<path d="m9 8-4 4 4 4"></path><path d="m15 8 4 4-4 4"></path><path d="m13 6-2 12"></path>'),
    file: wrapFileIcon('file', FILE_SHEET),
  };

  function extOf(name) {
    const base = String(name || '').split(/[\\/]/).pop() || '';
    const idx = base.lastIndexOf('.');
    return idx >= 0 ? base.slice(idx + 1).toLowerCase() : '';
  }

  function normalizeFileKind(kind, ext) {
    const raw = String(kind || '').toLowerCase();
    if (raw === 'docx' || raw === 'doc') return 'doc';
    if (raw === 'spreadsheet') return 'spreadsheet';
    if (raw === 'presentation') return 'presentation';
    if (raw === 'legacy_office') return 'doc';
    if (raw === 'binary') return 'file';
    if (['image', 'video', 'audio', 'pdf', 'doc', 'spreadsheet', 'presentation', 'text', 'data', 'archive', 'code', 'file'].includes(raw)) return raw;
    if (IMAGE_EXTS.has(ext)) return 'image';
    if (VIDEO_EXTS.has(ext)) return 'video';
    if (AUDIO_EXTS.has(ext)) return 'audio';
    if (ext === 'pdf') return 'pdf';
    if (ext === 'docx' || ext === 'docm' || ext === 'doc') return 'doc';
    if (SPREADSHEET_EXTS.has(ext)) return 'spreadsheet';
    if (PRESENTATION_EXTS.has(ext)) return 'presentation';
    if (TEXT_EXTS.has(ext)) return 'text';
    if (DATA_EXTS.has(ext)) return 'data';
    if (ARCHIVE_EXTS.has(ext)) return 'archive';
    if (CODE_EXTS.has(ext)) return 'code';
    return 'file';
  }

  function uiIconHtml(name, className) {
    const requested = String(name || 'info');
    const key = Object.prototype.hasOwnProperty.call(UI_ICONS, requested) ? requested : 'info';
    return wrapUiIcon(key, UI_ICONS[key], className);
  }

  function projectIconName(project) {
    return 'folder';
  }

  function fileKindForName(name, kind) {
    return normalizeFileKind(kind, extOf(name));
  }

  function fileKindIconHtml(name, kind) {
    const normalized = fileKindForName(name, kind);
    return FILE_ICONS[normalized] || FILE_ICONS.file;
  }

  function hydrateUiIcons(rootEl) {
    if (typeof document === 'undefined') return;
    const scope = rootEl || document;
    const nodes = scope.querySelectorAll ? scope.querySelectorAll('[data-ui-icon]') : [];
    nodes.forEach((node) => {
      const name = node.getAttribute('data-ui-icon');
      const className = node.getAttribute('data-ui-icon-class') || 'ui-icon';
      node.innerHTML = uiIconHtml(name, className);
      node.setAttribute('aria-hidden', 'true');
      // Wrapper must be a flex item so the inner SVG sits at the visual center
      // (not the text baseline) of its host — without this, every hydrated
      // icon drifts upward by descender space.
      node.style.display = 'inline-flex';
      node.style.alignItems = 'center';
    });
  }

  root.uiIconHtml = uiIconHtml;
  root.projectIconName = projectIconName;
  root.hydrateUiIcons = hydrateUiIcons;
  root.fileKindForName = fileKindForName;
  root.fileKindIconHtml = fileKindIconHtml;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => hydrateUiIcons(), { once: true });
    } else {
      hydrateUiIcons();
    }
  }
})();
