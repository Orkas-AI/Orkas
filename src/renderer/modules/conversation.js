const _convLog = createLogger('conversation');
let _conversationInlineRenameCid = null;
let _conversationInlineRenameListId = '';
let _conversationInlineRenameOriginal = '';
let _conversationInlineRenameDraft = '';
let _conversationHeaderRenameCid = null;
let _conversationBucketDateKey = _conversationLocalDateKey();
let _conversationBucketDateRefreshTimer = null;
let _conversationBucketDateRefreshBound = false;

function _uiIconHtml(name, className) {
  if (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function') return window.uiIconHtml(name, className || 'ui-icon');
  return '';
}

function _conversationLocalDateKey(now) {
  const d = now instanceof Date ? now : (now == null ? new Date() : new Date(now));
  if (!Number.isFinite(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function _refreshConversationBucketsForDateChange(now) {
  const nextKey = _conversationLocalDateKey(now);
  if (!nextKey) return false;
  if (nextKey === _conversationBucketDateKey) {
    // Foreground return may expire recent rows within the same calendar day.
    // Reuse the existing debounced event path without reloading other lists.
    if (typeof refreshTodayTasksSectionForTimeChange === 'function') refreshTodayTasksSectionForTimeChange(now);
    return false;
  }
  _conversationBucketDateKey = nextKey;
  if (typeof renderConversationList === 'function') renderConversationList();
  return true;
}

function _scheduleConversationBucketDateRefresh() {
  if (_conversationBucketDateRefreshTimer) clearTimeout(_conversationBucketDateRefreshTimer);
  _conversationBucketDateRefreshTimer = setTimeout(() => {
    _conversationBucketDateRefreshTimer = null;
    _refreshConversationBucketsForDateChange();
  }, 100);
}

function _bindConversationBucketDateRefresh() {
  if (_conversationBucketDateRefreshBound || typeof window === 'undefined' || typeof document === 'undefined') return;
  _conversationBucketDateRefreshBound = true;
  window.addEventListener('focus', _scheduleConversationBucketDateRefresh);
  window.addEventListener('pageshow', _scheduleConversationBucketDateRefresh);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) _scheduleConversationBucketDateRefresh();
  });
}

_bindConversationBucketDateRefresh();

// ─── @-mention highlighting (post-render DOM walk) ────────────────────────
// Wrap `@<token>` matches in a `<span class="msg-mention">` so the chat
// bubbles paint mentions in accent color. Done after markdown render via a
// TreeWalker so we don't double-process inside `<code>` / `<pre>` / `<a>`
// (links and code are protected — markdown owners).
//
// Names that contain whitespace or punctuation (e.g. "Software Requirements
// Analyst") can't fit in a static char-class regex. We resolve this by
// dynamically building the regex per call, alternating known agent names
// (longest-first so "Software Requirements Analyst" wins over "Software")
// with the fallback ASCII+CJK token. The fallback handles unknown / partial
// mentions and also matches the bus router's mention parser.
const _MENTION_FALLBACK_CLASS = '[A-Za-z0-9_一-鿿-]+';
const _MENTION_SKIP = new Set(['CODE', 'PRE', 'A', 'SCRIPT', 'STYLE']);

function _escapeForRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _buildMentionRe() {
  const names = (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache))
    ? _agentsCache.map((a) => a && a.name).filter((n) => typeof n === 'string' && n.length)
    : [];
  // Longest-first so multi-word names anchor before any single-word prefix
  // shared with another agent. Two agents named "Foo" and "Foo Bar" both
  // match correctly when the longer alternative is tried first.
  names.sort((a, b) => b.length - a.length);
  const namedAlt = names.length ? names.map(_escapeForRegex).join('|') + '|' : '';
  // Leading boundary deliberately EXCLUDES the CJK range even though the
  // token class includes it: Chinese prose puts no space before `@`
  // (`然后@PptMaker`), and treating the preceding hanzi as part of a token
  // suppressed the mention. Mirrors the bus router's LEADING_BOUNDARY —
  // keep the two in lockstep or the composer preview lies about routing.
  return new RegExp(`(^|[^A-Za-z0-9_-])(@(?:${namedAlt}${_MENTION_FALLBACK_CLASS}))`, 'gu');
}

function _highlightMentionsIn(rootEl) {
  if (!rootEl) return;
  const re = _buildMentionRe();
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let p = node.parentNode;
      while (p && p !== rootEl) {
        if (p.tagName && _MENTION_SKIP.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (p.classList?.contains('msg-mention')) return NodeFilter.FILTER_REJECT;
        p = p.parentNode;
      }
      re.lastIndex = 0;
      return re.test(node.nodeValue || '')
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const targets = [];
  let n;
  while ((n = walker.nextNode())) targets.push(n);
  for (const node of targets) {
    const text = node.nodeValue || '';
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const beforeStart = last;
      const beforeEnd = m.index + m[1].length;
      if (beforeEnd > beforeStart) {
        frag.appendChild(document.createTextNode(text.slice(beforeStart, beforeEnd)));
      }
      const span = document.createElement('span');
      span.className = 'msg-mention';
      span.textContent = m[2];
      const token = m[2].slice(1).toLowerCase();
      if (token === 'commander' || token === '指挥官') {
        // Localize only the visible name; transport and stored text keep their
        // routing alias. The standard DOM i18n pass also updates open history.
        span.textContent = '@';
        const name = document.createElement('span');
        name.setAttribute('data-i18n', 'chat.recipient_commander');
        name.textContent = t('chat.recipient_commander');
        span.appendChild(name);
      }
      frag.appendChild(span);
      last = re.lastIndex;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    if (node.parentNode) node.parentNode.replaceChild(frag, node);
  }
}

function _mountEmptyResponseNotice(msgDiv, message) {
  // This is renderer-owned status, never an assistant reply or a new failure
  // inference. Successful file/form/handoff-only turns have no failure tag.
  if (!message || !_isStructuredFailure(message)) return;
  const emptyCodes = ['empty_response', 'empty_response_normal', 'empty_response_unknown', 'empty_response_safety'];
  if (!emptyCodes.includes(message.failure_code)) return;
  if (String(message.text ?? message.content ?? '').trim()) return;
  const bubble = msgDiv?.querySelector('.chat-bubble');
  if (!bubble || bubble.querySelector('[data-role="empty-response-notice"]')) return;
  const notice = document.createElement('div');
  notice.className = 'msg-error';
  notice.setAttribute('style', 'color:var(--danger);margin-top:6px');
  notice.setAttribute('role', 'status');
  notice.dataset.role = 'empty-response-notice';
  notice.dataset.i18n = 'chat.empty_response_retry';
  notice.textContent = t('chat.empty_response_retry');
  bubble.appendChild(notice);
}

function _isInterruptedAssistantMessage(message = null) {
  if (!message || typeof message !== 'object') return false;
  if (_groupMessageSystemKind(message) === 'reply_interrupted') return true;
  return Array.isArray(message.process) && message.process.some((item) => (
    item
    && item.type === 'event'
    && item.event?.stream === 'runtime'
    && item.event?.data?.aborted === true
  ));
}

function _normalizeFeedbackFieldText(value) {
  return String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function _skillsForDisplayNameRewrite() {
  return (typeof _skillsCache !== 'undefined' && Array.isArray(_skillsCache)) ? _skillsCache : [];
}

function _skillVirtualRefParts(value) {
  const normalized = String(value || '').trim();
  if (normalized.includes('\0') || normalized.includes('\\')) return null;
  const match = /^@skill\/([^/]+)(?:\/(.+))?$/.exec(normalized);
  if (!match) return null;
  const ref = match[1] || '';
  const file = match[2] || 'SKILL.md';
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/.test(ref)) return null;
  if (file.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    return null;
  }
  return { ref, file };
}

function _skillProcessTarget(value, explicitFile = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const virtual = _skillVirtualRefParts(raw);
  let ref = virtual?.ref || raw;
  let file = String(explicitFile || virtual?.file || '').trim().replace(/\\/g, '/');
  if (!virtual && !explicitFile && !raw.startsWith('/') && raw.includes('/')) {
    const slash = raw.indexOf('/');
    ref = raw.slice(0, slash);
    file = raw.slice(slash + 1);
  }
  const found = _skillsForDisplayNameRewrite().find((skill) => (
    skill && (skill.id === ref || skill.name === ref)
  ));
  const displayName = String((found && (found.name || found.id)) || ref).trim();
  const displayFile = _processDisplayPath(file);
  return displayFile && displayFile !== 'SKILL.md'
    ? `${displayName} / ${displayFile}`
    : displayName;
}

function _skillIdFromKnownSkillMdPath(p) {
  const raw = String(p || '').trim();
  // Valid model-facing references were handled by _skillVirtualRefParts.
  // Do not normalize a malformed virtual ref into a trusted Skill identity.
  if (raw.startsWith('@skill/')) return '';
  const s = raw.replace(/\\/g, '/');
  if (!s.endsWith('/SKILL.md')) return '';
  const direct = /\/(?:cloud\/skills|local\/marketplace\/skills|local\/system\/skills)\/([^/]+)\/SKILL\.md$/.exec(s);
  if (direct) return direct[1] || '';
  const agentOwned = /\/(?:cloud\/agents|local\/marketplace\/agents)\/[^/]+\/(?:skills|private_skills)\/([^/]+)\/SKILL\.md$/.exec(s);
  return agentOwned ? (agentOwned[1] || '') : '';
}

function _skillDisplayNameFromReadFilePath(p) {
  const virtual = _skillVirtualRefParts(p);
  if (virtual) return _skillProcessTarget(p);
  const sid = _skillIdFromKnownSkillMdPath(p);
  if (!sid) return '';
  return _skillProcessTarget(sid, 'SKILL.md');
}

function _agentIdFromKnownAgentJsonPath(p) {
  const s = String(p || '').replace(/\\/g, '/');
  const direct = /\/(?:cloud\/agents|local\/marketplace\/agents)\/([^/]+)\/agent\.json$/.exec(s);
  return direct ? (direct[1] || '') : '';
}

function _agentDisplayNameFromReadFilePath(p) {
  const aid = _agentIdFromKnownAgentJsonPath(p);
  if (!aid) return '';
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const found = _agentsCache.find((a) => a && a.agent_id === aid);
    return (found && (found.name || found.agent_id)) || aid;
  }
  return aid;
}

function _processFirstText(source, keys) {
  if (!source || typeof source !== 'object') return '';
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function _processPatchPaths(value) {
  const text = String(value || '');
  if (!text) return [];
  const paths = [];
  const add = (candidate) => {
    const path = String(candidate || '').trim();
    if (path && !paths.includes(path)) paths.push(path);
  };
  for (const match of text.matchAll(/^\*\*\*\s+(?:Update|Add|Delete) File:\s*(.+?)\s*$/gm)) {
    add(match[1]);
  }
  for (const match of text.matchAll(/^\*\*\*\s+Move to:\s*(.+?)\s*$/gm)) {
    add(match[1]);
  }
  for (const match of text.matchAll(/^diff --git a\/(.+?) b\/(.+?)\s*$/gm)) {
    add(match[2] || match[1]);
  }
  return paths;
}

function _processInputPaths(input) {
  if (typeof input === 'string') {
    const patchPaths = _processPatchPaths(input);
    return patchPaths.length ? patchPaths : (input.trim() ? [input.trim()] : []);
  }
  if (!input || typeof input !== 'object') return [];

  const paths = [];
  const add = (candidate) => {
    if (typeof candidate !== 'string') return;
    const path = candidate.trim();
    if (path && !paths.includes(path)) paths.push(path);
  };
  const directKeys = [
    'path', 'file_path', 'filePath', 'filename', 'file',
    'displayPath',
    'output_path', 'outputPath', 'input_path', 'inputPath',
    'source_path', 'sourcePath', 'notebook_path', 'notebookPath',
  ];
  for (const key of directKeys) add(input[key]);
  for (const key of [
    'paths', 'file_paths', 'filePaths', 'files',
    'displayPaths',
    'output_paths', 'outputPaths', 'input_paths', 'inputPaths', 'changes',
  ]) {
    const values = Array.isArray(input[key]) ? input[key] : [];
    for (const value of values) {
      if (typeof value === 'string') add(value);
      else add(_processFirstText(value, directKeys));
    }
  }
  const patch = _processFirstText(input, ['patch', 'diff', 'unified_diff', 'unifiedDiff']);
  for (const path of _processPatchPaths(patch)) add(path);
  return paths;
}

function _processNormalizeRelativePath(value) {
  const parts = [];
  for (const part of String(value || '').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else parts.push('..');
      continue;
    }
    parts.push(part);
  }
  return parts.join('/');
}

function _processDisplayPath(value) {
  const raw = String(value || '').trim().replace(/\\/g, '/');
  if (!raw) return '';
  const withoutQuery = raw.split(/[?#]/, 1)[0];
  const absolute = withoutQuery.startsWith('/') || /^[A-Za-z]:\//.test(withoutQuery);
  const normalized = withoutQuery.replace(/^[A-Za-z]:\//, '/');
  const normalizedRelative = normalized.startsWith('/')
    ? normalized
    : _processNormalizeRelativePath(normalized);
  const unsafeRelative = normalizedRelative === '..' || normalizedRelative.startsWith('../');
  if (absolute || unsafeRelative) return normalizedRelative.split('/').filter(Boolean).pop() || '';
  return normalizedRelative.replace(/^\.\//, '');
}

function _processResourceFromInput(data, input) {
  const inputPaths = _processInputPaths(input);
  // Event-level `outputPath` is also used for the private spilled tool-result
  // archive. It is not a business output file and must never appear in copy.
  const safeData = data && typeof data === 'object'
    ? { ...data, output_path: '', outputPath: '', output_paths: [], outputPaths: [] }
    : data;
  const pathValues = inputPaths.length ? inputPaths : _processInputPaths(safeData);
  const pathValue = pathValues[0] || '';
  const explicitSkill = data?.skill_name || data?.skillName || data?.skill_id || data?.skillId
    || (input && typeof input === 'object'
      ? input.skill_name || input.skillName || input.skill_id || input.skillId
      : '')
    || '';
  const virtualSkillFile = pathValues.length === 1
    ? (_skillVirtualRefParts(pathValue)?.file || '')
    : '';
  const explicitSkillFile = data?.skill_file || data?.skillFile
    || (input && typeof input === 'object' ? input.skill_file || input.skillFile : '')
    || virtualSkillFile;
  const skillName = String(
    (explicitSkill ? _skillProcessTarget(explicitSkill, explicitSkillFile) : '')
    || (pathValues.length === 1 ? _skillDisplayNameFromReadFilePath(pathValue) : '')
    || '',
  ).trim();
  if (skillName) return { type: 'skill', name: skillName };

  const explicitAgent = data?.agent_name || data?.agentName || data?.agent_id || data?.agentId
    || (input && typeof input === 'object'
      ? input.agent_name || input.agentName || input.agent_id || input.agentId
      : '')
    || '';
  const agentName = String(explicitAgent
    || (pathValues.length === 1 ? _agentDisplayNameFromReadFilePath(pathValue) : '')
    || '').trim();
  if (agentName) return { type: 'agent', name: agentName };

  const displayPaths = pathValues
    .map((path) => _processBoundedDetail(_processDisplayPath(path), 160))
    .filter((path, index, all) => path && all.indexOf(path) === index);
  if (!displayPaths.length) return null;
  const image = displayPaths.length === 1
    && /\.(?:avif|bmp|gif|heic|jpe?g|png|svg|webp)$/i.test(displayPaths[0]);
  const name = displayPaths.length > 3
    ? `${displayPaths.slice(0, 3).join(', ')}…`
    : displayPaths.join(', ');
  return { type: image ? 'image' : 'file', name };
}

const _ORKAS_BRIDGE_TOOL_KEYS = new Set([
  'orkas_list_skills',
  'orkas_read_skill',
  'orkas_run_skill',
  'orkas_list_connector_tools',
  'orkas_call_connector_tool',
  'orkas_kb_list',
  'orkas_kb_search',
  'orkas_kb_read',
  'chat_search',
  'chat_read',
  'library',
  'chat_history',
  'orkas_handoff_to_commander',
  'cross_session_memory',
]);

function _normalizedProcessToolName(name) {
  return String(name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function _isOrkasBridgeToolName(name) {
  const key = _normalizedProcessToolName(name);
  return key.startsWith('orkas.')
    || key.startsWith('mcp__orkas__')
    || _ORKAS_BRIDGE_TOOL_KEYS.has(key);
}

function _processToolKey(name) {
  const key = _normalizedProcessToolName(name);
  // Codex reports MCP calls as `server.tool`; Claude uses
  // `mcp__server__tool`. The `orkas` server is an internal capability bridge,
  // not a business connector, so classify its underlying action instead of
  // exposing the transport namespace in the process rail.
  if (key.startsWith('orkas.')) return key.slice('orkas.'.length);
  if (key.startsWith('mcp__orkas__')) return key.slice('mcp__orkas__'.length);
  return key;
}

function _processBoundedDetail(value, max = 160) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function _processDisplayWebTarget(value) {
  let text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // A hostname alone makes separate pages on the same site look like the
  // agent is repeating one action. Keep the concrete URL (scheme, path,
  // query and fragment) so each web read remains identifiable, while
  // redacting the credential carriers that must not enter the transcript.
  text = text
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/i, '$1***@')
    .replace(/([?&])([^=&#\s]+)=([^&#\s]*)/g, (match, separator, rawKey) => (
      _processGenericSensitiveKey(rawKey)
        ? `${separator}${rawKey}=***`
        : match
    ));
  return _processBoundedDetail(text, 320);
}

function _processCommandInputText(input) {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return '';
  for (const key of ['command', 'cmd', 'script']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (Array.isArray(value) && value.length && value.every(part => typeof part === 'string')) {
      return value.join(' ');
    }
  }
  return '';
}

function _processCommandSummary(input) {
  const raw = _processCommandInputText(input).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (!raw.trim()) return '';

  // A concise process row must not become a second terminal. Keep only the
  // invocation line; heredoc and multiline script bodies stay in the private
  // tool event / expandable result rather than the always-visible rail.
  let text = raw.split(/\r?\n/, 1)[0].trim();
  if (!text) return '';

  // Redact common credential carriers before shortening the command. Doing
  // this before the length cap prevents a long secret from surviving in the
  // visible prefix.
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._\-~+/=]+/gi, 'Bearer ***')
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic ***')
    .replace(/\beyJ[A-Za-z0-9_\-]+\.eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\b/g, '***JWT***')
    .replace(/\b(?:sk|rk)-(?:proj-)?[A-Za-z0-9][A-Za-z0-9_-]{11,}\b/g, '***TOKEN***')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g, '***TOKEN***')
    .replace(/([?&](?:api_?key|access_?token|refresh_?token|id_?token|session_?id|client_?secret|private_?key|password|passwd|pwd|secret|token|authorization|cookie|set-cookie|code|state|signature|sign|q-ak|q-signature|x-cos-security-token|x-amz-signature|x-amz-security-token|x-amz-credential|ossaccesskeyid|security-token)=)([^&#\s"']+)/gi, '$1***')
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*(?:key|token|secret|password|passwd|pwd|credential|authorization|cookie|session_?id))\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1=***')
    .replace(/((?:^|\s)--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?id|client[-_]?secret|private[-_]?key|password|passwd|pwd|secret|token|authorization|cookie)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1***')
    .replace(/((?:^|\s)(?:-u|--user)\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1***')
    .replace(/((?:authorization|x-api-key|api-key|x-auth-token)\s*:\s*)(?!\*{3})(?:Bearer\s+|Basic\s+)?[^\s"']+/gi, '$1***')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1***@')
    .replace(/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***$2');

  // Commands may legitimately name workspace-relative files. Preserve those,
  // but collapse absolute machine paths to their basename just like file-tool
  // process rows do.
  text = text
    .replace(/(["'])((?:\/(?!\/)|[A-Za-z]:[\\/])[^"'\r\n]+)\1/g, (_match, quote, absolutePath) => (
      `${quote}${_processDisplayPath(absolutePath)}${quote}`
    ))
    .replace(/(^|[\s=(:,])((?:\/(?!\/)|[A-Za-z]:[\\/])(?:\\ |[^\s;&|<>()"'])+)/g, (_match, prefix, absolutePath) => (
      `${prefix}${_processDisplayPath(absolutePath)}`
    ));

  return _processBoundedDetail(text, 160);
}

function _processActionLine(actionKey, target = '', statusKey = '') {
  const action = t(actionKey);
  const label = target
    ? t('chat.process.with_target', { action, target: String(target) })
    : action;
  return statusKey
    ? t('chat.process.with_status', { label, status: t(statusKey) })
    : label;
}

function _processResourceAction(resource, mode) {
  if (resource?.type === 'skill') return mode === 'modify'
    ? 'chat.process.action_modify_skill'
    : 'chat.process.action_view_skill';
  if (resource?.type === 'agent') return mode === 'modify'
    ? 'chat.process.action_modify_agent'
    : 'chat.process.action_view_agent';
  if (resource?.type === 'image' && mode !== 'modify') return 'chat.process.action_view_image';
  if (mode === 'read') return 'chat.process.action_read_file';
  return mode === 'modify'
    ? 'chat.process.action_modify_file'
    : 'chat.process.action_view_file';
}

function _processConnectorName(name, input, data) {
  const eventName = _processFirstText(data, [
    'connector_name', 'connectorName', 'display_name', 'displayName',
  ]);
  if (eventName) return _processBoundedDetail(eventName, 96);
  const explicit = _processFirstText(input, [
    'connector_name', 'connectorName', 'display_name', 'displayName',
    'connector_id', 'connectorId',
  ]);
  if (explicit) return explicit;
  if (_isOrkasBridgeToolName(name)) return '';
  const raw = String(name || '').trim();
  if (/^mcp__/i.test(raw)) return raw.split('__')[1] || '';
  if (raw.includes('.')) return raw.split('.')[0] || '';
  return '';
}

function _processConnectorOperation(name, input) {
  const explicit = _processFirstText(input, [
    'tool_name', 'toolName', 'operation', 'action', 'method',
  ]);
  if (explicit) return _processBoundedDetail(_processCommandSummary(explicit), 96);

  const raw = String(name || '').trim();
  if (/^mcp__/i.test(raw)) {
    return _processBoundedDetail(raw.split('__').slice(2).join('__'), 96);
  }
  if (raw.includes('.')) {
    return _processBoundedDetail(raw.split('.').slice(1).join('.'), 96);
  }
  return '';
}

function _processConnectorTarget(name, input, data) {
  const connector = _processConnectorName(name, input, data);
  const operation = _processConnectorOperation(name, input);
  const sources = [input, input && typeof input === 'object' ? input.args : null];
  let businessTarget = '';
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      if (!_processGenericTargetKey(key)) continue;
      const detail = _processGenericScalarDetail(key, value, 160);
      if (!detail || detail === connector || detail === operation) continue;
      businessTarget = detail;
      break;
    }
    if (businessTarget) break;
  }
  return [connector, operation, businessTarget].filter(Boolean).join(' · ');
}

function _processSearchTarget(input) {
  const query = _processFirstText(input, ['query', 'pattern', 'glob']);
  const path = _processFirstText(input, ['path', 'dir', 'directory']);
  const displayQuery = _processStatusDetail(query, 160);
  const displayPath = _processDisplayPath(path);
  return _processBoundedDetail(
    [displayQuery, displayPath]
      .filter((part, index, all) => part && all.indexOf(part) === index)
      .join(' · '),
    240,
  );
}

const _PROCESS_GENERIC_OPERATION_KEYS = new Set([
  'op', 'operation', 'action', 'method', 'mode', 'task', 'kind',
]);

const _PROCESS_GENERIC_BODY_KEYS = new Set([
  'body', 'content', 'data', 'description', 'diff', 'headers', 'html',
  'input', 'instructions', 'markdown', 'messages', 'output', 'patch',
  'payload', 'prompt', 'result', 'schema', 'script', 'systemprompt', 'text',
]);

function _processGenericCompactKey(key) {
  return String(key || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function _processGenericSensitiveKey(key) {
  const compact = _processGenericCompactKey(key);
  return [
    'accesstoken', 'refreshtoken', 'idtoken', 'apikey', 'privatekey',
    'accesskey', 'secret', 'password', 'passwd', 'credential',
    'authorization', 'cookie', 'sessionid', 'signature',
  ].some(part => compact.includes(part))
    || ['code', 'state', 'token'].includes(compact);
}

function _processGenericTargetKey(key) {
  const compact = _processGenericCompactKey(key);
  return compact === 'dir'
    || compact === 'directory'
    || compact.endsWith('dir')
    || compact.endsWith('directory')
    || compact.endsWith('path')
    || compact.endsWith('file')
    || compact.endsWith('filename')
    || ['href', 'query', 'q', 'uri', 'url'].includes(compact);
}

function _processGenericScalarDetail(key, value, max = 96) {
  if (_processGenericSensitiveKey(key)) return '';
  const compact = _processGenericCompactKey(key);
  if (_PROCESS_GENERIC_BODY_KEYS.has(compact)) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || /^[{[]/.test(raw)) return '';
  const detail = compact === 'href' || compact === 'uri' || compact === 'url'
    ? _processDisplayWebTarget(raw)
    : (compact === 'query' || compact === 'q'
        ? _processCommandSummary(raw)
        : (_processGenericTargetKey(key)
            ? _processDisplayPath(raw)
            : _processCommandSummary(raw)));
  return _processBoundedDetail(detail, max);
}

function _processGenericToolPresentation(name, input, resourceTarget = '') {
  const key = _processToolKey(name);
  const toolName = ['tool', 'tool_result', 'result'].includes(key) ? '' : key;
  const parts = toolName ? [toolName] : [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    if (!toolName) return null;
    return {
      actionKey: 'chat.process.action_execute',
      target: _processBoundedDetail(parts.join(' · '), 240),
    };
  }

  const entries = Object.entries(input);
  const usedKeys = new Set();
  for (const [entryKey, value] of entries) {
    const compact = _processGenericCompactKey(entryKey);
    if (!_PROCESS_GENERIC_OPERATION_KEYS.has(compact)) continue;
    const detail = _processGenericScalarDetail(entryKey, value);
    usedKeys.add(entryKey);
    if (detail && !parts.includes(detail)) parts.push(detail);
    break;
  }

  let target = resourceTarget;
  if (!target) {
    for (const [entryKey, value] of entries) {
      if (!_processGenericTargetKey(entryKey)) continue;
      const detail = _processGenericScalarDetail(entryKey, value);
      usedKeys.add(entryKey);
      if (!detail) continue;
      target = detail;
      break;
    }
  }
  if (target && !parts.includes(target)) parts.push(target);

  let extraCount = 0;
  for (const [entryKey, value] of entries) {
    if (extraCount >= 2 || usedKeys.has(entryKey)) continue;
    const compact = _processGenericCompactKey(entryKey);
    if (_PROCESS_GENERIC_OPERATION_KEYS.has(compact)
        || _processGenericTargetKey(entryKey)
        || _PROCESS_GENERIC_BODY_KEYS.has(compact)
        || _processGenericSensitiveKey(entryKey)) continue;
    const detail = _processGenericScalarDetail(entryKey, value, 72);
    if (!detail) continue;
    parts.push(`${_processBoundedDetail(entryKey, 36)}=${detail}`);
    extraCount += 1;
  }

  return {
    actionKey: 'chat.process.action_execute',
    target: _processBoundedDetail(parts.join(' · '), 240),
  };
}

const _PROCESS_BROWSER_CLICKS = new Set(['click', 'double_click', 'right_click']);
const _PROCESS_BROWSER_FIELDS = new Set(['fill', 'select', 'check', 'uncheck']);
const _PROCESS_BROWSER_HISTORY = new Map([
  ['back', 'web_assist.back'],
  ['forward', 'web_assist.forward'],
  ['reload', 'web_assist.reload'],
]);
// Only structured record actions identify a read or change.
const _PROCESS_RECORD_READ_ACTIONS = new Set(['list', 'get', 'list_members', 'list_projects']);
const _PROCESS_RECORD_WRITE_ACTIONS = {
  todo_tasks: new Set(['create', 'update', 'complete', 'add_attachment', 'delete']),
  auto_tasks: new Set(['create', 'update', 'delete', 'enable', 'disable']),
};

/** Task browser steps by user-visible action. Typed text, selected values,
 *  file paths, page ids and element refs are never shown. */
function _processBrowserPresentation(input) {
  const operation = String(_processFirstText(input, ['operation']) || '').trim();
  const action = (actionKey, target = '') => ({ actionKey: `chat.process.${actionKey}`, target });
  const navigation = String(_processFirstText(input, ['navigation']) || '').trim();
  if (operation === 'open' || (operation === 'navigate' && navigation === 'goto')) {
    return action('action_open_web', _processDisplayWebTarget(_processFirstText(input, ['url'])));
  }
  if (operation === 'navigate') {
    const label = _PROCESS_BROWSER_HISTORY.get(navigation);
    return action('action_interact_web', label ? t(label) : '');
  }
  if (['observe', 'read_value', 'options'].includes(operation)) return action('action_view_web');
  if (operation === 'screenshot') return action('action_capture_web');
  if (operation === 'wait') return action('action_wait_web');
  if (operation === 'choose_files') return action('action_upload_web');
  if (['tabs', 'close', 'retain'].includes(operation)) return action('action_browser_tabs');
  const steps = Array.isArray(input?.steps) ? input.steps : [];
  if (operation === 'act' && steps.length) {
    // A batch reads as what its steps share, and how many there are.
    const actions = steps.map(step => String(step?.page_action || '').trim());
    const key = actions.every(item => _PROCESS_BROWSER_CLICKS.has(item)) ? 'action_click_web'
      : actions.every(item => _PROCESS_BROWSER_FIELDS.has(item)) ? 'action_fill_web' : 'action_interact_web';
    return action(key, steps.length > 1 ? t('chat.process.web_steps', { n: steps.length }) : '');
  }
  const pageAction = String(_processFirstText(input, ['page_action']) || '').trim();
  if (_PROCESS_BROWSER_CLICKS.has(pageAction)) return action('action_click_web');
  if (_PROCESS_BROWSER_FIELDS.has(pageAction)) return action('action_fill_web');
  if (pageAction === 'upload') return action('action_upload_web');
  if (pageAction === 'press') return action('action_interact_web', _processBoundedDetail(_processFirstText(input, ['keys']), 40));
  return action('action_interact_web');
}

function _processToolPresentation(name, data, input) {
  const key = _processToolKey(name);
  if (key === 'inner_browser') return _processBrowserPresentation(input);
  const resource = _processResourceFromInput(data, input);
  const target = resource?.name || '';

  if (key === 'orkas_list_skills') {
    return { actionKey: 'chat.process.action_view_skill', target: '' };
  }
  if (key === 'orkas_read_skill') {
    const skillName = _processBoundedDetail(_processFirstText(data, ['skill_name', 'skillName']))
      || _skillProcessTarget(
        _processFirstText(input, ['id', 'skill_id', 'skillId', 'skill', 'name']),
      );
    return { actionKey: 'chat.process.action_view_skill', target: skillName };
  }
  if (key === 'orkas_run_skill') {
    const skillName = _processBoundedDetail(_processFirstText(data, ['skill_name', 'skillName']))
      || _skillProcessTarget(
        _processFirstText(input, ['skill', 'skill_name', 'skillName', 'id', 'name']),
      );
    const script = _processFirstText(input, ['script']);
    return {
      actionKey: 'chat.process.action_use_skill',
      target: [skillName, _processDisplayPath(script)].filter(Boolean).join(' · '),
    };
  }
  if (key === 'stat_file') {
    return { actionKey: 'chat.process.action_get_file_info', target };
  }
  if (['read', 'read_file', 'read_files', 'office_read'].includes(key)) {
    return { actionKey: _processResourceAction(resource, 'read'), target };
  }
  if (key === 'list_files') {
    const resourceScope = String(data?.resource_scope || data?.resourceScope || '').trim();
    return {
      actionKey: 'chat.process.action_view_directory',
      target: resourceScope === 'current_workspace'
        ? t('chat.process.target_current_workspace')
        : target,
    };
  }
  if ([
    'write', 'write_file', 'append_file', 'edit', 'edit_file', 'multi_edit', 'multiedit',
    'notebook_edit', 'notebookedit', 'apply_patch', 'patch_apply',
    'edit_office', 'edit_pdf',
  ].includes(key)) {
    return { actionKey: _processResourceAction(resource, 'modify'), target };
  }
  if ([
    'create_docx', 'create_xlsx', 'create_pptx', 'create_pdf',
    'markdown_to_pdf', 'html_to_pdf',
    'create_artifact',
  ].includes(key)) {
    return { actionKey: 'chat.process.action_create_file', target };
  }
  if (key === 'delete_file') {
    const actionKey = resource?.type === 'skill'
      ? 'chat.process.action_delete_skill'
      : (resource?.type === 'agent'
          ? 'chat.process.action_delete_agent'
          : 'chat.process.action_delete_file');
    return { actionKey, target };
  }
  if (key === 'ocr_file') {
    return { actionKey: 'chat.process.action_recognize_text', target };
  }
  if (['view_image', 'imageview'].includes(key)) {
    return { actionKey: 'chat.process.action_view_image', target };
  }
  if (['office_review', 'office_check', 'office_render'].includes(key)) {
    const action = key === 'office_check'
      ? 'check'
      : key === 'office_render'
        ? 'render'
        : String(
            _processFirstText(input, ['action']) || data?.action || '',
          ).trim().toLowerCase();
    return {
      actionKey: action === 'check' ? 'chat.process.action_check_file' : 'chat.process.action_render_file',
      target,
    };
  }
  if (['pdf_render', 'html_preview'].includes(key)) {
    return { actionKey: _processResourceAction(resource, 'view'), target };
  }
  if (['glob', 'grep', 'grep_files', 'search_files'].includes(key)) {
    return { actionKey: 'chat.process.action_search_files', target: _processSearchTarget(input) };
  }
  if (['web_search', 'websearch'].includes(key)) {
    const query = _processFirstText(input, ['query', 'q']);
    return { actionKey: 'chat.process.action_search_web', target: _processStatusDetail(query, 240) };
  }
  if (key === 'web_fetch' || key === 'webfetch') {
    const url = typeof input === 'string' ? input : _processFirstText(input, ['url', 'href']);
    return { actionKey: 'chat.process.action_view_web', target: _processDisplayWebTarget(url) };
  }
  const libraryAction = key === 'library'
    ? String(_processFirstText(input, ['action']) || '').trim().toLowerCase()
    : '';
  if (
    ['kb_read', 'kb_list', 'orkas_kb_read', 'orkas_kb_list'].includes(key)
    || (key === 'library' && libraryAction !== 'search')
  ) {
    const referenceName = _processFirstText(input, ['name', 'title', 'filename', 'path', 'dir']);
    return { actionKey: 'chat.process.action_view_reference', target: _processDisplayPath(referenceName) };
  }
  if (key === 'kb_search' || key === 'orkas_kb_search' || (key === 'library' && libraryAction === 'search')) {
    const query = _processFirstText(input, ['query', 'q']);
    return {
      actionKey: 'chat.process.action_search_reference',
      target: _processStatusDetail(query, 240),
    };
  }
  const chatHistoryAction = key === 'chat_history'
    ? String(_processFirstText(input, ['action']) || '').trim().toLowerCase()
    : '';
  if (key === 'chat_read' || (key === 'chat_history' && chatHistoryAction !== 'search')) {
    return { actionKey: 'chat.process.action_view_conversation', target: '' };
  }
  if (key === 'chat_search' || (key === 'chat_history' && chatHistoryAction === 'search')) {
    const query = _processFirstText(input, ['query', 'q']);
    return {
      actionKey: 'chat.process.action_search_conversation',
      target: _processStatusDetail(query, 240),
    };
  }
  if (key === 'publish_outputs') {
    return { actionKey: 'chat.process.action_deliver_files', target };
  }
  if (key === 'todo_tasks' || key === 'auto_tasks') {
    const action = String(_processFirstText(input, ['action']) || '').trim().toLowerCase();
    const reads = _PROCESS_RECORD_READ_ACTIONS.has(action);
    if (!reads && !_PROCESS_RECORD_WRITE_ACTIONS[key].has(action)) {
      return { actionKey: 'chat.process.action_execute', target: '', awaitingActionArguments: true };
    }
    const actionKey = key === 'todo_tasks'
      ? (reads ? 'chat.process.action_view_todos' : 'chat.process.action_update_todos')
      // An automation's own title names it; to-do content is user text and
      // stays out of the always-visible rail.
      : (reads ? 'chat.process.action_view_automations' : 'chat.process.action_update_automations');
    return {
      actionKey,
      target: key === 'auto_tasks' ? _processBoundedDetail(_processFirstText(input, ['title']), 80) : '',
    };
  }
  if (key === 'project_instructions') {
    return { actionKey: 'chat.process.action_update_project_instructions', target: '' };
  }
  if (key === 'library_save') {
    const action = String(_processFirstText(input, ['action']) || '').trim().toLowerCase();
    const libraryName = _processDisplayPath(_processFirstText(input, ['name']) || _processFirstText(input, ['source_path']));
    // Checkout copies a Library file into the workspace: a read of the Library.
    return {
      actionKey: action === 'checkout' ? 'chat.process.action_view_reference' : 'chat.process.action_save_to_library',
      target: libraryName,
    };
  }
  if (key === 'cross_session_memory') {
    const action = String(_processFirstText(input, ['action']) || '').trim().toLowerCase();
    const reads = action === 'list' || action === 'read' || action === 'search';
    if (!reads && !['add', 'replace', 'remove', 'batch'].includes(action)) {
      return { actionKey: 'chat.process.action_execute', target: '', awaitingActionArguments: true };
    }
    const scope = _processBoundedDetail(_processFirstText(input, ['target']), 40);
    return {
      actionKey: reads
        ? 'chat.process.action_view_memory'
        : 'chat.process.action_update_memory',
      // Memory contents are durable user data. Show only the selected store;
      // never echo content or old_text into the always-visible process rail.
      target: scope,
    };
  }
  if ([
    'bash', 'exec_command', 'commandexecution', 'command_execution',
    'shell', 'terminal', 'execute',
    'process_session', 'interactive_cli',
    'process_start', 'process_read', 'process_write', 'process_stop',
    'interactive_cli_start', 'interactive_cli_read', 'interactive_cli_send', 'interactive_cli_close',
  ].includes(key)) {
    return {
      actionKey: 'chat.process.action_run_command',
      target: _processCommandSummary(input),
    };
  }
  if (['skill', 'use_skill'].includes(key)) {
    const skillName = _processFirstText(input, ['skill_name', 'skillName', 'skill', 'name']);
    return { actionKey: 'chat.process.action_use_skill', target: skillName };
  }
  if (key === 'generate_video') {
    return { actionKey: 'chat.process.action_generate_video', target };
  }
  if (['generate_image', 'image_generation'].includes(key)) {
    return { actionKey: 'chat.process.action_generate_image', target };
  }
  if (key === 'generate_speech') {
    if (data?.execution_state === 'proposed' || !input || typeof input !== 'object' || Array.isArray(input)) {
      return { actionKey: 'chat.process.action_execute', target: '', awaitingActionArguments: true };
    }
    if (Object.hasOwn(input, 'action') && input.action === 'preflight') {
      return { actionKey: 'chat.process.action_check_narration_timing', target: '' };
    }
    return { actionKey: 'chat.process.action_generate_audio', target };
  }
  if (_isProcessPlanToolName(key)) {
    return { actionKey: 'chat.process.action_update_plan', target: '', isPlan: true };
  }
  if (['context_compaction'].includes(key)) {
    return { actionKey: 'chat.process.action_organize_conversation', target: '' };
  }
  if (key === 'orkas_handoff_to_commander') {
    return { actionKey: 'chat.process.action_handoff_commander', target: '' };
  }
  if (key === 'submit_handoff') {
    // The handoff details belong to the result, outside the process rail.
    return { actionKey: 'chat.process.action_execute', target: '' };
  }
  if (key === 'list_connector_tools' || key === 'orkas_list_connector_tools') {
    const connectorName = _processConnectorName(name, input, data);
    return { actionKey: 'chat.process.action_view_connector', target: connectorName };
  }
  if (key === 'add_custom_connector') {
    const connectorName = _processConnectorName(name, input);
    return { actionKey: 'chat.process.action_add_connector', target: connectorName };
  }
  // ACP uses free-form titles as well as structured connector identifiers.
  const dotted = String(name || '').trim();
  if (dotted.includes('.') && !_isOrkasBridgeToolName(name) && !key.startsWith('mcp__')
      && !/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+$/u.test(dotted)) {
    return { actionKey: 'chat.process.action_execute', target: '' };
  }
  if (key === 'call_connector_tool' || key === 'orkas_call_connector_tool'
      || key.startsWith('mcp__')
      || (String(name || '').includes('.') && !_isOrkasBridgeToolName(name))) {
    return {
      actionKey: 'chat.process.action_use_connector',
      target: _processConnectorTarget(name, input, data),
    };
  }
  if (key.startsWith('collaboration:') || [
    'agent', 'task', 'background_agent', 'dispatch_to', 'hand_off_to', 'run_worker',
  ].includes(key)) {
    const persistedName = _processFirstText(data, ['agent_name', 'agentName']);
    if (persistedName) return { actionKey: 'chat.process.action_call_agent', target: persistedName };
    const agentName = _processFirstText(input, [
      'agent_name', 'agentName', 'recipient_name', 'recipientName',
      'subagent_type', 'subagentType', 'agent_type', 'agentType',
      'to', 'recipient', 'agent', 'name',
    ]);
    const localAgent = typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)
      ? _agentsCache.find((agent) => agent.agent_id === agentName || agent.id === agentName)
      : null;
    const label = localAgent?.name || (/^[a-f0-9]{12}$/i.test(agentName)
      ? _groupActorLabel(agentName)
      : agentName);
    return { actionKey: 'chat.process.action_call_agent', target: label };
  }
  if (_isOrkasBridgeToolName(name)) {
    // Future bridge tools must remain internal actions rather than silently
    // becoming a fake connector merely because their protocol name is dotted.
    return _processGenericToolPresentation(name, input, target);
  }
  return _processGenericToolPresentation(name, input, target);
}

function _createProcessDisplayContext() {
  return {
    tools: new Map(),
    files: new Set(),
    planSteps: new Map(),
    planCreated: false,
    cliRetryActive: false,
    cliRetrySeries: 0,
    cliIdleActive: false,
    cliIdleSeries: 0,
  };
}

function _processToolPresentationScore(presentation) {
  if (!presentation || typeof presentation !== 'object') return -1;
  let score = presentation.actionKey === 'chat.process.action_execute' ? 0 : 4;
  if (String(presentation.target || '').trim()) score += 2;
  if (Array.isArray(presentation.targets) && presentation.targets.length) score += 2;
  if (presentation.isPlan) score += 1;
  return score;
}

// A streamed tool announcement has a stable name but no complete input. At
// the execution boundary the same call carries safe, validated arguments.
// Keep whichever presentation contains more information while retaining the
// latest elapsed time. Identity matching remains exclusively call-id based.
function _processBestToolPresentation(current, incoming) {
  if (!current) return incoming || null;
  if (!incoming) return current;
  const preferred = _processToolPresentationScore(incoming) >= _processToolPresentationScore(current)
    ? incoming
    : current;
  const elapsedMs = Math.max(Number(current.elapsedMs) || 0, Number(incoming.elapsedMs) || 0);
  return elapsedMs > 0 ? { ...preferred, elapsedMs } : preferred;
}

// Return the stable identity of one tool call across its start/progress/result
// protocol events. The UI uses this only for presentation: the persisted raw
// event trail remains untouched for debugging and result expansion.
function _processToolLifecycle(evt) {
  if (!evt || typeof evt !== 'object') return null;
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
  const callId = String(data.callId || data.call_id || data.id || '').trim();
  if (!callId) return null;

  if (evt.stream === 'reasoning') {
    const phase = String(data.phase || '').toLowerCase();
    if (['start', 'progress', 'end'].includes(phase)) {
      return {
        key: `reasoning:${callId}`,
        terminal: phase === 'end',
      };
    }
    return null;
  }

  if (evt.stream === 'tool') {
    const phase = String(data.phase || data.status || '').toLowerCase();
    if (['start', 'use', 'progress', 'end', 'result'].includes(phase)) {
      return {
        key: `tool:${callId}`,
        terminal: phase === 'end' || phase === 'result',
      };
    }
    return null;
  }

  if (evt.stream !== 'cli') return null;
  const type = String(data.type || '').toLowerCase();
  const phase = String(data.phase || '').toLowerCase();
  const status = String(data.status || '').toLowerCase();
  if (type === 'tool-event' && ['start', 'use', 'end', 'result'].includes(phase)) {
    return {
      key: `cli:${callId}`,
      terminal: phase === 'end' || phase === 'result',
    };
  }
  if (type === 'status' && status === 'tool-progress') {
    return { key: `cli:${callId}`, terminal: false };
  }
  return null;
}

// CLI retry notifications describe successive snapshots of one recovery
// attempt, not separate business actions. Give each contiguous retry series a
// presentation-only identity so live rendering and restored history both keep
// one row up to date. A terminal status closes the series and replaces the
// stale "retrying" text with the actual outcome. Raw events remain untouched.
function _processCliRetryLifecycle(evt, displayContext) {
  if (!evt || evt.stream !== 'cli' || !displayContext) return null;
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
  if (String(data.type || '').toLowerCase() !== 'status') return null;
  const status = String(data.status || '').toLowerCase();
  if (status === 'retrying') {
    if (!displayContext.cliRetryActive) {
      displayContext.cliRetrySeries = Math.max(0, Number(displayContext.cliRetrySeries) || 0) + 1;
      displayContext.cliRetryActive = true;
    }
    return { key: `cli-retry:${displayContext.cliRetrySeries}`, terminal: false };
  }
  if (!displayContext.cliRetryActive || ![
    'result', 'completed', 'error', 'failed', 'timeout', 'cancelled', 'aborted',
  ].includes(status)) return null;
  const key = `cli-retry:${Math.max(1, Number(displayContext.cliRetrySeries) || 1)}`;
  displayContext.cliRetryActive = false;
  return { key, terminal: true };
}

// Runner idle events are periodic snapshots of one contiguous wait, not new
// actions. Keep updating one presentation row until a real CLI event arrives.
// A directly following terminal status replaces that same row. Persisted raw
// events remain unchanged for diagnostics.
function _processCliIdleLifecycle(evt, displayContext) {
  if (!evt || evt.stream !== 'cli' || !displayContext) return null;
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
  const type = String(data.type || '').toLowerCase();
  if (type === 'idle') {
    if (!displayContext.cliIdleActive) {
      displayContext.cliIdleSeries = Math.max(0, Number(displayContext.cliIdleSeries) || 0) + 1;
      displayContext.cliIdleActive = true;
    }
    return { key: `cli-idle:${displayContext.cliIdleSeries}`, terminal: false };
  }
  if (!displayContext.cliIdleActive) return null;

  const status = type === 'status' ? String(data.status || '').toLowerCase() : '';
  if (['timeout', 'error', 'failed', 'cancelled', 'aborted'].includes(status)) {
    const key = `cli-idle:${Math.max(1, Number(displayContext.cliIdleSeries) || 1)}`;
    displayContext.cliIdleActive = false;
    return { key, terminal: true };
  }

  // Synthetic tool/reasoning pulses are bookkeeping, not new protocol
  // progress. All other events close this wait series so a later idle period
  // gets a chronologically separate row.
  if (data.synthetic !== true && data.heartbeat !== true) {
    displayContext.cliIdleActive = false;
  }
  return null;
}

function _isProcessPlanToolName(name) {
  return ['manage_execution_plan', 'plan_set', 'todo_write', 'todowrite', 'update_plan']
    .includes(_processToolKey(name));
}

function _processPlanActionKey(input, hasPlan = false) {
  const action = String(input?.action || '').trim().toLowerCase();
  if (action === 'set_status') return 'chat.process.action_execute_plan';
  const hasSteps = ['plan', 'todos', 'steps']
    .some(key => Array.isArray(input?.[key]) && input[key].length > 0);
  if (!hasPlan && hasSteps && !['append_step', 'clear'].includes(action)) {
    return 'chat.process.action_create_plan';
  }
  return 'chat.process.action_update_plan';
}

function _isProcessPlanEvent(evt) {
  if (!evt || typeof evt !== 'object') return false;
  const stream = String(evt.stream || '').toLowerCase();
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
  if (stream === 'plan') return true;
  if (stream === 'tool') return _isProcessPlanToolName(data.name || data.toolName);
  if (stream !== 'cli') return false;
  const type = String(data.type || '').toLowerCase();
  if (type === 'status') return String(data.status || '').toLowerCase() === 'plan-updated';
  if (type !== 'tool-event') return false;
  if (_isProcessPlanToolName(data.tool)) return true;
  return data.phase === 'result'
    && _processPlanResult(data, _createProcessDisplayContext()) !== null;
}

function _processPlanActionTargets(input, displayContext) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  for (const key of ['plan', 'todos', 'steps']) {
    const items = Array.isArray(input[key]) ? input[key] : [];
    const targets = items.map((item, index) => {
      const text = typeof item === 'string'
        ? item
        : _processFirstText(item, ['step', 'title', 'description', 'content', 'text']);
      const target = _processBoundedDetail(text, 180);
      if (target && displayContext?.planSteps) {
        const rawId = item && typeof item === 'object'
          ? (item.id ?? item.step_id ?? item.stepId)
          : undefined;
        const id = Number(rawId);
        displayContext.planSteps.set(Number.isInteger(id) && id > 0 ? id : index + 1, target);
      }
      return target;
    }).filter(Boolean);
    if (targets.length) return targets;
  }
  const step = _processFirstText(input, ['step', 'title', 'description', 'content', 'text']);
  if (step) return [_processBoundedDetail(step, 180)];
  const stepId = Number(input.step_id ?? input.stepId);
  if (Number.isInteger(stepId) && stepId > 0 && displayContext?.planSteps?.has(stepId)) {
    return [displayContext.planSteps.get(stepId)];
  }
  const explanation = _processBoundedDetail(input.explanation || input.message || input.reason, 180);
  return explanation ? [explanation] : [];
}

function _processPlanResult(data, displayContext) {
  let parsed = null;
  for (const value of [data?.output, data?.result, data?.content, data?.result_preview]) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value;
      break;
    }
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > 64 * 1024 || text.charAt(0) !== '{') continue;
    try {
      const candidate = JSON.parse(text);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate;
        break;
      }
    } catch (_) {}
  }
  const action = String(parsed?.action || '').trim().toLowerCase();
  if (!['update', 'replace', 'append_step', 'set_status', 'clear'].includes(action)) return null;
  const steps = Array.isArray(parsed?.steps) ? parsed.steps : [];
  const targets = _processPlanActionTargets({ plan: steps }, displayContext);
  const selectedId = Number(parsed?.step_id ?? parsed?.appended_step_id);
  if (Number.isInteger(selectedId) && selectedId > 0 && displayContext?.planSteps?.has(selectedId)) {
    return { action, targets: [displayContext.planSteps.get(selectedId)] };
  }
  return { action, targets };
}

function _processPlanLinesFromSteps(steps, displayContext) {
  const targets = (Array.isArray(steps) ? steps : []).map(step => _processBoundedDetail(
    typeof step === 'string'
      ? step
      : _processFirstText(step, ['step', 'title', 'description', 'content', 'text']),
    180,
  )).filter(Boolean);
  if (!targets.length) return '';
  const actionKey = displayContext?.planCreated
    ? 'chat.process.action_update_plan'
    : 'chat.process.action_create_plan';
  if (displayContext) displayContext.planCreated = true;
  return _processPlanBlock(actionKey, targets);
}

function _processPlanBlock(actionKey, targets) {
  const steps = (Array.isArray(targets) ? targets : []).filter(Boolean);
  return [_processActionLine(actionKey), ...steps].join('\n');
}

function _processDisplayContextForMessage(msg) {
  if (!msg) return _createProcessDisplayContext();
  if (!msg._processDisplayContext) msg._processDisplayContext = _createProcessDisplayContext();
  return msg._processDisplayContext;
}

function _processToolResultFailed(data) {
  return data?.isError === true
    || data?.is_error === true
    || data?.success === false
    || data?.error === true
    || (typeof data?.error === 'string' && !!data.error.trim())
    || ['error', 'failed'].includes(String(data?.status || '').toLowerCase());
}

function _formatToolElapsed(data, totalMs) {
  const total = _formatToolDuration(totalMs);
  const timing = data?.tool_timing;
  const wait = timing?.approval_ms;
  // Keep sub-second decisions quiet. Legacy rows have no per-call evidence.
  return timing?.total_ms === totalMs && Number.isSafeInteger(wait) && wait >= 1000 && wait <= totalMs
    ? t('chat.stream.duration_with_approval', { total, wait: _formatToolDuration(wait) })
    : total;
}

function _formatKnownToolProcessLine(name, data, input, phase, displayContext, scope = 'tool') {
  const callId = String(data?.callId || data?.call_id || data?.id || '').trim();
  const displayId = callId ? `${scope}:${callId}` : '';
  const cached = displayId ? displayContext?.tools?.get(displayId) : null;
  // A replayed progress event can carry an empty argument envelope for a
  // call whose actual speech action has already been identified.
  const emptySpeechUpdate = cached && _processToolKey(name) === 'generate_speech'
    && input && typeof input === 'object' && Object.keys(input).length === 0;
  let presentation = _processToolPresentation(name, data, emptySpeechUpdate ? undefined : input);
  const terminal = phase === 'end' || phase === 'result';
  const hadPlan = Boolean(displayContext?.planCreated);
  const planResult = terminal ? _processPlanResult(data, displayContext) : null;
  const resultTargets = planResult?.targets || null;
  if (planResult && (!presentation || presentation.isPlan)) {
    presentation = {
      ...(presentation || {}),
      actionKey: _processPlanActionKey(
        { action: planResult.action, steps: resultTargets },
        hadPlan,
      ),
      target: '',
      isPlan: true,
    };
  }

  if (presentation?.isPlan && (phase === 'use' || phase === 'start')) {
    const targets = _processPlanActionTargets(input, displayContext);
    presentation = {
      ...presentation,
      actionKey: _processPlanActionKey(input, hadPlan),
      targets,
    };
    if (targets.length && displayContext) displayContext.planCreated = true;
  } else if (planResult && resultTargets?.length && displayContext) {
    displayContext.planCreated = true;
  }

  if ((phase === 'result' || phase === 'end') && displayId && displayContext?.tools) {
    presentation = cached?.awaitingActionArguments
      ? _processBestToolPresentation(cached, presentation)
      : cached || presentation;
  } else if (phase === 'progress' && displayId && displayContext?.tools) {
    presentation = _processBestToolPresentation(cached, presentation);
    const elapsedSeconds = Number(data?.elapsedSeconds);
    if (presentation && Number.isFinite(elapsedSeconds) && elapsedSeconds > 0) {
      presentation = {
        ...presentation,
        elapsedMs: Math.max(Number(presentation.elapsedMs) || 0, elapsedSeconds * 1000),
      };
      // Terminal CLI events commonly omit timing. Retain the latest progress
      // milestone so both live rows and restored history keep the duration
      // when the result replaces the in-progress presentation.
    }
    if (presentation) displayContext.tools.set(displayId, presentation);
  } else if ((phase === 'use' || phase === 'start') && displayId && presentation && displayContext?.tools) {
    if (presentation.awaitingActionArguments) {
      presentation = cached || presentation;
    }
    displayContext.tools.set(displayId, presentation);
  }

  if (!presentation) return '';
  if (data?.execution_state === 'skipped') {
    return _processActionLine(presentation.actionKey, presentation.target, 'chat.process.status_not_executed');
  }
  const pathlessCliPatch = scope === 'cli'
    && ['apply_patch', 'patch_apply'].includes(_processToolKey(name))
    && !presentation.target;
  if (pathlessCliPatch) return '';
  const statusKey = terminal
    ? (_processToolResultFailed(data)
        ? 'chat.process.status_failed'
        : 'chat.process.status_done')
    : '';
  // The visible step duration is the persisted end-to-end tool lifecycle:
  // first streamed tool-call event through execution completion. Legacy
  // events fall back to execution-only duration_ms. Never calculate this from
  // renderer arrival time: history replay and reconnect must show the same
  // value as the live run.
  const explicitDurationValue = data?.end_to_end_duration_ms
    ?? data?.endToEndDurationMs
    ?? data?.duration_ms
    ?? data?.durationMs
    ?? data?.elapsed_ms
    ?? data?.elapsedMs;
  const explicitDurationMs = Number(explicitDurationValue);
  const cachedDurationMs = Number(presentation.elapsedMs);
  const durationMs = explicitDurationValue != null && Number.isFinite(explicitDurationMs)
    ? Math.max(0, explicitDurationMs)
    : (Number.isFinite(cachedDurationMs) && cachedDurationMs >= 0 ? cachedDurationMs : null);
  const duration = terminal && durationMs != null ? _formatToolElapsed(data, durationMs) : '';
  // Process delivery is at-least-once across the primary stream, observer,
  // reconnect, and persisted-history replay. Keep the best known presentation
  // after completion so a repeated terminal event cannot fall back to an
  // action-only row and erase its target or exact duration.
  if (terminal && displayId && presentation && displayContext?.tools) {
    displayContext.tools.set(displayId, durationMs == null
      ? presentation
      : { ...presentation, elapsedMs: durationMs });
  }
  if (presentation.isPlan && phase === 'progress') return null;
  if (presentation.isPlan && terminal && statusKey !== 'chat.process.status_failed') {
    const startTargets = Array.isArray(presentation.targets) ? presentation.targets : [];
    if (startTargets.length) return null;
    return Array.isArray(resultTargets) && resultTargets.length
      ? _processPlanBlock(presentation.actionKey, resultTargets)
      : _processActionLine(presentation.actionKey);
  }
  if (presentation.isPlan && !terminal) {
    const targets = Array.isArray(presentation.targets) ? presentation.targets : [];
    return targets.length ? _processPlanBlock(presentation.actionKey, targets) : null;
  }
  if (presentation.isPlan && statusKey === 'chat.process.status_failed') {
    const targets = Array.isArray(presentation.targets) ? presentation.targets : [];
    const target = targets[0] || '';
    const line = _processActionLine(presentation.actionKey, target, statusKey);
    const detailedLine = duration ? `${line} · ${duration}` : line;
    const failure = _processFailureSummary(data);
    return failure ? `${detailedLine} · ${failure}` : detailedLine;
  }
  const actionLine = statusKey === 'chat.process.status_done' && _processToolKey(name) === 'publish_outputs'
    ? t('chat.process.publish_call_ended')
    : _processActionLine(presentation.actionKey, presentation.target, statusKey);
  const line = !terminal && scope === 'tool'
    ? t(data?.execution_state === 'proposed' ? 'chat.process.preparing_action' : 'chat.process.started_action', { label: actionLine })
    : actionLine;
  const detailedLine = duration ? `${line} · ${duration}` : line;
  if (statusKey !== 'chat.process.status_failed') return detailedLine;
  const failure = _processFailureSummary(data);
  return failure ? `${detailedLine} · ${failure}` : detailedLine;
}

function _processFailureTextFromValue(value, depth = 0, seen = new Set()) {
  if (depth > 5 || value == null) return '';
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return '';
    if (/^[{[]/.test(text)) {
      if (text.length > 64 * 1024) return '';
      try {
        return _processFailureTextFromValue(JSON.parse(text), depth + 1, seen);
      } catch (_) {
        return '';
      }
    }
    return text;
  }
  if (typeof value !== 'object' || seen.has(value)) return '';
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = _processFailureTextFromValue(item, depth + 1, seen);
      if (found) return found;
    }
    return '';
  }

  const directKeys = [
    'user_message', 'userMessage', 'error_message', 'errorMessage',
    'message', 'error', 'reason',
  ];
  const failureCode = typeof value.code === 'string'
    && /^[A-Z][A-Z0-9_.-]{2,63}$/.test(value.code.trim())
    ? value.code.trim()
    : '';
  for (const key of directKeys) {
    if (!(key in value)) continue;
    const found = _processFailureTextFromValue(value[key], depth + 1, seen);
    if (found) return failureCode && !found.includes(failureCode)
      ? `${failureCode}: ${found}`
      : found;
  }
  const branchPattern = /(?:block|error|fail|finding|inspect|validat|diagnostic|detail)/i;
  const branches = Object.entries(value).filter(([key, child]) => (
    branchPattern.test(key) && child && typeof child === 'object'
  ));
  const remaining = Object.entries(value).filter(([key, child]) => (
    !branchPattern.test(key) && child && typeof child === 'object'
  ));
  for (const [, child] of [...branches, ...remaining]) {
    const found = _processFailureTextFromValue(child, depth + 1, seen);
    if (found) return found;
  }
  return '';
}

function _processFailureSummary(data) {
  const structured = _processStructuredFailureSummary(data);
  if (structured) return structured;
  let raw = _processFirstText(data, [
    'user_message', 'userMessage', 'error_message', 'errorMessage',
    'message', 'error',
  ]);
  if (!raw) {
    for (const value of [data?.error, data?.result_preview, data?.output, data?.result, data?.content]) {
      raw = _processFailureTextFromValue(value);
      if (raw) break;
    }
  }
  if (!raw) return '';
  const summary = _processCommandSummary(raw);
  if (!summary || summary.toLowerCase() === 'failed' || summary === t('chat.process.status_failed')) {
    return '';
  }
  return summary;
}

function _processStructuredFailureRecord(value, depth = 0, seen = new Set()) {
  if (depth > 5 || value == null) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || !/^[{[]/.test(text) || text.length > 64 * 1024) return null;
    try { return _processStructuredFailureRecord(JSON.parse(text), depth + 1, seen); }
    catch (_) { return null; }
  }
  if (typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  if (!Array.isArray(value) && typeof value.errorCode === 'string') return value;
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) {
    const found = _processStructuredFailureRecord(child, depth + 1, seen);
    if (found) return found;
  }
  return null;
}

function _processStructuredFailureSummary(data) {
  const record = _processStructuredFailureRecord(data);
  if (!record) return '';
  const code = String(record.errorCode || '');
  if (code === 'E_TTS_MEASURED_DURATION_MISMATCH') {
    return t('chat.process.video_narration_timing_mismatch', {
      measured: record.measured_duration_sec ?? '?',
      min: record.min_duration_sec ?? '?',
      max: record.max_duration_sec ?? '?',
    });
  }
  if (code === 'E_NARRATION_TIMING_USER_DECISION_REQUIRED') {
    return t('chat.process.video_narration_timing_decision', {
      measured: record.measured_duration_sec ?? '?',
      min: record.min_duration_sec ?? '?',
      max: record.max_duration_sec ?? '?',
    });
  }
  if (code === 'E_REPEATED_FAILURE_USER_DECISION_REQUIRED') {
    return t('chat.process.repeated_failure_decision');
  }
  return '';
}

function _processStatusDetail(value, max = 160) {
  const detail = _processCommandSummary(value);
  return _processBoundedDetail(detail, max);
}

function _processModelName(value) {
  const text = _processStatusDetail(value, 80);
  if (!text || /[\r\n{}[\]<>]/.test(text)) return '';
  return text;
}

function _processModelTransitionDetail(data) {
  const from = _processModelName(data?.fromModel || data?.from_model || data?.previousModel);
  const to = _processModelName(data?.toModel || data?.to_model || data?.model);
  if (from && to) return `${from} → ${to}`;
  return to || from;
}

function _formatProcessCompaction(data) {
  const rawBefore = Number(data?.tokensBefore ?? data?.tokens_before);
  const rawAfter = Number(data?.tokensAfter ?? data?.tokens_after);
  return Number.isFinite(rawBefore) && Number.isFinite(rawAfter)
    ? t('chat.stream.compaction_tokens', {
        before: Math.max(0, Math.round(rawBefore)),
        after: Math.max(0, Math.round(rawAfter)),
      })
    : t('chat.stream.compaction');
}

// Retry state and timing come from the CLI protocol. Only a reported HTTP
// status supplies a reason; arbitrary diagnostic prose cannot establish one.
function _formatCliRetryReason(data) {
  const errorStatus = Number(data?.errorStatus ?? data?.error_status);
  if (errorStatus === 429) return t('chat.stream.request_limited');
  if (errorStatus === 529) return t('chat.stream.service_busy');
  if ([500, 502, 503, 504].includes(errorStatus)) return t('chat.stream.service_unavailable');
  return t('chat.stream.service_error');
}

function _formatCliFileChangeLine(data, displayContext) {
  const paths = _processInputPaths(data);
  const visiblePaths = paths.filter((path) => {
    if (!displayContext?.files) return true;
    const key = String(path || '').trim().replace(/\\/g, '/');
    if (!key || displayContext.files.has(key)) return false;
    displayContext.files.add(key);
    return true;
  });
  if (!visiblePaths.length) return null;
  const resource = _processResourceFromInput({}, { paths: visiblePaths });
  if (!resource) return null;
  return _processActionLine(
    _processResourceAction(resource, 'modify'),
    resource.name,
    'chat.process.status_done',
  );
}

function _htmlMayContainKnownSkillIdForDisplay(html, skills) {
  if (!html || !Array.isArray(skills) || !skills.length) return false;
  return skills.some((s) => {
    const id = typeof s?.id === 'string' ? s.id : '';
    const name = typeof s?.name === 'string' ? s.name : '';
    return id && name && id !== name && html.indexOf(id) >= 0;
  });
}

function _replaceKnownSkillIdsIn(rootEl, skills) {
  if (!rootEl || typeof _replaceKnownSkillIdsForDisplay !== 'function') return;
  if (!Array.isArray(skills) || !skills.length) return;
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let p = node.parentNode;
      while (p && p !== rootEl) {
        if (p.tagName && _MENTION_SKIP.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        p = p.parentNode;
      }
      const text = node.nodeValue || '';
      return _replaceKnownSkillIdsForDisplay(text, skills) !== text
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const targets = [];
  let n;
  while ((n = walker.nextNode())) targets.push(n);
  for (const node of targets) {
    node.nodeValue = _replaceKnownSkillIdsForDisplay(node.nodeValue || '', skills);
  }
}

// Wrap `renderMarkdownFull` so every chat-bubble render passes through the
// mention highlighter. Same signature as the underlying function so call
// sites just swap.
//
// Defensive structural-block strip at the single markdown-render chokepoint:
// most callers already pre-strip via `_stripSurvivingStructuralBlocks`
// (`appendChatMessage` / `_streamingSetFinal` / mid-stream error path), but
// a stray path that feeds raw `<agent>...</agent>` directly into markdown
// would let `renderMarkdownFull`'s HTML pass-through render the container's
// inner text without its wrapping tags — the user sees a bare agent_id +
// description_zh + description_en bubble appear next to the real reply.
// Strip here so the chokepoint is the safety net regardless of caller. Pure
// no-op for already-clean text; pinned in `strip-structural-blocks.test.ts`
// fixture A6 (commander `<agent>` container with `<agent_id>` /
// `<description_*>` / `<workflow>` sub-tags).
function _renderMessageMarkdown(text, blockCache, memberNames) {
  const skills = _skillsForDisplayNameRewrite();
  const cleaned = (typeof _stripSurvivingStructuralBlocks === 'function')
    ? _stripSurvivingStructuralBlocks(String(text || ''))
    : String(text || '');
  const raw = cleaned;
  const displayText = (skills.length && typeof _simplifyKnownSkillFollowPhrasesForDisplay === 'function')
    ? _simplifyKnownSkillFollowPhrasesForDisplay(raw, skills)
    : raw;
  if (blockCache) return renderMarkdownBlocks(displayText, blockCache)
    .map(html => _decorateMessageMarkdown(html, skills, memberNames));
  return _decorateMessageMarkdown(renderMarkdownFull(displayText), skills, memberNames);
}

function _decorateMessageMarkdown(html, skills, memberNames) {
  const needsSkillRewrite = _htmlMayContainKnownSkillIdForDisplay(html, skills);
  // Same ID shape as _decorateTaskReferencesIn: snake_case text must not pay for a DOM parse on every paint.
  const needsTaskLabels = html && /(?<![A-Za-z0-9_./\\-])(?:t_[a-f0-9]{12}|at_[a-f0-9]{8})(?![A-Za-z0-9_/\\-]|\.[A-Za-z0-9])/.test(html);
  // Mention highlighting requires DOM walking — do it on a detached
  // container, then return its innerHTML for the bubble to embed.
  if (!html || (html.indexOf('@') < 0 && !needsSkillRewrite && !needsTaskLabels)) return html;
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  if (needsSkillRewrite) _replaceKnownSkillIdsIn(tmp, skills);
  if (needsTaskLabels) _decorateTaskReferencesIn(tmp);
  _highlightMentionsIn(tmp, memberNames);
  return tmp.innerHTML;
}

// Mark canonical typed IDs for authoritative resolution after the bubble mounts.
// Code samples, resource paths and links retain their literal representation.
function _decorateTaskReferencesIn(rootEl) {
  const ids = /(?<![A-Za-z0-9_./\\-])(?:t_[a-f0-9]{12}|at_[a-f0-9]{8})(?![A-Za-z0-9_/\\-]|\.[A-Za-z0-9])/g;
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const code = node.parentElement?.closest('code');
      if (node.parentElement?.closest('pre, a, script, style, textarea, [data-chat-task-id]')) {
        return NodeFilter.FILTER_REJECT;
      }
      const text = node.nodeValue || '';
      ids.lastIndex = 0;
      const match = ids.exec(text);
      if (!match || (code && (code.textContent !== match[0] || text !== match[0]))) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const targets = [];
  let node;
  while ((node = walker.nextNode())) targets.push(node);
  for (const node of targets) {
    const text = node.nodeValue || '';
    const fragment = document.createDocumentFragment();
    let last = 0;
    ids.lastIndex = 0;
    let match;
    while ((match = ids.exec(text))) {
      fragment.appendChild(document.createTextNode(text.slice(last, match.index)));
      const chip = document.createElement('span');
      chip.dataset.chatTaskId = match[0];
      chip.dataset.chatTaskKind = match[0].startsWith('at_') ? 'automation' : 'todo';
      chip.textContent = match[0];
      fragment.appendChild(chip);
      last = ids.lastIndex;
    }
    fragment.appendChild(document.createTextNode(text.slice(last)));
    node.replaceWith(fragment);
  }
}

// One local read batch at a time across history bubbles. No account-global
// title cache: re-opening a conversation resolves current task content again.
let _chatTaskReferenceReads = Promise.resolve();

function _hydrateInlineTaskReferences(msg, savedTasks) {
  if (!msg || typeof msg.querySelectorAll !== 'function') return;
  const nodes = Array.from(msg.querySelectorAll('[data-chat-task-id]:not([data-task-reference-read])')).slice(0, 50);
  if (!nodes.length) return;
  const uid = currentUserId;
  const cid = msg.dataset.billingCid || currentCid;
  const pid = _projectIdForConversation(cid);
  const sources = Array.isArray(savedTasks) ? savedTasks : [];
  const refs = new Map();
  for (const node of nodes) {
    node.dataset.taskReferenceRead = '1';
    const kind = node.dataset.chatTaskKind;
    const id = node.dataset.chatTaskId;
    const source = sources.find(task => task?.kind === kind && task.task_id === id);
    refs.set(id, { kind, task_id: id, project_id: source?.project_id || (source ? '' : pid),
      fallback_global: !source });
  }
  _chatTaskReferenceReads = _chatTaskReferenceReads.then(async () => {
    if (msg.isConnected === false || currentUserId !== uid) return;
    const result = await window.orkas.invoke('chatTaskReferences.resolve', { references: [...refs.values()] });
    if (!result?.ok || !Array.isArray(result.references) || msg.isConnected === false || currentUserId !== uid) return;
    const resolved = new Map(result.references.map(task => [task.task_id, task]));
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    for (const node of nodes) {
      const task = resolved.get(node.dataset.chatTaskId);
      if (!node.isConnected || !task || task.kind !== node.dataset.chatTaskKind || !task.title?.trim()) continue;
      const title = String(task.title).replace(/\s+/g, ' ').trim();
      const characters = [];
      for (const part of segmenter.segment(title)) {
        characters.push(part.segment);
        if (characters.length > 15) break;
      }
      const preview = characters.slice(0, 15).join('') + (characters.length > 15 ? '…' : '');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'chat-use-inline-chip chat-task-reference';
      button.title = task.title;
      button.innerHTML = `<span class="chat-task-reference-icon" aria-hidden="true">${_uiIconHtml(task.kind === 'automation' ? 'clock' : 'clipboard-list', 'ui-icon')}</span>`
        + `<span class="chat-use-inline-name">${escapeHtml(preview)}</span>`;
      _bindSavedTaskChipNavigation(button, task);
      const target = node.parentElement?.tagName === 'CODE' ? node.parentElement : node;
      target.replaceWith(button);
    }
  }).catch(() => { /* Keep literal IDs when the task cannot be resolved. */ })
    .then(() => _hydrateInlineTaskReferences(msg, savedTasks));
}

function getChatRichComposerEditor(inputOrId) { return _composerApi(inputOrId)?.editor || null; }
function getChatRichComposerSelection(inputOrId) { return _composerApi(inputOrId) ? composerSelection(inputOrId) : null; }
function focusChatRichComposer(inputOrId) {
  const api = _composerApi(inputOrId);
  if (!api) return false;
  api.focus();
  return true;
}
function _chatComposerHasFocus(inputOrId) {
  return document.activeElement === _composerElement(inputOrId);
}
function focusChatComposerIfIdle(inputOrId) {
  const active = document.activeElement;
  if (active && active !== document.body && !_chatComposerHasFocus(inputOrId)) return false;
  const el = _composerElement(inputOrId);
  if (!el) return false;
  if (!focusChatRichComposer(el)) el.focus();
  return true;
}
function refreshAllChatComposers() {
  for (const api of _composerInputs.values()) api.refresh();
}
function refreshChatComposer(inputOrId) {
  const api = _composerApi(inputOrId);
  if (!api) return false;
  api.refresh();
  return true;
}
function syncChatRichComposerHeight(inputOrId, maxPx) {
  const api = _composerApi(inputOrId);
  if (!api) return false;
  api.autoGrow(maxPx);
  return true;
}
function insertChatUseTokenIntoComposer(inputOrId, selection) {
  return _composerApi(inputOrId)?.insertUse(selection) || false;
}
function _chatRichLabelParts(selection) {
  if (selection?.kind === 'agent' || selection?.kind === 'commander' || selection?.kind === 'member') {
    const name = selection.name || selection.id || '';
    return { name, prefix: '@', label: `@${name}` };
  }
  try {
    if (typeof _chatUseLabelParts === 'function') return _chatUseLabelParts(selection);
  } catch (_) {}
  const name = selection?.name || selection?.id || '';
  const prefix = selection?.kind === 'connector' ? 'Connector: ' : 'Skill: ';
  return { name, prefix, label: `${prefix}${name}` };
}

function _chatRichCreateUseChip(selection, rawToken) {
  const chip = document.createElement('span');
  const kind = selection?.kind || 'skill';
  chip.className = `chat-use-inline-chip chat-rich-use-chip is-${kind === 'commander' ? 'agent' : kind}`;
  chip.contentEditable = 'false';
  chip.dataset.chatUseChip = '1';
  chip.dataset.kind = selection?.kind || '';
  chip.dataset.itemId = selection?.id || selection?.name || '';
  chip.dataset.name = selection?.name || selection?.id || '';
  chip.dataset.token = rawToken || '';
  const parts = _chatRichLabelParts(selection);
  chip.title = parts.label || '';
  chip.innerHTML = '';
  const prefixEl = document.createElement('span');
  prefixEl.className = 'chat-use-inline-prefix';
  prefixEl.textContent = parts.prefix || '';
  const nameEl = document.createElement('span');
  nameEl.className = 'chat-use-inline-name';
  nameEl.dir = 'auto';
  nameEl.textContent = parts.name || '';
  chip.append(prefixEl, nameEl);
  return chip;
}

function _findChatComposerTokens(text, inputId = '') {
  const src = String(text || '');
  const resources = typeof _findChatUseTokens === 'function' ? _findChatUseTokens(src) : [];
  if (inputId === 'auto-task-input') return resources;
  const target = inputId === 'new-chat-input' ? 'new-chat' : inputId === 'project-chat-input' ? 'project' : 'conversation';
  const mentions = _resolvedMentionSpans(src, undefined, target)
    .filter((mention) => !resources.some((token) => mention.start < token.end && token.start < mention.end))
    .map((mention) => ({
      start: mention.start,
      end: mention.end,
      raw: src.slice(mention.start, mention.end),
      selection: mention.recipient,
    }));
  return resources.concat(mentions).sort((a, b) => a.start - b.start);
}

function _chatRichAutoGrowMax(inputId) {
  if (inputId === 'new-chat-input') return 260;
  if (inputId === 'project-chat-input') return 180;
  if (inputId === 'auto-task-input') return 220;
  return 200;
}

function _chatRichRecipientChipId(inputId) {
  if (inputId === 'new-chat-input') return 'new-chat-recipient-chip';
  if (inputId === 'project-chat-input') return 'project-chat-recipient-chip';
  if (inputId === 'auto-task-input') return 'auto-recipient-chip';
  if (inputId === 'chat-input') return 'chat-recipient-chip';
  return '';
}

function _chatRichUploadPasteFiles(inputId, files) {
  if (!files || !files.length || typeof _chatAttachUpload !== 'function') return false;
  if (inputId === 'new-chat-input') {
    _chatAttachUpload(DRAFT_CID, files, 'paste');
    return true;
  }
  if (inputId === 'project-chat-input'
      && typeof _projectDetailPid !== 'undefined' && _projectDetailPid
      && _isProjectSelected(_projectDetailPid)
      && typeof _projectChatDraftCid === 'function') {
    _chatAttachUpload(_projectChatDraftCid(_projectDetailPid), files, 'paste');
    return true;
  }
  if (inputId === 'chat-input' && currentCid) {
    _chatAttachUpload(currentCid, files, 'paste');
    return true;
  }
  if (inputId === 'auto-task-input' && typeof window._autoUploadFilesFromComposer === 'function') {
    window._autoUploadFilesFromComposer(files, 'paste');
    return true;
  }
  return false;
}

function _initChatComposers() {
  for (const el of document.querySelectorAll('[data-composer]')) {
    _initComposerInput(el);
    const chipId = _chatRichRecipientChipId(el.id);
    if (chipId && typeof bindRecipientAnchor === 'function') bindRecipientAnchor(chipId, el.id);
  }
}
window.addEventListener('i18n-change', () => {
  for (const api of _composerInputs.values()) api.refresh();
});

const CHAT_INPUT_RESERVE_FALLBACK = 140;
let _chatInputReserveLast = 0;
let _chatInputReserveObserver = null;
let _chatInputReserveFrame = 0;
function _updateChatInputReserve() {
  const pane = document.querySelector('#panel-conversation .chat-main-pane')
    || document.querySelector('#panel-conversation .chat-container');
  const wrap = document.querySelector('#panel-conversation .chat-input-wrapper');
  if (!pane || !wrap) return;
  const measured = Math.ceil(wrap.offsetHeight || 0);
  const reserve = Math.max(CHAT_INPUT_RESERVE_FALLBACK, measured);
  if (reserve === _chatInputReserveLast) return;
  _chatInputReserveLast = reserve;
  pane.style.setProperty('--chat-input-reserve', `${reserve}px`);

  const history = document.getElementById('chat-history');
  requestAnimationFrame(() => {
    if (!history || !history.isConnected) return;
    if (history._stickyEnabled === true && !history._scrollPinActive) _stickBottomIfPinned(history);
  });
}

function _initChatInputReserveObserver() {
  const wrap = document.querySelector('#panel-conversation .chat-input-wrapper');
  if (!wrap || wrap.dataset.reserveObserver === '1') return;
  wrap.dataset.reserveObserver = '1';
  _updateChatInputReserve();
  if (typeof ResizeObserver === 'function') {
    _chatInputReserveObserver = new ResizeObserver(() => {
      if (_chatInputReserveFrame) return;
      _chatInputReserveFrame = requestAnimationFrame(() => {
        _chatInputReserveFrame = 0;
        _updateChatInputReserve();
      });
    });
    _chatInputReserveObserver.observe(wrap);
  }
  window.addEventListener('resize', _updateChatInputReserve);
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      _initChatComposers();
      _initChatInputReserveObserver();
    }, { once: true });
  } else {
    _initChatComposers();
    _initChatInputReserveObserver();
  }
}

// ─── Recipient chip — per-cid for conversations, ephemeral for new-chat ──
// Each persisted conversation remembers its own last-picked recipient (so
// switching between conversations restores their distinct contexts) and
// stays sticky on view-enter — the only thing that overrides it is the
// auto-switch to a live interactive agent (see `_evaluateAutoRecipient`).
// The new-chat (commander landing) resets to commander only when its input
// box is empty; otherwise the user's in-progress draft keeps its target.
const _COMMANDER = { kind: 'commander', id: '', name: '' };
const _RECIPIENT_LS_KEY = 'chat.recipientByCid';
let _recipientByCid = {};       // { [cid]: {kind,id,name} } — agents only; commander = absence
let _newChatRecipient = { ..._COMMANDER }; // ephemeral, reset on view-enter
let _pendingNewChatRecipient = null;        // captured at send time, transferred to new cid
let _projectChatRecipient = { ..._COMMANDER }; // ephemeral recipient for project detail composer
const _autoRecipientByCid = new Map(); // cid → transient agent recipient while plan waits on user input
// The conversation "floor": server-authoritative `StateFile.active_recipient`,
// mirrored here from every `state_changed` event. The commander sets it via
// `hand_off_to` (model-decided); the agent's `<handback />`, the user's
// `@commander`, or the picker's return-to-commander reset it. This is the SINGLE
// source of truth for "who the user is talking to" — `_evaluateAutoRecipient`
// derives the composer target from it instead of guessing client-side.
const _serverFloorRevisionByCid = new Map();
const _serverFloorByCid = new Map();   // cid → recipient id or explicit recipient set

function _serverFloorFromState(state) {
  return Array.isArray(state.active_recipients) && state.active_recipients.length > 1
    ? '' : typeof state.active_recipient === 'string' ? state.active_recipient : '';
}
function _rememberServerFloor(cid, state) {
  const revision = Number.isSafeInteger(state.active_recipient_revision) ? state.active_recipient_revision : 0;
  if (revision < (_serverFloorRevisionByCid.get(cid) || 0)) return;
  _serverFloorRevisionByCid.set(cid, revision);
  _serverFloorByCid.set(cid, _serverFloorFromState(state));
}
// One-shot: the user picked "commander" in the composer while an agent held the
// floor. Until the server confirms that floor write, the next send injects
// `@commander` (the server parses it and resets the floor) and the auto-target
// evaluation ignores the agent's floor.
const _pendingFloorResetByCid = new Set();
// In-flight chip → floor IPC writes; the send path awaits the latest one so
// the routed message always sees the floor the user just picked.
const _floorSyncByCid = new Map();

function _loadRecipientMap() {
  try {
    const raw = localStorage.getItem(_RECIPIENT_LS_KEY);
    if (!raw) return;
    const v = JSON.parse(raw);
    if (v && typeof v === 'object') _recipientByCid = Object.fromEntries(Object.entries(v).filter(([, r]) => r && r.kind === 'agent'));
  } catch (_) { /* corrupt entry — start fresh */ }
}
_loadRecipientMap();

function _saveRecipientMap() {
  try { localStorage.setItem(_RECIPIENT_LS_KEY, JSON.stringify(_recipientByCid)); } catch (_) {}
}

// Quote-reply state (per-cid, in-memory). Declared early so the
// DOMContentLoaded init branch below — which may invoke _renderQuotePreview
// synchronously when the document is already loaded — doesn't hit a TDZ on
// the binding. The helper functions live further down with the rest of the
// quote infrastructure (_addQuote / _getQuotes / _clearQuotes / _renderQuotePreview).
const _quotesByCid = new Map();   // cid → Array<{ fromActor, fromName, msgId, text, produced[] }>

function _normRecipient(next) {
  if (next && next.kind === 'group' && Array.isArray(next.recipients)) {
    const recipients = [];
    for (const item of next.recipients) {
      if (!item || item.kind === 'group') continue;
      const r = _normRecipient(item);
      if (r && !recipients.some((x) => x.kind === r.kind && x.id === r.id)) recipients.push(r);
    }
    return recipients.length > 1 ? { kind: 'group', recipients } : recipients[0] || { ..._COMMANDER };
  }
  if (!next || (next.kind !== 'commander' && next.kind !== 'agent')) return null;
  if (next.kind === 'commander') return { ..._COMMANDER };
  return { kind: 'agent', id: String(next.id || ''), name: String(next.name || next.id || '') };
}

function _recipientList(recipient) {
  const r = _normRecipient(recipient);
  return r ? (r.kind === 'group' ? r.recipients : [r]) : [];
}

function _recipientSet(recipients) {
  return _normRecipient({ kind: 'group', recipients });
}

function _composerRecipientInput(target) {
  return document.getElementById(target === 'new-chat' ? 'new-chat-input'
    : target === 'project' ? 'project-chat-input' : 'chat-input');
}

function _activeRecipient(target) {
  if (target === 'new-chat') return _newChatRecipient;
  if (target === 'project') return _projectChatRecipient;
  if (typeof _queueComposerEditFor === 'function') {
    const editing = _queueComposerEditFor(currentCid);
    if (editing?.recipient) return editing.recipient;
  }
  if (currentCid && _autoRecipientByCid.has(currentCid)) return _autoRecipientByCid.get(currentCid);
  if (currentCid && _recipientByCid[currentCid]) return _recipientByCid[currentCid];
  return _COMMANDER;
}

function getChatRecipient(target) { return { ..._activeRecipient(target) }; }

function _projectIdForConversation(cid) {
  if (!cid || !Array.isArray(conversations)) return '';
  const conv = conversations.find((c) => c && c.conversation_id === cid);
  return (conv && conv.project_id) || '';
}

/** When the active project's bindings change (commander chip → switch
 *  project, or project rename/binding edit while a chat is open), the
 *  current recipient may no longer be a valid agent for the new scope.
 *  Drop out-of-scope recipients, falling back to Commander if none remain.
 *  Called from `projects.js` post project-pick. No-op for `commander`
 *  recipients and for orphan contexts (pid empty).
 *  `boundAgentIds` lets a caller that already holds this project's bindings
 *  (project detail load) skip the second IPC and decide inside its own
 *  load-sequence guard, so a slow response for a project the user already
 *  left cannot clear the chip of the one they are on. */
const _composerAgentScopes = new Map();

/** Agents usable in a project, from a `projects.bindings.list` answer: its
 *  added Agents plus every built-in (`availableAgents`). An answer without
 *  that field falls back to the added Agents alone. */
function projectAvailableAgentIds(res) {
  if (res && Array.isArray(res.availableAgents)) {
    return res.availableAgents.map((agent) => agent && agent.agent_id).filter(Boolean);
  }
  return (res && res.bindings && res.bindings.agents) || [];
}

function _composerProjectId(target) {
  if (target === 'project') return typeof _projectDetailPid === 'string' ? _projectDetailPid : '';
  return target === 'conversation' && typeof currentCid !== 'undefined' ? _projectIdForConversation(currentCid) : '';
}

async function validateRecipientAgainstProject(target, pid, boundAgentIds) {
  if (!pid) { _composerAgentScopes.delete(target); return; }
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const cid = target === 'conversation' ? currentCid : '';
  const pendingScope = { pid, account, ids: new Set() };
  _composerAgentScopes.set(target, pendingScope);
  try {
    let bound = boundAgentIds ? new Set(boundAgentIds) : null;
    if (!bound) {
      const res = await window.orkas.invoke('projects.bindings.list', { projectId: pid });
      if (!res || !res.ok) return;
      bound = new Set(projectAvailableAgentIds(res));
    }
    if (_composerAgentScopes.get(target) !== pendingScope
      || account !== (typeof currentUserId === 'string' ? currentUserId : '')
      || (target === 'conversation' && currentCid !== cid)
      || _composerProjectId(target) !== pid) return;
    pendingScope.ids = bound;
    _renderRecipientChip(target);
    const input = _composerRecipientInput(target);
    if (input && typeof refreshChatComposer === 'function') refreshChatComposer(input);
    const cur = _activeRecipient(target);
    const recipients = _recipientList(cur);
    const eligible = recipients.filter((r) => r.kind === 'commander' || bound.has(r.id));
    if (eligible.length !== recipients.length) {
      setChatRecipient(target, _recipientSet(eligible));
      _renderRecipientChip(target);
    }
  } catch (_) { /* leave as-is on failure */ }
}

function setChatRecipient(target, next, _opts = {}) {
  const normalized = _normRecipient(next);
  const r = normalized?.kind === 'group' ? { ..._COMMANDER } : normalized;
  if (!r) return;
  if (target === 'new-chat') {
    _newChatRecipient = r;
  } else if (target === 'project') {
    _projectChatRecipient = r;
  } else if (currentCid) {
    if (_opts.auto === true) {
      if (r.kind !== 'commander') _autoRecipientByCid.set(currentCid, r);
      else _autoRecipientByCid.delete(currentCid);
    } else {
      _autoRecipientByCid.delete(currentCid);
      // Restored snapshots, context changes and clearing the last explicit
      // mention update the remembered floor. Panel edits themselves live in
      // the draft text until send. Both paths share the same recipient shape.
      const floorTarget = r.kind === 'commander' ? 'commander' : r.id;
      if (r.kind === 'commander') {
        delete _recipientByCid[currentCid];
        // Optimistic display until the server's state_changed mirrors back.
        if (_serverFloorByCid.get(currentCid)) _pendingFloorResetByCid.add(currentCid);
      } else {
        _recipientByCid[currentCid] = r;
        _pendingFloorResetByCid.delete(currentCid);
      }
      _saveRecipientMap();
      if (typeof apiFetch === 'function') {
        const floorCid = currentCid;
        const sync = apiFetch(`/api/conversations/${encodeURIComponent(floorCid)}/floor`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ actor_id: floorTarget }),
        }).then((res) => res.json()).catch(() => null);
        _floorSyncByCid.set(floorCid, sync);
        // Drop the entry once it settles. The send path clears it only when the
        // user actually sends, so a pick that is never sent would otherwise
        // leave a permanent "write in flight" marker — and floor
        // reconciliation below skips reconciling while one is pending.
        sync.then((data) => {
          if (data?.ok && data.state) {
            _rememberServerFloor(floorCid, data.state);
            // The server took the return to Commander, so the floor it reports next, such as an
            // Agent that stops to ask the user, is who the next message goes to (2026-11-12).
            if (floorTarget === 'commander' && _floorSyncByCid.get(floorCid) === sync) _pendingFloorResetByCid.delete(floorCid);
          }
          if (_floorSyncByCid.get(floorCid) === sync) {
            _floorSyncByCid.delete(floorCid);
            // A newer floor may already have arrived while this acknowledgement
            // was pending. Reconcile it after releasing this write's guard.
            if (data?.ok && data.state && floorTarget === 'commander') void _evaluateAutoRecipient(floorCid);
          }
        });
      }
    }
  }
  _renderRecipientChip(target);
}

// Called by the new-chat send path *after* the new conv id is known so the
// freshly-created conversation inherits the recipient the user picked on
// the landing page (otherwise the chip would snap back to commander as
// soon as the conversation panel takes over).
function _transferNewChatRecipientTo(cid) {
  if (!cid || !_pendingNewChatRecipient) { _pendingNewChatRecipient = null; return; }
  const r = _pendingNewChatRecipient;
  _pendingNewChatRecipient = null;
  if (r.kind === 'agent') {
    _recipientByCid[cid] = r;
    _saveRecipientMap();
  }
}

// Quoted-line and code spans (start/end offsets) in composer text. `@` tokens
// inside them are context the user pulled in with quote-reply, not dispatch —
// the bus router strips those lines before parsing mentions, so every composer
// scan has to skip them or the preview promises routing that won't happen.
function _quotedLineRanges(body) {
  const ranges = [];
  let lineStart = 0;
  for (const line of String(body || '').split('\n')) {
    if (/^\s*>/.test(line)) ranges.push([lineStart, lineStart + line.length]);
    lineStart += line.length + 1;
  }
  let offset = 0;
  for (const segment of _splitMarkdownProseCode(String(body || ''))) {
    if (segment.kind === 'code') ranges.push([offset, offset + segment.text.length]);
    offset += segment.text.length;
  }
  return ranges;
}

// Share resolved recipient identities between the routing preview and model
// control. Unknown tokens and quoted lines do not replace the default target.
function _resolvedMentionSpans(text, agents, target = 'conversation', exactNames = []) {
  const body = String(text || '');
  if (!body || body.indexOf('@') < 0) return [];
  const known = new Map();
  let available = agents || (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache) ? _agentsCache : []);
  if (!agents) {
    const pid = _composerProjectId(target);
    if (pid) {
      const account = typeof currentUserId === 'string' ? currentUserId : '';
      const scope = _composerAgentScopes.get(target);
      available = scope?.pid === pid && scope.account === account
        ? available.filter((agent) => scope.ids.has(agent.agent_id)) : [];
    }
  }
  if (Array.isArray(available)) {
    for (const a of available) {
      if (a && a.name && a.enabled !== false) known.set(String(a.name).toLowerCase().replace(/\s+/g, ''), {
        kind: 'agent', id: a.agent_id, name: a.name,
      });
    }
  }
  const commander = { ..._COMMANDER, name: t('chat.recipient_commander') };
  known.set('commander', commander);
  known.set('指挥官', commander);
  const quoted = _quotedLineRanges(body);
  const re = _buildMentionRe(exactNames);
  const out = [];
  let m;
  while ((m = re.exec(body)) !== null) {
    const start = m.index + m[1].length;
    if (quoted.some(([qs, qe]) => start >= qs && start < qe)) continue;
    const key = String(m[2] || '').slice(1).toLowerCase().replace(/\s+/g, '');
    const recipient = known.get(key);
    if (recipient) out.push({ recipient, start, end: start + m[2].length });
  }
  return out;
}

// The recipient panel writes `@Agent ` into the composer body, so routing
// mentions travel inside the transport text. Task titles describe only the
// user's request: drop the mentions the recipient resolver recognises and
// leave unknown or quoted `@names` as ordinary words. A mention-only body
// keeps its raw text rather than producing an empty title seed.
function _titleSeedWithoutRoutingMentions(raw, target = 'conversation', memberMentions = []) {
  const body = String(raw || '');
  const spans = memberMentions.length ? memberMentions : _resolvedMentionSpans(body, undefined, target);
  if (!spans.length) return body;
  let text = '';
  let cursor = 0;
  for (const { start, end } of spans) {
    text += body.slice(cursor, start);
    cursor = end;
  }
  text += body.slice(cursor);
  text = text
    .replace(/[ \t]+([,，:：。！？!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
  return text || body;
}

function _explicitMentionRecipients(text, target = 'conversation') {
  const out = [];
  for (const { recipient } of _resolvedMentionSpans(text, undefined, target)) {
    if (!out.some((r) => r.kind === recipient.kind && r.id === recipient.id)) out.push(recipient);
  }
  return out;
}

function _resolvedMentionRecipients(text, target = 'conversation') {
  return _explicitMentionRecipients(text, target);
}

// Inline mentions name the actors a send involves. One actor receives the
// complete request. With multiple actors, the main process plans their parts.
function _composerMessageRecipients(target, text) {
  const explicit = _explicitMentionRecipients(text, target);
  const active = _activeRecipient(target);
  const fallback = active.kind === 'group' ? _COMMANDER : active;
  const recipients = explicit.length ? explicit : [fallback];
  return _recipientList(_recipientSet(recipients)).map((r) => r.kind === 'commander'
    ? { ...r, name: t('chat.recipient_commander') } : r);
}

// Use the same resolved mention spans as routing. Keep literal examples and
// unknown names as content, while a recipient alone cannot start a task.
function _composerSendIsEmpty(text, target = 'conversation', quotes = [], attachments = [], memberMentions = []) {
  if (quotes.length) return false;
  const body = String(text || '');
  if (!body.trim()) return true;
  if (attachments.some((attachment) => attachment.status !== 'error')) return false;
  const spans = memberMentions.length ? memberMentions : _resolvedMentionSpans(body, undefined, target);
  if (!spans.length) return !body.trim();
  let rest = body;
  for (const span of [...spans].reverse()) rest = rest.slice(0, span.start) + rest.slice(span.end);
  return !rest.split('\n').some((line) => line.trim() && !/^\s*>/.test(line));
}

// D29 mirror of the main-process route classifier. Planning itself runs on
// the selected model; structured resources can carry content without prose.
function _composerSendIsPlanned(text, target = 'conversation') {
  const body = String(text || '');
  const spans = _resolvedMentionSpans(body, undefined, target);
  const actors = new Set(spans.map(({ recipient }) => `${recipient.kind}:${recipient.id}`));
  if (actors.size < 2) return false;
  const cid = target === 'new-chat' ? DRAFT_CID
    : target === 'project' ? _referenceNewTaskDraftCid(typeof _projectDetailPid === 'undefined' ? '' : _projectDetailPid) : currentCid;
  return !_composerSendIsEmpty(body, target, _getQuotes(cid), _chatAttachList(cid), spans);
}

function _composerSelectedRecipients(target) {
  const text = composerText(_composerRecipientInput(target)) || '';
  const recipients = _composerMessageRecipients(target, text);
  return recipients;
}

function _toggleComposerRecipient(target, recipient) {
  const ta = _composerRecipientInput(target);
  if (!ta) return;
  let text = String(composerText(ta) || '');
  const spans = _resolvedMentionSpans(text, undefined, target);
  const matches = (r) => r.kind === recipient.kind && r.id === recipient.id;
  const matching = spans.filter(({ recipient: r }) => matches(r));
  let caret = typeof composerSelection(ta).start === 'number' ? composerSelection(ta).start : text.length;
  let selectionEnd = typeof composerSelection(ta).end === 'number' ? composerSelection(ta).end : caret;
  if (matching.length) {
    for (const span of matching.reverse()) {
      const end = text[span.end] === ' ' ? span.end + 1 : span.end;
      text = text.slice(0, span.start) + text.slice(end);
      if (caret > span.start) caret -= Math.min(caret, end) - span.start;
      if (selectionEnd > span.start) selectionEnd -= Math.min(selectionEnd, end) - span.start;
    }
    if (matches(_activeRecipient(target))) setChatRecipient(target, _COMMANDER);
  } else if (_composerSelectedRecipients(target).some(matches)) {
    // Cancelling an inherited recipient resets the default without moving text.
    if (target === 'conversation' && currentCid && recipient.kind === 'agent') {
      const key = _queuedComposerSendKey(currentCid);
      if (_unconfirmedQueuedComposerSends.has(key) || _chatAttachIsSending(currentCid)) {
        _queuedComposerRecipientChoices.set(key, {});
      }
    }
    setChatRecipient(target, _COMMANDER);
  } else {
    const recipients = [recipient];
    if (recipients.length) {
      const tags = recipients.map((r) => '@' + (r.kind === 'commander' ? 'commander' : _recipientPrefixName(r))).join(' ');
      const before = text.slice(0, caret);
      const after = text.slice(selectionEnd);
      // Match Skill/Connector insertion spacing and replace the selected range.
      const leading = before && !/\s$/.test(before) ? ' ' : '';
      const trailing = /^>/.test(after) ? '\n' : after && /^\s/.test(after) ? '' : ' ';
      const insertion = leading + tags + trailing;
      text = before + insertion + after;
      caret += insertion.length;
      selectionEnd = caret;
    }
  }
  composerSetText(ta, text);
  try { composerSetSelection(ta, caret, selectionEnd); } catch (_) {}
  if (!_explicitMentionRecipients(text, target).length) setChatRecipient(target, _COMMANDER);
  composerNotify(ta);
  if (typeof autoGrow === 'function') autoGrow(ta, 200);
}

const _draftHadRecipient = new Map();

function _syncComposerRecipientInput(target) {
  const ta = _composerRecipientInput(target);
  if (_draftHadRecipient.get(target) && !_explicitMentionRecipients(composerText(ta) || '', target).length) {
    setChatRecipient(target, _COMMANDER);
  }
  _renderRecipientChip(target);
  const picker = document.getElementById('agent-picker');
  if (picker && picker.style.display !== 'none' && typeof _refreshAgentPickerSelection === 'function') {
    _refreshAgentPickerSelection();
  }
}

function _resolvedMentionLabels(text, target = 'conversation') {
  return _resolvedMentionRecipients(text, target).map((recipient) => recipient.name);
}

/** The routing preview for the composer `target` owns. All three group-chat
 *  composers carry inline mentions, so all three preview them. */
function _mentionPreviewRecipients(target) {
  const id = target === 'new-chat'
    ? 'new-chat-input'
    : (target === 'project' ? 'project-chat-input' : 'chat-input');
  const ta = document.getElementById(id);
  const text = ta ? String(composerText(ta) || '') : '';
  return _explicitMentionRecipients(text, target).length ? _composerMessageRecipients(target, text) : [];
}

function _mentionPreviewLabels(target) {
  return _mentionPreviewRecipients(target).map((recipient) => recipient.name);
}

/** True for known routing mentions outside quoted lines. */
function _textCarriesRoutingMention(text, target = 'conversation') {
  return _resolvedMentionLabels(text, target).length > 0;
}

function _renderRecipientChip(target) {
  const targets = target ? [target] : ['conversation', 'new-chat', 'project'];
  for (const tg of targets) {
    _draftHadRecipient.set(tg, _explicitMentionRecipients(composerText(_composerRecipientInput(tg)) || '', tg).length > 0);
    const id = tg === 'new-chat'
      ? 'new-chat-recipient-name'
      : (tg === 'project' ? 'project-chat-recipient-name' : 'chat-recipient-name');
    const nameEl = document.getElementById(id);
    if (!nameEl) continue;
    // D9: while the composer text carries resolvable inline mentions, the
    // chip becomes the ROUTING PREVIEW ("this send goes to …"); otherwise it
    // shows the floor / picked recipient (the default target of a
    // mention-less message).
    const preview = _mentionPreviewLabels(tg);
    if (preview.length) {
      nameEl.textContent = preview.join(', ');
      nameEl.removeAttribute('data-i18n');
      continue;
    }
    const r = _activeRecipient(tg);
    if (r.kind === 'group') {
      nameEl.textContent = r.recipients.map((item) => item.kind === 'commander'
        ? t('chat.recipient_commander') : _recipientPrefixName(item)).join(', ');
      nameEl.removeAttribute('data-i18n');
      continue;
    }
    if (r.kind === 'agent' && r.id) {
      // Resolve name from the live registry first — the `r.name` field is
      // a snapshot taken at picker time and stays stale after rename. Fall
      // back to the snapshot only when the registry doesn't know the agent
      // (e.g. it was deleted), then to the id as a last resort.
      let display = '';
      if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
        const a = _agentsCache.find((x) => x && x.agent_id === r.id);
        if (a && a.name) display = a.name;
      }
      // A conversation can be created in the background (for example by an
      // automation) after the global Agent summary cache was loaded. Its live
      // member roster is then the freshest source for the selected Agent name.
      if (!display && tg === 'conversation' && currentCid) {
        display = _knownGroupActorLabel(currentCid, r.id) || '';
      }
      if (!display) display = r.name || r.id;
      nameEl.textContent = display;
      nameEl.removeAttribute('data-i18n');
    } else {
      nameEl.setAttribute('data-i18n', 'chat.recipient_commander');
      nameEl.textContent = t('chat.recipient_commander');
    }
  }
  if (typeof _syncComposerModelChipAvailability === 'function') {
    _syncComposerModelChipAvailability(target);
  }
  if (!target || target === 'conversation') _updateConvInputPlaceholder(currentCid);
}

// Hooks called by setView (boot.js) so the chip mirrors the active context.
function onEnterNewChatView(enteringView) {
  if (typeof _exitMessageSelection === 'function') _exitMessageSelection();
  // The new-chat input is the only place the recipient is ephemeral. Reset
  // to commander only when the textarea is empty — if the user has typed
  // anything, treat that as an in-progress message whose target they
  // already chose, and leave the chip alone.
  const input = document.getElementById('new-chat-input');
  const hasDraft = !!(input && composerText(input));
  if (!hasDraft) _newChatRecipient = { ..._COMMANDER };
  _renderRecipientChip('new-chat');
  // Keep the empty-state heading aligned with the current locale.
  _refreshEmptyStateAll();
  _initEmptyStateScenarios();
  // Work to pick up (open to-dos, finished runs not yet opened); home.js.
  if (typeof homeOnEnter === 'function') homeOnEnter(enteringView);
}

// ── Empty-state landing helpers ──────────────────────────────────────────
// Surface B per PC/docs/design/PATTERNS.md.
const _SCENARIO_CATALOG = {
  ecommerce: {
    templateKey: 'new_chat.quick.tmpl.ecommerce',
    labelKey: 'new_chat.quick.ecommerce',
    taskKey: 'new_chat.quick.task.ecommerce',
    deliverableKey: 'new_chat.quick.deliver.ecommerce',
    subjectKey: 'new_chat.quick.subject.ecommerce',
    subjectFallback: 'pet water fountains',
    icon: 'shopping-cart',
    group: 'product-growth',
    agentNames: ['ECommerceResearcher'],
  },
  data: {
    templateKey: 'new_chat.quick.tmpl.data',
    labelKey: 'new_chat.quick.data',
    taskKey: 'new_chat.quick.task.data',
    deliverableKey: 'new_chat.quick.deliver.data',
    subjectKey: 'new_chat.quick.subject.data',
    subjectFallback: 'AI desktop apps',
    icon: 'search',
    group: 'knowledge-office',
    agentNames: ['DeepResearcher'],
  },
  video: {
    templateKey: 'new_chat.quick.tmpl.video',
    labelKey: 'new_chat.quick.video',
    taskKey: 'new_chat.quick.task.video',
    deliverableKey: 'new_chat.quick.deliver.video',
    subjectKey: 'new_chat.quick.subject.video',
    subjectFallback: 'portable blender',
    icon: 'film',
    group: 'content-creation',
    agentNames: ['VideoStudio'],
  },
  image: {
    templateKey: 'new_chat.quick.tmpl.image',
    labelKey: 'new_chat.quick.image',
    taskKey: 'new_chat.quick.task.image',
    deliverableKey: 'new_chat.quick.deliver.image',
    subjectKey: 'new_chat.quick.subject.image',
    subjectFallback: 'City Summer Coffee Festival',
    icon: 'image',
    group: 'content-creation',
    agentNames: ['ImageStudio'],
  },
  ui_design: {
    templateKey: 'new_chat.quick.tmpl.ui_design',
    labelKey: 'new_chat.quick.ui_design',
    taskKey: 'new_chat.quick.task.ui_design',
    deliverableKey: 'new_chat.quick.deliver.ui_design',
    subjectKey: 'new_chat.quick.subject.ui_design',
    subjectFallback: 'a personal finance app',
    icon: 'palette',
    group: 'product-growth',
    agentNames: ['UIDesigner'],
  },
  office: {
    templateKey: 'new_chat.quick.tmpl.office',
    labelKey: 'new_chat.quick.office',
    taskKey: 'new_chat.quick.task.office',
    deliverableKey: 'new_chat.quick.deliver.office',
    subjectKey: 'new_chat.quick.subject.office',
    subjectFallback: 'an ecommerce store',
    icon: 'file-text',
    group: 'knowledge-office',
    agentNames: ['OfficeWorker', 'OfficeWriter'],
  },
  ppt: {
    templateKey: 'new_chat.quick.tmpl.ppt',
    labelKey: 'new_chat.quick.ppt',
    taskKey: 'new_chat.quick.task.ppt',
    deliverableKey: 'new_chat.quick.deliver.ppt',
    subjectKey: 'new_chat.quick.subject.ppt',
    subjectFallback: 'an AI office assistant',
    icon: 'presentation',
    group: 'knowledge-office',
    agentNames: ['PptMaker'],
  },
  creation: {
    templateKey: 'new_chat.quick.tmpl.creation',
    labelKey: 'new_chat.quick.creation',
    taskKey: 'new_chat.quick.task.creation',
    deliverableKey: 'new_chat.quick.deliver.creation',
    subjectKey: 'new_chat.quick.subject.creation',
    subjectFallback: 'an AI office assistant',
    icon: 'edit-pencil',
    group: 'content-creation',
    agentNames: ['ContentWriter'],
  },
  rnd: {
    templateKey: 'new_chat.quick.tmpl.rnd',
    labelKey: 'new_chat.quick.rnd',
    taskKey: 'new_chat.quick.task.rnd',
    deliverableKey: 'new_chat.quick.deliver.rnd',
    subjectKey: 'new_chat.quick.subject.rnd',
    subjectFallback: 'a product designer changing careers',
    icon: 'code',
    group: 'product-growth',
    agentNames: ['ProductDeveloper'],
  },
  seo_geo: {
    templateKey: 'new_chat.quick.tmpl.seo_geo',
    labelKey: 'new_chat.quick.seo_geo',
    taskKey: 'new_chat.quick.task.seo_geo',
    deliverableKey: 'new_chat.quick.deliver.seo_geo',
    subjectKey: 'new_chat.quick.subject.seo_geo',
    subjectFallback: 'the orkas.ai website',
    icon: 'globe',
    group: 'product-growth',
    agentNames: ['SeoGeoAgent'],
  },
};
const _DEFAULT_QUICK_START_ITEMS = [
  { id: 'data', agent_id: '78900d8758bc' },
  { id: 'ecommerce', agent_id: '5a1d43c2f28a' },
  { id: 'ppt', agent_id: '7e91cb9ec9e9' },
  { id: 'office', agent_id: 'a19101ba698a' },
  { id: 'image', agent_id: '814b61b027f0' },
  { id: 'video', agent_id: '79df9cc89f5f' },
  { id: 'ui_design', agent_id: 'bcfcb4921dce' },
  { id: 'rnd', agent_id: 'a316881746f9' },
  { id: 'seo_geo', agent_id: 'e064dca9e1bd' },
];
let _quickStartItems = _DEFAULT_QUICK_START_ITEMS.map((item) => ({ ...item }));
let _quickStartConfigPromise = null;
let _SCENARIO_CONFIGS = {};
// English fallback templates — used when the i18n table doesn't yet carry
// the scenario template key. These are complete, ready-to-run tasks so a
// first-time user can click a card and send immediately.
const _SCENARIO_TEMPLATES_FALLBACK_EN = {
  ecommerce: 'Assess whether pet water fountains are worth selling on Amazon US, with product selection and validation recommendations.',
  data: 'Research AI desktop apps for everyday users and recommend options for different needs.',
  office: 'Create a sales report with sample data and charts for an ecommerce store.',
  ppt: 'Create an editable 8-slide product presentation for an AI office assistant.',
  creation: 'Write a social post about an AI office assistant.',
  video: 'Make a 20-second vertical sales video for this portable blender.',
  image: 'Design an event poster for the City Summer Coffee Festival.',
  ui_design: 'Design a sign-in and sign-up UI for a personal finance app.',
  rnd: 'Build a portfolio website for a product designer changing careers.',
  seo_geo: 'Create an SEO and GEO improvement plan for the orkas.ai website.',
};

function _normalizeQuickStartItems(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > Object.keys(_SCENARIO_CATALOG).length) return null;
  const seen = new Set();
  const items = [];
  for (const item of raw) {
    const id = String((item && item.id) || '').trim();
    const agentId = String((item && item.agent_id) || '').trim();
    if (!_SCENARIO_CATALOG[id] || seen.has(id) || !/^[A-Za-z0-9_-]{3,64}$/.test(agentId)) return null;
    seen.add(id);
    items.push({ id, agent_id: agentId });
  }
  return items;
}

function _setQuickStartItems(raw, source) {
  const normalized = _normalizeQuickStartItems(raw);
  const items = normalized || _DEFAULT_QUICK_START_ITEMS.map((item) => ({ ...item }));
  _quickStartItems = items;
  _SCENARIO_CONFIGS = Object.fromEntries(items.map((item) => [item.id, {
    ..._SCENARIO_CATALOG[item.id],
    agentId: item.agent_id,
  }]));
  return !!normalized;
}

function _clearQuickStartDraft(input) {
  if (input?.dataset) delete input.dataset.commanderQuickStartPlaceholder;
}

function _bindQuickStartPlaceholderReset(input) {
  if (!input?.dataset || input.dataset.quickStartPlaceholderBound === '1'
      || typeof input.addEventListener !== 'function') return;
  input.dataset.quickStartPlaceholderBound = '1';
  input.addEventListener(composerChangeEvent(input), () => {
    const marker = String(input.dataset.commanderQuickStartPlaceholder || '');
    if (!composerHasText(input) || (marker && !composerIncludes(input, marker))) _clearQuickStartDraft(input);
    if (!composerHasText(input)) delete input.dataset.ossTemplateDraft;
  });
}

function _findQuickStartPlaceholder(text) {
  const match = String(text || '').match(/【[^】]+】|\[[^\]]+\]/);
  if (!match || typeof match.index !== 'number') return null;
  return { text: match[0], start: match.index, end: match.index + match[0].length };
}

function _findQuickStartSubject(text, subject) {
  const value = String(text || '');
  const marker = String(subject || '').trim();
  if (!marker) return null;
  const start = value.indexOf(marker);
  if (start < 0) return null;
  return { text: marker, start, end: start + marker.length };
}

function _unresolvedQuickStartPlaceholder(input) {
  if (!input || !input.dataset) return '';
  const marker = String(input.dataset.commanderQuickStartPlaceholder || '');
  if (!marker) return '';
  const value = String(composerText(input) || '');
  const start = value.indexOf(marker);
  if (start < 0) {
    delete input.dataset.commanderQuickStartPlaceholder;
    return '';
  }
  input.focus();
  try { composerSetSelection(input, start, start + marker.length); } catch (_) {}
  return marker;
}

function _quickStartText(key, fallback) {
  const value = key ? t(key) : '';
  return value && value !== key ? value : fallback;
}

function _renderQuickStartScenarios() {
  const grid = document.getElementById('new-chat-scenario-grid');
  if (!grid) return;
  const scenarioCards = _quickStartItems.map((item) => {
    const config = _SCENARIO_CONFIGS[item.id];
    if (!config) return '';
    const label = _quickStartText(config.labelKey, item.id);
    const task = _quickStartText(config.taskKey, label);
    const deliverable = _quickStartText(config.deliverableKey, '');
    const deliverableLabel = _quickStartText('new_chat.quick.deliver_label', 'Deliverable:');
    return `
      <button type="button" class="new-chat-scenario-chip quick-task-card" data-scenario="${escapeHtml(item.id)}" data-group="${escapeHtml(config.group || '')}">
        <span class="quick-tile" aria-hidden="true">${_uiIconHtml(config.icon || 'sparkles', 'new-chat-scenario-icon')}</span>
        <span class="quick-copy">
          <span class="quick-cat-name">${escapeHtml(label)}</span>
          <span class="quick-task">${escapeHtml(task)}</span>
          <span class="quick-deliver">${escapeHtml(deliverableLabel)} <b>${escapeHtml(deliverable)}</b></span>
        </span>
      </button>`;
  }).join('');
  grid.innerHTML = scenarioCards;
}

function _refreshQuickStartConfig(row) {
  if (_quickStartConfigPromise || !window.orkas || typeof window.orkas.invoke !== 'function') return;
  _quickStartConfigPromise = window.orkas.invoke('clientConfig.getQuickStart')
    .then((res) => {
      const items = _normalizeQuickStartItems(res && res.items);
      if (!items) {
        _convLog.warn('Commander quick-start config rejected in renderer', {
          source: String((res && res.source) || 'unknown'),
        });
        return;
      }
      _setQuickStartItems(items, res && res.source);
      _renderQuickStartScenarios();
      _bindEmptyStateScenarioButtons(row);
    })
    .catch((err) => {
      _convLog.warn('Commander quick-start config load failed; using open defaults', {
        error_type: err && typeof err === 'object' ? 'Error' : typeof err,
      });
    })
    .finally(() => { _quickStartConfigPromise = null; });
}

_setQuickStartItems(_quickStartItems, 'pc_default');

let _emptyStateAccountName = '';

function _emptyStateNameFromAccount(payload) {
  const userInfo = payload && payload.userInfo;
  if (!userInfo || typeof userInfo !== 'object') return '';
  return String(userInfo.nickname || userInfo.name || userInfo.display_name || '').trim();
}

function _renderEmptyStateHeading() {
  const el = document.getElementById('new-chat-greeting');
  if (!el) return;
  const fallbackName = _quickStartText('common.user_fallback', 'Friend');
  const name = _emptyStateAccountName || fallbackName;
  const heading = t('new_chat.title', { name });
  el.textContent = heading && heading !== 'new_chat.title'
    ? heading
    : `${name}, what do you want to accomplish?`;
}

function _updateEmptyStateAccount(payload) {
  _emptyStateAccountName = _emptyStateNameFromAccount(payload);
  _renderEmptyStateHeading();
}

function _refreshEmptyStateAccount() {
  // The open-source build has no Orkas account profile. Keep the localized
  // Friend fallback while preserving the shared heading renderer.
  _updateEmptyStateAccount(null);
}

function _refreshEmptyStateHeading() {
  _renderEmptyStateHeading();
  _refreshEmptyStateAccount();
}
function _refreshEmptyStateAll() {
  _refreshEmptyStateHeading();
}

// ── Conversation header (Surface C top) ─────────────────────────────────
// Title + project swatch + project name + stacked agent avatars
// + message count + 详情 toggle. Driven by the same data sources the sidebar
// already consumes (conversations[] cache, _groupMembersCache, pendingConvs)
// so header repaints use cached identity.

function _refreshChatHeader() {
  const cid = currentCid;
  const conv = Array.isArray(conversations)
    ? conversations.find((c) => c && c.conversation_id === cid)
    : null;
  const titleEl = document.getElementById('chat-header-title');
  const titleInput = document.getElementById('chat-header-title-input');
  const metaEl = document.getElementById('chat-header-meta');
  const actionsEl = document.querySelector('.chat-header-actions');
  if (actionsEl) actionsEl.hidden = !cid;
  const editingTitle = !!(cid && _conversationHeaderRenameCid === cid);
  if (titleEl) {
    const title = (conv && conv.title) || t('chat.new_conv_title');
    if (titleEl.textContent !== title) titleEl.textContent = title;
    titleEl.hidden = editingTitle;
  }
  if (titleInput) {
    titleInput.hidden = !editingTitle;
    if (editingTitle && document.activeElement !== titleInput) {
      titleInput.value = (conv && conv.title) || t('chat.new_conv_title');
    }
  }
  if (metaEl) {
    const parts = [];
    // Project icon + name (when conv belongs to a project). The name is a
    // link to the project page; activation is delegated from
    // `_bindChatHeaderActions` so the innerHTML repaint needs no rebinding.
    const project = typeof getCachedProject === 'function' ? getCachedProject(conv?.project_id) : null;
    if (project?.name) {
      parts.push(uiIconHtml(projectIconName(project), 'chat-header-meta-project-icon'));
      parts.push(`<span class="chat-header-meta-text chat-header-meta-project-link" data-header-project-id="${escapeHtml(project.project_id)}" role="button" tabindex="0">${escapeHtml(project.name)}</span>`);
    }
    // Stacked actor avatars: commander only when it actually participated
    // in this conv (`conv.commander_in_chat`, backend-derived from a
    // <cid>.jsonl scan — `members.json` always carries commander via
    // `seedReservedActors` so it's not a usable signal). Dispatched
    // agents (kind==='agent') stack after it. Same `renderAvatarHtml`
    // path as the sidebar conv row + chat-msg avatar — uniform icon
    // style across surfaces. Count all participants, including Commander
    // when present. A Commander-only task shows just its avatar.
    const members = _groupMembersCache.get(cid) || [];
    const agents = members.filter((a) => a && a.id && a.kind === 'agent');
    const slots = [];
    if (conv && conv.commander_in_chat) slots.push({ kind: 'commander', id: 'commander' });
    for (const a of agents) slots.push({ kind: 'agent', id: a.id });
    const visibleSlots = slots.slice(0, 4);
    if (visibleSlots.length) {
      if (parts.length) parts.push('<span class="chat-header-meta-sep">·</span>');
      const memberHtml = visibleSlots.map((s) => {
        if (s.kind === 'commander') {
          const av = (typeof _commanderAvatar === 'function') ? _commanderAvatar() : { icon: '', color: '' };
          return renderAvatarHtml(av.icon, av.color, {
            size: 18,
            seed: 'commander',
            extraClass: 'chat-header-meta-member',
          });
        }
        let icon, color;
        if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
          const ag = _agentsCache.find((x) => x && x.agent_id === s.id);
          if (ag) { icon = ag.icon; color = ag.color; }
        }
        return renderAvatarHtml(icon, color, {
          size: 18,
          seed: s.id || 'agent',
          extraClass: 'chat-header-meta-member',
        });
      }).join('');
      parts.push(`<span class="chat-header-meta-members">${memberHtml}</span>`);
      if (agents.length) {
        const countTxt = t('chat.header.agent_count', { n: slots.length });
        const countLabel = (countTxt && countTxt !== 'chat.header.agent_count')
          ? countTxt
          : `${slots.length} agents`;
        parts.push(`<span class="chat-header-meta-text">${escapeHtml(countLabel)}</span>`);
      }
    }
    const markup = parts.join('');
    if (metaEl._chatHeaderMarkup !== markup) {
      metaEl.innerHTML = markup;
      metaEl._chatHeaderMarkup = markup;
    }
  }
  const taskLinksEl = document.getElementById('chat-header-task-links');
  if (taskLinksEl) {
    const links = Array.isArray(conv?.task_links) ? conv.task_links : [];
    // Keep the same buttons mounted during background identity refreshes so
    // keyboard focus and an in-flight navigation remain intact.
    const signature = JSON.stringify(links.map(task => [task.kind, task.task_id, task.project_id, task.title,
      t(task.kind === 'automation' ? 'sidebar.auto' : 'project.todo.title')]));
    if (taskLinksEl.dataset.signature !== signature) {
      taskLinksEl.dataset.signature = signature;
      taskLinksEl.replaceChildren();
      for (const task of links) {
        const page = t(task.kind === 'automation' ? 'sidebar.auto' : 'project.todo.title');
        const label = task.title ? `${page} · ${task.title}` : page;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'chat-recipient-chip is-task-link';
        button.dataset.headerTaskId = task.task_id;
        button.title = t('chat.app_nav_open', { name: label });
        button.setAttribute('aria-label', button.title);
        button.innerHTML = `<span aria-hidden="true">${_uiIconHtml(task.kind === 'automation' ? 'clock' : 'clipboard-list', 'ui-icon')}</span><span class="chat-recipient-name">${escapeHtml(label)}</span>`;
        _bindSavedTaskChipNavigation(button, task);
        taskLinksEl.appendChild(button);
      }
    }
    taskLinksEl.hidden = !links.length;
  }
  // Reflect drawer-open state on the details button (existing toggle id is
  // reused; _syncChrome in conversation-info toggles is-active automatically).
}

function _scenarioFindAgent(config) {
  if (!config) return null;
  const list = (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) ? _agentsCache : [];
  const byId = config.agentId
    ? list.find((a) => a && a.enabled !== false && a.agent_id === config.agentId)
    : null;
  if (byId) return byId;
  const names = Array.isArray(config.agentNames) ? config.agentNames : [];
  return list.find((a) => a && a.enabled !== false && names.includes(a.name || '')) || null;
}

async function _scenarioApplyAgent(config, scenarioId) {
  if (!config || typeof setChatRecipient !== 'function') {
    return { kind: 'unavailable', reason: 'recipient_api_missing' };
  }
  let agent = _scenarioFindAgent(config);
  let registryFailed = false;
  if (!agent && typeof loadAgents === 'function') {
    try {
      await loadAgents(false);
      agent = _scenarioFindAgent(config);
      if (!agent) {
        await loadAgents(true);
        agent = _scenarioFindAgent(config);
      }
    } catch (err) {
      registryFailed = true;
      _convLog.warn('Commander quick-start Agent registry load failed', {
        resource_id: String(scenarioId || ''),
        agent_id: String(config.agentId || ''),
        error: err && err.message ? err.message : String(err || ''),
      });
    }
  }
  if (!agent) {
    setChatRecipient('new-chat', { kind: 'commander' });
    _convLog.warn('Commander quick-start Agent unavailable; falling back to Commander', {
      resource_id: String(scenarioId || ''),
      agent_id: String(config.agentId || ''),
      reason: registryFailed ? 'agent_registry_error' : 'agent_missing',
    });
    return {
      kind: 'commander',
      reason: registryFailed ? 'agent_registry_error' : 'agent_missing',
    };
  }
  setChatRecipient('new-chat', {
    kind: 'agent',
    id: agent.agent_id,
    name: agent.name || agent.agent_id,
  });
  return { kind: 'agent', agent };
}

// Quick-start cards prefill the composer and bind its configured specialist.
// Cards are individually marked as bound because a client-config refresh or
// locale change replaces the grid without replacing the containing section.
function _bindEmptyStateScenarioButtons(row) {
  if (!row) return;
  const buttons = Array.from(row.querySelectorAll('.new-chat-scenario-chip[data-scenario]'));
  buttons.forEach((btn, index) => {
    if (btn.dataset.quickStartBound === '1') return;
    btn.dataset.quickStartBound = '1';
    btn.addEventListener('click', () => (
      _applyQuickStartScenario(btn.dataset.scenario || '', index + 1, { surface: 'home_grid' })
    ));
  });
}

/** Apply one Quick start task to the home composer. `surface` says where it
 *  was picked (the empty home's grid). */
async function _applyQuickStartScenario(id, position, { surface = '' } = {}) {
  const target = 'new-chat';
  const inputId = 'new-chat-input';
  try {
    const config = _SCENARIO_CONFIGS[id];
    if (!config) {
      _convLog.warn('Commander quick-start scenario config missing', { resource_id: id, position });
      return;
    }
    const key = config && config.templateKey;
    const raw = key ? t(key) : '';
    const tmpl = (raw && raw !== key) ? raw : (_SCENARIO_TEMPLATES_FALLBACK_EN[id] || '');
    if (!tmpl) {
      _convLog.warn('Commander quick-start template missing', { resource_id: id, position });
      return;
    }
    const applied = await _scenarioApplyAgent(config, id, target);
    if (!applied || applied.kind === 'unavailable') {
      _convLog.warn('Commander quick-start recipient API unavailable', { resource_id: id, position });
      return;
    }
    const input = document.getElementById(inputId);
    if (!input) {
      _convLog.warn('Commander quick-start composer missing', { resource_id: id, position });
      return;
    }
    composerSetText(input, tmpl);
    delete input.dataset.ossTemplateDraft;
    input.focus();
    // Select the concrete subject (coffee machine, login page, etc.) so the
    // user's next keystroke customizes the example immediately. Server-fed
    // templates may still carry a real placeholder; retain the existing
    // blocking behavior for those templates only.
    const subject = _quickStartText(config.subjectKey, config.subjectFallback || '');
    const editableSubject = _findQuickStartSubject(tmpl, subject);
    const placeholder = _findQuickStartPlaceholder(tmpl);
    if (editableSubject) {
      delete input.dataset.commanderQuickStartPlaceholder;
      composerSetSelection(input, editableSubject.start, editableSubject.end);
    } else if (placeholder) {
      input.dataset.commanderQuickStartPlaceholder = placeholder.text;
      composerSetSelection(input, placeholder.start, placeholder.end);
    } else {
      delete input.dataset.commanderQuickStartPlaceholder;
      composerSetSelection(input, tmpl.length, tmpl.length);
    }
    try { composerNotify(input); } catch (_) {}
  } catch (err) {
    _convLog.warn('Commander quick-start action failed', {
      resource_id: String(id || ''),
      error_type: err && typeof err === 'object' ? 'Error' : typeof err,
    });
  }
}

function _initEmptyStateScenarios() {
  const row = document.getElementById('new-chat-scenarios');
  if (!row) return;
  _bindQuickStartPlaceholderReset(document.getElementById('new-chat-input'));
  const grid = document.getElementById('new-chat-scenario-grid');
  if (grid && !grid.children.length) _renderQuickStartScenarios();
  _bindEmptyStateScenarioButtons(row);
  _refreshQuickStartConfig(row);
}
window.addEventListener('i18n-change', () => {
  const row = document.getElementById('new-chat-scenarios');
  if (!row) return;
  _renderEmptyStateHeading();
  _renderQuickStartScenarios();
  _bindEmptyStateScenarioButtons(row);
});

function onEnterConversationView() {
  if (_messageSelectionState && _messageSelectionState.cid !== currentCid) _exitMessageSelection();
  _renderRecipientChip('conversation');
  _refreshChatHeader();
  // Workspace chip scope follows the active conv's project (resolved on
  // main side via cid → conv.project_id). Refresh whenever a conv mounts.
  if (typeof refreshWorkspaceChip === 'function') refreshWorkspaceChip();
  // Recipient validation: bindings may have changed since this conv was
  // last open (user removed the agent from the project). If the sticky
  // recipient is no longer in the project's agents, drop back to commander
  // so the chip matches what the dispatch path will actually route to.
  if (currentCid && Array.isArray(conversations)) {
    const conv = conversations.find((c) => c && c.conversation_id === currentCid);
    const pid = (conv && conv.project_id) || '';
    if (typeof validateRecipientAgainstProject === 'function') {
      validateRecipientAgainstProject('conversation', pid);
    }
  }
  // Empty-bindings banner: when this conv belongs to a project and the
  // project has zero agents bound, surface a one-line notice + "Open
  // project page" affordance. Cheap IPC; only fires for in-project
  // conversations.
  if (typeof refreshConvProjectEmptyBanner === 'function') refreshConvProjectEmptyBanner(currentCid);
  // One-shot auto-expand: if the conv we just entered belongs to a
  // project, surface the project's row in the sidebar. Skipped when the
  // project is already expanded; manual user collapse on subsequent
  // renders is preserved (the auto-expand does not run inside
  // renderProjectsSection — see comments in projects.js).
  if (typeof autoExpandActiveConvProject === 'function') autoExpandActiveConvProject();
  // Kick a one-shot evaluation so that a cid with a live interactive agent
  // picks it up as the composer target even if no state_changed event fires
  // before the user types. View-enter never reverts to commander (see
  // `_evaluateAutoRecipient`); the persisted per-cid pick stays sticky.
  if (currentCid) _evaluateAutoRecipient(currentCid);
  if (window.ConversationInfo) window.ConversationInfo.bind(currentCid || null);
  _prepareConversationTurnNavigation(currentCid);
  // A panel switch does not always detach #chat-history. If the original
  // pending row is already mounted again, restore the milestones retained by
  // its controller immediately; waiting for the next backend event can leave
  // a quiet long-running step looking frozen indefinitely.
  const mountedPendingState = currentCid ? pendingConvs.get(currentCid) : null;
  if (mountedPendingState?.loadingEl?.isConnected) {
    if (_offViewLiveDisplayDirty.has(currentCid)) {
      _refreshVisibleConversationDisplay(currentCid);
    } else {
      _replayOffViewGroupProcessEvents(currentCid, mountedPendingState.loadingEl, { archive: true });
    }
  }
  if (currentCid && document.getElementById('chat-history')?._conversationDisplayCid === currentCid) {
    _refreshVisibleConversationDisplay(currentCid);
  }
  // Returning to a conversation while its original send-stream is still
  // alive can miss state/process events that fired while another view was
  // active (the cross-cid guard intentionally drops them). Ask main for the
  // current in-flight actors so the visible placeholders catch up
  // immediately, instead of waiting for the next tool event.
  if (currentCid && isConvPending(currentCid)) {
    _syncPendingActorsFromRuntime(currentCid, { allowController: true }).catch(() => {});
  }
  // Quote preview is per-cid; rerender so a quote captured in another conv
  // doesn't bleed into this one (and a quote left in this conv reappears
  // when the user navigates back).
  _renderQuotePreview();
  _updateChatInputReserve();
}

// Called by queue-draft.js::_forgetConvLocal when a conv is deleted so we
// don't accumulate dead entries in localStorage forever.
function _forgetCidRecipient(cid) {
  if (!cid) return;
  _forgetConversationRuntime(cid);
  window.VideoCanvas?.forget?.(cid);
  const taskSurfaceOwner = _taskSurfaceAbortRefreshOwners.get(cid);
  if (taskSurfaceOwner && taskSurfaceOwner.timer != null) clearTimeout(taskSurfaceOwner.timer);
  _taskSurfaceAbortRefreshOwners.delete(cid);
  if (_recipientByCid[cid]) {
    delete _recipientByCid[cid];
    _saveRecipientMap();
  }
  _autoRecipientByCid.delete(cid);
  _serverFloorByCid.delete(cid);
  _serverFloorRevisionByCid.delete(cid);
  _pendingFloorResetByCid.delete(cid);
  const queuedSubmissionKey = _queuedComposerSendKey(cid);
  _unconfirmedQueuedComposerSends.delete(queuedSubmissionKey);
  _queuedComposerRecipientChoices.delete(queuedSubmissionKey);
  setGroupConversationBusy(cid, false);
  _latestInFlight.delete(cid);
  _latestActiveTurns.delete(cid);
  _liveDisplayWatermarks.delete(cid);
  _offViewLiveDisplayDirty.delete(cid);
  window.CliAsyncInput?.forget(cid);
  const infoTimer = _conversationInfoFileRefreshTimers.get(cid);
  if (infoTimer) clearTimeout(infoTimer);
  _conversationInfoFileRefreshTimers.delete(cid);
  // Drop any pending quote for the deleted conv (memory only — no localStorage).
  _quotesByCid.delete(cid);
  _failedConvs.delete(cid);
  // Actor stack cache: without this it accumulated one Actor[] per conversation
  // ever opened, for the renderer's lifetime (the only map here with no evictor).
  _groupMembersCache.delete(cid);
  _settledConvTurns.delete(cid);
  // Per-conversation revision counters and markers that only ever grew.
  _chatAttachmentRevisions.delete(cid);
  pollMsgCounts.delete(cid);
  if (typeof _forgetUnreadConversation === 'function') _forgetUnreadConversation(cid);
}

// ─── Auto-recipient: route genuine human-in-loop interactive threads ─────
// Goal: when an agent holds the conversation floor (the commander handed off to
// it via `hand_off_to`), keep the composer pointed at that agent so the user's
// next reply lands there without a manual @-mention. The floor is server state
// (`_serverFloorByCid`); `_evaluateAutoRecipient` mirrors it into the composer
// target. Transient UI state only — it does not overwrite the user's explicit
// pick, and it clears when the server resets the floor.
//
// Concurrency: re-entrancy guarded by `_autoEvalInflight` so back-to-back
// state_changed events coalesce.
const _autoEvalInflight = new Set(); // cid set
const _latestInFlight = new Map();   // cid → string[] (mirrors state_changed.state.in_flight)
const _latestActiveTurns = new Map(); // cid → authoritative active turns and input capabilities

// Task board rides the runtime-state render points (conv switch,
// state_changed, abort) so a reload mid-queue restores the live board.
function _syncTaskBoardForRuntimeState(cid) {
  if (window.TaskBoard) window.TaskBoard.sync(cid);
  window.CliAsyncInput?.setActiveTurns(cid, _latestActiveTurns.get(cid));
}
const _runtimeRecoveryTimers = new Map(); // cid → timeout id
const _lastGroupWorkEventAt = new Map(); // cid → ms timestamp of process/artifact/assistant message
const _groupObserverCtrls = new Map();   // cid → recovery observer controller
// Reserve an observer before its asynchronous IPC stream is connected. The
// lifecycle controller map is populated only after activity is observed, which
// left a pre-activity window where two recovery triggers could subscribe to the
// same bus and replay every event twice.
const _groupObserverReservations = new Map(); // cid → observer controller
const _conversationInfoFileRefreshTimers = new Map(); // cid → timeout id
const _offViewLiveDisplayDirty = new Set();
const _offViewGroupProcessEvents = new Map(); // cid → bounded non-delta process events
const _MAX_OFF_VIEW_GROUP_PROCESS_EVENTS = 300;
let _conversationWindowActive = true;
// A full (cold or anchored) history load whose response arrived while the
// transcript was not visible. Recovery replays it as itself: the refresh-mode
// reload keeps mounted rows, so it would leave this load without its paging
// rows and its search or quote target. Only the current task's load defers.
let _deferredHistoryLoad = null; // { cid, opts }

function _isConversationDisplayVisible(cid) {
  return cid === currentCid
    && (typeof currentView === 'undefined' || currentView === 'conversation')
    && _conversationWindowActive
    && document.visibilityState !== 'hidden';
}

function _suspendConversationDisplay() {
  if (!currentCid || (typeof currentView !== 'undefined' && currentView !== 'conversation')) return;
  _offViewLiveDisplayDirty.add(currentCid);
  const history = document.getElementById('chat-history');
  for (const row of history?.querySelectorAll('.chat-message.assistant') || []) _cancelPendingStreamRaf(row);
}

function _onConversationWindowVisibility(payload) {
  if (typeof payload?.active !== 'boolean') return;
  _conversationWindowActive = payload.active;
  if (!payload.active) _suspendConversationDisplay();
  else _refreshVisibleConversationDisplay(currentCid);
}

// Execution and persistence belong to main. Hidden transcripts retain only a
// dirty marker; the existing history/live snapshot supplies their full state.
function _refreshVisibleConversationDisplay(cid) {
  const deferred = _deferredHistoryLoad?.cid === cid ? _deferredHistoryLoad.opts : null;
  if (!_isConversationDisplayVisible(cid) || (!deferred && !_offViewLiveDisplayDirty.has(cid))) return;
  if (_conversationHistoryLoad?.cid === cid) return;
  void loadConversationHistory(cid, deferred || { preserveScroll: true, refreshDisplay: true });
}

function _isReplayableOffViewGroupProcessEvent(ev) {
  if (!ev || ev.type !== 'event' || ev.event?.stream !== 'group') return false;
  const groupEvent = ev.event.data;
  if (!groupEvent || groupEvent.type !== 'process') return false;
  const processData = groupEvent.data;
  if (processData?.type === 'event'
      && processData.event?.data?.heartbeat === true) {
    return false;
  }
  return processData?.type === 'event'
    || processData?.type === 'progress'
    || processData?.type === 'native-message-commentary'
    || processData?.type === 'native-message-finalized'
    || processData?.type === 'commentary-finalized';
}

function _bufferOffViewGroupProcessEvent(cid, ev) {
  if (cid && ev?.type === 'event' && ev.event?.stream === 'group'
      && ev.event.data?.type === 'process' && Number.isSafeInteger(ev.event.data.display_seq)) {
    _offViewLiveDisplayDirty.add(cid);
    return false;
  }
  if (!cid || !_isReplayableOffViewGroupProcessEvent(ev)) return false;
  const items = _offViewGroupProcessEvents.get(cid) || [];
  items.push(ev);
  if (items.length > _MAX_OFF_VIEW_GROUP_PROCESS_EVENTS) {
    items.splice(0, items.length - _MAX_OFF_VIEW_GROUP_PROCESS_EVENTS);
  }
  _offViewGroupProcessEvents.set(cid, items);
  return true;
}

function _takeOffViewGroupProcessEvents(cid) {
  const items = _offViewGroupProcessEvents.get(cid) || [];
  _offViewGroupProcessEvents.delete(cid);
  return items;
}

function _replayOffViewGroupProcessEvents(cid, msgEl, { archive = false } = {}) {
  // Do not consume the buffer until the owning task's row is actually back in
  // the document. `onEnterConversationView` runs before an async history load,
  // and replaying at that point would paint into the previous task's DOM only
  // to have the history response replace it again.
  if (!cid || cid !== currentCid || !msgEl?.isConnected) return 0;
  const items = _takeOffViewGroupProcessEvents(cid);
  for (const event of items) {
    _handleStreamEvent(cid, msgEl, event, { archive });
  }
  return items.length;
}

function _clearOffViewGroupProcessEvents(cid) {
  _offViewGroupProcessEvents.delete(cid);
}
// Conversations whose latest turn ended in failure THIS SESSION. The
// conversation index carries no persisted per-conversation status, so this
// in-memory overlay drives the sidebar row's "failed" label. User-visible
// turn-end replies and bus-owned task terminal events are authoritative;
// controller transport errors are only a fallback when neither terminal source
// settled the turn. This distinction matters when the task completed and its
// reply was persisted, but the lifecycle stream itself disconnected while
// winding down.
const _failedConvs = new Set(); // cid set
const _settledConvTurns = new Map(); // cid → { status, source, runId, finishedAtMs }

// Both the stream and the busy queue can take time to admit a retry. Show
// pending immediately, but let a newer reply or terminal win over a late rejection.
function _beginConvRetry(cid, messageId) {
  const previous = _settledConvTurns.get(cid);
  if (previous?.source === 'retry') return;
  const wasFailed = _failedConvs.delete(cid);
  const pending = {
    status: 'pending', source: 'retry', retryMessageId: messageId,
    finishedAtMs: previous?.finishedAtMs || 0,
    runId: previous?.source === 'task_terminal' ? previous.runId : '',
  };
  _settledConvTurns.set(cid, pending);
  return () => {
    if (_settledConvTurns.get(cid) !== pending) return;
    if (previous) _settledConvTurns.set(cid, previous);
    else _settledConvTurns.delete(cid);
    if (wasFailed) _failedConvs.add(cid);
  };
}

function _setConvTurnSettlement(cid, status, opts = {}) {
  const id = String(cid || '');
  if (!id || !['completed', 'stopped', 'failed', 'waiting_input', 'cancelled', 'pending'].includes(status)) return false;
  const source = String(opts.source || '');
  const runId = String(opts.runId || '');
  const rawFinishedAtMs = Number(opts.finishedAtMs);
  const finishedAtMs = Number.isFinite(rawFinishedAtMs) && rawFinishedAtMs > 0
    ? Math.round(rawFinishedAtMs)
    : 0;
  const previous = _settledConvTurns.get(id);
  // Recovery can replay the original failed bubble while its retry runs.
  if (previous?.source === 'retry' && status === 'failed' && (
    (opts.messageId && opts.messageId === previous.retryMessageId)
    || (source === 'task_terminal' && runId && runId === previous.runId)
  )) return false;
  const replacesTransportFallback = previous?.source === 'transport' && source !== 'transport';
  // Live replies, history hydration, and task-terminal replay are independent
  // delivery paths. Compare their canonical timestamps whenever both sides
  // have one so an older result cannot reverse a newer user-visible outcome.
  // A transport failure is only a provisional fallback, however: its callback
  // can run after the task actually finished, so its later wall-clock time must
  // never prevent a delayed canonical reply/terminal from repairing the row.
  if (
    !replacesTransportFallback
    && previous?.finishedAtMs > 0
    && finishedAtMs > 0
    && previous.finishedAtMs > finishedAtMs
  ) return false;
  // An undated compatibility/history record cannot disprove a dated canonical
  // task terminal that this renderer already observed.
  if (previous?.source === 'task_terminal' && !finishedAtMs && source !== 'task_terminal') {
    return false;
  }
  _settledConvTurns.set(id, { status, source, runId, finishedAtMs });
  if (status === 'failed') _failedConvs.add(id);
  else _failedConvs.delete(id);
  _repaintConvRowStatus(id);
  return true;
}

function _syncFailedFromTaskTerminal(payload) {
  if (!payload || payload.type !== 'terminal') return false;
  return _setConvTurnSettlement(
    payload.conversation_id,
    String(payload.status || ''),
    {
      source: 'task_terminal',
      runId: payload.run_id,
      finishedAtMs: payload.finished_at_ms,
    },
  );
}

function _hasAuthoritativeCleanSettlement(cid) {
  const settled = _settledConvTurns.get(String(cid || ''));
  return !!settled && ['completed', 'stopped', 'waiting_input', 'cancelled'].includes(settled.status);
}

function _scheduleConversationInfoFileRefresh(cid, delayMs = 180) {
  const target = cid || currentCid;
  if (!target) return;
  const prev = _conversationInfoFileRefreshTimers.get(target);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    _conversationInfoFileRefreshTimers.delete(target);
    try {
      const info = window.ConversationInfo;
      if (info && typeof info.refreshFiles === 'function') {
        info.refreshFiles(target, { silent: true });
      } else if (info && typeof info.refresh === 'function') {
        info.refresh(target, { silent: true });
      }
    } catch (_) {}
  }, delayMs);
  _conversationInfoFileRefreshTimers.set(target, timer);
}

// While the primary send stream is alive it owns the process rail. `process`
// events are append-semantics (delta text, progress lines, tool rows) and carry
// no stable id, so delivering them from both subscribers would double every
// chunk. Everything else the observer relays is addressed by render key and is
// therefore safe to receive twice.
function _isPrimaryOwnedLiveEvent(evData) {
  return !!evData && evData.type === 'process';
}

// Bus events whose handling is per-cid state, not per-view DOM, and so must
// be applied for a conversation the user is not currently looking at. The
// task board is the whole set: its rows live in a cid-keyed Map that only
// repaints for the visible cid, and its states are absorbing — a terminal
// missed while the user is elsewhere is not re-read until the next stream
// (re)connect, so the row stays painted "running" indefinitely. A planned
// send's arranging window (`dispatch_planning`) is board state of the same kind.
function _taskBoardEventBypassesViewGuard(evData) {
  return !!evData && (evData.type === 'task_created' || evData.type === 'task_state'
    || evData.type === 'dispatch_planning');
}

function _stopRuntimeActorRecovery(cid) {
  const timer = _runtimeRecoveryTimers.get(cid);
  if (timer) clearTimeout(timer);
  _runtimeRecoveryTimers.delete(cid);
}

function _stopGroupEventObserver(cid) {
  const ctrl = _groupObserverCtrls.get(cid);
  if (!ctrl) return;
  _groupObserverCtrls.delete(cid);
  try { ctrl.abort(); } catch (_) {}
}

async function _syncPendingActorsFromRuntime(cid, opts = {}) {
  if (!cid || !isConvPending(cid)) return false;
  const state = pendingConvs.get(cid);
  if (!state || state.aborted) return false;
  // Runtime polling is recovery for renderer reload / lost local controller
  // cases. A live send-stream controller is already the authoritative event
  // source; letting this path finish it can manufacture empty loading bubbles
  // or clear pending in the middle of a plan handoff.
  const allowController = !!opts.allowController;
  // A standalone recovery observer also occupies the controller map. It is
  // not a primary send stream that can deliver replies after we cancel it.
  const activeController = _convChatCtrls.get(cid);
  const hasLiveController = !!state.controller && !!activeController
    && activeController !== _groupObserverReservations.get(cid);
  if (hasLiveController && !allowController) return false;
  const busyRevision = groupBusyConvs.get(cid);
  const loadingEl = state.loadingEl;
  let data = null;
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/runtime`);
    data = await res.json();
  } catch (_) {
    return false;
  }
  if (!data || data.ok === false) return false;
  if (!isConvPending(cid) || pendingConvs.get(cid) !== state || state.aborted) return false;
  const inFlight = Array.isArray(data.in_flight)
    ? data.in_flight.filter(Boolean).map(String)
    : [];
  const hasActiveTurnsField = Array.isArray(data.active_turns);
  const activeTurns = _normaliseActiveTurns(data.active_turns);
  const processing = data.processing === true || inFlight.length > 0 || activeTurns.length > 0;
  if (window.ConversationInfo) {
    try { window.ConversationInfo.refreshFiles(cid, { silent: true }); } catch (_) {}
  }
  if (!processing) {
    if (hasLiveController && (_convChatCtrls.get(cid) !== activeController
        || groupBusyConvs.get(cid) !== busyRevision)) return false;
    // Runtime can be idle while a recovery stream still buffers the terminal
    // reply. Read canonical history before cancelling that stream; otherwise
    // an empty placeholder makes cleanup discard the only delivery path.
    if (!hasLiveController && cid === currentCid) {
      await _recoverObservedConversationHistory(cid);
      if (pendingConvs.get(cid) !== state || state.aborted) return false;
    }
    _stopGroupEventObserver(cid);
    if (hasLiveController) {
      // A terminal host run can stop contributing to sidebar activity while
      // its controller is still delivering the reply and owns stream cleanup.
      if (state.controller === activeController && data.processing === false
          && state.acceptedRunId && state.acceptedRunId === data.settled_run_id) {
        state.sidebarRunSettled = true;
      }
      _latestInFlight.set(cid, []);
      _latestActiveTurns.set(cid, []);
      setGroupConversationBusy(cid, false);
      _updateConvSidebarBadge(cid, false);
      if (cid === currentCid) {
        _syncTaskBoardForRuntimeState(cid);
        _updateConvSendUI(cid);
      }
      return true;
    }
    _latestInFlight.set(cid, []);
    _latestActiveTurns.set(cid, []);
    setGroupConversationBusy(cid, false);
    _updateConvSidebarBadge(cid, false);
    if (cid === currentCid) {
      _settleDanglingActorPlaceholders(cid);
      if (loadingEl && loadingEl.parentElement) _removeEmptyStreamingPlaceholder(loadingEl);
      _syncTaskBoardForRuntimeState(cid);
      _updateConvSendUI(cid);
    }
    _finishStreamingMsg(cid);
    return true;
  }

  setGroupConversationBusy(cid, true);
  _latestInFlight.set(cid, inFlight);
  _latestActiveTurns.set(cid, hasActiveTurnsField ? activeTurns : []);
  _rememberServerFloor(cid, data);
  if (cid === currentCid) _evaluateAutoRecipient(cid);
  _updateConvSidebarBadge(cid, true);
  startPolling(cid);
  if (cid === currentCid) {
    _syncTaskBoardForRuntimeState(cid);
    _updateConvSendUI(cid);
  }
  if (hasLiveController) {
    // Re-arm the bus observer if this snapshot found a live run without one.
    // The primary send stream and this observer are redundant delivery paths;
    // the observer keeps terminal recovery alive if the primary renderer path
    // disconnects. Its reservation makes re-arming idempotent per cid.
    _observeConversationRunFromPlanAction(cid, {
      attachExisting: true,
      allowWithController: true,
    });
  }
  if (!hasLiveController) {
    // Runtime polling can tell us who is working, but it does not carry
    // process/delta events. When the local send-stream was lost (refresh,
    // stale controller state, or reconnect), attach the group event stream
    // so plan-triggered agents keep streaming instead of only appearing
    // after the final history poll.
    _observeConversationRunFromPlanAction(cid, { attachExisting: true });
  }
  if (!inFlight.length && !activeTurns.length) return false;

  // Names/avatars are local data; warm members before revealing so the
  // placeholder does not flash as an unknown agent.
  try { await _refreshGroupMembers(cid); } catch (_) { /* best effort */ }
  if (!isConvPending(cid) || pendingConvs.get(cid) !== state || state.aborted) return false;
  if (cid !== currentCid) return true;
  if (hasActiveTurnsField) {
    const activeCommander = activeTurns.some((t) => t.actor === 'commander');
    if (!activeCommander) _removeEmptyActorPlaceholder(cid, 'commander');
  } else {
    if (!inFlight.includes('commander')) _removeEmptyActorPlaceholder(cid, 'commander');
  }
  const primary = _ensureRuntimeActorPlaceholders(
    cid, loadingEl, activeTurns, inFlight, hasActiveTurnsField,
  );
  if (primary && pendingConvs.get(cid) === state) state.loadingEl = primary;
  return true;
}

function _startRuntimeActorRecovery(cid) {
  if (!cid) return;
  _stopRuntimeActorRecovery(cid);
  let attempts = 0;
  const tick = async () => {
    attempts += 1;
    if (!isConvPending(cid) || pendingConvs.get(cid)?.aborted) {
      _stopRuntimeActorRecovery(cid);
      return;
    }
    const recovered = await _syncPendingActorsFromRuntime(cid, { allowController: true });
    if (!isConvPending(cid) || pendingConvs.get(cid)?.aborted) {
      _stopRuntimeActorRecovery(cid);
      return;
    }
    // Keep this alive for genuinely long plan steps. The timer is tied to
    // pending state and stops as soon as the controller / runtime settles;
    // capping at two minutes stranded long agent runs with a permanent
    // loading bubble after their final message landed on disk.
    if (attempts >= 1800) {
      _stopRuntimeActorRecovery(cid);
      return;
    }
    const delay = recovered ? 1000 : (attempts < 4 ? 250 : 1000);
    _runtimeRecoveryTimers.set(cid, setTimeout(tick, delay));
  };
  _runtimeRecoveryTimers.set(cid, setTimeout(tick, 150));
}

async function _evaluateAutoRecipient(cid) {
  if (!cid || cid !== currentCid) return;
  if (_autoEvalInflight.has(cid)) return;
  _autoEvalInflight.add(cid);
  try {
    // Server-authoritative floor: the composer target is whatever the server's
    // `active_recipient` says (set by the commander's `hand_off_to`), NOT a
    // client-side guess. Empty / commander → clear the auto-target (chip falls
    // back to commander or the user's explicit pick).
    // A pending floor-reset (user chose to return to commander) suppresses the
    // floor until the next send confirms it server-side.
    const floorId = _pendingFloorResetByCid.has(cid) ? '' : (_serverFloorByCid.get(cid) || '');
    if (!floorId) {
      let changed = _autoRecipientByCid.delete(cid);
      // The chip is the routing preview for a mention-less send, and since D9
      // that send routes by the SERVER floor alone (the conversation composer
      // synthesizes no `@` prefix). So the sticky pick is a cache of the floor,
      // not a second source of truth: once the floor is back with the
      // commander, a surviving pick would name an agent the message cannot
      // reach. Observed on-device 2026-08-24 — an agent handback returned the
      // floor and the next message went to the commander while the chip still
      // read the agent's name. Skip only while this client's own floor write is
      // in flight, so an optimistic pick survives its round trip.
      if (!_floorSyncByCid.has(cid) && _recipientByCid[cid]) {
        delete _recipientByCid[cid];
        _saveRecipientMap();
        changed = true;
      }
      if (changed) _renderRecipientChip('conversation');
      return;
    }
    if (_floorSyncByCid.has(cid)) return;
    if (Array.isArray(floorId)) {
      const recipients = floorId.map((id) => id === 'commander' ? { ..._COMMANDER }
        : { kind: 'agent', id, name: _knownGroupActorLabel(cid, id) || id });
      setChatRecipient('conversation', _recipientSet(recipients), { auto: true });
      return;
    }
    const cur = _activeRecipient('conversation');
    if (cur.kind === 'agent' && cur.id === floorId) return;
    // Resolve a display name for the floor agent (roster label, then registry).
    let name = _knownGroupActorLabel(cid, floorId) || '';
    if (!name && typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
      const a = _agentsCache.find((x) => x && x.agent_id === floorId);
      if (a && a.name) name = a.name;
    }
    setChatRecipient('conversation',
      { kind: 'agent', id: floorId, name: name || floorId },
      { auto: true });
  } catch (err) {
    _convLog?.warn?.('auto-recipient evaluate failed', err);
  } finally {
    _autoEvalInflight.delete(cid);
  }
}

function _bindChatHeaderActions() {
  const menuBtn = document.getElementById('chat-header-menu-btn');
  const titleInput = document.getElementById('chat-header-title-input');
  if (menuBtn && menuBtn.dataset.bound !== '1') {
    menuBtn.dataset.bound = '1';
    menuBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!currentCid) return;
      _openConversationActionMenu(menuBtn, currentCid, { renameInHeader: true });
    });
  }
  if (titleInput && titleInput.dataset.bound !== '1') {
    titleInput.dataset.bound = '1';
    if (typeof window.bindNameLimitControl === 'function') {
      window.bindNameLimitControl(titleInput, _CONVERSATION_TITLE_MAX_UNITS);
    }
    let committing = false;
    const commit = async (accept) => {
      if (committing) return;
      const cid = _conversationHeaderRenameCid;
      if (!cid) return;
      committing = true;
      const next = _normaliseConversationTitle(titleInput.value);
      if (!accept || !next) {
        _cancelConversationHeaderRename(cid);
        committing = false;
        return;
      }
      const ok = await _saveConversationTitle(cid, next);
      committing = false;
      if (!ok && _conversationHeaderRenameCid === cid) {
        titleInput.focus();
        titleInput.select();
      }
    };
    titleInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); commit(true); }
      else if (e.key === 'Escape') { e.preventDefault(); commit(false); }
    });
    titleInput.addEventListener('blur', () => commit(true));
  }
  const metaEl = document.getElementById('chat-header-meta');
  if (metaEl && metaEl.dataset.bound !== '1') {
    metaEl.dataset.bound = '1';
    metaEl.addEventListener('click', (e) => {
      const link = e.target.closest && e.target.closest('[data-header-project-id]');
      if (!link) return;
      e.preventDefault();
      e.stopPropagation();
      _openChatHeaderProject(link.dataset.headerProjectId);
    });
    metaEl.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const link = e.target.closest && e.target.closest('[data-header-project-id]');
      if (!link) return;
      e.preventDefault();
      e.stopPropagation();
      _openChatHeaderProject(link.dataset.headerProjectId);
    });
  }
  _refreshChatHeader();
}

/** Header project name → the same project page the sidebar row opens. */
function _openChatHeaderProject(projectId) {
  const pid = String(projectId || '').trim();
  if (!pid || typeof setView !== 'function') return;
  setView('project', pid);
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _bindChatHeaderActions, { once: true });
  } else {
    _bindChatHeaderActions();
  }
}

// Strip a leading `@<name>` token so the mention regex matches the bus
// router's charset. Used to detect whether the user already typed an
// @-prefix that would route somewhere.

// `@commander` / `@指挥官` is a transport-only routing marker. The group bus
// removes it before persisting the user message, but the optimistic bubble is
// painted from the outbound payload before that echo arrives. Mirror the bus's
// reserved-recipient cleanup at the display boundary so live and historical
// bubbles agree without changing the payload used for routing or retry.
function _stripCommanderRoutingMentionsForDisplay(raw) {
  return _splitMarkdownProseCode(String(raw || '')).map((segment) => {
    if (segment.kind === 'code') return segment.text;
    return segment.text.replace(
      /(^|\s|[,，:：。！？!?])@(?:commander|指挥官)(?=$|\s|[,，:：。！？!?])/giu, '$1',
    ).replace(/[ \t]+([,，:：。！？!?])/g, '$1')
      .replace(/[ \t]{2,}/g, ' ').replace(/\n[ \t]+/g, '\n');
  }).join('').trim();
}

// Capture explicit mentions before prefix synthesis; text shape here is the
// output of our own prefix helper, not a guess about the user's intent.
function _commanderMentionDisplayForSend(raw, snapshot, target = 'conversation') {
  if (!_explicitMentionRecipients(raw, target).some((recipient) => recipient.kind === 'commander')) return {};
  const content = _applyRecipientPrefixWithSnapshot(raw, snapshot, target);
  const generated = content === '@commander ' + raw || content === '@commander\n' + raw;
  return { commander_mention_display: generated ? 'hide_generated_prefix' : 'preserve' };
}

function _userMessageDisplayContent(message) {
  if (typeof message.display_text === 'string') return _stripUserStructuralBlocksForDisplay(message.display_text);
  return _stripCommanderRoutingMentionsForDisplay(
    _stripUserStructuralBlocksForDisplay(message.content || ''),
  );
}

function _normaliseRecipientSnapshot(snapshot) {
  const r = _normRecipient(snapshot);
  if (!r) return null;
  return {
    ...r,
    resetFloor: snapshot && snapshot.resetFloor === true,
    preserveFloorSource: snapshot?.preserveFloorSource === true,
    ...(snapshot?.defaultRecipient ? { defaultRecipient: _normRecipient(snapshot.defaultRecipient) } : {}),
  };
}

function _recipientSnapshotForSend(target) {
  const tg = target || 'conversation';
  const r = _recipientSet(_composerMessageRecipients(tg, composerText(_composerRecipientInput(tg)) || '', true));
  const snap = _normaliseRecipientSnapshot(r) || { ..._COMMANDER, resetFloor: false };
  snap.defaultRecipient = { ..._activeRecipient(tg) };
  snap.preserveFloorSource = tg === 'conversation';
  snap.resetFloor = tg === 'conversation'
    && !!currentCid
    && _pendingFloorResetByCid.has(currentCid);
  return snap;
}

function _takeRecipientSnapshotForSend(target, snapshot, cid = currentCid) {
  const tg = target || 'conversation';
  const snap = snapshot || _recipientSnapshotForSend(tg);
  if (tg === 'conversation' && cid && snap.resetFloor) {
    _pendingFloorResetByCid.delete(cid);
  }
  return snap;
}

function _recipientPrefixName(r) {
  if (!r || r.kind !== 'agent' || !r.id) return '';
  let display = '';
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const a = _agentsCache.find((x) => x && x.agent_id === r.id);
    if (a && a.name) display = a.name;
  }
  return display || r.name || r.id;
}

function _prependRecipientMention(text, name) {
  return '@' + name + (/^>/.test(text) ? '\n' : ' ') + text;
}

function _applyRecipientPrefixWithSnapshot(raw, snapshot, target = 'conversation') {
  const text = String(raw || '');
  const snap = _normaliseRecipientSnapshot(snapshot);
  if (!snap) return raw;
  // Already-addressed text and an inherited local floor keep normal routing.
  if (_textCarriesRoutingMention(text, target)) return text;
  if (snap.preserveFloorSource && !snap.resetFloor) {
    const current = _activeRecipient('conversation');
    if (snap.kind === current.kind && snap.id === current.id) return text;
  }
  if (snap.resetFloor) return _prependRecipientMention(text, 'commander');
  if (snap.kind === 'commander') return raw;
  const display = _recipientList(snap).map((r) => r.kind === 'commander' ? 'commander' : _recipientPrefixName(r)).join(' @');
  return display ? _prependRecipientMention(text, display) : raw;
}

function applyRecipientPrefix(raw, target, opts = {}) {
  if (opts && opts.recipientSnapshot) {
    return _applyRecipientPrefixWithSnapshot(raw, opts.recipientSnapshot, target);
  }
  return _applyRecipientPrefixWithSnapshot(raw, _recipientSnapshotForSend(target || 'conversation'), target);
}

if (typeof window !== 'undefined') {
  const initChip = () => {
    _renderRecipientChip();
    _renderQuotePreview();
    // Routing previews settle after a typing burst; send captures current state
    // independently and never depends on this presentation debounce.
    for (const [inputId, tg] of [
      ['chat-input', 'conversation'],
      ['new-chat-input', 'new-chat'],
      ['project-chat-input', 'project'],
    ]) {
      const ta = document.getElementById(inputId);
      if (!ta || ta.dataset.mentionPreviewWired) continue;
      ta.dataset.mentionPreviewWired = '1';
      let previewTimer = 0;
      ta.addEventListener(composerChangeEvent(ta), () => {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(() => {
          _syncComposerRecipientInput(tg);
        }, 180);
      });
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initChip, { once: true });
  } else {
    initChip();
  }
  window.addEventListener('i18n-change', () => { _renderRecipientChip(); _renderQuotePreview(); _refreshChatHeader(); _updateConvInputPlaceholder(currentCid); });
}

// ─── Group-chat translation layer ─────────────────────────────────────────
// Backend now stores GroupMessage{ id, ts, from, to, mentions?, text, ... }.
// Renderer's existing bubble code expects MessageRecord{ role, content, time }.
// Translate at read/stream boundary so we don't have to rewrite every render
// path. `from === 'user'` → role=user; otherwise role=assistant with a
// "from-name" label rendered as a header chip on the bubble.
const GROUP_RESERVED = new Set(['user', 'commander']);

// Commander avatar preference, lazy-loaded cache. Used by the chat row
// renderer — fire one IPC before the first render, then refresh this
// cache on every subsequent update. `null` = not loaded / unavailable;
// the render layer falls back to the default itself.
let _commanderAvatarCache = null;
function _normalizeCommanderAvatar(avatar) {
  const fallback = (typeof COMMANDER_DEFAULT !== 'undefined' && COMMANDER_DEFAULT)
    ? COMMANDER_DEFAULT
    : { icon: 'crown', color: 'gold' };
  return {
    icon: fallback.icon || 'crown',
    color: avatar?.color || fallback.color || 'gold',
  };
}
function _commanderAvatar() {
  return _commanderAvatarCache || _normalizeCommanderAvatar(null);
}
async function _ensureCommanderAvatarLoaded() {
  if (_commanderAvatarCache) return _commanderAvatarCache;
  try {
    const res = await window.orkas.invoke('prefs.getCommanderAvatar');
    if (res?.ok && res.avatar) {
      _commanderAvatarCache = _normalizeCommanderAvatar(res.avatar);
    }
  } catch (_) { /* fall back to default */ }
  return _commanderAvatarCache || _normalizeCommanderAvatar(null);
}
function setCommanderAvatarCache(avatar) {
  if (avatar && avatar.color) {
    _commanderAvatarCache = _normalizeCommanderAvatar(avatar);
  }
}
function _isAgentActor(fromId) {
  return !!fromId && !GROUP_RESERVED.has(String(fromId));
}

function _isActorDetailTarget(fromId) {
  const id = String(fromId || '');
  return id === 'commander' || _isAgentActor(id);
}

function _actorLinkAttrs(fromId) {
  return _isActorDetailTarget(fromId)
    ? ` data-actor-agent-id="${escapeHtml(String(fromId))}" role="button" tabindex="0"`
    : '';
}

async function _openActorAgentDetail(actorId) {
  const aid = String(actorId || '').trim();
  if (!_isActorDetailTarget(aid)) return;
  const returnTarget = (typeof _captureAgentDetailReturnTarget === 'function')
    ? _captureAgentDetailReturnTarget()
    : null;
  if (aid === 'commander') {
    if (typeof openAgentDetail === 'function') await openAgentDetail('commander', { returnTarget });
    else if (typeof selectAgent === 'function') await selectAgent('commander');
    return;
  }
  try {
    const res = await apiFetch(`/api/agents/${encodeURIComponent(aid)}`);
    const data = await res.json();
    if (!data?.ok || !data?.agent) {
      // Agent was deleted / renamed / never installed under this uid — the
      // user clicked an actor header or chip but there is no detail to open. Keep
      // them on the entry page and explain why instead of silently dropping
      // the click.
      _convLog.warn('open message actor: agent not found', { agent_id: aid });
      uiToast(t('agents.agent_not_found'), { variant: 'warning' });
      return;
    }
  } catch (err) {
    const msg = String(err && err.message || err);
    _convLog.warn('open message actor failed', { agent_id: aid, error: msg });
    try { await uiAlert(t('chat.unknown_error') + ': ' + msg); } catch (_) {}
    return;
  }
  if (typeof openAgentDetail === 'function') await openAgentDetail(aid, { returnTarget });
  else if (typeof selectAgent === 'function') await selectAgent(aid);
}

function _hydrateActorHeaderLinks(root) {
  if (!root) return;
  const links = root.querySelectorAll('[data-actor-agent-id]');
  for (const el of links) {
    if (el.dataset.actorLinkBound === '1') continue;
    el.dataset.actorLinkBound = '1';
    if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      _openActorAgentDetail(el.dataset.actorAgentId);
    });
    el.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      _openActorAgentDetail(el.dataset.actorAgentId);
    });
  }
}

function _decorateActorHeader(root, actorId) {
  if (!root) return;
  const aid = String(actorId || '');
  const linkable = _isActorDetailTarget(aid);
  const targets = [
    root.querySelector('.chat-msg-header .chat-msg-from'),
    root.querySelector('.chat-msg-header .avatar-circle'),
  ].filter(Boolean);
  for (const el of targets) {
    if (linkable) {
      el.dataset.actorAgentId = aid;
      el.classList.add('is-agent-link');
      if (el.classList.contains('avatar-circle')) el.classList.add('is-clickable');
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
    } else {
      delete el.dataset.actorAgentId;
      el.classList.remove('is-agent-link');
      if (el.classList.contains('avatar-circle')) el.classList.remove('is-clickable');
      el.removeAttribute('role');
      el.removeAttribute('tabindex');
      delete el.dataset.actorLinkBound;
    }
  }
  if (linkable) _hydrateActorHeaderLinks(root);
}

/** Render the message row avatar. `fromId` is known to be non-'user'. */
function _renderActorAvatarHtml(fromId) {
  if (fromId === 'commander') {
    const a = _commanderAvatar();
    return renderAvatarHtml(a.icon, a.color, { size: 28, seed: 'commander' });
  }
  // The global agents registry takes priority — it's always the current
  // truth. The per-group member cache is just a join-time snapshot and
  // does not follow rename / avatar changes, so it serves as fallback
  // for legacy conversations whose agent has since been deleted from
  // the registry.
  let icon, color;
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const a = _agentsCache.find((x) => x && x.agent_id === fromId);
    if (a) { icon = a.icon; color = a.color; }
  }
  if (!icon || !color) {
    const members = _groupMembersCache.get(currentCid);
    if (members) {
      const m = members.find((x) => x.id === fromId);
      if (m) { icon = icon || m.icon; color = color || m.color; }
    }
  }
  return renderAvatarHtml(icon, color, {
    size: 28,
    seed: fromId || 'agent',
    clickable: _isActorDetailTarget(fromId),
    dataAttrs: _isActorDetailTarget(fromId) ? { 'actor-agent-id': String(fromId) } : {},
  });
}
/** Resolve an actor id (commander / user / agent_id) to a human-readable
 *  display name. **Never returns the raw agent_id** — UI shouldn't expose
 *  hex strings to the user. Global registry is checked first so renames
 *  reflect immediately in old conversations; per-conv roster (a join-time
 *  snapshot) is the fallback for agents the registry no longer knows about
 *  (deleted agents whose old chats still need a label). */
function _groupActorLabel(fromId) {
  if (fromId === 'user') return null;
  if (fromId === 'commander') return t('chat.from_commander');
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const a = _agentsCache.find((x) => x && x.agent_id === fromId);
    if (a && a.name) return a.name;
  }
  const cached = _groupMembersCache.get(currentCid);
  if (cached) {
    const a = cached.find((x) => x.id === fromId);
    if (a && a.name) return a.name;
  }
  // Last resort: never leak the id. Show a neutral placeholder; the chip
  // will repaint as soon as the cache catches up (state_changed handler
  // refreshes _groupMembersCache).
  return t('chat.from_agent_unknown');
}
const _groupMembersCache = new Map(); // cid → Actor[]
async function _refreshGroupMembers(cid) {
  if (!cid) return [];
  try {
    const res = await apiFetch(_membersRequestUrl(cid));
    const data = await res.json();
    if (data?.ok && Array.isArray(data.actors)) {
      _groupMembersCache.set(cid, data.actors);
      if (cid === currentCid) refreshChatComposer('chat-input');
      _refreshActorPlaceholders(cid);
      _refreshMountedConversationActorIdentities(cid);
      // Chat header's actor stack reads from the same cache. Without this
      // call the header's avatars don't appear on first open (the
      // `onEnterConversationView → _refreshChatHeader` call fires before
      // this async fetch lands), and stale ones don't repaint after `@`.
      if (cid === currentCid) {
        try { _renderRecipientChip('conversation'); } catch (_) { /* not yet bound */ }
        try { _refreshChatHeader(); } catch (_) { /* not yet bound */ }
      }
      // Roster change can flip the inline "create agent" button visibility:
      // a freshly @-mentioned agent joins members.json before it streams a
      // reply, and the button must hide as soon as that happens.
      if (cid === currentCid) {
        try { _ensureConvCreateAgentInline(); } catch (_) { /* non-fatal */ }
      }
      return data.actors;
    }
  } catch (_) { /* non-fatal */ }
  return _groupMembersCache.get(cid) || [];
}

/** Repaint identity-only chrome after a cold Agent/member lookup completes.
 *  Message content is already mounted from the bounded history response and
 *  must never wait for these secondary catalogs. */
function _refreshMountedConversationActorIdentities(cid, actorId = '') {
  if (!cid || cid !== currentCid) return;
  const container = document.getElementById('chat-history');
  if (!container) return;
  const rows = container.querySelectorAll('.chat-message.assistant[data-from-actor]');
  for (const row of rows) {
    const id = String(row?.dataset?.fromActor || '');
    if (!id || (actorId && id !== actorId)) continue;
    const label = _groupActorLabel(id);
    if (!label) continue;
    const name = row.querySelector('.chat-msg-header .chat-msg-from');
    if (name) name.textContent = label;
    const avatarSlot = row.querySelector('.chat-msg-header [data-role="from-avatar"]');
    if (avatarSlot) avatarSlot.innerHTML = _renderActorAvatarHtml(id);
    _decorateActorHeader(row, id);
  }
}

function _rememberGroupActor(cid, actor) {
  if (!cid || !actor || !actor.id) return;
  const existing = _groupMembersCache.get(cid) || [];
  const idx = existing.findIndex((x) => x && x.id === actor.id);
  const next = existing.slice();
  if (idx >= 0) next[idx] = { ...next[idx], ...actor };
  else next.push(actor);
  _groupMembersCache.set(cid, next);
  if (cid === currentCid) refreshChatComposer('chat-input');
  _refreshActorPlaceholders(cid, actor.id);
  if (cid === currentCid) {
    try { _refreshChatHeader(); } catch (_) { /* not yet bound */ }
  }
}

// Read-side normalizer: jsonl records written before the multi-edit
// migration carry singular `created_agent`; new ones carry plural
// `created_agents`. Returns the array, or `null` when neither field is set.
function _normalizeCreatedAgents(gm) {
  if (!gm) return null;
  if (Array.isArray(gm.created_agents) && gm.created_agents.length) return gm.created_agents;
  if (gm.created_agent && gm.created_agent.agent_id) return [gm.created_agent];
  return null;
}
function _normalizeCreatedSkills(gm) {
  if (!gm) return null;
  if (Array.isArray(gm.created_skills) && gm.created_skills.length) return gm.created_skills;
  if (gm.created_skill && gm.created_skill.skill_id) return [gm.created_skill];
  return null;
}

function _groupMessageSystemKind(gm) {
  const explicit = String(gm?.system_kind || gm?._system_kind || '');
  if (explicit) return explicit;
  // Compatibility for interruption rows written by the first release that
  // persisted them without an explicit discriminator. `model_text` is a
  // stable host-authored English protocol string regardless of UI locale.
  const modelText = String(gm?.model_text || '');
  if (modelText.startsWith('The previous assistant run was interrupted by an application exit or crash')) {
    return 'reply_interrupted';
  }
  return '';
}

// An interruption status is useful while the old turn is genuinely stopped.
// Once the same actor continues without another visible user message, the
// status has been superseded and must not remain as a second assistant bubble.
// Keep this record-level pass shared by cold history, polling and reconcile so
// those paths agree about which persisted rows should have DOM nodes.
function _collapseSupersededInterruptionRecords(records) {
  if (!Array.isArray(records) || !records.length) return [];
  const out = [];
  const pendingByActor = new Map();
  for (const gm of records) {
    if (!gm) continue;
    const actor = String(gm.from || gm._from || '');
    const isUser = actor === 'user' || gm.role === 'user';
    if (isUser) {
      pendingByActor.clear();
      out.push(gm);
      continue;
    }
    if (_groupMessageSystemKind(gm) === 'reply_interrupted') {
      let previous = null;
      for (let index = out.length - 1; index >= 0; index -= 1) {
        if (out[index] != null) {
          previous = out[index];
          break;
        }
      }
      const previousActor = String(previous?.from || previous?._from || '');
      const previousCompletedTurn = previous?.turn_end === true
        || !!String(previous?.source_message_id || '').trim();
      if (previous
        && previousActor === actor
        && previousCompletedTurn
        && _groupMessageSystemKind(previous) !== 'reply_interrupted') {
        // Compatibility for older builds that recovered a lagging `running`
        // state after this actor's complete terminal reply was already durable.
        // The status row is false recovery residue, not a second reply.
        continue;
      }
      const previousIndex = pendingByActor.get(actor);
      if (previousIndex !== undefined) out[previousIndex] = null;
      pendingByActor.set(actor, out.length);
      out.push(gm);
      continue;
    }
    const supersededIndex = pendingByActor.get(actor);
    if (supersededIndex !== undefined) {
      out[supersededIndex] = null;
      pendingByActor.delete(actor);
    }
    out.push(gm);
  }
  return out.filter(Boolean);
}

// Client-side identity for an optimistic user bubble. The bus echoes it back on
// the persisted record (`GroupMessage.client_msg_id`), which is what lets the
// renderer claim the exact node it painted. Never used for assistant messages —
// those are identified by `msg.id` once persisted, and by their segment key
// while streaming.
let _clientMsgIdSeq = 0;
function _newClientMsgId() {
  _clientMsgIdSeq += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `c${Date.now().toString(36)}${_clientMsgIdSeq.toString(36)}${rand}`;
}

function _messageDisplayProjection(message, cid = currentCid) {
  const role = message.role === 'assistant' ? 'assistant' : 'user';
  const rawContent = message.content || '';
  const visibleContent = role === 'user' && typeof message.display_text === 'string'
    ? message.display_text : rawContent;
  const isHtmlSnippet = typeof visibleContent === 'string' && visibleContent.startsWith('<');
  // New user messages carry an authored display projection; legacy messages
  // still hide transport-only Commander markers. Retry keeps rawContent.
  // Assistant messages get a defensive structural-block strip covering
  // `<agent>` / `<agent-input-form>` / `<agent-input-submission>` in case the
  // backend's extractor missed a format variant (see
  // `_stripSurvivingStructuralBlocks` in strip-structural-blocks.js).
  let displayContent = visibleContent;
  if (!isHtmlSnippet) {
    if (role === 'user') {
      displayContent = _userMessageDisplayContent(message);
    }
    else if (role === 'assistant') displayContent = _stripSurvivingStructuralBlocks(rawContent);
  }
  const contentHtml = isHtmlSnippet
    ? sanitizeHtml(rawContent)
    : `<div class="markdown-body">${_renderMessageMarkdown(displayContent)}</div>`;
  return { contentHtml, isHtmlSnippet, displayContent };
}

// The bus publishes turn_end on the live envelope, while older durable records
// retain the host's runtime end receipt instead. Neither streamed answer text
// nor a segment_end receipt proves that the actor's whole turn has settled.
function _isTerminalGroupHistoryRecord(gm) {
  if (!gm || !(gm.id || gm._msg_id) || gm.from === 'user' || gm._from === 'user' || gm.dispatch) return false;
  if (gm.turn_end === true || gm._turn_end === true) return true;
  return Array.isArray(gm.process) && gm.process.some((item) => {
    const evt = item?.type === 'event' || item?.type === 'progress' ? item.event : null;
    return evt?.stream === 'runtime' && evt.data?.phase === 'end';
  });
}

function _messageDisplayTime(message) {
  const ms = message?.ts_ms;
  return Number.isSafeInteger(ms) && Math.abs(ms) <= 8640000000000000
    ? new Date(ms).toISOString() : message?.ts || message?.time || '';
}

function _legacyMessageWallTime(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value);
}

function _formatMessageTime(value) {
  return _legacyMessageWallTime(value) ? value.slice(0, 16).replace('T', ' ') : formatTime(value);
}

function _sortHistoryMessages(messages) {
  // A legacy wall clock supplies no reliable order against an absolute time.
  // The persisted history order remains authoritative for mixed pages.
  return messages.some(message => _legacyMessageWallTime(message?.time))
    ? messages : messages.sort((a, b) => _msTs(a?.time) - _msTs(b?.time));
}

function _groupMsgToLegacy(gm) {
  if (!gm || typeof gm !== 'object') return gm;
  if (gm.role !== undefined) return gm; // already legacy shape
  const fromId = String(gm.from || 'user');
  const role = fromId === 'user' ? 'user' : 'assistant';
  // Prepend a "from-name" header so user can tell who sent each message.
  // Skip for `user` (their own messages) and `commander` (default reply
  // source — labeling every commander msg is noise; UI accent color tells).
  let body = gm.display_phase === 'commentary' ? '' : String(gm.text || '');
  let label = '';
  if (fromId !== 'user' && fromId !== 'commander') {
    label = _groupActorLabel(fromId) || fromId;
  }
  const out = {
    role,
    content: body,
    ...(gm.display_phase ? { display_phase: gm.display_phase } : {}),
    ...(fromId === 'user' && typeof gm.display_text === 'string' ? { display_text: gm.display_text } : {}),
    time: _messageDisplayTime(gm) || new Date().toISOString(),
    _from: fromId,
    _msg_id: gm.id,
    ...(gm.region_batch_id ? { region_batch_id: gm.region_batch_id } : {}),
    ...(gm.region_item ? { region_item: gm.region_item } : {}),
    _render_key: _messageRenderKey(gm),
    ...(gm.client_msg_id ? { _client_msg_id: gm.client_msg_id } : {}),
    ...(label ? { _from_label: label } : {}),
    ...(Array.isArray(gm.attachments) && gm.attachments.length ? { attachments: gm.attachments } : {}),
    ...(Array.isArray(gm.produced) && gm.produced.length ? { produced: gm.produced } : {}),
    ...(gm.run_facts && typeof gm.run_facts === 'object' ? { run_facts: gm.run_facts } : {}),
    ...(Array.isArray(gm.references) && gm.references.length ? { references: gm.references } : {}),
    ...(role === 'user' && Array.isArray(gm.todo_cards) && gm.todo_cards.length ? { todo_cards: gm.todo_cards } : {}),
    ...(gm.form ? { form: gm.form } : {}),
    ...(gm.cli_question ? { cli_question: gm.cli_question } : {}),
    ...(gm.cli_answer ? { cli_answer: gm.cli_answer } : {}),
    ...(_normalizeCreatedAgents(gm) ? { created_agents: _normalizeCreatedAgents(gm) } : {}),
    ...(_normalizeCreatedSkills(gm) ? { created_skills: _normalizeCreatedSkills(gm) } : {}),
    ...(Array.isArray(gm.saved_tasks) && gm.saved_tasks.length ? { saved_tasks: gm.saved_tasks } : {}),
    ...(Array.isArray(gm.artifacts) && gm.artifacts.length ? { artifacts: gm.artifacts } : {}),
    ...(Array.isArray(gm.marketplace_requests) && gm.marketplace_requests.length ? { marketplace_requests: gm.marketplace_requests } : {}),
    ...(Array.isArray(gm.app_nav_requests) && gm.app_nav_requests.length ? { app_nav_requests: gm.app_nav_requests } : {}),
    ...(gm.plan_announcement ? { _plan_announcement: true } : {}),
    ...(Array.isArray(gm.process) && gm.process.length ? { process: gm.process } : {}),
    ...(Array.isArray(gm.process_parts) && gm.process_parts.length ? { process_parts: gm.process_parts } : {}),
    ...(Array.isArray(gm._narration) && gm._narration.length ? { _narration: gm._narration } : {}),
    ...(gm.turn_id ? { _turn_id: gm.turn_id } : {}),
    ...(_isTerminalGroupHistoryRecord(gm) ? { _turn_end: true } : {}),
    ...(gm.failure_kind ? { failure_kind: gm.failure_kind } : {}),
    ...(gm.failure_code ? { failure_code: gm.failure_code } : {}),
    ...(_groupMessageSystemKind(gm) ? { _system_kind: _groupMessageSystemKind(gm) } : {}),
    ...(Number.isSafeInteger(gm._history_index) ? { _history_index: gm._history_index } : {}),
  };
  return out;
}


function _syncRenderedGroupMessageIdentity(el, message) {
  if (!el || !message) return;
  const msgId = message.id || message._msg_id;
  if (msgId && !el.dataset.msgId) el.dataset.msgId = String(msgId);
  const from = message.from || message._from;
  if (from && !el.dataset.fromActor) el.dataset.fromActor = String(from);
  if (from === 'user' && window.ChatTodoQuote && (el.dataset.todoCards || message.todo_cards?.length)) {
    const cards = Array.isArray(message.todo_cards) ? message.todo_cards.slice(0, 10) : [];
    const stamp = cards.length ? JSON.stringify(cards) : '';
    if (stamp !== (el.dataset.todoCards || '')) {
      const bubble = el.querySelector('.chat-bubble');
      if (bubble) {
        bubble.querySelector('.chat-todo-card-list')?.remove();
        if (stamp) {
          bubble.insertAdjacentHTML('afterbegin', window.ChatTodoQuote.cardsHtml(cards));
          el.dataset.todoCards = stamp;
          window.ChatTodoQuote.hydrate(el);
        } else delete el.dataset.todoCards;
      }
    }
  }
  const turnId = message.turn_id || message.turnId || message._turn_id;
  if (turnId && !el.dataset.turnId) el.dataset.turnId = String(turnId);
  _stampTurnEndRow(el, { turn_id: turnId }, _isTerminalGroupHistoryRecord(message));
  const systemKind = message.system_kind || message._system_kind;
  if (systemKind && !el.dataset.systemKind) el.dataset.systemKind = String(systemKind);
  const failureKind = message.failure_kind || message._failure_kind;
  if (failureKind) el.dataset.failureKind = String(failureKind);
  const failureCode = message.failure_code || message._failure_code;
  if (failureCode) el.dataset.failureCode = String(failureCode);
  const tsInput = _messageDisplayTime(message);
  if (tsInput) {
    if (_legacyMessageWallTime(tsInput)) el.dataset.legacyWallTime = '1';
    else delete el.dataset.legacyWallTime;
    const activitySortAfter = Number(el.dataset.activitySortAfter || 0);
    el.dataset.ts = String(Math.max(
      _msTs(tsInput),
      Number.isFinite(activitySortAfter) ? activitySortAfter : 0,
    ));
    const parent = el.parentElement;
    if (parent && !el.dataset.legacyWallTime && !_isTimestampPositionCorrect(parent, el)) {
      _insertByTimestamp(parent, el);
    }
  }
  _syncBubbleReferenceActionState(el);
  window.RegionQuestions?.decorate(el, message, el.dataset.billingCid || currentCid);
}

/** Locate the node a record already occupies. Identity only: the persisted id,
 * then the record's render key (which a live segment or an optimistic user
 * bubble already carries). The old fallback matched on
 * sender+second-resolution-timestamp+text hash, which two genuinely different
 * replies can share — it needed its own guard against collapsing them. */
function _findRenderedGroupMessage(container, message, exclude = null) {
  if (!container || !message) return null;
  const msgId = message.id || message._msg_id;
  if (msgId) {
    const existingById = container.querySelector(
      `.chat-message[data-msg-id="${CSS.escape(String(msgId))}"]`,
    );
    if (existingById && existingById !== exclude) return existingById;
  }
  const renderKey = message._render_key || _messageRenderKey(message);
  if (!renderKey) return null;
  for (const candidate of container.querySelectorAll(
    `.chat-message[data-render-key="${CSS.escape(String(renderKey))}"]`,
  )) {
    if (candidate === exclude) continue;
    // A key can be reused across attempts of one turn (retry resumes under the
    // same `turn_id`). Once both sides carry a persisted id, identity is
    // authoritative: a different id is a different reply, not a duplicate.
    const candidateId = candidate.dataset.msgId || '';
    if (msgId && candidateId && candidateId !== String(msgId)) continue;
    return candidate;
  }
  return null;
}

// ─── Chat attachments (pending-send pool per cid) ─────────────────────────
// User picks files via "+" → we upload them to `<cid>/` and remember them in
// this Map. On send we hand the filenames to the server; on success the list
// for that cid is cleared (per-message granularity). Each entry is
// {name, displayName?, kind, bytes, dataUrl?, sha256?, reused?}. `name` is the
// real attachment-pool filename; `displayName` is the stable composer label.

const _chatAttachments = new Map();   // cid → Array<{name, displayName?, kind, bytes, dataUrl?, sha256?, reused?}>
let _chatAttachmentSelectionSequence = 0;
// Attachment bytes live in the main process while composer chips live in this
// renderer. Track mutations from their earliest async boundary so Send cannot
// snapshot an empty chip list while file hashing, native picking, importing, or
// deletion is still in flight.
const _chatAttachmentOperations = new Map(); // cid → active mutation count
const _chatAttachmentRevisions = new Map();  // cid → monotonically increasing state revision
const _chatAttachmentSendLocks = new Map();  // cid → release function for this send

// Draft cid used by the commander (new-chat) tab — files land in a local-only
// draft pool until the user hits send, at which point the backend adopts that
// dir into the freshly-minted conversation cid (see `adoptDraftAttachments`).
const DRAFT_CID = 'main_chat';

const CHAT_ATTACH_ACCEPT = [
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.jsonl', '.ndjson', '.rst', '.tex', '.srt', '.vtt', '.json', '.yaml', '.yml', '.log',
  '.html', '.htm', '.xml', '.toml', '.ini', '.conf',
  '.py', '.pyi', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat', '.rb', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.css', '.scss', '.less',
  '.sql', '.graphql', '.gql',
  '.pdf', '.docx', '.docm', '.xlsx', '.xlsm', '.xls', '.pptx', '.pptm',
  '.zip',
  '.blend', '.glb', '.gltf', '.obj', '.fbx', '.stl', '.ply', '.usd', '.usda', '.usdc', '.usdz',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.mp4', '.webm', '.mov', '.m4v', '.ogv',
  '.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.flac',
];

const CHAT_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
const CHAT_VIDEO_EXTS = ['.mp4', '.webm', '.mov', '.m4v', '.ogv'];
const CHAT_AUDIO_EXTS = ['.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.flac'];
const ORKAS_FILE_DRAG_MIME = 'application/x-orkas-file';

function _chatFileIconHtml(name, kind) {
  if (typeof window !== 'undefined' && typeof window.fileKindIconHtml === 'function') return window.fileKindIconHtml(name, kind);
  return '';
}

function _chatAttachExtOf(name) {
  const i = (name || '').lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
}

function _chatAttachKindFromExt(ext) {
  if (CHAT_IMAGE_EXTS.includes(ext)) return 'image';
  if (CHAT_VIDEO_EXTS.includes(ext)) return 'video';
  if (CHAT_AUDIO_EXTS.includes(ext)) return 'audio';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx' || ext === '.docm') return 'docx';
  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xls') return 'spreadsheet';
  if (ext === '.pptx' || ext === '.pptm') return 'presentation';
  if (ext === '.zip') return 'archive';
  if (['.blend', '.glb', '.gltf', '.obj', '.fbx', '.stl', '.ply', '.usd', '.usda', '.usdc', '.usdz'].includes(ext)) return 'model';
  return 'text';
}

function _chatAttachTargetOf(cid) {
  if (cid === DRAFT_CID) return 'new_chat';
  if (typeof cid === 'string' && cid.startsWith('projchat-')) return 'project';
  if (typeof cid === 'string' && cid.startsWith('agent-edit-')) return 'agent_edit';
  if (typeof cid === 'string' && cid.startsWith('skill-edit-')) return 'skill_edit';
  return 'conversation';
}

function _chatAttachBaseName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p || '');
}

function _chatAttachHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function _chatAttachSha256(buf) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle || typeof subtle.digest !== 'function') return '';
  const digest = await subtle.digest('SHA-256', buf);
  return _chatAttachHex(digest);
}

// Only closed, content-free diagnostics enter the aggregate terminal. Never
// derive codes from translated errors, filenames, paths or exception messages.

async function _chatAttachPrepareUploadFiles(cid, fileList) {
  const files = Array.from(fileList || []);
  const rejected = [];
  const prepared = [];
  const seenHashes = new Set(
    _chatAttachList(cid)
      .map((item) => item && item.sha256 ? `${Number(item.bytes) || 0}:${item.sha256}` : '')
      .filter(Boolean),
  );

  for (const file of files) {
    const ext = _chatAttachExtOf(file.name);
    if (!CHAT_ATTACH_ACCEPT.includes(ext)) {
      rejected.push(t('chat.attach_unsupported', { name: file.name }));
      continue;
    }

    // Path imports bypass this route and keep the larger native video allowance.
    const maxMB = 200;
    if (file.size > maxMB * 1024 ** 2) {
      const reason = t('chat.attach_too_large', { size: maxMB + ' MB' });
      rejected.push(t('chat.attach_upload_fail', { name: file.name, reason }));
      continue;
    }

    let buf;
    let sha256 = '';
    try {
      buf = await file.arrayBuffer();
    } catch (err) {
      rejected.push(t('chat.attach_upload_fail', { name: file.name, reason: err.message || t('chat.attach_upload_generic_fail') }));

      continue;
    }
    try { sha256 = await _chatAttachSha256(buf); }
    catch (_) { sha256 = ''; }

    const key = sha256 ? `${buf.byteLength}:${sha256}` : '';
    if (key && seenHashes.has(key)) continue;
    if (key) seenHashes.add(key);
    prepared.push({ file, ext, buf, sha256 });
  }

  return { prepared, rejected };
}

// Build the `chat-media://` URL for serving an attachment's raw bytes to an
// <img> or <video>. The main-process handler enforces uid + path safety; we
// just URL-encode both path segments here.
function _chatMediaUrl(cid, name) {
  return `chat-media://cid/${encodeURIComponent(cid)}/${encodeURIComponent(name)}`;
}

function _chatAttachList(cid) {
  return _chatAttachments.get(cid) || [];
}

function _chatAttachRevision(cid) {
  return _chatAttachmentRevisions.get(cid) || 0;
}

function _chatAttachMarkMutation(cid) {
  _chatAttachmentRevisions.set(cid, _chatAttachRevision(cid) + 1);
}

// Pending files in the displaced composer must not be reused by this editor.
function _queueAttachmentOptions(cid) {
  if (typeof _queueComposerEditFor !== 'function') return {};
  const previous = _queueComposerEditFor(cid)?.previous?.attachments;
  return previous?.length ? { displacedNames: previous.map(item => item.name) } : {};
}

function _chatAttachBeginOperation(cid) {
  if (!cid || _chatAttachmentSendLocks.has(cid)) return null;
  _chatAttachmentOperations.set(cid, (_chatAttachmentOperations.get(cid) || 0) + 1);
  // A refresh that started before this operation must not replace its future
  // placeholder/result with an older server snapshot.
  _chatAttachMarkMutation(cid);
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const remaining = Math.max(0, (_chatAttachmentOperations.get(cid) || 0) - 1);
    if (remaining) _chatAttachmentOperations.set(cid, remaining);
    else _chatAttachmentOperations.delete(cid);
  };
}

function _chatAttachHasPendingWork(cid) {
  if ((_chatAttachmentOperations.get(cid) || 0) > 0) return true;
  return _chatAttachList(cid).some((item) => item && (
    item.status === 'uploading' || item.status === 'deleting'
  ));
}

function _chatAttachIsSending(cid) {
  return _chatAttachmentSendLocks.has(cid);
}

function _chatAttachTryBeginSend(cid) {
  if (!cid || _chatAttachmentSendLocks.has(cid) || _chatAttachHasPendingWork(cid)) return null;
  const release = () => {
    if (_chatAttachmentSendLocks.get(cid) === release) _chatAttachmentSendLocks.delete(cid);
  };
  _chatAttachmentSendLocks.set(cid, release);
  // Invalidate refreshes that started before the send snapshot. They must not
  // repaint an older attachment list while the draft is being adopted/sent.
  _chatAttachMarkMutation(cid);
  return release;
}

function _cancelChatSendPreflight(cid) {
  const release = _chatAttachmentSendLocks.get(cid);
  if (!release || release.dispatched) return;
  release.cancelled = true;
  _chatAttachMarkMutation(cid);
  release();
}

function _chatAttachItemsFromServer(cid, infos) {
  const existing = new Map(
    _chatAttachList(cid)
      .filter((item) => item && item.name)
      .map((item) => [String(item.name), item]),
  );
  return _chatAttachOrderItems(Array.isArray(infos) ? infos : [], _chatAttachPreferredNames(cid))
    .filter((info) => info && info.name)
    .map((info) => {
      const previous = existing.get(String(info.name)) || {};
      const dataUrl = previous.dataUrl || (
        info.kind === 'image' || info.kind === 'video' || info.kind === 'audio'
          ? _chatMediaUrl(cid, info.name)
          : null
      );
      return {
        ...previous,
        name: info.name,
        displayName: previous.displayName || info.name,
        kind: info.kind,
        bytes: info.bytes,
        dataUrl,
        status: 'ready',
      };
    });
}

// Membership comes from storage; relative order belongs to the user's selection.
// Unknown recovered files follow known chips without displacing their ordinals.
function _chatAttachOrderItems(items, names, key = 'name') {
  const remaining = new Map(items.filter((item) => item && item[key]).map((item) => [String(item[key]), item]));
  const ordered = [];
  for (const name of names) {
    if (!remaining.has(String(name))) continue;
    ordered.push(remaining.get(String(name)));
    remaining.delete(String(name));
  }
  return ordered.concat(Array.from(remaining.values()));
}

function _chatAttachOrderKey(cid) {
  const uid = typeof currentUserId === 'string' ? currentUserId : '';
  return uid && cid ? `attachment_order:${JSON.stringify([uid, cid])}` : '';
}

function _chatAttachSavedOrder(cid) {
  try {
    const key = _chatAttachOrderKey(cid);
    const saved = key ? JSON.parse(localStorage.getItem(key) || '[]') : [];
    // Legacy arrays carry order only. They never authorize restoring history.
    const order = Array.isArray(saved) ? saved : saved?.names;
    if (Array.isArray(order)) {
      const names = order.filter(name => typeof name === 'string' && name).slice(0, 20);
      const reused = Array.isArray(saved.reused) ? saved.reused.slice(0, 20).filter(name => names.includes(name)) : [];
      return { names, reused };
    }
  } catch (_) {}
  return { names: [], reused: [] };
}

function _chatAttachPreferredNames(cid) {
  const local = _chatAttachList(cid);
  return local.length ? local.map(item => item.name) : _chatAttachSavedOrder(cid).names;
}

async function _chatAttachSnapshotForSend(cid, opts = {}) {
  if (!cid || _chatAttachHasPendingWork(cid)) return { ok: false, reason: 'busy' };
  const localSelection = _chatAttachList(cid);
  const selectedNames = new Set((opts.requireServerMatch && !localSelection.length
    ? _chatAttachPreferredNames(cid) : localSelection.map(item => item?.name)).filter(Boolean));
  if (!selectedNames.size) return { ok: true, items: [], names: [] };
  const revision = _chatAttachRevision(cid);
  try {
    // A stopped or queued message can refer to files absent from the
    // pending list. Only those explicit references may use the full pool.
    const reused = new Set(localSelection.filter(item => !opts.requireServerMatch && item.reused)
      .map(item => item.name));
    const server = [];
    for (const all of [false, true]) {
      if (all ? !reused.size : reused.size === selectedNames.size) continue;
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/attachments${all ? '?scope=all' : ''}`);
      const data = await res.json();
      if (!data || data.ok === false || data.readIncomplete || !Array.isArray(data.items)) {
        _convLog.warn('attachment send snapshot rejected', { failure_stage: 'list' });
        return { ok: false, reason: 'attachment_sync_failed' };
      }
      if (_chatAttachRevision(cid) !== revision || _chatAttachHasPendingWork(cid)) {
        return { ok: false, reason: 'busy' };
      }
      for (const item of data.items) {
        if (selectedNames.has(item?.name) && reused.has(item.name) === all) server.push(item);
      }
    }
    const items = _chatAttachItemsFromServer(cid, server);
    const serverNames = new Set(items.map(item => item.name));
    const missing = localSelection.filter(item => (item.status === 'ready' || item.reused) && !serverNames.has(item.name));
    if (missing.length) {
      _convLog.warn('attachment send snapshot mismatch', {
        missing_count: missing.length,
      });
      return { ok: false, reason: 'attachment_sync_mismatch' };
    }

    _convLog.info('attachment send snapshot ready', {
      local_count: localSelection.length,
      server_pending_count: items.length - reused.size,
      recovered_count: localSelection.length ? 0 : items.length,
      reused_count: reused.size,
    });
    _chatAttachSet(cid, items);
    return { ok: true, items, names: items.map((item) => item.name) };
  } catch (err) {
    _convLog.warn('attachment send snapshot failed', {
      error_type: err && typeof err === 'object' ? 'Error' : typeof err,
    });
    return { ok: false, reason: 'attachment_sync_failed' };
  }
}

function _chatAttachSet(cid, items) {
  // Reserve a batch before any file reads/picker/import await; completion time
  // must never determine where its chips appear relative to later additions.
  items = items.map((item) => Number.isFinite(item.selectionBatch) ? item : {
    ...item, selectionBatch: ++_chatAttachmentSelectionSequence, selectionIndex: 0,
  }).sort((a, b) => a.selectionBatch - b.selectionBatch || (a.selectionIndex || 0) - (b.selectionIndex || 0));
  _chatAttachments.set(cid, items);
  try {
    const key = _chatAttachOrderKey(cid);
    if (key) {
      const names = items.map(item => item.name).slice(0, 20);
      // Queue edits have their own marker. Only an explicit ready selection
      // may bring a history file back into an ordinary draft after relaunch.
      const editing = typeof _isQueueItemEditing === 'function' && _isQueueItemEditing(cid);
      const reused = editing ? [] : items.filter(item => item.reused && item.status === 'ready').map(item => item.name);
      if (reused.length) {
        const ready = items.filter(item => item.status === 'ready').map(item => item.name).slice(0, 20);
        localStorage.setItem(key, JSON.stringify({ names: ready, reused: reused.slice(0, 20) }));
      } else if (names.length) localStorage.setItem(key, JSON.stringify(names));
      else localStorage.removeItem(key);
    }
  } catch (_) { /* Storage may be unavailable; in-memory order still applies. */ }
  if (typeof _persistQueueComposerEditState === 'function') _persistQueueComposerEditState(cid, { attachments: items });
  _chatAttachMarkMutation(cid);
  _chatAttachRenderChips(cid);
  window.VideoCanvas?.attachmentsChanged?.(cid);
  if (cid && cid === currentCid && window.ConversationInfo) {
    window.ConversationInfo.refreshAttachments(cid, { items });
  }
}

async function _chatAttachDeleteItemFile(cid, item) {
  if (!item || item.status === 'uploading') return false;
  if (item.reused || _queueAttachmentOptions(cid).displacedNames?.includes(item.name)) return true;
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/attachments?name=${encodeURIComponent(item.name)}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (!data || data.ok === false) {
      _convLog.warn('delete attachment rejected', { failure_stage: 'delete' });
      return false;
    }
    return true;
  } catch (err) {
    _convLog.warn('delete attachment failed', {
      error_type: err && typeof err === 'object' ? 'Error' : typeof err,
    });
    return false;
  }
}

async function _chatAttachClear(cid, opts = {}) {
  const deleteFiles = !!(opts && opts.deleteFiles);
  // Always revoke blob preview URLs, not only when deleting files. The sent
  // bubble re-renders attachments via persistent chat-media:// URLs, so the
  // upload-time blob: preview is unreachable after a send — without revoking,
  // every sent image/audio attachment pins its full bytes in the Blob registry
  // for the renderer's lifetime (100 screenshots ≈ hundreds of MB).
  const items = _chatAttachList(cid).slice();
  for (const item of items) {
    if (item && item.dataUrl && item.dataUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(item.dataUrl); } catch (_) { /* ignore */ }
    }
    if (deleteFiles) await _chatAttachDeleteItemFile(cid, item);
  }
  _chatAttachments.delete(cid);
  try {
    const key = _chatAttachOrderKey(cid);
    if (key) localStorage.removeItem(key);
  } catch (_) {}
  _chatAttachMarkMutation(cid);
  _chatAttachRenderChips(cid);
  if (cid && cid === currentCid && window.ConversationInfo) {
    window.ConversationInfo.refreshAttachments(cid, { items: [] });
  }
}

// cid → DOM host id for the chip row. Draft cid (commander tab) renders into the
// new-chat panel; any real cid renders into the active conversation panel
// only when it matches currentCid (stale states for other cids stay in the
// Map but aren't painted).
function _chatAttachHostIdFor(cid) {
  if (cid === DRAFT_CID) return 'new-chat-attachments';
  if (cid && cid === currentCid) return 'chat-attachments';
  if (typeof cid === 'string' && cid.startsWith('agent-edit-')) return 'agents-chat-attachments';
  if (typeof cid === 'string' && cid.startsWith('skill-edit-')) return 'skills-chat-attachments';
  // Project drafts share one chip row. An offscreen import updates its draft
  // without repainting the project the user is currently composing in.
  if (typeof cid === 'string' && cid.startsWith('projchat-') && _isProjectSelected(cid.slice('projchat-'.length))) {
    return 'project-chat-attachments';
  }
  return null;
}

function _chatAttachRenderChips(cid) {
  const targetCid = cid || currentCid;
  const hostId = _chatAttachHostIdFor(targetCid);
  if (!hostId) return;
  const host = document.getElementById(hostId);
  if (!host) return;
  const items = _chatAttachList(targetCid);
  if (!items.length) {
    host.style.display = 'none';
    host.innerHTML = '';
    return;
  }
  host.style.display = '';
  host.innerHTML = items.map((it, i) => {
    const displayName = it.displayName || it.name;
    const icon = it.kind === 'image'
      ? (it.dataUrl ? `<img class="chat-attach-thumb" src="${it.dataUrl}" alt="">` : _chatFileIconHtml(displayName, it.kind))
      : _chatFileIconHtml(displayName, it.kind);
    const label = escapeHtml(displayName);
    const busy = it.status === 'uploading' || it.status === 'deleting';
    const errored = it.status === 'error';
    const klass = `chat-attach-chip${busy ? ' is-uploading' : ''}${errored ? ' is-error' : ''}`;
    const overlay = busy ? `<span class="chat-attach-spinner" aria-label="${escapeHtml(t('chat.attach_uploading'))}"></span>` : '';
    const previewDisabled = it.status === 'ready' && it.name ? '' : ' disabled';
    const removable = !busy;   // × stays clickable when errored so user can clear
    const removeBtn = removable
      ? `<button data-action-tooltip type="button" class="chat-attach-remove" data-idx="${i}" title="" aria-label="${escapeHtml(t('chat.attach_remove_title'))}">×</button>`
      : '';
    return `
      <span class="${klass}" data-idx="${i}" title="${label}">
        <button type="button" class="chat-attach-preview" data-idx="${i}" aria-label="${label}"${previewDisabled}>
          <span class="chat-attach-icon">${icon}</span>
          <span class="chat-attach-label">${label}</span>
        </button>
        ${overlay}
        ${removeBtn}
      </span>`;
  }).join('');
  host.querySelectorAll('.chat-attach-preview:not(:disabled)').forEach((el) => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = Number(el.dataset.idx);
      await _chatAttachOpenPreview(targetCid, _chatAttachList(targetCid)[idx]);
    });
  });
  host.querySelectorAll('.chat-attach-remove').forEach((el) => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = Number(el.dataset.idx);
      await _chatAttachRemove(targetCid, idx);
    });
  });
}

async function _chatAttachOpenPreview(cid, item, sourceElement) {
  if (!cid || !item || item.status !== 'ready' || !item.name) return;
  if (typeof openChatFileViewer !== 'function') return;
  const displayName = item.displayName || item.name;
  try {
    const res = await window.orkas.invoke('attachments.absPath', { cid, name: item.name });
    if (!res || !res.ok || !res.path) {
      _convLog.warn('attachments.absPath pending preview failed', {
        failure_stage: 'resolve',
      });
      _showFileMissingToast(displayName);
      return;
    }
    await openChatFileViewer(res.path, displayName, { cid, ...(sourceElement ? { sourceElement } : {}) });
  } catch (err) {
    _convLog.warn('attachments.absPath pending preview threw', {
      error_type: err && typeof err === 'object' ? 'Error' : typeof err,
    });
    _showFileMissingToast(displayName);
  }
}

async function _chatAttachRemove(cid, idx) {
  const items = _chatAttachList(cid).slice();
  const item = items[idx];
  if (!item) return;
  const finishOperation = _chatAttachBeginOperation(cid);
  if (!finishOperation) {
    await uiAlert(t('chat.attach_send_in_progress'));
    return;
  }
  // Revoke object URLs we minted locally for image previews.
  const originalStatus = item.status;
  items[idx] = { ...item, status: 'deleting' };
  _chatAttachSet(cid, items);
  try {
    // Only delete files this chip created. Reused files can belong to earlier
    // messages, so removing the pending chip must leave the original on disk.
    const deleted = await _chatAttachDeleteItemFile(cid, item);
    if (!deleted) {
      const current = _chatAttachList(cid).slice();
      const currentIdx = current.findIndex((candidate) => candidate === items[idx]
        || (candidate && candidate.name === item.name && candidate.status === 'deleting'));
      if (currentIdx >= 0) current[currentIdx] = { ...current[currentIdx], status: originalStatus || 'ready' };
      _chatAttachSet(cid, current);
      await uiAlert(t('chat.attach_remove_failed'));
      return;
    }
    if (item.dataUrl && item.dataUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(item.dataUrl); } catch (_) { /* ignore */ }
    }
    const current = _chatAttachList(cid).slice();
    const currentIdx = current.findIndex((candidate) => candidate && candidate.name === item.name);
    if (currentIdx >= 0) current.splice(currentIdx, 1);
    _chatAttachSet(cid, current);
  } finally {
    finishOperation();
  }
}

function _chatAttachReplaceByTempId(cid, tempId, patch) {
  const items = _chatAttachList(cid).slice();
  const idx = items.findIndex((it) => it.tempId === tempId);
  if (idx < 0) return;
  if (patch === null) {
    // Drop the entry entirely (error path).
    if (items[idx].dataUrl && items[idx].dataUrl.startsWith('blob:')) {
      URL.revokeObjectURL(items[idx].dataUrl);
    }
    items.splice(idx, 1);
  } else {
    const next = { ...items[idx], ...patch };
    const dupIdx = next.name
      ? items.findIndex((it, i) => i !== idx && it.name === next.name && it.status !== 'uploading')
      : -1;
    if (dupIdx >= 0) {
      const removeIdx = Math.max(idx, dupIdx);
      if (items[removeIdx].dataUrl && items[removeIdx].dataUrl.startsWith('blob:')) {
        try { URL.revokeObjectURL(items[removeIdx].dataUrl); } catch (_) { /* ignore */ }
      }
      if (idx < dupIdx) items[idx] = next;
      items.splice(removeIdx, 1);
    } else {
      items[idx] = next;
    }
  }
  _chatAttachSet(cid, items);
}

async function _chatAttachUpload(cid, fileList, source = 'drop') {
  const finishOperation = _chatAttachBeginOperation(cid);
  if (!finishOperation) {
    await uiAlert(t('chat.attach_send_in_progress'));
    return;
  }
  try {
    return await _chatAttachUploadCore(cid, fileList, source);
  } finally {
    finishOperation();
  }
}

// Composer drop / paste entry. Genuine OS files (drag-and-drop from the
// desktop, files pasted from Finder / Explorer) resolve to a local path
// inside preload and are copied by main, so their bytes never cross IPC as
// base64; only path-less Files (clipboard image data, browser drags) keep the
// byte upload. Both routes paint the same placeholder chip, are bounded by the
// same main-side per-kind caps and hash dedupe.
async function _chatAttachUploadCore(cid, fileList, source) {
  const selectionBatch = ++_chatAttachmentSelectionSequence;

  const rejected = [];

  const accepted = [];
  for (const file of Array.from(fileList || [])) {
    if (!CHAT_ATTACH_ACCEPT.includes(_chatAttachExtOf(file.name))) {
      rejected.push(t('chat.attach_unsupported', { name: file.name }));

      continue;
    }
    accepted.push(file);
  }
  const selection = new Map(accepted.map((file, selectionIndex) => [file, { selectionBatch, selectionIndex }]));
  const local = _chatAttachStartLocalImport(cid, accepted, selection);
  const byteFiles = accepted.filter((_file, index) => !local.resolved.has(index));
  const [localOutcome, byteOutcome] = await Promise.all([
    _chatAttachSettleLocalImport(cid, local, rejected),
    _chatAttachUploadBytes(cid, byteFiles, rejected, selection),
  ]);
  if (!localOutcome.attempted && !byteOutcome.attempted) {
    if (rejected.length) uiAlert(t('chat.attach_rejected_prefix', { list: rejected.join('\n') }));
    return;
  }

  if (rejected.length) {
    uiAlert(t('chat.attach_rejected_prefix', { list: rejected.join('\n') }));
  }
}

function _chatAttachNewTempId() {
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// Path route. Preload reports which Files resolved to a path synchronously
// (before main copies anything) so their chips appear at once; main returns
// one result per resolved index. `resolved` maps index → placeholder.
function _chatAttachStartLocalImport(cid, files, selection) {
  const resolved = new Map();
  if (!files.length || !window.orkas || typeof window.orkas.importLocalFiles !== 'function') {
    return { resolved, promise: null };
  }
  let promise = null;
  try {
    promise = window.orkas.importLocalFiles('conversation', files, {
      cid, ..._queueAttachmentOptions(cid),
      onResolved: (indexes) => {
        const current = _chatAttachList(cid).slice();
        for (const index of Array.isArray(indexes) ? indexes : []) {
          const file = files[index];
          if (!file || resolved.has(index)) continue;
          const kind = _chatAttachKindFromExt(_chatAttachExtOf(file.name));
          const tempId = _chatAttachNewTempId();
          let localPreview = null;
          if (kind === 'image' || kind === 'audio') {
            try { localPreview = URL.createObjectURL(file); } catch (_) { /* ignore */ }
          }
          current.push({
            ...selection.get(file),
            tempId, name: file.name, displayName: file.name, kind, bytes: file.size || 0,
            dataUrl: localPreview, sha256: '', status: 'uploading',
          });
          resolved.set(index, { tempId, file });
        }
        if (resolved.size) _chatAttachSet(cid, current);
      },
    });
  } catch (_) {
    promise = null;
  }
  return { resolved, promise };
}

async function _chatAttachSettleLocalImport(cid, local, rejected) {
  const outcome = { attempted: local.resolved.size, uploaded: 0 };
  if (!local.resolved.size) {
    if (local.promise && typeof local.promise.catch === 'function') local.promise.catch(() => {});
    return outcome;
  }
  const fail = (ph, reason, keepErrorChip) => {
    _chatAttachReplaceByTempId(cid, ph.tempId, keepErrorChip ? { status: 'error' } : null);
    rejected.push(t('chat.attach_upload_fail', {
      name: ph.file.name,
      reason: reason || t('chat.attach_upload_generic_fail'),
    }));

  };
  let data;
  try {
    data = await local.promise;
  } catch (err) {
    // Main may have copied a file before the reply was lost. Keep an error
    // chip so the send preflight reconciles against the authoritative pending
    // list instead of silently losing it (same as the byte route).
    for (const ph of local.resolved.values()) fail(ph, err && err.message, true);
    return outcome;
  }
  const results = data && data.ok !== false && Array.isArray(data.files) ? data.files : [];
  const byIndex = new Map();
  for (const r of results) {
    if (r && Number.isInteger(r.index)) byIndex.set(r.index, r);
  }
  for (const [index, ph] of local.resolved) {
    const r = byIndex.get(index);
    if (!r || !r.ok || !r.info || !r.info.name) {
      fail(ph, r && r.error, false);
      continue;
    }
    outcome.uploaded += 1;
    // Keep the local blob URL for image / audio previews (same as the byte
    // route); the hash lets a later identical drop or paste dedupe locally.
    _chatAttachReplaceByTempId(cid, ph.tempId, {
      name: r.info.name,
      displayName: ph.file.name,
      kind: r.info.kind,
      bytes: r.info.bytes,
      reused: !!r.reused,
      sha256: typeof r.sha256 === 'string' ? r.sha256 : '',
      status: 'ready',
    });
  }
  return outcome;
}

// Byte route (path-less Files only). Unchanged contract: hash before painting
// so one paste of several identical blobs never flashes duplicate chips, then
// upload every placeholder in parallel.
async function _chatAttachUploadBytes(cid, files, rejected, selection) {
  const outcome = { attempted: 0, uploaded: 0 };
  if (!files.length) return outcome;
  const prepared = await _chatAttachPrepareUploadFiles(cid, files);
  for (const message of prepared.rejected) rejected.push(message);
  if (!prepared.prepared.length) return outcome;

  // ── Step 1: show placeholders after client-side hash dedupe ───────────
  // Hashing before painting chips prevents one add/drop action with several
  // identical files from flashing duplicate thumbnails above the composer.
  const placeholders = [];
  const current = _chatAttachList(cid).slice();
  for (const item of prepared.prepared) {
    const { file, ext, buf, sha256 } = item;
    const kind = _chatAttachKindFromExt(ext);
    const tempId = _chatAttachNewTempId();
    let localPreview = null;
    if (kind === 'image' || kind === 'audio') {
      try { localPreview = URL.createObjectURL(file); } catch (_) { /* ignore */ }
    }
    const entry = {
      ...selection.get(file),
      tempId, name: file.name, displayName: file.name, kind, bytes: file.size || 0,
      dataUrl: localPreview, sha256, status: 'uploading',
    };
    current.push(entry);
    placeholders.push({ tempId, file, ext, buf, sha256 });
  }
  _chatAttachSet(cid, current);
  outcome.attempted = placeholders.length;

  // ── Step 2: upload all in parallel; rendering is already done ─────────
  let uploadFailed = 0;
  await Promise.all(placeholders.map(async (ph) => {
    try {
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/attachments/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent(ph.file.name),
        },
        ..._queueAttachmentOptions(cid),
        body: ph.buf,
      });
      const data = await res.json();
      if (!data.ok) {
        _chatAttachReplaceByTempId(cid, ph.tempId, null);
        uploadFailed += 1;
        rejected.push(t('chat.attach_upload_fail', { name: ph.file.name, reason: data.error || t('chat.attach_upload_generic_fail') }));

        return;
      }
      const info = data.info;
      // Keep the local blob URL for image previews — no need for a second
      // roundtrip to fetch a dataUrl the server would just base64 back.
      _chatAttachReplaceByTempId(cid, ph.tempId, {
        name: info.name,
        displayName: ph.file.name,
        kind: info.kind,
        bytes: info.bytes,
        reused: !!data.reused,
        sha256: ph.sha256,
        status: 'ready',
      });
    } catch (err) {
      // The main process may have committed the bytes before the response was
      // interrupted. Keep an error chip so the send preflight can reconcile
      // against the authoritative pending list instead of silently losing it.
      _chatAttachReplaceByTempId(cid, ph.tempId, { status: 'error' });
      uploadFailed += 1;
      rejected.push(t('chat.attach_upload_fail', { name: ph.file.name, reason: err.message || t('chat.attach_upload_generic_fail') }));

    }
  }));
  outcome.uploaded = Math.max(0, placeholders.length - uploadFailed);
  return outcome;
}

async function _chatAttachPickAndUpload(cid, source = 'picker') {
  if (!cid) return;
  const finishOperation = _chatAttachBeginOperation(cid);
  if (!finishOperation) {
    await uiAlert(t('chat.attach_send_in_progress'));
    return;
  }
  try {
    return await _chatAttachPickAndUploadCore(cid, source);
  } finally {
    finishOperation();
  }
}

async function _chatAttachPickAndUploadCore(cid, source) {
  const selectionBatch = ++_chatAttachmentSelectionSequence;
  let data;
  try {
    data = await window.orkas.invoke('conversations.attachments.pickAndUpload', { cid, ..._queueAttachmentOptions(cid) });
  } catch (err) {
    _convLog.warn('native attachment picker failed', {
      error_type: err && typeof err === 'object' ? 'Error' : typeof err,
    });
    data = { ok: false, code: err && err.code };
  }
  if (!data || data.ok === false) {

    await uiAlert(t('chat.attach_upload_generic_fail'));
    return;
  }
  if (data && data.cancelled) {
    return;
  }
  const picked = Array.isArray(data && data.items) ? data.items : [];
  const failed = Array.isArray(data && data.failed) ? data.failed : [];
  if (picked.length) {
    const current = _chatAttachList(cid).slice();
    for (const item of picked) {
      const info = item && item.info;
      if (!info || !info.name) continue;
      const existing = current.find((it) => it.name === info.name && it.status !== 'uploading');
      if (existing) {
        if (selectionBatch < existing.selectionBatch) {
          existing.selectionBatch = selectionBatch;
          existing.selectionIndex = picked.indexOf(item);
        }
        continue;
      }
      current.push({
        selectionBatch, selectionIndex: picked.indexOf(item),
        tempId: `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: info.name,
        displayName: item.displayName || info.name,
        kind: info.kind,
        bytes: info.bytes || 0,
        dataUrl: (info.kind === 'image' || info.kind === 'audio') ? _chatMediaUrl(cid, info.name) : '',
        reused: !!item.reused,
        status: 'ready',
      });
    }
    _chatAttachSet(cid, current);
  }
  if (failed.length) {
    const list = failed.map((x) => t('chat.attach_upload_fail', {
      name: x.name || '',
      reason: x.error || t('chat.attach_upload_generic_fail'),
    }));
    await uiAlert(t('chat.attach_rejected_prefix', { list: list.join('\n') }));
  }
}

function _chatAttachInternalDragItems(dataTransfer) {
  if (!dataTransfer || !dataTransfer.types) return [];
  let hasInternal = false;
  for (let i = 0; i < dataTransfer.types.length; i++) {
    if (dataTransfer.types[i] === ORKAS_FILE_DRAG_MIME) {
      hasInternal = true;
      break;
    }
  }
  if (!hasInternal) return [];
  let raw = '';
  try { raw = dataTransfer.getData(ORKAS_FILE_DRAG_MIME); }
  catch (_) { return []; }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .map((item) => ({
        path: typeof item?.path === 'string' ? item.path : '',
        name: typeof item?.name === 'string' ? item.name : '',
      }))
      .filter((item) => item.path);
  } catch (_) {
    return [];
  }
}

async function _chatAttachImportPaths(cid, entries, source = 'internal_drop') {
  const files = Array.isArray(entries) ? entries.filter((it) => it && it.path) : [];
  if (!files.length) return;
  const finishOperation = _chatAttachBeginOperation(cid);
  if (!finishOperation) {
    await uiAlert(t('chat.attach_send_in_progress'));
    return;
  }
  try {
    return await _chatAttachImportPathsCore(cid, files, source);
  } finally {
    finishOperation();
  }
}

async function _chatAttachImportPathsCore(cid, files, source) {
  const selectionBatch = ++_chatAttachmentSelectionSequence;

  const placeholders = [];
  const current = _chatAttachList(cid).slice();
  for (const item of files) {
    const displayName = item.name || _chatAttachBaseName(item.path);
    const ext = _chatAttachExtOf(displayName);
    const kind = _chatAttachKindFromExt(ext);
    const tempId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    current.push({
      selectionBatch, selectionIndex: placeholders.length,
      tempId,
      name: displayName,
      displayName,
      kind,
      bytes: 0,
      dataUrl: null,
      status: 'uploading',
    });
    placeholders.push({ tempId, path: item.path, name: displayName });
  }
  _chatAttachSet(cid, current);

  const rejected = [];

  let uploadFailed = 0;
  await Promise.all(placeholders.map(async (ph) => {
    try {
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/attachments/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: ph.path, name: ph.name, ..._queueAttachmentOptions(cid) }),
      });
      const data = await res.json();
      if (!data.ok) {
        _chatAttachReplaceByTempId(cid, ph.tempId, null);
        uploadFailed += 1;
        rejected.push(t('chat.attach_upload_fail', { name: ph.name, reason: data.error || t('chat.attach_upload_generic_fail') }));

        return;
      }
      const info = data.info;
      _chatAttachReplaceByTempId(cid, ph.tempId, {
        name: info.name,
        displayName: ph.name,
        kind: info.kind,
        bytes: info.bytes,
        dataUrl: (info.kind === 'image' || info.kind === 'video' || info.kind === 'audio') ? _chatMediaUrl(cid, info.name) : null,
        reused: !!data.reused,
        status: 'ready',
      });
    } catch (err) {
      _chatAttachReplaceByTempId(cid, ph.tempId, null);
      uploadFailed += 1;
      rejected.push(t('chat.attach_upload_fail', { name: ph.name, reason: err.message || t('chat.attach_upload_generic_fail') }));

    }
  }));

  if (rejected.length) {
    uiAlert(t('chat.attach_rejected_prefix', { list: rejected.join('\n') }));
  }
}

window.addChatAttachmentsFromPaths = async function addChatAttachmentsFromPaths(cid, entries) {
  return _chatAttachImportPaths(cid || currentCid, entries, 'external_import');
};

// Add an already-imported attachment (from a KB "ask the commander about this
// file" action) to a draft pool's chips. The file is imported server-side into
// the draft cid's pool; here we just surface it as a ready chip.
function _addReadyDraftAttachment(cid, info, selectionBatch) {
  if (!info || !info.name) return;
  const items = _chatAttachList(cid).slice();
  // The storage owner can reuse the same pending file across Library imports.
  // Match upload completion: one stored attachment owns one removable chip.
  const existing = items.find((item) => item.name === info.name && item.status !== 'uploading');
  if (existing) {
    if (selectionBatch < existing.selectionBatch) {
      existing.selectionBatch = selectionBatch;
      existing.selectionIndex = 0;
      _chatAttachSet(cid, items);
    }
    return;
  }
  items.push({
    selectionBatch, selectionIndex: 0,
    name: info.name,
    displayName: info.displayName || info.name,
    kind: info.kind,
    bytes: info.bytes,
    dataUrl: (info.kind === 'image' || info.kind === 'video' || info.kind === 'audio') ? _chatMediaUrl(cid, info.name) : null,
    reused: !!info.reused,
    status: 'ready',
  });
  _chatAttachSet(cid, items);
}

// Exposed for the KB "ask the commander about this file" menu actions
// (contexts.js / project-detail.js). Imports the KB file into `draftCid`'s pool
// server-side via `channel`, runs `afterNavigate` (navigation must happen BEFORE
// the chip render so it lands in the now-visible composer), then surfaces the
// draft chip. No conversation is created — the user's first message creates it
// and adopts the draft attachments.
window.COMMANDER_DRAFT_CID = DRAFT_CID;
window.attachKbFileToDraft = async function attachKbFileToDraft(channel, payload, draftCid, afterNavigate) {
  const selectionBatch = ++_chatAttachmentSelectionSequence;
  const finishOperation = _chatAttachBeginOperation(draftCid);
  let stage = 'draft_lock';
  try {
    if (!finishOperation) throw new Error(t('chat.attach_send_in_progress'));
    stage = 'ipc_request';
    const data = await window.orkas.invoke(channel, { ...(payload || {}), cid: draftCid, ..._queueAttachmentOptions(draftCid) });
    if (!data || !data.ok) {
      const error = new Error((data && data.error) || 'failed');
      error.failure_stage = data && data.failure_stage;
      error.failure_kind = data && data.failure_kind;
      throw error;
    }
    stage = 'navigation';
    if (typeof afterNavigate === 'function') afterNavigate();
    stage = 'draft_render';
    _addReadyDraftAttachment(draftCid, data.info, selectionBatch);
  } catch (error) {
    const safeStage = error && error.failure_stage;
    const safeKind = error && error.failure_kind;
    const failure_stage = ['input_validation', 'source_resolve', 'attachment_import'].includes(safeStage) ? safeStage : stage;
    const failure_kind = ['not_found', 'permission_denied', 'disk_full'].includes(safeKind) ? safeKind : 'operation_failed';
    // Keep the UI's original message; diagnostics receive only the enums.
    const wrapped = new Error((error && error.message) || String(error));
    wrapped.failure_stage = failure_stage;
    wrapped.failure_kind = failure_kind;
    _convLog.warn('library attachment failed', { failure_stage, failure_kind });
    throw wrapped;
  } finally {
    if (finishOperation) finishOperation();
  }
};

// The task browser saves a page capture into this task's pending attachments
// (main, `uploadAttachment`); these surface it as a ready chip and let the
// browser number its annotations from the chips already in the input.
window.addChatDraftAttachment = function addChatDraftAttachment(cid, info) {
  _addReadyDraftAttachment(cid, info, ++_chatAttachmentSelectionSequence);
};
window.chatDraftAttachmentNames = function chatDraftAttachmentNames(cid) {
  return _chatAttachList(cid).map((item) => String(item.name || ''));
};

async function _chatAttachRefreshFromServer(cid) {
  // Navigation restores this selection from the edit marker. Pending files
  // include the displaced draft and omit reused queued-message attachments;
  // reconcile the selected files at save time instead of replacing the editor.
  if (typeof _isQueueItemEditing === 'function' && _isQueueItemEditing(cid)) {
    return { ok: true, items: _chatAttachList(cid) };
  }
  const startedAt = performance.now();
  // Restore the exact draft before the first await. An immediate edit or
  // send must see the same selection, even if the inventory is slow.
  if (!_chatAttachList(cid).length) {
    const saved = _chatAttachSavedOrder(cid);
    if (saved.reused.length) {
      _chatAttachSet(cid, saved.names.map(name => ({
        name, reused: saved.reused.includes(name), status: 'ready',
      })));
    }
  }
  const revision = _chatAttachRevision(cid);
  const local = _chatAttachList(cid);
  const selected = local.some(item => item.reused)
    ? new Set(local.map(item => item.name)) : null;
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/attachments${selected ? '?scope=all' : ''}`);
    const data = await res.json();
    if (!data.ok || data.readIncomplete || !Array.isArray(data.items)) {
      _convLog.warn('refresh attachments rejected', { failure_stage: 'list' });
      return { ok: false, error: 'attachment_sync_failed' };
    }
    if (_chatAttachRevision(cid) !== revision || _chatAttachHasPendingWork(cid)) {
      return { ok: true, stale: true };
    }
    const items = _chatAttachItemsFromServer(cid,
      selected ? data.items.filter(item => selected.has(item?.name)) : data.items);
    // Keep missing selections removable and let send recheck them. Dropping
    // a chip here would turn a failed restore into a text-only submission.
    if (selected && items.length !== selected.size) return { ok: false, error: 'attachment_sync_failed' };
    _chatAttachSet(cid, items);
    _convLog.info('conversation detail attachments ready', {
      ms: Math.round(performance.now() - startedAt),
      count: items.length,
    });
    return { ok: true, items };
  } catch (err) {
    _convLog.warn('refresh attachments failed', {
      error_type: err && typeof err === 'object' ? 'Error' : typeof err,
    });
    return { ok: false, error: 'attachment_sync_failed' };
  }
}

function _renderMessageAttachmentChip(name, cid) {
  const cidAttr = cid ? ` data-attach-cid="${escapeHtml(cid)}"` : '';
  const previewDisabled = cid ? '' : ' disabled';
  const kind = _chatAttachKindFromExt(_chatAttachExtOf(name));
  const label = escapeHtml(name);
  const icon = kind === 'image' && cid
    ? `<img class="chat-attach-thumb" src="${_chatMediaUrl(cid, name)}" alt="" />`
    : _chatFileIconHtml(name, kind);
  return `<span class="chat-attach-chip chat-msg-attach" data-attach-name="${label}"${cidAttr} title="${label}">
      <button type="button" class="chat-attach-preview" aria-label="${label}"${previewDisabled}>
        <span class="chat-attach-icon">${icon}</span>
        <span class="chat-attach-label">${label}</span>
      </button>
    </span>`;
}

function _renderMessageAttachmentsHtml(names, cid) {
  const items = names.map(name => _renderMessageAttachmentChip(name, cid));
  return `<div class="chat-msg-attachments">${items.join('')}</div>`;
}

// ── Produced files (assistant messages only) ─────────────────────────────
// Files written by the LLM via write_file / create_pdf.
// Chips use the same visual language as attachments; clicking opens an
// in-app preview overlay (chat-file-viewer.js) that renders the file's
// final form (PDF / Office / HTML / markdown / text) or falls through to a dialog
// offering "open the containing folder" for unsupported kinds.

function _iconForProduced(name) {
  return _chatFileIconHtml(name);
}

function _producedBaseName(absPath) {
  const p = String(absPath || '');
  return p.split(/[\\/]/).pop() || p;
}

// Compare produced media by decoded absolute path, never by URL string: the
// main process percent-encodes `!'()*` in a generated media URL while the
// renderer's own `_normalizeLocalMediaSrc` leaves them alone, so the same file
// can legitimately carry two unequal URLs. Path comparison is exact (no case
// folding) — a case-differing duplicate only costs one redundant preview.
function _producedMediaPathKey(absPath) {
  return String(absPath || '').replace(/\\/g, '/');
}

// Local media this bubble already presents. The model is still instructed to
// embed `chat-media://` markdown itself (the local browser and file tool guidance), so
// a compliant reply must not gain a second copy of the same file below it.
function _bubbleRenderedMediaPaths(bubble) {
  const shown = new Set();
  if (!bubble || typeof bubble.querySelectorAll !== 'function') return shown;
  if (typeof _chatMediaLocalPathFromUrl !== 'function') return shown;
  bubble.querySelectorAll('img[src], video[src], audio[src]').forEach((el) => {
    const abs = _chatMediaLocalPathFromUrl(el.getAttribute('src'));
    if (abs) shown.add(_producedMediaPathKey(abs));
  });
  return shown;
}

// Host-rendered preview for produced image / video / audio.
//
// Presentation used to depend on the model pasting a `chat-media://` markdown
// link for its own output: it complied sometimes, so the same generated image
// showed a player in one turn and a bare grey chip in the next. The host
// already holds the path and the kind at this point, so it renders the preview
// itself and the model's markdown becomes a bonus rather than the only path.
//
// Element shapes come from utils.js so these are the *same* previews markdown
// produces — one style family, one lightbox/floating-player wiring, one error
// and lazy-load behaviour. `chat-media://local` responses carry
// `Cache-Control: no-cache` + ETag (main/util/http-range.ts), so a regenerated
// file at the same path revalidates without a renderer-invented cache token.
function _renderProducedMediaHtml(absPaths, alreadyShown) {
  if (typeof _normalizeLocalMediaSrc !== 'function') return '';
  const blocks = [];
  for (const raw of absPaths) {
    const abs = String(raw || '');
    if (!abs || alreadyShown.has(_producedMediaPathKey(abs))) continue;
    const base = _producedBaseName(abs);
    const kind = _chatAttachKindFromExt(_chatAttachExtOf(base));
    if (kind !== 'image' && kind !== 'video' && kind !== 'audio') continue;
    const src = _normalizeLocalMediaSrc(abs);
    // A path the renderer cannot turn into a servable URL comes back unchanged;
    // rendering it would produce a player that can never load.
    if (!src || src === abs) continue;
    if (kind === 'image') blocks.push(_markdownImageHtml(src, base, ''));
    else if (kind === 'video') blocks.push(_markdownVideoHtml(src, base, ''));
    else blocks.push(_markdownAudioHtml(src, base, ''));
  }
  return blocks.length ? `<div class="chat-msg-produced-media">${blocks.join('')}</div>` : '';
}

const _PRODUCED_PACKAGE_MANIFEST = 'artifact.json';
const _PRODUCED_PACKAGE_META_NAMES = [_PRODUCED_PACKAGE_MANIFEST, 'orkas-app.json'];
const _PRODUCED_PACKAGE_PAGE_EXTS = ['.html', '.htm'];
const _PRODUCED_PACKAGE_READABLE_EXTS = ['.md', '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx'];
const _PRODUCED_PACKAGE_RUNTIME_EXTS = ['.css', '.js', '.mjs', '.map', '.woff', '.woff2', '.ttf', '.otf'];

function _producedSupportingFlags(paths) {
  const rows = paths.map((raw) => {
    const full = String(raw || '').replace(/\\/g, '/');
    const cut = full.lastIndexOf('/');
    const name = full.slice(cut + 1).toLowerCase();
    return { listed: !!name, dir: cut < 0 ? '' : full.slice(0, cut), name, ext: _chatAttachExtOf(name) };
  });
  // A package root is a listed manifest with a page listed right beside it.
  const roots = rows
    .filter(row => row.name === _PRODUCED_PACKAGE_MANIFEST
      && rows.some(other => other.dir === row.dir && _PRODUCED_PACKAGE_PAGE_EXTS.includes(other.ext)))
    .map(row => row.dir);
  if (!roots.length) return rows.map(() => false);
  const flags = rows.map((row) => {
    if (!row.listed) return false;
    // Innermost root wins, so a nested package keeps its own top level. An
    // empty root is a package at the top of a member's relative layout.
    const root = roots
      .filter(dir => !dir || row.dir === dir || row.dir.startsWith(dir + '/'))
      .sort((a, b) => b.length - a.length)[0];
    if (root === undefined) return false;
    if (_PRODUCED_PACKAGE_PAGE_EXTS.includes(row.ext) || _PRODUCED_PACKAGE_READABLE_EXTS.includes(row.ext)) return false;
    if (_PRODUCED_PACKAGE_RUNTIME_EXTS.includes(row.ext)) return true;
    // Media and data beside the page stay prominent (an exported image can be
    // the deliverable); inside a subfolder they are what the page loads.
    return row.dir === root ? _PRODUCED_PACKAGE_META_NAMES.includes(row.name) : true;
  });
  // A lone supporting file is the manifest itself. Folding it would trade one
  // row for one row and add a click, so that reply is left exactly as it was.
  return flags.filter(Boolean).length > 1 ? flags : rows.map(() => false);
}

function _renderMessageProducedHtml(absPaths) {
  // Chip shows just the filename. The full absolute path lives only in
  // `data-produced-path` for the click handler; tooltip is a static
  // localized "preview" hint instead of the raw OS path (which exposes
  // the user's home directory and is hostile UX in mixed-locale contexts).
  //
  // Membership and order are the main process's decision
  // (features/produced_files.ts::selectVisibleProducedFiles). A second ranking
  // here disagreed with it, and its basename de-duplication silently dropped
  // one of two same-named files from different directories — that file was
  // then unreachable from chat entirely.
  const hint = t('chat.produced_preview_title');
  const moreHint = t('common.more');
  const flags = _producedSupportingFlags(absPaths);
  const items = [];
  const supporting = [];
  absPaths.forEach((raw, index) => {
    if (!raw) return;
    const p = String(raw);
    const base = _producedBaseName(p);
    const icon = _iconForProduced(base);
    const chip = `<div class="chat-msg-produced-item" data-produced-path="${escapeHtml(p)}">
      <button type="button" class="chat-msg-produced-main" title="${escapeHtml(hint)}">
        <span class="chat-msg-produced-icon">${icon}</span>
        <span class="chat-msg-produced-label">${escapeHtml(base)}</span>
      </button>
      <button data-action-tooltip type="button" class="chat-msg-produced-menu-btn" aria-label="${escapeHtml(moreHint)}" aria-haspopup="menu" aria-expanded="false">${_uiIconHtml('more-horizontal', 'ctx-row-menu-icon')}</button>
    </div>`;
    (flags[index] ? supporting : items).push(chip);
  });
  const group = supporting.length ? `<details class="chat-msg-produced-supporting">
    <summary class="chat-msg-produced-supporting-summary">
      <span class="chat-msg-produced-icon">${_uiIconHtml('folder', 'ui-icon')}</span>
      <span class="chat-msg-produced-label" data-produced-supporting-label>${escapeHtml(t('chat.produced_supporting_files', { count: supporting.length }))}</span>
      <span class="chat-msg-produced-supporting-caret" aria-hidden="true">${_uiIconHtml('chevron-right', 'ui-icon')}</span>
    </summary>${supporting.join('')}
  </details>` : '';
  return `<div class="chat-msg-produced">${items.join('')}${group}</div>`;
}

// A long turn's closing summary is written from a bounded view of its own
// work — the completed-work ledger renders a capped tail and compaction
// archives the raw results behind it — so "done and verified" can be written
// over a check that never ran. Main counts the turn from its own process trail,
// which is not bounded. Showing that count beside the summary is what turns a
// late discovery into an immediate one; it is deliberately a plain statement of
// what ran, never a verdict on whether the answer is right.
function _renderMessageRunFactsHtml(facts) {
  if (!facts || typeof facts !== 'object') return '';
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  const calls = num(facts.tool_calls);
  const compactions = num(facts.compactions);
  const model = typeof facts.selected_model === 'string' ? facts.selected_model.trim() : '';
  if (!calls && !compactions && !model) return '';
  const parts = [];
  if (calls) parts.push(t('chat.run_facts.calls', { count: calls }));
  for (const [key, label] of [['reads', 'chat.run_facts.reads'], ['writes', 'chat.run_facts.writes'], ['commands', 'chat.run_facts.commands']]) {
    const n = num(facts[key]);
    if (n) parts.push(t(label, { count: n }));
  }
  if (compactions) parts.push(t('chat.run_facts.compactions', { count: compactions }));
  const counts = parts.length ? `${t('chat.run_facts.prefix')} ${parts.join(t('chat.run_facts.sep'))}` : '';
  const level = facts.selected_thinking_level;
  const label = model && typeof level === 'string' && Object.hasOwn(_MODEL_THINKING_LABELS, level)
    ? _modelLabelWithThinking(model, level) : model;
  const text = [counts, label].filter(Boolean).join(t('chat.run_facts.sep'));
  const hint = counts ? ` title="${escapeHtml(t('chat.run_facts.hint'))}"` : '';
  return `<div class="chat-msg-run-facts"${hint}>${escapeHtml(text)}</div>`;
}

function _mountMessageRunFactsFooter(msgDiv, facts) {
  if (!msgDiv || !facts) return;
  const bubble = msgDiv.querySelector('.chat-bubble');
  // Both mount call sites (history append, live placeholder finalize) can run
  // for the same bubble; the row itself is the idempotency marker.
  if (!bubble || bubble.querySelector('.chat-msg-run-facts')) return;
  const html = _renderMessageRunFactsHtml(facts);
  if (!html) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = html;
  const factsNode = wrap.firstElementChild;
  if (factsNode) bubble.appendChild(factsNode);
}

// Resolve only attachment references that could overlap a produced file. The
// basename filter avoids unrelated IPC; only the resolved full path establishes
// identity. Never infer attachment storage layout in the renderer.
async function _resolveBubbleAttachmentMediaPaths(bubble, absPaths, shown) {
  const names = new Set(absPaths.map(_producedBaseName));
  const refs = new Map();
  bubble.querySelectorAll('img[src], video[src], audio[src]').forEach((el) => {
    try {
      const url = new URL(el.getAttribute('src'));
      if (url.protocol !== 'chat-media:' || url.hostname !== 'cid') return;
      const parts = url.pathname.split('/');
      if (parts.length !== 3) return;
      const cid = decodeURIComponent(parts[1]);
      const name = decodeURIComponent(parts[2]);
      if (!cid || !name || /[\\/]/.test(cid + name) || !names.has(name)) return;
      refs.set(JSON.stringify([cid, name]), { cid, name });
    } catch (_) { /* Malformed URLs cannot establish a file identity. */ }
  });
  // Sequential, unique lookups keep IPC work bounded by matching references,
  // without a persistent cache that could survive account or project changes.
  for (const ref of refs.values()) {
    try {
      const result = await window.orkas.invoke('attachments.absPath', ref);
      if (result?.ok && typeof result.path === 'string' && result.path) {
        shown.add(_producedMediaPathKey(result.path));
      }
    } catch (_) { /* Keep the preview when identity cannot be verified. */ }
  }
  return shown;
}

function _mountMessageProducedFooter(msgDiv, absPaths) {
  if (!msgDiv || !Array.isArray(absPaths) || !absPaths.length) return;
  const bubble = msgDiv.querySelector('.chat-bubble');
  // Both mount call sites (history append, live placeholder finalize) can run
  // for the same bubble; the chip row is the idempotency marker for the media
  // block appended just above it as well.
  if (!bubble || bubble.querySelector('.chat-msg-produced')) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = _renderMessageProducedHtml(absPaths);
  const node = wrap.firstElementChild;
  if (!node) return;
  // Created Agent/Skill links are the stable final row in the bubble. Insert
  // produced media/files immediately before that row when both are present.
  const createdResourceFooter = bubble.querySelector(':scope > .chat-msg-created-agent');
  const appendBeforeCreatedResources = (child) => {
    if (createdResourceFooter) bubble.insertBefore(child, createdResourceFooter);
    else bubble.appendChild(child);
  };
  const shown = _bubbleRenderedMediaPaths(bubble);
  const mountMedia = (resolved) => {
    // A streaming replacement can detach the old footer while IPC is pending.
    if (node.parentNode !== bubble || msgDiv.querySelector('.chat-bubble') !== bubble) return;
    const flags = _producedSupportingFlags(absPaths);
    const mediaHtml = _renderProducedMediaHtml(absPaths.filter((_, index) => !flags[index]), resolved);
    if (mediaHtml) {
      const mediaWrap = document.createElement('div');
      mediaWrap.innerHTML = mediaHtml;
      const mediaNode = mediaWrap.firstElementChild;
      if (!mediaNode) return;
      const group = node.previousElementSibling;
      if (group?.classList.contains('chat-msg-produced-media')) group.prepend(...mediaNode.childNodes);
      else bubble.insertBefore(mediaNode, node);
    }
  };
  appendBeforeCreatedResources(node);
  msgDiv.dataset.produced = JSON.stringify(absPaths);
  _hydrateMessageProducedChips(msgDiv);
  // Keep the normal local-only path synchronous. Attachment previews wait for
  // identity resolution so the duplicate never flashes before disappearing.
  if (bubble.querySelector('[src^="chat-media://cid/"]')) {
    void _resolveBubbleAttachmentMediaPaths(bubble, absPaths, shown).then(mountMedia);
  } else {
    mountMedia(shown);
  }
}

// Render one or more "view details" chips on an assistant bubble — one chip
// per agent quick-created or quick-edited in that turn. Reuse navigation
// button styling and the Agents tab icon inside the bubble footer.
// Label is neutral ("view details") for both `kind: 'created'` and
// `kind: 'updated'`; the commander's surrounding prose tells the user which.
function _renderMessageCreatedAgentHtml(list) {
  const arr = Array.isArray(list) ? list : (list ? [list] : []);
  const chips = arr
    .filter((p) => p && p.agent_id)
    .map((p) => {
      const name = p.name || p.agent_id;
      return `<button type="button" class="btn btn-sm chat-msg-created-agent-chip" data-agent-id="${escapeHtml(p.agent_id)}" title="${escapeHtml(name)}">
      <span class="chat-app-nav-btn-page-icon" aria-hidden="true">${_uiIconHtml('users', 'ui-icon chat-app-nav-btn-page-icon-svg')}</span>
      <span class="chat-msg-created-agent-label">${escapeHtml(t('chat.created_agent_chip', { name }))}</span>
    </button>`;
    })
    .join('');
  return chips ? `<div class="chat-msg-created-agent">${chips}</div>` : '';
}

function _hydrateMessageCreatedAgentChip(msgDiv) {
  const chips = msgDiv.querySelectorAll('.chat-msg-created-agent-chip[data-agent-id]');
  for (const chip of chips) {
    if (chip.dataset.bound === '1') continue;
    chip.dataset.bound = '1';
    chip.addEventListener('click', async () => {
      const aid = chip.dataset.agentId;
      if (!aid) return;
      // Reuse the actor-detail boundary so a stale created-agent chip gets the
      // same explicit not-found/network feedback as a stale sender link.
      await _openActorAgentDetail(aid);
    });
  }
}

// Task links come from successful host mutations, never from reply-text parsing.
// Reuse the resource footer and the existing lazy-loaded navigation owners.
function _refreshSavedTaskChipLabel(button) {
  const name = button.dataset.savedTaskTitle || '';
  const page = t(button.dataset.savedTaskKind === 'automation' ? 'sidebar.auto' : 'project.todo.title');
  button.title = name || page;
  const label = button.querySelector('.chat-msg-created-agent-label');
  if (label) label.textContent = t('chat.app_nav_open', { name: page }) + (name ? ` · ${name}` : '');
}

window.addEventListener('i18n-change', () => {
  document.querySelectorAll('[data-saved-task-key]').forEach(_refreshSavedTaskChipLabel);
});

function _mountSavedTaskChips(msg, tasks) {
  const bubble = msg?.querySelector('.chat-bubble');
  if (msg) msg._inlineSavedTasks = tasks;
  if (bubble) _hydrateInlineTaskReferences(msg, tasks);
  if (!bubble || !Array.isArray(tasks)) return;
  if (tasks.length) _scheduleConversationTaskLinksRefresh();
  for (const task of tasks.slice(0, 100)) {
    if (!task || !['automation', 'todo'].includes(task.kind)
        || typeof task.task_id !== 'string' || !task.task_id) continue;
    const pid = typeof task.project_id === 'string' ? task.project_id : '';
    const key = JSON.stringify([task.kind, pid, task.task_id]);
    if (bubble.querySelector(`[data-saved-task-key="${CSS.escape(key)}"]`)) continue;
    let row = bubble.querySelector('.chat-msg-created-agent[data-saved-tasks]');
    if (!row) {
      row = document.createElement('div');
      row.className = 'chat-msg-created-agent';
      row.dataset.savedTasks = '1';
      bubble.appendChild(row);
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-sm chat-msg-created-agent-chip';
    button.dataset.savedTaskKey = key;
    const name = typeof task.title === 'string' ? task.title.slice(0, 160) : '';
    button.dataset.savedTaskKind = task.kind;
    button.dataset.savedTaskTitle = name;
    button.innerHTML = `<span class="chat-app-nav-btn-page-icon" aria-hidden="true">${_uiIconHtml(task.kind === 'automation' ? 'clock' : 'clipboard-list', 'ui-icon chat-app-nav-btn-page-icon-svg')}</span><span class="chat-msg-created-agent-label"></span>`;
    _refreshSavedTaskChipLabel(button);
    _bindSavedTaskChipNavigation(button, task);
    row.appendChild(button);
  }
}

function _bindSavedTaskChipNavigation(button, task) {
  button.addEventListener('click', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (button.disabled) return;
    button.disabled = true;
    const automation = task.kind === 'automation';
    const viewOptions = { returnToConversation: true };
    const user = currentUserId;
    let navigation = _composerNavigationEpoch;
    const stillHere = () => user === currentUserId && navigation === _composerNavigationEpoch;
    try {
      if (automation) {
        setView('auto', null, {
          ...viewOptions,
          async onAutoReady() {
            if (!stillHere()) return;
            try {
              if (await window.focusAutoTaskById?.(task.task_id)) return;
              throw new Error('Saved automation unavailable');
            } catch (error) {
              if (stillHere()) _appNavReportFailure('auto', 'open', error);
            }
          },
        });
        navigation = _composerNavigationEpoch;
        return;
      }
      await _appNavLoadFeature('project', async () => {
        if (!stillHere()) return;
        if (typeof focusTodo !== 'function') return false;
        focusTodo(task.project_id || '', task.task_id, viewOptions);
        return true;
      });
    } catch (error) {
      if (stillHere()) _appNavReportFailure(automation ? 'auto' : 'todos', 'open', error);
    } finally { button.disabled = false; }
  });
}

// Skill mirror of the agent chip. Commander writes only custom skills,
// so the chip always opens the custom-source detail view.
function _renderMessageCreatedSkillHtml(list) {
  const arr = Array.isArray(list) ? list : (list ? [list] : []);
  const chips = arr
    .filter((p) => p && p.skill_id)
    .map((p) => {
      const name = p.name || p.skill_id;
      return `<button type="button" class="btn btn-sm chat-msg-created-agent-chip" data-skill-id="${escapeHtml(p.skill_id)}" title="${escapeHtml(name)}">
      <span class="chat-app-nav-btn-page-icon" aria-hidden="true">${_uiIconHtml('sparkles', 'ui-icon chat-app-nav-btn-page-icon-svg')}</span>
      <span class="chat-msg-created-agent-label">${escapeHtml(t('chat.created_skill_chip', { name }))}</span>
    </button>`;
    })
    .join('');
  return chips ? `<div class="chat-msg-created-agent">${chips}</div>` : '';
}

function _hydrateMessageCreatedSkillChip(msgDiv) {
  const chips = msgDiv.querySelectorAll('.chat-msg-created-agent-chip[data-skill-id]');
  for (const chip of chips) {
    if (chip.dataset.bound === '1') continue;
    chip.dataset.bound = '1';
    chip.addEventListener('click', async () => {
      const sid = chip.dataset.skillId;
      if (!sid) return;
      setView('skills');
      const featureLoader = typeof loadRendererFeature === 'function'
        ? loadRendererFeature
        : window.loadRendererFeature;
      if (typeof featureLoader === 'function') {
        try {
          await featureLoader('skills');
        } catch (err) {
          const msg = String(err && err.message || err);
          _convLog.warn('open created skill: feature load failed', { skill_id: sid, error: msg });
          try { await uiAlert(t('chat.unknown_error')); } catch (_) {}
          return;
        }
      }
      // Pre-check SKILL.md is readable; covers both "skill was deleted" and
      // "skill row exists but its files are missing" (entering the detail
      // would render a 'file not found' shell otherwise).
      try {
        const res = await apiFetch(`/api/skills/read?source=custom&id=${encodeURIComponent(sid)}&file=SKILL.md`);
        const data = await res.json();
        if (!data?.ok) {
          _convLog.warn('open created skill: skill not found', { skill_id: sid });
          try { await uiAlert(t('skills.skill_not_found')); } catch (_) {}
          return;
        }
      } catch (err) {
        const msg = String(err && err.message || err);
        _convLog.warn('open created skill failed', { skill_id: sid, error: msg });
        try { await uiAlert(t('chat.unknown_error')); } catch (_) {}
        return;
      }
      if (typeof openSkillDetail === 'function') openSkillDetail('custom', sid);
    });
  }
}

function _hydrateMessageProducedChips(msgDiv) {
  const rows = msgDiv.querySelectorAll('.chat-msg-produced-item[data-produced-path]');
  rows.forEach((row) => {
    const main = row.querySelector('.chat-msg-produced-main');
    const menuBtn = row.querySelector('.chat-msg-produced-menu-btn');
    if (main && main.dataset.bound !== '1') {
      main.dataset.bound = '1';
      main.addEventListener('click', (e) => {
        e.stopPropagation();
        const p = row.dataset.producedPath;
        if (!p) return;
        if (typeof openChatFileViewer === 'function') {
          const base = p.split(/[\\/]/).pop() || p;
          openChatFileViewer(p, base, { cid: currentCid || null, sourceElement: row });
        }
      });
    }
    if (menuBtn && menuBtn.dataset.bound !== '1') {
      menuBtn.dataset.bound = '1';
      menuBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const p = row.dataset.producedPath;
        if (!p || !window.ConversationInfo || typeof window.ConversationInfo.openFileMenu !== 'function') return;
        const base = p.split(/[\\/]/).pop() || p;
        window.ConversationInfo.openFileMenu(menuBtn, p, base, {
          cid: currentCid || '',
          onDeleted: () => {
            const group = row.closest('.chat-msg-produced-supporting');
            row.remove();
            if (group) {
              const left = group.querySelectorAll('.chat-msg-produced-item').length;
              const label = group.querySelector('[data-produced-supporting-label]');
              if (!left) group.remove();
              else if (label) label.textContent = t('chat.produced_supporting_files', { count: left });
            }
            const footer = msgDiv.querySelector('.chat-msg-produced');
            if (footer && !footer.querySelector('.chat-msg-produced-item')) footer.remove();
            try {
              const produced = JSON.parse(msgDiv.dataset.produced || '[]');
              msgDiv.dataset.produced = JSON.stringify(
                Array.isArray(produced) ? produced.filter((item) => item !== p) : [],
              );
            } catch (_) { msgDiv.dataset.produced = '[]'; }
          },
        });
      });
    }
  });
}

function _showFileMissingToast(name) {
  const label = String(name || '').trim();
  let message = label ? `The file "${label}" no longer exists.` : 'The file no longer exists.';
  try {
    const got = t('chat.file_missing_toast', { name: label });
    if (got && got !== 'chat.file_missing_toast') message = got;
  } catch (_) { /* keep fallback */ }
  if (typeof uiToast === 'function') uiToast(message, { variant: 'warning' });
  else if (typeof uiAlert === 'function') uiAlert(message);
}

function _hydrateMessageAttachments(msgDiv, cid) {
  msgDiv.querySelectorAll('.chat-msg-attach').forEach((chip) => {
    const preview = chip.querySelector('.chat-attach-preview:not(:disabled)');
    if (!preview || preview.dataset.bound === '1') return;
    const name = chip.dataset.attachName || (chip.querySelector('.chat-attach-label')?.textContent || '').trim();
    const chipCid = chip.dataset.attachCid || cid;
    if (!name || !chipCid) return;
    preview.dataset.bound = '1';
    preview.addEventListener('click', async (e) => {
      e.stopPropagation();
      await _chatAttachOpenPreview(chipCid, { name, displayName: name, status: 'ready' }, chip);
    });
  });
}

// Wire `paste` on a textarea to the same upload pipeline as the "+" button.
// Triggers when the clipboard contains any File entries — screenshots from
// the OS clipboard (Cmd/Ctrl+Shift+screenshot) and files copied from Finder
// / Explorer both land in `clipboardData.files`. Plain-text pastes have an
// empty FileList and fall through to the textarea's native paste handler.
function _bindChatPasteAttach(inputSelector, getCid) {
  const el = document.querySelector(inputSelector);
  // Rich composers own paste through EditorView. A second listener on the
  // same element uploads twice when the editor was initialized first.
  if (!el || el.matches('[data-composer]') || el.dataset.pasteBound === '1') return;
  el.addEventListener('paste', (e) => {
    const cid = getCid();
    if (!cid) return;
    const cd = e.clipboardData;
    if (!cd || !cd.files || !cd.files.length) return;
    e.preventDefault();
    // Fire-and-forget — _chatAttachUpload paints placeholder chips
    // synchronously before any network IO, so the user sees the chip
    // appear at the top of the input area as soon as the paste lands.
    _chatAttachUpload(cid, cd.files, 'paste');
  });
  el.dataset.pasteBound = '1';
}

// Same upload pipeline, drop variant. Binds on the input-area wrapper so
// the user has a generous target — dropping on the textarea, the chip
// row, or the toolbar all land here. dragover/dragenter must preventDefault
// to mark the area as a drop target (otherwise the browser refuses the
// drop and falls through to the page-level navigate-to-file behaviour).
function _bindChatDropAttach(wrapSelector, getCid) {
  const el = document.querySelector(wrapSelector);
  if (!el || el.dataset.dropBound === '1') return;
  const isAttachDrag = (e) => {
    const types = e.dataTransfer && e.dataTransfer.types;
    if (!types) return false;
    for (let i = 0; i < types.length; i++) {
      if (types[i] === 'Files' || types[i] === ORKAS_FILE_DRAG_MIME) return true;
    }
    return false;
  };
  const allow = (e) => {
    if (!isAttachDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  el.addEventListener('dragover', allow);
  el.addEventListener('dragenter', allow);
  el.addEventListener('drop', (e) => {
    if (!isAttachDrag(e)) return;
    e.preventDefault();
    const cid = getCid();
    if (!cid) return;
    const internalFiles = _chatAttachInternalDragItems(e.dataTransfer);
    if (internalFiles.length) {
      _chatAttachImportPaths(cid, internalFiles, 'internal_drop');
      return;
    }
    _chatAttachUpload(cid, e.dataTransfer.files, 'drop');
  });
  el.dataset.dropBound = '1';
}

function _initChatAttachInput() {
  const btn = document.getElementById('chat-attach-btn');
  if (!btn || btn.dataset.bound === '1') return;
  btn.addEventListener('click', () => {
    if (!currentCid) return;
    _chatAttachPickAndUpload(currentCid, 'picker');
  });
  _bindChatPasteAttach('#chat-input', () => currentCid);
  _bindChatDropAttach('.chat-input-area', () => currentCid);
  btn.dataset.bound = '1';
}

// The commander (new-chat) tab's "+" button uses the same upload
// pipeline; the only difference is that it passes DRAFT_CID instead of
// a real conversation cid. After the user clicks send,
// handleNewChatSubmit calls adopt to move the whole local `main_chat/`
// draft directory to the freshly-minted cid; the pre-processing cache
// follows in place and doesn't need to be rerun.

function _initNewChatAttachInput() {
  const btn = document.getElementById('new-chat-attach-btn');
  if (!btn || btn.dataset.bound === '1') return;
  btn.addEventListener('click', () => {
    _chatAttachPickAndUpload(DRAFT_CID, 'picker');
  });
  _bindChatPasteAttach('#new-chat-input', () => DRAFT_CID);
  _bindChatDropAttach('.new-chat-input-area', () => DRAFT_CID);
  btn.dataset.bound = '1';
}

// ─── Conversation list ───

let _loadConversationsInFlight = null;
let _loadConversationsMode = '';
let _conversationTaskLinksRefreshTimer = null;

function _scheduleConversationTaskLinksRefresh() {
  if (_conversationTaskLinksRefreshTimer) clearTimeout(_conversationTaskLinksRefreshTimer);
  const uid = currentUserId;
  _conversationTaskLinksRefreshTimer = setTimeout(() => {
    _conversationTaskLinksRefreshTimer = null;
    if (uid !== currentUserId) return;
    loadConversations({ fresh: true });
  }, 150);
}

async function _onConversationAutomationRunEnded(payload) {
  const cid = payload?.cid;
  const taskId = payload?.taskId;
  if (!cid || !taskId) return;
  const uid = currentUserId;
  if (_loadConversationsInFlight) await _loadConversationsInFlight;
  if (uid !== currentUserId) return;
  const row = conversations.find(item => item?.conversation_id === cid);
  if (!row || row.origin_auto_task_id === taskId
      || !row.task_links?.some(link => link.kind === 'automation' && link.task_id === taskId)) return;
  try {
    const response = await window.orkas.invoke('conversations.get', { cid });
    if (uid !== currentUserId || !conversations.includes(row) || response?.ok === false) return;
    const links = response?.conversation?.task_links;
    if (!Array.isArray(links) || JSON.stringify(links) === JSON.stringify(row.task_links)) return;
    row.task_links = links;
    renderConversationList();
    if (cid === currentCid && currentView === 'conversation') _refreshChatHeader();
  } catch (_) { /* The next navigation refresh reconciles an unavailable link lookup. */ }
}

let _conversationRemovalRevision = 0;
let _conversationRemovalRenderPending = false;
const _loadedConversationProjectIds = new Set();
const _conversationProjectPages = new Map();
const _projectConversationLoads = new Map();
let _unprojectedConversationLoad = null;
const _unprojectedConversationPage = {
  initialized: false,
  total: 0,
  nextOffset: 0,
  loading: false,
};

function _startupConversationParams() {
  let activeCid = '';
  try {
    const saved = JSON.parse(localStorage.getItem('last_view') || 'null');
    if (saved && saved.view === 'conversation') activeCid = String(saved.cid || '');
  } catch (_) {}
  const expanded = (typeof _projectsExpanded === 'object' && _projectsExpanded)
    ? Object.keys(_projectsExpanded).filter((pid) => _projectsExpanded[pid])
    : [];
  if (typeof currentView !== 'undefined' && currentView === 'project'
      && typeof _projectDetailPid === 'string' && _projectDetailPid && !expanded.includes(_projectDetailPid)) {
    expanded.push(_projectDetailPid);
  }
  const params = new URLSearchParams({ mode: 'startup' });
  if (activeCid) params.set('active_cid', activeCid);
  if (expanded.length) params.set('expanded_projects', expanded.join(','));
  // Startup always includes pins, plus the same rolling 24h window used by
  // Recent Tasks, including rows under collapsed projects omitted by page slices.
  const shared = typeof recentConversationsSince === 'function' ? recentConversationsSince(new Date()) : null;
  const since = shared && typeof shared.toISOString === 'function'
    ? shared
    : new Date(Date.now() - 24 * 60 * 60 * 1000);
  params.set('active_since', since.toISOString());
  return params.toString();
}

function _replaceConversationSlice(rows, shouldReplace) {
  const previous = new Map((Array.isArray(conversations) ? conversations : [])
    .filter(row => row?.conversation_id).map(row => [row.conversation_id, row]));
  rows = (Array.isArray(rows) ? rows : []).map(row => {
    if (!row?.conversation_id) return row;
    const cached = previous.get(row.conversation_id);
    return !Array.isArray(row.task_links) && cached?.task_links
      && (cached.project_id || '') === (row.project_id || '') ? { ...row, task_links: cached.task_links } : row;
  });
  conversations = (Array.isArray(conversations) ? conversations : []).filter((c) => !shouldReplace(c));
  _appendConversationSlice(rows);
}

function _appendConversationSlice(rows, { creationReceipt = false, optimisticTitle } = {}) {
  const byCid = new Map((Array.isArray(conversations) ? conversations : [])
    .filter((c) => c && c.conversation_id)
    .map((c) => [c.conversation_id, c]));
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.conversation_id) continue;
    if (!creationReceipt) {
      byCid.set(row.conversation_id, row);
      continue;
    }
    const existing = byCid.get(row.conversation_id);
    // Creation is the earliest snapshot even when later mutations share its
    // second-resolution timestamp. It must not reset cached participants/state.
    const merged = { ...row, ...existing };
    const cachedTime = Date.parse(existing?.updated_at || existing?.created_at || '');
    const receiptTime = Date.parse(row.updated_at || row.created_at || '');
    if (optimisticTitle && !existing?.title_manually_set
        && (!existing || cachedTime <= receiptTime)) merged.title = optimisticTitle;
    byCid.set(row.conversation_id, merged);
  }
  conversations = Array.from(byCid.values());
}

// A creation receipt acknowledges persistence, not absence from this cache:
// a concurrent list read may already have observed the conversation and its
// later activity. Merge at the cache boundary before any sidebar is painted.
function _cacheCreatedConversation(conversation, optimisticTitle) {
  if (!conversation || !conversation.conversation_id) return;
  _appendConversationSlice([conversation], { creationReceipt: true, optimisticTitle });
}

function _projectConversationPageInfo(projectId) {
  return _conversationProjectPages.get(String(projectId || '')) || null;
}

function _projectConversationHasMore(projectId) {
  const page = _projectConversationPageInfo(projectId);
  return !!page && Number.isSafeInteger(page.nextOffset) && page.nextOffset >= 0;
}

function _projectConversationTotal(projectId) {
  const page = _projectConversationPageInfo(projectId);
  return page ? Number(page.total) || 0 : 0;
}

async function loadConversations(options = {}) {
  // Routine refreshes retain the bounded startup slice. A caller must opt in
  // explicitly when its UI genuinely needs every conversation.
  const startup = !(options && options.full === true);
  if (_loadConversationsInFlight) {
    if (!options?.fresh && (startup || _loadConversationsMode === 'full')) return _loadConversationsInFlight;
    await _loadConversationsInFlight;
    return loadConversations(options);
  }
  _loadConversationsMode = startup ? 'startup' : 'full';
  const removalRevision = _conversationRemovalRevision;
  _loadConversationsInFlight = (async () => {
    try {
      const url = startup
        ? `/api/conversations/list?${_startupConversationParams()}`
        : '/api/conversations/list';
      const res = await apiFetch(url);
      const data = await res.json();
      if (removalRevision !== _conversationRemovalRevision) return;
      if (data.ok) {
        _replaceConversationSlice(data.conversations, () => true);
        _loadedConversationProjectIds.clear();
        _conversationProjectPages.clear();
        if (startup) {
          const unprojectedInfo = data.unprojected_pagination || {};
          const unprojectedNext = unprojectedInfo.next_offset === null
            ? null : Number(unprojectedInfo.next_offset);
          _unprojectedConversationPage.initialized = true;
          _unprojectedConversationPage.total = Number(unprojectedInfo.total) || 0;
          _unprojectedConversationPage.nextOffset = Number.isSafeInteger(unprojectedNext)
            && unprojectedNext >= 0 ? unprojectedNext : null;
          _unprojectedConversationPage.loading = false;
          const pagination = data.project_pagination && typeof data.project_pagination === 'object'
            ? data.project_pagination : {};
          for (const pid of data.loaded_project_ids || []) {
            const key = String(pid);
            const info = pagination[key] || {};
            const next = info.next_offset === null ? null : Number(info.next_offset);
            const nextOffset = Number.isSafeInteger(next) && next >= 0 ? next : null;
            _conversationProjectPages.set(key, {
              initialized: true,
              total: Number(info.total) || 0,
              nextOffset,
            });
            if (nextOffset === null) _loadedConversationProjectIds.add(key);
          }
        } else if (Array.isArray(_projectsCache)) {
          for (const p of _projectsCache) {
            if (!p || !p.project_id) continue;
            _loadedConversationProjectIds.add(p.project_id);
            _conversationProjectPages.set(p.project_id, {
              initialized: true,
              total: (conversations || []).filter((c) => c && c.project_id === p.project_id).length,
              nextOffset: null,
            });
          }
          _unprojectedConversationPage.initialized = true;
          _unprojectedConversationPage.total = (conversations || [])
            .filter((c) => c && !c.project_id).length;
          _unprojectedConversationPage.nextOffset = null;
          _unprojectedConversationPage.loading = false;
        }
        renderConversationList();
        _refreshChatHeader();
      }
    } catch (e) {
      _convLog.error('load conversations failed', e);
    } finally {
      _loadConversationsInFlight = null;
      _loadConversationsMode = '';
    }
  })();
  return _loadConversationsInFlight;
}

async function loadConversationProject(projectId, options = {}) {
  const pid = String(projectId || '');
  const append = options && options.append === true;
  const reset = options && options.reset === true;
  const shouldRender = !options || options.render !== false;
  const currentPage = _conversationProjectPages.get(pid);
  if (!pid || (!append && !reset && currentPage?.initialized)) return;
  if (append && !_projectConversationHasMore(pid)) return;
  const existing = _projectConversationLoads.get(pid);
  if (existing) {
    if (!reset) return existing;
    await existing;
    return loadConversationProject(pid, options);
  }
  const removalRevision = _conversationRemovalRevision;
  const run = (async () => {
    const offset = append ? currentPage.nextOffset : 0;
    const res = await apiFetch(`/api/conversations/list?mode=project&project_id=${encodeURIComponent(pid)}&offset=${offset}`);
    const data = await res.json();
    if (removalRevision !== _conversationRemovalRevision) return;
    if (!data.ok) throw new Error(data.error || 'project conversation list failed');
    // Pins also feed Recent Tasks; keep those outside this scope's first page.
    // Returned rows overwrite cached pins, and startup refresh reconciles removals.
    if (append) _appendConversationSlice(data.conversations);
    else _replaceConversationSlice(data.conversations, (c) => c && c.project_id === pid && !c.pinned_at);
    const next = data.next_offset === null ? null : Number(data.next_offset);
    const nextOffset = Number.isSafeInteger(next) && next >= 0 ? next : null;
    _conversationProjectPages.set(pid, {
      initialized: true,
      total: Number(data.total) || 0,
      nextOffset,
    });
    if (nextOffset === null) _loadedConversationProjectIds.add(pid);
    else _loadedConversationProjectIds.delete(pid);
    if (shouldRender) renderConversationList();
  })();
  _projectConversationLoads.set(pid, run);
  try { await run; } finally { if (_projectConversationLoads.get(pid) === run) _projectConversationLoads.delete(pid); }
}

async function loadUnprojectedConversations(options = {}) {
  const append = options && options.append === true;
  const reset = options && options.reset === true;
  const shouldRender = !options || options.render !== false;
  if (!append && !reset && _unprojectedConversationPage.initialized) return;
  if (append && _unprojectedConversationPage.nextOffset === null) return;
  if (_unprojectedConversationLoad) {
    if (!reset) return _unprojectedConversationLoad;
    await _unprojectedConversationLoad;
    return loadUnprojectedConversations(options);
  }
  _unprojectedConversationPage.loading = true;
  const offset = append ? _unprojectedConversationPage.nextOffset : 0;
  const removalRevision = _conversationRemovalRevision;
  const run = (async () => {
    const res = await apiFetch(`/api/conversations/list?mode=unprojected&offset=${offset}`);
    const data = await res.json();
    if (removalRevision !== _conversationRemovalRevision) return;
    if (!data.ok) throw new Error(data.error || 'unprojected conversation list failed');
    if (append) _appendConversationSlice(data.conversations);
    else _replaceConversationSlice(data.conversations, (c) => c && !c.project_id && !c.pinned_at);
    const next = data.next_offset === null ? null : Number(data.next_offset);
    _unprojectedConversationPage.initialized = true;
    _unprojectedConversationPage.total = Number(data.total) || 0;
    _unprojectedConversationPage.nextOffset = Number.isSafeInteger(next) && next >= 0 ? next : null;
    if (shouldRender) renderConversationList();
  })();
  _unprojectedConversationLoad = run;
  try { await run; } finally {
    _unprojectedConversationPage.loading = false;
    if (_unprojectedConversationLoad === run) _unprojectedConversationLoad = null;
  }
}

async function _resetUnprojectedConversations() {
  return loadUnprojectedConversations({ reset: true });
}

window.addEventListener('sidebar-section-toggle', (event) => {
  if (event?.detail?.name !== 'tasks' || event.detail.collapsed !== false) return;
  _resetUnprojectedConversations().catch((err) => {
    _convLog.warn('reset unprojected conversations after section expand failed', err);
  });
});

// `timeBucket` + `_BUCKET_ORDER` live in modules/conv-bucket.js (loaded
// ahead of this file in index.html). Kept as a separate file so its pure
// helper can be fixture-tested via the §9 CJS bridge without dragging the
// whole renderer-side global graph (createLogger / IPC) into vitest.

// Advance a conversation's sidebar activity and re-sort the list. Message
// events carry their persisted timestamp so replaying a buffered background
// event when the user opens its conversation is idempotent. Callers without
// an authoritative event timestamp (the relay activity push) use receipt
// time.
function _bumpConvToTop(cid, activityAt) {
  if (!cid || !Array.isArray(conversations) || !conversations.length) return;
  const c = conversations.find((row) => row && row.conversation_id === cid);
  if (!c) return;
  const hasExplicitActivity = arguments.length >= 2;
  const candidateMs = hasExplicitActivity
    ? Date.parse(String(activityAt || ''))
    : Date.now();
  if (!Number.isFinite(candidateMs)) return;
  const knownActivityMs = Math.max(
    0,
    ...[c.last_active_at, c.updated_at, c.created_at]
      .map((value) => Date.parse(String(value || '')))
      .filter(Number.isFinite),
  );
  const nextActivityMs = Math.max(candidateMs, knownActivityMs);
  const currentLastActiveMs = Date.parse(String(c.last_active_at || ''));
  if (Number.isFinite(currentLastActiveMs) && currentLastActiveMs >= nextActivityMs) return;
  c.last_active_at = new Date(nextActivityMs).toISOString();
  _sortConversationCacheForSidebar();
  renderConversationList();
}

function _compareConversationsForSidebar(a, b) {
  const ap = (a && a.pinned_at) || '';
  const bp = (b && b.pinned_at) || '';
  if (ap && !bp) return -1;
  if (!ap && bp) return 1;
  if (ap && bp) {
    const pinCmp = bp.localeCompare(ap);
    if (pinCmp) return pinCmp;
  }
  return _conversationActivityIso(b).localeCompare(_conversationActivityIso(a)) || String(a?.conversation_id || '').localeCompare(String(b?.conversation_id || ''));
}

function _sortConversationCacheForSidebar() {
  if (!Array.isArray(conversations)) return;
  conversations.sort(_compareConversationsForSidebar);
}

function _conversationActivityIso(c) {
  return (c && (c.last_active_at || c.updated_at || c.created_at)) || '';
}

function _renderConversationTimeBucketList(items, itemOpts = {}) {
  const rows = (Array.isArray(items) ? items : []).filter(Boolean).slice();
  rows.sort(_compareConversationsForSidebar);
  const pinned = [];
  const rest = [];
  for (const c of rows) {
    if (c && c.pinned_at) pinned.push(c);
    else rest.push(c);
  }
  const now = new Date();
  const buckets = { today: [], yesterday: [], last7: [], last30: [], older: [] };
  for (const c of rest) {
    buckets[timeBucket(_conversationActivityIso(c), now)].push(c);
  }
  const parts = [];
  for (const c of pinned) parts.push(_renderConversationSidebarItem(c, itemOpts));
  for (const b of _BUCKET_ORDER) {
    const bucketItems = buckets[b];
    if (!bucketItems.length) continue;
    const headerKey = `sidebar.bucket.${b}`;
    parts.push(`<div class="conv-list-section-header" data-i18n="${headerKey}">${escapeHtml(t(headerKey))}</div>`);
    for (const c of bucketItems) parts.push(_renderConversationSidebarItem(c, itemOpts));
  }
  return parts.join('');
}

// ── Conversation-row status indicator ────────────────────────────────────
// The sidebar "对话历史" entries show a trailing text label for abnormal
// states. Resting rows intentionally have no dot; live streaming owns the
// single breathing status dot through `_updateConvSidebarBadge`.
//
// Conversations do not yet carry a persisted status in the conversation index,
// so `_convRowStatus` maps an OPTIONAL backend-provided `c.status` field
// (allowlisted to the task vocabulary) and defaults to 'idle' with no label
// for every real conversation today. It never invents a
// failure/blocked state. Extension point: once the backend surfaces a
// per-conversation status (or the linked task's status), populate `c.status`
// and the abnormal label lights up automatically. Live streaming/queued state
// stays owned by `_updateConvSidebarBadge`; live CLI questions add the existing
// trailing attention label without hiding a still-active run's pulse.
const _CONV_ROW_STATUSES = ['failed', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled'];
// Only "attention" states get a text label; normal states stay unadorned so the
// list reads clean and troubled entries stand out (screenshot spec).
const _CONV_ROW_LABEL_STATUSES = new Set(['waiting', 'approval', 'failed', 'blocked']);
function _convRowStatus(c) {
  const cid = c && c.conversation_id;
  if (cid && typeof _hasPendingBashApproval === 'function' && _hasPendingBashApproval(cid)) return 'approval';
  if (cid && window.CliAsyncInput?.waitingCount(cid) > 0) return 'waiting';
  // A live reply, canonical terminal, or reopened persisted history describes
  // a newer user journey than the optional index status. Keep its neutral
  // states authoritative as well as failure; otherwise deleting `_failedConvs`
  // merely reveals the stale backend `failed` value again.
  const settled = cid ? _settledConvTurns.get(cid) : null;
  if (settled) return settled.status === 'failed' ? 'failed' : 'idle';
  // In-session overlay: a conversation whose latest turn ended in failure is the
  // only reliable per-conversation failure signal today (the index carries no
  // persisted status), so it takes precedence over any backend `c.status`.
  if (cid && _failedConvs.has(cid)) return 'failed';
  const raw = c && typeof c.status === 'string' ? c.status : '';
  return _CONV_ROW_STATUSES.includes(raw) ? raw : 'idle';
}
function _convRowStatusKey(status) {
  if (status === 'waiting') return 'sidebar.conv_waiting_answer';
  if (status === 'approval') return 'sidebar.conv_pending_confirmation';
  // `failed` is a conversation-level state with its own copy; the task-vocab
  // states reuse the To-do status strings.
  return status === 'failed' ? 'chat.status.failed_short' : `project.todo.status_${status}`;
}
function _convRowStatusLabel(status) {
  const key = _convRowStatusKey(status);
  const label = t(key);
  return (label && label !== key) ? label : status;
}
function _convRowStatusHtml(c) {
  const status = _convRowStatus(c);
  const label = _CONV_ROW_LABEL_STATUSES.has(status)
    ? `<span class="conv-item-status-label is-${status === 'approval' ? 'waiting' : status}" data-i18n="${escapeHtml(_convRowStatusKey(status))}">${escapeHtml(_convRowStatusLabel(status))}</span>`
    : '';
  return { dot: '', label };
}

// Repaint the abnormal label for a cid's row(s) in place,
// without a full `renderConversationList()` (which would drop hover/focus).
// Reads the same `_convRowStatus` the static renderer uses, so the in-session
// failed overlay and any backend `c.status` both flow through here. Called by
// `_updateConvSidebarBadge` once no live run badge is showing.
function _repaintConvRowStatus(cid, snapshot) {
  if (!cid || typeof document === 'undefined') return;
  const conv = snapshot ? snapshot.conversation : (Array.isArray(conversations) ? conversations : []).find(
    (x) => x && x.conversation_id === cid,
  );
  const status = _convRowStatus(conv || { conversation_id: cid });
  const wantLabel = _CONV_ROW_LABEL_STATUSES.has(status);
  const items = snapshot ? snapshot.items : document.querySelectorAll(`.conv-item[data-cid="${CSS.escape(cid)}"]`);
  items.forEach((item) => {
    const row = item.querySelector(':scope > .conv-item-row');
    if (!row) return;
    row.querySelector(':scope > .conv-item-status-dot')?.remove();
    let label = row.querySelector(':scope > .conv-item-status-label');
    if (wantLabel) {
      if (!label) {
        label = document.createElement('span');
        const trailing = row.querySelector(':scope > .conv-item-actions');
        if (trailing) row.insertBefore(label, trailing);
        else row.appendChild(label);
      }
      label.className = `conv-item-status-label is-${status === 'approval' ? 'waiting' : status}`;
      label.dataset.i18n = _convRowStatusKey(status);
      label.textContent = _convRowStatusLabel(status);
    } else if (label) {
      label.remove();
    }
  });
}

function _isRetiredNonFailureCode(value) {
  const code = String(value || '').trim().toLowerCase();
  return code === 'claimed_media_missing' || code === 'agent_reported_failure';
}

// A reply counts as "failed" ONLY when the runtime tagged it with a current
// structured failure (`failure_kind`, or an explicit failed/error flag). We deliberately
// do NOT sniff the rendered text or `var(--danger)` styling: a normal, healthy
// reply that merely discusses errors ("模型调用失败", danger colors — e.g. a chat
// about this very feature) would otherwise false-flag the whole conversation.
// Per-bubble actions and conversation status share this rule for saved replies.
function _isStructuredFailure(m) {
  if (m && _isRetiredNonFailureCode(m.failure_code || m._failure_code)) return false;
  return !!(m && (m.failure_kind || m.failed === true || m.error === true));
}
// Cold-load / reopen: re-derive the in-session "failed" mark for a cid from its
// loaded history, looking ONLY at the LAST reply (the user's rule). A failed
// latest assistant reply → failed; a clean latest reply, or a trailing
// (unanswered/pending) user message → not failed.
function _isFailedHistoryReply(m) {
  if (!m) return false;
  if (String(m.from || m.role || '') === 'user') return false;
  return _isStructuredFailure(m);
}
function _syncFailedFromHistory(cid, history) {
  if (!cid || !Array.isArray(history) || !history.length) return;
  const latest = history[history.length - 1];
  const fromUser = String(latest?.from || latest?.role || '') === 'user';
  const parsedAtMs = Date.parse(latest?.time || latest?.ts || '');
  // Persisted history is the cold-load truth. A trailing user message records
  // a neutral display state, but `pending` is deliberately NOT a clean
  // settlement for controller fallback: if its transport later dies before a
  // reply/terminal, the task must still become failed.
  _setConvTurnSettlement(
    cid,
    fromUser ? 'pending' : (_isFailedHistoryReply(latest) ? 'failed' : 'completed'),
    {
      source: 'history',
      messageId: latest?.id || latest?._msg_id,
      finishedAtMs: Number.isFinite(parsedAtMs) ? parsedAtMs : 0,
    },
  );
}

function _renderConversationSidebarItem(c, opts = {}) {
  const cid = escapeHtml(c.conversation_id);
  const title = escapeHtml(c.title || t('chat.new_conv_title'));
  const editing = _conversationRowRendersRenameInput(c.conversation_id, opts.listId);
  const isPinned = !!c.pinned_at;
  const isFromAuto = !!c.origin_auto_task_id || (Array.isArray(c.task_links)
    && c.task_links.some(task => task.kind === 'automation' && !task.header_only));
  const isFromTodo = Array.isArray(c.task_links) && c.task_links.some(task => task.kind === 'todo');
  const hidePin = !!opts.hidePin;
  const menuLabel = escapeHtml(t('common.more'));
  const pinIconHtml = isPinned
    ? `<span class="conv-item-pin-icon" title="${escapeHtml(t('chat.conv_pin_title'))}" aria-label="${escapeHtml(t('chat.conv_pin_title'))}">${_uiIconHtml('pin', 'conv-item-pin-icon-svg') || ''}</span>`
    : '';
  // Auto-fired conversations get the same clock icon as the sidebar
  // "Automation" tab, rendered to the LEFT of the title text. Visible in
  // the sidebar conv list AND the project-detail conversations list (both
  // reuse this renderer).
  const autoIconHtml = isFromAuto
    ? `<span class="conv-item-auto-icon" title="${escapeHtml(t('auto.title'))}" aria-label="${escapeHtml(t('auto.title'))}">${_uiIconHtml('clock', 'conv-item-auto-icon-svg') || ''}</span>`
    : '';
  const todoIconHtml = isFromTodo
    ? `<span class="conv-item-todo-icon" title="${escapeHtml(t('project.todo.title'))}" aria-label="${escapeHtml(t('project.todo.title'))}">${_uiIconHtml('clipboard-list', 'conv-item-auto-icon-svg') || ''}</span>`
    : '';
  const titleNode = editing
    ? `<input type="text" class="conv-item-title-input" data-conv-rename-cid="${cid}"
              value="${escapeHtml(_conversationInlineRenameDraft)}" autocomplete="off" spellcheck="false" />`
    : `<div class="conv-item-title" title="${title}">${title}</div>`;
  const classes = [
    'conv-item',
    opts.nested ? 'conv-item-nested' : '',
    currentCid === c.conversation_id ? 'active' : '',
    isPinned ? 'is-pinned' : '',
    isFromAuto ? 'is-from-auto' : '',
    isFromTodo ? 'is-from-todo' : '',
    hidePin ? 'no-pin' : '',
  ].filter(Boolean).join(' ');
  const actionsHtml = `
        <span class="conv-item-actions">
          <button data-action-tooltip type="button" class="conv-item-action conv-item-menu"
                  data-conv-menu-cid="${cid}" data-hide-pin="${hidePin ? '1' : '0'}"
                  aria-label="${menuLabel}">⋯</button>
        </span>`;
  const { dot: statusDotHtml, label: statusLabelHtml } = _convRowStatusHtml(c);
  return `
    <div class="${classes}" data-cid="${cid}">
      <div class="conv-item-row">
        ${statusDotHtml}
        ${pinIconHtml}
        ${autoIconHtml}
        ${todoIconHtml}
        ${titleNode}
        ${statusLabelHtml}
        ${actionsHtml}
      </div>
    </div>
  `;
}

function _normaliseConversationTitle(raw) {
  let title = String(raw || '').trim();
  if (typeof window.limitNameDisplayText === 'function') {
    title = window.limitNameDisplayText(title, _CONVERSATION_TITLE_MAX_UNITS);
  }
  return title;
}

// Keep background data refreshes running while an inline rename owns a list,
// but defer that list's structural repaint until the user submits or cancels.
// Replacing the input would emit blur in Electron and also interrupt an active
// IME composition even if its value and focus were restored afterward.
function _conversationInlineRenameBlocksRender(container) {
  if (!container || !_conversationInlineRenameCid) return false;
  const input = container.querySelector(
    `input.conv-item-title-input[data-conv-rename-cid="${CSS.escape(_conversationInlineRenameCid)}"]`,
  );
  if (!input) return false;
  _conversationInlineRenameDraft = input.value;
  return true;
}

// Every sidebar list repaint replaces its rows. A repaint between mouse down and
// mouse up removes the pressed row, so the browser sends no click and the task
// or project does not open. Nothing in the lists repaints until the click runs.
const _SIDEBAR_PRESS_HOLD_MAX_MS = 2000; // a lost mouse release must not freeze the lists
let _sidebarPress = null;

function _sidebarPaintHeldForPress(paint) {
  if (!_sidebarPress) return false;
  if (_sidebarPress.held) _sidebarPress.waiting.add(paint);
  else _sidebarPress.waiting.delete(paint);
  return _sidebarPress.held;
}

function _holdSidebarPaintsForPress(event) {
  if (event.button !== 0 || _sidebarPress
      || !event.target?.closest?.('.conv-item, .project-row, button')?.closest('.sidebar-conversation-nav')) return;
  const press = _sidebarPress = { held: true, waiting: new Set(), timer: null };
  const finish = () => {
    if (_sidebarPress !== press) return;
    _sidebarPress = null;
    clearTimeout(press.timer);
    window.removeEventListener('mouseup', afterRelease, true);
    window.removeEventListener('click', beforeClick, true);
    window.removeEventListener('blur', afterRelease);
    if (!press.waiting.size) return;
    press.waiting.forEach(paint => paint());
    _refreshAllConvBadges();
  };
  // The click is dispatched right after mouseup in the same task; paint after it.
  const afterRelease = () => { setTimeout(finish, 0); };
  // The click's own handler may repaint and then read or focus the new rows.
  const beforeClick = () => { press.held = false; };
  press.timer = setTimeout(finish, _SIDEBAR_PRESS_HOLD_MAX_MS);
  window.addEventListener('mouseup', afterRelease, true);
  window.addEventListener('click', beforeClick, true);
  window.addEventListener('blur', afterRelease);
}
document.addEventListener('mousedown', _holdSidebarPaintsForPress, true);

function _clearConversationInlineRenameState(cid) {
  if (cid && _conversationInlineRenameCid !== cid) return;
  _conversationInlineRenameCid = null;
  _conversationInlineRenameListId = '';
  _conversationInlineRenameOriginal = '';
  _conversationInlineRenameDraft = '';
}

// A task can be mounted in several sidebar lists (Today aggregate, its Project
// or the Tasks list). Only the list the rename was started from renders the
// editor; the other copies keep showing the title. Lists that declare no id
// (or a rename started without an anchor) keep the previous behavior.
function _conversationRowRendersRenameInput(cid, listId) {
  if (_conversationInlineRenameCid !== cid) return false;
  if (!_conversationInlineRenameListId || !listId) return true;
  return listId === _conversationInlineRenameListId;
}

async function _toggleConversationPinned(cid, pinned) {
  if (!cid || !Array.isArray(conversations)) return;
  const startedAt = Date.now();
  const snapshot = conversations.map((c) => (c ? { ...c } : c));
  const local = conversations.find((c) => c && c.conversation_id === cid);
  if (!local) return;
  if (pinned) local.pinned_at = new Date().toISOString();
  else delete local.pinned_at;
  _sortConversationCacheForSidebar();
  renderConversationList();
  _refreshChatHeader();

  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/pin`, {
      method: 'POST',
      body: JSON.stringify({ pinned, project_id: _projectIdForConversation(cid) }),
    });
    const data = await res.json();
    if (!data || data.ok === false || !data.conversation) {
      throw new Error((data && data.error) || 'pin failed');
    }
    const idx = conversations.findIndex((c) => c && c.conversation_id === cid);
    if (idx >= 0) {
      conversations[idx] = { ...conversations[idx], ...data.conversation };
      _sortConversationCacheForSidebar();
      renderConversationList();
      _refreshChatHeader();
    }
    _logConversationManageResult('pin', startedAt, 'success', '', { target_state: pinned });
  } catch (err) {
    conversations = snapshot;
    renderConversationList();
    _refreshChatHeader();
    _logConversationManageResult('pin', startedAt, 'failure', 'pin_failed', { target_state: pinned });
    _convLog.warn('toggle conversation pin failed', {
      error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
    });
    // Surface failure to the user — silent rollback leaves a chip-flicker
    // with no explanation (typical race: another tab/device deleted the
    // conv while this pin was in flight, or the server transient-errored).
    try { await uiAlert(t('chat.pin_failed')); } catch (_) {}
  }
}

async function _renameConversation(cid, opts = {}) {
  _startConversationInlineRename(cid, opts);
}

async function _saveConversationTitle(cid, raw, opts = {}) {
  if (!cid || !Array.isArray(conversations)) return;
  const startedAt = Date.now();
  const conv = conversations.find((c) => c && c.conversation_id === cid);
  const current = (conv && conv.title) || t('chat.new_conv_title');
  const title = _normaliseConversationTitle(raw);
  if (!title) {
    _logConversationManageResult('rename', startedAt, 'blocked', 'empty_title');
    try { await uiAlert(t('chat.conv_rename_empty')); } catch (_) {}
    return false;
  }
  if (title === current) {
    _clearConversationInlineRenameState(cid);
    if (_conversationHeaderRenameCid === cid) _conversationHeaderRenameCid = null;
    renderConversationList();
    _refreshChatHeader();
    return true;
  }
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ title, project_id: _projectIdForConversation(cid) }),
    });
    const data = await res.json();
    if (!data || data.ok === false || !data.conversation) {
      throw new Error((data && data.error) || 'rename failed');
    }
    const idx = conversations.findIndex((c) => c && c.conversation_id === cid);
    if (idx >= 0) conversations[idx] = { ...conversations[idx], ...data.conversation };
    if (typeof _autoUpdateCachedConversation === 'function') _autoUpdateCachedConversation(data.conversation);
    _clearConversationInlineRenameState(cid);
    if (_conversationHeaderRenameCid === cid) _conversationHeaderRenameCid = null;
    renderConversationList();
    _refreshChatHeader();
    if (typeof renderProjectsSection === 'function') renderProjectsSection();
    if (typeof _renderProjectAllTasks === 'function') _renderProjectAllTasks();
    // The home lists unopened finished tasks by title.
    if (typeof homeRefresh === 'function') homeRefresh();
    if (window.ConversationInfo && typeof window.ConversationInfo.refresh === 'function') {
      window.ConversationInfo.refresh(cid, { silent: true });
    }
    _logConversationManageResult('rename', startedAt, 'success');
    if (typeof opts.afterSave === 'function') {
      try { await opts.afterSave(data.conversation); } catch (err) {
        _convLog.warn('conversation rename follow-up failed', {
          error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
        });
      }
    }
    return true;
  } catch (err) {
    _logConversationManageResult('rename', startedAt, 'failure', 'rename_failed');
    _convLog.warn('rename conversation failed', {
      error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
    });
    try { await uiAlert(t('chat.conv_rename_failed')); } catch (_) {}
    return false;
  }
}

function _startConversationInlineRename(cid, opts = {}) {
  if (!cid || !Array.isArray(conversations)) return;
  const conv = conversations.find((item) => item && item.conversation_id === cid);
  if (!conv) return;
  _conversationHeaderRenameCid = null;
  _conversationInlineRenameCid = cid;
  _conversationInlineRenameListId = typeof opts.anchorListId === 'string' ? opts.anchorListId : '';
  _conversationInlineRenameOriginal = String(conv.title || t('chat.new_conv_title'));
  _conversationInlineRenameDraft = _conversationInlineRenameOriginal;
  renderConversationList();
  setTimeout(() => {
    const selector = `input.conv-item-title-input[data-conv-rename-cid="${CSS.escape(cid)}"]`;
    // Every list that mounts this task now shows an editor; focus the copy in
    // the list the user acted on (the Today aggregate mirrors Project and
    // Tasks rows), falling back to the first one in document order.
    const anchorList = opts.anchorListId ? document.getElementById(opts.anchorListId) : null;
    const input = (anchorList && anchorList.querySelector(selector)) || document.querySelector(selector);
    if (input) {
      input.focus();
      input.select();
    }
  }, 0);
}

function _cancelConversationInlineRename(cid) {
  if (_conversationInlineRenameCid !== cid) return;
  _clearConversationInlineRenameState(cid);
  renderConversationList();
  _refreshChatHeader();
}

function _startConversationHeaderRename(cid) {
  if (!cid || !Array.isArray(conversations)) return;
  _clearConversationInlineRenameState();
  _conversationHeaderRenameCid = cid;
  _refreshChatHeader();
  setTimeout(() => {
    const input = document.getElementById('chat-header-title-input');
    if (input && _conversationHeaderRenameCid === cid) {
      if (typeof window.bindNameLimitControl === 'function') window.bindNameLimitControl(input);
      input.focus();
      input.select();
    }
  }, 0);
}

function _cancelConversationHeaderRename(cid) {
  if (_conversationHeaderRenameCid !== cid) return;
  _conversationHeaderRenameCid = null;
  _refreshChatHeader();
}

// All sidebar mirrors share this cache. Invalidate older in-flight list reads
// before repainting so a successful deletion cannot be undone by a late reply.
function _removeConversationFromSidebar(cid, { deferRender = false } = {}) {
  _conversationRemovalRevision++;
  const conversation = (Array.isArray(conversations) ? conversations : [])
    .find((item) => item && item.conversation_id === cid);
  // Most cleanup candidates are old history outside the loaded sidebar.
  // Still invalidate older reads, but do not allocate/sort/repaint unchanged UI.
  if (!conversation) return;
  conversations = (Array.isArray(conversations) ? conversations : [])
    .filter((item) => item && item.conversation_id !== cid);
  const page = conversation.project_id ? _conversationProjectPages.get(conversation.project_id) : _unprojectedConversationPage;
  if (page) {
    page.total = Math.max(0, (Number(page.total) || 0) - 1);
    if (page.nextOffset !== null) page.nextOffset = Math.max(0, page.nextOffset - 1);
  }
  _clearConversationInlineRenameState(cid);
  const paint = () => {
    _conversationRemovalRenderPending = false;
    renderConversationList();
  };
  if (deferRender && typeof requestAnimationFrame === 'function') {
    if (_conversationRemovalRenderPending) return;
    _conversationRemovalRenderPending = true;
    requestAnimationFrame(paint);
  } else renderConversationList();
}

async function _conversationConfirmationDetails(cid) {
  if (!cid) return null;
  const account = currentUserId;
  let task = conversations.find(item => item?.conversation_id === cid);
  if (!task) {
    try {
      const result = await window.orkas.invoke('conversations.get', { cid });
      task = result?.conversation;
    } catch (_) { return null; }
  }
  if (task?.conversation_id !== cid || currentUserId !== account) return null;
  const details = [{ labelKey: 'dialog.target.task', value: task.title || t('chat.new_conv_title') }];
  const projectId = task.project_id;
  if (projectId) {
    let project = getCachedProject(projectId);
    if (!project?.name) {
      try {
        const result = await window.orkas.invoke('projects.get', { projectId });
        project = result?.project;
      } catch (_) { /* A project may already have been removed from this account. */ }
    }
    if (currentUserId !== account) return null;
    details.push({ labelKey: 'dialog.target.parent_project', value: project?.name || t('dialog.target.unknown_project') });
  }
  return details;
}

async function _deleteConversationWithConfirm(cid, opts = {}) {
  const account = currentUserId;
  const details = await _conversationConfirmationDetails(cid);
  if (!details || currentUserId !== account) return;
  const confirmed = await uiConfirmDanger({ actionKey: 'chat.conv_del_title', messageKey: 'chat.conv_del_confirm', details });
  if (!confirmed || currentUserId !== account) return;
  const startedAt = Date.now();
  abortConvStream(cid);
  const projectId = _projectIdForConversation(cid);
  try {
    const response = await apiFetch(
      `/api/conversations/${encodeURIComponent(cid)}?project_id=${encodeURIComponent(projectId)}`,
      { method: 'DELETE' },
    );
    let result = null;
    try { result = await response.json(); } catch (_) { /* status remains authoritative */ }
    if (!response.ok || result?.ok === false) {
      throw new Error(result?.error || `delete failed (${response.status || 'unknown'})`);
    }
  } catch (err) {
    _logConversationManageResult('delete', startedAt, 'failure', 'delete_failed');
    _convLog.warn('delete conversation failed', {
      error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
    });
    await uiAlert(t('chat.message_delete_failed', { reason: t('chat.unknown_error') }));
    return false;
  }
  if (currentUserId !== account) return true;
  _removeConversationFromSidebar(cid);
  _forgetConvLocal(cid);
  if (currentCid === cid) setView('new-chat');
  _logConversationManageResult('delete', startedAt, 'success');
  if (typeof opts.afterDelete === 'function') {
    try { await opts.afterDelete(cid); } catch (err) {
      _convLog.warn('conversation delete follow-up failed', {
        error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
      });
    }
  }
  return true;
}

function _conversationActionItems(cid, opts = {}) {
  const conv = Array.isArray(conversations)
    ? conversations.find((c) => c && c.conversation_id === cid)
    : null;
  const items = [];
  if (!opts.hidePin) {
    const pinned = !!(conv && conv.pinned_at);
    items.push({
      action: 'pin',
      label: t(pinned ? 'chat.conv_unpin_title' : 'chat.conv_pin_title'),
      onClick: () => _toggleConversationPinned(cid, !pinned),
    });
  }
  items.push({
    action: 'rename',
    label: t('chat.conv_rename_title'),
    onClick: () => opts.renameInHeader ? _startConversationHeaderRename(cid) : _renameConversation(cid, opts),
  });
  // Filing a task under a project relocates it on disk, so it is offered only
  // where it means something: a conversation that is not in one already.
  if (conv && !conv.project_id) {
    if (typeof _moveConversationToExistingProject === 'function') {
      items.push({
        action: 'to-project',
        label: t('chat.conv_to_project'),
        disabled: isConvPending(cid),
        onClick: () => _moveConversationToExistingProject(cid),
      });
    }
  } else if (conv && conv.project_id) {
    // Filing can happen without a click, so offer the way back the same way.
    if (typeof _moveConversationOutOfProject === 'function') {
      items.push({
        action: 'out-of-project',
        label: t('chat.conv_out_project'),
        disabled: isConvPending(cid),
        onClick: () => _moveConversationOutOfProject(cid),
      });
    }
  }
  items.push({
    action: 'delete',
    label: t('chat.conv_del_title'),
    danger: true,
    onClick: () => _deleteConversationWithConfirm(cid, opts),
  });
  return items;
}

function _openConversationActionMenu(anchorBtn, cid, opts = {}) {
  if (!anchorBtn || !cid) return;
  let menu = document.getElementById('conversation-action-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'conversation-action-menu';
    menu.className = 'ctx-row-menu conversation-action-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  if (menu.dataset.cid === cid) { _closeConversationActionMenu(); return; }
  _closeConversationActionMenu();

  const row = anchorBtn.closest('.conv-item');
  // Remember which list opened the menu: a task can be mounted in several
  // sidebar lists, and an inline rename must focus the copy the user acted on.
  const anchorList = row && typeof row.closest === 'function' ? row.closest('[id]') : null;
  const items = _conversationActionItems(cid, {
    ...opts,
    anchorListId: anchorList && anchorList.id ? anchorList.id : '',
  });
  const renderItem = (it, idx) =>
    `<div class="ctx-row-menu-item${it.danger ? ' is-danger' : ''}${it.disabled ? ' is-disabled' : ''}" role="menuitem" tabindex="${it.disabled ? '-1' : '0'}" aria-disabled="${!!it.disabled}" data-action="${escapeHtml(it.action)}" data-action-idx="${idx}">${escapeHtml(it.label)}</div>`;
  menu.innerHTML = items.map(renderItem).join('');
  menu.dataset.cid = cid;
  menu.setAttribute('role', 'menu');
  const handleKeyDown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    const entries = [...menu.querySelectorAll('.ctx-row-menu-item')].filter(el => el.getAttribute('aria-disabled') !== 'true');
    const index = entries.indexOf(document.activeElement);
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      _closeConversationActionMenu(); anchorBtn.focus(); return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault(); if (index >= 0) entries[index].click(); return;
    }
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1
      : event.key === 'ArrowDown' ? (index + 1) % entries.length
      : event.key === 'ArrowUp' ? (index < 0 ? entries.length - 1 : (index - 1 + entries.length) % entries.length) : -1;
    if (target >= 0 && entries[target]) { event.preventDefault(); entries[target].focus(); }
  };
  menu.onkeydown = handleKeyDown;

  for (const r of document.querySelectorAll('.conv-item.is-menu-open')) r.classList.remove('is-menu-open');
  if (row) row.classList.add('is-menu-open');

  const positionMenu = () => {
    menu.style.display = 'block';
    menu.style.left = '-9999px';
    menu.style.top = '-9999px';
    const rect = anchorBtn.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const margin = 8;
    const gap = 4;
    let left = rect.right - menuRect.width;
    if (left < margin) left = margin;
    if (left + menuRect.width > window.innerWidth - margin) left = window.innerWidth - menuRect.width - margin;
    const below = rect.bottom + gap + menuRect.height <= window.innerHeight - margin;
    const top = below ? rect.bottom + gap : Math.max(margin, rect.top - menuRect.height - gap);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  };

  const bindItem = (item) => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(item.dataset.actionIdx);
      const action = items[idx];
      if (action && action.action === 'to-project' && isConvPending(cid)) return;
      if (action?.disabled) return;
      _closeConversationActionMenu();
      anchorBtn.focus();
      if (action && typeof action.onClick === 'function') action.onClick();
    });
  };
  if (items.length) {
    positionMenu();
    menu.querySelectorAll('.ctx-row-menu-item').forEach(bindItem);
    menu.querySelector('.ctx-row-menu-item:not(.is-disabled)')?.focus();
  }

  const regionQuestions = window.RegionQuestions;
  if (!regionQuestions) return;
  const userId = currentUserId;
  const navigation = _composerNavigationEpoch;
  const stillHere = () => userId === currentUserId && navigation === _composerNavigationEpoch;
  return regionQuestions.hasSavedQuestions(cid).then(hasQuestions => {
    if (menu.dataset.cid !== cid || menu.onkeydown !== handleKeyDown) return;
    if (!anchorBtn.isConnected || !stillHere()) { _closeConversationActionMenu(); return; }
    if (!hasQuestions) {
      if (!items.length) _closeConversationActionMenu();
      return;
    }
    const emptyMenu = !items.length;
    const item = {
      action: 'region-drafts', label: t('region_questions.manage'),
      onClick: () => { if (stillHere()) return regionQuestions.manageDrafts(cid, undefined, stillHere); },
    };
    const idx = items.push(item) - 1;
    const deleteItem = menu.querySelector('[data-action="delete"]');
    if (deleteItem) deleteItem.insertAdjacentHTML('beforebegin', renderItem(item, idx));
    else menu.insertAdjacentHTML('beforeend', renderItem(item, idx));
    const entry = menu.querySelector('[data-action="region-drafts"]');
    bindItem(entry);
    positionMenu();
    if (emptyMenu) entry.focus();
  });
}

function _closeConversationActionMenu() {
  const menu = document.getElementById('conversation-action-menu');
  if (menu) {
    menu.style.display = 'none';
    delete menu.dataset.cid;
  }
  for (const r of document.querySelectorAll('.conv-item.is-menu-open')) r.classList.remove('is-menu-open');
}

document.addEventListener('mousedown', (e) => {
  const menu = document.getElementById('conversation-action-menu');
  if (!menu?.dataset.cid) return;
  if (menu.contains(e.target)) return;
  if (e.target.closest && e.target.closest('.conv-item-menu')) return;
  if (e.target.closest && e.target.closest('.chat-header-menu-btn')) return;
  _closeConversationActionMenu();
}, true);
window.addEventListener('resize', _closeConversationActionMenu);
window.addEventListener('i18n-change', _closeConversationActionMenu);
window.openConversationActionMenu = _openConversationActionMenu;
window.closeConversationActionMenu = _closeConversationActionMenu;

function _bindConversationSidebarItems(container, opts = {}) {
  if (!container) return;
  const selector = opts.selector || '.conv-item';
  container.querySelectorAll('input.conv-item-title-input').forEach((input) => {
    if (input.dataset.renameBound === '1') return;
    input.dataset.renameBound = '1';
    if (typeof window.bindNameLimitControl === 'function') {
      window.bindNameLimitControl(input, _CONVERSATION_TITLE_MAX_UNITS);
    }
    const cid = input.dataset.convRenameCid;
    const original = _conversationInlineRenameCid === cid
      ? _conversationInlineRenameOriginal
      : input.value;
    let committing = false;
    const commit = async (accept) => {
      if (committing) return;
      committing = true;
      const next = _normaliseConversationTitle(input.value);
      if (!accept || !next || next === original) {
        _cancelConversationInlineRename(cid);
        committing = false;
        return;
      }
      const ok = await _saveConversationTitle(cid, next, opts);
      committing = false;
      if (!ok && _conversationInlineRenameCid === cid) {
        const activeInput = input.isConnected ? input : container.querySelector(
          `input.conv-item-title-input[data-conv-rename-cid="${CSS.escape(cid)}"]`,
        );
        if (activeInput) {
          activeInput.focus();
          activeInput.select();
        }
      }
    };
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); commit(true); }
      else if (e.key === 'Escape') { e.preventDefault(); commit(false); }
    });
    input.addEventListener('blur', () => {
      if (input.isConnected === false) return;
      return commit(true);
    });
    input.addEventListener('input', () => {
      if (_conversationInlineRenameCid === cid) _conversationInlineRenameDraft = input.value;
    });
  });
  container.querySelectorAll(selector).forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.conv-item-title-input')) return;
      if (e.target.closest('.conv-item-action')) return;
      const cid = el.dataset.cid;
      // The selected task is already mounted. Re-entering it would rebuild
      // the transcript, reset its scroll position, refresh attachments, and
      // steal composer focus even though the user's destination did not change.
      if (currentView === 'conversation' && currentCid === cid) return;
      setView('conversation', cid);
    });
  });
  container.querySelectorAll('.conv-item-menu').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      _openConversationActionMenu(btn, btn.dataset.convMenuCid, {
        ...opts,
        hidePin: btn.dataset.hidePin === '1' || !!opts.hidePin,
      });
    });
  });
}

function _renderUnprojectedConversationList() {
  if (_sidebarPaintHeldForPress(_renderUnprojectedConversationList)) return;
  const container = document.getElementById('conversation-list');
  if (!container || _conversationInlineRenameBlocksRender(container)) return;
  // Conversations with a project_id are rendered nested under their project
  // by `projects.js::renderProjectsSection`. The "Conversations" section
  // here only shows the unprojected ones — same data model as the user's
  // mental picture (projected convs live "inside" their project, the rest
  // sit in the catch-all section).
  const unprojected = (conversations || []).filter((c) => !c || !c.project_id);
  if (!unprojected.length) {
    container.innerHTML = `<div class="conv-empty" data-i18n="sidebar.conv_empty">${escapeHtml(t('sidebar.conv_empty'))}</div>`;
    return;
  }
  container.innerHTML = _renderConversationTimeBucketList(unprojected, { listId: 'conversation-list' });
  if (_unprojectedConversationPage.nextOffset !== null) {
    container.insertAdjacentHTML('beforeend', `<button type="button" class="conversation-list-load-more" data-i18n="sidebar.load_more_conversations" data-unprojected-conv-more="1">
      ${escapeHtml(t('sidebar.load_more_conversations'))}</button>`);
  }

  _bindConversationSidebarItems(container);
  container.querySelector('[data-unprojected-conv-more]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      await loadUnprojectedConversations({ append: true });
    } catch (err) {
      _convLog.warn('load more unprojected conversations failed', err);
    } finally {
      if (button.isConnected) {
        button.disabled = false;
        button.removeAttribute('aria-busy');
      }
    }
  });
}

function renderConversationList() {
  _conversationBucketDateKey = _conversationLocalDateKey();
  _sortConversationCacheForSidebar();
  _renderUnprojectedConversationList();
  if (typeof renderTodayTasksSection === 'function') renderTodayTasksSection();
  if (typeof renderProjectsSection === 'function') renderProjectsSection();

  // Page mirrors revalidate on navigation. Only their active views need the
  // new list order immediately when a background conversation gains activity.
  const view = typeof currentView === 'string' ? currentView : '';
  if (view === 'project' && typeof _renderProjectAllTasks === 'function') _renderProjectAllTasks();
  if ((view === 'auto' || view === 'project') && typeof _refreshAutoExpandedTaskConvs === 'function') {
    _refreshAutoExpandedTaskConvs();
  }

  // Reapply pending / queued status badges after the DOM was re-rendered
  // (covers both the unprojected list and the projects section's nested
  // conv items, since the helper queries by cid only).
  _refreshAllConvBadges();
}

// ─── Conversation history render ───

// Inline "create agent" entry that lives at the very end of the conversation
// history — visually a divider with a small button in the middle, anchored
// to the last message. Hidden while a stream is in flight (the scroll-pin
// spacer is present then) so it doesn't tempt the user to sediment a
// half-finished reply.
function _ensureConvCreateAgentInline() {
  const container = document.getElementById('chat-history');
  if (!container) return;
  let el = document.getElementById('conv-create-agent-inline');
  if (!el) {
    el = document.createElement('div');
    el.id = 'conv-create-agent-inline';
    el.className = 'conv-create-agent-inline';
    el.style.display = 'none';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-i18n', 'chat.create_agent_inline');
    btn.textContent = t('chat.create_agent_inline');
    btn.addEventListener('click', () => {
      if (!currentCid) return;
      const input = document.getElementById('chat-input');
      if (!input) return;
      composerSetText(input, t('chat.create_agent_message'));
      autoGrow(input, 200);
      handleChatSubmit();
    });
    el.appendChild(btn);
  }
  // Position: last child of chat-history, but BEFORE the scroll-pin spacer
  // when one exists (spacer's job is to be the literal final element).
  const spacer = container.querySelector('.chat-scroll-spacer');
  if (spacer) {
    if (el.nextSibling !== spacer) container.insertBefore(el, spacer);
  } else if (container.lastChild !== el) {
    container.appendChild(el);
  }
  const hasUserMsg = !!container.querySelector('.chat-message.user');
  const runtimeBusy = _isConvCreateAgentInlineRuntimeBusy(currentCid);
  const isStreaming = !!spacer || runtimeBusy;
  // Once any agent (other than commander / user) joins the conversation,
  // hide the entry — in a multi-agent flow the "promote a single agent"
  // semantic no longer holds. Either signal counts:
  //   1) The roster contains a member with kind === 'agent' (most
  //      authoritative — includes agents that were @-mentioned but
  //      haven't spoken yet).
  //   2) The DOM contains an utterance whose _from / fromActor is
  //      non-empty and not commander/user (fallback that fires before
  //      the member cache loads).
  const members = _groupMembersCache.get(currentCid) || [];
  const hasAgentMember = members.some((a) => a && a.kind === 'agent');
  const hasAgentMsg = hasAgentMember || Array.from(
    container.querySelectorAll('.chat-message.assistant'),
  ).some((m) => {
    const f = m.dataset.from || m.dataset.fromActor;
    return f && f !== 'commander' && f !== 'user';
  });
  el.style.display = _shouldShowConvCreateAgentInline(hasUserMsg, isStreaming, hasAgentMsg) ? '' : 'none';
}

function _isConvCreateAgentInlineRuntimeBusy(cid) {
  return !!cid && isConvPending(cid);
}

function _shouldShowConvCreateAgentInline(hasUserMsg, isStreaming, hasAgentMsg) {
  return !!hasUserMsg && !isStreaming && !hasAgentMsg;
}

// Single observer wired once — any childList change on chat-history
// (history load, send, stream final, spacer add/remove) re-runs ensure.
let _createAgentInlineObserver = null;
// Conversation detail history is deliberately page-sized. Each "older"
// request carries the previous page's opaque byte cursor, so both disk reads
// and first paint stay bounded even for very long JSONL transcripts.
const HISTORY_PAGE_SIZE = 10;
const HISTORY_AUTO_LOAD_THRESHOLD = 48;

function _isConversationMissingResponse(data) {
  if (!data || data.ok !== false) return false;
  const code = String(data.code || '').toUpperCase();
  const message = String(data.error || '').trim().toLowerCase();
  return code === 'E_CONVERSATION_NOT_FOUND'
    || code === 'E_NOT_FOUND'
    || message === 'conversation not found';
}

async function _recoverMissingConversation(cid, source = 'history') {
  if (!cid) return;
  try { abortConvStream(cid); } catch (_) {}
  try { _forgetConvLocal(cid); } catch (_) {}
  conversations = (Array.isArray(conversations) ? conversations : [])
    .filter((item) => item && item.conversation_id !== cid);
  try { renderConversationList(); } catch (_) {}
  if (currentCid === cid) {
    try { setView('new-chat'); } catch (_) {}
  }
  try { await loadConversations(); } catch (_) {}
  void source;
}

function _historyRequestUrl(
  cid,
  before = null,
  limit = HISTORY_PAGE_SIZE,
  aroundIndex = null,
  aroundMessageId = '',
  aroundTime = '',
) {
  const pageSize = Math.max(1, Math.min(500, Math.floor(Number(limit) || HISTORY_PAGE_SIZE)));
  let url = `/api/conversations/${encodeURIComponent(cid)}/history?limit=${pageSize}`;
  if (Number.isSafeInteger(before) && before >= 0) url += `&before=${before}`;
  if (Number.isSafeInteger(aroundIndex) && aroundIndex >= 0) url += `&around_index=${aroundIndex}`;
  if (aroundMessageId) url += `&around_message_id=${encodeURIComponent(aroundMessageId)}`;
  if (!aroundMessageId && aroundTime) url += `&around_time=${encodeURIComponent(aroundTime)}`;
  // The sidebar already knows the physical owner. Main treats this only as a
  // validated lookup hint and falls back safely if sync moved the conversation.
  url += `&project_id=${encodeURIComponent(_projectIdForConversation(cid))}`;
  return url;
}

function _turnNavigationRequestUrl(cid, before = null) {
  let url = `/api/conversations/${encodeURIComponent(cid)}/turns?limit=15`;
  if (Number.isSafeInteger(before) && before >= 0) url += `&before=${before}`;
  url += `&project_id=${encodeURIComponent(_projectIdForConversation(cid))}`;
  return url;
}

async function _loadConversationTurnNavigationPage(cid, before = null) {
  if (!cid || cid !== currentCid) return { turns: [], total: 0, next_cursor: null };
  const response = await apiFetch(_turnNavigationRequestUrl(cid, before));
  const data = await response.json();
  if (_isConversationMissingResponse(data)) {
    await _recoverMissingConversation(cid, 'turn_navigation');
    return { turns: [], total: 0, next_cursor: null };
  }
  if (!data?.ok) throw new Error(data?.error || 'turn navigation load failed');
  if (cid !== currentCid) return { turns: [], total: 0, next_cursor: null };
  return data;
}

async function _activateConversationTurnNavigationEntry(cid, turn) {
  if (!cid || cid !== currentCid || !turn) return false;
  const messageIndex = Number(turn.messageIndex);
  await loadConversationHistory(cid, {
    searchTarget: {
      msgId: String(turn.messageId || ''),
      ...(Number.isSafeInteger(messageIndex) && messageIndex >= 0 ? { msgIndex: messageIndex } : {}),
      role: 'user',
    },
  });
  return cid === currentCid;
}

function _openConversationTurnNavigation(cid) {
  if (!cid || !window.ConversationTurnNav?.open) return;
  const startedAt = performance.now();
  const ready = window.ConversationTurnNav.open({
    cid,
    loadPage: (before) => _loadConversationTurnNavigationPage(cid, before),
    onActivate: (turn) => _activateConversationTurnNavigationEntry(cid, turn),
  });
  if (ready && typeof ready.then === 'function') {
    void ready.then(() => {
      if (cid !== currentCid) return;
      _convLog.info('conversation detail turn navigation ready', {
        ms: Math.round(performance.now() - startedAt),
      });
    });
  }
}

let _conversationTurnNavigationSchedule = 0;

function _prepareConversationTurnNavigation(cid) {
  _conversationTurnNavigationSchedule += 1;
  if (window.ConversationTurnNav?.prepare) {
    window.ConversationTurnNav.prepare(cid || '');
    return;
  }
  const nav = document.getElementById('chat-turn-nav');
  if (nav) nav.hidden = true;
}

function _scheduleConversationTurnNavigation(cid) {
  if (!cid || cid !== currentCid) return;
  const schedule = _conversationTurnNavigationSchedule;
  const requestFrame = typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window)
    : ((callback) => setTimeout(callback, 0));
  requestFrame(() => {
    // A zero-delay task after rAF lets the transcript commit a frame before a
    // cold turn-index scan starts competing for the main process and disk.
    setTimeout(() => {
      if (schedule !== _conversationTurnNavigationSchedule || cid !== currentCid) return;
      _openConversationTurnNavigation(cid);
    }, 0);
  });
}

function _membersRequestUrl(cid) {
  return `/api/conversations/${encodeURIComponent(cid)}/members?project_id=${encodeURIComponent(_projectIdForConversation(cid))}`;
}

function _historyNextCursor(value) {
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) && cursor > 0 ? cursor : null;
}

function _setEarlierHistoryLoaderState(row, state, error = '') {
  if (!row) return;
  row.classList.toggle('is-loading', state === 'loading');
  row.classList.toggle('is-error', state === 'error');
  row.dataset.state = state;
  if (state === 'loading') {
    row.removeAttribute('aria-hidden');
    row.innerHTML = `<span class="chat-history-inline-spinner" aria-hidden="true"></span><span>${escapeHtml(t('chat.loading'))}</span>`;
    return;
  }
  if (state === 'error') {
    row.removeAttribute('aria-hidden');
    row.textContent = t('chat.load_failed', { msg: error });
    return;
  }
  row.setAttribute('aria-hidden', 'true');
  row.textContent = '';
}

// Loader rows are created and removed only by _setLoadEarlierHistory and
// _setLoadNewerHistory, which keep a reference on the container, so per-event
// scroll and wheel handling never searches the transcript for them. A rebuilt
// transcript detaches the rows, and contains() rejects the stale reference.
function _historyLoaderRow(container, key) {
  const row = container?.[key];
  return row && container.contains(row) ? row : null;
}

function _maybeAutoLoadEarlierHistory(container, userGesture = false) {
  if (!container || Number(container.scrollTop || 0) > HISTORY_AUTO_LOAD_THRESHOLD) {
    const row = _historyLoaderRow(container, '_historyEarlierRow');
    if (row?.dataset.state === 'error') _setEarlierHistoryLoaderState(row, 'idle');
    return;
  }
  if (!userGesture && _isProgrammaticStickyScroll(container)) return;
  const row = _historyLoaderRow(container, '_historyEarlierRow');
  if (!row || row.dataset.state === 'loading' || row.dataset.state === 'error') return;
  const cursor = _historyNextCursor(row.dataset.cursor);
  const cid = String(row.dataset.cid || '');
  if (cursor === null || !cid || cid !== currentCid) return;
  void _loadOlderConversationHistory(cid, cursor);
}

function _bindAutoLoadEarlierHistory(container) {
  if (!container || container._historyAutoLoadBound) return;
  container._historyAutoLoadBound = true;
  container.addEventListener('scroll', () => {
    _maybeAutoLoadEarlierHistory(container);
    _maybeAutoLoadNewerHistory(container);
  }, { passive: true });
  // A wheel/touch gesture at scrollTop=0 does not always emit another scroll
  // event. Listen for the user's continued upward intent so short pages can
  // still advance without a button.
  container.addEventListener('wheel', (event) => {
    if (Number(event?.deltaY || 0) < 0) _maybeAutoLoadEarlierHistory(container, true);
    if (Number(event?.deltaY || 0) > 0) _maybeAutoLoadNewerHistory(container, true);
  }, { passive: true });
  container.addEventListener('touchmove', () => _maybeAutoLoadEarlierHistory(container, true), { passive: true });
}

function _setLoadNewerHistory(container, cid, nextCursor, boundaryTime = Infinity) {
  const cursor = _historyNextCursor(nextCursor);
  let row = container.querySelector('.chat-history-load-newer');
  if (cursor === null) {
    row?.remove();
    container._historyNewerRow = null;
    return;
  }
  if (!row) {
    row = document.createElement('button');
    row.type = 'button';
    row.className = 'btn btn-sm chat-history-load-newer';
    const later = Array.from(container.querySelectorAll(':scope > .chat-message')).find(message => Number(message.dataset.ts) > boundaryTime);
    container.insertBefore(row, later || null);
    row.addEventListener('click', () => void _loadNewerConversationHistory(cid));
  }
  container._historyNewerRow = row;
  row.dataset.cursor = String(cursor);
  row.dataset.cid = cid;
  row.dataset.state = 'idle';
  row.dataset.i18n = 'chat.history_load_newer';
  row.textContent = t('chat.history_load_newer');
  _bindAutoLoadEarlierHistory(container);
}

function _maybeAutoLoadNewerHistory(container, userGesture = false) {
  if (!userGesture && _isProgrammaticStickyScroll(container)) return;
  const row = _historyLoaderRow(container, '_historyNewerRow');
  if (!row || row.dataset.state !== 'idle') return;
  const rect = row.getBoundingClientRect();
  const bounds = container.getBoundingClientRect();
  if (rect.top <= bounds.bottom + HISTORY_AUTO_LOAD_THRESHOLD && rect.bottom >= bounds.top) {
    void _loadNewerConversationHistory(row.dataset.cid);
  }
}

async function _loadNewerConversationHistory(cid) {
  const container = document.getElementById('chat-history');
  const row = container?.querySelector('.chat-history-load-newer');
  if (!row || cid !== currentCid || row.dataset.cid !== cid || row.dataset.state === 'loading') return;
  row.dataset.state = 'loading';
  row.dataset.i18n = 'chat.loading';
  row.textContent = t('chat.loading');
  try {
    let cursor = _historyNextCursor(row.dataset.cursor);
    let messages = [];
    while (cursor !== null && !messages.length) {
      const res = await apiFetch(`${_historyRequestUrl(cid)}&after=${cursor}`);
      const data = await res.json();
      if (cid !== currentCid || row.parentElement !== container) return;
      if (_isConversationMissingResponse(data)) {
        await _recoverMissingConversation(cid, 'newer_history');
        return;
      }
      if (!data?.ok) throw new Error('History load failed');
      const next = _historyNextCursor(data.following_cursor);
      if (next === cursor) throw new Error('History cursor did not advance');
      // Live messages can arrive while this page is in flight. Deduplicate
      // against the current transcript, not the pre-request snapshot.
      const knownIds = new Set(Array.from(container.querySelectorAll('.chat-message[data-msg-id]'), el => el.dataset.msgId));
      const raw = Array.isArray(data.history) ? data.history : [];
      raw.forEach(message => window.CliAsyncInput?.observe(cid, message));
      messages = _collapseSupersededInterruptionRecords(_mergeNativeSegmentRecords(
        raw.filter(gm => _isVisibleGroupHistoryRecord(gm) && (!gm.id || !knownIds.has(String(gm.id)))), cid,
      )).map(_groupMsgToLegacy);
      cursor = next;
    }
    const top = container.scrollTop;
    // The user may have sent a message and scrolled beyond the gap while the
    // read was pending. Keep that live row in view when filling the gap above
    // it; an absolute scrollTop would pull the viewport back into old history.
    let anchor = row.nextElementSibling;
    while (anchor && (!anchor.classList.contains('chat-message')
        || anchor.getBoundingClientRect().bottom <= container.getBoundingClientRect().top)) {
      anchor = anchor.nextElementSibling;
    }
    if (anchor && anchor.getBoundingClientRect().top >= container.getBoundingClientRect().bottom) anchor = null;
    const anchorTop = anchor?.getBoundingClientRect().top;
    const followBottom = !!anchor && !container._stickyUserPaused && _isNearBottom(container);
    const fragment = document.createDocumentFragment();
    messages.forEach(message => {
      const added = appendChatMessage(message, false, { cid, container: fragment, historyHydration: true });
      if (added) _joinNewerHistoryTurn(container, added);
    });
    container.insertBefore(fragment, row);
    _setLoadNewerHistory(container, cid, cursor);
    _setHistoryLatestAction(container, cid);
    _markProgrammaticStickyScroll(container);
    const behavior = container.style.scrollBehavior;
    container.style.scrollBehavior = 'auto';
    container.scrollTop = followBottom ? container.scrollHeight
      : top + (anchor?.isConnected ? anchor.getBoundingClientRect().top - anchorTop : 0);
    container.style.scrollBehavior = behavior;
    if (!anchor) {
      container._stickyEnabled = false;
      container._stickyUserPaused = true;
    }
    if (_messageSelectionState?.cid === cid) _syncMessageSelectionUi();
  } catch (_) {
    if (row.parentElement === container) {
      row.dataset.state = 'error';
      row.dataset.i18n = 'chat.history_retry_newer';
      row.textContent = t('chat.history_retry_newer');
    }
  }
}

// A forward page can continue a native turn whose earlier segments are already
// painted. Join its earlier text and tool history into the final row's shared
// process disclosure; the newest message remains the only answer body.
function _joinNewerHistoryTurn(container, added) {
  const actor = added.dataset.fromActor;
  const turn = added.dataset.turnId;
  if (!turn || !_isFoldableSegmentActor(actor) || _rowSegmentIndex(added) < 0) return;
  const prior = Array.from(container.querySelectorAll('.chat-message[data-turn-id]')).find(row =>
    row !== added && row.dataset.turnId === turn && row.dataset.fromActor === actor
    && row.dataset.msgId && _rowSegmentIndex(row) < _rowSegmentIndex(added));
  if (!prior) return;
  const bubble = added.querySelector('.chat-bubble');
  const oldBubble = prior.querySelector('.chat-bubble');
  if (!bubble || !oldBubble) return;
  const previousText = prior._historyLegacyMessage?.content
    || oldBubble.querySelector(':scope > .markdown-body')?.textContent || '';
  const commentary = _nativeSegmentCommentary({ text: previousText,
    display_phase: prior._historyLegacyMessage?.display_phase });
  if (_isSettledAnswerRecord({ display_phase: prior._historyLegacyMessage?.display_phase, text: previousText })) {
    // The earlier row is a reply completed before background work: it stays
    // in the body above the newer one, not in process narration.
    _paintSettledAnswer(added, _rowSegmentIndex(prior), previousText);
    added._narration = [...(prior._narration || []), ...(added._narration || [])];
  } else {
    added._narration = [...(prior._narration || []),
      { seg: _rowSegmentIndex(prior), text: previousText }, ...(added._narration || [])];
  }
  const process = [...(prior._persistedProcessItems || []), ...commentary, ...(added._persistedProcessItems || [])];
  const processParts = [...(prior._persistedProcessParts || [{ items: prior._persistedProcessItems || [] }]),
    { items: commentary }, ...(added._persistedProcessParts || [{ items: added._persistedProcessItems || [] }])];
  const expanded = prior.querySelector('.stream-process')?.open === true;
  added.querySelector('.stream-process')?.remove();
  _renderPersistedProcess(added, process, { expanded, parts: processParts });
  prior.replaceWith(added);
}

function _setHistoryLatestAction(container, cid) {
  let button = document.getElementById('chat-history-latest');
  if (!button) {
    button = document.createElement('button');
    button.id = 'chat-history-latest';
    button.className = 'btn btn-sm';
    container.after(button);
    button.addEventListener('click', () => void loadConversationHistory(currentCid));
  }
  button.textContent = t('chat.history_latest');
  button.dataset.i18n = 'chat.history_latest';
  button.hidden = !container.querySelector('.chat-history-load-newer');
}

function _setLoadEarlierHistory(container, cid, nextCursor) {
  if (!container) return;
  const existing = container.querySelector('.chat-history-load-earlier');
  const cursor = _historyNextCursor(nextCursor);
  if (cursor === null) {
    if (existing) existing.remove();
    container._historyEarlierRow = null;
    return;
  }
  const row = existing || document.createElement('div');
  row.className = 'chat-history-load-earlier';
  row.setAttribute('role', 'status');
  row.setAttribute('aria-live', 'polite');
  row.dataset.cid = String(cid || '');
  row.dataset.cursor = String(cursor);
  _setEarlierHistoryLoaderState(row, 'idle');
  if (!existing) container.insertBefore(row, container.firstChild);
  container._historyEarlierRow = row;
  _bindAutoLoadEarlierHistory(container);
}

async function _loadOlderConversationHistory(cid, before) {
  if (!cid || cid !== currentCid) return;
  const container = document.getElementById('chat-history');
  if (!container) return;
  if (container._historyOlderLoading) return container._historyOlderLoading;
  const row = container.querySelector('.chat-history-load-earlier');
  const initialCursor = _historyNextCursor(before);
  if (!row || initialCursor === null) return;

  const run = (async () => {
    _setEarlierHistoryLoaderState(row, 'loading');
    const previousScrollHeight = Number(container.scrollHeight || 0);
    const previousScrollTop = Number(container.scrollTop || 0);
    try {
      const knownIds = new Set(Array.from(container.querySelectorAll('.chat-message[data-msg-id]'))
        .map((el) => el.dataset.msgId)
        .filter(Boolean));
      const visitedCursors = new Set();
      let cursor = initialCursor;
      let nextCursor = initialCursor;
      let page = [];
      let rawRows = 0;

      // Task transcripts can contain full raw pages made only of internal
      // dispatch/routing records. Advance across those pages in the same load
      // so reaching the top never appears to do nothing.
      while (cursor !== null && page.length === 0) {
        if (visitedCursors.has(cursor)) throw new Error('history cursor did not advance');
        visitedCursors.add(cursor);
        const res = await apiFetch(_historyRequestUrl(cid, cursor));
        const data = await res.json();
        if (_isConversationMissingResponse(data)) {
          await _recoverMissingConversation(cid, 'older_history');
          return;
        }
        if (!data?.ok) throw new Error(data?.error || 'load failed');
        if (cid !== currentCid || row.parentElement !== container) return;

        const rawHistory = Array.isArray(data.history) ? data.history : [];
        // Hydrate replies before questions so answered history never flashes an active form.
        for (const message of rawHistory) window.CliAsyncInput?.observe(cid, message);
        rawRows += rawHistory.length;
        page = _collapseSupersededInterruptionRecords(
          _mergeNativeSegmentRecords(
            rawHistory.filter((gm) => (
              _isVisibleGroupHistoryRecord(gm)
              && (!gm.id || !knownIds.has(String(gm.id)))
            )),
            cid,
          ),
        );
        nextCursor = _historyNextCursor(data.next_cursor);
        if (nextCursor !== null && nextCursor === cursor) {
          throw new Error('history cursor did not advance');
        }
        cursor = nextCursor;
      }

      // A turn can span pages. Its older segments belong to the bubble its
      // later segments already occupy, not to a second bubble below it —
      // _mergeNativeSegmentRecords above already absorbed those and dropped
      // them, so whatever is left here genuinely needs a bubble of its own.
      const messages = _sortHistoryMessages(page.map(_groupMsgToLegacy));
      const fragment = document.createDocumentFragment();
      messages.forEach((msg) => appendChatMessage(msg, false, {
        cid,
        container: fragment,
        historyHydration: true,
      }));
      // Keep the auto-load sentinel as the first child. Every successively
      // older page lands immediately after it and before the already-mounted
      // transcript, preserving chronological order across repeated loads.
      container.insertBefore(fragment, row.nextSibling);
      _removeSupersededInterruptionBubbles(container);
      _setLoadEarlierHistory(container, cid, nextCursor);
      if (_messageSelectionState?.cid === cid) _syncMessageSelectionUi();
      _restoreOlderHistoryPrependScroll(container, previousScrollHeight, previousScrollTop);
      _convLog.info('older conversation history loaded', {
        cid,
        before: initialCursor,
        next_cursor: nextCursor,
        raw_rows: rawRows,
        visible_rows: messages.length,
        absorbed_rows: page.length - messages.length,
      });
    } catch (err) {
      _convLog.warn('load older conversation history failed', err);
      if (row.parentElement === container) {
        _setEarlierHistoryLoaderState(row, 'error', err?.message || String(err));
      }
    }
  })();
  container._historyOlderLoading = run;
  try {
    await run;
  } finally {
    if (container._historyOlderLoading === run) container._historyOlderLoading = null;
  }
}

function _findConversationHistorySearchTarget(container, target = {}) {
  if (!container) return null;
  let messages = Array.from(container.querySelectorAll('.chat-message'));
  const msgId = String(target.msgId || '').trim();
  if (msgId) {
    const byId = messages.find((message) => String(message.dataset?.msgId || '') === msgId);
    if (byId) return byId;
    // A paging index may have shifted since the search. Allow positional
    // matching for legacy rows without an id, never for a different id.
    messages = messages.filter((message) => !message.dataset?.msgId);
  }
  const msgIndex = Number(target.msgIndex);
  if (Number.isSafeInteger(msgIndex) && msgIndex >= 0) {
    const byIndex = messages.find((message) => Number(message.dataset?.msgIndex) === msgIndex);
    if (byIndex) return byIndex;
  }
  const targetTs = _msTs(target.time);
  if (!targetTs) return null;
  const role = target.role === 'user' || target.role === 'assistant' ? target.role : '';
  return messages.find((message) => (
    Number(message.dataset?.ts || 0) === targetTs
    && (!role || message.classList?.contains(role))
  )) || null;
}

function _flashConversationHistorySearchTarget(target) {
  if (!target) return;
  const container = target.closest?.('.chat-history') || target.parentElement;
  if (container) {
    if (container._scrollPinActive) _setChatScrollOffset(false, container);
    // `.chat-history` has CSS smooth scrolling for ordinary navigation. A
    // search hit is an exact address, so assign scrollTop directly and mark
    // the resulting event as programmatic. Besides making the jump instant,
    // this prevents the top-of-page auto-loader from interpreting the jump as
    // user intent and walking through earlier pages one by one.
    const previousBehavior = container.style?.scrollBehavior || '';
    if (container.style) container.style.scrollBehavior = 'auto';
    _markProgrammaticStickyScroll(container);
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const centeredTop = Number(container.scrollTop || 0)
      + targetRect.top - containerRect.top
      - (Number(container.clientHeight || 0) - targetRect.height) / 2;
    container.scrollTop = Math.max(0, centeredTop);
    container._stickyEnabled = false;
    container._stickyUserPaused = true;
    requestAnimationFrame(() => {
      if (container.style) container.style.scrollBehavior = previousBehavior;
    });
  }
  target.classList.add('search-flash');
  setTimeout(() => target.classList.remove('search-flash'), 1600);
}

function _revealConversationHistorySearchTarget(cid, target = {}, reportMissing = true) {
  if (!cid || cid !== currentCid) return false;
  const container = document.getElementById('chat-history');
  if (!container) return false;
  const message = _findConversationHistorySearchTarget(container, target);
  if (!message) {
    // The mounted transcript was searched and the target is not in it. A
    // quoted reference reports its missing original; search hits stay silent.
    if (reportMissing && typeof target.onMiss === 'function') target.onMiss();
    return false;
  }
  _flashConversationHistorySearchTarget(message);
  return true;
}

function _navigateMountedConversationHistoryTarget(cid, target) {
  const pendingJump = _conversationHistoryLoad;
  if (pendingJump?.keepLive && _isCurrentHistoryLoad(pendingJump)) {
    _conversationHistoryLoad = null;
  }
  if (!_revealConversationHistorySearchTarget(cid, target, false)) {
    void loadConversationHistory(cid, { searchTarget: target, keepLive: true });
  }
}

function _ensureCreateAgentInlineObserver() {
  if (_createAgentInlineObserver) return;
  const target = document.getElementById('chat-history');
  if (!target) return;
  _createAgentInlineObserver = new MutationObserver(_ensureConvCreateAgentInline);
  _createAgentInlineObserver.observe(target, { childList: true });
  _ensureConvCreateAgentInline();
}

/**
 * A pending controller outlives whichever actor first adopted its loading row.
 * History recovery may only reattach that row when it is still a live target
 * for the runtime snapshot. Persisted/finalized rows are owned by canonical
 * history, and actor/turn mismatches belong to an earlier orchestration step.
 */
function _canReattachPendingLoadingEl(
  loadingEl,
  activeTurns = [],
  inFlightActors = [],
  hasActiveTurnsField = false,
) {
  if (!loadingEl) return false;
  const data = loadingEl.dataset || {};
  if (data.finalized === '1' || data.msgId) return false;

  const actorId = String(data.fromActor || '');
  const turnId = _normaliseTurnId(data.turnId);
  const renderKey = String(data.renderKey || '');
  // The controller's untouched hidden row is actor-neutral and safe to adopt
  // after the snapshot identifies the current worker.
  if (!actorId && !turnId && !renderKey) return true;

  if (hasActiveTurnsField) {
    return activeTurns.some((turn) => {
      if (String(turn?.actor || '') !== actorId) return false;
      const activeTurnId = _normaliseTurnId(turn?.turn_id);
      return !turnId || !activeTurnId || turnId === activeTurnId;
    });
  }
  if (inFlightActors.length && actorId) return inFlightActors.includes(actorId);
  // Legacy/stale snapshots without actor identity cannot disprove ownership.
  // Keep the live row so the controller closure does not lose direct deltas.
  return true;
}

function _ensureRuntimeActorPlaceholders(
  cid,
  fallbackPh,
  activeTurns,
  inFlightActors,
  hasActiveTurnsField,
) {
  let primary = null;
  if (hasActiveTurnsField) {
    for (const turn of activeTurns) {
      const ph = _ensureActorPlaceholder(
        cid, turn.actor, fallbackPh, turn.turn_id, turn.msg_id, turn.started_at_ms,
      );
      if (!primary && ph) primary = ph;
    }
  } else {
    for (const actorId of inFlightActors) {
      const ph = _ensureActorPlaceholder(cid, actorId, fallbackPh);
      if (!primary && ph) primary = ph;
    }
  }
  return primary;
}

// Only the current load may replace the shared transcript. Keep admitted
// messages arriving during its request until the snapshot has been painted.
let _conversationHistoryLoad = null;
const _liveDisplayWatermarks = new Map();

function _deferHistoryLoadProcess(cid, event) {
  const load = _conversationHistoryLoad;
  if (!load || !load.collectingProcess || load.cid !== cid || !_isCurrentHistoryLoad(load)) return false;
  load.processEvents.push(event);
  return true;
}

// A snapshot replaces only unfinished rows. Persisted terminal rows always win,
// including a reply that arrived while the history request was in flight.
function _restoreLiveDisplaySnapshot(cid, snapshot) {
  if (cid !== currentCid || !snapshot || !Array.isArray(snapshot.turns)) return;
  const turns = new Set();
  for (const turn of snapshot.turns) {
    if (!turn?.turn_id || !Array.isArray(turn.records) || !turn.records.length) continue;
    turns.add(turn.turn_id);
    if (_turnHasEndedRow(cid, turn.turn_id)) continue;
    const records = turn.records;
    const current = records[records.length - 1];
    const oldRows = _unpersistedTurnRows(cid, turn.actor, turn.turn_id);
    const wasOpen = oldRows[0]?.querySelector?.('.stream-process')?.open;
    let row = oldRows.find((candidate) => Number(candidate.dataset.renderKey?.split(':').pop()) === Number(current.seg));
    // Reuse the live row so already-mounted artifact cards remain interactive.
    if (!row && _isFoldableSegmentActor(turn.actor)) row = oldRows[0];
    for (const previous of oldRows) {
      _cancelPendingStreamRaf(previous);
      _groupPlaceholders.delete(_phKey(cid, previous.dataset.renderKey));
      if (previous !== row) {
        if (previous._activityTimer) clearInterval(previous._activityTimer);
        previous.remove();
      }
    }
    _absorbedTurnSegments.delete(`${cid}|${turn.turn_id}`);
    if (row) {
      // Repainting a recovered body is frame-deferred (and math is prepared
      // offscreen). Keep the same segment readable until that paint commits,
      // including its parser cache and mounted math/media nodes. Empty bodies
      // and segment changes must still retire the previous segment's text.
      const keepBody = _rowSegmentIndex(row) === Number(current.seg) && !!current.text;
      _stampRenderKey(row, cid, _segmentRenderKey(turn.turn_id, current.seg));
      row.querySelector('[data-role="process"]')?.replaceChildren();
      const final = row.querySelector('[data-role="final"]');
      if (final && !keepBody) {
        final.textContent = '';
        if (final.style) final.style.display = 'none';
        delete row.dataset.streamPaintedDisplay;
      }
      row._nativeProcessBoundary = null;
      row._narration = [];
      row._commentaryLine = null;
      row._commentaryBuf = '';
      delete row._processDisplayContext;
      delete row._reasoningSummaryById;
      for (const key of ['narrationSegs', 'nativeClassifiedSeg', 'streamBuf', 'finalText', 'streamDisplay',
        'streamPhase', 'commentaryFinalized', 'commentaryStreamed']) delete row.dataset[key];
    } else {
      row = _ensureActorPlaceholder(
        cid, turn.actor, null, turn.turn_id, turn.msg_id, turn.started_at_ms, current.seg,
      );
    }
    if (!row) continue;
    for (const record of records.slice(0, -1)) {
      _absorbSegmentRecord(cid, record, row, { replayProcess: true });
    }
    _replayPersistedProcessItems(row, current.process);
    if (current.text) _streamingAppendFinalDelta(row, current.text, current.display_phase === 'pending' ? 'pending' : undefined);
    _restoreStreamingMessageActivityPosition(row, turn.activity_after_message_id);
    const details = row.querySelector?.('.stream-process');
    if (details && typeof wasOpen === 'boolean') details.open = wasOpen;
    const pending = pendingConvs.get(cid);
    if (pending && (!pending.loadingEl?.isConnected || pending.loadingEl.dataset?.turnId === turn.turn_id)) {
      pending.loadingEl = row;
    }
  }
  if (Number.isSafeInteger(snapshot.sequence)) _liveDisplayWatermarks.set(cid, { sequence: snapshot.sequence, turns });
  else _liveDisplayWatermarks.delete(cid);
  _offViewLiveDisplayDirty.delete(cid);
}

function _isSnapshottedProcess(cid, event) {
  const snapshot = _liveDisplayWatermarks.get(cid);
  // The sequence is conversation-wide, including turns already completed by
  // the snapshot. Their delayed IPC events must not reopen a retired row.
  return !!snapshot
    && Number.isSafeInteger(event.display_seq) && event.display_seq <= snapshot.sequence;
}

function _finishHistoryLoadProcess(load) {
  if (!_isCurrentHistoryLoad(load)) return;
  load.collectingProcess = false;
  const events = load.processEvents.splice(0);
  for (const event of events) _handleGroupBusEvent(load.cid, pendingConvs.get(load.cid)?.loadingEl, event, { archive: true });
}

function _isCurrentHistoryLoad(load) {
  return _conversationHistoryLoad === load && load.cid === currentCid
    && (!load.keepLive || load.navigationEpoch === _composerNavigationEpoch)
    && document.getElementById('chat-history') === load.container;
}

function _rememberHistoryLoadMessage(cid, message, turnEnd = false) {
  const load = _conversationHistoryLoad;
  if (!load || load.cid !== cid || !_isCurrentHistoryLoad(load)
      || !message?.id || message.deleted_at || !_isVisibleGroupHistoryRecord(message)) return;
  if (turnEnd && message.turn_id) load.endedTurnIds.add(String(message.turn_id));
  if (load.collecting) load.messages.set(String(message.id), message);
}

async function loadConversationHistory(cid, opts = {}) {
  const perfStartedAt = performance.now();
  const container = document.getElementById('chat-history');
  if (!container || cid !== currentCid) return;
  if (!opts.preserveScroll) _scheduleConversationTaskLinksRefresh();
  container._conversationDisplayCid = cid;
  const previousLoad = _conversationHistoryLoad;
  const keepLive = opts.keepLive === true && !!opts.searchTarget;
  if (keepLive && previousLoad?.cid === cid) _finishHistoryLoadProcess(previousLoad);
  const load = {
    cid, container, collecting: true, collectingProcess: !keepLive, painted: false,
    keepLive, navigationEpoch: keepLive ? _composerNavigationEpoch : null,
    processEvents: previousLoad?.cid === cid && previousLoad.collectingProcess
      ? previousLoad.processEvents : [],
    messages: previousLoad?.cid === cid && previousLoad.collecting
      ? previousLoad.messages : new Map(),
    endedTurnIds: previousLoad?.cid === cid && previousLoad.collecting
      ? previousLoad.endedTurnIds : new Set(),
  };
  _conversationHistoryLoad = load;
  const preserveScroll = opts && opts.preserveScroll === true;
  const refreshDisplay = preserveScroll && opts.refreshDisplay === true;
  // A newer full load supersedes one deferred while the transcript was hidden.
  if (!refreshDisplay) _deferredHistoryLoad = null;
  let scrollSnapshot = preserveScroll ? _captureHistoryReloadScroll(container) : null;
  // A task switch rebuilds this container. Cancel any delayed send-time pin
  // before replacing its children; otherwise a queued double-rAF callback can
  // re-append the old turn's spacer after the new task has rendered. A
  // preserve-scroll reconcile may run mid-stream, so keep the active turn's
  // pin in that one case.
  if (!keepLive && (!preserveScroll || !isConvPending(cid))) {
    _setChatScrollOffset(false, container);
  }
  if (!keepLive) container.classList.remove('has-scroll-offset');
  if (!preserveScroll && !keepLive) {
    container.innerHTML = `<div class="empty">${escapeHtml(t('chat.loading'))}</div>`;
  }
  _ensureCreateAgentInlineObserver();
  try {
    // Start the independent IPC requests first. Agent names are still ready
    // before transcript rendering, but a cold summary-cache fill no longer
    // serializes ahead of the history round trip.
    const historyStartedAt = performance.now();
    const historyPromise = apiFetch(_historyRequestUrl(
      cid,
      null,
      HISTORY_PAGE_SIZE,
      Number(opts.searchTarget?.msgIndex),
      String(opts.searchTarget?.msgId || ''),
    ) + (keepLive ? '' : '&live=1'));
    const membersStartedAt = performance.now();
    const membersPromise = _refreshGroupMembers(cid).then((actors) => {
      _convLog.info('conversation detail members ready', {
        cid,
        ms: Math.round(performance.now() - membersStartedAt),
        count: Array.isArray(actors) ? actors.length : 0,
      });
      return actors;
    }).catch((err) => {
      _convLog.warn('conversation detail members refresh failed', err);
      return [];
    });
    // Warm `_agentsCache` if a chat-first session never visited the Agents
    // tab, but keep identity enrichment outside the transcript paint gate.
    // The bounded history can render with a neutral fallback and repaint only
    // names/avatars when this secondary catalog becomes ready.
    const agentsStartedAt = performance.now();
    const agentsPromise = (async () => {
      if (typeof loadAgents !== 'function'
          || typeof _agentsCache === 'undefined' || _agentsCache) return;
      try {
        await loadAgents(false, { summary: true });
        if (Array.isArray(_agentsCache)) {
          _convLog.info('conversation detail agents ready', {
            ms: Math.round(performance.now() - agentsStartedAt),
            count: _agentsCache.length,
          });
          _refreshMountedConversationActorIdentities(cid);
        }
      } catch (_) {
        _convLog.warn('conversation detail agents refresh failed', {
          failure_stage: 'agent_catalog',
        });
      }
    })();
    // Member avatars and deleted-Agent fallback names are secondary detail.
    // Start their refresh with history, but do not make the 10-row transcript
    // wait for member-file reads and per-Agent enrichment. The startup Agent
    // summary covers normal labels; completion repaints header/placeholders.
    const res = await historyPromise;
    if (!_isCurrentHistoryLoad(load)) return;
    const historyResponseMs = Math.round(performance.now() - historyStartedAt);
    const parseStartedAt = performance.now();
    const data = await res.json();
    if (!_isCurrentHistoryLoad(load)) return;
    const jsonParseMs = Math.round(performance.now() - parseStartedAt);
    if (_isConversationMissingResponse(data)) {
      await _recoverMissingConversation(cid, 'history');
      return;
    }
    if (!data.ok) throw new Error(data.error || 'load failed');
    if (cid !== currentCid) return;
    // A foreground request can finish after the native window hides. Main
    // retains the latest display, so defer DOM recovery until it is visible.
    if (!_isConversationDisplayVisible(cid)) {
      _offViewLiveDisplayDirty.add(cid);
      if (!refreshDisplay) {
        _deferredHistoryLoad = { cid, opts: keepLive ? { searchTarget: opts.searchTarget } : opts };
      }
      return;
    }
    // The history request is asynchronous. The user may scroll upward after
    // this background reconcile starts but before its response arrives, so
    // the start-of-request snapshot can already be stale. Re-capture at the
    // last safe point before replacing the transcript DOM.
    if (preserveScroll) scrollSnapshot = _captureHistoryReloadScroll(container);
    const convMeta = data.conversation || {};
    // Cleanup, search and Home can open history outside the loaded sidebar
    // slice. Its history receipt already carries the persisted identity; seed
    // the shared cache without overwriting a newer cached rename or live state.
    if (convMeta.conversation_id === cid
        && !conversations.some((conversation) => conversation?.conversation_id === cid)) {
      _appendConversationSlice([convMeta]);
      _refreshChatHeader();
    }
    if (Array.isArray(data.live_display?.active_turns)) {
      convMeta.active_turns = data.live_display.active_turns;
      if (convMeta.active_turns.length) {
        convMeta.processing = true;
        convMeta.processing_since ||= new Date().toISOString();
      }
    }
    // A terminal event received during this request is newer than its active
    // snapshot. Keep the persisted reply out of live-segment folding; otherwise
    // stream cleanup deletes it as an orphan when the next actor finishes.
    if (Array.isArray(convMeta.active_turns) && load.endedTurnIds.size) {
      convMeta.active_turns = convMeta.active_turns.filter(
        (turn) => !load.endedTurnIds.has(_normaliseTurnId(turn?.turn_id || turn?.turnId)),
      );
    }
    if (!keepLive) _rememberServerFloor(cid, convMeta);
    // History reload: drop ALL per-actor placeholder map entries — the
    // `container.innerHTML=''` below detaches every placeholder DOM node,
    // including the ones for this cid. Keeping `${cid}:*` entries leaves
    // the map pointing at orphan nodes; the next `_consumeActorPlaceholder`
    // would find an entry whose `parentElement` is null, fall through to
    // the `appendChatMessage` fallback, and any deltas accumulated on
    // that orphan during the in-flight stream are lost (the symptom users
    // see as "the in-flight reply bubble disappears + a duplicate final
    // appears below"). After clearing, the next `_ensureActorPlaceholder`
    // re-adopts `state.loadingEl` (re-attached below via the
    // `isConvPending` branch) for the first actor and mints fresh
    // placeholders for any additional actors — no orphan window.
    if (!refreshDisplay && !keepLive) _groupPlaceholders.clear();
    // Drop internal plan-step dispatch messages (commander → agent
    // hand-off) AND redundant routing-only commander tails (the "second
    // commander bubble" — read agent.json + hand_off_to, no prose). The user
    // already saw the narration seg bubble; surfacing these adds noise. The
    // canonical history still carries dispatches for task recovery.
    const renderStartedAt = performance.now();
    const rawHistory = Array.isArray(data.history) ? data.history : [];
    // Hydrate replies before questions so answered history never flashes an active form.
    for (const message of rawHistory) window.CliAsyncInput?.observe(cid, message);
    const responseIndexes = Array.isArray(data.history_indexes) ? data.history_indexes : [];
    const responsePageStart = Number(data.page_start);
    const indexedHistory = rawHistory.map((gm, offset) => {
      if (!gm || typeof gm !== 'object') return gm;
      const explicitIndex = Number(responseIndexes[offset]);
      const fallbackIndex = Number.isSafeInteger(responsePageStart) && responsePageStart >= 0
        ? responsePageStart + offset
        : Number.NaN;
      const sourceIndex = Number.isSafeInteger(explicitIndex) && explicitIndex >= 0
        ? explicitIndex
        : fallbackIndex;
      return Number.isSafeInteger(sourceIndex) && sourceIndex >= 0
        ? { ...gm, _history_index: sourceIndex }
        : gm;
    });
    const snapshotIds = new Set(rawHistory.filter((gm) => gm?.id).map((gm) => String(gm.id)));
    for (const [id, message] of load.messages) {
      if (snapshotIds.has(id)) continue;
      // Live arrivals have no authoritative history index. Do not assign a
      // page-relative index that could misdirect a later search jump.
      indexedHistory.push(message);
      window.CliAsyncInput?.observe(cid, message);
    }
    for (const message of indexedHistory) {
      _clearUnconfirmedConversationSend(cid, message);
      if (message?.turn_id && _isTerminalGroupHistoryRecord(message)) load.endedTurnIds.add(message.turn_id);
    }
    // The transcript is rebuilt below, so the rows now in the DOM are not the
    // live rows to consult. A foldable turn the runtime still lists as active
    // gets its persisted segments restored into a live row after the rebuild
    // (`_restoreLiveTurnRows`) instead of settling as a history bubble the
    // next segment could not join.
    const rebuildActiveTurns = _normaliseActiveTurns(convMeta.active_turns)
      .filter(turn => !load.endedTurnIds.has(turn.turn_id));
    const rebuildProcessingFresh = convMeta.processing === true
      && convMeta.processing_since
      && (Date.now() - new Date(convMeta.processing_since).getTime()) < 15 * 60 * 1000;
    const liveTurnGroups = [];
    const visibleGroupHistory = _collapseSupersededInterruptionRecords(
      _mergeNativeSegmentRecords(indexedHistory.filter(_isVisibleGroupHistoryRecord), cid, {
        rebuild: !keepLive,
        activeTurnIds: new Set(rebuildProcessingFresh ? rebuildActiveTurns.map((turn) => turn.turn_id) : []),
        liveTurnGroups,
      }),
    );
    const history = _sortHistoryMessages(visibleGroupHistory.map(_groupMsgToLegacy));
    if (refreshDisplay) {
      // Foreground recovery preserves loaded older pages, mounted cards and
      // reading position. Only canonical arrivals and unfinished rows change.
      _latestActiveTurns.set(cid, rebuildActiveTurns);
      for (const message of indexedHistory) {
        if (message?.from === 'user') _renderOrClaimPersistedUserMessage(cid, message, { autoScroll: false });
      }
      await _recoverPolledVisibleMessages(cid, indexedHistory);
      if (!_isCurrentHistoryLoad(load)) return;
    } else if (!history.length) {
      if (keepLive) {
        _revealConversationHistorySearchTarget(cid, opts.searchTarget);
        return;
      }
      container.innerHTML = `<div class="empty">${escapeHtml(t('chat.empty'))}</div>`;
    } else {
      // A background rebuild must keep the action node that owns an in-flight
      // updater and its result. Scope reuse to the exact message and actor;
      // leaving this transcript still discards these transient controls.
      const cliUpgradeControls = new Map();
      for (const row of container.querySelectorAll('.chat-message[data-msg-id]')) {
        const control = row.querySelector('.local-cli-upgrade-control');
        if (control?.dataset.state) {
          cliUpgradeControls.set(JSON.stringify([row.dataset.msgId, row.dataset.fromActor]), control);
        }
      }
      if (!keepLive) container.innerHTML = '';
      // The history array is already time-sorted above. Stage it off-DOM and
      // bypass the live-event dedupe/sorted-insertion work: doing either for
      // every persisted row turns even a small paged cold open into repeated DOM
      // tree scans. Live messages and recovery paths still use the guarded
      // incremental insertion path below.
      const historyFragment = document.createDocumentFragment();
      history.forEach((msg) => {
        const row = appendChatMessage(msg, false, {
          cid,
          // Only stamp authoritative source indexes returned by an anchored
          // history read. A normal latest-page row has no global index; using
          // its local 0..9 offset would let a later search falsely match it.
          msgIndex: Number.isSafeInteger(msg?._history_index) ? msg._history_index : undefined,
          container: historyFragment,
          historyHydration: true,
          cliUpgradeControl: cliUpgradeControls.get(JSON.stringify([msg._msg_id, msg._from])),
        });
        // Retain terminal identity across the DOM rebuild so a stale live
        // display snapshot or deferred process event cannot reopen this turn.
        _stampTurnEndRow(row, { turn_id: msg._turn_id }, msg._turn_end === true || load.endedTurnIds.has(msg._turn_id));
      });
      if (keepLive) {
        if (!_findConversationHistorySearchTarget(historyFragment, opts.searchTarget)) {
          _revealConversationHistorySearchTarget(cid, opts.searchTarget);
          return;
        }
        // An explicit jump replaces only the history window. Keep mounted
        // stream owners connected, including concurrent Agent replies.
        const controllerRow = pendingConvs.get(cid)?.loadingEl;
        const liveRows = new Set();
        if (controllerRow && !controllerRow.dataset.msgId && controllerRow.dataset.finalized !== '1') liveRows.add(controllerRow);
        for (const [key, row] of _groupPlaceholders) {
          if (!key.startsWith(`${cid}|`) || row.parentElement !== container) continue;
          if (!row.dataset.msgId && row.dataset.finalized !== '1') liveRows.add(row);
          else _groupPlaceholders.delete(key);
        }
        for (const node of Array.from(container.childNodes)) {
          if (!liveRows.has(node)) node.remove();
        }
        container.insertBefore(historyFragment, container.firstChild);
      } else {
        container.appendChild(historyFragment);
      }
    }
    for (const entry of _unconfirmedConversationSends.values()) {
      if (entry.cid !== cid || entry.row.parentElement === container) continue;
      container.querySelector('.empty')?.remove();
      _showConversationSendStatus(entry.row, 'chat.send_unconfirmed');
      _appendBeforeSpacer(container, entry.row);
    }
    load.painted = true;
    load.collecting = false;
    load.messages.clear();
    // Reflect a persisted latest-reply failure on the sidebar row when a
    // conversation is (re)opened — the failure lives in the history message,
    // not the conversation index. See `_syncFailedFromHistory`.
    if (!_historyNextCursor(data.following_cursor)) _syncFailedFromHistory(cid, history);
    if (!refreshDisplay) {
      _setLoadEarlierHistory(container, cid, data.next_cursor);
      _setLoadNewerHistory(container, cid, data.following_cursor,
        Math.max(0, ...(data.history || []).map(message => _msTs(_messageDisplayTime(message)))));
      _setHistoryLatestAction(container, cid);
    }
    _bindAutoLoadEarlierHistory(container);
    const searchTargetRevealed = opts.searchTarget
      ? _revealConversationHistorySearchTarget(cid, opts.searchTarget)
      : false;
    const renderMs = Math.round(performance.now() - renderStartedAt);
    _convLog.info('conversation detail first paint', {
      cid,
      total_ms: Math.round(performance.now() - perfStartedAt),
      agent_cache_ready: typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache),
      history_response_ms: historyResponseMs,
      json_ms: jsonParseMs,
      render_ms: renderMs,
      rows: history.length,
    });
    _scheduleConversationTurnNavigation(cid);
    if (keepLive) {
      // The mounted stream already owns its state and receives deltas even
      // while the history read is pending. No snapshot replay is needed.
      _ensureConvCreateAgentInline();
      if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid);
      return;
    }
    await _evaluateAutoRecipient(cid);
    if (!_isCurrentHistoryLoad(load)) return;
    // The video review drawer binds on the conversation view switch (boot.js),
    // which covers the branches that never load history. Probing again here
    // would only repeat that IPC round trip.

    // Detect unanswered user message (e.g. after page refresh while server was processing).
    // Only show the "thinking…" bubble if the server *really* still has this
    // conversation in processing state AND the work started recently — a stale
    // `processing: true` from a crashed prior run is swept on boot, but we
    // also belt-and-braces check the flag here so no flash occurs.
    const lastMsg = history[history.length - 1];
    // Canonical terminal messages can arrive during post-paint async work.
    // Retire their stale runtime slots before seeding recovery placeholders.
    if (Array.isArray(convMeta.active_turns) && load.endedTurnIds.size) {
      const reported = _normaliseActiveTurns(convMeta.active_turns);
      const active = reported.filter(turn => !load.endedTurnIds.has(turn.turn_id));
      convMeta.active_turns = active;
      if (Array.isArray(convMeta.in_flight)) convMeta.in_flight = convMeta.in_flight.filter(actor =>
        !reported.some(turn => turn.actor === actor && load.endedTurnIds.has(turn.turn_id))
        || active.some(turn => turn.actor === actor));
      if (reported.length && !active.length && !convMeta.in_flight?.length) convMeta.processing = false;
    }
    // Cache the conv-bound agent's enabled state so _updateConvSendUI can
    // grey out the input without a second IPC round trip. Backend stamps
    // `agent_enabled` on the conversation payload (true when no agent_id).
    convAgentEnabledByCid.set(cid, convMeta.agent_enabled !== false);
    _renderConvDisabledBanner(cid);
    const processingFresh = convMeta.processing === true
      && convMeta.processing_since
      && (Date.now() - new Date(convMeta.processing_since).getTime()) < 15 * 60 * 1000;
    const inFlightActors = Array.isArray(convMeta.in_flight)
      ? convMeta.in_flight.filter(Boolean).map(String)
      : [];
    const hasActiveTurnsField = Array.isArray(convMeta.active_turns);
    const activeTurns = _normaliseActiveTurns(convMeta.active_turns);
    _latestActiveTurns.set(cid, hasActiveTurnsField ? activeTurns : []);
    window.CliAsyncInput?.setActiveTurns(cid, hasActiveTurnsField ? activeTurns : undefined);
    const wasPendingBeforeHistoryRecovery = isConvPending(cid);
    if (processingFresh && !wasPendingBeforeHistoryRecovery) {
      setGroupConversationBusy(cid, true);
      _latestInFlight.set(cid, inFlightActors);
      _updateConvSidebarBadge(cid, true);
      startPolling(cid);
      if (cid === currentCid) _updateConvSendUI(cid);
    }
    const shouldRecoverRunningUi = !wasPendingBeforeHistoryRecovery
      && processingFresh
      && (lastMsg?.role === 'user' || inFlightActors.length > 0);
    if (shouldRecoverRunningUi) {
      pollMsgCounts.set(cid, String(lastMsg?._msg_id || ''));
      const loadingEl = _createStreamingAssistantMessage(container, { hiddenUntilActor: true });
      pendingConvs.set(cid, {
        loadingEl,
        needsIndicator: false,
        startedAtMs: Math.max(0, new Date(convMeta.processing_since).getTime() || 0),
      });
      const recoveredState = pendingConvs.get(cid);
      const primary = _ensureRuntimeActorPlaceholders(
        cid, loadingEl, activeTurns, inFlightActors, hasActiveTurnsField,
      );
      if (primary && recoveredState) recoveredState.loadingEl = primary;
      // Opening/reloading into an already-running plan still needs the
      // group event stream; runtime polling can recover placeholders, but
      // it cannot replay live text deltas.
      _observeConversationRunFromPlanAction(cid, { attachExisting: true });
      _startRuntimeActorRecovery(cid);
      _updateConvSendUI(cid);
    } else if (isConvPending(cid)) {
      // User navigated away and back during an in-flight request. Preserve a
      // still-live controller row, but never revive a row already finalized by
      // history or owned by an earlier actor/turn. A terminal Commander hand-
      // off keeps the whole conversation pending while the Agent runs; blindly
      // reattaching the original Commander row creates the duplicate loading
      // bubble beside its canonical history record.
      let state = pendingConvs.get(cid);
      if (!state) {
        state = { loadingEl: null, needsIndicator: false, controller: null, aborted: false };
        pendingConvs.set(cid, state);
      }
      pollMsgCounts.set(cid, String(lastMsg?._msg_id || ''));
      const reusableLoadingEl = _canReattachPendingLoadingEl(
        state.loadingEl, activeTurns, inFlightActors, hasActiveTurnsField,
      ) ? state.loadingEl : null;
      if (reusableLoadingEl) {
        const emptyEl = container.querySelector('.empty');
        if (emptyEl) emptyEl.remove();
        _appendBeforeSpacer(container, reusableLoadingEl);
        state.loadingEl = reusableLoadingEl;
      } else {
        const loadingEl = _createStreamingAssistantMessage(container, { hiddenUntilActor: true });
        state.loadingEl = loadingEl;
      }
      const primary = _ensureRuntimeActorPlaceholders(
        cid, state.loadingEl, activeTurns, inFlightActors, hasActiveTurnsField,
      );
      if (primary) state.loadingEl = primary;
      if (!state.controller) {
        // Same recovery path for a detached pending state: reconnect to the
        // live group event stream so the bubble streams instead of waiting
        // for the final history reconcile.
        _observeConversationRunFromPlanAction(cid, { attachExisting: true });
        _startRuntimeActorRecovery(cid);
      }
      state.needsIndicator = false;
      startPolling(cid); // ensure polling is running as backup
    }

    // Running foldable turns: the pending branches above re-attached or minted
    // the live row; give it the segments persisted so far.
    const snapshottedTurns = new Set((data.live_display?.turns || []).map((turn) => turn.turn_id));
    if (liveTurnGroups.length) _restoreLiveTurnRows(
      cid, liveTurnGroups.filter((group) => !snapshottedTurns.has(group.turnId)), rebuildActiveTurns,
    );
    _restoreLiveDisplaySnapshot(cid, data.live_display);
    _finishHistoryLoadProcess(load);
    const activePendingState = pendingConvs.get(cid);
    if (activePendingState?.loadingEl?.isConnected) {
      _replayOffViewGroupProcessEvents(cid, activePendingState.loadingEl, { archive: true });
    }

    // Re-add the inline "create agent" entry BEFORE scrolling so it's part of
    // scrollHeight when we jump to the bottom — otherwise the MutationObserver
    // adds it post-scroll and it ends up below the visible area.
    _ensureConvCreateAgentInline();
    if (cid !== currentCid) return;
    if (preserveScroll) _restoreHistoryReloadScroll(container, scrollSnapshot);
    else if (!searchTargetRevealed) _scrollToBottomNoAnim(container);
    if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid);
    void membersPromise;
    void agentsPromise;
  } catch (e) {
    if (!_isCurrentHistoryLoad(load)) return;
    _convLog.warn('conversation history load failed', {
      failure_stage: load.painted ? 'post_paint' : 'history',
      has_arrivals: load.messages.size > 0,
    });
    if (!preserveScroll && !keepLive && !load.painted && !load.messages.size) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-sm';
      retry.textContent = t('chat.history_retry_newer');
      retry.onclick = () => void loadConversationHistory(cid, opts);
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.appendChild(retry);
      container.replaceChildren(empty);
    }
    _finishHistoryLoadProcess(load);
    if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid);
  } finally {
    if (_conversationHistoryLoad === load) {
      _conversationHistoryLoad = null;
      if (keepLive) _refreshVisibleConversationDisplay(cid);
    }
  }
}

function _messageRecordHasMountedSidecars(gm, el, opts = {}) {
  if (!gm || !el) return true;
  if (gm.form && !el.querySelector('.chat-input-form')) return false;
  if (opts.checkMutableState !== false
      && gm.form?.submitted
      && !el.querySelector('.chat-input-form.is-submitted')) return false;
  if (gm.plan_announcement && !el.querySelector('.chat-plan-announce')) return false;
  if (Array.isArray(gm.produced) && gm.produced.length && !el.querySelector('.chat-msg-produced')) return false;
  if ((_normalizeCreatedAgents(gm) || _normalizeCreatedSkills(gm)) && !el.querySelector('.chat-msg-created-agent-chip')) return false;
  if (Array.isArray(gm.saved_tasks) && gm.saved_tasks.some((task) => !el.querySelector(
    `[data-saved-task-key="${CSS.escape(JSON.stringify([task.kind, task.project_id || '', task.task_id]))}"]`,
  ))) return false;
  if (Array.isArray(gm.artifacts) && gm.artifacts.length && !el.querySelector('.chat-artifact-host')) {
    const frames = Array.from(document.querySelectorAll('iframe.chat-artifact-frame'));
    if (gm.artifacts.some(app => !frames.some(frame => frame.dataset.artifactCid === opts.cid
      && frame.dataset.artifactId === String(app.id)))) return false;
  }
  if (Array.isArray(gm.marketplace_requests) && gm.marketplace_requests.length && !el.querySelector('.chat-marketplace-request')) return false;
  if (_processItemsHaveRenderableLine(gm.process) && !el.querySelector('.stream-process')) return false;
  if (_isInterruptedAssistantMessage(gm) && !gm.region_item && !el.querySelector('.bubble-retry-btn')) return false;
  return true;
}

function _processItemsHaveRenderableLine(items) {
  if (!Array.isArray(items) || !items.length) return false;
  return items.some((item) => {
    if (!item || typeof item !== 'object') return false;
    if (item.type === 'progress') return !!String(item.text || '').trim();
    if (item.type === 'event') return !!_formatEventLine(item.event);
    return false;
  });
}

function _processItemsHavePublicCommentary(items) {
  return Array.isArray(items) && items.some((item) => item?.type === 'progress'
    && String(item.text || '').trim() && item.event?.stream === 'assistant'
    && item.event.data?.phase === 'commentary');
}

async function _recoverPolledVisibleMessages(cid, rawMessages) {
  if (!cid || cid !== currentCid || !Array.isArray(rawMessages)) return false;
  for (const message of rawMessages) _rememberHistoryLoadMessage(cid, message);
  const container = document.getElementById('chat-history');
  if (!container) return false;
  let changed = _removeSupersededInterruptionBubbles(container) > 0;
  try { await _refreshGroupMembers(cid); } catch (_) { /* best effort */ }
  if (cid !== currentCid || document.getElementById('chat-history') !== container) return false;
  // A queued send may reach history while its live event is interrupted by
  // reload. Reconcile its durable user row before retiring the observer too.
  for (const gm of rawMessages) {
    if (!gm?.id || gm.from !== 'user' || !_isVisibleGroupHistoryRecord(gm)) continue;
    if (_findRenderedGroupMessage(container, gm)) continue;
    if (_renderOrClaimPersistedUserMessage(cid, gm, { autoScroll: false })) changed = true;
  }
  const visible = _collapseSupersededInterruptionRecords(
    _mergeNativeSegmentRecords(
      rawMessages.filter((gm) => _isVisibleGroupHistoryRecord(gm) && gm.from !== 'user'),
      cid,
    ),
  );
  for (const gm of visible) {
    if (!gm.id) continue;
    // Terminal recovery must claim the turn's live row even if a previous
    // segment recovery already advanced its render key past this record.
    if (_isTerminalGroupHistoryRecord(gm)) {
      const live = _claimRenderNodeForMessage(cid, gm);
      if (live) {
        _finalizeActorPlaceholder(live, _mergedTurnRecord(cid, gm), cid, true);
        _stampTurnEndRow(live, gm, true);
        changed = true;
        continue;
      }
    }
    const existing = _findRenderedGroupMessage(container, gm);
    if (existing) {
      if (existing.dataset.placeholder === '1' && existing.dataset.finalized !== '1') {
        const live = _claimRenderNodeForMessage(cid, gm);
        if (live) {
          _finalizeActorPlaceholder(live, gm, cid, true);
          changed = true;
          continue;
        }
      }
      _syncRenderedGroupMessageIdentity(existing, gm);
      if (!_messageRecordHasMountedSidecars(gm, existing, { cid, checkMutableState: false })) {
        loadConversationHistory(cid, { preserveScroll: true });
        return true;
      }
      continue;
    }
    // Recovery may precede mounting the newer live row. Keep its older
    // interruption deferred using runtime identity until that turn settles.
    if (_isInterruptedAssistantMessage(gm) && (_latestActiveTurns.get(cid) || []).some((turn) => (
      String(turn.actor || '') === String(gm.from || '')
      && (!gm.turn_id || String(turn.turn_id || '') !== String(gm.turn_id))
    ))) continue;
    // No row owns this record's identity. The shared interruption cleanup
    // below removes any status superseded by a newer live row for its actor.
    const legacy = _groupMsgToLegacy(gm);
    const bubble = appendChatMessage(legacy, true, { cid, archive: true });
    if (bubble) bubble.dataset.fromActor = String(gm.from || '');
    _stampTurnEndRow(bubble, gm, _isTerminalGroupHistoryRecord(gm));
    changed = true;
  }
  if (_removeSupersededInterruptionBubbles(container) > 0) changed = true;
  if (changed) {
    try { if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid); } catch (_) {}
    _scheduleConversationInfoFileRefresh(cid);
  }
  // A recovery pass can be what first renders a failed reply (no live
  // placeholder to finalize) — re-derive the failed mark from the latest
  // recovered reply (structured signal only). `visible` excludes user rows.
  _syncFailedFromHistory(cid, visible);
  return changed;
}

function _claimPersistedUserMessage(cid, gm) {
  if (!cid || cid !== currentCid || !gm || gm.from !== 'user' || !gm.id) return false;
  const container = document.getElementById('chat-history');
  if (!container) return false;
  const existing = container.querySelector(`.chat-message[data-msg-id="${CSS.escape(String(gm.id))}"]`);
  if (existing) {
    _moveUserBeforeOrphanLivePlaceholder(container, existing);
    _markEarlierLiveMessagesForUser(container, existing);
    return true;
  }
  // This host-created user batch has no composer optimistic bubble. Never
  // claim an unrelated pending send through the legacy positional fallback.
  if (gm.region_batch_id) return false;

  // Exact identity: the bubble this send painted, echoed back by the bus. The
  // positional fallbacks below cannot tell two concurrent sends apart (queue
  // drain, retry), so they claim whichever bubble happens to be last.
  const clientMsgId = String(gm.client_msg_id || '');
  const claimed = clientMsgId
    ? container.querySelector(
      `.chat-message.user[data-client-msg-id="${CSS.escape(clientMsgId)}"]:not([data-msg-id])`,
    )
    : null;
  if (claimed) {
    _syncRenderedGroupMessageIdentity(claimed, gm);
    _moveUserBeforeOrphanLivePlaceholder(container, claimed);
    _markEarlierLiveMessagesForUser(container, claimed);
    return true;
  }
  // Records written before this field existed, and sends that did not originate
  // in this renderer (relay commands), still need the positional guess.
  const pairCandidates = Array.from(
    container.querySelectorAll('.chat-message.user[data-conv-pair]:not([data-msg-id]):not([data-client-msg-id])'),
  );
  const fallbackCandidates = Array.from(
    container.querySelectorAll('.chat-message.user:not([data-msg-id]):not([data-client-msg-id])'),
  );
  // Fast queued turns can append the next optimistic user bubble before the
  // bus echoes the previous persisted user record. Claiming the newest
  // unclaimed bubble would then swap the two messages in the live transcript.
  // Prefer the earliest exact-content match; persisted user events are ordered,
  // so identical messages also bind FIFO.
  const persistedText = String(gm.text || '').trim();
  const contentMatch = pairCandidates.find(candidate => (
    String(candidate.dataset.retryContent || '').trim() === persistedText
  )) || fallbackCandidates.find(candidate => (
    String(candidate.dataset.retryContent || '').trim() === persistedText
  ));
  const target = contentMatch
    || pairCandidates[pairCandidates.length - 1]
    || fallbackCandidates[fallbackCandidates.length - 1];
  if (!target) return false;

  _syncRenderedGroupMessageIdentity(target, gm);
  _moveUserBeforeOrphanLivePlaceholder(container, target);
  _markEarlierLiveMessagesForUser(container, target);
  return true;
}

function _renderOrClaimPersistedUserMessage(cid, gm, opts = {}) {
  _clearUnconfirmedConversationSend(cid, gm);
  if (!cid || cid !== currentCid || !gm || gm.from !== 'user') return false;
  _rememberHistoryLoadMessage(cid, gm);
  if (_claimPersistedUserMessage(cid, gm)) return true;
  const bubble = appendChatMessage(_groupMsgToLegacy(gm), opts.autoScroll !== false, { cid, archive: true });
  if (!bubble) return false;
  bubble.dataset.fromActor = 'user';
  if (gm.id) bubble.dataset.msgId = String(gm.id);
  _syncRenderedGroupMessageIdentity(bubble, gm);
  const container = document.getElementById('chat-history');
  if (container) {
    _moveUserBeforeOrphanLivePlaceholder(container, bubble);
    _markEarlierLiveMessagesForUser(container, bubble);
  }
  return true;
}

// Render missing persisted user messages for the open conversation.
async function _renderRelayUserMessagesIfMissing(cid) {
  if (!cid || cid !== currentCid) return;
  const container = document.getElementById('chat-history');
  if (!container) return;
  let data;
  try {
    const res = await apiFetch(_historyRequestUrl(cid));
    data = await res.json();
  } catch (_) { return; }
  if (!data || !data.ok || !Array.isArray(data.history)) return;
  if (cid !== currentCid) return; // user navigated away mid-fetch
  for (const gm of data.history) {
    if (!gm || gm.dispatch || gm.from !== 'user' || !gm.id) continue;
    if (container.querySelector(`.chat-message[data-msg-id="${CSS.escape(String(gm.id))}"]`)) continue;
    _renderOrClaimPersistedUserMessage(cid, gm);
  }
}

// Jump to bottom without smooth animation. Use when opening a conversation —
// the last message should appear immediately, no scrolling effect.
function _scrollToBottomNoAnim(container) {
  if (!container) return;
  const prev = container.style.scrollBehavior;
  container.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(container);
  container.scrollTop = container.scrollHeight;
  container._stickyLastBottomTop = container.scrollTop;
  // Explicit jump-to-bottom = the user is now pinned to the bottom; arm
  // the sticky-follow flag so subsequent stream content keeps tracking.
  container._stickyUserPaused = false;
  container._stickyEnabled = true;
  _bindStickToBottom(container);
  requestAnimationFrame(() => {
    container.style.scrollBehavior = prev || '';
  });
}

function _olderHistoryPrependTop(previousScrollTop, previousScrollHeight, nextScrollHeight) {
  const addedHeight = Math.max(0, Number(nextScrollHeight || 0) - Number(previousScrollHeight || 0));
  return Math.max(0, Number(previousScrollTop || 0) + addedHeight);
}

function _restoreOlderHistoryPrependScroll(container, previousScrollHeight, previousScrollTop) {
  if (!container) return;
  const prev = container.style.scrollBehavior;
  container.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(container);
  container.scrollTop = _olderHistoryPrependTop(
    previousScrollTop,
    previousScrollHeight,
    container.scrollHeight,
  );
  // Loading older history is explicit upward-reading intent. Do not let the
  // sticky-bottom stream path pull the viewport back to the newest message.
  container._stickyEnabled = false;
  container._stickyUserPaused = true;
  requestAnimationFrame(() => {
    container.style.scrollBehavior = prev || '';
  });
}

function _messageOffsetInHistory(container, message) {
  return message.getBoundingClientRect().top - container.getBoundingClientRect().top;
}

function _captureHistoryReloadScroll(container) {
  if (!container) return null;
  const top = Number(container.scrollTop || 0);
  const scrollHeight = Number(container.scrollHeight || 0);
  const clientHeight = Number(container.clientHeight || 0);
  const maxTop = Math.max(0, scrollHeight - clientHeight);
  return {
    top,
    bottom: Math.max(0, maxTop - top),
    // The send spacer can put a top-pinned message at the scroll limit.
    // Preserve its position when recovery paints the reply below it.
    nearBottom: !container._scrollPinActive && !container._stickyUserPaused && _isNearFollowTarget(container),
  };
}

function _historyReloadTopForSnapshot(container, snapshot) {
  if (!container || !snapshot) return 0;
  const maxTop = Math.max(0, Number(container.scrollHeight || 0) - Number(container.clientHeight || 0));
  if (snapshot.nearBottom) {
    return Math.min(maxTop, Math.max(0, maxTop - Number(snapshot.bottom || 0)));
  }
  return Math.min(Math.max(0, Number(snapshot.top || 0)), maxTop);
}

function _restoreHistoryReloadScroll(container, snapshot) {
  if (!container || !snapshot) return;
  const syncStickyState = () => {
    if (container._scrollPinActive) {
      container._scrollPinTargetTop = container.scrollTop;
      return;
    }
    container._stickyEnabled = snapshot.nearBottom === true && _isNearFollowTarget(container);
    container._stickyUserPaused = !container._stickyEnabled;
  };
  const prev = container.style.scrollBehavior;
  container.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(container);
  container.scrollTop = _historyReloadTopForSnapshot(container, snapshot);
  syncStickyState();
  _bindStickToBottom(container);
  requestAnimationFrame(() => {
    _markProgrammaticStickyScroll(container);
    container.scrollTop = _historyReloadTopForSnapshot(container, snapshot);
    syncStickyState();
    container.style.scrollBehavior = prev || '';
  });
}

// ─── Sticky-bottom auto-scroll ─────────────────────────────────────────────
// Track per-container "is the user pinned to the bottom?" so streaming
// content (process info / token deltas / new bubbles) auto-scrolls down
// only while the user wants to follow. Any mid-stream scroll gesture
// suspends auto-stick; scrolling back to (near) bottom resumes it. Tab-switch
// back re-applies the stick if it was on at the moment of going hidden.
//
// Why a threshold (32 px) instead of strict equality: programmatic scrolls
// (`scrollTop = scrollHeight`) and Chromium's sub-pixel rounding leave a
// 1–2 px gap that would otherwise toggle the flag off on the first scroll
// event. 32 px is comfortable for the user too — being "almost at bottom"
// counts as following.
const STICKY_BOTTOM_THRESHOLD = 32;
const STICKY_PROGRAMMATIC_SCROLL_GRACE_MS = 160;
function _isNearBottom(el, threshold = STICKY_BOTTOM_THRESHOLD) {
  if (!el) return true;
  return (el.scrollHeight - el.scrollTop - el.clientHeight) <= threshold;
}
function _isNearFollowTarget(el, threshold = STICKY_BOTTOM_THRESHOLD) {
  return _isNearBottom(el, threshold);
}
function _markProgrammaticStickyScroll(el, graceMs = STICKY_PROGRAMMATIC_SCROLL_GRACE_MS) {
  if (!el) return;
  el._stickyProgrammaticUntil = Date.now() + graceMs;
}
function _isProgrammaticStickyScroll(el) {
  return !!el && Number(el._stickyProgrammaticUntil || 0) >= Date.now();
}
function _markStickyPausedByUser(el) {
  if (!el) return;
  el._stickyUserScrollEpoch = (el._stickyUserScrollEpoch || 0) + 1;
  delete el._stickyLastBottomTop;
  el._stickyUserPaused = true;
  el._stickyEnabled = false;
}
// The send-time spacer is only a positioning aid: it lets a short outgoing
// message sit near the top before the reply has enough height of its own.
// Keeping that artificial scroll range for the whole run makes a downward
// wheel / trackpad gesture at the pinned edge appear to do nothing. As soon
// as the user expresses any scroll intent, remove the spacer and let the
// browser's real transcript height own scrolling for the rest of the turn.
function _releaseChatScrollPinForUser(el) {
  if (!el || (!el._scrollPinActive && !_hasScheduledChatScrollPin(el))) return false;
  _setChatScrollOffset(false, el);
  _markStickyPausedByUser(el);
  return true;
}
function _hasMovedAwayFromChatScrollPin(el, threshold = 2) {
  const target = Number(el._scrollPinTargetTop);
  if (!Number.isFinite(target)) return false;
  return Math.abs(Number(el.scrollTop || 0) - target) > threshold;
}
function _isStickyPausedByUser(el) {
  if (!el || !el._stickyUserPaused) return false;
  if (_isNearFollowTarget(el)) {
    el._stickyUserPaused = false;
    el._stickyEnabled = true;
    return false;
  }
  return true;
}
function _bindStickToBottom(el) {
  if (!el || el._stickyBound) return;
  el._stickyBound = true;
  if (el._stickyEnabled === undefined) el._stickyEnabled = true;
  el.addEventListener('wheel', (ev) => {
    const dy = Number(ev?.deltaY || 0);
    const releasedPin = dy !== 0 && _releaseChatScrollPinForUser(el);
    if (releasedPin || dy < 0 || (dy !== 0 && !_isNearFollowTarget(el))) {
      _markStickyPausedByUser(el);
    }
  }, { passive: true });
  el.addEventListener('touchmove', () => {
    const releasedPin = _releaseChatScrollPinForUser(el);
    if (releasedPin || !_isNearFollowTarget(el)) _markStickyPausedByUser(el);
  }, { passive: true });
  el.addEventListener('scroll', () => {
    // Wheel/touch listeners cover direct gestures, but scrollbar dragging,
    // keyboard scrolling, accessibility controls, and momentum scrolling can
    // reach us as a bare `scroll` event. Track the send-time pin's exact
    // target so those paths release the artificial spacer as soon as the
    // viewport actually moves. A scroll event that lands on the target is
    // the delayed result of our own pin assignment and must remain inert.
    if (el._scrollPinActive || _hasScheduledChatScrollPin(el)) {
      if (!_hasMovedAwayFromChatScrollPin(el)) return;
      // Chromium can clamp a programmatic target after flex/gap layout has
      // settled. Treat that delayed event as the pin's resolved position;
      // wheel/touch intent still releases synchronously in the handlers
      // above, while keyboard/scrollbar movement outside this short grace
      // continues through the ordinary moved-away branch.
      if (_isProgrammaticStickyScroll(el)) {
        el._scrollPinTargetTop = Number(el.scrollTop || 0);
        return;
      }
      _releaseChatScrollPinForUser(el);
    }
    const nearBottom = _isNearFollowTarget(el);
    if (!_isProgrammaticStickyScroll(el)) _markStickyPausedByUser(el);
    if (_isNearBottom(el, 1)) el._stickyLastBottomTop = el.scrollTop;
    if (nearBottom) {
      el._stickyUserPaused = false;
      el._stickyEnabled = true;
      return;
    }
    el._stickyEnabled = nearBottom;
  }, { passive: true });
}

// Scroll the container to the bottom, but only if the user hasn't scrolled
// up. Safe to call after every DOM mutation that adds height — the no-op
// branch (sticky off) lets the user keep reading process info undisturbed.
//
// `scroll-behavior: smooth` is set on every chat history surface so the
// scrollbar drag / search-jump feels animated. Honouring that on a stream
// hot path queues overlapping ~300 ms animated scrolls per delta and the
// view visibly shakes; force `auto` for this programmatic stick so each
// call lands instantly without fighting the previous animation.
function _stickBottomIfPinned(el) {
  if (!el) return;
  if (el._scrollPinActive) {
    return;
  }
  if (el._stickyEnabled === false) return;
  if (_isStickyPausedByUser(el)) return;
  const prev = el.style.scrollBehavior;
  el.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(el);
  el.scrollTop = el.scrollHeight;
  el._stickyLastBottomTop = el.scrollTop;
  if (prev) el.style.scrollBehavior = prev;
  else el.style.removeProperty('scroll-behavior');
}
// Convenience for stream handlers that hold a `msg` element. The container
// is whatever element the bubble lives in (chat-history for the main conv,
// or a skill/agent edit chat's messages box) — same generic stickiness
// applies to all of them.
function _stickBottomFromMsg(msg) {
  if (!msg) return;
  _stickBottomIfPinned(msg.parentElement);
}

// The process rail is its own 300px scroll surface, independent from the
// outer message list. Keep an explicit follow/pause state here instead of
// inferring user intent from geometry before every append. Geometry can move
// for non-user reasons (wrapping, icon hydration, an expanded tool result),
// and the old 10px snapshot treated those layout shifts as a manual scroll-up
// and permanently stopped following new process rows.
const PROCESS_STICKY_BOTTOM_THRESHOLD = 10;
function _markProcessStickyPausedByUser(el) {
  if (!el) return;
  el._processStickyUserPaused = true;
  el._processStickyEnabled = false;
}
function _resumeProcessStickyIfAtBottom(el) {
  if (!el || !_isNearBottom(el, PROCESS_STICKY_BOTTOM_THRESHOLD)) return false;
  el._processStickyUserPaused = false;
  el._processStickyEnabled = true;
  return true;
}
function _bindProcessStickToBottom(el) {
  if (!el || el._processStickyBound) return;
  el._processStickyBound = true;
  if (el._processStickyEnabled === undefined) {
    el._processStickyEnabled = _isNearBottom(el, PROCESS_STICKY_BOTTOM_THRESHOLD);
  }
  el.addEventListener('wheel', (ev) => {
    const dy = Number(ev?.deltaY || 0);
    if (dy < 0) {
      _markProcessStickyPausedByUser(el);
      return;
    }
    if (dy > 0) {
      // A downward gesture expresses follow intent, but only re-arm once it
      // has actually reached the bottom. The subsequent scroll event handles
      // the usual case; this also covers a wheel tick at an already-clamped
      // bottom edge where Chromium emits no scroll event.
      if (!_resumeProcessStickyIfAtBottom(el)) _markProcessStickyPausedByUser(el);
    }
  }, { passive: true });
  el.addEventListener('touchmove', () => {
    if (!_resumeProcessStickyIfAtBottom(el)) _markProcessStickyPausedByUser(el);
  }, { passive: true });
  el.addEventListener('scroll', () => {
    if (_resumeProcessStickyIfAtBottom(el)) return;
    // Bare scroll events cover scrollbar dragging, keyboard navigation and
    // accessibility controls. Ignore the event generated by our own jump.
    if (!_isProgrammaticStickyScroll(el)) _markProcessStickyPausedByUser(el);
  }, { passive: true });
}
function _stickProcessBottomIfPinned(el) {
  if (!el) return;
  _bindProcessStickToBottom(el);
  // A user gesture owns this state. Do not clear it merely because geometry
  // still says "bottom" before the browser applies the wheel/touch movement.
  // Only a later user scroll/touch/downward-wheel at the bottom may re-arm.
  if (el._processStickyUserPaused || el._processStickyEnabled === false) return;
  _markProgrammaticStickyScroll(el);
  el.scrollTop = el.scrollHeight;
}

if (typeof document !== 'undefined') {
  document.addEventListener('chat-image-settled', (event) => {
    const msg = event.target?.closest?.('.chat-message');
    if (msg) _stickBottomFromMsg(msg);
  });
}

function _streamMathSignatureForText(text) {
  const src = String(text || '');
  if (!src || (src.indexOf('$') < 0 && src.indexOf('\\') < 0)) return '';
  const scrubbed = src.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  const formulas = [];
  const collect = (re) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(scrubbed)) !== null) formulas.push(m[0]);
  };
  collect(/\$\$[\s\S]+?\$\$/g);
  collect(/\\\[[\s\S]+?\\\]/g);
  collect(/\\\([\s\S]+?\\\)/g);
  collect(/(^|[^\\$])\$(?!\s|\d)[^\$\n]+?\$(?!\d)/g);
  return formulas.join('\n\x1e\n');
}

const STREAMING_MATH_RENDER_DEFER_MS = 40;

function _streamingMarkdownBodyHtml(display) {
  return `<div class="markdown-body">${_renderMessageMarkdown(display)}</div>`;
}

function _streamingStableMediaKey(kind, src) {
  const normalizedKind = String(kind || '').trim().toLowerCase();
  const normalizedSrc = String(src || '').trim();
  if (!normalizedKind || !normalizedSrc) return '';
  return `${normalizedKind}\x1f${normalizedSrc}`;
}

const _STREAMING_MANAGED_MEDIA_SELECTOR = '.chat-md-img-shell, .chat-md-video-shell, .chat-md-audio-card, .chat-md-html-embed';

function _streamingStandaloneMediaKind(node) {
  const tag = String(node?.tagName || '').toLowerCase();
  if (tag === 'img') return 'image-node';
  if (tag === 'video') return 'video-node';
  if (tag === 'audio') return 'audio-node';
  return '';
}

function _streamingIsManagedMediaChild(node) {
  return !!(node && typeof node.closest === 'function' && node.closest(_STREAMING_MANAGED_MEDIA_SELECTOR));
}

function _streamingCollectStableMedia(root) {
  const stable = new Map();
  if (!root || typeof root.querySelectorAll !== 'function') return stable;
  const add = (kind, src, node) => {
    const key = _streamingStableMediaKey(kind, src);
    if (!key || !node) return;
    const list = stable.get(key) || [];
    list.push(node);
    stable.set(key, list);
  };
  root.querySelectorAll('.chat-md-img-shell').forEach((shell) => {
    const image = shell && shell.querySelector ? shell.querySelector('img.chat-md-img[src]') : null;
    add('image', image && image.getAttribute ? image.getAttribute('src') : '', shell);
  });
  root.querySelectorAll('.chat-md-video-shell').forEach((shell) => {
    const video = shell && shell.querySelector ? shell.querySelector('video.chat-md-video[src]') : null;
    add('video', video && video.getAttribute ? video.getAttribute('src') : '', shell);
  });
  root.querySelectorAll('.chat-md-audio-card').forEach((card) => {
    const audio = card && card.querySelector ? card.querySelector('audio.chat-md-audio[src]') : null;
    add('audio', audio && audio.getAttribute ? audio.getAttribute('src') : '', card);
  });
  root.querySelectorAll('.chat-md-html-embed').forEach((host) => {
    add('html', host && host.getAttribute ? host.getAttribute('data-html-src') : '', host);
  });
  // Dashboard Image nodes and sanitized raw HTML media do not use the
  // markdown media shells above. Preserve them directly so a stream repaint
  // cannot restart image decoding or reset native audio/video playback.
  root.querySelectorAll('img[src], video[src], audio[src]').forEach((media) => {
    if (_streamingIsManagedMediaChild(media)) return;
    const kind = _streamingStandaloneMediaKind(media);
    add(kind, media && media.getAttribute ? media.getAttribute('src') : '', media);
  });
  return stable;
}

function _streamingCopyElementAttributes(target, source) {
  if (!target || !source || !target.attributes || !source.attributes) return;
  const keep = new Set();
  Array.from(source.attributes).forEach((attr) => {
    keep.add(attr.name);
    if (target.getAttribute(attr.name) !== attr.value) target.setAttribute(attr.name, attr.value);
  });
  Array.from(target.attributes).forEach((attr) => {
    if (!keep.has(attr.name)) target.removeAttribute(attr.name);
  });
}

function _streamingSyncStableMediaNode(existing, fresh) {
  if (!existing || !fresh) return existing;
  _streamingCopyElementAttributes(existing, fresh);
  const existingMedia = existing.querySelector
    ? existing.querySelector('video.chat-md-video[src], audio.chat-md-audio[src]')
    : null;
  const freshMedia = fresh.querySelector
    ? fresh.querySelector('video.chat-md-video[src], audio.chat-md-audio[src]')
    : null;
  if (existingMedia && freshMedia) _streamingCopyElementAttributes(existingMedia, freshMedia);

  const existingOpen = existing.querySelector
    ? existing.querySelector('[data-chat-md-video-open="1"]')
    : null;
  const freshOpen = fresh.querySelector
    ? fresh.querySelector('[data-chat-md-video-open="1"]')
    : null;
  if (existingOpen && freshOpen) _streamingCopyElementAttributes(existingOpen, freshOpen);
  else if (!existingOpen && freshOpen && existing.appendChild) existing.appendChild(freshOpen);
  else if (existingOpen && !freshOpen && existingOpen.remove) existingOpen.remove();
  return existing;
}

function _streamingSyncStableImageNode(existing, fresh) {
  if (!existing || !fresh) return existing;
  const existingImage = existing.querySelector
    ? existing.querySelector('img.chat-md-img[src]')
    : null;
  const freshImage = fresh.querySelector
    ? fresh.querySelector('img.chat-md-img[src]')
    : null;
  if (existingImage && freshImage) _streamingCopyElementAttributes(existingImage, freshImage);
  // The existing shell owns the real image request and its settled state.
  // Copying the fresh shell would reset a decoded image back to `is-loading`;
  // because the reused <img> does not load twice, it would then stay hidden.
  return existing;
}

function _streamingRestoreStableMedia(nextRoot, stable) {
  if (!nextRoot || !stable || !stable.size || typeof nextRoot.querySelectorAll !== 'function') return;
  nextRoot.querySelectorAll('.chat-md-img-shell').forEach((freshShell) => {
    const image = freshShell && freshShell.querySelector ? freshShell.querySelector('img.chat-md-img[src]') : null;
    const key = _streamingStableMediaKey('image', image && image.getAttribute ? image.getAttribute('src') : '');
    const reusable = key ? stable.get(key) : null;
    const existing = reusable && reusable.shift ? reusable.shift() : null;
    if (existing && freshShell.replaceWith) freshShell.replaceWith(_streamingSyncStableImageNode(existing, freshShell));
  });
  nextRoot.querySelectorAll('.chat-md-video-shell').forEach((freshShell) => {
    const video = freshShell && freshShell.querySelector ? freshShell.querySelector('video.chat-md-video[src]') : null;
    const key = _streamingStableMediaKey('video', video && video.getAttribute ? video.getAttribute('src') : '');
    const reusable = key ? stable.get(key) : null;
    const existing = reusable && reusable.shift ? reusable.shift() : null;
    if (existing && freshShell.replaceWith) freshShell.replaceWith(_streamingSyncStableMediaNode(existing, freshShell));
  });
  nextRoot.querySelectorAll('.chat-md-audio-card').forEach((freshCard) => {
    const audio = freshCard && freshCard.querySelector ? freshCard.querySelector('audio.chat-md-audio[src]') : null;
    const key = _streamingStableMediaKey('audio', audio && audio.getAttribute ? audio.getAttribute('src') : '');
    const reusable = key ? stable.get(key) : null;
    const existing = reusable && reusable.shift ? reusable.shift() : null;
    if (existing && freshCard.replaceWith) freshCard.replaceWith(_streamingSyncStableMediaNode(existing, freshCard));
  });
  nextRoot.querySelectorAll('.chat-md-html-embed').forEach((freshHost) => {
    const src = freshHost && freshHost.getAttribute ? freshHost.getAttribute('data-html-src') : '';
    const key = _streamingStableMediaKey('html', src);
    const reusable = key ? stable.get(key) : null;
    const existing = reusable && reusable.shift ? reusable.shift() : null;
    // Preserve the live iframe and its scroll/state. A fresh mount point has
    // no user-visible state worth copying over the hydrated host.
    if (existing && freshHost.replaceWith) freshHost.replaceWith(existing);
  });
  nextRoot.querySelectorAll('img[src], video[src], audio[src]').forEach((freshMedia) => {
    if (_streamingIsManagedMediaChild(freshMedia)) return;
    const kind = _streamingStandaloneMediaKind(freshMedia);
    const src = freshMedia && freshMedia.getAttribute ? freshMedia.getAttribute('src') : '';
    const key = _streamingStableMediaKey(kind, src);
    const reusable = key ? stable.get(key) : null;
    const existing = reusable && reusable.shift ? reusable.shift() : null;
    if (!existing || !freshMedia.replaceWith) return;
    _streamingCopyElementAttributes(existing, freshMedia);
    freshMedia.replaceWith(existing);
  });
}

function _setStreamingFinalHtml(finalEl, html) {
  if (!finalEl) return;
  delete finalEl._streamMarkdown;
  if (
    typeof document === 'undefined'
    || !document.createElement
    || typeof finalEl.querySelectorAll !== 'function'
    || typeof finalEl.replaceChildren !== 'function'
  ) {
    finalEl.innerHTML = html;
    if (typeof _hydrateMarkdownHtmlEmbeds === 'function') _hydrateMarkdownHtmlEmbeds(finalEl);
    return;
  }
  const stable = _streamingCollectStableMedia(finalEl);
  if (!stable.size) {
    finalEl.innerHTML = html;
    if (typeof _hydrateMarkdownHtmlEmbeds === 'function') _hydrateMarkdownHtmlEmbeds(finalEl);
    return;
  }
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  _streamingRestoreStableMedia(tmp, stable);
  finalEl.replaceChildren(...Array.from(tmp.childNodes));
  if (typeof _hydrateMarkdownHtmlEmbeds === 'function') _hydrateMarkdownHtmlEmbeds(finalEl);
}

// Reconcile balanced parser blocks, keeping the live DOM for identical blocks.
// Cache entries belong to this element's current document; a pending math job
// owns only its one candidate version and commits through the existing token.
function _prepareStreamingMarkdown(finalEl, display) {
  const previous = finalEl._streamMarkdown;
  const state = previous?.body?.parentNode === finalEl ? previous
    : { body: null, blocks: [], cache: {} };
  const available = new Map();
  for (const block of state.blocks) {
    const queue = available.get(block.html) || { blocks: [], index: 0 };
    queue.blocks.push(block);
    available.set(block.html, queue);
  }
  const blocks = _renderMessageMarkdown(display, state.cache).map(html => {
    const queue = available.get(html);
    return queue && queue.index < queue.blocks.length ? queue.blocks[queue.index++] : { html, nodes: null };
  });
  return { state, blocks };
}

function _streamingFormulaKey(node) {
  if (node?.nodeName !== 'MJX-CONTAINER') return '';
  const math = node.querySelector('mjx-assistive-mml');
  return math ? `${node.getAttribute('display') || ''}:${math.innerHTML}` : '';
}

function _patchStreamingMarkdownNode(existing, fresh) {
  if (!existing || existing.nodeType !== fresh.nodeType || existing.nodeName !== fresh.nodeName) return fresh;
  if (existing.isEqualNode(fresh)) return existing;
  if (fresh.nodeType === 3) { existing.nodeValue = fresh.nodeValue; return existing; }
  if (fresh.nodeType !== 1) return fresh;
  if (fresh.nodeName === 'MJX-CONTAINER') {
    const key = _streamingFormulaKey(fresh);
    return key && key === _streamingFormulaKey(existing) ? existing : fresh;
  }
  // Media owns load/playback/iframe state, which cannot be reconstructed from
  // attributes. Sync metadata through the same helpers as the full-render path.
  for (const [selector, mediaSelector, sync] of [
    ['.chat-md-img-shell', 'img[src]', _streamingSyncStableImageNode],
    ['.chat-md-video-shell', 'video[src]', _streamingSyncStableMediaNode],
    ['.chat-md-audio-card', 'audio[src]', _streamingSyncStableMediaNode],
  ]) {
    if (!fresh.matches(selector)) continue;
    if (existing.matches(selector) && existing.querySelector(mediaSelector)?.getAttribute('src') === fresh.querySelector(mediaSelector)?.getAttribute('src')) {
      return sync(existing, fresh);
    }
    return fresh;
  }
  if (fresh.matches('.chat-md-html-embed')) {
    return existing.matches('.chat-md-html-embed') && existing.getAttribute('data-html-src') === fresh.getAttribute('data-html-src') ? existing : fresh;
  }
  _streamingCopyElementAttributes(existing, fresh);
  const oldChildren = Array.from(existing.childNodes);
  const children = Array.from(fresh.childNodes).map((node, i) => _patchStreamingMarkdownNode(oldChildren[i], node));
  _placeStreamingMarkdownNodes(existing, children);
  return existing;
}

function _placeStreamingMarkdownNodes(parent, nodes, cursor = parent.firstChild, end = null) {
  for (const node of nodes) {
    if (cursor === node) cursor = cursor.nextSibling;
    else parent.insertBefore(node, cursor);
  }
  while (cursor && cursor !== end) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}

function _commitStreamingMarkdown(finalEl, prepared, suffixHtml = '') {
  const { state, blocks } = prepared;
  let body = state.body;
  let oldBlocks = state.blocks;
  let uncachedNodes = null;
  let uncachedIndex = 0;
  if (!body || body.parentNode !== finalEl) {
    oldBlocks = [];
    body = Array.from(finalEl.children).find(node => node.classList.contains('markdown-body'));
    if (body) {
      // Terminal rows release parser caches. A subsequent authoritative reply
      // (for example recovery after an error) must still preserve live math
      // and media even though block metadata is no longer retained.
      uncachedNodes = Array.from(body.childNodes);
    } else {
      body = document.createElement('div');
      body.className = 'markdown-body';
      finalEl.replaceChildren(body);
    }
  }
  if (prepared.bodyClass) body.className = prepared.bodyClass;
  const reused = new Set(blocks.filter(block => block.nodes));
  const changed = [];
  blocks.forEach((block, i) => {
    if (block.nodes) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = block.rendered ?? block.html;
    const old = state.blocks[i];
    const candidates = old && !reused.has(old) ? old.nodes : [];
    block.nodes = Array.from(tmp.childNodes).map((node, j) => _patchStreamingMarkdownNode(
      uncachedNodes ? uncachedNodes[uncachedIndex++] : candidates?.[j], node,
    ));
    changed.push(block);
    delete block.rendered;
  });
  // Avoid even walking the stable DOM prefix: on a long reply the many
  // thousands of childNodes/sibling reads alone can cost a frame.
  let first = 0;
  while (first < oldBlocks.length && first < blocks.length && oldBlocks[first] === blocks[first]) first++;
  let oldEnd = oldBlocks.length;
  let nextEnd = blocks.length;
  while (oldEnd > first && nextEnd > first && oldBlocks[oldEnd - 1] === blocks[nextEnd - 1]) { oldEnd--; nextEnd--; }
  const firstNode = (from) => {
    for (let i = from; i < oldBlocks.length; i++) if (oldBlocks[i].nodes.length) return oldBlocks[i].nodes[0];
    return null;
  };
  _placeStreamingMarkdownNodes(body, blocks.slice(first, nextEnd).flatMap(block => block.nodes),
    uncachedNodes ? body.firstChild : firstNode(first), firstNode(oldEnd));
  // Error suffixes are outside Markdown and may have been shown immediately
  // while math was pending. An authoritative final reply removes them.
  for (const child of Array.from(finalEl.childNodes)) if (child !== body) child.remove();
  if (suffixHtml) finalEl.insertAdjacentHTML('beforeend', suffixHtml);
  if (!finalEl._streamMarkdownComplete) finalEl._streamMarkdown = { body, blocks, cache: state.cache };
  else delete finalEl._streamMarkdown;
  if (typeof _hydrateMarkdownHtmlEmbeds === 'function') changed.forEach(block => block.nodes.forEach(node => _hydrateMarkdownHtmlEmbeds(node)));
}

function _releaseStreamingMarkdown(finalEl) {
  if (!finalEl) return;
  finalEl._streamMarkdownComplete = true;
  delete finalEl._streamMarkdown;
}

function _paintStreamingMarkdownBlocks(msg, finalEl, display, { stickBottom, suffixHtml, bodyClass }) {
  const prepared = _prepareStreamingMarkdown(finalEl, display);
  if (bodyClass) prepared.bodyClass = bodyClass;
  const dirtyMath = prepared.blocks.filter(block => !block.nodes && _streamMathSignatureForText(block.html));
  if (!dirtyMath.length || typeof typesetMathHtml !== 'function') {
    _invalidateStreamingMathPaint(msg);
    _commitStreamingMarkdown(finalEl, prepared, suffixHtml);
    msg.dataset.streamPaintedDisplay = display;
    if (dirtyMath.length && typeof typesetMath === 'function') typesetMath(finalEl);
    if (stickBottom) _stickBottomFromMsg(msg);
    return;
  }
  const token = (msg._streamMathPaintToken || 0) + 1;
  msg._streamMathPaintToken = token;
  const html = dirtyMath.map((block, i) => `<div data-stream-math-block="${i}" class="markdown-body">${block.html}</div>`).join('');
  msg._streamMathLatestPaint = { token, finalEl, display, html, prepared, dirtyMath, stickBottom, suffixHtml };
  _scheduleStreamingMathPaint(msg);
}

function _invalidateStreamingMathPaint(msg) {
  if (!msg) return;
  if (msg._streamMathTimer) {
    clearTimeout(msg._streamMathTimer);
    msg._streamMathTimer = null;
  }
  msg._streamMathLatestPaint = null;
  msg._streamMathPaintToken = (msg._streamMathPaintToken || 0) + 1;
}

function _scheduleStreamingMathPaint(msg) {
  if (!msg || msg._streamMathTimer || msg._streamMathPaintBusy) return;
  msg._streamMathTimer = setTimeout(() => {
    msg._streamMathTimer = null;
    _flushStreamingMathPaint(msg);
  }, STREAMING_MATH_RENDER_DEFER_MS);
}

async function _flushStreamingMathPaint(msg) {
  const job = msg?._streamMathLatestPaint;
  if (!msg || !job || !job.finalEl) return;
  if (job.finalEl.isConnected === false) {
    _invalidateStreamingMathPaint(msg);
    return;
  }
  msg._streamMathPaintBusy = true;
  let rendered = job.html;
  try {
    rendered = await typesetMathHtml(job.html, { cache: !job.prepared });
  } catch (_) {
    rendered = job.html;
  } finally {
    msg._streamMathPaintBusy = false;
  }

  const latest = msg._streamMathLatestPaint;
  // Switching tasks can detach the target while MathJax is still working.
  // Discard it instead of retrying the same invisible result every 40 ms.
  if (latest?.finalEl.isConnected === false) {
    _invalidateStreamingMathPaint(msg);
    return;
  }
  if (
    latest
    && latest.token === job.token
    && latest.finalEl === job.finalEl
    && job.finalEl.isConnected !== false
  ) {
    if (job.prepared) {
      const tmp = document.createElement('div');
      tmp.innerHTML = rendered;
      job.dirtyMath.forEach((block, i) => {
        block.rendered = tmp.querySelector(`[data-stream-math-block="${i}"]`)?.innerHTML ?? block.html;
      });
      _commitStreamingMarkdown(job.finalEl, job.prepared, job.suffixHtml);
    } else {
      _setStreamingFinalHtml(job.finalEl, rendered);
    }
    if (job.finalEl._streamMarkdownComplete) _hydrateInlineTaskReferences(msg, msg._inlineSavedTasks);
    msg.dataset.streamPaintedDisplay = job.display;
    msg._streamMathLatestPaint = null;
    if (job.stickBottom) _stickBottomFromMsg(msg);
    return;
  }

  if (msg._streamMathLatestPaint) _scheduleStreamingMathPaint(msg);
}

function _paintStreamingFinalMarkdown(msg, finalEl, display, { stickBottom = false, suffixHtml = '' } = {}) {
  if (!msg || !finalEl) return;
  // Structural blocks can grow without changing their visible placeholder.
  // Keep the DOM (and already-typeset formulas) untouched in that case.
  if (!suffixHtml && msg.dataset.streamPaintedDisplay === display
      && finalEl.querySelector?.('.markdown-body') && !finalEl.querySelector?.('.msg-error')) {
    _invalidateStreamingMathPaint(msg);
    return;
  }
  if (!suffixHtml && msg._streamMathLatestPaint?.display === display
      && !msg._streamMathLatestPaint.suffixHtml
      && msg._streamMathLatestPaint.finalEl === finalEl) return;
  if (typeof renderMarkdownBlocks === 'function' && typeof finalEl.insertBefore === 'function') {
    _paintStreamingMarkdownBlocks(msg, finalEl, display, { stickBottom, suffixHtml });
    return;
  }
  const html = _streamingMarkdownBodyHtml(display) + suffixHtml;
  const sig = _streamMathSignatureForText(display);
  if (!sig || typeof typesetMathHtml !== 'function') {
    _invalidateStreamingMathPaint(msg);
    _setStreamingFinalHtml(finalEl, html);
    msg.dataset.streamPaintedDisplay = display;
    if (sig && typeof typesetMath === 'function') typesetMath(finalEl);
    if (stickBottom) _stickBottomFromMsg(msg);
    return;
  }

  const token = (msg._streamMathPaintToken || 0) + 1;
  msg._streamMathPaintToken = token;
  msg._streamMathLatestPaint = { token, finalEl, display, html, stickBottom, suffixHtml };
  _scheduleStreamingMathPaint(msg);
}

// Tab visibility: while the renderer is hidden, scroll events don't fire
// and stream content piles up below the fold. On return, if the user was
// pinned to the bottom before going hidden, jump to the latest content so
// the conversation tracks live again.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    _refreshVisibleConversationDisplay(currentCid);
    // Cover every chat history surface (main conv + skill/agent edit chats).
    const ids = ['chat-history', 'skills-chat-messages', 'agents-chat-messages'];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el && el._stickyEnabled !== false) _stickBottomIfPinned(el);
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') _suspendConversationDisplay();
  });
  window.orkas?.onPushEvent?.('conversations:window-visibility', _onConversationWindowVisibility);
}

function appendChatMessage(message, autoScroll = true, opts = {}) {
  const container = opts.container
    ? (typeof opts.container === 'string' ? document.getElementById(opts.container) : opts.container)
    : document.getElementById('chat-history');
  if (!container) return null;
  const archive = opts.archive !== false;   // default on for backwards compat
  const historyHydration = opts.historyHydration === true;

  // Native questions belong to the composer dock, never to a transcript row.
  // Apply this before ordinary rendering for both live events and history reads.
  if (message.role === 'assistant' && message.cli_question) {
    const questionCid = opts.cid || currentCid;
    window.CliAsyncInput?.showQuestion(message, {
      cid: questionCid,
      actorLabel: _groupActorLabel(message._from || '') || message._from_label || t('chat.from_agent_unknown'),
      onAnswer: gm => _renderOrClaimPersistedUserMessage(questionCid, gm),
    });
    return null;
  }

  // Dedupe by `_msg_id`: when the user switches conv tabs during a
  // streaming turn, the same persisted message can reach the renderer
  // twice — once via `loadConversationHistory` reading jsonl on
  // switch-back, once via the trailing group-bus `message` event whose
  // cid-mismatch guard had dropped its DOM update on the way out and
  // now arrives after `currentCid` has flipped back. Without this
  // guard, the second arrival's fallback `appendChatMessage` (used
  // when the stale per-actor placeholder no longer has a
  // `parentElement`) prints a duplicate bubble below the history-painted
  // one. Idempotent re-render is the right contract — return the
  // existing node so callers that want to mutate it (chip mounting /
  // dataset writes) still find the right target.
  if (!historyHydration && message && message._msg_id) {
    const existing = container.querySelector(
      `.chat-message[data-msg-id="${CSS.escape(String(message._msg_id))}"]`,
    );
    if (existing) {
      _syncRenderedGroupMessageIdentity(existing, message);
      return existing;
    }
  }
  if (!historyHydration) {
    const existingByKey = _findRenderedGroupMessage(container, message);
    if (existingByKey) {
      _syncRenderedGroupMessageIdentity(existingByKey, message);
      return existingByKey;
    }
  }

  const emptyEl = container.querySelector('.empty');
  if (emptyEl) emptyEl.remove();

  const role = message.role === 'assistant' ? 'assistant' : 'user';
  const msgDiv = document.createElement('div');
  msgDiv.className = `chat-message ${role}`;
  if (historyHydration) msgDiv._historyLegacyMessage = message;
  // Sender id stamp — used by `_ensureConvCreateAgentInline` to detect
  // whether any agent (≠ user / commander) has spoken in this conversation.
  // Empty when unknown (e.g. stale records lacking _from); the inline button
  // treats unknown as "not an agent" to avoid hiding by mistake.
  if (message._from) msgDiv.dataset.from = String(message._from);

  const rawContent = message.content || '';
  const messageCid = opts.cid || currentCid;
  const { contentHtml, isHtmlSnippet, displayContent } = _messageDisplayProjection(message, messageCid);
  msgDiv.dataset.billingCid = messageCid || '';
  const attachmentCid = message.attachment_cid || message.attachments_cid || messageCid;
  const localAttachments = Array.isArray(message.attachments) ? message.attachments : [];
  const attachmentsHtml = role === 'user' && localAttachments.length
    ? _renderMessageAttachmentsHtml(localAttachments, attachmentCid)
    : '';
  const producedPaths = (role === 'assistant' && Array.isArray(message.produced) && message.produced.length)
    ? message.produced
    : null;
  const referencesHtml = (role === 'user' && Array.isArray(message.references) && message.references.length)
    ? _renderMessageReferencesHtml(message.references, messageCid)
    : '';
  const todoCardsHtml = role === 'user' ? (window.ChatTodoQuote?.cardsHtml(message.todo_cards) || '') : '';
  const failedAssistant = role === 'assistant' && _isStructuredFailure(message);
  const interruptedAssistant = role === 'assistant' && _isInterruptedAssistantMessage(message);
  const createdAgentsList = role === 'assistant' ? _normalizeCreatedAgents(message) : null;
  const createdAgentHtml = createdAgentsList
    ? _renderMessageCreatedAgentHtml(createdAgentsList)
    : '';
  const createdSkillsList = role === 'assistant' ? _normalizeCreatedSkills(message) : null;
  const createdSkillHtml = createdSkillsList
    ? _renderMessageCreatedSkillHtml(createdSkillsList)
    : '';
  // Group-chat header sits **above** the bubble, outside it: sender name +
  // timestamp on one row. Same DOM strip for historical (loaded via
  // getMessages) and live-streamed messages so users always see "who said
  // what when" at the same place. User messages drop the sender chip
  // (it's their own bubble) and right-align the time to match the
  // right-aligned bubble below.
  // Always go through _groupActorLabel for non-user messages so we never
  // accidentally render the raw agent_id. _from_label was eagerly computed
  // at translate time but the cache may have been empty then; recompute.
  const headerName = role === 'user'
    ? ''
    : _groupActorLabel(message._from || (message._from_label ? '' : ''))
      || message._from_label
      || (t('chat.from_agent_unknown'));
  const headerActorId = role === 'user' ? '' : String(message._from || '');
  const avatarHtml = role === 'user' ? '' : _renderActorAvatarHtml(headerActorId);
  const displayTime = _messageDisplayTime(message) || new Date().toISOString();
  const headerHtml = role === 'user'
    ? `<div class="chat-msg-header chat-msg-header-user"><span class="chat-msg-time">${_formatMessageTime(displayTime)}</span></div>`
    : `<div class="chat-msg-header"><span class="chat-msg-avatar-slot" data-role="from-avatar">${avatarHtml}</span><span class="chat-msg-from${_isActorDetailTarget(headerActorId) ? ' is-agent-link' : ''}"${_actorLinkAttrs(headerActorId)}>${escapeHtml(headerName)}</span><span class="chat-msg-time">${_formatMessageTime(displayTime)}</span></div>`;
  const planAnnHtml = message._plan_announcement
    ? `<div class="chat-plan-announce">${_uiIconHtml('clipboard-list', 'ui-icon chat-plan-announce-icon')}<span>${escapeHtml(t('chat.plan_announce'))}</span></div>` : '';
  // Created-resource links live at the bottom of the bubble so hover-only
  // message controls cannot move their click target. The separate action row
  // remains dedicated to message actions.
  msgDiv.innerHTML = `
    ${headerHtml}
    <div class="chat-bubble">${planAnnHtml}${referencesHtml}${todoCardsHtml}${contentHtml}${attachmentsHtml}${createdAgentHtml}${createdSkillHtml}</div>
    <div class="chat-msg-actions" data-role="msg-actions"></div>
  `;
  if (typeof opts.msgIndex === 'number') msgDiv.dataset.msgIndex = String(opts.msgIndex);
  if (message._msg_id) msgDiv.dataset.msgId = String(message._msg_id);
  window.RegionQuestions?.decorate(msgDiv, message, messageCid);
  if (message._render_key) msgDiv.dataset.renderKey = String(message._render_key);
  if (message._client_msg_id) msgDiv.dataset.clientMsgId = String(message._client_msg_id);
  if (message._from) msgDiv.dataset.fromActor = String(message._from);
  if (message._turn_id) msgDiv.dataset.turnId = String(message._turn_id);
  _stampTurnEndRow(msgDiv, { turn_id: message._turn_id }, message._turn_end === true);
  if (message._system_kind) msgDiv.dataset.systemKind = String(message._system_kind);
  if (message.failure_kind) msgDiv.dataset.failureKind = String(message.failure_kind);
  if (message.failure_code) msgDiv.dataset.failureCode = String(message.failure_code);
  msgDiv.dataset.ts = String(_msTs(displayTime));
  if (_legacyMessageWallTime(displayTime)) msgDiv.dataset.legacyWallTime = '1';
  if (role === 'user') {
    msgDiv.dataset.retryContent = String(rawContent || '');
    if (Array.isArray(message.attachments) && message.attachments.length) {
      msgDiv.dataset.retryAttachments = JSON.stringify(message.attachments);
    }
    if (typeof message.attachment_cid === 'string' && message.attachment_cid) {
      msgDiv.dataset.retryAttachmentCid = message.attachment_cid;
    }
    if (typeof message.model_text === 'string' && message.model_text) {
      msgDiv.dataset.retryModelText = message.model_text;
    }
    if (opts.skillImportMetadata && typeof message.import_metadata_id === 'string') {
      msgDiv.dataset.retryImportMetadataId = message.import_metadata_id;
    }
  }
  if (opts.messageActions === 'errors-only') msgDiv.dataset.messageActions = 'errors-only';
  if (typeof opts.failedRetryHandler === 'function') msgDiv._failedRetryHandler = opts.failedRetryHandler;
  if (Object.prototype.hasOwnProperty.call(opts, 'feedbackConversationId')) {
    msgDiv.dataset.feedbackConversationId = String(opts.feedbackConversationId || '');
  }
  if (failedAssistant) msgDiv.dataset.failed = '1';
  if (interruptedAssistant) msgDiv.dataset.interrupted = '1';
  // Stash chip-tracked produced paths on the DOM so the 引用 handler can
  // attach them to the quote payload without plumbing message into every
  // _attachBubbleArchiveBtn call site. Only chip-tracked files belong here
  // (write_file / edit_file / create_pdf / generate_image);
  // bash scratch is intentionally outside this set.
  if (Array.isArray(message.produced) && message.produced.length) {
    msgDiv.dataset.produced = JSON.stringify(message.produced);
  }
  if (Array.isArray(message.attachments) && message.attachments.length) {
    msgDiv.dataset.attachments = JSON.stringify(message.attachments);
  }
  if (Array.isArray(message.references) && message.references.length) {
    msgDiv.dataset.referenceCount = String(message.references.length);
    msgDiv.dataset.references = JSON.stringify(message.references.slice(0, 20));
  }
  if (todoCardsHtml) msgDiv.dataset.todoCards = JSON.stringify(message.todo_cards.slice(0, 10));
  if (historyHydration) container.appendChild(msgDiv);
  else _insertByTimestamp(container, msgDiv);
  if (role === 'user') _moveUserBeforeOrphanLivePlaceholder(container, msgDiv);
  if (!isHtmlSnippet && typeof _hydrateMarkdownHtmlEmbeds === 'function') {
    _hydrateMarkdownHtmlEmbeds(msgDiv);
  }
  if (!isHtmlSnippet && typeof typesetMath === 'function') {
    const md = msgDiv.querySelector('.chat-bubble > .markdown-body');
    if (md) typesetMath(md);
  }
  if (attachmentsHtml) _hydrateMessageAttachments(msgDiv, attachmentCid);
  if (referencesHtml) {
    _hydrateMessageReferenceFiles(msgDiv, message.references);
    _hydrateMessageReferenceLocators(msgDiv);
  }
  if (todoCardsHtml) window.ChatTodoQuote.hydrate(msgDiv);
  _hydrateActorHeaderLinks(msgDiv);
  if (createdAgentHtml) _hydrateMessageCreatedAgentChip(msgDiv);
  if (createdSkillHtml) _hydrateMessageCreatedSkillChip(msgDiv);
  if (message.cli_answer) window.CliAsyncInput?.observe(opts.cid || currentCid, message);

  // Interactive input-form widget (assistant messages only). Appended inside
  // the bubble after markdown + chips so it reads as "reply text → confirm
  // this form". See chat-input-form.js for the widget implementation.
  if (role === 'assistant' && message.form && typeof window.renderChatInputForm === 'function') {
    const bubble = msgDiv.querySelector('.chat-bubble');
    if (bubble) {
      const formHost = document.createElement('div');
      bubble.appendChild(formHost);
      _mountChatInputForm(formHost, msgDiv, message, opts);
    }
  }
  // Commander → user marketplace install confirmation cards. The model can
  // request approval, but only this human click path performs the install.
  if (role === 'assistant' && Array.isArray(message.marketplace_requests) && message.marketplace_requests.length) {
    const bubble = msgDiv.querySelector('.chat-bubble');
    if (bubble) _mountMarketplaceInstallRequests(bubble, msgDiv, message, opts);
  }
  // Commander navigation cards are inert until the user clicks one.
  if (role === 'assistant' && Array.isArray(message.app_nav_requests) && message.app_nav_requests.length) {
    const bubble = msgDiv.querySelector('.chat-bubble');
    if (bubble) _mountAppNavRequests(bubble, message);
  }
  if (role === 'assistant') _mountSavedTaskChips(msgDiv, message.saved_tasks);
  // Interactive web-app artifacts (assistant messages only) — sandboxed
  // `<iframe>` over the `chat-app://` protocol, appended after the form so it
  // reads as "reply text → embedded app". See chat-artifact.js.
  if (role === 'assistant' && Array.isArray(message.artifacts) && message.artifacts.length
      && typeof window.mountMessageArtifacts === 'function') {
    const bubble = msgDiv.querySelector('.chat-bubble');
    if (bubble) window.mountMessageArtifacts(bubble, message.artifacts, opts.cid || currentCid);
  }
  if (producedPaths) _mountMessageProducedFooter(msgDiv, producedPaths);
  if (role === 'assistant') _mountMessageRunFactsFooter(msgDiv, message.run_facts);
  // Every assistant reply gets actions. Archive remains limited to final
  // raw-markdown replies; sanitized HTML status stubs are not archivable.
  if (role === 'assistant' && failedAssistant) {
    _mountEmptyResponseNotice(msgDiv, message);
    if (message.failure_code === 'version_too_old' && opts.cliUpgradeControl) {
      msgDiv.querySelector('.chat-bubble')?.appendChild(opts.cliUpgradeControl);
    }
    _attachFailedAssistantActions(msgDiv, () => _messageTextForActions(msgDiv, rawContent));
    // Live group-bus messages can arrive without a matching streaming
    // placeholder (fast preflight failures and reconnect races). History
    // hydration must stay silent, but a newly appended live failure still
    // needs the same billing guidance as the placeholder-finalization path.
  } else if (role === 'assistant' && interruptedAssistant) {
    _attachInterruptedAssistantActions(msgDiv, () => _messageTextForActions(msgDiv, rawContent), {
      archive: !isHtmlSnippet && archive,
    });
  } else if (role === 'assistant' && opts.messageActions !== 'errors-only') {
    _attachAssistantActions(msgDiv, () => _messageTextForActions(msgDiv, rawContent), {
      archive: !isHtmlSnippet && archive,
    });
  } else if (role === 'user' && opts.messageActions !== 'errors-only') {
    _attachBubbleActions(msgDiv, () => (
      _textFromBubbleWithout(
        msgDiv,
        '.chat-reference-bundle, .chat-msg-attachments, .chat-input-form, .chat-artifacts, iframe',
      ) || String(displayContent || '')
    ), { archive: false });
  }
  // Persisted-process trail is independent of body type — it must render
  // for HTML-stub bodies too (e.g. CLI warning spans), otherwise after a
  // refresh the only visible signal of a failed run is the red error line
  // and "what happened" is gone. Persisted turns are already settled, so
  // their process trail normally starts collapsed. A commentary-only segment
  // has no answer body, so keep its public working text visible.
  if (role === 'assistant' && (message.process?.length || message.process_parts?.length)) {
    _renderPersistedProcess(msgDiv, message.process || [], {
      expanded: !message.display_phase && !String(rawContent || '').trim() && _processItemsHavePublicCommentary(message.process),
      parts: message.process_parts,
    });
  }
  // Earlier native segments of the same turn (merged by
  // `_mergeNativeSegmentRecords`) appear inside the shared process disclosure.
  if (role === 'assistant' && Array.isArray(message._narration) && message._narration.length) {
    for (const item of message._narration) {
      _appendNarrationBlock(msgDiv, item.seg, item.text, { paint: false });
    }
  }

  if (autoScroll) {
    // Respect the user's scroll position: only follow if they were already
    // pinned to the bottom (sticky on). This preserves the legacy "new
    // message arrives → snap to bottom" behaviour for users who were
    // following, without yanking users who scrolled up to read older
    // process info. _bindStickToBottom is a no-op after first bind.
    _bindStickToBottom(container);
    _stickBottomIfPinned(container);
  }
  if (role === 'assistant' && autoScroll !== false) {
    _scheduleConversationInfoFileRefresh(opts.cid || currentCid);
  }
  if (!historyHydration && _messageSelectionState?.cid === currentCid) _syncMessageSelectionUi();
  return msgDiv;
}

// Newest-form-wins registry: `${cid}::${agent_id}` → the currently
// interactive form mount. An agent's review protocol keeps at most one live
// decision open, so when it emits a newer form, every older unsubmitted form
// from that agent is a dead affordance — the backend rejects its values
// against the current artifact — and must render stale instead of clickable.
// Computed at mount time, so a full render, a live append, and pagination of
// older history all converge on the same rule without any persisted flag.
const _agentFormMounts = new Map();

// Pure decision for one form mount against the agent's current registry
// entry. `next`: { formId, ts, submitted, closed }. Returns how this mount renders
// and whether the previously registered mount must flip to stale.
function _resolveAgentFormMount(existing, next) {
  if (next.submitted || next.closed) return { stale: false, becomesActive: false, flipPrevious: false };
  if (existing && existing.formId !== next.formId && existing.ts > next.ts) {
    // An older unsubmitted form arriving after a newer one (history
    // pagination) mounts already-stale and never steals the live slot.
    return { stale: true, becomesActive: false, flipPrevious: false };
  }
  return {
    stale: false,
    becomesActive: true,
    flipPrevious: !!(existing && !existing.submitted && existing.formId !== next.formId),
  };
}

// Mount the input-form widget into a bubble. Wires the widget's submit
// callback to (a) flag the assistant form as submitted server-side and
// (b) fire the composed user message through the normal send-stream pipeline.
// That IPC handler subscribes to the group bus before enqueuing the user
// message, so form-driven plan handoffs use the same event path as normal
// sends instead of a second observer stream.
function _mountChatInputForm(host, msgDiv, message, opts) {
  const cid = opts.cid || currentCid;
  if (!cid) return;
  const form = message.form || {};
  const agentKey = form.agent_id ? `${cid}::${form.agent_id}` : '';
  const mountTs = Date.parse(message.ts || '') || Date.now();
  const existingMount = agentKey ? _agentFormMounts.get(agentKey) : null;
  const decision = _resolveAgentFormMount(existingMount ? {
    formId: existingMount.formId,
    ts: existingMount.ts,
    submitted: !!existingMount.message?.form?.submitted,
  } : null, {
    formId: form.form_id || '',
    ts: mountTs,
    submitted: !!form.submitted,
    closed: !!form.closed_by_reply,
  });
  if (decision.flipPrevious && existingMount && existingMount.el && existingMount.el.isConnected) {
    existingMount.el.innerHTML = '';
    window.renderChatInputForm(existingMount.el, existingMount.message, {
      stale: true,
      cid,
    });
  }
  if (agentKey) {
    if (decision.becomesActive) {
      _agentFormMounts.set(agentKey, {
        el: host, message, formId: form.form_id || '', ts: mountTs,
      });
    } else if ((form.submitted || form.closed_by_reply) && existingMount && existingMount.formId === form.form_id) {
      // The live form just re-rendered as inactive — nothing is pending.
      _agentFormMounts.delete(agentKey);
    }
  }
  window.renderChatInputForm(host, message, {
    readonly: !!(message.form && message.form.submitted),
    stale: decision.stale,
    cid,
    onSubmit: async (_encodedText, values, attachments) => {
      // Group chat form submit is a TWO-STEP operation:
      //   1. POST `form-submitted` → backend saves the answer for delivery.
      //      Returns
      //      the encoded submission text + recipient agent_id so the
      //      renderer doesn't have to re-encode (XML format must match
      //      bus's submission decoder exactly).
      //   2. Send the returned text through `/send/stream`. The main-process
      //      stream handler subscribes before calling send(), and send()
      //      includes the user-step plan reconcile, so the downstream agent
      //      dispatch cannot race past the UI listener.
      const msgId = msgDiv.dataset.msgId || (message._msg_id || '');
      if (!msgId) {
        _convLog.warn('form submit missing msgId');
        throw new Error(t('chat.form.submit_failed'));
      }
      let submissionText = null;
      let data;
      try {
        const res = await apiFetch(`/api/conversations/${cid}/form-submitted`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ msgId, formId: message.form.form_id, values }),
        });
        data = await res.json();
      } catch (err) {
        const reason = _processStatusDetail(err && err.message ? err.message : '', 160)
          || t('chat.form.submit_failed');
        _convLog.warn('markFormSubmitted threw', reason);
        throw new Error(reason);
      }
      if (!data || data.ok === false) {
        const reason = data && typeof data.error === 'string' && data.error.trim()
          ? (_processStatusDetail(data.error, 160) || t('chat.form.submit_failed'))
          : t('chat.form.submit_failed');
        _convLog.warn('markFormSubmitted failed', reason);
        throw new Error(reason);
      }
      submissionText = data.submission && data.submission.text;
      if (!submissionText) throw new Error(t('chat.form.submit_failed'));
      const extra = {
        form_submission: true,
        ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
      };
      let accepted = false;
      const onAccepted = () => {
        accepted = true;
        message.form.submitted = true;
        message.form.values = values;
        message.form.submitted_at = new Date().toISOString();
        delete message.form.submission_pending;
        // The next question can mount before the transport delivers the
        // receipt. Render this exact question as answered either way.
        if (agentKey && _agentFormMounts.get(agentKey)?.formId === form.form_id) _agentFormMounts.delete(agentKey);
        host.innerHTML = '';
        window.renderChatInputForm(host, message, { readonly: true, cid });
      };
      try {
        await sendInConversation(cid, submissionText, extra, {
          source_view: 'conversation',
          onAccepted,
        });
        if (!accepted) throw new Error(t('chat.form.submit_failed'));
      }
      catch (err) {
        if (accepted) return;
        const reason = _processStatusDetail(err && err.message ? err.message : '', 160)
          || t('chat.form.submit_failed');
        _convLog.warn('form replay send failed');
        throw new Error(reason);
      }
    },
  });
}

function _marketplaceRequestKindLabel(kind) {
  return kind === 'skill' ? t('marketplace_request.kind_skill') : t('marketplace_request.kind_agent');
}

function _marketplaceInstallFailedText(kind, name, reason) {
  const kindLabel = _marketplaceRequestKindLabel(kind);
  const displayName = name || '';
  const text = String(reason || '');
  if (displayName && text.includes(displayName) && text.includes(kindLabel)) {
    return t('marketplace.install_failed').replace('{reason}', text);
  }
  const tmpl = t('marketplace.install_failed_resource');
  if (tmpl && tmpl !== 'marketplace.install_failed_resource') {
    return tmpl
      .replace('{kind}', kindLabel)
      .replace('{name}', displayName)
      .replace('{reason}', text);
  }
  return t('marketplace.install_failed').replace('{reason}', `${kindLabel}: ${displayName}: ${text}`);
}

function _marketplaceInstallRequestErrorCode(installError, fallback = 'install_request_failed') {
  const reason = String(installError?.reason || '').trim().toLowerCase();
  if (reason === 'account_changed') return 'account_changed';
  if (reason.includes('not_found')) return 'not_found';
  if (reason.startsWith('status_not_approved')) return 'status_not_approved';
  if (reason.includes('requires orkas')) return 'app_update_required';
  if (reason.includes('quality')) return 'quality_rejected';
  if (/timeout|timed out/.test(reason)) return 'timeout';
  if (/network|fetch|econn|enet|eai_again|socket/.test(reason)) return 'network_failed';
  return fallback;
}

function _marketplaceInstallRequestErrorType(errorCode) {
  const code = String(errorCode || '');
  if (code === 'timeout') return 'timeout';
  if (code === 'network_failed') return 'network';
  if (code === 'account_changed') return 'auth';
  if (/^(?:status_not_approved|app_update_required|quality_rejected|user_skipped)$/.test(code)) {
    return 'validation';
  }
  return 'runtime';
}

function _marketplaceRequestStatusLabel(status) {
  if (status === 'installed') return t('marketplace_request.status_installed');
  if (status === 'skipped') return t('marketplace_request.status_skipped');
  if (status === 'failed') return t('marketplace_request.status_failed');
  return t('marketplace_request.status_pending');
}

function _marketplaceRequestAgentAvatarHtml(req) {
  return renderAvatarHtml(req.icon || '', req.color || '', {
    size: 32,
    seed: req.id || req.name || 'marketplace-agent',
    extraClass: 'marketplace-card-avatar chat-marketplace-request-avatar',
    dataAttrs: { 'mp-avatar-slot': '1' },
  });
}

const _MARKETPLACE_REQUEST_CATEGORY_LABELS = {
  education: { zh: '教育', en: 'Education', ja: '教育' },
  ecommerce: { zh: '电商', en: 'E-commerce', ja: 'EC' },
  rnd: { zh: '产研', en: 'R&D', ja: '研究開発' },
  creation: { zh: '创作', en: 'Creation', ja: '創作' },
  writing: { zh: '创作', en: 'Creation', ja: '創作' },
  data: { zh: '数据', en: 'Data', ja: 'データ' },
  general: { zh: '通用', en: 'General', ja: '汎用' },
};

function _marketplaceRequestCategoryLabel(code, lang) {
  if (!code) return '';
  const row = _MARKETPLACE_REQUEST_CATEGORY_LABELS[String(code)] || null;
  if (!row) return String(code);
  const base = _baseLang(lang);
  return row[base] || row.en;
}

async function _hydrateMarketplaceRequestMeta(card, req, cid, msgId) {
  if (!card || !req) return;
  const hasAvatar = req.kind !== 'agent' || req.icon || req.color;
  const hasCardMeta = req.description_zh || req.description_en || req.category;
  if (hasAvatar && hasCardMeta) return;
  try {
    const q = req.name || req.id || '';
    const channel = req.kind === 'skill' ? 'marketplace.listSkills' : 'marketplace.listAgents';
    const res = await window.orkas.invoke(channel, { q, size: 20 });
    const row = (res?.list || []).find((x) => x && x.id === req.id);
    if (!row) return;
    req.icon = row.icon || '';
    req.color = row.color || '';
    req.description_zh = row.description_zh || '';
    req.description_en = row.description_en || '';
    req.category = row.category || '';
    _renderMarketplaceInstallCard(card, req, cid, msgId);
  } catch (_) { /* fallback content is already rendered */ }
}

function _setMarketplaceCardBusy(card, busy) {
  if (!card) return;
  card.dataset.busy = busy ? '1' : '0';
  card.classList.toggle('is-busy', !!busy);
  card.querySelectorAll('button').forEach((btn) => { btn.disabled = !!busy; });
}

function _renderMarketplaceInstallCard(card, req, cid, msgId) {
  if (!card || !req) return;
  const status = req.status || 'pending';
  const kind = req.kind === 'skill' ? 'skill' : 'agent';
  card.className = `marketplace-card chat-marketplace-request is-${status}`;
  card.dataset.marketplaceRequestId = String(req.request_id || '');
  card.dataset.marketplaceKind = kind;
  const name = req.name || req.id || '';
  const kindLabel = _marketplaceRequestKindLabel(kind);
  const statusLabel = _marketplaceRequestStatusLabel(status);
  const version = req.version ? t('marketplace.version').replace('{version}', String(req.version)) : '';
  const lang = getLang();
  const descText = pickDesc(req, lang) || req.reason || '';
  const desc = descText ? `<div class="marketplace-card-desc">${escapeHtml(descText)}</div>` : '';
  const catLabel = _marketplaceRequestCategoryLabel(req.category, lang);
  const meta = [
    version ? `<span class="marketplace-card-chip is-version">${escapeHtml(version)}</span>` : '',
    catLabel ? `<span class="marketplace-card-chip">${escapeHtml(catLabel)}</span>` : '',
  ].filter(Boolean).join('');
  const error = req.error ? `<div class="chat-marketplace-request-error">${escapeHtml(req.error)}</div>` : '';
  const iconHtml = kind === 'agent'
    ? _marketplaceRequestAgentAvatarHtml(req)
    : '';
  const actions = status === 'pending'
    ? `<div class="marketplace-card-actions chat-marketplace-request-actions">
        <button type="button" class="btn btn-primary btn-sm" data-mp-decision="install">${escapeHtml(t('marketplace_request.install'))}</button>
        <button type="button" class="btn btn-sm" data-mp-decision="skip">${escapeHtml(t('marketplace_request.skip'))}</button>
      </div>`
    : `<div class="marketplace-card-actions chat-marketplace-request-actions">
        <span class="chat-marketplace-request-status">${escapeHtml(statusLabel)}</span>
      </div>`;
  card.innerHTML = `
    <div class="marketplace-card-header chat-marketplace-request-head">
      ${iconHtml}
      <div class="chat-marketplace-request-main">
        <div class="chat-marketplace-request-title-row">
          <span class="marketplace-card-name chat-marketplace-request-title">${escapeHtml(name)}</span>
          <span class="marketplace-card-chip chat-marketplace-request-kind">${escapeHtml(kindLabel)}</span>
        </div>
      </div>
    </div>
    ${desc}
    ${error}
    <div class="marketplace-card-footer chat-marketplace-request-footer">
      <div class="marketplace-card-meta">${meta}</div>
      ${actions}
    </div>
  `;

  const installBtn = card.querySelector('[data-mp-decision="install"]');
  const skipBtn = card.querySelector('[data-mp-decision="skip"]');
  if (installBtn) {
    installBtn.addEventListener('click', () => {
      _resolveMarketplaceInstallRequest(card, { ...req, kind }, cid, msgId, 'install');
    });
  }
  if (skipBtn) {
    skipBtn.addEventListener('click', () => {
      _resolveMarketplaceInstallRequest(card, { ...req, kind }, cid, msgId, 'skip');
    });
  }
  _hydrateMarketplaceRequestMeta(card, { ...req, kind }, cid, msgId);
}

// ── Commander navigation cards (open_app_view) ──────────────────────────
// Maps each staged surface_id to its renderer action plus a localized display
// name reused from the owning surface's existing keys. Must cover exactly the
// ids in src/main/features/group_chat/app_nav.ts — parity is pinned by
// test/main/features/group_chat/app-nav-registry.test.ts.
const _APP_NAV_SURFACES = {
  'settings.models': { nameKey: 'settings.section.models', fallback: 'Models & credentials', actions: ['open'], open: () => _appNavOpenSettingsTab('credentials') },
  'settings.general': { nameKey: 'settings.tab.general', fallback: 'General', actions: ['open'], open: () => _appNavOpenSettingsTab('general') },
  'settings.data': { nameKey: 'settings.tab.data', fallback: 'Data', actions: ['open'], open: () => _appNavOpenSettingsTab('data') },
  connectors: {
    nameKey: 'sidebar.connectors',
    fallback: 'Connectors',
    actions: ['open', 'add_custom', 'configure'],
    open: async (req) => {
      // Connectors is an eager script, not a lazy feature bundle.
      setView('connectors');
      if (req.action === 'add_custom') {
        const addButton = document.getElementById('connectors-add-custom-btn');
        if (!addButton) return false;
        addButton.click();
      } else if (req.action === 'configure' && typeof window.openConnectorSetupById === 'function') {
        return window.openConnectorSetupById(req.target_id);
      } else if (req.action === 'configure' && typeof window.focusConnectorById === 'function') {
        return window.focusConnectorById(req.target_id);
      }
      return req.action === 'open' || req.action === 'add_custom';
    },
  },
  library: { nameKey: 'sidebar.contexts', fallback: 'Library', actions: ['open'], open: () => { setView('contexts'); return true; } },
  projects: {
    nameKey: 'sidebar.projects',
    fallback: 'Projects',
    createKey: 'sidebar.project_create_title',
    actions: ['open', 'create', 'configure'],
    open: (req) => {
      if (typeof window.openProjectsSurface !== 'function') return false;
      return window.openProjectsSurface(req);
    },
  },
  agents: {
    nameKey: 'sidebar.agents',
    fallback: 'AI Team',
    createKey: 'agent_modal.title',
    actions: ['open', 'create', 'configure'],
    open: (req) => _appNavOpenFeatureView('agents', 'agents', async () => {
      if (req.action === 'create' && typeof window.openAgentModal === 'function') {
        window.openAgentModal();
        return true;
      } else if (req.action === 'configure' && typeof window.openAgentDetail === 'function') {
        return window.openAgentDetail(req.target_id);
      }
      return req.action === 'open';
    }),
  },
  skills: {
    nameKey: 'sidebar.skills',
    fallback: 'Skills',
    createKey: 'skill_modal.title_create',
    actions: ['open', 'create'],
    open: (req) => _appNavOpenFeatureView('skills', 'skills', () => {
      if (req.action === 'create' && typeof window.openSkillModal === 'function') {
        window.openSkillModal();
        return true;
      }
      return req.action === 'open';
    }),
  },
  auto: {
    nameKey: 'sidebar.auto',
    fallback: 'Auto',
    createKey: 'auto.create_section_title',
    actions: ['open', 'create', 'configure'],
    open: (req) => _appNavOpenFeatureView('auto', 'auto', async () => {
      if (req.action === 'create' && typeof window.openAutoTaskDialog === 'function') {
        window.openAutoTaskDialog({});
        return true;
      } else if (req.action === 'configure' && typeof window.openAutoTaskById === 'function') {
        return window.openAutoTaskById(req.target_id);
      }
      return req.action === 'open';
    }),
  },
  apps: {
    nameKey: 'sidebar.apps', fallback: 'Apps', actions: ['open', 'configure'],
    configureKey: 'chat.app_nav_open', configureTargetKey: 'chat.app_nav_open_app',
    open: (req) => {
      if (req.action === 'open') { setView('apps'); return true; }
      const user = currentUserId;
      return _appNavLoadFeature('apps', () => user === currentUserId && typeof window.openSavedAppById === 'function'
        ? window.openSavedAppById(req.target_id) : false);
    },
  },
  marketplace: {
    nameKey: 'marketplace.title',
    fallback: 'Marketplace',
    actions: ['open'],
    open: () => _appNavLoadFeature('marketplace', () => {
      if (typeof openMarketplace !== 'function') return false;
      openMarketplace('agent', { returnView: 'conversation' });
      return true;
    }),
  },
};

function _appNavLoadFeature(feature, afterLoad) {
  const load = typeof loadRendererFeature === 'function'
    ? loadRendererFeature
    : window.loadRendererFeature;
  const ready = typeof load === 'function' ? Promise.resolve(load(feature)) : Promise.resolve();
  return ready.then(async () => {
    const result = await afterLoad?.();
    if (result === false) throw new Error(`app navigation target unavailable: ${feature}`);
    return true;
  });
}

function _appNavOpenFeatureView(view, feature, afterLoad) {
  setView(view);
  return _appNavLoadFeature(feature, afterLoad);
}

function _appNavOpenSettingsTab(tab) {
  setView('settings');
  // Settings initializes lazily with the default Account tab; wait for the
  // owning feature when necessary, then repeat on the next turn to win its
  // initial-render race (same shape as model-guard's credentials CTA).
  const activate = () => {
    if (typeof window.activateSettingsTab !== 'function') return false;
    window.activateSettingsTab(tab);
    return true;
  };
  return _appNavLoadFeature('settings', async () => {
    if (!activate()) return false;
    await new Promise((resolve) => setTimeout(resolve, 0));
    return activate();
  });
}

function _appNavReportFailure(surfaceId, action, error) {
  try {
    _convLog.warn('app navigation failed', {
      surface_id: surfaceId,
      action,
      error_type: error && typeof error === 'object' ? 'Error' : typeof error,
    });
  } catch (_) {}
  if (typeof uiToast !== 'function') return;
  const key = 'chat.app_nav_failed';
  const localized = t(key);
  uiToast(localized && localized !== key
    ? localized
    : 'Could not open this page. Try again or open it from the sidebar.', { variant: 'error' });
}

function _mountAppNavRequests(host, message) {
  if (!host || !message) return;
  const requests = Array.isArray(message.app_nav_requests) ? message.app_nav_requests : [];
  for (const req of requests) {
    const surfaceId = req && typeof req.surface_id === 'string' ? req.surface_id : '';
    const surface = _APP_NAV_SURFACES[surfaceId];
    if (!surface) continue;
    const action = req && typeof req.action === 'string' ? req.action : 'open';
    const targetId = req && typeof req.target_id === 'string' ? req.target_id.trim() : '';
    if (!surface.actions.includes(action)) continue;
    if (action === 'configure' && !targetId) continue;
    if (action !== 'configure' && targetId) continue;
    if (targetId.length > 160 || /[\u0000-\u001f\u007f]/.test(targetId)) continue;
    const requestKey = JSON.stringify([surfaceId, action, targetId]);
    if (host.querySelector(`[data-app-nav="${CSS.escape(requestKey)}"]`)) continue;
    let row = host.querySelector('.chat-app-nav-row');
    if (!row) {
      row = document.createElement('div');
      row.className = 'chat-app-nav-row';
      host.appendChild(row);
    }
    const name = _quickStartText(surface.nameKey, surface.fallback);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm chat-app-nav-btn';
    btn.dataset.appNav = requestKey;
    // Create cards reuse the matching create entry's own copy ("New project"), naming what gets created.
    const labelKey = action === 'create'
      ? surface.createKey
      : action === 'add_custom'
        ? 'chat.app_nav_add_custom'
        : action === 'configure'
          ? 'chat.app_nav_configure'
          : 'chat.app_nav_open';
    const label = t(labelKey, { name });
    const pageLabel = label && label !== labelKey ? label : `Open ${name}`;
    const paintTarget = (target) => {
      const targetName = target && typeof target.name === 'string' ? target.name : '';
      const targetKey = surface.configureTargetKey || 'chat.app_nav_configure_target';
      const targetLabel = targetName ? t(targetKey, { target: targetName }) : '';
      if (!targetLabel || targetLabel === targetKey) return false;
      _paintAppNavButton(btn, targetLabel, target.iconHtml || target.iconSvg || '');
      return true;
    };
    const target = action === 'configure' ? _appNavConfigureTarget(surfaceId, targetId) : null;
    if (!(target && typeof target.then !== 'function' && paintTarget(target))) {
      _paintAppNavButton(btn, pageLabel, '');
      if (target && typeof target.then === 'function') target.then(paintTarget);
    }
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const opened = await surface.open({ surface_id: surfaceId, action, target_id: targetId });
        if (opened === false) throw new Error('app navigation target unavailable');
      } catch (error) {
        _appNavReportFailure(surfaceId, action, error);
      } finally {
        btn.disabled = false;
      }
    });
    row.appendChild(btn);
  }
}

// Several configure cards can arrive in one reply, so connector and project cards name their
// exact target. Built-in resolvers supply a local icon or sanitized SVG.
const _appNavProjectRefreshes = new Set();

function _appNavConfigureTarget(surfaceId, targetId) {
  if (surfaceId === 'apps') {
    const user = currentUserId;
    return _appNavLoadFeature('apps').then(() => user === currentUserId && typeof window.loadSavedAppNavTarget === 'function'
      ? window.loadSavedAppNavTarget(targetId) : null).catch(() => null);
  }
  if (surfaceId === 'connectors') {
    let now = null;
    try {
      now = typeof window.connectorNavTarget === 'function' ? window.connectorNavTarget(targetId) : null;
    } catch (_) { /* fall through to the async lookup */ }
    if (now) return now;
    return typeof window.loadConnectorNavTarget === 'function'
      ? Promise.resolve(window.loadConnectorNavTarget(targetId)).catch(() => null)
      : null;
  }
  if (surfaceId !== 'projects') return null;
  const named = (projects) => {
    const project = Array.isArray(projects)
      ? projects.find((item) => item && item.project_id === targetId)
      : null;
    const name = project && typeof project.name === 'string' ? project.name.trim() : '';
    return name ? { name } : null;
  };
  const now = named(typeof _projectsCache !== 'undefined' ? _projectsCache : null);
  // A project created in this turn may not be in the sidebar list yet; refresh once per id.
  if (now || typeof loadProjects !== 'function' || _appNavProjectRefreshes.has(targetId)) return now;
  _appNavProjectRefreshes.add(targetId);
  return Promise.resolve(loadProjects(true)).then(named).catch(() => null);
}

function _paintAppNavButton(btn, label, iconHtml) {
  btn.textContent = '';
  btn.title = label;
  const text = document.createElement('span');
  text.className = 'chat-msg-created-agent-label';
  text.textContent = label;
  btn.appendChild(text);
  if (!iconHtml && typeof window.uiIconHtml !== 'function') return;
  const pageIcon = document.createElement('span');
  pageIcon.className = iconHtml ? 'chat-app-nav-btn-page-icon is-brand' : 'chat-app-nav-btn-page-icon';
  pageIcon.innerHTML = iconHtml || window.uiIconHtml('panel-list', 'ui-icon chat-app-nav-btn-page-icon-svg');
  btn.appendChild(pageIcon);
}

function _mountMarketplaceInstallRequests(host, msgDiv, message, opts) {
  const cid = opts.cid || currentCid;
  if (!cid || !host || !message) return;
  const msgId = msgDiv.dataset.msgId || message._msg_id || '';
  if (!msgId) return;
  const requests = Array.isArray(message.marketplace_requests) ? message.marketplace_requests : [];
  for (const req of requests) {
    if (!req || !req.request_id) continue;
    const selector = `.chat-marketplace-request[data-marketplace-request-id="${CSS.escape(String(req.request_id))}"]`;
    if (host.querySelector(selector)) continue;
    const card = document.createElement('div');
    host.appendChild(card);
    _renderMarketplaceInstallCard(card, req, cid, msgId);
  }
}

async function _resolveMarketplaceInstallRequest(card, req, cid, msgId, decision) {
  if (!card || card.dataset.busy === '1') return;
  _setMarketplaceCardBusy(card, true);
  const installBtn = card.querySelector('[data-mp-decision="install"]');
  if (decision === 'install' && installBtn) installBtn.textContent = t('marketplace.installing');
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/marketplace-install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgId, requestId: req.request_id, decision }),
    });
    const data = await res.json();
    if (!data || data.ok === false) {
      throw new Error((data && data.error) || 'marketplace install request failed');
    }
    const updated = data.request || { ...req, status: decision === 'install' ? 'installed' : 'skipped' };
    _renderMarketplaceInstallCard(card, updated, cid, msgId);
    if (updated.status === 'installed') {
      if (updated.kind === 'agent') { try { loadAgents?.(true); } catch (_) {} }
      else if (typeof loadSkills === 'function') { try { loadSkills(true); } catch (_) {} }
    }
    const submissionText = data.submission && data.submission.text;
    if (submissionText) await sendInCurrentConversation(submissionText);
  } catch (err) {
    _setMarketplaceCardBusy(card, false);
    const reason = (err && err.message) || String(err);
    _convLog.warn('marketplace install request failed', reason);
    try { await uiAlert(_marketplaceInstallFailedText(req.kind, req.name || req.id, reason)); } catch (_) {}
  }
}

// Insert a settled process disclosure above the assistant bubble content
// using the items stored at stream time. Work starts expanded; a
// persisted turn has already reached body output, failure, or interruption,
// so it starts collapsed and can be reopened by the user. Its potentially
// large process rail is materialized only on first open: a collapsed details
// element does not make hundreds of hidden DOM rows useful during history
// loading.
function _renderPersistedProcess(msgDiv, items, { expanded = false, parts = null } = {}) {
  msgDiv._persistedProcessItems = Array.isArray(items) ? items : [];
  msgDiv._persistedProcessParts = Array.isArray(parts) ? parts : null;
  const bubble = msgDiv.querySelector('.chat-bubble');
  if (!bubble) return;
  const runtimeText = _processSummaryRuntimeFromItems(items);
  const displayItems = _processItemsForDisplay(items);
  const deferred = Array.isArray(parts) && parts.some(part => part.ref);
  const hasRenderableLine = deferred || _processItemsHaveRenderableLine(displayItems);
  if (!hasRenderableLine && !runtimeText) return;
  const details = document.createElement('details');
  details.className = 'stream-process';
  if (expanded) details.open = true;
  details.innerHTML = `
    <summary class="stream-process-summary">
      <span class="stream-process-label">${escapeHtml(t('chat.process_info'))}</span>
      <span class="stream-process-runtime" hidden></span>
      <span class="stream-process-caret" aria-hidden="true">${_uiIconHtml('chevron-right', 'ui-icon stream-process-caret-icon')}</span>
    </summary>
    <div class="stream-process-body"></div>
  `;
  const body = details.querySelector('.stream-process-body');
  _setProcessSummaryRuntime(details, runtimeText);
  _setProcessSummaryState(details, 'complete');
  if (!hasRenderableLine) details.classList.add('runtime-only');

  let materialized = false;
  let loadMore = null;
  if (deferred) {
    loadMore = _bindPersistedProcessPages(msgDiv, details, body, parts);
  }
  const materialize = () => {
    if (materialized || !hasRenderableLine) return;
    materialized = true;
    if (loadMore) { void loadMore(); return; }
    const displayContext = _createProcessDisplayContext();
    for (const item of displayItems) {
      const itemEvent = item && item.type === 'event'
        ? item.event
        : (item && item.type === 'progress' ? item.event : null);
      const projection = _projectProcessRow(
        itemEvent,
        displayContext,
        item && item.type === 'progress' ? item.text : '',
      );
      if (!projection) continue;
      _appendProjectedProcessRowToBody(body, projection);
    }
  };
  if (expanded) {
    materialize();
  } else if (typeof details.addEventListener === 'function') {
    const materializeOnOpen = () => {
      if (!details.open) return;
      details.removeEventListener?.('toggle', materializeOnOpen);
      materialize();
    };
    details.addEventListener('toggle', materializeOnOpen);
  } else {
    // Minimal DOM shims used by embedded/test surfaces do not expose toggle.
    materialize();
  }
  bubble.insertBefore(details, bubble.firstChild);
}

function _nativeSegmentCommentary(record) {
  // Only unclassified records from older event producers need the legacy
  // projection. Current storage and history-cache records already own it.
  if (record?.display_phase) return [];
  const text = String(record?.text || '');
  return text.trim() ? [{ type: 'progress', text,
    event: { stream: 'assistant', data: { phase: 'commentary' } } }] : [];
}

function _nativeSegmentProcessItems(record) {
  return [..._nativeSegmentCommentary(record), ...(record?.process || [])];
}

function _processPartsForRecord(record, includeNativeText = false) {
  const parts = Array.isArray(record?.process_parts) && record.process_parts.length
    ? record.process_parts : [{ items: record?.process || [] }];
  const leading = includeNativeText ? _nativeSegmentCommentary(record) : [];
  if (!leading.length) return parts;
  return [{ ...parts[0], leading_items: [...leading, ...(parts[0].leading_items || [])] }, ...parts.slice(1)];
}

/** At most one bounded page per explicit disclosure action. Keep one display
 * context across pages so a use/result pair split at a boundary stays one row. */
function _bindPersistedProcessPages(msgDiv, details, body, parts) {
  const cid = currentCid;
  const context = _createProcessDisplayContext();
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'chat-process-load-more';
  more.textContent = t('sidebar.load_more_conversations');
  more.setAttribute('aria-busy', 'false');
  details.appendChild(more);
  let partIndex = 0;
  let cursor = 0;
  let loading = false;
  const next = async () => {
    if (loading || partIndex >= parts.length) return;
    loading = true;
    more.disabled = true;
    more.setAttribute('aria-busy', 'true');
    more.textContent = t('common.loading');
    more.classList.remove('is-error');
    try {
      const part = parts[partIndex];
      let pageItems;
      let nextCursor;
      if (part.ref) {
        const url = `/api/conversations/${encodeURIComponent(cid)}/process?ref=${encodeURIComponent(part.ref)}`
          + `&message_id=${encodeURIComponent(part.message_id || '')}&cursor=${cursor}`
          + `&project_id=${encodeURIComponent(_projectIdForConversation(cid))}`;
        const result = await (await apiFetch(url)).json();
        if (!result?.ok || !Array.isArray(result.items)
            || (result.next_cursor !== null && (!Number.isSafeInteger(result.next_cursor) || result.next_cursor <= cursor))) {
          throw new Error('Process page unavailable');
        }
        pageItems = result.items;
        nextCursor = result.next_cursor;
      } else {
        const inline = Array.isArray(part.items) ? part.items : [];
        pageItems = inline.slice(cursor, cursor + 200);
        nextCursor = cursor + 200 < inline.length ? cursor + 200 : null;
      }
      if (cid !== currentCid || details.isConnected === false) return;
      for (const item of _processItemsForDisplay(cursor === 0 ? [...(part.leading_items || []), ...pageItems] : pageItems)) {
        const event = item?.type === 'event' || item?.type === 'progress' ? item.event : null;
        const projection = _projectProcessRow(event, context, item?.type === 'progress' ? item.text : '');
        if (projection) _appendProjectedProcessRowToBody(body, projection);
      }
      if (nextCursor === null) { partIndex++; cursor = 0; }
      else cursor = nextCursor;
      more.hidden = partIndex >= parts.length;
      more.textContent = t('sidebar.load_more_conversations');
    } catch (_) {
      more.classList.add('is-error');
      more.textContent = t('chat.history_retry_newer');
      _convLog.warn('conversation process page unavailable', { failure_stage: 'process_page' });
    } finally {
      loading = false;
      more.disabled = false;
      more.setAttribute('aria-busy', 'false');
    }
  };
  more.addEventListener('click', () => { void next(); });
  return next;
}

// ─── Quote-reply (per-cid) ───────────────────────────────────────────────
// Clicking quote on assistant bubbles appends their text + chip-tracked
// produced files to a per-cid collection. The collection renders above the
// textarea, supports per-item removal, and is persisted with the destination
// task's draft. On send it travels as structured `references`; the legacy
// markdown serializer remains below only for old queued/tested draft shapes.
// Routing reuses the existing recipient picker — quote does NOT change the
// recipient.
//
// Why dataset-driven: produced[] sits on the message object during render but
// the bubble action row only sees `msgDiv` + a getContent closure. Putting
// produced on `msgDiv.dataset.produced` (set in appendChatMessage and the
// stream-finalize path) lets the quote handler stay zero-arg without
// plumbing message into every _attachBubbleArchiveBtn call site.
//
// `_quotesByCid` itself is declared early (above `_recipientByCid`'s neighbour
// block) so the DOMContentLoaded init can call _renderQuotePreview before
// this section evaluates without hitting a TDZ.

function _quoteIdentity(payload) {
  if (!payload) return '';
  if (payload.kind === 'todo' && payload.todo?.task_id) {
    return `todo:${payload.todo.project_id || ''}:${payload.todo.task_id}`;
  }
  const msgId = String(payload.msgId || '');
  const sourceCid = String(payload.sourceCid || '');
  if (msgId) return `id:${sourceCid}:${msgId}`;
  return `content:${String(payload.fromActor || '')}\n${String(payload.text || '')}\n${JSON.stringify(payload.produced || [])}`;
}

function _conversationTitleForCid(cid) {
  const conv = Array.isArray(conversations)
    ? conversations.find((item) => item && item.conversation_id === cid)
    : null;
  return (conv && conv.title) || t('chat.reference_unknown_task');
}

function _referenceDisplayName(ref) {
  if (!ref) return t('chat.from_agent_unknown');
  const actor = ref.from_actor || ref.fromActor || '';
  const name = ref.from_name || ref.fromName;
  if (name) return name;
  if (actor === 'user') return t('chat.from_user');
  if (actor === 'commander') return t('chat.from_commander');
  return _groupActorLabel(actor) || t('chat.from_agent_unknown');
}

function _quotedMessageAuthor(row, fromActor) {
  const fromName = row.querySelector('.chat-msg-from')?.textContent?.trim();
  return _referenceDisplayName({ fromActor, fromName });
}

function _quotePreviewAttribution(quote, targetCid) {
  const fromName = _referenceDisplayName(quote);
  const sourceCid = String(quote?.source_cid || quote?.sourceCid || '');
  if (!quote?.forwarded && (!sourceCid || sourceCid === String(targetCid || ''))) {
    return t('chat.quote_from', { name: fromName });
  }
  const sourceTitle = quote.source_title || quote.sourceTitle || _conversationTitleForCid(sourceCid);
  return t('chat.reference_from_task', { title: sourceTitle, name: fromName });
}

function _renderMessageReferencesHtml(references, targetCid) {
  const refs = Array.isArray(references) ? references.slice(0, 20) : [];
  if (!refs.length) return '';
  const locateTitle = t('chat.reference_locate_title');
  const rows = refs.map((ref, index) => {
    const attribution = _quotePreviewAttribution(ref, targetCid);
    const text = String(ref.text || '').replace(/\s+/g, ' ').trim();
    const inner = `<span class="chat-reference-author">${escapeHtml(attribution)}</span>
      <span class="chat-reference-text">${escapeHtml(text)}</span>`;
    const sourceCid = String(ref.source_cid || '');
    const sourceMsgId = String(ref.source_msg_id || '');
    if (ref.forwarded) {
      const copies = (ref.forwarded.local_files || []).map((file) => `<button type="button" class="chat-reference-file is-attachment" data-attach-cid="${escapeHtml(targetCid)}" data-attach-name="${escapeHtml(file.name)}" data-reference-copy="${escapeHtml(file.path)}">${_chatFileIconHtml(file.name)}<span>${escapeHtml(file.name)}</span></button>`).join('');
      return `<div><details data-reference-index="${index}"><summary class="chat-reference-message is-locatable">${inner}</summary><div class="markdown-body" data-quote-body></div></details>${copies ? `<div class="chat-reference-files">${copies}</div>` : ''}</div>`;
    }
    // Only a reference that still carries its source identity can be located;
    // legacy rows without one stay static text.
    if (!sourceCid || !sourceMsgId) return `<div class="chat-reference-message">${inner}</div>`;
    return `<button type="button" class="chat-reference-message is-locatable" data-source-cid="${escapeHtml(sourceCid)}" data-source-msg-id="${escapeHtml(sourceMsgId)}" title="${escapeHtml(locateTitle)}">${inner}</button>`;
  }).join('');
  const legacy = refs.filter(ref => !ref.forwarded);
  const attachmentFiles = legacy.flatMap((ref) => (Array.isArray(ref.attachments) ? ref.attachments : [])
    .map((attachment) => ({
      name: typeof attachment === 'string' ? attachment : attachment?.name,
      sourceCid: ref.source_cid || '',
    })))
    .filter((item) => item.name && item.sourceCid)
    .slice(0, 20)
    .map((item) => `<button type="button" class="chat-reference-file is-attachment" data-attach-name="${escapeHtml(item.name)}" data-attach-cid="${escapeHtml(item.sourceCid)}" title="${escapeHtml(item.name)}">${_chatFileIconHtml(item.name)}<span>${escapeHtml(item.name)}</span></button>`)
    .join('');
  const producedFiles = legacy.flatMap((ref) => Array.isArray(ref.produced) ? ref.produced : [])
    .slice(0, Math.max(0, 20 - refs.reduce((count, ref) => count + (ref.attachments?.length || 0), 0)))
    .map((file) => {
      const base = String(file || '').split(/[\\/]/).pop() || file;
      return `<span class="chat-reference-file">${_chatFileIconHtml(base)}<span>${escapeHtml(base)}</span></span>`;
  }).join('');
  const files = `${attachmentFiles}${producedFiles}`;
  return `<div class="chat-reference-bundle">
    <div class="chat-reference-list">${rows}</div>
    ${files ? `<div class="chat-reference-files">${files}</div>` : ''}
  </div>`;
}

function _hydrateMessageReferenceFiles(msgDiv, references = []) {
  for (const details of msgDiv.querySelectorAll('details[data-reference-index]')) {
    details.addEventListener('toggle', () => {
      const ref = references[Number(details.dataset.referenceIndex)];
      const body = details.querySelector('[data-quote-body]');
      if (details.open && ref && body && !body.hasChildNodes()) {
        body.innerHTML = _renderMessageMarkdown(String(ref.forwarded?.text ?? ref.text ?? ''));
      }
    });
  }
  msgDiv.querySelectorAll('.chat-reference-file.is-attachment[data-attach-name][data-attach-cid]').forEach((chip) => {
    if (chip.dataset.bound === '1') return;
    chip.dataset.bound = '1';
    chip.addEventListener('click', async (event) => {
      event.stopPropagation();
      const name = chip.dataset.attachName || '';
      const cid = chip.dataset.attachCid || '';
      if (!name || !cid || typeof openChatFileViewer !== 'function') return;
      try {
        const quotePath = chip.dataset.referenceCopy;
        const result = await window.orkas.invoke('attachments.absPath', { cid, name, ...(quotePath && { quotePath }) });
        if (!result?.ok || !result.path) {
          _showFileMissingToast(name);
          return;
        }
        openChatFileViewer(result.path, name, { cid, ...(quotePath && { readOnly: true }), sourceElement: chip });
      } catch (_) { _showFileMissingToast(name); }
    });
  });
}

function _hydrateMessageReferenceLocators(msgDiv) {
  msgDiv.querySelectorAll('.chat-reference-message.is-locatable[data-source-cid][data-source-msg-id]').forEach((row) => {
    if (row.dataset.bound === '1') return;
    row.dataset.bound = '1';
    row.addEventListener('click', (event) => {
      event.stopPropagation();
      void _locateReferencedMessage({
        source_cid: row.dataset.sourceCid || '',
        source_msg_id: row.dataset.sourceMsgId || '',
      });
    });
  });
}

function _showReferenceMissingToast() {
  const message = t('chat.reference_locate_missing');
  if (typeof uiToast === 'function') uiToast(message, { variant: 'warning' });
  else if (typeof uiAlert === 'function') uiAlert(message);
}

// Clicking a quoted reference locates its original message. A same-task
// original that is still mounted is revealed in place; otherwise the search-hit
// path loads the page around the message id in this task. Forwarded quotes
// carry their own snapshot and never navigate a stale control to another task.
async function _locateReferencedMessage(ref) {
  const sourceCid = String(ref?.source_cid || '');
  const msgId = String(ref?.source_msg_id || '');
  if (!sourceCid || sourceCid !== currentCid || !msgId) {
    _showReferenceMissingToast();
    return false;
  }
  const target = { msgId, onMiss: _showReferenceMissingToast };
  if (_revealConversationHistorySearchTarget(sourceCid, { msgId })) return true;
  await loadConversationHistory(sourceCid, { searchTarget: target });
  const container = sourceCid === currentCid ? document.getElementById('chat-history') : null;
  return !!(container && _findConversationHistorySearchTarget(container, { msgId }));
}

function _addQuote(cid, payload) {
  if (!cid || !payload) return false;
  if (typeof _loadDraftQuotes === 'function') _loadDraftQuotes(cid);
  const quotes = _quotesByCid.get(cid) || [];
  if (_isTodoQuote(payload)) {
    const identity = _quoteIdentity(payload);
    if (quotes.some((quote) => _quoteIdentity(quote) === identity)) return false;
    if (quotes.filter(_isTodoQuote).length >= _CHAT_TODO_CARD_LIMIT) return false;
    _quotesByCid.set(cid, quotes.concat({ kind: 'todo', todo: { ...payload.todo } }));
    if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(cid);
    _renderQuotePreview(cid);
    return true;
  }
  const sourceCid = payload.sourceCid || currentCid || '';
  const identity = _quoteIdentity({ ...payload, sourceCid });
  if (quotes.some((quote) => _quoteIdentity(quote) === identity)) return false;
  _quotesByCid.set(cid, quotes.concat({
    ...payload,
    sourceCid,
    sourceTitle: payload.sourceTitle || (
      typeof _conversationTitleForCid === 'function'
        ? _conversationTitleForCid(payload.sourceCid || currentCid || '')
        : ''
    ),
    attachments: Array.isArray(payload.attachments) ? payload.attachments.slice() : [],
    references: Array.isArray(payload.references) ? payload.references.slice(0, 20) : [],
    referenceCount: Math.max(0, Number(payload.referenceCount) || payload.references?.length || 0),
    produced: Array.isArray(payload.produced) ? payload.produced.slice() : [],
  }));
  if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(cid);
  _renderQuotePreview(cid);
  return true;
}

function _removeQuoteAt(cid, index) {
  if (!cid) return;
  const quotes = _quotesByCid.get(cid) || [];
  if (!Number.isInteger(index) || index < 0 || index >= quotes.length) return;
  const next = quotes.filter((_, quoteIndex) => quoteIndex !== index);
  if (next.length) _quotesByCid.set(cid, next);
  else _quotesByCid.delete(cid);
  if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(cid);
  _renderQuotePreview(cid);
}
function _getQuotes(cid) { return cid ? _quotesByCid.get(cid) || [] : []; }
function _consumeSubmittedQuotes(cid, submitted) {
  const sent = new Set(submitted);
  const remaining = _getQuotes(cid).filter(quote => !sent.has(quote));
  if (remaining.length) _quotesByCid.set(cid, remaining);
  else _quotesByCid.delete(cid);
  if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(cid);
  _renderQuotePreview(cid);
}
function _carryQuotesToTask(cid, quotes) {
  if (!cid || !quotes?.length) return;
  if (typeof _loadDraftQuotes === 'function') _loadDraftQuotes(cid);
  _quotesByCid.set(cid, _getQuotes(cid).concat(quotes));
  if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(cid);
  _renderQuotePreview(cid);
}
function _clearQuotes(cid) {
  if (!cid) return;
  _quotesByCid.delete(cid);
  if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(cid);
  _renderQuotePreview(cid);
}

function _quotePreviewTarget(cid = currentCid) {
  if (cid === DRAFT_CID) return { cid, id: 'new-chat-quote-preview' };
  if (String(cid || '').startsWith('projchat-')) return { cid, id: 'project-chat-quote-preview' };
  if (!cid || cid !== currentCid) return null;
  return { cid, id: 'chat-quote-preview' };
}

// Render (or hide) the matching conversation, commander-draft, or project-
// draft preview. Idempotent — safe on view changes and quote mutations.
function _renderQuotePreview(cid = currentCid) {
  const target = _quotePreviewTarget(cid);
  if (!target) return;
  const wrap = document.getElementById(target.id);
  if (!wrap) return;
  const quotes = _getQuotes(target.cid);
  if (!quotes.length) {
    wrap.style.display = 'none';
    wrap.innerHTML = '';
    if (target.id === 'chat-quote-preview') _updateChatInputReserve();
    return;
  }
  wrap.innerHTML = quotes.map((q, index) => {
    if (q.kind === 'todo' && q.todo?.task_id && window.ChatTodoQuote) {
      return `<div class="chat-quote-item is-todo">${window.ChatTodoQuote.cardsHtml([q.todo], true)}
        <button data-action-tooltip type="button" class="chat-quote-close" data-quote-index="${index}" aria-label="${escapeHtml(t('chat.todo_card_remove'))}">×</button></div>`;
    }
    // Resolve attribution at render time so agent renames flow through;
    // retain the click-time snapshot if the actor was deleted after capture.
    const attribution = _quotePreviewAttribution(q, target.cid);
    const fileChips = (q.produced || []).map((p) => {
      const base = String(p || '').split(/[\\/]/).pop() || p;
      return `<span class="chat-quote-file" title="${escapeHtml(p)}">${_chatFileIconHtml(base)}<span class="chat-quote-file-label">${escapeHtml(base)}</span></span>`;
    }).concat((q.attachments || []).map((attachment) => {
      const name = typeof attachment === 'string' ? attachment : attachment?.name;
      return name ? `<span class="chat-quote-file" title="${escapeHtml(name)}">${_chatFileIconHtml(name)}<span class="chat-quote-file-label">${escapeHtml(name)}</span></span>` : '';
    })).join('');
    return `<div class="chat-quote-item">
      <div class="chat-quote-header">
        <span class="chat-quote-from">${escapeHtml(attribution)}</span>
        <button data-action-tooltip type="button" class="chat-quote-close" data-quote-index="${index}" aria-label="${escapeHtml(t('chat.quote_remove_title'))}">×</button>
      </div>
      <div class="chat-quote-body">${escapeHtml(String(q.text || ''))}</div>
      ${q.referenceCount ? `<div class="chat-quote-nested">${escapeHtml(t('chat.quote_includes_references', { count: q.referenceCount }))}</div>` : ''}
      ${fileChips ? `<div class="chat-quote-files">${fileChips}</div>` : ''}
    </div>`;
  }).join('');
  wrap.style.display = '';
  if (target.id === 'chat-quote-preview') _updateChatInputReserve();
  wrap.querySelectorAll('.chat-quote-close').forEach((closeBtn) => {
    closeBtn.addEventListener('click', () => {
      _removeQuoteAt(target.cid, Number(closeBtn.dataset.quoteIndex));
    });
  });
}

function _referenceSnapshotsForQuotes(quotes) {
  return _quoteSendSelection(quotes).references;
}

// One send carries at most 20 references. Top-level quotes come first, in
// composer order; the nested references of the included quotes then fill what
// is left, each right after its quote. Quotes past the budget are not sent and
// stay in the task's composer (a new task receives them from the new-task
// composer). Forwarded to-dos travel as `todo_cards` outside it.
function _quoteSendSelection(quotes) {
  const limit = 20;
  const seen = new Set();
  const take = (ref) => {
    if (!ref?.source_cid || !ref?.source_msg_id) return false;
    const identity = `${ref.source_cid}:${ref.source_msg_id}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  };
  const included = [];
  const sent = [];
  let todos = 0;
  const unsent = [];
  for (const quote of Array.isArray(quotes) ? quotes : []) {
    const todo = quote?.kind === 'todo' && !!quote.todo?.task_id;
    if (todo ? todos >= 10 : included.length >= limit) {
      unsent.push(quote);
      continue;
    }
    sent.push(quote);
    if (todo) { todos += 1; continue; }
    const ref = {
      source_cid: quote.sourceCid || '',
      source_title: quote.sourceTitle || _conversationTitleForCid(quote.sourceCid || ''),
      source_msg_id: quote.msgId || '',
      from_actor: quote.fromActor || '',
      ...(quote.fromName ? { from_name: quote.fromName } : {}),
      source_ts: quote.ts || '',
      text: quote.text || '',
      ...(quote.attachments?.length ? { attachments: quote.attachments.slice() } : {}),
      ...(quote.produced?.length ? { produced: quote.produced.slice() } : {}),
    };
    if (take(ref)) included.push({ ref, quote, nested: [] });
  }
  let budget = limit - included.length;
  for (const entry of included) {
    for (const nested of entry.quote.references || []) {
      if (budget > 0 && take(nested)) {
        entry.nested.push(nested);
        budget -= 1;
      }
    }
  }
  return { references: included.flatMap(entry => [entry.ref, ...entry.nested]), sent, unsent };
}

// After an accepted send, say how many quotes stayed in the composer.
function _showUnsentQuotesNotice(selection) {
  if (!selection?.unsent?.length) return;
  uiToast(t('chat.quotes_partly_sent', {
    sent: selection.sent.length, count: selection.unsent.length,
  }));
}

const _CHAT_TODO_CARD_LIMIT = 10;
const _CHAT_TODO_STATUSES = new Set(['todo', 'progress', 'review', 'done']);

function _isTodoQuote(quote) {
  return quote?.kind === 'todo' && !!quote.todo && typeof quote.todo.task_id === 'string' && !!quote.todo.task_id;
}

function _todoCardsForQuotes(quotes) {
  const cards = [];
  const seen = new Set();
  for (const quote of Array.isArray(quotes) ? quotes : []) {
    if (!_isTodoQuote(quote) || cards.length >= _CHAT_TODO_CARD_LIMIT) continue;
    const card = { ...quote.todo, project_id: String(quote.todo.project_id || '') };
    const key = `${card.project_id}\n${card.task_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cards.push(card);
  }
  return cards;
}

// Text sent when the composer holds only quotes. A to-do-only send asks about
// the to-do rather than "these messages".
function _quotesDefaultPrompt(quotes) {
  const list = Array.isArray(quotes) ? quotes : [];
  return list.length && list.every(_isTodoQuote)
    ? t('chat.todo_card_default_prompt') : t('chat.reference_default_prompt');
}

// Month and day in the UI locale; the year only outside the current year.
// Accepts a calendar day (`YYYY-MM-DD`) or a stored local timestamp.
function _todoCardDateLabel(value) {
  const text = String(value || '');
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const date = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(text);
  if (!text || Number.isNaN(date.getTime())) return '';
  try {
    const locale = typeof getLocaleMeta === 'function' && typeof getLang === 'function'
      ? getLocaleMeta(getLang()).intlLocale : undefined;
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return new Intl.DateTimeFormat(locale, {
      month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }),
    }).format(date);
  } catch (_) {
    return '';
  }
}

// Same split and bounded plain-text preview as the board card
// (project-detail.js `_todoReadingParts` / `_todoPlainPreview`), which loads
// only with the project feature.
function _chatTodoCardParts(content) {
  const text = String(content || '').trim();
  const newline = text.indexOf('\n');
  const first = newline < 0 ? text : text.slice(0, newline);
  const description = newline < 0 ? '' : text.slice(newline + 1).trim();
  let summary = '';
  if (description) {
    const bounded = description.slice(0, 1200);
    if (typeof renderMarkdown === 'function' && typeof _splitMarkdownProseCode === 'function') {
      const escaped = _splitMarkdownProseCode(bounded).map(segment => segment.kind === 'code' ? segment.text
        : segment.text.replace(/<(?=\/?[A-Za-z][\w:-]*(?:\s[^<>]*?)?\/?>)/g, '&lt;')
          .replace(/(?<!\]\()<(?=[A-Za-z][\w-]*\.[\w.-]+>)/g, '&lt;')).join('');
      const preview = document.createElement('template');
      preview.innerHTML = renderMarkdown(escaped);
      for (const node of preview.content.querySelectorAll('p,li,h1,h2,h3,h4,pre,tr')) node.appendChild(document.createTextNode(' '));
      summary = preview.content.textContent;
    } else {
      summary = bounded;
    }
  }
  return {
    title: first.replace(/^#{1,6}\s+/, '').replace(/\*\*|__/g, ''),
    summary: summary.replace(/\s+/g, ' ').trim(),
  };
}

// Same naming as the board: the Commander in the UI language, otherwise the
// current Agent name, falling back to the name stored on the to-do.
function _chatTodoAgentName(card) {
  const id = String(card?.owner_agent_id || '');
  if (id === 'commander') return t('chat.recipient_commander');
  const cached = id && typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)
    ? _agentsCache.find((agent) => agent && agent.agent_id === id) : null;
  return String(cached?.name || card?.owner_agent || '');
}

function _chatTodoCardHtml(card, draft = false) {
  if (!card || typeof card.task_id !== 'string') return '';
  const status = _CHAT_TODO_STATUSES.has(card.status) ? card.status : 'todo';
  const statusLabel = t(`project.todo.status_${status}`);
  const parts = _chatTodoCardParts(card.content);
  const due = _todoCardDateLabel(card.due_at);
  let dueHtml = '';
  if (due && /^\d{4}-\d{2}-\d{2}$/.test(card.due_at || '')) {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const overdue = status !== 'done' && card.due_at < today;
    const label = t(overdue ? 'project.todo.due_overdue' : 'project.todo.due_on', { date: due });
    dueHtml = `<span class="project-todo-due${overdue ? ' is-overdue' : ''}${status !== 'done' && card.due_at === today ? ' is-today' : ''}" title="${escapeHtml(label)}">${_uiIconHtml('calendar', 'project-todo-due-icon')}<span>${escapeHtml(label)}</span></span>`;
  }
  const agentName = _chatTodoAgentName(card);
  const agentLabel = agentName || t('todo.unassigned');
  const created = _todoCardDateLabel(card.created_at);
  const createdLabel = created ? t('project.todo.created_on', { date: created }) : '';
  const attachments = Number.isSafeInteger(card.attachment_count) && card.attachment_count > 0 ? card.attachment_count : 0;
  const openLabel = t('chat.app_nav_open', { name: t('project.todo.title') });
  const openProjectId = String(card.project_id || '');
  const titleHtml = draft
    ? `<span class="project-todo-title is-static" title="${escapeHtml(parts.title)}">${escapeHtml(parts.title)}</span>`
    : `<button type="button" class="project-todo-title" data-chat-todo-open title="${escapeHtml(`${openLabel} · ${parts.title}`)}">${escapeHtml(parts.title)}</button>`;
  return `<div class="project-todo-item chat-todo-card${status === 'done' ? ' is-done' : ''}" data-todo-task-id="${escapeHtml(card.task_id)}" data-todo-project-id="${escapeHtml(openProjectId || '')}" data-status="${status}">
    <div class="todo-card-top">
      <span class="project-todo-status-select is-${status}" title="${escapeHtml(`${t('todo.status')} · ${statusLabel}`)}"><span class="project-todo-status-dot" aria-hidden="true"></span><span class="project-todo-status-label">${escapeHtml(statusLabel)}</span></span>
      ${dueHtml}
    </div>
    ${titleHtml}
    ${parts.summary ? `<p class="todo-card-summary">${escapeHtml(parts.summary)}</p>` : ''}
    ${card.project_name ? `<span class="todo-card-project" title="${escapeHtml(card.project_name)}">${_uiIconHtml('folder', 'todo-card-project-icon')}<span class="todo-card-project-name">${escapeHtml(card.project_name)}</span></span>` : ''}
    <div class="todo-card-meta">
      <span class="project-todo-assign${agentName ? ' is-assigned' : ' is-empty'}" title="${escapeHtml(agentLabel)}"><span class="project-todo-agent-icon">${_uiIconHtml('users', 'project-todo-assign-icon')}</span><span class="project-todo-assign-name">${escapeHtml(agentLabel)}</span></span>
      ${createdLabel ? `<span class="todo-card-created" title="${escapeHtml(createdLabel)}">${escapeHtml(createdLabel)}</span>` : ''}
    </div>
    ${attachments ? `<div class="todo-card-actions"><span class="project-todo-attach-badge">${_uiIconHtml('paperclip', 'project-todo-attach-badge-icon')}<span>${escapeHtml(t('conversation_info.tab_attachments'))} ${attachments}</span></span></div>` : ''}
  </div>`;
}

function _renderMessageTodoCardsHtml(cards, draft = false) {
  const list = Array.isArray(cards) ? cards.slice(0, _CHAT_TODO_CARD_LIMIT) : [];
  const html = list.map(card => _chatTodoCardHtml(card, draft)).join('');
  return html ? `<div class="chat-todo-card-list">${html}</div>` : '';
}

function _hydrateMessageTodoCards(msgDiv) {
  msgDiv.querySelectorAll('.chat-todo-card [data-chat-todo-open]').forEach((button) => {
    if (button.dataset.bound === '1') return;
    button.dataset.bound = '1';
    const card = button.closest('.chat-todo-card');
    _bindSavedTaskChipNavigation(button, {
      kind: 'todo', task_id: card.dataset.todoTaskId || '', project_id: card.dataset.todoProjectId || '',
    });
  });
}

// Entry from a to-do card's menu: choose a task, then the card waits in that
// task's composer. Nothing is sent until the user sends.
function _renderedTodoQuoteText(row) {
  try {
    const cards = JSON.parse(row.dataset.todoCards || '[]');
    if (!Array.isArray(cards)) return '';
    return cards.slice(0, _CHAT_TODO_CARD_LIMIT).map(card => String(card?.content || '')).filter(Boolean).join('\n\n');
  } catch (_) { return ''; }
}

function openTodoForwardPicker(card) {
  if (!card || typeof card.task_id !== 'string' || !card.task_id) return;
  return _openReferenceTargetPicker([{ kind: 'todo', todo: { ...card } }], {
    title: t('chat.todo_forward_title'), markCurrentTask: false,
  });
}
window.ChatTodoQuote = {
  cards: _todoCardsForQuotes,
  defaultPrompt: _quotesDefaultPrompt,
  cardsHtml: _renderMessageTodoCardsHtml,
  hydrate: _hydrateMessageTodoCards,
  quotedText: _renderedTodoQuoteText,
};
window.openTodoForwardPicker = openTodoForwardPicker;


function _messageTextForActions(msgDiv, fallback = '') {
  const text = String(fallback || '');
  if (text && !text.startsWith('<')) return text;
  const bubble = msgDiv && msgDiv.querySelector ? msgDiv.querySelector('.chat-bubble') : null;
  return (bubble && bubble.textContent ? bubble.textContent : text).trim();
}

function _textFromBubbleWithout(msgDiv, selectors) {
  const bubble = msgDiv && msgDiv.querySelector ? msgDiv.querySelector('.chat-bubble') : null;
  if (!bubble) return '';
  const clone = bubble.cloneNode(true);
  clone.querySelectorAll(selectors).forEach((el) => el.remove());
  return _normalizeFeedbackFieldText(clone.textContent || '');
}

function _failedAssistantErrorText(msgDiv) {
  const bubble = msgDiv && msgDiv.querySelector ? msgDiv.querySelector('.chat-bubble') : null;
  if (!bubble) return '';
  const errorLines = Array.from(bubble.querySelectorAll('.msg-error'))
    .map((el) => _normalizeFeedbackFieldText(el.textContent || ''))
    .filter(Boolean);
  if (errorLines.length) return errorLines.join('\n');

  const explicitFailureLines = Array.from(bubble.querySelectorAll('[style*="var(--danger)"]'))
    .map((el) => _normalizeFeedbackFieldText(el.textContent || ''))
    .filter(Boolean);
  if (explicitFailureLines.length) return explicitFailureLines.join('\n');

  const bubbleText = _normalizeFeedbackFieldText(bubble.textContent || '');
  // Do not fall back to the entire bubble: it can include tool process output,
  // local paths, and the otherwise successful reply. Keep a stable failure
  // class when no explicit error node is available.
  return bubbleText ? 'Assistant response failed' : '';
}

let _retryAvailabilityCheck = null;
let _retryAvailabilityTarget = null;
let _retryAvailabilityDirty = false;

function _setBubbleRetryAvailability(btn, reason) {
  btn.disabled = !!reason;
  if (reason) {
    delete btn.dataset.i18nTitle;
    btn.title = reason;
  } else {
    btn.dataset.i18nTitle = 'chat.retry_btn_title';
    btn.title = t('chat.retry_btn_title');
  }
}

function _scheduleRetryAvailabilityCheck(target) {
  if (target) _retryAvailabilityTarget = target;
  _retryAvailabilityDirty = true;
  if (_retryAvailabilityCheck) return;
  _retryAvailabilityCheck = (async () => {
    await new Promise(resolve => requestAnimationFrame(resolve));
    _retryAvailabilityDirty = false;
    const preferred = _retryAvailabilityTarget;
    _retryAvailabilityTarget = null;
    const cid = currentCid;
    const uid = currentUserId;
    if (!cid || currentView !== 'conversation') return;
    const history = document.getElementById('chat-history');
    const buttons = Array.from(history.querySelectorAll('.bubble-retry-btn')).slice(-19);
    if (preferred && history.contains(preferred) && !buttons.includes(preferred)) buttons.push(preferred);
    const byId = new Map();
    for (const btn of buttons) {
      const id = btn.closest('.chat-message')?.dataset.msgId;
      if (id) byId.set(id, btn);
    }
    if (!byId.size) return;
    const result = await window.orkas.invoke('conversations.retryAvailability', {
      cid, message_ids: [...byId.keys()],
    });
    if (currentCid !== cid || currentUserId !== uid || currentView !== 'conversation'
        || _retryAvailabilityDirty || !Array.isArray(result?.checked)) return;
    for (const { message_id, reason } of result.checked) {
      const btn = byId.get(message_id);
      if (btn && history.contains(btn) && (reason || !btn.dataset.retryRejected)) {
        _setBubbleRetryAvailability(btn, reason);
      }
    }
  })().catch(() => {
    // Retry still validates the exact message at execution time.
  }).finally(() => {
    _retryAvailabilityCheck = null;
    if (_retryAvailabilityDirty) _scheduleRetryAvailabilityCheck();
  });
}

function _attachBubbleRetryBtn(actions, msgDiv) {
  if (!actions || msgDiv.dataset.regionBatchId || actions.querySelector('.bubble-retry-btn')) return;
  const retryBtn = document.createElement('button');
  retryBtn.className = 'bubble-action-btn bubble-retry-btn';
  retryBtn.dataset.i18nTitle = 'chat.retry_btn_title';
  retryBtn.dataset.i18n = 'chat.retry_btn';
  retryBtn.title = t('chat.retry_btn_title');
  retryBtn.textContent = t('chat.retry_btn');
  retryBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const retryHandler = typeof msgDiv?._failedRetryHandler === 'function'
      ? msgDiv._failedRetryHandler
      : _retryFailedAssistantMessage;
    await retryHandler(msgDiv, retryBtn);
  });
  actions.appendChild(retryBtn);
}

function _attachFailedAssistantActions(msgDiv, getContent) {
  if (!msgDiv) return;
  msgDiv.dataset.failed = '1';
  _attachBubbleActions(msgDiv, getContent, {
    archive: false,
    retry: true,
    compact: msgDiv.dataset.messageActions === 'errors-only',
  });
  const code = msgDiv.dataset.failureCode;
  if (code === 'version_too_old'
    && typeof window.createLocalCliUpgradeControl === 'function'
    && !msgDiv.querySelector('.local-cli-upgrade-control') && !msgDiv._cliUpgradeLoading) {
    const actor = msgDiv.dataset.fromActor;
    const bubble = msgDiv.querySelector('.chat-bubble');
    if (bubble && actor && actor !== 'user' && actor !== 'commander') {
      msgDiv._cliUpgradeLoading = true;
      void window.orkas.invoke('agents.get', { agent_id: actor }).then(result => {
        const runtime = result?.agent?.runtime;
        if (!bubble.isConnected || runtime?.kind !== 'cli' || !runtime.cli) return;
        bubble.appendChild(window.createLocalCliUpgradeControl({ type: runtime.cli }, { chip: true }));
      }).catch(() => {}).finally(() => { msgDiv._cliUpgradeLoading = false; });
    }
  }
}

function _attachInterruptedAssistantActions(msgDiv, getContent, opts) {
  if (!msgDiv) return;
  msgDiv.dataset.interrupted = '1';
  _attachBubbleActions(msgDiv, getContent, {
    archive: !opts || opts.archive !== false,
    retry: true,
    compact: msgDiv.dataset.messageActions === 'errors-only',
  });
}

function _attachAssistantActions(msgDiv, getContent, opts = {}) {
  if (msgDiv?.dataset?.messageActions === 'errors-only') return;
  _attachBubbleActions(msgDiv, getContent, {
    archive: opts.archive !== false,
  });
}

let _messageSelectionState = null; // { cid, selected:Set<string> }

async function _selectedMessagePayloads() {
  const state = _messageSelectionState;
  if (!state || state.cid !== currentCid) return null;
  const mounted = new Map(Array.from(document.querySelectorAll('#chat-history .chat-message[data-msg-id]'),
    row => [row.dataset.msgId, row]));
  const payloads = [];
  for (const id of Array.from(state.selected)) {
    if (state !== _messageSelectionState || state.cid !== currentCid) return null;
    let row = mounted.get(id);
    const message = state.records?.get(id) || row?._historyLegacyMessage;
    if (!row) {
      if (!message) throw new Error('Selected message unavailable');
      row = document.createElement('div');
      row.className = `chat-message ${message.role === 'user' ? 'user' : 'assistant'}`;
      Object.assign(row.dataset, { msgId: id, ts: String(_msTs(message.time)),
        fromActor: message._from || '', attachments: JSON.stringify(message.attachments || []),
        references: JSON.stringify(message.references || []), produced: JSON.stringify(message.produced || []) });
      let html = _messageDisplayProjection(message).contentHtml;
      if (typeof typesetMathHtml === 'function') html = await typesetMathHtml(html);
      if (message.artifacts?.length) html += message.artifacts.map(artifact =>
        `<div class="chat-artifact-host">${escapeHtml(artifact.title || t('artifact.title'))}</div>`).join('');
      row.innerHTML = `<span class="chat-msg-from">${escapeHtml(_groupActorLabel(message._from) || message._from_label || t('chat.from_agent_unknown'))}</span><div class="chat-bubble">${html}</div>`;
    }
    payloads.push({ ts: Number(row.dataset.ts || 0), reference: _messageReferencePayload(row) });
    // Release the temporary body and let input/paint run between batches.
    if (payloads.length % 10 === 0) await new Promise(resolve => setTimeout(resolve, 0));
  }
  if (state !== _messageSelectionState || state.cid !== currentCid) return null;
  return payloads.sort((a, b) => a.ts - b.ts);
}

async function _prepareSelectedMessagePayloads() {
  const state = _messageSelectionState;
  if (!state || state.cid !== currentCid || state.preparing || state.loadingAll) return null;
  state.preparing = true;
  _updateMessageSelectionToolbar();
  try {
    return await _selectedMessagePayloads();
  } catch (_) {
    if (state === _messageSelectionState && state.cid === currentCid) {
      uiToast(t('chat.message_prepare_failed'), { variant: 'error' });
    }
    return null;
  } finally {
    state.preparing = false;
    if (state === _messageSelectionState) _updateMessageSelectionToolbar();
  }
}

function _messageReferencePayload(msgDiv) {
  if (!msgDiv) return null;
  const msgId = msgDiv.dataset.msgId || '';
  const text = _textFromBubbleWithout(
    msgDiv,
    '.chat-reference-bundle, .chat-todo-card-list, .chat-msg-produced, .chat-msg-produced-media, .chat-msg-attachments, .stream-process, .chat-input-form, .region-question-links, .chat-artifacts, iframe',
  );
  if (!msgId || !text) return null;
  const fromActor = msgDiv.dataset.fromActor || msgDiv.dataset.from || (msgDiv.classList.contains('user') ? 'user' : '');
  let produced = [];
  let attachments = [];
  let references = [];
  try {
    const parsed = JSON.parse(msgDiv.dataset.produced || '[]');
    if (Array.isArray(parsed)) produced = parsed;
  } catch (_) {}
  try {
    const parsed = JSON.parse(msgDiv.dataset.attachments || '[]');
    if (Array.isArray(parsed)) attachments = parsed.map((item) => (
      typeof item === 'string' ? { name: item } : item
    )).filter((item) => item?.name);
  } catch (_) {}
  try {
    const parsed = JSON.parse(msgDiv.dataset.references || '[]');
    if (Array.isArray(parsed)) references = parsed.slice(0, 20);
  } catch (_) {}
  return {
    sourceCid: currentCid,
    sourceTitle: _conversationTitleForCid(currentCid),
    msgId,
    fromActor,
    fromName: _quotedMessageAuthor(msgDiv, fromActor),
    ts: msgDiv.dataset.ts || '',
    text: [text, window.ChatTodoQuote?.quotedText(msgDiv)].filter(Boolean).join('\n\n'),
    attachments,
    references,
    referenceCount: references.length,
    produced,
  };
}

function _stageRegionQuestionReply(row, message, cid) {
  if (cid !== currentCid || !row.isConnected || !message.id) return;
  const quote = _messageReferencePayload(row) || {
    sourceCid: cid, msgId: message.id, fromActor: message.from, text: t('chat.task_status_waiting_input'),
  };
  const quotes = _getQuotes(cid).map(({ regionReplyTo, ...reference }) => reference)
    .filter(reference => _quoteIdentity(reference) !== _quoteIdentity(quote));
  _quotesByCid.set(cid, quotes);
  _addQuote(cid, { ...quote, regionReplyTo: message.id });
  document.getElementById('chat-input')?.focus();
}

function _closeReferenceTargetPicker() {
  document.getElementById('chat-reference-target-overlay')?.remove();
}

async function _transferSelectedReferences(targetCid, payloads, opts = {}) {
  if (!targetCid || !payloads.length) return;
  for (const payload of payloads) _addQuote(targetCid, payload);
  _closeReferenceTargetPicker();
  _exitMessageSelection();
  if (opts.conversation) {
    _cacheCreatedConversation(opts.conversation);
    renderConversationList();
  }
  setView('conversation', targetCid, opts.fresh ? { skipLoad: true } : undefined);
  _renderQuotePreview();
  document.getElementById('chat-input')?.focus();
}

function _referenceTargetProject(projectId) {
  if (!projectId || !Array.isArray(_projectsCache)) return null;
  return _projectsCache.find((project) => project && project.project_id === projectId) || null;
}

function _referenceTargetProjectName(projectId) {
  return _referenceTargetProject(projectId)?.name || t('chat.reference_area_project');
}

function _referenceTargetAreaLabel(conversation) {
  const projectId = conversation?.project_id || '';
  if (!projectId) return t('chat.reference_scope_global');
  return _referenceTargetProjectName(projectId);
}

function _referenceTargetActivity(conversation) {
  return String(conversation?.last_active_at || conversation?.updated_at || conversation?.created_at || '');
}

function _referenceTargetSubtitle(conversation) {
  const area = _referenceTargetAreaLabel(conversation);
  const activeMs = Date.parse(_referenceTargetActivity(conversation));
  const when = typeof _homeRelativeTime === 'function' ? _homeRelativeTime(activeMs) : '';
  return when ? `${area} · ${when}` : area;
}

const _REFERENCE_TARGET_PAGE_SIZE = 12;

function _referenceNewTaskDraftCid(projectId = '') {
  return projectId ? `projchat-${projectId}` : DRAFT_CID;
}

function _stageReferencesForNewTask(payloads, projectId = '') {
  if (!Array.isArray(payloads) || !payloads.length) return;
  const draftCid = _referenceNewTaskDraftCid(projectId);
  for (const payload of payloads) _addQuote(draftCid, payload);
  _closeReferenceTargetPicker();
  _exitMessageSelection();
  if (projectId) {
    setView('project', projectId);
    _renderQuotePreview(draftCid);
    document.getElementById('project-chat-input')?.focus();
    return;
  }
  setView('new-chat');
  _renderQuotePreview(DRAFT_CID);
  document.getElementById('new-chat-input')?.focus();
}

async function _loadReferenceTargetConversations() {
  try {
    const res = await apiFetch('/api/conversations/list');
    const data = await res.json();
    if (!data?.ok || !Array.isArray(data.conversations)) {
      throw new Error(data?.error || t('chat.load_failed', { msg: t('chat.unknown_error') }));
    }
    return data.conversations;
  } catch (err) {
    _convLog.warn('reference target full list failed', { error: err?.message || String(err) });
    return Array.isArray(conversations) ? conversations.slice() : [];
  }
}

async function _openReferenceTargetPicker(payloads, options = {}) {
  if (!Array.isArray(payloads) || !payloads.length) return;
  const loads = [_loadReferenceTargetConversations()];
  if (typeof loadProjects === 'function') loads.push(loadProjects());
  const [targetConversations] = await Promise.all(loads);
  _closeReferenceTargetPicker();
  const projects = (Array.isArray(_projectsCache) ? _projectsCache : [])
    .filter((project) => project && project.project_id);
  const candidates = (Array.isArray(targetConversations) ? targetConversations : [])
    .filter((conv) => conv && conv.conversation_id)
    .sort((a, b) => _referenceTargetActivity(b).localeCompare(_referenceTargetActivity(a)));
  // Scope: 'all' conversations, 'global' (no project), or one project.
  const picker = { scope: 'all', projectId: '', limit: _REFERENCE_TARGET_PAGE_SIZE };
  const rowHtml = (attrs, title, subtitle, badge = '') => `<button type="button" class="chat-reference-target-item" ${attrs} title="${escapeHtml(title)}">
      <span class="chat-reference-target-main">
        <strong>${escapeHtml(title)}</strong>
        <small>${escapeHtml(subtitle)}</small>
      </span>
      ${badge}
      <span class="chat-reference-row-arrow" aria-hidden="true">›</span>
    </button>`;
  const scopeButton = (scope, label, projectId = '') => `<button type="button" class="chat-reference-scope" data-reference-scope="${scope}" data-project-id="${escapeHtml(projectId)}" title="${escapeHtml(label)}" aria-pressed="false"><span>${escapeHtml(label)}</span></button>`;
  const overlay = document.createElement('div');
  overlay.id = 'chat-reference-target-overlay';
  overlay.className = 'modal-overlay open chat-reference-target-overlay';
  overlay.innerHTML = `<div class="modal-standard chat-reference-target-modal" role="dialog" aria-modal="true" aria-labelledby="chat-reference-target-title" aria-describedby="chat-reference-target-footer">
    <div class="modal-header chat-reference-target-header">
      <h2 class="modal-title" id="chat-reference-target-title">${escapeHtml(options.title || t('chat.reference_target_title', { count: payloads.length }))}</h2>
      <button data-action-tooltip type="button" class="modal-close-btn chat-reference-target-close" aria-label="${escapeHtml(t('common.close'))}">${_uiIconHtml('x', 'modal-close-icon') || '×'}</button>
    </div>
    <div class="modal-body chat-reference-target-body">
      <nav class="chat-reference-scopes" aria-label="${escapeHtml(t('chat.reference_scope_label'))}">
        ${scopeButton('all', t('chat.reference_scope_all'))}
        ${scopeButton('global', t('chat.reference_scope_global'))}
        ${projects.length ? `<p class="chat-reference-scope-label">${escapeHtml(t('sidebar.projects'))}</p>
        <div class="chat-reference-project-scopes">${projects.map((project) => scopeButton('project', project.name || t('chat.reference_area_project'), project.project_id)).join('')}</div>` : ''}
      </nav>
      <section class="chat-reference-browse" data-reference-browse aria-labelledby="chat-reference-existing-title">
        <button type="button" class="chat-reference-new-task" data-new-task="1">
          <span class="chat-reference-leading-plus" aria-hidden="true">${_uiIconHtml('plus')}</span>
          <span class="chat-reference-new-task-label"></span>
          <span class="chat-reference-row-arrow" aria-hidden="true">›</span>
        </button>
        <label class="chat-reference-target-search-wrap">
          <span class="chat-reference-target-search-icon" aria-hidden="true">${_uiIconHtml('search')}</span>
          <input type="search" class="chat-reference-target-search" />
        </label>
        <div class="chat-reference-existing-head">
          <h3 id="chat-reference-existing-title"></h3>
          <span data-reference-list-hint aria-live="polite"></span>
        </div>
        <div class="chat-reference-target-list" data-reference-list></div>
      </section>
      <section class="chat-reference-create" data-reference-create aria-labelledby="chat-reference-create-title" hidden>
        <button type="button" class="chat-reference-create-back" data-reference-create-back>‹ ${escapeHtml(t('chat.reference_create_back'))}</button>
        <h3 id="chat-reference-create-title">${escapeHtml(t('chat.reference_create_title'))}</h3>
        <p>${escapeHtml(t('chat.reference_create_desc'))}</p>
        <div class="chat-reference-target-list">
          ${rowHtml('data-create-project-id=""', t('chat.reference_scope_global'), t('chat.reference_create_global_desc'))}
          ${projects.map((project) => rowHtml(`data-create-project-id="${escapeHtml(project.project_id)}"`, project.name || t('chat.reference_area_project'), t('chat.reference_create_project_desc'))).join('')}
        </div>
      </section>
    </div>
    <div class="chat-reference-target-footer" id="chat-reference-target-footer">${escapeHtml(t('chat.reference_target_footer'))}</div>
  </div>`;
  document.body.appendChild(overlay);
  const browse = overlay.querySelector('[data-reference-browse]');
  const create = overlay.querySelector('[data-reference-create]');
  const list = overlay.querySelector('[data-reference-list]');
  const search = overlay.querySelector('.chat-reference-target-search');
  const hint = overlay.querySelector('[data-reference-list-hint]');
  const newTask = overlay.querySelector('[data-new-task]');
  const inScope = (conv) => {
    if (picker.scope === 'global') return !conv.project_id;
    if (picker.scope === 'project') return conv.project_id === picker.projectId;
    return true;
  };
  const render = () => {
    const needle = String(search.value || '').trim().toLowerCase();
    const matches = candidates.filter((conv) => inScope(conv)
      && (!needle || String(conv.title || '').toLowerCase().includes(needle)));
    const scopeName = picker.scope === 'global' ? t('chat.reference_scope_global')
      : picker.scope === 'project' ? _referenceTargetProjectName(picker.projectId)
        : t('chat.reference_scope_all');
    const placeholder = picker.scope === 'all'
      ? t('chat.reference_search_all') : t('chat.reference_search_in', { name: scopeName });
    search.placeholder = placeholder;
    search.setAttribute('aria-label', placeholder);
    overlay.querySelector('#chat-reference-existing-title').textContent = scopeName;
    overlay.querySelector('.chat-reference-new-task-label').textContent = picker.scope === 'all'
      ? t('chat.reference_new_task')
      : picker.scope === 'global' ? t('chat.reference_new_in_global')
        : t('chat.reference_new_in_project', { name: scopeName });
    hint.textContent = t(needle ? 'chat.reference_count_found' : 'chat.reference_count_all', { count: matches.length });
    const shown = matches.slice(0, picker.limit);
    const remaining = matches.length - shown.length;
    list.innerHTML = `${shown.map((conv) => rowHtml(
      `data-target-cid="${escapeHtml(conv.conversation_id)}"`,
      conv.title || t('chat.untitled'),
      _referenceTargetSubtitle(conv),
      options.markCurrentTask !== false && conv.conversation_id === currentCid ? `<span class="chat-reference-current-task">${escapeHtml(t('chat.reference_current_task'))}</span>` : '',
    )).join('')}
      ${shown.length ? '' : `<div class="chat-reference-target-empty"><strong>${escapeHtml(t(needle ? 'chat.reference_no_match' : 'chat.reference_scope_empty'))}</strong>${escapeHtml(t(needle ? 'chat.reference_no_match_hint' : 'chat.reference_scope_empty_hint'))}</div>`}
      ${remaining > 0 ? `<button type="button" class="chat-reference-load-more" data-reference-load-more>${escapeHtml(t('chat.reference_load_more', { count: remaining }))}</button>` : ''}`;
    overlay.querySelectorAll('[data-reference-scope]').forEach((button) => {
      const active = button.dataset.referenceScope === picker.scope
        && (picker.scope !== 'project' || button.dataset.projectId === picker.projectId);
      button.setAttribute('aria-pressed', String(active));
    });
  };
  const showBrowse = () => {
    create.hidden = true;
    browse.hidden = false;
  };
  overlay.querySelector('.chat-reference-scopes').addEventListener('click', (event) => {
    const button = event.target.closest('[data-reference-scope]');
    if (!button) return;
    picker.scope = button.dataset.referenceScope;
    picker.projectId = button.dataset.projectId || '';
    picker.limit = _REFERENCE_TARGET_PAGE_SIZE;
    search.value = '';
    showBrowse();
    render();
    list.scrollTop = 0;
  });
  list.addEventListener('click', (event) => {
    const target = event.target.closest('[data-target-cid]');
    if (target) {
      _transferSelectedReferences(target.dataset.targetCid, payloads);
      return;
    }
    if (!event.target.closest('[data-reference-load-more]')) return;
    const firstNew = picker.limit;
    picker.limit += _REFERENCE_TARGET_PAGE_SIZE;
    render();
    list.querySelectorAll('[data-target-cid]')[firstNew]?.focus();
  });
  newTask.addEventListener('click', () => {
    if (picker.scope === 'project') return _stageReferencesForNewTask(payloads, picker.projectId);
    if (picker.scope === 'global') return _stageReferencesForNewTask(payloads, '');
    browse.hidden = true;
    create.hidden = false;
    overlay.querySelector('[data-reference-create-back]').focus();
  });
  overlay.querySelector('[data-reference-create-back]').addEventListener('click', () => {
    showBrowse();
    newTask.focus();
  });
  create.addEventListener('click', (event) => {
    const target = event.target.closest('[data-create-project-id]');
    if (target) _stageReferencesForNewTask(payloads, target.dataset.createProjectId);
  });
  overlay.querySelector('.chat-reference-target-close')?.addEventListener('click', _closeReferenceTargetPicker);
  overlay.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') _closeReferenceTargetPicker();
  });
  search.addEventListener('input', () => {
    picker.limit = _REFERENCE_TARGET_PAGE_SIZE;
    render();
    list.scrollTop = 0;
  });
  render();
  search.focus();
}

function _updateMessageSelectionToolbar() {
  const bar = document.getElementById('chat-message-selection-bar');
  if (!bar || !_messageSelectionState) return;
  const count = _messageSelectionState.selected.size;
  const countEl = bar.querySelector('[data-selection-count]');
  if (countEl) countEl.textContent = _messageSelectionState.preparing
    ? t('chat.loading') : t('chat.message_selected_count', { count });
  const selectAll = bar.querySelector('[data-selection-all]');
  if (selectAll) {
    selectAll.textContent = _messageSelectionState.loadingAll ? t('chat.loading')
      : t(_allMessagesSelected() ? 'chat.message_deselect_all' : 'chat.message_select_all');
    selectAll.disabled = !!_messageSelectionState.loadingAll || !!_messageSelectionState.preparing;
  }
  bar.querySelectorAll('[data-requires-selection]').forEach((btn) => {
    btn.disabled = count === 0 || !!_messageSelectionState.loadingAll || !!_messageSelectionState.preparing;
  });
}

window.addEventListener('i18n-change', _updateMessageSelectionToolbar);

function _allMessagesSelected() {
  const state = _messageSelectionState;
  return !state?.historyAtSelection && !!state?.records?.size && state.records.size === state.selected.size
    && Array.from(state.records.keys()).every(id => state.selected.has(id));
}

async function _toggleAllMessageSelection() {
  const state = _messageSelectionState;
  if (!state || state.cid !== currentCid || state.loadingAll || state.preparing) return;
  if (_allMessagesSelected()) {
    state.selected.clear();
    _syncMessageSelectionUi();
    return;
  }
  state.loadingAll = true;
  _updateMessageSelectionToolbar();
  try {
    const pages = [];
    const visited = new Set();
    let cursor = null;
    do {
      const res = await apiFetch(_historyRequestUrl(state.cid, cursor, 100));
      const data = await res.json();
      if (state !== _messageSelectionState || state.cid !== currentCid) return;
      if (!data?.ok) throw new Error('History selection load failed');
      pages.push(Array.isArray(data.history) ? data.history : []);
      cursor = _historyNextCursor(data.next_cursor);
      if (cursor !== null && visited.has(cursor)) throw new Error('History cursor did not advance');
      visited.add(cursor);
    } while (cursor !== null);
    const records = _collapseSupersededInterruptionRecords(_mergeNativeSegmentRecords(
      pages.reverse().flat().filter(_isVisibleGroupHistoryRecord), state.cid, { rebuild: true },
    )).map(_groupMsgToLegacy);
    // Commit atomically: failed/cancelled reads leave the prior selection intact.
    state.records = new Map(records.filter(message => message._msg_id).map(message => [String(message._msg_id), message]));
    state.selected = new Set(state.records.keys());
  } catch (_) {
    if (state === _messageSelectionState && state.cid === currentCid) uiToast(t('chat.message_select_all_failed'), { variant: 'error' });
  } finally {
    state.loadingAll = false;
    if (state === _messageSelectionState) _syncMessageSelectionUi();
  }
}

function _toggleMessageSelection(msg) {
  const id = msg?.dataset?.msgId || '';
  if (!id || !_messageSelectionState || _messageSelectionState.cid !== currentCid || _messageSelectionState.preparing) return;
  if (_messageSelectionState.selected.has(id)) _messageSelectionState.selected.delete(id);
  else _messageSelectionState.selected.add(id);
  _syncMessageSelectionUi();
}

function _messageBubbleSelectionClick(event, msg) {
  if (!_messageSelectionState || !msg?.classList?.contains('is-message-selectable')) return;
  if (event.target?.closest?.('a, button, input, textarea, select, label, summary, iframe, video, audio, [role="button"], [contenteditable="true"]')) return;
  const selection = typeof window.getSelection === 'function' ? window.getSelection() : null;
  if (selection && !selection.isCollapsed) return;
  _toggleMessageSelection(msg);
}

function _syncMessageSelectionUi() {
  const active = !!_messageSelectionState && _messageSelectionState.cid === currentCid;
  const pane = document.querySelector('#panel-conversation .chat-main-pane');
  pane?.classList.toggle('is-message-selecting', active);
  const messages = document.querySelectorAll('#chat-history .chat-message[data-msg-id]');
  messages.forEach((msg) => {
    msg.classList.toggle('is-message-selectable', active);
    const bubble = msg.querySelector(':scope > .chat-bubble');
    if (bubble && bubble.dataset.selectionClickBound !== '1') {
      bubble.dataset.selectionClickBound = '1';
      bubble.addEventListener('click', (event) => _messageBubbleSelectionClick(event, msg));
    }
    let check = msg.querySelector(':scope > .chat-message-select-check');
    if (active && !check) {
      check = document.createElement('button');
      check.type = 'button';
      check.className = 'chat-message-select-check';
      check.innerHTML = _uiIconHtml('check', 'chat-message-select-icon');
      check.setAttribute('data-action-tooltip', '');
      check.setAttribute('data-i18n-aria-label', 'chat.message_select');
      check.setAttribute('aria-label', t('chat.message_select'));
      check.addEventListener('click', (event) => {
        event.stopPropagation();
        _toggleMessageSelection(msg);
      });
      msg.prepend(check);
    }
    if (!active && check) check.remove();
    const selected = active && _messageSelectionState.selected.has(msg.dataset.msgId || '');
    msg.classList.toggle('is-message-selected', selected);
    if (check) check.setAttribute('aria-pressed', selected ? 'true' : 'false');
  });

  let bar = document.getElementById('chat-message-selection-bar');
  if (!active) {
    bar?.remove();
    return;
  }
  if (!bar && pane) {
    bar = document.createElement('div');
    bar.id = 'chat-message-selection-bar';
    bar.className = 'chat-message-selection-bar';
    bar.innerHTML = `<button type="button" class="btn btn-sm" data-selection-cancel data-i18n="common.cancel">${escapeHtml(t('common.cancel'))}</button>
      <button type="button" class="btn btn-sm" data-selection-all></button>
      <span class="chat-message-selection-count" data-selection-count></span>
      <span class="chat-message-selection-spacer"></span>
      <button type="button" class="btn btn-sm" data-selection-reference data-requires-selection>${escapeHtml(t('chat.reference_to'))}</button>`;
    const wrapper = pane.querySelector('.chat-input-wrapper');
    wrapper.insertBefore(bar, wrapper.querySelector('.chat-input-area'));
    bar.querySelector('[data-selection-cancel]').addEventListener('click', _exitMessageSelection);
    bar.querySelector('[data-selection-all]').addEventListener('click', _toggleAllMessageSelection);
    bar.querySelector('[data-selection-reference]').addEventListener('click', async () => {
      const payloads = await _prepareSelectedMessagePayloads();
      if (payloads) _openReferenceTargetPicker(payloads.map(payload => payload.reference).filter(Boolean));
    });
  }
  _updateMessageSelectionToolbar();
}

function _enterMessageSelection(msgDiv) {
  const msgId = msgDiv?.dataset?.msgId || '';
  if (!currentCid || !msgId) return;
  _messageSelectionState = { cid: currentCid, selected: new Set([msgId]) };
  _syncMessageSelectionUi();
}

function _exitMessageSelection() {
  _messageSelectionState = null;
  _syncMessageSelectionUi();
}

// Copy works immediately for optimistic user bubbles. Quote/select require a
// persisted message id because cross-task references and deletion are
// resolved server-side from that stable locator. The bus echo stamps the id
// moments later and `_syncRenderedGroupMessageIdentity` enables both buttons.
function _syncBubbleReferenceActionState(msgDiv) {
  if (!msgDiv?.querySelector) return;
  const hasPersistedId = !!msgDiv.dataset.msgId;
  msgDiv.querySelectorAll('.bubble-quote-btn, .bubble-select-btn').forEach((button) => {
    button.disabled = !hasPersistedId;
  });
}

// Attach small action buttons below the bubble. Kept outside the bubble so
// they never overlap content. `getContent` is a callback so it can return the
// latest text after streaming completes.
function _attachBubbleActions(msgDiv, getContent, opts = {}) {
  const includeArchive = opts.archive !== false;
  const includeRetry = opts.retry === true;
  const compact = opts.compact === true;
  const mode = compact
    ? 'failure-only'
    : includeRetry
    ? (includeArchive ? 'assistant-retry' : 'failed')
    : (includeArchive ? 'assistant' : 'user');
  // Functional controls live in the dedicated `.chat-msg-actions` row below
  // the bubble. Content/resource chips stay inside `.chat-bubble`. Lazily
  // create the action row if a streaming placeholder did not allocate one.
  let actionsRow = msgDiv.querySelector('[data-role="msg-actions"]');
  if (!actionsRow) {
    actionsRow = document.createElement('div');
    actionsRow.className = 'chat-msg-actions';
    actionsRow.dataset.role = 'msg-actions';
    msgDiv.appendChild(actionsRow);
  }
  const existingActions = actionsRow.querySelector('.chat-bubble-actions');
  if (existingActions) {
    if (existingActions.dataset.mode === mode) {
      _syncBubbleReferenceActionState(msgDiv);
      return;
    }
    existingActions.remove();
  }
  const actions = document.createElement('span');
  actions.className = 'chat-bubble-actions';
  actions.dataset.mode = mode;
  if (compact) {
    actions.innerHTML = '<span class="chat-bubble-direct-actions"></span>';
    const directActions = actions.querySelector('.chat-bubble-direct-actions');
    if (includeRetry) _attachBubbleRetryBtn(directActions, msgDiv);
    actionsRow.appendChild(actions);
    return;
  }
  const quoteButton = `<button type="button" class="bubble-action-btn bubble-quote-btn" data-i18n="chat.quote_btn" data-i18n-title="chat.quote_btn_title" title="${escapeHtml(t('chat.quote_btn_title'))}">${escapeHtml(t('chat.quote_btn'))}</button>`;
  const secondaryActions = `<button type="button" class="bubble-action-btn bubble-copy-btn" data-i18n="chat.copy_btn" data-i18n-title="chat.copy_btn_title" title="${escapeHtml(t('chat.copy_btn_title'))}">${escapeHtml(t('chat.copy_btn'))}</button>
    <button type="button" class="bubble-action-btn bubble-select-btn" data-i18n="chat.message_select" data-i18n-title="chat.message_select_title" title="${escapeHtml(t('chat.message_select_title'))}">${escapeHtml(t('chat.message_select'))}</button>
    ${includeArchive ? `<button type="button" class="bubble-action-btn bubble-archive-btn" data-i18n="chat.archive_btn" data-i18n-title="chat.archive_btn_title" title="${escapeHtml(t('chat.archive_btn_title'))}">${escapeHtml(t('chat.archive_btn'))}</button>` : ''}`;
  actions.innerHTML = `
    <span class="chat-bubble-direct-actions">${quoteButton}</span>
    ${secondaryActions}
  `;
  const directActions = actions.querySelector('.chat-bubble-direct-actions');
  const btn = actions.querySelector('.bubble-archive-btn');
  const copyBtn = actions.querySelector('.bubble-copy-btn');
  const quoteBtn = actions.querySelector('.bubble-quote-btn');
  const selectBtn = actions.querySelector('.bubble-select-btn');
  if (includeRetry) _attachBubbleRetryBtn(directActions, msgDiv);
  quoteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (quoteBtn.disabled) return;
    const text = typeof getContent === 'function' ? (getContent() || '') : '';
    if (!text.trim()) return;
    const fromActor = msgDiv.dataset.fromActor || (msgDiv.classList.contains('user') ? 'user' : '');
    const msgId = msgDiv.dataset.msgId || '';
    let produced = [];
    let attachments = [];
    let references = [];
    try {
      const raw = msgDiv.dataset.produced || '';
      if (raw) produced = JSON.parse(raw);
      if (!Array.isArray(produced)) produced = [];
    } catch (_) { produced = []; }
    try {
      const parsed = JSON.parse(msgDiv.dataset.attachments || '[]');
      if (Array.isArray(parsed)) attachments = parsed.map((item) => (
        typeof item === 'string' ? { name: item } : item
      )).filter((item) => item?.name);
    } catch (_) { attachments = []; }
    try {
      const parsed = JSON.parse(msgDiv.dataset.references || '[]');
      if (Array.isArray(parsed)) references = parsed.slice(0, 20);
    } catch (_) { references = []; }
    const fromName = _quotedMessageAuthor(msgDiv, fromActor);
    const added = _addQuote(currentCid, {
      sourceCid: currentCid,
      sourceTitle: _conversationTitleForCid(currentCid),
      fromActor,
      fromName,
      msgId,
      ts: msgDiv.dataset.ts || '',
      text: [text, window.ChatTodoQuote?.quotedText(msgDiv)].filter(Boolean).join('\n\n'),
      attachments,
      references,
      referenceCount: references.length,
      produced,
    });
    const input = document.getElementById('chat-input');
    if (input) { input.focus(); }
    void added;
  });
  selectBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (selectBtn.disabled) return;
    _enterMessageSelection(msgDiv);
  });
  copyBtn?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const text = typeof getContent === 'function' ? (getContent() || '') : '';
    if (!text.trim() || copyBtn.disabled) return;
    copyBtn.disabled = true;
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.dataset.i18n = 'chat.copy_done';
      copyBtn.textContent = t('chat.copy_done');
    } catch (err) {
      copyBtn.dataset.i18n = 'chat.copy_failed';
      copyBtn.textContent = t('chat.copy_failed');
    }
    setTimeout(() => {
      copyBtn.dataset.i18n = 'chat.copy_btn';
      copyBtn.textContent = t('chat.copy_btn');
      copyBtn.disabled = false;
    }, 1500);
  });
  if (!btn) {
    actionsRow.appendChild(actions);
    _syncBubbleReferenceActionState(msgDiv);
    return;
  }
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const text = typeof getContent === 'function' ? (getContent() || '') : '';
    if (!text.trim() || btn.disabled) return;
    const archiveCid = currentCid;
    const archiveUserId = currentUserId;
    if (typeof pickKbLocation !== 'function' || typeof deriveKbArchiveName !== 'function') {
      const loader = typeof loadRendererFeature === 'function'
        ? loadRendererFeature
        : window.loadRendererFeature;
      if (typeof loader !== 'function') return;
      try {
        await loader('kb-picker');
      } catch (err) {
        _convLog.warn('KB picker load failed', { error: err?.message || String(err) });
        return;
      }
    }
    const projectId = _projectIdForConversation(archiveCid);
    const targetScope = projectId ? { type: 'project', projectId } : { type: 'global' };
    const pick = await pickKbLocation({
      defaultName: deriveKbArchiveName(text),
      scope: targetScope,
    });
    if (!pick || archiveUserId !== currentUserId) return;
    btn.disabled = true;
    const payload = {
      cid: archiveCid,
      expectedUserId: archiveUserId,
      targetScope,
      targetPath: pick.path,
      content: text,
    };
    let showResult = false;
    try {
      let data = await window.orkas.invoke('library.writeText', payload);
      if (archiveUserId !== currentUserId) return;
      if (data.collision) {
        const { editRevision } = data.collision;
        const choices = [{ id: 'keep_both', label: t('chat.archive_keep_both') }];
        if (editRevision) choices.unshift({ id: 'replace', label: t('chat.archive_replace'), style: 'danger' });
        const chosen = await uiChoice({
          message: t('chat.archive_name_exists', { name: pick.path.split('/').pop() }),
          choices,
          errorMessage: t('chat.archive_failed'),
          onChoice: async (archiveAction) => {
            if (archiveUserId !== currentUserId) return t('chat.archive_failed');
            data = await window.orkas.invoke('library.writeText', { ...payload, archiveAction, editRevision });
            if (data.ok) return;
            return t(data.error === 'file_edit_conflict' ? 'contexts.save_conflict' : 'chat.archive_failed');
          },
        });
        if (!chosen || archiveUserId !== currentUserId) return;
      }

      if (!data.ok) throw new Error('Library archive failed');
      showResult = true;
      btn.dataset.i18n = 'chat.archive_done';
      btn.textContent = t('chat.archive_done');
      if (typeof uiToast === 'function') {
        uiToast(t('chat.archive_saved_named', { name: data.path.split('/').pop() }), { variant: 'success' });
      }
      if (data.scope === 'global' && currentView === 'contexts' && typeof loadContexts === 'function') {
        loadContexts();
      }
      if (data.scope === 'project' && data.projectId && currentView === 'project' && typeof loadProjectDetail === 'function') {
        loadProjectDetail(data.projectId).catch(() => {});
      }
    } catch {
      if (archiveUserId !== currentUserId) return;
      showResult = true;
      btn.dataset.i18n = 'chat.archive_failed';
      btn.textContent = t('chat.archive_failed');
      const message = t('chat.archive_failed');
      if (typeof uiToast === 'function') uiToast(message, { variant: 'error' });
      else await uiAlert(message);
    } finally {
      if (showResult) {
        setTimeout(() => {
          btn.dataset.i18n = 'chat.archive_btn';
          btn.textContent = t('chat.archive_btn');
          btn.disabled = false;
        }, 2000);
      } else {
        btn.disabled = false;
      }
    }
  });
  actionsRow.appendChild(actions);
  _syncBubbleReferenceActionState(msgDiv);
}

function _attachBubbleArchiveBtn(msgDiv, getContent) {
  _attachAssistantActions(msgDiv, getContent, { archive: true });
}

function _findUserMessageForRetry(msgDiv) {
  let cur = msgDiv ? msgDiv.previousElementSibling : null;
  while (cur) {
    if (cur.classList && cur.classList.contains('chat-message') && cur.classList.contains('user')) {
      return cur;
    }
    cur = cur.previousElementSibling;
  }
  return null;
}

function _retryPayloadFromUserMessage(userMsgEl) {
  if (!userMsgEl) return null;
  const content = String(userMsgEl.dataset.retryContent || '').trim()
    || String(userMsgEl.querySelector('.markdown-body')?.textContent || '').trim();
  if (!content) return null;
  let attachments = [];
  try {
    const raw = userMsgEl.dataset.retryAttachments || '';
    if (raw) attachments = JSON.parse(raw);
    if (!Array.isArray(attachments)) attachments = [];
  } catch (_) { attachments = []; }
  const attachmentCid = String(userMsgEl.dataset.retryAttachmentCid || '').trim();
  const modelText = String(userMsgEl.dataset.retryModelText || '').trim();
  const extra = {
    ...(attachments.length ? { attachments } : {}),
    ...(attachmentCid ? { attachment_cid: attachmentCid } : {}),
    ...(modelText ? { model_text: modelText } : {}),
  };
  return { content, extra: Object.keys(extra).length ? extra : undefined };
}

async function _retryFailedAssistantMessage(msgDiv) {
  if (!msgDiv || !currentCid) return;
  const cid = currentCid;
  const uid = currentUserId;
  const failedMessageId = String(msgDiv.dataset.msgId || '').trim();
  if (!failedMessageId) {
    await uiAlert(t('chat.retry_no_source'));
    return;
  }
  // Keep Retry as a repeatable queue action. The first click opens the
  // conversation stream; later clicks see that pending stream and use the
  // backend task queue. Disabling or repainting this button until the first
  // turn finishes made a queued retry look like already-running work and
  // prevented the user from deliberately queuing another attempt.
  let notice;
  try {
    const result = await sendInConversation(cid, t('chat.retry_user_message'), { retry_message_id: failedMessageId }, {
      source_view: 'conversation',
    });
    notice = result?.retryFailure;
  } catch (_) {
    notice = { unconfirmed: true };
  }
  // A retry admission failure belongs to the button that initiated it.
  if (notice && currentCid === cid && currentUserId === uid) {
    uiToast(notice.unavailable || t(notice.unconfirmed ? 'chat.send_unconfirmed' : 'chat.send_not_delivered'), {
      variant: notice.unconfirmed ? 'warning' : 'error',
    });
  }
}

// Re-entrancy gate for handleNewChatSubmit. The Enter-key path (state.js) calls
// the function directly — it never checks the send button's disabled state — and
// the composer text is deliberately NOT cleared until conversation-create
// succeeds (so a failure keeps the user's text for retry). Without this flag, a
// held Enter (key auto-repeat) or a fast double-press during the create round
// trip re-runs the whole submit with the same text: two conversations, two paid
// model runs. The attachment send lock also covers the earlier asynchronous
// snapshot, while this flag preserves the conversation-create gate.
let _newChatSubmitting = false;

async function handleNewChatSubmit() {
  if (_newChatSubmitting || _chatAttachIsSending(DRAFT_CID)) return;
  const input = document.getElementById('new-chat-input');
  const submittedDraft = composerSnapshot(input);
  const navigationEpoch = _composerNavigationEpoch;
  const recipientSnapshot = _recipientSnapshotForSend('new-chat');
  const raw = submittedDraft.text().trim();
  const quotes = _getQuotes(DRAFT_CID).slice();
  if (_composerSendIsEmpty(raw, 'new-chat', quotes, _chatAttachList(DRAFT_CID))) return;
  const requestText = raw || (window.ChatTodoQuote?.defaultPrompt(quotes) || t('chat.reference_default_prompt'));
  let draftItems = _chatAttachList(DRAFT_CID);
  const pendingUseSelections = (typeof getChatUseSelections === 'function')
    ? getChatUseSelections('new-chat')
    : [];
  const unresolvedQuickStart = _unresolvedQuickStartPlaceholder(input);
  const unresolvedOss = typeof unresolvedOssTemplatePlaceholder === 'function'
    ? unresolvedOssTemplatePlaceholder(input)
    : '';
  if (unresolvedQuickStart || unresolvedOss) {
    await uiAlert(t(unresolvedQuickStart ? 'new_chat.quick.task_required' : 'oss.task_required'));
    return;
  }
  if (!ensureModelConfigured()) {
    return;
  }
  const releaseAttachmentSend = _chatAttachTryBeginSend(DRAFT_CID);
  if (!releaseAttachmentSend) {
    await uiAlert(t('chat.attach_still_uploading'));
    return;
  }
  try {
    const attachmentSnapshot = await _chatAttachSnapshotForSend(DRAFT_CID, { requireServerMatch: true });
    if (!attachmentSnapshot.ok) {
      releaseAttachmentSend();

      await uiAlert(t('chat.attach_sync_failed'));
      return;
    }
    draftItems = attachmentSnapshot.items;

    const quoteSelection = _quoteSendSelection(quotes);
    const references = quoteSelection.references;
    const todoCards = window.ChatTodoQuote?.cards(quoteSelection.sent) || [];
    // Keep resource selections in the composer until attachment adoption has
    // completed. A failed preflight must leave the whole request retryable.
    const useSelections = pendingUseSelections;
    // Snapshot the new-chat recipient *now* so a stray view-change between
    // here and conv-create doesn't reset it before we can transfer.
    _pendingNewChatRecipient = _normaliseRecipientSnapshot(recipientSnapshot) || { ..._COMMANDER };
    // Keep the title seed separate from transport content. The body carries
    // routing mentions (panel-inserted or typed) and `content` may gain an
    // injected leading `@Agent`, while task titles describe only the user's
    // request.
    const titleSeed = _titleSeedWithoutRoutingMentions(raw, 'new-chat');
    const titleText = (typeof transformChatUseTokens === 'function')
      ? transformChatUseTokens(titleSeed)
      : titleSeed;
    const content = applyRecipientPrefix(transformWithChatUse(requestText), 'new-chat', {
      recipientSnapshot,
    });
    const commanderDisplay = _commanderMentionDisplayForSend(transformWithChatUse(requestText), recipientSnapshot, 'new-chat');
    const draftNames = draftItems.filter((a) => a.status !== 'error').map((a) => a.name);
    _convLog.info('new chat submit', {
      content_length: content.length,
      use: useSelections.map((sel) => sel.kind),
      attachments: draftNames.length,
    });
    const newBtn = document.getElementById('new-chat-send-btn');
    if (newBtn) newBtn.disabled = true;
    // Hold the re-entrancy gate while conversation creation is in flight. The
    // input is intentionally preserved until creation succeeds, so button state
    // alone does not protect Enter-key auto-repeat.
    _newChatSubmitting = true;
    let convId;
    let createdConversation = null;
    try {
      const res = await apiFetch('/api/conversations/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'normal' }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || t('chat.create_conv_failed'));
      const conv = data.conversation;
      convId = conv.conversation_id;
      // Optimistic title from the user-visible text (without recipient routing).
      // Use the shared `_autoTitle` so this matches backend `autoTitle` —
      // otherwise the optimistic + backend-refreshed titles disagree and
      // the sidebar entry flips on the next loadConversations.
      if (titleText) conv.title = _autoTitle(titleText);
      // Backend `createConversation` returns `created_at`/`updated_at` but
      // NOT the derived `last_active_at` (that lives only in `listConversations`'
      // output). Set it explicitly so `timeBucket` puts the brand-new row in
      // the 'today' bucket instead of falling through to 'older'.
      conv.last_active_at = new Date().toISOString();
      createdConversation = conv;
    } catch (e) {
      _convLog.warn('new chat conversation creation failed', {
        error: e && e.message ? e.message : String(e || ''),
      });

      await uiAlert(t('chat.create_conv_failed_with_reason', { reason: e.message || e }));
      if (newBtn) newBtn.disabled = false;
      _newChatSubmitting = false; // text kept in the input — allow a retry submit
      releaseAttachmentSend();
      return;
    }

    // Adopt local `main_chat/` draft files into `<convId>/` on disk.
    // Preprocessing caches (`.<name>.extracted.NNN.md`) move with their source
    // when present — nothing to re-run.
    let attachments = [];
    let adoptionError = '';
    if (draftNames.length) try {
      const res = await apiFetch('/api/conversations/attachments/adopt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from_cid: DRAFT_CID, to_cid: convId }),
      });
      const data = await res.json();
      if (!data.ok) {
        adoptionError = String(data.error || 'attachment_adopt_failed');
      } else {
        const adoptedItems = (Array.isArray(data.items) ? data.items : [])
          .filter((item) => item && item.sourceName && item.targetName);
        const adoptedSources = new Set(adoptedItems.map((item) => String(item.sourceName)));
        if (draftNames.some((name) => !adoptedSources.has(String(name)))) {
          adoptionError = 'attachment_adopt_incomplete';
        } else {
          attachments = _chatAttachOrderItems(adoptedItems.filter(item => draftNames.includes(item.sourceName)), draftNames, 'sourceName')
            .map((item) => String(item.targetName));
        }
      }
    } catch (err) {
      adoptionError = String(err && err.message ? err.message : err || 'attachment_adopt_failed');
    }
    if (adoptionError) {
      try {
        const cleanup = await window.orkas.invoke('conversations.discardEmpty', { cid: convId });
        if (!cleanup || !cleanup.discarded) {
          _convLog.warn('discard empty conversation rejected', {
            error_code: 'discard_empty_rejected',
          });
        }
      } catch (_) {
        _convLog.warn('discard empty conversation failed', {
          error_code: 'discard_empty_failed',
        });
      }

      await uiAlert(t('chat.attach_sync_failed'));
      if (newBtn) newBtn.disabled = false;
      _newChatSubmitting = false;
      releaseAttachmentSend();
      return;
    }
    if (createdConversation) {
      _cacheCreatedConversation(createdConversation, createdConversation.title);
      renderConversationList();
    }
    if (typeof consumeChatUseSelections === 'function') consumeChatUseSelections('new-chat');
    // Adoption succeeded, so the draft chip pool can now be consumed.
    _chatAttachClear(DRAFT_CID);
    _chatAttachClear(convId);
    releaseAttachmentSend();
    _consumeSubmittedQuotes(DRAFT_CID, quotes);
    if (quoteSelection.unsent.length) _carryQuotesToTask(convId, quoteSelection.unsent);

    const ownsDraft = submittedDraft.matches();
    const openCreated = ownsDraft && navigationEpoch === _composerNavigationEpoch;
    if (ownsDraft) {
      composerDiscardStoredDraft(input, 'new-chat', submittedDraft);
      composerSetText(input, '');
      _draftHadRecipient.delete('new-chat');
    }
    _newChatSubmitting = false;
    _transferNewChatRecipientTo(convId);
    if (openCreated) {
      // Save the previous task before reusing its visible editor.
      if (currentCid) _flushDraftSave(currentCid);
      composerBindOwner('chat-input', convId);
      composerSetText('chat-input', '');
      setView('conversation', convId, { skipLoad: true });
      _renderRecipientChip('conversation');
    }
    if (newBtn) newBtn.disabled = false;
    const extra = {
      title_text: titleText,
      ...commanderDisplay,
      ...(attachments.length ? { attachments } : {}),
      ...(useSelections.length ? { use_selections: useSelections } : {}),
      ...(references.length ? { references } : {}),
      ...(todoCards.length ? { todo_cards: todoCards } : {}),
    };
    // Attachments were adopted into the new conversation, so the snapshot carries
    // the adopted names — the draft-cid originals no longer exist.
    if (typeof _rememberSentComposerSnapshot === 'function') {
      _rememberSentComposerSnapshot(convId, {
        text: requestText,
        recipient: recipientSnapshot,
        references: quoteSelection.sent,
        unsent: quoteSelection.unsent,
        attachments: attachments.map((name) => ({ name })),
      });
    }
    // Finish composer preparation in finally before waiting for the model reply.
    return sendInConversation(convId, content, Object.keys(extra).length ? extra : undefined, {
      restoreComposerOnFailure: true,
      ...(quoteSelection.unsent.length ? { onAccepted: () => _showUnsentQuotesNotice(quoteSelection) } : {}),
      source_view: 'new_chat',
      content_length: requestText.length,
    });
  } finally {
    releaseAttachmentSend();
    _newChatSubmitting = false;
    const btn = document.getElementById('new-chat-send-btn');
    if (btn) btn.disabled = false;
  }
}

// Edit framing stays out of the authored draft and visible message. Reuse the
// existing model_text transport only when the source is part of this send, so
// later turns and ordinary tasks do not repeat the opening instruction.
function _appEditingSource(cid) {
  const conversation = typeof conversations !== 'undefined' && Array.isArray(conversations)
    ? conversations.find(item => item && item.conversation_id === cid) : null;
  return conversation?.assistance?.kind === 'app_editing' ? conversation.assistance : null;
}
function _appEditSendContext(cid, content, attachments) {
  const source = _appEditingSource(cid);
  if (!source || !attachments.includes(source.sourceFileName)) return {};
  // Model-only context uses English independently of the UI language.
  const prefix = `Modify the interactive app "${source.title}". Source: attached "${source.sourceFileName}":`;
  return { model_text: `${prefix}\n${content}` };
}

async function handleChatSubmit() {
  // A repeated submit shares the in-flight send, not an attachment upload.
  if (_chatAttachIsSending(currentCid)) return;
  if (typeof _isQueueItemEditing === 'function' && _isQueueItemEditing(currentCid)) {
    await _finishQueueItemEdit(currentCid);
    return;
  }
  if (pendingConvs.get(currentCid)?.confirmingSend) return;
  const input = document.getElementById('chat-input');
  const submittedDraft = composerSnapshot(input);
  const authoredText = submittedDraft.text();
  const raw = authoredText.trim();
  if (!currentCid) return;
  // References and attachments carry content; routing mentions alone do not.
  if (_composerSendIsEmpty(raw, 'conversation', _getQuotes(currentCid), _chatAttachList(currentCid))) return;
  const cid = currentCid;
  const queuedSubmissionKey = _queuedComposerSendKey(cid);
  const recipientChoice = _queuedComposerRecipientChoices.get(queuedSubmissionKey);
  const quotes = _getQuotes(cid).slice();
  const regionReply = quotes.find(quote => quote.sourceCid === cid && quote.regionReplyTo === quote.msgId);
  if (regionReply && !raw) { input.focus(); return; }
  const regionReplyOptions = regionReply ? { region_reply_to: regionReply.msgId } : {};
  const requestText = raw || (window.ChatTodoQuote?.defaultPrompt(quotes) || t('chat.reference_default_prompt'));
  const useSelections = (typeof getChatUseSelections === 'function')
    ? getChatUseSelections('conversation')
    : [];
  let attachList = _chatAttachList(cid);
  let attachments = attachList.filter((a) => a.status !== 'error').map((a) => a.name);
  _convLog.info('chat submit', { cid, length: raw.length, use: useSelections.map((sel) => sel.kind), attachments: attachments.length });
  const unresolvedQuickStart = _unresolvedQuickStartPlaceholder(input);
  if (unresolvedQuickStart) {
    await uiAlert(t('new_chat.quick.task_required'));
    return;
  }
  if (!ensureModelConfigured()) {
    return;
  }
  const releaseAttachmentSend = _chatAttachTryBeginSend(cid);
  if (!releaseAttachmentSend) {
    await uiAlert(t('chat.attach_still_uploading'));
    return;
  }
  try {
    // The shared composer can change tasks during either preflight await.
    // Resolve its routing context while it still belongs to this submission.
    const recipientSnapshot = _recipientSnapshotForSend('conversation');
    const commanderDisplay = _commanderMentionDisplayForSend(requestText, recipientSnapshot);
    const shotSubject = window.VideoCanvas?.subjectOf(cid);
    const addressed = _applyRecipientPrefixWithSnapshot(requestText, recipientSnapshot);
    const content = transformWithChatUse([addressed, shotSubject].filter(Boolean).join('\n'));
    const clearShotSelection = () => {
      if (shotSubject && window.VideoCanvas?.subjectOf(cid) === shotSubject) window.VideoCanvas.clearSubject(cid);
    };
    const runRecipient = recipientSnapshot.defaultRecipient || recipientSnapshot;
    const agentRunOptions = runRecipient.kind === 'agent' && runRecipient.id
      ? { agent_id: runRecipient.id } : {};

    const clearSubmittedComposer = () => {
      const ownsVisibleDraft = currentCid === cid && submittedDraft.matches({ allowRestored: true });
      if (ownsVisibleDraft) {
        composerSetText(input, '');
        _draftHadRecipient.delete('conversation');
        autoGrow(input, 200);
      }
      // Navigation saves the old draft under cid; never clear a newer draft
      // authored in this same composer while the send was waiting.
      if (ownsVisibleDraft) _clearDraft(cid);
      else if (typeof _discardSubmittedDraft === 'function') _discardSubmittedDraft(cid, submittedDraft);
    };
    const attachmentSnapshot = await _chatAttachSnapshotForSend(cid);
    if (releaseAttachmentSend.cancelled) return;
    if (!attachmentSnapshot.ok) {
      releaseAttachmentSend();

      await uiAlert(t('chat.attach_sync_failed'));
      return;
    }
    attachList = attachmentSnapshot.items;
    attachments = attachmentSnapshot.names;

    const quoteSelection = _quoteSendSelection(quotes);
    const references = quoteSelection.references;
    const todoCards = window.ChatTodoQuote?.cards(quoteSelection.sent) || [];
    const editContext = _appEditSendContext(cid, content, attachments);
    _convLog.info('chat submit', { cid, length: raw.length, use: useSelections.map((sel) => sel.kind), attachments: attachments.length });

    // Queue absorption (task-board plan P2 UI half): a busy conversation no
    // longer parks new messages in the renderer-local queue — they go straight
    // to the backend, where the scheduler queues them as visible, cancellable
    // board tasks. The LOCAL queue survives only to drain legacy rows already
    // stored (order preserved: while any remain, new sends line up behind
    // them). A newly queued task can still be folded into the active turn with
    // its task-board row's explicit "Send now" action.
    const pendingFloorSync = _floorSyncByCid.get(cid);
    if (pendingFloorSync) {
      await Promise.race([pendingFloorSync, new Promise((r) => setTimeout(r, 1500))]);
    }
    if (releaseAttachmentSend.cancelled) return;
    _takeRecipientSnapshotForSend('conversation', recipientSnapshot, cid);
    const queuedPayload = {
      content,
      ...regionReplyOptions,
      ...commanderDisplay,
      ...editContext,
      ...(attachments.length ? { attachments } : {}),
      ...(useSelections.length ? { use_selections: useSelections } : {}),
      ...(references.length ? { references } : {}),
      ...(todoCards.length ? { todo_cards: todoCards } : {}),
    };
    const unconfirmed = _unconfirmedQueuedComposerSends.get(queuedSubmissionKey);
    const busy = isConvPending(cid);
    // Automatic floor changes leave retries alone. A manual reset of the
    // inherited recipient counts as a new choice even when the text matches.
    const draft = busy || unconfirmed ? JSON.stringify([authoredText, attachments, useSelections, quotes]) : '';
    const retry = unconfirmed?.draft === draft && unconfirmed.recipientChoice === recipientChoice ? unconfirmed : null;
    if (unconfirmed && !retry) _unconfirmedQueuedComposerSends.delete(queuedSubmissionKey);
    if (busy || retry) {
      if (!retry && useSelections.length && typeof chatUseMessagePartsFromText === 'function') {
        const parts = chatUseMessagePartsFromText(requestText);
        if (parts) queuedPayload.queue_parts = parts;
      }
      // Admission is independent of the live turn and the board's Send now action.
      const submission = retry || { draft, recipientChoice, payload: queuedPayload, clientMsgId: _newClientMsgId(), startedAt: Date.now() };
      const restoreSource = { client_msg_id: submission.clientMsgId };
      if (!retry && typeof _rememberComposerStopSource === 'function') {
        _rememberComposerStopSource(cid, restoreSource, {
          text: requestText, recipient: recipientSnapshot, references: quoteSelection.sent, unsent: quoteSelection.unsent,
          attachments: attachList.filter(attachment => attachment.status !== 'error'),
        });
      }
      releaseAttachmentSend.dispatched = true;
      const receipt = await _admitQueuedComposerSend(cid, submission, !!retry);
      if (receipt.status === 'unconfirmed') {
        _unconfirmedQueuedComposerSends.set(queuedSubmissionKey, submission);
        _convLog.warn('busy direct send unconfirmed', { failure_stage: 'receipt' });
        releaseAttachmentSend();
        uiToast(t('chat.send_unconfirmed'));
        return;
      }
      _unconfirmedQueuedComposerSends.delete(queuedSubmissionKey);
      if (receipt.status === 'rejected') {
        if (typeof _forgetComposerStopSource === 'function') _forgetComposerStopSource(cid, restoreSource);
        _convLog.warn('busy direct send failed', { failure_stage: 'response' });
        releaseAttachmentSend();
        await uiAlert(receipt.error ? t('chat.send_failed', { msg: receipt.error }) : t('chat.send_not_delivered'));
        return;
      }
      // The previous turn can settle before this send reaches the host. Re-arm
      // observers and restore any already-persisted message without painting an
      // optimistic message for work that's still queued.
      try {
        if (receipt.message && receipt.message.persisted !== false
            && cid === currentCid
            && typeof _renderOrClaimPersistedUserMessage === 'function') {
          _renderOrClaimPersistedUserMessage(cid, receipt.message);
        }
        if (typeof _observeConversationRunFromPlanAction === 'function') {
          _observeConversationRunFromPlanAction(cid, { attachExisting: true, allowWithController: true });
        }
        if (window.TaskBoard && typeof window.TaskBoard.resync === 'function') window.TaskBoard.resync(cid);
        if (typeof _startRuntimeActorRecovery === 'function') _startRuntimeActorRecovery(cid);
        if (typeof startPolling === 'function') startPolling(cid);
      } catch (_) {
        _convLog.warn('post-send visibility repair failed', { failure_stage: 'visibility_repair' });
      }
      clearShotSelection();
      clearSubmittedComposer();
      _consumeSubmittedQuotes(cid, quoteSelection.sent);
      if (attachments.length) _chatAttachClear(cid);
      releaseAttachmentSend();
      _showUnsentQuotesNotice(quoteSelection);
      return;
    }

    // Keep the authored composer state (raw text with inline use tokens, chips)
    // so stopping this turn can hand the message back for a quick edit.
    if (typeof _rememberSentComposerSnapshot === 'function') {
      _rememberSentComposerSnapshot(cid, {
        text: requestText,
        recipient: recipientSnapshot,
        references: quoteSelection.sent,
        unsent: quoteSelection.unsent,
        attachments: attachList.filter((attachment) => attachment.status !== 'error'),
      });
    }
    clearSubmittedComposer();
    // Persist remaining references after clearing the accepted text, so a quote
    // added during preflight also survives reload.
    _consumeSubmittedQuotes(cid, quoteSelection.sent);
    // Clear chip area immediately — the server will return with the final
    // attachment state tied to the user message record. If the send fails or
    // is aborted, the files remain on disk but the user can re-attach via the
    // "+" button (listAttachments shows what's still there).
    if (attachments.length) _chatAttachClear(cid);
    releaseAttachmentSend();
    const extra = {
      ...regionReplyOptions,
      ...(attachments.length ? { attachments } : {}),
      ...(useSelections.length ? { use_selections: useSelections } : {}),
      ...(references.length ? { references } : {}),
      ...(todoCards.length ? { todo_cards: todoCards } : {}),
      ...commanderDisplay,
      ...editContext,
    };
    const send = sendInConversation(cid, content, Object.keys(extra).length ? extra : undefined, {
      restoreComposerOnFailure: true,
      ...(shotSubject || quoteSelection.unsent.length ? { onAccepted: () => {
        clearShotSelection();
        _showUnsentQuotesNotice(quoteSelection);
      } } : {}),
      source_view: 'conversation',
      background: cid !== currentCid,
      ...agentRunOptions,
      content_length: requestText.length,
    });
    return send;
  } finally {
    releaseAttachmentSend();
    if (!_unconfirmedQueuedComposerSends.has(queuedSubmissionKey) && !_chatAttachIsSending(cid)) {
      _queuedComposerRecipientChoices.delete(queuedSubmissionKey);
    }
  }
}

// One transient controller per conversation send. Multi-cid support comes
// from keying this map on cid — user can send in A, navigate to B, and
// trigger a second send in B; each send owns its own controller with its
// own AbortController. Entries are dropped on done via the hooks below.
const _convChatCtrls = new Map();  // cid → controller

const _unconfirmedConversationSends = new Map(); // client message id → visible status and observed receipt
const _unconfirmedQueuedComposerSends = new Map(); // account and task → submission awaiting confirmation
const _queuedComposerRecipientChoices = new Map(); // account and task → latest explicit text-preserving choice during send/recovery

function _queuedComposerSendKey(cid) {
  return JSON.stringify([typeof currentUserId === 'string' ? currentUserId : '', cid]);
}

async function _admitQueuedComposerSend(cid, submission, isRetry) {
  const { payload, clientMsgId, startedAt } = submission;
  if (isRetry) {
    const receipt = await _confirmConversationSend(cid, clientMsgId);
    if (receipt.status !== 'unconfirmed') return receipt;
  }
  try {
    const response = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload, client_msg_id: clientMsgId,
        ...(isRetry ? { retry_submission_started_at: startedAt } : {}),
      }),
    });
    const result = await response.json();
    if (result?.ok === true) return { status: 'accepted', message: result.msg };
    if (result?.admission_rejected === true) {
      return { status: 'rejected', error: result.error, rejection_code: result.rejection_code };
    }
    if (result?.send_receipt === 'unconfirmed') return { status: 'unconfirmed' };
  } catch (_) {
    // Losing the response says nothing about whether the scheduler accepted it.
  }
  return _confirmConversationSend(cid, clientMsgId);
}


function _clearUnconfirmedConversationSend(cid, message) {
  const entry = message?.from === 'user' && _unconfirmedConversationSends.get(message.client_msg_id);
  if (!entry || entry.cid !== cid) return;
  entry.observed = true;
  entry.row.remove();
  _unconfirmedConversationSends.delete(message.client_msg_id);
}

async function _confirmConversationSend(cid, clientMsgId) {
  const url = `${_historyRequestUrl(cid)}&receipt_client_msg_id=${encodeURIComponent(clientMsgId)}`;
  let timer;
  let expired = false;
  const lookup = async () => {
    for (let attempt = 0; attempt < 2 && !expired; attempt++) {
      try {
        const response = await apiFetch(url);
        const data = await response.json();
        if (!data?.ok) break;
        const message = data.history?.find((item) => item?.from === 'user' && item.client_msg_id === clientMsgId);
        if (message || data.send_receipt === 'accepted') return { status: 'accepted', message };
        if (data.send_receipt === 'rejected') return { status: 'rejected', rejection_code: data.rejection_code };
      } catch (_) { break; }
      if (attempt === 0 && !expired) await new Promise((resolve) => setTimeout(resolve, 350));
    }
    return { status: 'unconfirmed' };
  };
  try {
    return await Promise.race([
      lookup(),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          resolve({ status: 'unconfirmed' });
        }, 1800);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function _showConversationSendStatus(row, key) {
  const body = row?.querySelector('[data-role="final"]');
  if (!body) return;
  delete row.dataset.identityPending;
  row.style.display = '';
  _hideThinking(row);
  const process = row.querySelector('[data-role="process-container"]');
  if (process) process.hidden = true;
  row.dataset.activityDone = '1';
  body.style.display = '';
  body.style.color = key === 'chat.send_unconfirmed' ? 'var(--text-2)' : 'var(--danger)';
  body.setAttribute('role', 'status');
  body.setAttribute('data-i18n', key);
  body.textContent = t(key);
}

function _observerShouldDeferCleanup(cid, allowWithController) {
  return !!allowWithController && _convChatCtrls.has(cid);
}

function _taskTerminalHandlePresentation(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (typeof _syncFailedFromTaskTerminal === 'function') {
    _syncFailedFromTaskTerminal(payload);
  }
  if (typeof _handleTaskTerminalUnread === 'function') {
    _handleTaskTerminalUnread(payload);
  }
}

function _conversationMediaHandleMaterialized(payload) {
  const ownerUid = String(payload?.user_id || '');
  const cid = String(payload?.conversation_id || '');
  if (!ownerUid || ownerUid !== String(currentUserId || '')) return;
  if (!cid || cid !== String(currentCid || '')) return;
  if (typeof _applyMaterializedMarkdownMedia !== 'function') return;
  _applyMaterializedMarkdownMedia(payload, document);
}

function _notifyAgentRunFinished(agentId) {
  const id = String(agentId || '');
  if (!id || typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent('orkas-agent-run-finished', {
      detail: { agent_id: id },
    }));
  } catch (_) {}
}

function _makeConvChatController(cid, options = {}) {
  // Captured into the hooks below so we can compare identity before deleting
  // — see onDone for why.
  let self = null;
  let activePairId = '';
  let restoreRetryStatus;
  // A queued turn can start after its owner tab has been left. Keep the
  // controller and stream lifecycle fully alive, but render its optimistic
  // nodes off-screen. If the user opens the conversation while it is running,
  // loadConversationHistory re-attaches pendingConvs.loadingEl and hydrates the
  // persisted user message into the real history container.
  const backgroundHistory = options.background === true
    ? document.createElement('div')
    : null;
  const ctrl = createChatController({
    historyEl: backgroundHistory || 'chat-history',
    inputEl: backgroundHistory ? null : 'chat-input',
    sendBtnEl: backgroundHistory ? null : 'chat-send-btn',
    getCurrentId: () => cid,
    // `getCurrentId` is intentionally fixed to the controller's request
    // target so its abort/queue lifecycle survives navigation. Rendering has
    // a different owner: only the task currently mounted in the conversation
    // panel may receive its live process events.
    isRenderTargetActive: (id) => currentView === 'conversation' && currentCid === id,
    historyEndpoint: (id) => _historyRequestUrl(id),
    streamEndpoint: (id) => `/api/conversations/${id}/send/stream`,
    features: {
      archive: true,
      scrollPin: true,
      bindInput: false,   // main chat owns its input wiring (queue-aware)
      actorIdentity: true,
      // The task board is the sole surface while a user task is queued. The
      // bus `message` event paints the bubble only after admission; drawing it
      // optimistically here made cancellable queued work look already sent.
      optimisticUserBubble: false,
    },
    hooks: {
      onRequestDispatched: options.onRequestDispatched,
      ...(options.restoreComposerOnFailure ? {
        async confirmSend(msgEl, id, clientMsgId) {
          const state = pendingConvs.get(id);
          if (state?.controller !== self || _convChatCtrls.get(id) !== self) return 'unconfirmed';
          state.confirmingSend = true;
          _updateConvSendUI(id);
          let row = msgEl;
          if (msgEl.dataset.fromActor || msgEl.dataset.msgId) {
            if (msgEl.parentElement) row = _createStreamingAssistantMessage(msgEl.parentElement);
            else row = null;
          } else {
            // The recovery stream may still receive actor events while this
            // request is being checked. Keep this status out of its live row.
            state.loadingEl = null;
          }
          const entry = row ? { cid: id, row, observed: false } : null;
          if (entry) {
            _showConversationSendStatus(row, 'chat.send_unconfirmed');
            _unconfirmedConversationSends.set(clientMsgId, entry);
            if (_unconfirmedConversationSends.size > 32) {
              const oldest = _unconfirmedConversationSends.keys().next().value;
              _unconfirmedConversationSends.get(oldest)?.row.remove();
              _unconfirmedConversationSends.delete(oldest);
            }
          }
          const receipt = await _confirmConversationSend(id, clientMsgId);
          if (entry?.observed) receipt.status = 'accepted';
          if (receipt.status === 'unconfirmed') return receipt.status;
          _unconfirmedConversationSends.delete(clientMsgId);
          if (receipt.status === 'rejected') {
            _showConversationSendStatus(row, 'chat.send_not_delivered');
            return receipt.status;
          }
          row?.remove();
          if (typeof options.onAccepted === 'function') options.onAccepted();
          if (receipt.message?.id && !receipt.message.deleted_at && _isVisibleGroupHistoryRecord(receipt.message)) {
            _renderOrClaimPersistedUserMessage(id, receipt.message, { autoScroll: false });
          }
          return receipt.status;
        },
      } : {}),
      onStreamEvent(event) {
        if (event.type !== 'send_accepted') return;
        const state = pendingConvs.get(cid);
        if (state && state.controller === self && _convChatCtrls.get(cid) === self) {
          if (typeof event.run_id === 'string') state.acceptedRunId = event.run_id;
          restoreRetryStatus = null;
        }
        if (typeof options.onAccepted === 'function') options.onAccepted();
      },
      onUserAppended(userMsgEl, content, id) {
        // Remember the pair so server timestamp reconciliation can keep the
        // user bubble above its own live placeholder even if the persisted
        // user timestamp lands a few milliseconds later than the placeholder.
        activePairId = `send-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        userMsgEl.dataset.convPair = activePairId;
        try { window.ConversationTurnNav?.appendLiveTurn?.(id, userMsgEl, content); } catch (_) {}
      },
      onAssistantStart(msgEl, id) {
        window.WebAssist?.beginTaskTurn?.(id);
        if (options.retryMessageId) restoreRetryStatus = _beginConvRetry(id, options.retryMessageId);
        else {
          _failedConvs.delete(id);
          _settledConvTurns.delete(id);
        }
        // New send → drop any stale per-actor placeholders left over from a
        // previous turn in this same conv. Their DOM is finalized (or
        // detached on conv switch); leaving them in `_groupPlaceholders`
        // would cause `_ensureActorPlaceholder` to return a finalized
        // bubble and write fresh deltas into the wrong row.
        for (const k of Array.from(_groupPlaceholders.keys())) {
          if (k.startsWith(`${id}|`)) _groupPlaceholders.delete(k);
        }
        // Bridge the controller's abort into the existing pendingConvs
        // state shape so legacy code (abortConvStream, sidebar badge,
        // polling recovery) keeps working untouched.
        pendingConvs.set(id, {
          loadingEl: msgEl,
          needsIndicator: false,
          startedAtMs: Date.now(),
          // Keep the controller that owns this exact send. Looking it up by
          // cid at abort time can target a newer queued send after the map is
          // replaced by its controller.
          controller: self,
          aborted: false,
        });
        if (typeof options.onStarted === 'function') {
          try { options.onStarted(); } catch (_) {}
        }
        if (activePairId) msgEl.dataset.convPair = activePairId;
        _lastGroupWorkEventAt.set(id, Date.now());
        _updateConvSendUI(id);
        _updateConvSidebarBadge(id, true);
        // Keep a recovery observer beside the primary `conversations.sendStream`.
        // The primary owns append-semantics process events; the observer keeps
        // idempotent terminal/state delivery alive if the primary renderer path
        // disconnects. Attach at send time so neither path depends on first
        // observing `state_changed` before it can recover the turn.
        _observeConversationRunFromPlanAction(id, {
          attachExisting: true,
          allowWithController: true,
        });
        startPolling(id);
        _startRuntimeActorRecovery(id);
      },
      onAbort(msgEl, id) {
        const state = pendingConvs.get(id);
        if (state) state.aborted = true;
        // `onDone` is the single owner of task settlement.
      },
      onDone(msgEl, id, result = {}) {
        // Restore a rejected send before settlement clears its snapshot.
        const needsRestore = result.sendStatus === 'not_dispatched' || result.sendStatus === 'rejected';
        if (_convChatCtrls.get(id) === self && options.restoreComposerOnFailure && needsRestore && !result.aborted
            && typeof _restoreSentComposerSnapshot === 'function') _restoreSentComposerSnapshot(id);
        // Final cleanup is owned by the controller that still represents this
        // conversation's active send. We must NOT release the pin again after
        // `_finishStreamingMsg` returns: a follow-up turn may already have
        // appended its user bubble and scheduled its own scroll pin.
        // A stale controller must never settle or clear a newer send for the
        // same conversation. Reuse the existing controller identity instead
        // of introducing another run token.
        if (_convChatCtrls.get(id) === self) {
          restoreRetryStatus?.();
          if (
            result
            && result.errored
            && !result.aborted
            && !result.retryFailure
            && !_hasAuthoritativeCleanSettlement(id)
          ) {
            _setConvTurnSettlement(id, 'failed', {
              source: 'transport',
              finishedAtMs: 0,
            });
          }
          _finishStreamingMsg(id);
          // `_finishStreamingMsg` can synchronously start the next queued
          // controller. Delete only if the map still belongs to this send.
          if (_convChatCtrls.get(id) === self) _convChatCtrls.delete(id);
          if (result.recoveredReceipt && !_convChatCtrls.has(id)) {
            try {
              _observeConversationRunFromPlanAction(id, { attachExisting: true });
            } catch (_) {
              _convLog.warn('post-send visibility repair failed', { failure_stage: 'visibility_repair' });
            }
          }
        }
        if (typeof options.onDone === 'function') {
          try { options.onDone(result); } catch (_) {}
        }
      },
    },
  });
  self = ctrl;
  return ctrl;
}

async function sendInConversation(cid, content, extra, options = {}) {
  if (!cid) return { started: false, aborted: false, errored: false, result: 'failure' };
  const sendOptions = options && typeof options === 'object' ? options : {};
  const agentId = String(sendOptions.agent_id || '');
  let doneResult = null;
  let taskStarted = false;
  let requestDispatched = false;
  let accepted = false;
  const notifyAccepted = () => {
    if (accepted) return;
    accepted = true;
    try { sendOptions.onAccepted?.(); } catch (_) {}
  };
  if (isConvPending(cid)) {
    // Busy conversation: hand the message straight to the bus — the scheduler
    // queues it as a visible, cancellable board task and the already-open
    // observer stream renders the bubble and the row. Same transport as the
    // composer's busy branch in handleChatSubmit; the renderer-local queue
    // is retired. No controller: queued input starts a new execution stream
    // after the current one ends, so it must keep an independent lifecycle.
    const isRetry = !!extra?.retry_message_id;
    const restoreRetryStatus = isRetry && !_hasAuthoritativeCleanSettlement(cid)
      ? _beginConvRetry(cid, extra.retry_message_id) : null;
    if (restoreRetryStatus) _updateConvSidebarBadge(cid, true);
    let retryRejection;
    try {
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content,
          ...(extra && typeof extra === 'object' ? extra : {}),
        }),
      });
      const data = await res.json();
      if (!data || data.ok === false || (isRetry && data.ok !== true)) {
        if (isRetry && res.status === 400 && data?.ok === false) retryRejection = data;
        throw new Error('Direct send missing acceptance');
      }
      notifyAccepted();
      // A busy-path send can race the previous turn's settlement: the backend
      // may have gone idle and closed the event streams a beat before the
      // POST landed, leaving this send's events (bubble, board row, reply)
      // with no subscriber — nothing visible happens and the user resends
      // (on-device 2026-08-27). Repair at the boundary: paint the user
      // message from the response when it already entered history (admitted
      // immediately), re-arm the observer for a live turn, refresh the board
      // rows from disk, and let recovery+polling reconcile a stale busy
      // flag. Best-effort — a repair failure must never fail the accepted
      // send itself.
      try {
        if (data.msg && data.msg.persisted !== false
            && cid === currentCid
            && typeof _renderOrClaimPersistedUserMessage === 'function') {
          _renderOrClaimPersistedUserMessage(cid, data.msg);
        }
        if (typeof _observeConversationRunFromPlanAction === 'function') {
          _observeConversationRunFromPlanAction(cid, { attachExisting: true, allowWithController: true });
        }
        if (window.TaskBoard && typeof window.TaskBoard.resync === 'function') window.TaskBoard.resync(cid);
        if (typeof _startRuntimeActorRecovery === 'function') _startRuntimeActorRecovery(cid);
        if (typeof startPolling === 'function') startPolling(cid);
      } catch (_) {
        _convLog.warn('post-send visibility repair failed', { failure_stage: 'visibility_repair' });
      }
      return { started: true, aborted: false, errored: false, result: 'success' };
    } catch (_) {
      if (restoreRetryStatus) {
        restoreRetryStatus();
        _updateConvSidebarBadge(cid, false);
      }
      _convLog.warn('busy direct send failed', { failure_stage: 'request' });
      if (sendOptions.restoreComposerOnFailure && typeof _restoreSentComposerSnapshot === 'function') _restoreSentComposerSnapshot(cid);
      return { started: false, aborted: false, errored: true, result: 'failure',
        ...(isRetry ? { retryFailure: {
          unconfirmed: !retryRejection || retryRejection.retry_unconfirmed === true,
          ...(retryRejection?.retry_unavailable === true ? { unavailable: retryRejection.error } : {}),
        } } : {}),
      };
    }
  }

  // Scroll-pin spacer is owned by the controller (features.scrollPin) —
  // appending it here would land *before* userMsg/asstMsg in DOM order,
  // padding the top instead of the bottom and defeating the pin.

  const ctrl = _makeConvChatController(cid, {
    background: sendOptions.background === true,
    retryMessageId: extra?.retry_message_id,
    onAccepted: notifyAccepted,
    onRequestDispatched(clientMsgId) {
      requestDispatched = true;
      if (sendOptions.restoreComposerOnFailure && typeof _rememberComposerStopSource === 'function') {
        _rememberComposerStopSource(cid, { client_msg_id: clientMsgId });
      }
    },
    restoreComposerOnFailure: sendOptions.restoreComposerOnFailure,
    onStarted() {
      taskStarted = true;
      if (typeof sendOptions.onStarted === 'function') {
        try { sendOptions.onStarted(); } catch (_) {}
      }
    },
    onDone(result = {}) {
      doneResult = result || {};
      if (typeof sendOptions.onDone === 'function') {
        try { sendOptions.onDone(doneResult); } catch (_) {}
      }
    },
  });
  _convChatCtrls.set(cid, ctrl);
  try {
    const controllerResult = await ctrl.send(content, extra);
    const terminal = doneResult || controllerResult || {
      started: false,
      aborted: false,
      errored: true,
      reason: 'unknown',
    };
    const started = terminal.started !== false && taskStarted && terminal.sendStatus !== 'not_dispatched';
    const aborted = !!terminal.aborted;
    const errored = !!terminal.errored || !started;
    const result = aborted ? 'cancelled'
      : terminal.sendStatus === 'unconfirmed' ? 'unconfirmed'
      : errored ? 'failure' : 'success';
    if (agentId) {
      _notifyAgentRunFinished(agentId);
    }
    if (sendOptions.restoreComposerOnFailure && !started && !terminal.sendStatus && errored && !aborted
        && _convChatCtrls.get(cid) === ctrl
        && typeof _restoreSentComposerSnapshot === 'function') {
      _restoreSentComposerSnapshot(cid);
    }
    // A send that never started leaves no turn to stop, so its composer
    // snapshot must not survive to be handed back on some later turn's stop.
    // The queued-return path above exits earlier and keeps the running turn's
    // snapshot intact.
    if (!started && _convChatCtrls.get(cid) === ctrl && typeof _clearSentComposerSnapshot === 'function') {
      _clearSentComposerSnapshot(cid);
    }
    if (!started && _convChatCtrls.get(cid) === ctrl) _convChatCtrls.delete(cid);
    return { ...terminal, started, aborted, errored, result };
  } catch (err) {
    if (agentId) {
      _notifyAgentRunFinished(agentId);
    }
    _convLog.warn('chat send request failed', {
      cid,
      error_type: err && typeof err.name === 'string' ? err.name : 'unknown',
    });
    if (_convChatCtrls.get(cid) === ctrl) {
      if (!requestDispatched && sendOptions.restoreComposerOnFailure
          && typeof _restoreSentComposerSnapshot === 'function') _restoreSentComposerSnapshot(cid);
      if (pendingConvs.get(cid)?.controller === ctrl) _finishStreamingMsg(cid);
      else if (typeof _clearSentComposerSnapshot === 'function') _clearSentComposerSnapshot(cid);
    }
    if (_convChatCtrls.get(cid) === ctrl) {
      if (!taskStarted) _clearSentComposerSnapshot(cid);
      _convChatCtrls.delete(cid);
    }
    throw err;
  }
}

async function sendInCurrentConversation(content, extra, options = {}) {
  const sendOptions = options && typeof options === 'object' ? { ...options } : {};
  if (!sendOptions.agent_id) {
    try {
      const recipient = getChatRecipient('conversation');
      if (recipient && recipient.kind === 'agent' && recipient.id) sendOptions.agent_id = recipient.id;
    } catch (_) {}
  }
  return sendInConversation(currentCid, content, extra, sendOptions);
}

function _removeEmptyStreamingPlaceholder(ph) {
  if (!ph || !ph.parentElement || ph.dataset.finalized === '1') return;
  const processBody = ph.querySelector('[data-role="process"]');
  const hasProcess = !!processBody && processBody.children.length > 0;
  const finalBody = ph.querySelector('[data-role="final"]');
  const hasFinal = !!finalBody && (finalBody.textContent || '').trim().length > 0;
  const hasAbortNote = !!ph.querySelector('.stream-aborted-note');
  if (hasProcess || hasFinal || hasAbortNote) return;
  for (const [key, val] of Array.from(_groupPlaceholders.entries())) {
    if (val === ph) _groupPlaceholders.delete(key);
  }
  ph.remove();
}

/** Drop this actor's live rows that carry nothing to read. Used when a runtime
 * snapshot says the actor is no longer working, so a "thinking" row it never
 * filled does not linger. Rows with content, persisted rows and intentionally
 * frozen silent trails are left alone. */
function _removeEmptyActorPlaceholder(cid, actorId) {
  if (!cid || !actorId) return;
  const container = document.getElementById('chat-history');
  if (!container) return;
  const nodes = container.querySelectorAll(
    `.chat-message[data-render-key][data-from-actor="${CSS.escape(String(actorId))}"]:not([data-msg-id])`,
  );
  for (const ph of Array.from(nodes)) {
    const key = ph.dataset.renderKey || '';
    _removeEmptyStreamingPlaceholder(ph);
    if (!ph.parentElement) _groupPlaceholders.delete(_phKey(cid, key));
  }
}

function _settleDanglingActorPlaceholders(cid, opts = {}) {
  if (!cid) return;
  const preserveProcess = opts.preserveProcess === true;
  // Stream-termination sweep. Normal turn ends are handled by identity: a
  // persisted record claims its own row, and `turn_silent` disposes of the rows
  // a silent turn left behind. What is left for this pass is the abnormal exit
  // — the stream died without a terminal event — where a live row would
  // otherwise stay "thinking" forever. Persisted rows (`data-msg-id`) and
  // intentionally frozen silent trails (`data-frozen-silent`) are never swept.
  //
  // The sweep removes rather than re-renders. Renderer and bus strip structural
  // blocks differently (the renderer respects markdown fences so protocol
  // examples survive; the bus strips unconditionally because the file was
  // actually written), so re-rendering a live buffer could surface block bodies
  // the persisted record does not contain. The persisted row carries the
  // canonical text either way.
  const container = document.getElementById('chat-history');
  if (!container) return;
  const orphans = container.querySelectorAll(
    '.chat-message[data-from-actor]:not([data-msg-id]):not([data-frozen-silent="1"])',
  );
  const preserved = new Set();
  for (const el of Array.from(orphans)) {
    const processBody = el.querySelector('[data-role="process"]');
    const hasProcess = !!processBody && processBody.children.length > 0;
    const finalBody = el.querySelector('[data-role="final"]');
    const hasFinalText = !!finalBody && (finalBody.textContent || '').trim().length > 0;
    // User abort closes the renderer stream before the main process has
    // finished unwinding and persisting the terminal message. Keep the live
    // bubble (and its map entry) during that gap so the later `message` event
    // can consume/finalize it in place. Empty queued-worker placeholders are
    // still removed immediately.
    if (preserveProcess && (hasProcess || hasFinalText)) {
      preserved.add(el);
      continue;
    }
    el.remove();
  }
  // Map cleanup (state hygiene). Retain only connected process-bearing
  // placeholders explicitly preserved above; everything else is stale after
  // stream termination.
  for (const [key, ph] of Array.from(_groupPlaceholders.entries())) {
    if (!key.startsWith(`${cid}|`)) continue;
    if (preserved.has(ph) && ph?.parentElement) continue;
    _groupPlaceholders.delete(key);
  }
  const purgedCount = orphans.length - preserved.size;
  if (purgedCount > 0) {
    _convLog.info('orphan placeholders purged', { cid, count: purgedCount, preserved: preserved.size });
  }
}

function _nowForStreamYield() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

function _makeStreamPaintYield(shouldPaint = () => _conversationWindowActive && document.visibilityState !== 'hidden') {
  let eventsSinceYield = 0;
  let lastYieldAt = _nowForStreamYield();
  return function maybeYieldToPaint() {
    // Background timers can be throttled for seconds. Waiting on them in the
    // reader creates an ever-growing SSE backlog even though main keeps running.
    if (!shouldPaint()) {
      eventsSinceYield = 0;
      lastYieldAt = _nowForStreamYield();
      return null;
    }
    eventsSinceYield += 1;
    const now = _nowForStreamYield();
    if (eventsSinceYield < 32 && now - lastYieldAt < 24) return null;
    eventsSinceYield = 0;
    lastYieldAt = now;
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish);
      setTimeout(finish, 16);
    });
  };
}

async function _recoverObservedConversationHistory(cid, signal) {
  if (!cid || cid !== currentCid || signal?.aborted) return false;
  try {
    const res = await apiFetch(_historyRequestUrl(cid), { signal });
    const data = await res.json();
    if (!res.ok || !data || data.ok === false || !Array.isArray(data.history)) return false;
    if (signal?.aborted || cid !== currentCid) return false;
    // A queued user message can be admitted after the initial history snapshot
    // and before this future-only observer subscribes. Recover its canonical
    // row as well as the reply; polling recovery below only renders assistants.
    // Reuse persisted identity claiming so later events cannot duplicate it.
    for (const message of data.history) {
      if (message?.id && message.from === 'user' && !message.deleted_at
          && _isVisibleGroupHistoryRecord(message)) {
        _renderOrClaimPersistedUserMessage(cid, message, { autoScroll: false });
      }
    }
    return await _recoverPolledVisibleMessages(cid, data.history);
  } catch (err) {
    if (err?.name !== 'AbortError' && !signal?.aborted) {
      _convLog.warn('plan recovery history reconcile failed', {
        failure_stage: 'history_reconcile',
      });
    }
    return false;
  }
}

function _observeConversationRunFromPlanAction(cid, opts = {}) {
  if (!cid) return null;
  const attachExisting = !!opts.attachExisting;
  let allowWithController = !!opts.allowWithController;
  if (_convChatCtrls.has(cid) && !allowWithController) return null;
  const reserved = _groupObserverReservations.get(cid);
  if (reserved) {
    // A recovery subscription can precede the next send. Reuse its transport,
    // but hand process ownership to the primary before that send subscribes.
    // A standalone observer in the controller map cannot pair with itself.
    const primary = _convChatCtrls.get(cid);
    if (allowWithController && primary && primary !== reserved) reserved.pairWithPrimary();
    return null;
  }
  if (!attachExisting && (pendingConvs.has(cid) || isGroupConversationBusy(cid))) return null;

  const controller = new AbortController();
  let msgEl = null;
  let sawActivity = attachExisting;
  let settled = false;
  let activated = false;
  // Pairing is one-way for this subscription. A paired observer must keep
  // ignoring append-semantics process events even after the primary controller
  // settles, because its IPC buffer can drain a few milliseconds later.
  let pairedWithPrimary = allowWithController && _convChatCtrls.has(cid);

  const ctrl = {
    pairWithPrimary: () => {
      pairedWithPrimary = true;
      allowWithController = true;
      _groupObserverCtrls.set(cid, ctrl);
    },
    abort: () => {
      if (_groupObserverReservations.get(cid) === ctrl) {
        _groupObserverReservations.delete(cid);
      }
      try { controller.abort(); } catch (_) {}
    },
  };
  _groupObserverReservations.set(cid, ctrl);
  if (allowWithController) _groupObserverCtrls.set(cid, ctrl);

  const activate = () => {
    if (activated || controller.signal.aborted) return;
    const existing = pendingConvs.get(cid) || {};
    if (existing.aborted) return;
    activated = true;
    const container = document.getElementById('chat-history');
    msgEl = existing.loadingEl || (cid === currentCid
      ? _createStreamingAssistantMessage(container, { hiddenUntilActor: true })
      : null);
    if (!allowWithController) {
      _convChatCtrls.set(cid, ctrl);
    }
    pendingConvs.set(cid, {
      ...existing,
      loadingEl: msgEl,
      needsIndicator: false,
      startedAtMs: Number(existing.startedAtMs || Date.now()),
      controller: allowWithController ? (existing.controller || ctrl) : ctrl,
      aborted: false,
    });
    setGroupConversationBusy(cid, true);
    _updateConvSidebarBadge(cid, true);
    startPolling(cid);
    if (cid === currentCid) _updateConvSendUI(cid);
  };

  const noActivityTimer = setTimeout(() => {
    if (!sawActivity && !settled) ctrl.abort();
  }, 30000);

  if (attachExisting) activate();

  (async () => {
    try {
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/events/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ untilIdle: true }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      // Board resync on (re)connect: any terminal `task_state` emitted while
      // no events stream was attached is gone for good — re-seed from disk so
      // a task that settled in the gap can't stay painted as running.
      if (window.TaskBoard && typeof window.TaskBoard.resync === 'function') {
        window.TaskBoard.resync(cid);
      }
      const reader = res.body.getReader();
      // This stream is future-only: subscribing after a reload/reconnect does
      // not replay assistant messages that were persisted during the gap.
      // Reconcile once after the subscription is open so those messages appear
      // immediately while new events buffer in the reader. A normal send has a
      // paired primary stream and already owns its complete live history.
      if (attachExisting && !pairedWithPrimary) {
        await _recoverObservedConversationHistory(cid, controller.signal);
      }
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      const maybeYieldToPaint = _makeStreamPaintYield(() =>
        _isConversationDisplayVisible(cid) && !_offViewLiveDisplayDirty.has(cid));
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const rawEvent = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLines = rawEvent.split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart());
          if (!dataLines.length) continue;
          let evData;
          try { evData = JSON.parse(dataLines.join('\n')); }
          catch (_) { continue; }
          if (!evData || evData.type === 'done') continue;
          if (controller.signal.aborted || pendingConvs.get(cid)?.aborted) continue;
          if (evData.type === 'process') {
            sawActivity = true;
          }
          if (evData.type === 'artifact_created') sawActivity = true;
          if (evData.type === 'message' && evData.msg && evData.msg.from !== 'user') sawActivity = true;
          if (evData.type === 'state_changed') {
            const st = evData.state || {};
            const inFlight = Array.isArray(st.in_flight) ? st.in_flight : [];
            const activeTurns = _normaliseActiveTurns(evData.active_turns);
            if (st.status === 'running' || inFlight.length > 0 || activeTurns.length > 0) sawActivity = true;
          }
          if (sawActivity) activate();
          // A paired primary send stream owns the process rail for this entire
          // observer subscription. Checking the live-controller map here was
          // racy: main could finish the primary first while this observer still
          // had duplicate terminal process events buffered.
          if (pairedWithPrimary && _isPrimaryOwnedLiveEvent(evData)) {
            continue;
          }
          _handleGroupBusEvent(cid, msgEl, evData, { archive: true });
          const paintWait = maybeYieldToPaint();
          if (paintWait) await paintWait;
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && !controller.signal.aborted) {
        _convLog.warn(`plan recovery event stream failed cid=${cid}: ${err && err.message}`);
        if (msgEl && msgEl.parentElement && msgEl.dataset.finalized !== '1') {
          _streamingSetError(msgEl, err?.message || String(err));
        }
      }
    } finally {
      settled = true;
      clearTimeout(noActivityTimer);
      if (_forgottenTaskSurfaceObservers.has(ctrl)) return;
      // Whether this observer is still the conversation's current one. A newer
      // send registers its own observer, and once that happens every global
      // teardown below belongs to that newer run, not to this finishing one.
      const currentReservation = _groupObserverReservations.get(cid);
      const supersededByNewerRun = !!currentReservation && currentReservation !== ctrl;
      if (currentReservation === ctrl) _groupObserverReservations.delete(cid);
      if (allowWithController) {
        if (_groupObserverCtrls.get(cid) === ctrl) _groupObserverCtrls.delete(cid);
      } else if (_convChatCtrls.get(cid) === ctrl) {
        _convChatCtrls.delete(cid);
      }
      if (activated) {
        // Tearing down here would abort the NEWER observer (`_finishStreamingMsg`
        // stops by cid, not by identity). Since that observer is now the only
        // source of process/message events for the live turn, its reply would
        // never reach the transcript even though the bus persisted it.
        if (supersededByNewerRun) {
          if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid, { silent: true });
          return;
        }
        if (_observerShouldDeferCleanup(cid, allowWithController)) {
          if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid, { silent: true });
          return;
        }
        setGroupConversationBusy(cid, false);
        _removeEmptyStreamingPlaceholder(msgEl);
        _finishStreamingMsg(cid);
        if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid, { silent: true });
      }
    }
  })();

  return { cancel: ctrl.abort };
}

window.ConversationRuntime = {
  ...(window.ConversationRuntime || {}),
  abortConversation: abortConvStream,
  observePlanRecoveryRun: _observeConversationRunFromPlanAction,
};

function _hasScheduledChatScrollPin(container) {
  return container._scrollPinOuterRaf != null || container._scrollPinInnerRaf != null;
}

function _cancelScheduledChatScrollPin(container) {
  if (!container) return 0;
  container._scrollPinScheduleEpoch = Number(container._scrollPinScheduleEpoch || 0) + 1;
  if (container._scrollPinOuterRaf != null && typeof cancelAnimationFrame === 'function') {
    try { cancelAnimationFrame(container._scrollPinOuterRaf); } catch (_) {}
  }
  if (container._scrollPinInnerRaf != null && typeof cancelAnimationFrame === 'function') {
    try { cancelAnimationFrame(container._scrollPinInnerRaf); } catch (_) {}
  }
  container._scrollPinOuterRaf = null;
  container._scrollPinInnerRaf = null;
  return container._scrollPinScheduleEpoch;
}

// Append/remove a sized spacer as the last child of the messages container
// so a short user message can still scroll to the very top. This is a
// one-shot positioning helper for send time; streaming output must not keep
// refreshing the spacer or auto-follow to the bottom.
function _setChatScrollOffset(on, containerOrId = 'chat-history', pinnedMessage) {
  const container = typeof containerOrId === 'string'
    ? document.getElementById(containerOrId)
    : containerOrId;
  if (!container) return;
  const existing = container.querySelector(':scope > .chat-scroll-spacer');
  if (!on) {
    _cancelScheduledChatScrollPin(container);
    container._scrollPinActive = false;
    delete container._scrollPinTargetTop;
    delete container._scrollPinMessage;
    if (existing) existing.remove();
    return;
  }
  if (!pinnedMessage) return;
  container._scrollPinActive = true;
  container._scrollPinMessage = pinnedMessage;
  const spacer = existing || document.createElement('div');
  if (!existing) {
    spacer.className = 'chat-scroll-spacer';
    container.appendChild(spacer);
  }
  // Top up the exact missing scroll range. Subtracting the current spacer
  // height gives the natural scroll range without temporarily zeroing the
  // spacer (which would clamp scrollTop and cause a jump mid-stream).
  const oldHeight = Number.parseFloat(spacer.style.height || '0') || 0;
  const targetScrollTop = _messageOffsetInHistory(container, pinnedMessage) + container.scrollTop - 24;
  const naturalScrollHeight = Math.max(0, container.scrollHeight - oldHeight);
  const naturalMaxScrollTop = Math.max(0, naturalScrollHeight - container.clientHeight);
  const needed = Math.max(0, targetScrollTop - naturalMaxScrollTop);
  spacer.style.height = `${needed}px`;
}

function _placeChatMessage(container, msg, before) {
  // Detaching an existing row reloads embedded apps and drops their live state.
  if (msg.parentElement === container && typeof container.moveBefore === 'function') {
    container.moveBefore(msg, before);
  } else {
    container.insertBefore(msg, before);
  }
}

function _placeChatMessage(container, msg, before) {
  // Moving a mounted row without detaching it keeps its embedded apps running.
  if (msg.parentElement === container && typeof container.moveBefore === 'function') {
    container.moveBefore(msg, before);
  } else if (before) {
    container.insertBefore(msg, before);
  } else {
    container.appendChild(msg);
  }
}

// Append `msg` into `container` BEFORE the scroll-pin spacer (if present).
// `_setChatScrollOffset(true)` parks a `.chat-scroll-spacer` at the end of
// chat-history to give short user messages enough room to pin to the top
// during streaming. Naive `container.appendChild(msg)` would put new bubbles
// AFTER that spacer — visually a large blank gap appears between the
// previous bubble and the new one until streaming ends and the spacer is
// removed. Inserting before the spacer keeps the bubble flow contiguous.
function _appendBeforeSpacer(container, msg) {
  _placeChatMessage(container, msg, container.querySelector(':scope > .chat-scroll-spacer'));
}

/** Insert a bubble into chat-history at its correct chronological position
 *  based on `data-ts` (ms since epoch). Replaces the older "finalized goes
 *  before live placeholders" heuristic, which had two mutually exclusive
 *  cases:
 *    - Multi-agent burst (commander dispatches A/B/C in quick succession,
 *      each followed by that agent's state_changed): we wanted dispatches
 *      grouped above placeholders.
 *    - Single commander turn: placeholder created at turn-start (~early
 *      ts), plan announcement emitted later (~mid-turn ts) → we want
 *      placeholder ABOVE the announcement.
 *  Time-stamp sort handles BOTH naturally — earlier ts comes first. The
 *  bubble carries `data-ts` set by its creator (state_changed → Date.now()
 *  for placeholders, or `gm.ts` for finalized messages).
 *
 *  Insertion: scan top-down for the first existing bubble whose ts is
 *  STRICTLY LATER than the new one; insert before that. Equal-ts bubbles
 *  preserve insertion order (renderer-arrival sequence as tiebreak). If
 *  no later bubble exists, append at end (before the scroll-pin spacer).
 *
 *  Bubbles without `data-ts` (legacy / history-load) are treated as
 *  earlier-than-anything new — new bubbles always append after them. */
function _insertByTimestamp(container, msg, afterMessage = null) {
  // A background reorder must not make Chromium follow the appended user
  // bubble upward when the live reply crosses it. Preserve the viewport only
  // for an existing row; new messages retain the ordinary sticky-follow path.
  const previousTop = msg.parentElement === container ? container.scrollTop : null;
  const newTs = Number(msg.dataset.ts || 0);
  let reference = afterMessage ? _nextChatMessage(afterMessage) : null;
  if (!afterMessage && !msg.dataset.legacyWallTime) {
    const children = container.querySelectorAll(':scope > .chat-message[data-ts]');
    let passedCurrentRow = false;
    for (const existing of children) {
      if (existing === msg) {
        passedCurrentRow = true;
        continue;
      }
      if (existing.dataset.legacyWallTime) {
        if (passedCurrentRow) {
          reference ||= existing;
          break;
        }
        reference = null;
        continue;
      }
      const existingTs = Number(existing.dataset.ts || 0);
      if (!reference && existingTs > newTs) {
        reference = existing;
      }
    }
  }
  if (reference) _placeChatMessage(container, msg, reference);
  else _appendBeforeSpacer(container, msg);
  if (previousTop != null) {
    const prev = container.style.scrollBehavior;
    container.style.scrollBehavior = 'auto';
    _markProgrammaticStickyScroll(container);
    container.scrollTop = previousTop;
    if (prev) container.style.scrollBehavior = prev;
    else container.style.removeProperty('scroll-behavior');
  }
}

// A recovered snapshot is existing output, not new activity. Restore only the
// user boundary recorded when that output arrived; newer user messages stay
// below it until the next live update, even when their timestamps are equal.
function _restoreStreamingMessageActivityPosition(msg, afterMessageId) {
  if (!_isLivePlaceholderMessage(msg) || !msg.parentElement || !afterMessageId) return;
  const container = msg.parentElement;
  const user = container.querySelector(`.chat-message.user[data-msg-id="${CSS.escape(String(afterMessageId))}"]`);
  if (!user) return;
  let following = _nextChatMessage(msg);
  while (following && following !== user) following = _nextChatMessage(following);
  if (!following) return;
  const userTs = Number(user.dataset.ts || 0);
  if (!Number.isFinite(userTs) || userTs <= 0) return;
  const floor = Math.max(userTs, Number(msg.dataset.activitySortAfter || 0) || 0);
  msg.dataset.ts = String(floor);
  msg.dataset.activitySortAfter = String(floor);
  if (Number(msg.dataset.activitySortFloor || 0) <= floor) delete msg.dataset.activitySortFloor;
  _insertByTimestamp(container, msg, user);
}

function _isTimestampPositionCorrect(container, msg) {
  if (!container || !msg || msg.parentElement !== container) return false;
  const msgTs = Number(msg.dataset.ts || 0);
  let prev = msg.previousElementSibling;
  while (prev && !prev.matches?.('.chat-message[data-ts]')) prev = prev.previousElementSibling;
  let next = msg.nextElementSibling;
  while (next && !next.matches?.('.chat-message[data-ts]')) next = next.nextElementSibling;
  const prevOk = !prev || prev.dataset.legacyWallTime || Number(prev.dataset.ts || 0) <= msgTs;
  const nextOk = !next || next.dataset.legacyWallTime || Number(next.dataset.ts || 0) >= msgTs;
  return prevOk && nextOk;
}

// A send-now user message can land after an already-mounted assistant
// placeholder. Mark only the live rows in that active-turn block; their next
// visible update will cross this user-message floor and move below it. Keeping
// the trigger on the user boundary avoids touching `data-ts` or reordering DOM
// on every token once the row is already current.
function _markEarlierLiveMessagesForUser(container, userEl) {
  if (!container || !userEl || userEl.parentElement !== container) return 0;
  const userTs = Number(userEl.dataset.ts || 0);
  if (!Number.isFinite(userTs) || userTs <= 0) return 0;
  let marked = 0;
  let crossedLiveRow = false;
  for (let prev = _previousChatMessage(userEl); prev; prev = _previousChatMessage(prev)) {
    // Multiple send-now messages may arrive before the actor emits again.
    // Cross those newer user rows until the active placeholder is found, then
    // stop at the user message that originally started this live block.
    if (_hasChatMessageClass(prev, 'user')) {
      if (crossedLiveRow) break;
      continue;
    }
    if (!_isLivePlaceholderMessage(prev)) continue;
    crossedLiveRow = true;
    const oldFloor = Number(prev.dataset.activitySortFloor || 0);
    prev.dataset.activitySortFloor = String(Math.max(userTs, oldFloor || 0));
    marked += 1;
  }
  return marked;
}

// Promote a marked live row at most once for each newer user message. The hot
// stream path is O(1) when the row is already last. If arrival order caused the
// user-boundary mark to miss this placeholder, recover by scanning only the
// following message siblings for a newer user. Reinsert at the user boundary's
// timestamp instead of the wall-clock update time: stable equal-ts insertion
// puts the row after that user without leapfrogging later same-second agent
// segments whose persisted timestamps have coarser precision.
function _advanceStreamingMessageActivityPosition(msg) {
  if (!_isLivePlaceholderMessage(msg) || !msg.parentElement) return false;
  let floorTs = Number(msg.dataset.activitySortFloor || 0);
  if (!Number.isFinite(floorTs) || floorTs <= 0) {
    floorTs = 0;
    for (let next = _nextChatMessage(msg); next; next = _nextChatMessage(next)) {
      if (!_hasChatMessageClass(next, 'user')) continue;
      const userTs = Number(next.dataset.ts || 0);
      if (Number.isFinite(userTs) && userTs > 0) floorTs = Math.max(floorTs, userTs);
    }
  }
  if (!Number.isFinite(floorTs) || floorTs <= 0) return false;
  const promotedTs = Math.max(
    floorTs,
    Number(msg.dataset.activitySortAfter || 0) || 0,
  );
  msg.dataset.ts = String(promotedTs);
  msg.dataset.activitySortAfter = String(Math.max(
    promotedTs,
    Number(msg.dataset.activitySortAfter || 0) || 0,
  ));
  delete msg.dataset.activitySortFloor;
  const container = msg.parentElement;
  // The row is known to precede the user boundary in DOM order. Reinsert it
  // even when the equal timestamp is technically sorted so stable insertion
  // can place it on the correct side of that boundary.
  _insertByTimestamp(container, msg);
  return true;
}

function _isChatMessageEl(el) {
  return !!(el && el.classList && el.classList.contains('chat-message'));
}

function _hasChatMessageClass(el, cls) {
  return !!(_isChatMessageEl(el) && el.classList.contains(cls));
}

function _previousChatMessage(el) {
  let prev = el ? el.previousElementSibling : null;
  while (prev && !_isChatMessageEl(prev)) prev = prev.previousElementSibling;
  return prev || null;
}

function _nextChatMessage(el) {
  let next = el ? el.nextElementSibling : null;
  while (next && !_isChatMessageEl(next)) next = next.nextElementSibling;
  return next || null;
}

function _removeSupersededInterruptionBubbles(container) {
  if (!container?.querySelectorAll) return 0;
  const pendingByActor = new Map();
  const liveByActor = new Set();
  let removed = 0;
  const messages = Array.from(container.querySelectorAll(':scope > .chat-message'));
  for (const el of messages) {
    if (_hasChatMessageClass(el, 'user')) {
      pendingByActor.clear();
      liveByActor.clear();
      continue;
    }
    if (!_hasChatMessageClass(el, 'assistant')) continue;
    const actor = String(el.dataset.fromActor || el.dataset.from || '');
    if (el.dataset.systemKind === 'reply_interrupted') {
      // A boot-maintenance race used to append a false interruption below a
      // still-running placeholder. Never show that as a second bubble. The
      // recovery path uses this same guard to repair a row mounted by an
      // earlier poll without discarding the process rail.
      if (liveByActor.has(actor)) {
        el.remove();
        removed += 1;
        continue;
      }
      const previous = pendingByActor.get(actor);
      if (previous?.parentElement === container) {
        previous.remove();
        removed += 1;
      }
      pendingByActor.set(actor, el);
      continue;
    }
    const superseded = pendingByActor.get(actor);
    if (superseded?.parentElement === container) {
      superseded.remove();
      removed += 1;
    }
    pendingByActor.delete(actor);
    if (el.dataset.placeholder === '1' && el.dataset.finalized !== '1') {
      liveByActor.add(actor);
    } else {
      liveByActor.delete(actor);
    }
  }
  return removed;
}

function _isLivePlaceholderMessage(el) {
  return _hasChatMessageClass(el, 'assistant')
    && el?.dataset?.placeholder === '1'
    && el.dataset.finalized !== '1';
}

function _placeholderBlockHasTriggerUser(firstPlaceholder) {
  for (let prev = _previousChatMessage(firstPlaceholder); prev; prev = _previousChatMessage(prev)) {
    if (_hasChatMessageClass(prev, 'user')) return true;
    if (_hasChatMessageClass(prev, 'assistant') && !_isLivePlaceholderMessage(prev)) return false;
  }
  return false;
}

// A relay/recovery path can learn "someone is thinking" before the matching
// user message is rendered. If that placeholder has no user trigger between
// it and the previous finalized assistant reply, put the late user bubble
// back where the transcript naturally reads.
function _moveUserBeforeOrphanLivePlaceholder(container, userEl) {
  if (!container || !userEl || userEl.parentElement !== container || !_hasChatMessageClass(userEl, 'user')) {
    return false;
  }
  const prev = _previousChatMessage(userEl);
  if (!_isLivePlaceholderMessage(prev)) return false;
  let firstPlaceholder = prev;
  for (let p = _previousChatMessage(firstPlaceholder); _isLivePlaceholderMessage(p); p = _previousChatMessage(firstPlaceholder)) {
    firstPlaceholder = p;
  }
  const userPair = String(userEl.dataset.convPair || '');
  const userMsgId = String(userEl.dataset.msgId || '');
  const placeholderBlock = [];
  for (let p = prev; _isLivePlaceholderMessage(p); p = _previousChatMessage(p)) {
    placeholderBlock.unshift(p);
  }
  const sameOptimisticPair = !!userPair && placeholderBlock.some((ph) => userPair === String(ph.dataset.convPair || ''));
  if (sameOptimisticPair) {
    container.insertBefore(userEl, firstPlaceholder);
    return true;
  }
  const sameTriggerMsg = !!userMsgId && placeholderBlock.some((ph) => userMsgId === String(ph.dataset.triggerMsgId || ''));
  if (sameTriggerMsg) {
    container.insertBefore(userEl, firstPlaceholder);
    return true;
  }
  if (_placeholderBlockHasTriggerUser(firstPlaceholder)) return false;
  const userTs = Number(userEl.dataset.ts || 0);
  const placeholderTs = Number(firstPlaceholder.dataset.ts || 0);
  if (Number.isFinite(userTs) && Number.isFinite(placeholderTs) && userTs > placeholderTs) return false;
  container.insertBefore(userEl, firstPlaceholder);
  return true;
}

/** Convert various ts representations (ISO string, numeric ms, undefined)
 *  to ms-since-epoch for sortable comparison. Falls back to `Date.now()`
 *  so a missing ts pins the bubble at the moment of creation rather than
 *  at the dawn of time. */
function _msTs(input) {
  if (typeof input === 'number' && Number.isFinite(input)) return input;
  if (typeof input === 'string') {
    const ms = Date.parse(input);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

function _processLoadingHtml(label) {
  return `<div class="stream-process-loading" data-role="process-loading" role="status">
    <span class="stream-process-loading-label" dir="auto">${escapeHtml(label)}</span>
    <span class="stream-process-loading-dots" aria-hidden="true">
      <span class="stream-thinking-dot"></span>
      <span class="stream-thinking-dot"></span>
      <span class="stream-thinking-dot"></span>
    </span>
  </div>`;
}

function _createStreamingAssistantMessage(container, opts = {}) {
  if (typeof container === 'string') container = document.getElementById(container);
  if (!container) container = document.getElementById('chat-history');
  const emptyEl = container.querySelector('.empty');
  if (emptyEl) emptyEl.remove();

  const msg = document.createElement('div');
  msg.className = 'chat-message assistant';
  // The streaming placeholder mirrors the bubble layout from
  // appendChatMessage: header strip (sender chip + time) inside the
  // bubble, then work log / final body. The from chip stays
  // empty until we know which actor (commander vs an agent) produced the
  // first reply — _handleGroupBusEvent.message replaces this whole bubble
  // with a freshly-rendered one carrying the right name.
  // Header is intentionally empty until we know who's actually working.
  // The bus may route the user's `@<name>` message to commander OR an
  // agent depending on resolution; hard-coding "commander" misled the user
  // when @-routing succeeded. Once the first state_changed event
  // identifies the in-flight actor we'll fill the chip in (see
  // _handleGroupBusEvent's state_changed branch).
  msg.innerHTML = `
    <div class="chat-msg-header">
      <span class="chat-msg-avatar-slot" data-role="from-avatar"></span>
      <span class="chat-msg-from" data-role="from-chip"></span>
      <span class="chat-msg-time">${formatTime(new Date().toISOString())}</span>
    </div>
    <div class="chat-bubble">
      <details class="stream-process" data-role="process-container" data-process-state="active" open style="display:none">
        <summary class="stream-process-summary">
          <span class="stream-process-label">${escapeHtml(t('chat.process_duration'))}</span>
          <span class="stream-process-runtime" hidden></span>
          <span class="stream-process-caret" aria-hidden="true">${_uiIconHtml('chevron-right', 'ui-icon stream-process-caret-icon')}</span>
        </summary>
        <div class="stream-process-body" data-role="process"></div>
      </details>
      <div class="stream-final" data-role="final" style="display:none"></div>
      ${_processLoadingHtml(t('chat.process_working'))}
      <div class="stream-thinking" data-role="thinking" aria-label="${escapeHtml(t('chat.thinking_short'))}">
        <span class="stream-thinking-dot"></span>
        <span class="stream-thinking-dot"></span>
        <span class="stream-thinking-dot"></span>
      </div>
    </div>
  `;
  msg.dataset.placeholder = '1';
  if (opts.messageActions === 'errors-only') msg.dataset.messageActions = 'errors-only';
  if (typeof opts.failedRetryHandler === 'function') msg._failedRetryHandler = opts.failedRetryHandler;
  if (Object.prototype.hasOwnProperty.call(opts, 'feedbackConversationId')) {
    msg.dataset.feedbackConversationId = String(opts.feedbackConversationId || '');
  }
  _stampPlaceholderTriggerMsg(msg, opts.triggerMsgId);
  if (opts.hiddenUntilActor) {
    msg.dataset.identityPending = '1';
    msg.style.display = 'none';
  }
  // Pin placeholder by creation time so `_insertByTimestamp` keeps it in
  // chronological order with surrounding messages. Updated to the actual
  // gm.ts when the placeholder finalizes (so the bubble's position settles
  // to where it belongs once we know the message's true timestamp).
  msg.dataset.ts = String(Date.now());
  _appendBeforeSpacer(container, msg);
  _setProcessSummaryState(msg, 'active');
  return msg;
}

function _hideThinking(msg) {
  const thinking = msg.querySelector('[data-role="thinking"]');
  if (thinking) thinking.style.display = 'none';
}

const _PROCESS_GLYPH_KIND = {
  '\u25EF': 'err',
  '\u2717': 'err',
  '\u25CB': 'warn',
  '\u25C9': 'patch',
  '\u25A0': 'tool',
  '\u25B7': 'out',
  '\u25C6': 'think',
  '\u25C7': 'info',
  '\u25B6': 'bound',
  '\u25CF': 'bound',
  '\u25A3': 'plan',
  '\u25D0': 'live',
  '\u25AA': 'meta',
};
const _PROCESS_KIND_ICON = {
  bound: 'play',
  tool: 'squareFilled',
  plan: 'clipboard-list',
  patch: 'document-pencil',
  think: 'diamond',
  live: 'live',
  out: 'output',
  context: 'info',
  meta: 'dot',
  wait: 'clock',
  warn: 'warning',
  err: 'x-circle',
  info: 'info',
};

function _processKindOf(text) {
  const g = (text || '').trimStart().charAt(0);
  return _PROCESS_GLYPH_KIND[g] || '';
}

function _processLineText(text) {
  return String(text || '').replace(/^\s*[\u25EF\u2717\u25CB\u25C9\u25A0\u25B7\u25C6\u25C7\u25B6\u25CF\u25A3\u25D0\u25AA]\uFE0F?\s*/u, '');
}

function _setProcessClassFlag(line, name, enabled) {
  if (!line) return;
  if (line.classList?.toggle) {
    line.classList.toggle(name, enabled);
    return;
  }
  const classes = new Set(String(line.className || '').split(/\s+/).filter(Boolean));
  if (enabled) classes.add(name);
  else classes.delete(name);
  line.className = Array.from(classes).join(' ');
}

function _setProcessLineContent(line, text, kind, stripKindGlyph = true, expandable = false) {
  if (!line) return;
  const body = stripKindGlyph ? _processLineText(text) : String(text || '');
  line.dataset.processText = body;
  const icon = kind ? _uiIconHtml(_PROCESS_KIND_ICON[kind] || 'info', 'ui-icon stream-process-icon') : '';
  const textHtml = `<span class="stream-process-text">${escapeHtml(body)}</span>`;
  if (!expandable) {
    line.innerHTML = `${icon}${textHtml}`;
    return;
  }
  const hintHtml = `<span class="stream-process-expand-hint" aria-hidden="true">${_uiIconHtml('chevron-right', 'ui-icon stream-process-expand-icon')}</span>`;
  line.innerHTML = `${icon}<span class="stream-process-expandable-content">${textHtml}${hintHtml}</span>`;
}

// Codex keeps commentary as ordinary prose cells in the same ordered
// transcript as commands. It is not a labeled "Thinking" event and does not
// receive a tool/status glyph; a following command naturally closes the prose
// block, and later commentary starts a new block after that command.
//
// Commentary is authored as markdown (CLI narration uses headings, bold,
// rules, inline code), so it goes through the same render chokepoint as the
// final bubble; `dataset.processText` keeps the raw text as the comparison
// and copy source. The escape fallback only serves contexts without the
// markdown pipeline (renderer test bridge).
function _setProcessCommentaryLineContent(line, text) {
  if (!line) return;
  const body = String(text || '');
  line.className = 'stream-process-commentary';
  line.dataset.processText = body;
  if (typeof renderMarkdownFull === 'function') {
    if (typeof renderMarkdownBlocks === 'function' && typeof line.insertBefore === 'function') {
      _paintStreamingMarkdownBlocks(line, line, body, {
        stickBottom: false, suffixHtml: '', bodyClass: 'stream-process-commentary-text markdown-body',
      });
    } else {
      line.innerHTML = `<div class="stream-process-commentary-text markdown-body">${_renderMessageMarkdown(body)}</div>`;
    }
  } else {
    line.innerHTML = `<span class="stream-process-commentary-text">${escapeHtml(body)}</span>`;
  }
}

function _processTextLines(text) {
  const source = String(text || '').replace(/\r\n?/g, '\n');
  if (!source) return [];
  return source.split('\n').filter((line) => line.trim().length > 0);
}

// Process prose remains on the chronological timeline. Every uninterrupted
// run of non-prose work between those prose cells becomes one compact group,
// regardless of whether the rows are commands, reads, plans, status, or
// failures. The first row creates the closed group immediately; later rows
// update its count while the turn is still running.
function _processCompactGroupKey() {
  return 'operations';
}

function _hasProcessClass(node, className) {
  if (!node || !className) return false;
  if (node.classList?.contains) return node.classList.contains(className);
  return String(node.className || '').split(/\s+/).includes(className);
}

function _processCompactNodeKey(node) {
  if (!node || !node.dataset) return '';
  return String(node.dataset.processCompactGroup || '');
}

function _processCompactGroupBody(group) {
  if (!group) return null;
  return group._processCompactBody
    || group.querySelector?.('.stream-process-compact-body')
    || null;
}

function _processCompactGroupSummary(group) {
  if (!group) return null;
  return group._processCompactSummary
    || group.querySelector?.('.stream-process-compact-summary')
    || null;
}

function _refreshProcessCompactGroup(group) {
  const key = _processCompactNodeKey(group);
  const groupBody = _processCompactGroupBody(group);
  const summary = _processCompactGroupSummary(group);
  if (!key || !groupBody || !summary) return;
  const count = group._processOperationCount ?? Array.from(groupBody.children || []).filter((node) => (
    node?.dataset?.processOperation === '1'
  )).length;
  summary.innerHTML = `
    ${_uiIconHtml('squareFilled', 'ui-icon stream-process-icon stream-process-compact-icon')}
    <span class="stream-process-compact-label">${escapeHtml(t('chat.process.group_operations', { n: count }))}</span>
    <span class="stream-process-compact-caret" aria-hidden="true">${_uiIconHtml('chevron-right', 'ui-icon stream-process-expand-icon')}</span>
  `;
}

function _createProcessCompactGroup(key) {
  const group = document.createElement('details');
  group.className = 'stream-process-compact-group';
  group.dataset.processCompactGroup = key;
  const summary = document.createElement('summary');
  summary.className = 'stream-process-compact-summary';
  const groupBody = document.createElement('div');
  groupBody.className = 'stream-process-compact-body';
  group._processCompactSummary = summary;
  group._processCompactBody = groupBody;
  group._processOperationCount = 0;
  group.appendChild(summary);
  group.appendChild(groupBody);
  _refreshProcessCompactGroup(group);
  return group;
}

// Collapse maximal adjacent operation runs. Creating a fresh wrapper preserves
// exact child order when a live row joins an existing group. An open group stays
// open as more items arrive; otherwise every group starts closed.
function _compactAdjacentProcessRows(body, appended = null) {
  if (!body
      || typeof body.insertBefore !== 'function'
      || _hasProcessClass(body, 'stream-process-compact-body')) return;
  // An append cannot change earlier adjacency. Narration-heavy turns must
  // not rescan their whole rail each time another isolated operation lands.
  if (appended && _processCompactNodeKey(appended)) {
    const previous = appended.previousElementSibling || body.children?.[body.children.length - 2];
    if (_hasProcessClass(previous, 'stream-process-compact-group')
        && _processCompactNodeKey(previous) === _processCompactNodeKey(appended)) {
      _processCompactGroupBody(previous).appendChild(appended);
      previous._processOperationCount += appended.dataset?.processOperation === '1' ? 1 : 0;
      _refreshProcessCompactGroup(previous);
    } else {
      const group = _createProcessCompactGroup(_processCompactNodeKey(appended));
      body.insertBefore(group, appended);
      _processCompactGroupBody(group).appendChild(appended);
      group._processOperationCount = appended.dataset?.processOperation === '1' ? 1 : 0;
      _refreshProcessCompactGroup(group);
    }
    return;
  }
  // Live-append fast path: the newest row continues the trailing group, so
  // move just that row. The general rebuild below re-created the group and
  // reparented every earlier row on each appended operation — O(rows²) DOM
  // moves inside the visible transcript (2026-08-28 review F-1).
  const tail = Array.from(body.children || []);
  const newest = tail[tail.length - 1];
  const trailingGroup = tail[tail.length - 2];
  if (newest && trailingGroup
      && !_hasProcessClass(newest, 'stream-process-compact-group')
      && _hasProcessClass(trailingGroup, 'stream-process-compact-group')
      && _processCompactNodeKey(newest)
      && _processCompactNodeKey(newest) === _processCompactNodeKey(trailingGroup)) {
    const groupBody = _processCompactGroupBody(trailingGroup);
    if (groupBody && typeof groupBody.appendChild === 'function') {
      groupBody.appendChild(newest);
      trailingGroup._processOperationCount += newest.dataset?.processOperation === '1' ? 1 : 0;
      _refreshProcessCompactGroup(trailingGroup);
      return;
    }
  }
  // Nothing below mutates the rail except the group rebuild, which refreshes
  // the snapshot itself. Re-reading `body.children` on every step made an
  // idempotent scan O(rows squared), and a replayed/streamed turn calls this
  // once per appended row, so the whole rail cost O(rows cubed) to paint.
  let children = Array.from(body.children || []);
  let index = 0;
  while (index < children.length) {
    const key = _processCompactNodeKey(children[index]);
    if (!key) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < children.length && _processCompactNodeKey(children[end]) === key) end += 1;
    if (end - index < 2
        && _hasProcessClass(children[index], 'stream-process-compact-group')) {
      index = end;
      continue;
    }

    const run = children.slice(index, end);
    const keepOpen = run.some((node) => (
      _hasProcessClass(node, 'stream-process-compact-group') && node.open === true
    ));
    const group = _createProcessCompactGroup(key);
    const groupBody = _processCompactGroupBody(group);
    body.insertBefore(group, run[0]);
    for (const node of run) {
      if (_hasProcessClass(node, 'stream-process-compact-group')) {
        const nestedBody = _processCompactGroupBody(node);
        for (const child of Array.from(nestedBody?.children || [])) {
          groupBody.appendChild(child);
          group._processOperationCount += child.dataset?.processOperation === '1' ? 1 : 0;
        }
        node.remove?.();
      } else {
        groupBody.appendChild(node);
        group._processOperationCount += node.dataset?.processOperation === '1' ? 1 : 0;
      }
    }
    group.open = keepOpen;
    _refreshProcessCompactGroup(group);
    children = Array.from(body.children || []);
    index = Math.max(0, children.indexOf(group)) + 1;
  }
}

function _processLifecycleRow(body, lifecycleKey) {
  if (!body || !lifecycleKey) return null;
  if (!body._processLifecycleRows || body.children?.length === 0) {
    body._processLifecycleRows = new Map();
    const visit = (container) => {
      for (const line of Array.from(container?.children || [])) {
        if (line?.dataset?.processCallId) body._processLifecycleRows.set(line.dataset.processCallId, line);
        if (_hasProcessClass(line, 'stream-process-compact-group')) visit(_processCompactGroupBody(line));
      }
    };
    visit(body);
  }
  const line = body._processLifecycleRows.get(lifecycleKey);
  if (line && body.contains?.(line) === false) {
    body._processLifecycleRows.delete(lifecycleKey);
    return null;
  }
  return line || null;
}

function _setProcessRowPresentation(
  line,
  text,
  kind,
  eventName,
  lifecycleKey,
  expandable = false,
  lifecycleTerminal = false,
) {
  if (!line) return;
  line.className = 'stream-process-line'
    + (expandable ? ' is-expandable' : '')
    + (kind ? ' kind-' + kind : '');
  line.dataset.processKind = kind || '';
  _setProcessLineContent(line, text, kind, true, expandable);
  // Result events from Claude-compatible CLIs often use the generic
  // `tool_result` name. Retain the concrete start-event name so routing and
  // diagnostics still know which business action this row represents.
  const genericResultName = ['result', 'tool_result'].includes(_processToolKey(eventName));
  if (eventName && (!line.dataset.eventName || !genericResultName)) {
    line.dataset.eventName = eventName;
  }
  if (lifecycleKey) line.dataset.processCallId = lifecycleKey;
  if (lifecycleTerminal) line.dataset.processTerminal = '1';
  line.dataset.processOperation = '1';
  const compactGroup = _processCompactGroupKey();
  if (compactGroup) line.dataset.processCompactGroup = compactGroup;
  else if (line.dataset) delete line.dataset.processCompactGroup;
  _setExpandableProcessRowSemantics(line, expandable);
}

function _setExpandableProcessRowSemantics(line, expandable, expanded = null) {
  if (!line) return;
  if (!expandable) {
    if (typeof line.removeAttribute === 'function') {
      line.removeAttribute('role');
      line.removeAttribute('tabindex');
      line.removeAttribute('aria-expanded');
    } else {
      delete line.role;
      delete line.tabIndex;
      delete line.ariaExpanded;
    }
    return;
  }

  const next = line.nextElementSibling;
  const resolvedExpanded = expanded === null
    ? !!(next && next.classList?.contains('stream-process-line-full'))
    : expanded === true;
  if (typeof line.setAttribute === 'function') {
    line.setAttribute('role', 'button');
    line.setAttribute('tabindex', '0');
    line.setAttribute('aria-expanded', resolvedExpanded ? 'true' : 'false');
  } else {
    // Keep the lightweight renderer test doubles useful without weakening
    // the real DOM contract above.
    line.role = 'button';
    line.tabIndex = 0;
    line.ariaExpanded = resolvedExpanded ? 'true' : 'false';
  }
}

function _appendProcessTextLines(
  body,
  text,
  kind,
  eventName,
  lifecycleKey = '',
  lifecycleTerminal = false,
) {
  if (!body) return 0;
  const lines = _processTextLines(text);
  // Tool lifecycle rows are single-line business milestones. Update the row
  // created by start/progress when the result arrives instead of painting the
  // same action two or three times. Multiline plan rows deliberately keep
  // their existing one-step-per-line behaviour.
  if (lifecycleKey && lines.length === 1) {
    const existing = _processLifecycleRow(body, lifecycleKey);
    if (existing) {
      // Reconnect/replay can deliver a late progress pulse after the result.
      // Never regress a completed row back to an in-progress label.
      if (existing.dataset.processTerminal === '1' && !lifecycleTerminal) return 1;
      _setProcessRowPresentation(
        existing,
        lines[0],
        kind,
        eventName,
        lifecycleKey,
        false,
        lifecycleTerminal,
      );
      return 1;
    }
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = document.createElement('div');
    line.className = 'stream-process-line'
      + (kind ? ' kind-' + kind : '')
      + (index > 0 ? ' is-continuation' : '');
    line.dataset.processKind = index === 0 ? (kind || '') : '';
    _setProcessLineContent(
      line,
      lines[index],
      index === 0 ? kind : '',
      index === 0,
    );
    if (eventName) line.dataset.eventName = eventName;
    if (lifecycleKey && index === 0) line.dataset.processCallId = lifecycleKey;
    if (lifecycleTerminal && index === 0) line.dataset.processTerminal = '1';
    if (index === 0) line.dataset.processOperation = '1';
    const compactGroup = _processCompactGroupKey();
    if (compactGroup) line.dataset.processCompactGroup = compactGroup;
    body.appendChild(line);
    if (lifecycleKey && index === 0) {
      if (!body._processLifecycleRows) body._processLifecycleRows = new Map();
      body._processLifecycleRows.set(lifecycleKey, line);
    }
    _compactAdjacentProcessRows(body, line);
  }
  return lines.length;
}

function _formatProcessDuration(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return t('chat.stream.duration_hms', { h: hours, m: minutes, s: seconds });
  if (minutes > 0) return t('chat.stream.duration_ms', { m: minutes, s: seconds });
  return t('chat.stream.duration_s', { s: seconds });
}

function _formatToolDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return `${Math.round(value)}ms`;
  return _formatProcessDuration(value);
}

function _runtimeDurationMsFromEvent(evt) {
  if (!evt || typeof evt !== 'object' || evt.stream !== 'runtime') return null;
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
  const duration = data.bubble_duration_ms ?? data.duration_ms ?? data.durationMs ?? data.elapsedMs;
  const n = Number(duration);
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

function _runtimeDurationFromEvent(evt) {
  const durationMs = _runtimeDurationMsFromEvent(evt);
  return durationMs == null ? '' : (evt.data?.duration_estimated === true ? '≈ ' : '') + _formatProcessDuration(durationMs);
}

function _runtimeDurationFromProcessItem(item) {
  const evt = item && item.type === 'event'
    ? item.event
    : (item && item.type === 'progress' ? item.event : null);
  return _runtimeDurationFromEvent(evt);
}

function _runtimeEventFromProcessItem(item) {
  const evt = item && item.type === 'event'
    ? item.event
    : (item && item.type === 'progress' ? item.event : null);
  return _runtimeDurationMsFromEvent(evt) == null ? null : evt;
}

// Duration-bearing runtime items feed the process-summary clock and are not
// process milestones. Hiding every one here keeps elapsed time in exactly one
// place. Runtime retry/progress records carry no duration and remain visible.
function _processItemsForDisplay(items) {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => !_runtimeEventFromProcessItem(item));
}

function _processSummaryRuntimeFromItems(items) {
  if (!Array.isArray(items)) return '';
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const duration = _runtimeDurationFromProcessItem(items[i]);
    if (duration) return duration;
  }
  return '';
}

function _setProcessSummaryRuntime(root, durationText) {
  const details = root && root.matches && root.matches('.stream-process')
    ? root
    : root?.querySelector?.('.stream-process');
  const el = details?.querySelector?.('.stream-process-runtime');
  if (!el) return;
  const text = String(durationText || '').trim();
  if (!text) {
    el.textContent = '';
    el.hidden = true;
    if (details.dataset) delete details.dataset.runtimeDuration;
    _refreshProcessSummaryLabel(details);
    return;
  }
  el.textContent = text;
  el.hidden = false;
  if (details.dataset) details.dataset.runtimeDuration = text;
  _refreshProcessSummaryLabel(details);
}

// The disclosure header names elapsed time. Disclosure presentation is
// independent of execution: folding it must not stop the turn's clock.
function _refreshProcessSummaryLabel(details) {
  if (!details) return;
  const label = details.querySelector?.('.stream-process-label');
  if (!label) return;
  label.textContent = t('chat.process_duration');
}

function _setProcessSummaryState(root, state) {
  const details = root && root.matches && root.matches('.stream-process')
    ? root
    : root?.querySelector?.('.stream-process');
  if (!details) return;
  const active = state === 'active';
  if (details.dataset) details.dataset.processState = active ? 'active' : 'complete';
  const summary = details.querySelector?.('.stream-process-summary');
  if (active) {
    details.open = true;
    if (details.style) details.style.display = '';
    summary?.setAttribute?.('aria-disabled', 'true');
    summary?.setAttribute?.('tabindex', '-1');
  } else {
    summary?.removeAttribute?.('aria-disabled');
    summary?.removeAttribute?.('tabindex');
  }
  _refreshProcessSummaryLabel(details);
}

function _completeProcessDisclosure(msg, { collapse = true } = {}) {
  if (!msg) return null;
  msg._nativeProcessBoundary?.remove();
  msg._nativeProcessBoundary = null;
  _sealStreamingCommentary(msg);
  _streamingStopActivity(msg);
  _setProcessSummaryState(msg, 'complete');
  const details = msg.querySelector?.('.stream-process');
  if (!details) return null;
  const body = details.querySelector?.('.stream-process-body');
  const hasProcess = !!body && Number(body.childElementCount || body.children?.length || 0) > 0;
  const hasRuntime = Boolean(String(details.dataset?.runtimeDuration || '').trim());
  if (details.style) details.style.display = hasProcess || hasRuntime ? '' : 'none';
  if (collapse) details.removeAttribute?.('open');
  return details;
}

// The process summary is the single visible elapsed-time surface. `elapsedMs`
// drives it from turn start; a duration-bearing runtime event replaces it with
// the backend's authoritative terminal value.
function _updateStreamingRuntimeSummary(msg, evt, elapsedMs) {
  if (!msg) return null;
  const eventDurationMs = _runtimeDurationMsFromEvent(evt);
  const hasRuntimeEvent = eventDurationMs != null;
  const fallbackDurationMs = Number(elapsedMs);
  if (!hasRuntimeEvent && !Number.isFinite(fallbackDurationMs)) return null;

  const container = msg.querySelector('[data-role="process-container"]');
  if (container) container.style.display = '';
  if (!container) return null;

  // A real end event freezes the clock. A segment_end value may be followed
  // by more work in the same adopted placeholder, so the live clock remains
  // allowed to advance until the final `phase:end` event arrives.
  if (!hasRuntimeEvent && container.dataset.runtimeTerminal === '1') return container;
  const phase = hasRuntimeEvent ? String(evt?.data?.phase || '') : '';
  const durationMs = hasRuntimeEvent ? eventDurationMs : Math.max(0, fallbackDurationMs);
  container.dataset.runtimeDurationMs = String(Math.max(0, Math.round(durationMs)));
  if (hasRuntimeEvent && phase !== 'segment_end' && phase !== 'retrying') {
    container.dataset.runtimeTerminal = '1';
  } else {
    delete container.dataset.runtimeTerminal;
  }
  _setProcessSummaryRuntime(msg, hasRuntimeEvent ? _runtimeDurationFromEvent(evt) : _formatProcessDuration(durationMs));
  return container;
}

function _eventProcessKind(evt, text) {
  if (!evt || typeof evt !== 'object') return _processKindOf(text);
  const stream = evt.stream;
  const data = evt.data || {};
  if (stream === 'assistant' && String(data.phase || '') === 'commentary') return 'think';
  if (stream === 'lifecycle') {
    const p = data.phase;
    if (p === 'error') return 'err';
    if (p === 'start' || p === 'end') return 'bound';
    return 'meta';
  }
  if (stream === 'item') return 'think';
  if (stream === 'reasoning') return 'think';
  if (_isProcessPlanEvent(evt)) return 'plan';
  if (stream === 'context' || stream === 'compaction') return 'context';
  if (stream === 'runtime') {
    return String(data.phase || '').toLowerCase() === 'retrying' ? 'warn' : 'bound';
  }
  if (stream === 'provider') {
    return String(data.phase || '').toLowerCase() === 'fallback' ? 'warn' : 'meta';
  }
  if (stream === 'tool') {
    if (data.isError) return 'err';
    return 'tool';
  }
  if (stream === 'command_output') return (!data.stdout && data.stderr) ? 'warn' : 'out';
  if (stream === 'patch') return 'patch';
  if (stream === 'approval') return 'warn';
  if (stream === 'error') return 'err';
  if (stream === 'attachment') {
    return String(data.phase || '').toLowerCase() === 'skipped' ? 'err' : 'meta';
  }
  if (stream === 'cli') {
    const type = String(data.type || '').toLowerCase();
    if (type === 'thinking') return 'think';
    if (type === 'file-change') return 'patch';
    if (type === 'tool-event') return _processToolResultFailed(data) ? 'err' : 'tool';
    if (type === 'process-info') return 'bound';
    if (type === 'stderr-line') return 'warn';
    if (type === 'idle') return 'wait';
    if (type === 'permission-request') return 'info';
    if (type === 'raw-line') return 'meta';
    if (type === 'log') {
      const level = String(data.level || 'info').toLowerCase();
      return level === 'error' ? 'err' : level === 'warn' ? 'warn' : 'meta';
    }
    if (type === 'status') {
      const st = String(data.status || '').toLowerCase();
      if (st === 'error' || st === 'failed' || st === 'timeout' || st === 'background-failed') return 'err';
      if (st === 'cancelled' || st === 'aborted' || st === 'background-stopped'
          || st === 'retrying' || st === 'waiting-approval' || st === 'waiting-input'
          || st === 'rate-limit') return 'warn';
      if (st === 'tool-progress') return 'tool';
      if (st === 'session_ready' || st === 'running' || st === 'result' || st === 'completed'
          || st === 'usage' || st === 'background-started' || st === 'background-running'
          || st === 'background-completed' || st === 'compacting' || st === 'compacted'
          || st === 'model-rerouted' || st === 'authenticating') return 'bound';
      return 'meta';
    }
  }
  return _processKindOf(text) || 'meta';
}

// Tool name behind a process event, for both in-process (`stream:'tool'`) and
// CLI-backed (`stream:'cli'` tool-event) shapes. '' for non-tool events. Used
// to tag process lines so the `turn_silent` handler can tell a routing-only
// trail (e.g. a lone `hand_off_to`) from real work worth keeping.
function _processEventName(evt) {
  if (!evt || typeof evt !== 'object') return '';
  const data = evt.data || {};
  if (evt.stream === 'tool') return String(data.name || data.toolName || '');
  if (evt.stream === 'cli' && String(data.type || '').toLowerCase() === 'tool-event') {
    return String(data.tool || '');
  }
  return '';
}

// Delegation tools. A commander turn whose end-of-turn trail carries one of
// these (plus the reads it used to decide the routing) "only routed" — its
// narration already landed as a seg bubble, so the trail is redundant. Kept in
// sync with the OrchestrationLedger source_tool set (group_chat/state.ts) and
// bus.ts's `processItemsAreRoutingOnly` guard.
const _ROUTING_TOOL_NAMES = new Set(['hand_off_to', 'dispatch_to', 'run_worker']);
// Read-only file tools the commander uses to inform routing (e.g. reading the
// target agent's agent.json before hand_off_to). Routing support, not
// user-visible "real work", so they don't by themselves keep the freeze path.
const _ROUTING_SUPPORT_TOOL_NAMES = new Set(['read_files', 'search_files', 'grep_files']);

// True when a silent turn's process trail (one `dataset.eventName` per line, ''
// for non-tool lines) is nothing but routing: at least one delegation tool, and
// every other line is that delegation, a routing-support read, or a non-tool
// line (progress / thinking / context / runtime). Such a trail is dropped like
// an empty turn instead of frozen into a redundant process-only bubble. Any real
// work (plan_set, write_file, bash, generate_image, …) makes it NOT routing-only,
// so the freeze path still preserves it. Mirror of bus.ts's ProcessItem version.
function _isRoutingOnlyEventNames(eventNames) {
  if (!Array.isArray(eventNames)) return false;
  let sawRoutingTool = false;
  for (const raw of eventNames) {
    const name = String(raw || '');
    if (_ROUTING_TOOL_NAMES.has(name)) { sawRoutingTool = true; continue; }
    if (!name) continue; // non-tool line (progress / context / runtime / thinking)
    if (_ROUTING_SUPPORT_TOOL_NAMES.has(name)) continue; // routing-support read
    return false; // a real-work tool → keep (freeze)
  }
  return sawRoutingTool;
}

function _shouldDiscardSilentPlaceholder(reason, eventNames) {
  // Explicit source semantics win over process-trail inference. A terminal
  // hand-off has already delivered the answer in the target agent's bubble,
  // regardless of which planning/prep tools ran before it.
  return reason === 'terminal_handoff' || _isRoutingOnlyEventNames(eventNames);
}

// Persisted-record variant of `_isRoutingOnlyEventNames`: reads each stored
// ProcessItem's tool name (`{type:'event', event}` / `{type:'progress'}`).
function _isRoutingOnlyProcessItems(processItems) {
  if (!Array.isArray(processItems) || !processItems.length) return false;
  return _isRoutingOnlyEventNames(processItems.map((item) => {
    if (!item || typeof item !== 'object') return '';
    return item.event ? _processEventName(item.event) : '';
  }));
}

// A successful hand_off_to is stronger than the routing-only heuristic: by
// contract the target agent's bubble is the final delivery, so an empty
// commander tail is redundant even when its process trail also contains prep,
// planning attempts, or other control-plane tools. This full-event predicate is
// used for legacy jsonl records written before the bus started carrying the
// explicit `turn_silent.reason='terminal_handoff'` signal.
function _processItemsContainSuccessfulTerminalHandoff(processItems) {
  if (!Array.isArray(processItems) || !processItems.length) return false;
  return processItems.some((item) => {
    const evt = item && typeof item === 'object' ? item.event : null;
    if (_processEventName(evt) !== 'hand_off_to') return false;
    const data = evt && typeof evt.data === 'object' ? evt.data : {};
    const phase = String(data.phase || data.status || '').toLowerCase();
    // In-process tool results use phase=end + isError. CLI-backed tools use
    // phase=result. A nameless legacy event has no completion proof and stays
    // on the conservative path.
    return (phase === 'end' || phase === 'result') && data.isError !== true;
  });
}

// A persisted commander record that ONLY routed: a routing-only process trail
// (a delegation call + the reads used to decide it) and no user-facing side
// effect. Its narration and pre-dispatch process are owned by the preceding seg
// bubble, so this tail record — empty text, or just an abort marker — is the same
// redundant "second commander bubble" the live turn_silent handler drops.
// History reload / session switch-back render straight from jsonl, so filter it
// here too — jsonl written before the bus-side guard (or by an un-upgraded main
// process) may still carry these whole-turn process arrays.
function _isRedundantRoutingOnlyCommanderRecord(gm) {
  if (!gm || gm.from !== 'commander') return false;
  if (_processItemsHavePublicCommentary(gm.process)) return false;
  const routingOnly = _isRoutingOnlyProcessItems(gm.process);
  const terminalHandoff = _processItemsContainSuccessfulTerminalHandoff(gm.process);
  if (!routingOnly && !terminalHandoff) return false;
  // Never drop a record that carries a user-facing side effect.
  if (gm.form
      || (Array.isArray(gm.produced) && gm.produced.length)
      || _normalizeCreatedAgents(gm) || _normalizeCreatedSkills(gm)
      || (Array.isArray(gm.saved_tasks) && gm.saved_tasks.length)
      || (Array.isArray(gm.artifacts) && gm.artifacts.length)
      || (Array.isArray(gm.marketplace_requests) && gm.marketplace_requests.length)) {
    return false;
  }
  // Tool shape alone cannot prove the body is redundant. In particular, a
  // dispatch_to fan-out legitimately ends with non-empty Commander synthesis
  // while its process trail remains "routing only". Preserve all real prose;
  // the cleanup target is an empty tail (or the abort-only compatibility stub)
  // whose narration, if any, already lives in a preceding segment.
  const text = String(gm.text || '').trim();
  const abortOnly = [
    '(stopped)', '（已中断）', '(parado)', '（停止しました）',
    'Run aborted', '运行已中断', 'Execução abortada', '実行を中断しました',
  ].includes(text);
  if (text && !abortOnly) return false;
  return true;
}

// Single visibility predicate for persisted group-history records: drops
// internal commander→agent `dispatch` records AND redundant routing-only
// commander tails. Used by every history-render / reconcile / poll site so
// their record counts stay in agreement (a mismatch triggers reload loops).
function _isVisibleGroupHistoryRecord(gm) {
  return !!gm && !gm.dispatch && !_isRedundantRoutingOnlyCommanderRecord(gm);
}

function _streamingAppendProgress(
  msg,
  text,
  kindHint,
  eventName,
  lifecycleKey = '',
  lifecycleTerminal = false,
) {
  // The active work row owns liveness once process detail exists; the initial
  // three-dot placeholder is only for the short gap before the first event.
  const container = msg.querySelector('[data-role="process-container"]');
  if (container) container.style.display = '';
  const body = msg.querySelector('[data-role="process"]');
  if (!body) return;
  _bindProcessStickToBottom(body);
  const kind = kindHint || _processKindOf(text);
  _appendProcessTextLines(body, text, kind, eventName, lifecycleKey, lifecycleTerminal);
  _stickProcessBottomIfPinned(body);
  // Outer chat-history follows independently — its own sticky-bottom
  // logic respects user scroll on the conversation level.
  _stickBottomFromMsg(msg);
}

// The activity lifetime drives the elapsed clock and the below-body loading
// indicator independently of disclosure folding. Event-specific text stays
// in the chronological process body.
function _streamingUpdateActivity(msg) {
  if (!msg || msg.dataset.activityDone === '1') return;
  _hideThinking(msg);
  if (!msg.dataset.activityStart) msg.dataset.activityStart = String(Date.now());
  _streamingPaintActivityMeta(msg);
  if (!msg._activityTimer) {
    msg._activityTimer = setInterval(() => {
      // Self-clean on detach / finalize so a missed stop call can't leak
      // the interval past the bubble's lifetime.
      if (!msg.isConnected || msg.dataset.activityDone === '1') {
        clearInterval(msg._activityTimer);
        msg._activityTimer = null;
        return;
      }
      _streamingPaintActivityMeta(msg);
    }, 1000);
  }
}

function _activityMonotonicNow() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

function _streamingPaintActivityMeta(msg) {
  const wallNow = Date.now();
  const rawT0 = Number(msg.dataset.activityStart);
  const t0 = Number.isFinite(rawT0) && rawT0 > 0 ? rawT0 : wallNow;
  const wallElapsedMs = Math.max(0, wallNow - t0);
  const monotonicNow = _activityMonotonicNow();
  let clock = msg._activityClock;
  if (!clock || !Number.isFinite(clock.elapsedMs) || !Number.isFinite(clock.monotonicAt)) {
    clock = { elapsedMs: wallElapsedMs, monotonicAt: monotonicNow };
    msg._activityClock = clock;
  } else {
    const monotonicDelta = Math.max(0, monotonicNow - clock.monotonicAt);
    clock.elapsedMs = Math.max(wallElapsedMs, clock.elapsedMs + monotonicDelta);
    clock.monotonicAt = monotonicNow;
  }
  _updateStreamingRuntimeSummary(msg, null, clock.elapsedMs);
}

function _streamingStopActivity(msg) {
  if (!msg) return;
  if (msg.dataset.activityDone !== '1') _streamingPaintActivityMeta(msg);
  msg.dataset.activityDone = '1';
  if (msg._activityTimer) {
    clearInterval(msg._activityTimer);
    msg._activityTimer = null;
  }
}

function _streamingUpdateActivityFromEvent(msg) {
  _streamingUpdateActivity(msg);
}

// Cancel any rAF queued by `_streamingAppendFinalDelta`. Callers that are
// about to overwrite `[data-role="final"]` with canonical content (final
// text / error span) must call this first — otherwise the queued flush
// fires after the overwrite and either (a) wipes finalEl with empty
// markdown when streamBuf was deleted (`_streamingSetFinal` path) or
// (b) paints the half-streamed assistant text over the error span
// (`_streamingSetError` / `_streamingMarkAborted` paths).
function _cancelPendingStreamRaf(msg) {
  if (!msg) return;
  _cancelStreamingPaint(msg, 'final');
  _cancelStreamingPaint(msg, 'commentary');
  _invalidateStreamingMathPaint(msg);
}

// Paint the final reply into a streaming bubble. Caller controls whether
// to attach the archive button afterwards (not all scenes want it — skill and
// agent edit chats skip it by design).
function _streamingSetFinal(msg, text, { archive = false } = {}) {
  _hideThinking(msg);
  _completeProcessDisclosure(msg);
  const finalEl = msg.querySelector('[data-role="final"]');
  if (!finalEl) return;
  _cancelPendingStreamRaf(msg);
  // Finalization is a completion-state repaint (collapse process, replace
  // preview with canonical markdown). Do not auto-scroll here; streaming
  // deltas/progress already followed while content was growing.
  const display = _stripSurvivingStructuralBlocks(text);
  const alreadyPainted = finalEl.style.display !== 'none'
    && msg.dataset.streamPaintedDisplay === display
    && !!finalEl.querySelector('.markdown-body')
    && !finalEl.querySelector('.msg-error');
  if (!alreadyPainted) {
    _paintStreamingFinalMarkdown(msg, finalEl, display);
  }
  _releaseStreamingMarkdown(finalEl);
  finalEl.style.display = '';
  msg.dataset.finalText = display || '';
  delete msg.dataset.streamBuf;
  delete msg.dataset.streamDisplay;
  delete msg._processDisplayContext;
  _attachAssistantActions(msg, () => msg.dataset.finalText || '', { archive });

  // Preserve the live preview line (keeps the full trace) — just freeze it.
  const live = msg.querySelector('.stream-process-live');
  if (live) {
    live.classList.remove('stream-process-live');
    live.textContent = t('chat.stream_done');
  }

  // The terminal reply closes the chronological work stream, including when
  // its body started streaming before the turn finished.
}

// Seal the current commentary row at the commentary → final boundary. Current
// producers have already streamed the text into its chronological position;
// the fallback in `_streamingFinalizeCommentary` covers older producers that
// emit only the aggregate boundary. Idempotence protects reconnect/replay.
function _isRepeatedPriorTurnCommentary(msg, commentary) {
  const text = String(commentary || '').trim();
  const turnId = String(msg?.dataset?.turnId || '');
  const actorId = String(msg?.dataset?.fromActor || '');
  if (!text || !turnId || !actorId) return false;

  for (let prev = _previousChatMessage(msg); prev; prev = _previousChatMessage(prev)) {
    if (!_hasChatMessageClass(prev, 'assistant')) continue;
    if (String(prev.dataset?.turnId || '') !== turnId) break;
    if (String(prev.dataset?.fromActor || '') !== actorId) continue;
    if (prev.dataset?.finalized !== '1') continue;
    return String(prev.dataset?.finalText || '').trim() === text;
  }
  return false;
}

function _streamingFinalizeCommentary(msg, text) {
  if (!msg || msg.dataset.commentaryFinalized === '1') return;
  msg.dataset.commentaryFinalized = '1';

  const commentary = typeof text === 'string' && text.length
    ? text
    : (msg._commentaryBuf || msg.dataset.streamBuf || '');
  // A commander hand-off can split one backend turn into multiple visible
  // segments. On recovery, the commentary-finalized event for the first
  // segment may be replayed after the next placeholder has already opened.
  // Do not paint that same commentary into a second bubble. Current streams
  // already render commentary in chronological position; the fallback below
  // is only for older producers that emit the boundary without live deltas.
  if (msg.dataset.commentaryStreamed !== '1'
      && commentary
      && !(msg._narration || []).some((item) => item.seg === _rowSegmentIndex(msg)
        && item.text === commentary.trim())
      && !_isRepeatedPriorTurnCommentary(msg, commentary)) {
    _streamingAppendCommentaryDelta(msg, commentary);
  }
  _sealStreamingCommentary(msg);

  _cancelPendingStreamRaf(msg);
  msg.dataset.streamBuf = '';
  msg.dataset.finalText = '';
  delete msg.dataset.streamDisplay;
  delete msg.dataset.streamPaintedDisplay;
  delete msg.dataset.streamPhase;
  const finalEl = msg.querySelector('[data-role="final"]');
  if (finalEl) {
    finalEl.innerHTML = '';
    finalEl.style.display = 'none';
  }
}

// Retries replace only the failed invocation's body suffix. Replayed reset
// events are harmless; process rows, earlier body text and message identity stay.
function _streamingDiscardDraft(msg, text, keepChars) {
  const draft = typeof text === 'string' ? text : '';
  const current = msg?.dataset?.streamBuf || '';
  if (!draft || !Number.isSafeInteger(keepChars) || keepChars < 0
      || current.length !== keepChars + draft.length || !current.endsWith(draft)) return;
  _cancelPendingStreamRaf(msg);
  const remaining = current.slice(0, -draft.length);
  msg.dataset.streamBuf = remaining;
  msg.dataset.finalText = remaining;
  delete msg.dataset.streamDisplay;
  delete msg.dataset.streamPaintedDisplay;
  delete msg.dataset.streamPhase;
  const finalEl = msg.querySelector('[data-role="final"]');
  if (finalEl) {
    _releaseStreamingMarkdown(finalEl);
    _paintStreamingFinalMarkdown(msg, finalEl, _streamingDisplayText(remaining));
    finalEl.style.display = remaining ? '' : 'none';
  }
}

function _streamingSetError(msg, text) {
  _hideThinking(msg);
  _completeProcessDisclosure(msg);
  _cancelPendingStreamRaf(msg);
  msg.dataset.failed = '1';
  // Freeze the live preview line so it stops looking like it's still streaming.
  const live = msg.querySelector('.stream-process-live');
  if (live) {
    live.classList.remove('stream-process-live');
    live.textContent = (live.textContent || '').replace(/^◐ /, '◯ ') || t('chat.stream_done');
  }
  // On error we also preserve the accumulated process info: if the
  // body is non-empty we display it (matching _streamingSetFinal /
  // _streamingMarkAborted), so the user no longer has to reopen the
  // conversation to see it backfilled from the persisted
  // message.process.
  const details = msg.querySelector('.stream-process');
  if (details) {
    const body = details.querySelector('.stream-process-body');
    const hasProcess = !!body && body.children.length > 0;
    if (hasProcess) details.style.display = '';
  }
  const finalEl = msg.querySelector('[data-role="final"]');
  if (!finalEl) return;
  // Preserve any partial reply that streamed in before the error so the
  // user keeps the assistant's in-flight prose / process info, then append
  // the error pill underneath. Without this, mid-stream errors wipe the
  // visible turn entirely and the user only sees the error pill.
  const partial = String(msg.dataset.streamBuf || '');
  let display = '';
  if (partial) {
    display = _stripSurvivingStructuralBlocks(partial);
    if (display) {
      msg.dataset.finalText = display;
    }
  }
  const errPill = `<div class="msg-error" style="color:var(--danger);margin-top:6px">${escapeHtml(t('chat.send_failed', { msg: text }))}</div>`;
  if (display) {
    // Keep the last rendered formulas visible while the complete partial
    // reply is typeset offscreen. Show the failure immediately; never expose
    // raw TeX by typesetting a replacement on the live message element.
    if (_streamMathSignatureForText(display) && typeof typesetMathHtml === 'function') {
      finalEl.querySelector?.('.msg-error')?.remove();
      finalEl.insertAdjacentHTML('beforeend', errPill);
    }
    _paintStreamingFinalMarkdown(msg, finalEl, display, { suffixHtml: errPill });
  } else {
    finalEl.innerHTML = errPill;
  }
  finalEl.style.display = '';
  delete msg.dataset.streamBuf;
  delete msg._processDisplayContext;
  _releaseStreamingMarkdown(finalEl);
  _attachFailedAssistantActions(msg, () => _messageTextForActions(msg, msg.dataset.finalText || ''));
}

// Mark the assistant bubble as user-interrupted. Process commentary stays in
// the chronological process pane, but an incomplete final-answer preview is
// replaced by one unambiguous status. The persisted turn-end message performs
// the same replacement after the main process finishes unwinding.
function _streamingMarkAborted(msg) {
  _hideThinking(msg);
  _completeProcessDisclosure(msg);
  _cancelPendingStreamRaf(msg);
  msg.dataset.interrupted = '1';
  delete msg._processDisplayContext;
  // Freeze any live preview line so it's not misread as still generating.
  const live = msg.querySelector('.stream-process-live');
  if (live) {
    live.classList.remove('stream-process-live');
    live.textContent = (live.textContent || '').replace(/^◐ /, '◯ ') || t('chat.stream_interrupted_line');
  }
  const interruptedText = t('chat.interrupted');
  const finalEl = msg.querySelector('[data-role="final"]');
  if (finalEl) {
    _paintStreamingFinalMarkdown(msg, finalEl, interruptedText);
    _releaseStreamingMarkdown(finalEl);
    finalEl.style.display = '';
  }
  msg.dataset.finalText = interruptedText;
  delete msg.dataset.streamBuf;
  delete msg.dataset.streamDisplay;
  delete msg.dataset.streamPhase;
  // Clean up the marker written by earlier renderer builds if this live row
  // survived a reconnect into the upgraded renderer.
  msg.querySelector('.stream-aborted-note')?.remove();
  const details = msg.querySelector('.stream-process');
  if (details) details.style.display = '';
  _attachInterruptedAssistantActions(
    msg,
    () => _messageTextForActions(msg, msg.dataset.finalText || msg.dataset.streamBuf || ''),
    { archive: false },
  );
}

async function _settleFinishedConversationDisplay(cid, wasAborted) {
  const container = document.getElementById('chat-history');
  const unresolved = Array.from(container?.querySelectorAll?.(
    '.chat-message[data-from-actor]:not([data-msg-id]):not([data-frozen-silent="1"])',
  ) || []).some((row) => {
    const body = row.querySelector('[data-role="final"]');
    const process = row.querySelector('[data-role="process"]');
    return (body?.textContent || '').trim() || process?.children.length;
  });
  if (wasAborted || !unresolved) {
    _settleDanglingActorPlaceholders(cid, { preserveProcess: wasAborted });
    return;
  }
  // Transport completion does not prove that its terminal message reached the
  // DOM. Reconcile through durable history before retiring any readable row.
  const recovered = await _recoverObservedConversationHistory(cid);
  if (cid !== currentCid || document.getElementById('chat-history') !== container
      || pendingConvs.has(cid) || isGroupConversationBusy(cid)) return;
  // A failed read or a page without the terminal record is not permission to
  // erase the user's streamed reply. Preserve unconfirmed content in both cases.
  _settleDanglingActorPlaceholders(cid, { preserveProcess: true });
  if (!recovered) _convLog.warn('stream completion has unconfirmed display content', { failure_stage: 'terminal_reconcile' });
}

function _finishStreamingMsg(cid) {
  _liveDisplayWatermarks.delete(cid);
  // A completed background task still needs its canonical reply displayed on
  // return. Transport cleanup is not a transcript-reconciliation boundary.
  const wasAborted = pendingConvs.get(cid)?.aborted === true;
  // The turn is over: a user-initiated stop already consumed its snapshot, and
  // any other ending means the message was answered. Keeping it would let a
  // later stop hand back a message that belongs to a finished turn.
  if (typeof _clearSentComposerSnapshot === 'function') _clearSentComposerSnapshot(cid);
  _stopRuntimeActorRecovery(cid);
  _stopGroupEventObserver(cid);
  _lastGroupWorkEventAt.delete(cid);
  pendingConvs.delete(cid);
  if (isGroupConversationBusy(cid)) startPolling(cid);
  else stopPolling(cid);
  _updateConvSidebarBadge(cid, false);
  // Settle any actor placeholder that streaming created but `message`
  // event never consumed (cid race / actor not yet identified when the
  // controller minted its bubble / streaming buf accumulated before
  // _ensureActorPlaceholder registered it). Without this, a placeholder
  // with raw streamBuf survives turn-end and renders as a stray "extra
  // commander bubble" filled with un-stripped `<<<skill-file>>>` /
  // `<skill>` body content next to the real reply. The `_streamingSetFinal`
  // path inside `_settleDanglingActorPlaceholders` runs the chokepoint
  // strip so the residue is filtered, then the bubble either inherits
  // the cleaned content or is removed entirely if both process + final
  // were empty.
  if (cid === currentCid) {
    // Primary sends and observer recovery share this settlement path. Only
    // the conversation that owns the mounted transcript may release its pin.
    _setChatScrollOffset(false, document.getElementById('chat-history'));
    const settling = _settleFinishedConversationDisplay(cid, wasAborted);
    _updateConvSendUI(cid);
    return settling;
  }
}

function _scrollToMessageTopNow(msgEl, container) {
  if (!msgEl || !container) return;
  // Reserve only enough margin so the floating delete button
  // (top:20px + ~33px tall) doesn't sit flush against the message;
  // a larger blank exposes the previous message and feels noisy.
  // 24px lines up with the bottom of the delete button.
  const offset = _messageOffsetInHistory(container, msgEl) + container.scrollTop - 24;
  // Force auto behavior so the jump is immediate — the CSS default of
  // scroll-behavior:smooth would otherwise animate and get interrupted by
  // streaming DOM mutations that land during the scroll.
  const prev = container.style.scrollBehavior;
  container.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(container);
  container.scrollTop = offset;
  requestAnimationFrame(() => {
    container.style.scrollBehavior = prev || '';
  });
}

function _pinMessageToTopWithDynamicSpacer(msgEl, container) {
  if (!msgEl || !container) return;
  // Fresh tasks enter the conversation with skipLoad=true, so they do not
  // pass through history hydration (which normally binds message-list wheel,
  // touch, and scroll gestures). Bind the surface before activating the
  // send-time spacer; otherwise its artificial pin cannot be released until
  // the stream terminates.
  _bindStickToBottom(container);
  // Start from a clean generation. The pin is intentionally delayed for two
  // frames so layout can settle, but the stream can also finish or the user
  // can switch tasks during that delay. `_setChatScrollOffset(false)` bumps
  // the epoch, making both callbacks harmless even when a test/runtime cannot
  // cancel an already-queued animation frame.
  _setChatScrollOffset(false, container);
  const epoch = Number(container._scrollPinScheduleEpoch || 0);
  container._scrollPinTargetTop = container.scrollTop;
  container._stickyEnabled = false;
  container._scrollPinOuterRaf = requestAnimationFrame(() => {
    if (Number(container._scrollPinScheduleEpoch || 0) !== epoch) return;
    container._scrollPinOuterRaf = null;
    container._scrollPinInnerRaf = requestAnimationFrame(() => {
      if (Number(container._scrollPinScheduleEpoch || 0) !== epoch) return;
      container._scrollPinInnerRaf = null;
      if (!msgEl.isConnected || !container.isConnected) return;
      _setChatScrollOffset(true, container, msgEl);
      _scrollToMessageTopNow(msgEl, container);
      // Store Chromium's resolved position after the spacer and explicit
      // pin have both landed. A queued `scroll` event compares against this
      // value, so layout clamping/rounding cannot mistake our own pin for a
      // user gesture and immediately tear the spacer back down.
      container._scrollPinTargetTop = Number(container.scrollTop || 0);
    });
  });
}

// ─── Generic chat controller ─────────────────────────────────────────────
// Encapsulates the shared send/stream/abort/scroll pipeline so different
// scenes (main conversation, skill-edit inline chat, agent-edit inline chat)
// can share one implementation. Per-scene differences are expressed via the
// `config` arg, not by forking the code.
//
// config shape:
//   historyEl:       HTMLElement   — where messages render
//   inputEl:         HTMLTextArea  — the send textarea
//   sendBtnEl:       HTMLElement   — send/stop button
//   getCurrentId():  returns the target id (cid / skill id / agent id)
//   isRenderTargetActive(id): (optional) whether this target currently owns the mounted history
//   streamEndpoint(id): returns the URL string for the streaming POST
//   historyEndpoint(id): returns the URL for GET history
//   clearEndpoint(id):   (optional) URL for DELETE history
//   features: {
//     archive:    bool  // attach archive button on final
//     scrollPin:  bool  // pin newly-sent user message to top of viewport
//     actorIdentity: bool // group-chat only: wait for actor before showing placeholder
//     messageActions: 'all' | 'errors-only' // edit chats keep only retry + feedback on failures
//   }
//   hooks: {
//     beforeSend(content, id)     → transformedContent | null   // cancel by returning null
//     buildExtraBody(content, id, { pending, hasQueue }) → object | null
//       Optional field: model_text. UI renders content, while the backend can
//       send model_text to the model.
//     onUserAppended(userMsgEl, content, id)
//     onAssistantStart(msgEl, id)
//     onStreamEvent(ev, msgEl, id)   // extra side-effects per event
//     onFinal(ev, msgEl, id)         // e.g. refresh skill view, update agent fields
//     onError(text, msgEl, id)
//     onAbort(msgEl, id)
//     onDone(msgEl, id, { aborted, errored })
//     onHistoryLoaded(history, conversationMeta, id)
//     appendHistoryMessage(message, autoScroll, id)  // default uses global appendChatMessage
//   }
//
// Returns { loadHistory, send, abort, clear, isBusy }
function createChatController(config) {
  const skillEdit = config.queue?.keyPrefix === 'skill';
  const features = {
    archive: false,
    scrollPin: true,
    bindInput: true,
    queue: false,
    actorIdentity: false,
    messageActions: 'all',
    ...(config.features || {}),
  };
  const hooks = config.hooks || {};
  let pending = null;   // { controller, msgEl, userMsgEl, aborted, errored }

  const historyEl = typeof config.historyEl === 'string'
    ? document.getElementById(config.historyEl)
    : config.historyEl;
  const inputEl = typeof config.inputEl === 'string'
    ? document.getElementById(config.inputEl)
    : config.inputEl;
  const sendBtnEl = typeof config.sendBtnEl === 'string'
    ? document.getElementById(config.sendBtnEl)
    : config.sendBtnEl;
  let idlePlaceholder = inputEl ? (composerPlaceholder(inputEl) || '') : '';

  // ── Optional queue module (features.queue enabled) ──────────────────
  // Mirrors the main-chat queue (stacked while a reply is streaming,
  // drained on done, drag-reorderable, edit-in-place). Storage is per
  // (keyPrefix, currentId) in localStorage so navigating between
  // skills/agents keeps each queue isolated.
  const qCfg = config.queue || null;
  const qEls = features.queue && qCfg ? {
    panel: typeof qCfg.panelId === 'string' ? document.getElementById(qCfg.panelId) : null,
    list:  typeof qCfg.listId  === 'string' ? document.getElementById(qCfg.listId)  : null,
    count: typeof qCfg.countId === 'string' ? document.getElementById(qCfg.countId) : null,
  } : null;
  const qKeyPrefix = qCfg?.keyPrefix || 'ctrl';
  const _qStorageKey = (id) => `queue_${qKeyPrefix}:${id}`;
  const _qCache = new Map();   // id → array

  function _qLoad(id) {
    if (!id) return [];
    try {
      const raw = localStorage.getItem(_qStorageKey(id));
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }
  function _qSave(id, arr) {
    if (!id) return;
    try {
      if (arr.length) localStorage.setItem(_qStorageKey(id), JSON.stringify(arr));
      else localStorage.removeItem(_qStorageKey(id));
    } catch {}
  }
  function _qGet(id) {
    if (!id) return [];
    if (!_qCache.has(id)) _qCache.set(id, _qLoad(id));
    return _qCache.get(id);
  }
  function _qEditingItem(id) {
    return _qGet(id).find(item => (
      item
      && item.composer_edit
      && typeof item.composer_edit === 'object'
    )) || null;
  }
  function _extraBodyWithoutModelText(extraBody) {
    if (!extraBody || typeof extraBody !== 'object') return undefined;
    const body = { ...extraBody };
    delete body.model_text;
    if (skillEdit) delete body.import_metadata_id;
    return Object.keys(body).length ? body : undefined;
  }
  function enqueue(content, meta = {}) {
    if (!features.queue) return false;
    const id = config.getCurrentId();
    if (!id) return false;
    const q = _qGet(id);
    q.push({
      id: `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      content, meta,
    });
    _qSave(id, q);
    renderQueue();
    return true;
  }
  function _qRemove(qid) {
    const id = config.getCurrentId(); if (!id) return;
    const q = _qGet(id);
    const idx = q.findIndex(m => m.id === qid);
    if (idx < 0) return;
    q.splice(idx, 1);
    _qSave(id, q);
    renderQueue();
  }
  function _qReorder(fromIdx, toIdx) {
    const id = config.getCurrentId(); if (!id) return;
    const q = _qGet(id);
    if (fromIdx < 0 || fromIdx >= q.length) return;
    toIdx = Math.max(0, Math.min(q.length, toIdx));
    const [item] = q.splice(fromIdx, 1);
    q.splice(fromIdx < toIdx ? toIdx - 1 : toIdx, 0, item);
    _qSave(id, q);
    renderQueue();
  }
  function _qDispatchNext() {
    if (!features.queue) return;
    const id = config.getCurrentId(); if (!id) return;
    if (pending) return;
    const q = _qGet(id);
    if (!q.length) return;
    // The composer owns this queue until the edit is committed or cancelled.
    // Blocking the entire queue preserves FIFO ordering even when the edited
    // item is not currently at the head.
    if (_qEditingItem(id)) return;
    // Preserve edit-chat queue entries when credentials/configuration become
    // unavailable while another response is running.
    if (!ensureModelConfigured()) return;
    const next = q.shift();
    _qSave(id, q);
    renderQueue();
    send(next.content, next.meta && next.meta.extraBody ? next.meta.extraBody : undefined);
  }
  function renderQueue() {
    if (!features.queue || !qEls || !qEls.panel || !qEls.list) return;
    const id = config.getCurrentId();
    const q = id ? _qGet(id) : [];
    const editing = id ? !!_qEditingItem(id) : false;
    const visible = q
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !(item && item.composer_edit));
    if (qEls.count) qEls.count.textContent = String(visible.length);
    if (!visible.length) {
      qEls.panel.style.display = 'none';
      qEls.list.innerHTML = '';
      return;
    }
    qEls.panel.style.display = '';
    qEls.list.innerHTML = visible.map(({ item, index }) => {
      const preview = escapeHtml((item.content || '').replace(/\s+/g, ' ')).slice(0, 200);
      return `
        <div class="chat-queue-item" draggable="${editing ? 'false' : 'true'}" data-qid="${item.id}" data-idx="${index}">
          <div class="chat-queue-drag" title="${escapeHtml(t('chat.queue_drag_title'))}">⋮⋮</div>
          <div class="chat-queue-text">${preview}</div>
          <div class="chat-queue-actions">
            <button class="chat-queue-btn" data-act="edit"${editing ? ' disabled' : ''}>${escapeHtml(t('chat.queue_edit'))}</button>
            <button data-action-tooltip class="chat-queue-btn danger" data-act="del" aria-label="${escapeHtml(t('common.remove'))}">×</button>
          </div>
        </div>`;
    }).join('');
    _wireQueueItemEvents();
  }
  function _wireQueueItemEvents() {
    if (!qEls?.list) return;
    qEls.list.querySelectorAll('.chat-queue-btn[data-act="del"]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const qid = btn.closest('.chat-queue-item')?.dataset.qid;
        if (qid) _qRemove(qid);
      });
    });
    qEls.list.querySelectorAll('.chat-queue-btn[data-act="edit"]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const row = btn.closest('.chat-queue-item');
        if (row) _qStartEdit(row);
      });
    });
    let dragEl = null;
    qEls.list.querySelectorAll('.chat-queue-item').forEach((row) => {
      row.addEventListener('dragstart', (e) => {
        dragEl = row; row.classList.add('dragging');
        try {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', row.dataset.qid || '');
        } catch {}
      });
      row.addEventListener('dragend', () => {
        row.classList.remove('dragging');
        qEls.list.querySelectorAll('.drop-target').forEach(el => el.classList.remove('drop-target'));
        dragEl = null;
      });
      row.addEventListener('dragover', (e) => {
        if (!dragEl || dragEl === row) return;
        e.preventDefault();
        qEls.list.querySelectorAll('.drop-target').forEach(el => el.classList.remove('drop-target'));
        row.classList.add('drop-target');
      });
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        if (!dragEl || dragEl === row) return;
        const fromIdx = parseInt(dragEl.dataset.idx, 10);
        let toIdx = parseInt(row.dataset.idx, 10);
        const rect = row.getBoundingClientRect();
        if (e.clientY > rect.top + rect.height / 2) toIdx += 1;
        row.classList.remove('drop-target');
        if (Number.isInteger(fromIdx) && Number.isInteger(toIdx)) _qReorder(fromIdx, toIdx);
      });
    });
  }
  function _qStartEdit(row) {
    const id = config.getCurrentId(); if (!id) return;
    const qid = row.dataset.qid;
    const item = _qGet(id).find(m => m.id === qid);
    if (!item || !inputEl || _qEditingItem(id)) return;
    item.composer_edit = {
      previous_input: composerText(inputEl) || '',
      draft_content: item.content || '',
    };
    _qSave(id, _qGet(id));
    composerSetText(inputEl, item.content || '');
    autoGrow(inputEl, 160);
    renderQueue();
    _updateSendUI();
    inputEl.focus();
    composerSetSelection(inputEl, composerText(inputEl).length, composerText(inputEl).length);
  }
  function _qRestoreEditingInput(id) {
    const item = id ? _qEditingItem(id) : null;
    if (!item || !inputEl) return;
    const draftContent = typeof item.composer_edit.draft_content === 'string'
      ? item.composer_edit.draft_content
      : (item.content || '');
    composerSetText(inputEl, draftContent);
    autoGrow(inputEl, 160);
  }
  function _qFinishEdit(content) {
    const id = config.getCurrentId(); if (!id) return false;
    const item = _qEditingItem(id);
    if (!item) return false;
    const shouldCommit = typeof content === 'string';
    const nextContent = shouldCommit ? content.trim() : '';
    if (shouldCommit && !nextContent) return false;

    const previousInput = typeof item.composer_edit.previous_input === 'string'
      ? item.composer_edit.previous_input
      : '';
    if (shouldCommit) {
      item.content = nextContent;
      if (item.meta?.extraBody && (Object.prototype.hasOwnProperty.call(item.meta.extraBody, 'model_text')
        || (skillEdit && Object.prototype.hasOwnProperty.call(item.meta.extraBody, 'import_metadata_id')))) {
        item.meta = {
          ...item.meta,
          extraBody: _extraBodyWithoutModelText(item.meta.extraBody) || {},
        };
      }
    }
    delete item.composer_edit;
    _qSave(id, _qGet(id));
    if (inputEl) {
      composerSetText(inputEl, previousInput);
      autoGrow(inputEl, 160);
    }
    renderQueue();
    _updateSendUI();
    _qDispatchNext();
    return true;
  }

  function isBusy() { return !!pending; }

  async function _retryFailedEditMessage(msgDiv) {
    if (!msgDiv) return;
    const userMsgEl = _findUserMessageForRetry(msgDiv);
    const payload = _retryPayloadFromUserMessage(userMsgEl);
    if (!payload) {
      await uiAlert(t('chat.retry_no_source'));
      return;
    }
    if (skillEdit && userMsgEl.dataset.retryImportMetadataId) {
      payload.extra = { ...payload.extra, import_metadata_id: userMsgEl.dataset.retryImportMetadataId };
    }
    const hasQueue = features.queue && _qGet(config.getCurrentId()).length > 0;
    if ((pending || hasQueue) && features.queue) {
      enqueue(payload.content, payload.extra ? { extraBody: payload.extra } : {});
    } else {
      await send(payload.content, payload.extra);
    }
  }

  function _updateSendUI() {
    // When the scene owns its input wiring (features.bindInput=false), leave
    // send-button state to the caller — their own _updateXxx logic is
    // authoritative (queue-aware, multi-cid etc.).
    if (!features.bindInput) return;
    if (!sendBtnEl) return;
    const editing = !!_qEditingItem(config.getCurrentId());
    const busy = !!pending && !editing;
    // `.aborting` is the "stop clicked, stream not yet unwound" lock. While
    // set, keep the send-style + disabled appearance so the click feels
    // immediate; it self-clears once the stream truly ends (busy === false).
    if (sendBtnEl.classList.contains('aborting')) {
      if (pending && !editing) return;
      sendBtnEl.classList.remove('aborting');
    }
    sendBtnEl.classList.toggle('streaming', busy);
    sendBtnEl.disabled = false;
    const labelKey = editing ? 'chat.queue_save' : busy ? 'chat.stop_reply' : 'chat.send_title';
    sendBtnEl.setAttribute('data-i18n-aria-label', labelKey);
    sendBtnEl.setAttribute('aria-label', t(labelKey));
    if (inputEl) {
      const replyingText = t('chat.replying');
      if (editing) {
        composerSetPlaceholder(inputEl, t('chat.queue_editing_placeholder'));
      } else if (busy) {
        if (composerPlaceholder(inputEl) && composerPlaceholder(inputEl) !== replyingText) {
          idlePlaceholder = composerPlaceholder(inputEl);
        }
        composerSetPlaceholder(inputEl, replyingText);
      } else {
        composerSetPlaceholder(inputEl, idlePlaceholder || composerPlaceholder(inputEl));
      }
    }
  }

  function _appendHistoryMessage(message, autoScroll, cid, msgIndex) {
    if (typeof hooks.appendHistoryMessage === 'function') {
      return hooks.appendHistoryMessage(message, autoScroll, config.getCurrentId());
    }
    // Default renderer — reuses the main-chat bubble so skills/agents look
    // identical out of the box. Archive defaults to scene's features flag.
    return appendChatMessage(message, autoScroll, {
      container: historyEl,
      archive: features.archive,
      cid: cid || config.getCurrentId(),
      messageActions: features.messageActions,
      skillImportMetadata: skillEdit,
      ...(features.messageActions === 'errors-only'
        ? { failedRetryHandler: _retryFailedEditMessage, feedbackConversationId: '' }
        : {}),
      ...(typeof msgIndex === 'number' ? { msgIndex } : {}),
    });
  }

  async function loadHistory() {
    const id = config.getCurrentId();
    if (!id) return;
    historyEl.innerHTML = `<div class="empty">${escapeHtml(t('chat.loading'))}</div>`;
    try {
      const res = await apiFetch(config.historyEndpoint(id));
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'load failed');
      const history = data.history || data.messages || [];
      if (!history.length) {
        historyEl.innerHTML = `<div class="empty">${escapeHtml(t('chat.empty'))}</div>`;
      } else {
        historyEl.innerHTML = '';
        history.forEach((msg, idx) => _appendHistoryMessage(msg, false, id, idx));
      }
      _scrollToBottomNoAnim(historyEl);
      if (features.queue) {
        _qRestoreEditingInput(id);
        renderQueue();
        _updateSendUI();
      }
      if (hooks.onHistoryLoaded) hooks.onHistoryLoaded(history, data.conversation || null, id);
    } catch (e) {
      historyEl.innerHTML = `<div class="empty">${escapeHtml(t('chat.load_failed', { msg: e.message || '' }))}</div>`;
    }
  }

  async function send(rawContent, extraBody) {
    if (pending) return { started: false, aborted: false, errored: false, reason: 'busy' };
    const id = config.getCurrentId();
    if (!id) return { started: false, aborted: false, errored: false, reason: 'missing_id' };
    let content = (rawContent || '').trim();
    if (!content) return { started: false, aborted: false, errored: false, reason: 'empty' };
    // Gate every chat-controller send on model config — covers the normal
    // conversation flow plus skill/agent edit chats, and also catches queue
    // drains and auto-seed sends (e.g. skills.js 'autoSeed').
    if (!ensureModelConfigured()) {
      return { started: false, aborted: false, errored: false, reason: 'model_not_configured' };
    }
    if (hooks.beforeSend) {
      const transformed = await hooks.beforeSend(content, id);
      if (transformed === null || transformed === undefined) {
        return { started: false, aborted: false, errored: false, reason: 'cancelled_by_hook' };
      }
      content = transformed;
    }

    const attachmentsForBubble = Array.isArray(extraBody && extraBody.attachments)
      ? extraBody.attachments
      : undefined;
    const attachmentCidForBubble = typeof extraBody?.attachment_cid === 'string'
      ? extraBody.attachment_cid
      : undefined;
    const referencesForBubble = Array.isArray(extraBody?.references)
      ? extraBody.references
      : undefined;
    const modelTextForBubble = typeof extraBody?.model_text === 'string' && extraBody.model_text
      ? extraBody.model_text
      : undefined;
    // Identity for the optimistic bubble, echoed back on the persisted record
    // so `_claimPersistedUserMessage` can claim this exact node. The old
    // "last user bubble without an id" guess mis-claimed whenever two sends
    // raced (queue drain, retry) — see _newClientMsgId.
    const clientMsgId = _newClientMsgId();
    let userMsgEl = features.optimisticUserBubble === false
      ? null
      : _appendHistoryMessage(
        {
          role: 'user',
          content,
          // Match server's `nowIso()` format (local-time, second-precision).
          // Using `new Date().toISOString()` here would ms-bump the user
          // bubble past the server-stamped agent reply within the same
          // second and `_insertByTimestamp` would render the agent's
          // reply before the user message.
          time: nowIsoLocal(),
          _client_msg_id: clientMsgId,
          ...(attachmentsForBubble ? { attachments: attachmentsForBubble } : {}),
          ...(attachmentCidForBubble ? { attachment_cid: attachmentCidForBubble } : {}),
          ...(referencesForBubble ? { references: referencesForBubble } : {}),
          ...(modelTextForBubble ? { model_text: modelTextForBubble } : {}),
          ...(skillEdit && extraBody?.import_metadata_id ? { import_metadata_id: extraBody.import_metadata_id } : {}),
        },
        false,
        id,
      );
    if (userMsgEl) {
      userMsgEl.dataset.clientMsgId = clientMsgId;
      if (hooks.onUserAppended) hooks.onUserAppended(userMsgEl, content, id);
    }

    const msgEl = _createStreamingAssistantMessage(historyEl, {
      hiddenUntilActor: !!features.actorIdentity,
      messageActions: features.messageActions,
      ...(features.messageActions === 'errors-only'
        ? { failedRetryHandler: _retryFailedEditMessage, feedbackConversationId: '' }
        : {}),
    });
    // On send, pin the user's message to the top while the dynamic spacer
    // can absorb reply growth. Once the spacer is consumed, live output
    // follows downward again unless the user has manually scrolled away.
    // Paired with a dynamic tail spacer so even short messages can be
    // scrolled to the top; the controller is responsible for toggling it
    // so each scene doesn't copy-paste the same logic.
    // Programmatic sends (e.g. delete-file-confirm auto-trigger) can set
    // `data-suppress-scroll-pin="1"` on the history container to skip the
    // pin once; without this the historic bubbles get pushed out of view
    // by the spacer and the user sees a "messages disappeared" flash.
    const suppressPin = historyEl.dataset.suppressScrollPin === '1';
    const controller = new AbortController();
    pending = {
      controller,
      msgEl,
      userMsgEl,
      aborted: false,
      errored: false,
    };
    // Edit chats do not have the group bus's actor-start event. Start their
    // liveness/runtime clock at send time so the live bubble uses the same
    // elapsed-time surface as the main conversation, including abort/error
    // paths that may finish before a terminal backend receipt arrives.
    if (!features.actorIdentity && typeof msgEl?.querySelector === 'function') {
      _streamingUpdateActivity(msgEl, t('chat.activity_working'));
    }
    let terminalResult = { started: true, aborted: false, errored: false };
    let requestDispatched = false;
    try {
      if (hooks.onAssistantStart) hooks.onAssistantStart(msgEl, id);
      if (suppressPin) delete historyEl.dataset.suppressScrollPin;
      if (features.scrollPin && !suppressPin && userMsgEl) {
        _pinMessageToTopWithDynamicSpacer(userMsgEl, historyEl);
      }
      _updateSendUI();
      const endpoint = config.streamEndpoint(id);
      const body = JSON.stringify({ content, ...(extraBody || {}), client_msg_id: clientMsgId });
      requestDispatched = true;
      hooks.onRequestDispatched?.(clientMsgId);
      const res = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
      if (res.streamNotDispatched === true) requestDispatched = false;
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      const maybeYieldToPaint = _makeStreamPaintYield(() => {
        const active = typeof config.isRenderTargetActive !== 'function' || config.isRenderTargetActive(id);
        return active && _conversationWindowActive && document.visibilityState !== 'hidden' && !_offViewLiveDisplayDirty.has(id);
      });
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const rawEvent = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLines = rawEvent.split('\n')
            .filter(l => l.startsWith('data:'))
            .map(l => l.slice(5).trimStart());
          if (!dataLines.length) continue;
          try {
            const ev = JSON.parse(dataLines.join('\n'));
            if (ev.type === 'send_accepted' && pending) pending.accepted = true;
            if (extraBody?.retry_message_id && !pending.accepted && !pending.aborted && ev.type === 'error'
                && (ev.retry_unavailable === true || ev.retry_unconfirmed === true || ev.admission_rejected === true)) {
              pending.retryFailure = {
                unconfirmed: ev.retry_unconfirmed === true,
                ...(ev.retry_unavailable === true ? { unavailable: ev.text } : {}),
              };
              continue;
            }
            if (hooks.confirmSend && !pending.accepted && ev.type === 'error' && !ev.aborted) {
              if (ev.admission_rejected === true) {
                pending.admissionRejected = true;
              }
              continue; // Wait for definite rejection or a read-only receipt before painting an error.
            }
            // Post-abort events can still arrive while main's for-await drains
            // its buffer — drop them so the bubble stays frozen at the "stopped" state
            // instead of accumulating more deltas / a final reply behind it.
            if (pending?.aborted) continue;
            // Switched away mid-stream: the placeholder bubble was detached by
            // the new view's history reset, so rendering body deltas into it is
            // wasted work. Sequenced runs recover from the active snapshot;
            // retain legacy milestones for older producers. Execution continues.
            // Scene hooks still run so edit-scene state is intact.
            const renderTargetActive = typeof config.isRenderTargetActive === 'function'
              ? config.isRenderTargetActive(id)
              : id === config.getCurrentId();
            const groupEvent = ev.type === 'event' && ev.event?.stream === 'group';
            if (renderTargetActive || groupEvent) {
              if (renderTargetActive) _replayOffViewGroupProcessEvents(id, msgEl, { archive: features.archive });
              _handleStreamEvent(id, msgEl, ev, { archive: features.archive });
              // Main-conversation sends deliberately do not paint a user
              // bubble while the task is only queued. Once this controller's
              // exact persisted record arrives, recover the rest of the
              // ordinary send lifecycle: pair it with the live assistant row,
              // register it with turn navigation, and activate the one-shot
              // scroll pin. Matching the echoed client id prevents concurrent
              // controllers from claiming or pinning each other's messages.
              if (renderTargetActive && !userMsgEl) {
                // The redundant observer can win the delivery race, so the
                // current primary-stream event is not necessarily the user
                // `message` event that created the bubble. Query the DOM by
                // this controller's exact echoed id after every visible event;
                // no text/position fallback can cross-claim another send.
                userMsgEl = historyEl.querySelector(
                  `.chat-message.user[data-client-msg-id="${CSS.escape(clientMsgId)}"]`,
                );
                if (userMsgEl) {
                  pending.userMsgEl = userMsgEl;
                  if (hooks.onUserAppended) hooks.onUserAppended(userMsgEl, content, id);
                  if (userMsgEl.dataset.convPair) {
                    msgEl.dataset.convPair = userMsgEl.dataset.convPair;
                  }
                  if (features.scrollPin && !suppressPin) {
                    _pinMessageToTopWithDynamicSpacer(userMsgEl, historyEl);
                  }
                }
              }
            } else {
              _bufferOffViewGroupProcessEvent(id, ev);
            }
            if (ev.type === 'final' || ev.type === 'error') {
              _clearOffViewGroupProcessEvents(id);
            }
            if (hooks.onStreamEvent) hooks.onStreamEvent(ev, msgEl, id);
            if (ev.type === 'final' && hooks.onFinal) hooks.onFinal(ev, msgEl, id);
            if (ev.type === 'error') {
              if (ev.aborted) {
                pending.aborted = true;
                pending.errored = false;
                if (hooks.onAbort) hooks.onAbort(msgEl, id);
              } else {
                pending.errored = true;
                if (hooks.onError) hooks.onError(ev.text, msgEl, id);
              }
            }
            const paintWait = maybeYieldToPaint();
            if (paintWait) await paintWait;
          } catch (err) {
            _convLog.warn('stream event handler failed', {
              cid: id,
              error: String(err && err.message || err),
            });
          }
        }
      }
    } catch (err) {
      if (pending?.aborted || (err?.name === 'AbortError' && (!hooks.confirmSend || controller.signal.aborted))) {
        _streamingMarkAborted(msgEl);
        if (hooks.onAbort) hooks.onAbort(msgEl, id);
      } else if (hooks.confirmSend && !pending.accepted) {
        // Transport failure before receipt is not evidence of model failure.
        if (!requestDispatched) _convLog.warn('chat send stopped before dispatch', { failure_stage: 'preflight' });
      } else {
        _streamingSetError(msgEl, err.message || String(err));
        pending.errored = true;
        if (hooks.onError) hooks.onError(err.message || String(err), msgEl, id);
      }
    } finally {
      let sendStatus;
      let recoveredReceipt = false;
      if (hooks.confirmSend && !pending.accepted && !pending.aborted && !pending.retryFailure) {
        if (!requestDispatched) sendStatus = 'not_dispatched';
        else if (pending.admissionRejected) sendStatus = 'rejected';
        else {
          try {
            sendStatus = await hooks.confirmSend(msgEl, id, clientMsgId);
          } catch (_) {
            sendStatus = 'unconfirmed';
            _convLog.warn('chat send receipt check unavailable', { failure_stage: 'stream' });
          }
          recoveredReceipt = sendStatus === 'accepted';
          pending.accepted = recoveredReceipt;
        }
        if (sendStatus === 'not_dispatched' || sendStatus === 'rejected') {
          pending.errored = true;
          if (!requestDispatched || pending.admissionRejected) {
            _showConversationSendStatus(msgEl, 'chat.send_not_delivered');
          }
        }
      }
      const wasAborted = pending?.aborted;
      const retryFailure = !wasAborted && pending?.retryFailure;
      if (retryFailure) {
        sendStatus = retryFailure.unconfirmed ? 'unconfirmed' : 'rejected';
        if (!msgEl.dataset.fromActor && !msgEl.dataset.msgId) msgEl.remove();
      }
      const wasErrored = pending?.errored || !!retryFailure;
      terminalResult = {
        started: !retryFailure, aborted: !!wasAborted, errored: !!wasErrored, accepted: !!pending?.accepted,
        ...(sendStatus ? { sendStatus, recoveredReceipt } : {}),
        ...(retryFailure ? { retryFailure } : {}),
      };
      _clearOffViewGroupProcessEvents(id);
      pending = null;
      _updateSendUI();
      // Group chat shares its history element across conversations. Its
      // settlement hook releases the pin after checking conversation ownership.
      if (features.scrollPin && !features.actorIdentity) _setChatScrollOffset(false, historyEl);
      if (hooks.onDone) hooks.onDone(msgEl, id, terminalResult);
      // No re-pin at stream end — respect the user's scroll position
      // if they scrolled up mid-stream.
      // Drain one queued message if any, matching main-chat behaviour.
      if (features.queue) _qDispatchNext();
    }
    return terminalResult;
  }

  function abort(options = {}) {
    if (!pending) return;
    pending.aborted = true;
    try { pending.controller.abort(); } catch (_) {}
    // Main's for-await loop only checks `cancelled` between yields, so it
    // can take a while to emit `done` — that means _streamingMarkAborted
    // (called from the catch block) runs late and the "thinking…" row stays
    // visible. Mark the bubble now so the UI terminates on click, and rely
    // on reader-loop gating (pending.aborted) to drop any stragglers.
    if (pending.msgEl) {
      try { _streamingMarkAborted(pending.msgEl); } catch (_) {}
    }
    // Immediate button feedback — fetch abort only unwinds the reader when
    // the current chunk settles, so without this the .streaming class would
    // linger and the click looks dead. See _updateSendUI's .aborting guard.
    if (features.bindInput && sendBtnEl) {
      sendBtnEl.classList.remove('streaming');
      sendBtnEl.classList.add('aborting');
      sendBtnEl.disabled = true;
    }
  }

  async function clear() {
    if (!config.clearEndpoint) return;
    const id = config.getCurrentId();
    if (!id) return;
    try {
      await apiFetch(config.clearEndpoint(id), { method: 'DELETE' });
    } catch (_) { /* ignore */ }
    historyEl.innerHTML = `<div class="empty">${escapeHtml(t('chat.empty'))}</div>`;
  }

  // Queue-aware submit: mirrors main-chat semantics.
  //   - pending stream + submit → enqueue the new message
  //   - idle + queue non-empty + submit → enqueue, so the user's stacked
  //     items keep their FIFO order (next item drains on done)
  //   - idle + empty queue → send directly
  async function _submitFromInput() {
    if (!inputEl) return;
    const content = composerText(inputEl);
    if (!content.trim()) return;
    const id = config.getCurrentId();
    if (features.queue && id && _qEditingItem(id)) {
      _qFinishEdit(content);
      return;
    }
    const hasQueue = features.queue && id && _qGet(id).length > 0;
    const extraBody = typeof hooks.buildExtraBody === 'function'
      ? await hooks.buildExtraBody(content, id, { pending: !!pending, hasQueue: !!hasQueue })
      : undefined;
    if (extraBody === null) return;
    composerSetText(inputEl, '');
    autoGrow(inputEl, 160);
    if (pending || hasQueue) {
      if (features.queue) enqueue(content, extraBody ? { extraBody } : {});
    } else {
      send(content, extraBody);
    }
  }

  // Wire send button + plain Enter to the controller. Scenes that have
  // their own binding (e.g. the main conversation's queue-aware logic) can
  // opt out via features.bindInput=false and just call ctrl.send() directly.
  if (features.bindInput) {
    if (sendBtnEl && !sendBtnEl.dataset.ctrlBound) {
      sendBtnEl.dataset.ctrlBound = '1';
      sendBtnEl.addEventListener('click', () => {
        if (_qEditingItem(config.getCurrentId())) _submitFromInput();
        else if (pending) abort({ userInitiated: true });
        else _submitFromInput();
      });
    }
    if (inputEl && !inputEl.dataset.ctrlBound) {
      inputEl.dataset.ctrlBound = '1';
      inputEl.addEventListener(composerChangeEvent(inputEl), () => {
        const id = config.getCurrentId();
        const item = id ? _qEditingItem(id) : null;
        if (!item) return;
        item.composer_edit.draft_content = composerText(inputEl) || '';
        _qSave(id, _qGet(id));
      });
      inputEl.addEventListener('keydown', (e) => {
        // Plain Enter sends; Shift/Cmd/Ctrl+Enter inserts a newline. Skip IME
        // (CLAUDE.md §8 — keyCode 229 catches older Electron / Safari builds
        // where `isComposing` is occasionally inaccurate).
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape' && _qEditingItem(config.getCurrentId())) {
          e.preventDefault();
          _qFinishEdit();
          return;
        }
        if (_handleModifiedComposerEnter(e)) return;
        if (_isPlainComposerEnter(e)) {
          e.preventDefault();
          _submitFromInput();
        }
      });
    }
  }

  _qRestoreEditingInput(config.getCurrentId());
  _updateSendUI();
  return { loadHistory, send, abort, clear, isBusy, enqueue, renderQueue };
}

function _handleStreamEvent(cid, msg, ev, { archive = false } = {}) {
  if (ev.type === 'progress') {
    _advanceStreamingMessageActivityPosition(msg);
    const evt = ev.event && ev.event.stream ? ev.event : null;
    if (_runtimeDurationMsFromEvent(evt) != null) {
      _updateStreamingRuntimeSummary(msg, evt);
    } else {
      _appendProjectedProcessRow(msg, _projectProcessRow(
        evt,
        _processDisplayContextForMessage(msg),
        ev.text,
      ));
    }
  } else if (ev.type === 'event') {
    const inner = ev.event || {};
    // Group-chat bus events arrive as `{stream:'group', data:GroupEvent}`. This
    // is the primary source (see ipc `conversations.sendStream`); the
    // `groupChat.events` observer feeds the same handler as a redundant one.
    if (inner.stream === 'group' && inner.data) {
      _handleGroupBusEvent(cid, msg, inner.data, { archive });
      return;
    }
    if (inner.stream === 'agent_created' && inner.data && inner.data.agent_id) {
      _advanceStreamingMessageActivityPosition(msg);
      _mountCreatedAgentChip(msg, inner.data);
      return;
    }
    _advanceStreamingMessageActivityPosition(msg);
    _renderAgentEvent(msg, ev.event);
  } else if (ev.type === 'draft-discard') {
    _streamingDiscardDraft(msg, ev.text, ev.keepChars);
  } else if (ev.type === 'commentary-finalized') {
    _advanceStreamingMessageActivityPosition(msg);
    _streamingFinalizeCommentary(msg, ev.text);
  } else if (ev.type === 'delta') {
    const text = ev.text || '';
    if (text) _advanceStreamingMessageActivityPosition(msg);
    _streamingAppendFinalDelta(msg, text, ev.phase);
  } else if (ev.type === 'final') {
    _advanceStreamingMessageActivityPosition(msg);
    _streamingSetFinal(msg, ev.text, { archive });
    // Attach input-form widget if the final event carries one. Main
    // already stripped the fenced block from `ev.text`, so the bubble
    // shows clean markdown + the widget below it.
    if (ev.form && typeof window.renderChatInputForm === 'function') {
      const bubble = msg.querySelector('.chat-bubble');
      if (bubble && !bubble.querySelector('.chat-input-form')) {
        if (typeof ev.msgIndex === 'number') msg.dataset.msgIndex = String(ev.msgIndex);
        const host = document.createElement('div');
        bubble.appendChild(host);
        _mountChatInputForm(host, msg, { role: 'assistant', form: ev.form }, { cid });
      }
    }
    // Created-agent chips also arrive on the final event payload — attach
    // here in case the relay event was missed (e.g. on reconnect / replay).
    const finalCreated = _normalizeCreatedAgents(ev);
    if (finalCreated) {
      for (const payload of finalCreated) _mountCreatedAgentChip(msg, payload);
    }
  } else if (ev.type === 'error') {
    _advanceStreamingMessageActivityPosition(msg);
    if (ev.aborted) _streamingMarkAborted(msg);
    else _streamingSetError(msg, ev.text);
  }
}

// Live rows are addressed by the SAME render key the view model assigns
// (`conversation-view-model.js`), so a streaming segment and the record that
// later persists it resolve to one DOM node:
//
//   `s:<turn_id>:<seg>`  streaming actor segment
//   `m:<msg.id>`         persisted message with no segment identity
//   `u:<client_msg_id>`  optimistic user send
//   `p:<actor>`          actor known to be working before its turn id is known
//
// This replaces the old scheme, where live text was keyed to a placeholder
// bubble and the persisted record to a message id, and the two had to be
// reconciled by guessing. A failed guess printed the same reply twice.
const _groupPlaceholders = new Map(); // `${cid}|${renderKey}` → element

function _normaliseTurnId(turnId) { return turnId == null ? '' : String(turnId); }

function _conversationViewModel() {
  return (typeof window !== 'undefined' && window.ConversationViewModel) || null;
}

function _segmentRenderKey(turnId, seg) {
  const tid = _normaliseTurnId(turnId);
  if (!tid) return '';
  const index = Number.isInteger(Number(seg)) && Number(seg) >= 0 ? Number(seg) : 0;
  return `s:${tid}:${index}`;
}

/** Actor is working but its turn id is not known yet (legacy `in_flight`
 * snapshots without `active_turns`). Upgraded to a segment key as soon as a
 * real turn event arrives. */
function _pendingRenderKey(actorId) {
  return actorId ? `p:${actorId}` : '';
}

function _messageRenderKey(gm) {
  const model = _conversationViewModel();
  if (model) return model.keyForMessage(gm) || '';
  if (!gm) return '';
  if (gm.from === 'user' && gm.client_msg_id) return `u:${gm.client_msg_id}`;
  if (gm.from !== 'user' && gm.turn_id && gm.seg !== undefined && gm.seg !== null) {
    return _segmentRenderKey(gm.turn_id, gm.seg);
  }
  return gm.id ? `m:${gm.id}` : '';
}

function _phKey(cid, renderKey) { return `${cid}|${renderKey}`; }

function _stampRenderKey(el, cid, renderKey) {
  if (!el || !renderKey) return;
  el.dataset.renderKey = renderKey;
  el.dataset.billingCid = cid || '';
  _groupPlaceholders.set(_phKey(cid, renderKey), el);
}

/** Resolve a render key to its node. The map is the fast path; the DOM is the
 * authority, because a history rebuild replaces every node while the map still
 * holds detached ones. */
function _findRenderNode(cid, renderKey) {
  if (!renderKey) return null;
  const mapKey = _phKey(cid, renderKey);
  const cached = _groupPlaceholders.get(mapKey);
  if (cached && cached.parentElement) return cached;
  if (cached) _groupPlaceholders.delete(mapKey);
  const container = document.getElementById('chat-history');
  if (!container) return null;
  const node = container.querySelector(
    `.chat-message[data-render-key="${CSS.escape(renderKey)}"]`,
  );
  if (node) _groupPlaceholders.set(mapKey, node);
  return node || null;
}

/** Drop every live row of a turn that produced no persisted record. A silent
 * turn (terminal hand-off, aborted routing-only turn) leaves nothing the user
 * should keep reading. Persisted rows carry `data-msg-id` and are never swept. */
/** Retire live rows of this turn that an earlier segment left behind. A
 * dispatch boundary with no narration to persist ends its segment without
 * writing a record, so the row that segment opened has no message of its own —
 * its process trail is carried by the reply that closes the turn. Without this
 * the empty row would linger above the dispatched agent replies. */
/** One visible reply per external-CLI turn.
 *
 * Persistence keeps every native Claude message as its own ordered record
 * (the 2026-09-14 contract: nothing guessed, nothing dropped). The transcript
 * renders the turn as ONE bubble: the tool trail of every segment in one
 * process rail, the text of the earlier segments inside that process rail, and the final segment's text as the body.
 *
 * Live, the turn's row simply advances from segment to segment: when the next
 * segment opens, the body streamed so far becomes a narration block and the
 * row takes the new segment's render key, so the persisted record of the
 * earlier segment is absorbed instead of claiming a row of its own. History
 * loads and recovery polls merge the records before rendering, so a reload
 * shows the same bubble. Commander segments are split at visible dispatch
 * boundaries by design and are left alone. */
const _absorbedTurnSegments = new Map();

function _isFoldableSegmentActor(actorId) {
  return !!actorId && actorId !== 'commander' && actorId !== 'user';
}

function _rowSegmentIndex(row) {
  const key = String((row && row.dataset && row.dataset.renderKey) || '');
  if (!key.startsWith('s:')) return -1;
  const seg = Number(key.slice(key.lastIndexOf(':') + 1));
  return Number.isInteger(seg) ? seg : -1;
}

/** The live (unsettled) row that currently represents a turn, if any. */
function _liveTurnRow(cid, actorId, turnId) {
  const tid = _normaliseTurnId(turnId);
  if (!tid) return null;
  const container = document.getElementById('chat-history');
  if (!container || typeof container.querySelectorAll !== 'function') return null;
  for (const row of Array.from(container.querySelectorAll(`.chat-message[data-render-key^="s:${CSS.escape(tid)}:"]`))) {
    if (!row || !row.dataset) continue;
    if (row.dataset.finalized === '1' || row.dataset.msgId) continue;
    if (actorId && row.dataset.fromActor && row.dataset.fromActor !== actorId) continue;
    return row;
  }
  return null;
}

/** An older history page can end inside a turn already shown by a later page.
 * Add its earlier segments to that settled row without replacing the final
 * reply, its actions, timestamp or identity. State lives only with that row. */
function _absorbEarlierTurnPage(cid, actorId, turnId, records) {
  if (cid !== currentCid) return false;
  const container = document.getElementById('chat-history');
  if (!container) return false;
  const rows = container.querySelectorAll(`.chat-message[data-render-key^="s:${CSS.escape(turnId)}:"]`);
  const row = Array.from(rows).find((item) => item.dataset.msgId
    && item.dataset.fromActor === actorId
    && records.every((record) => Number.isInteger(Number(record.seg))
      && (Number(record.seg) < _rowSegmentIndex(item)
        || (Number(record.seg) === _rowSegmentIndex(item) && String(record.id) === item.dataset.msgId))));
  if (!row) return false;
  if (!row._earlierPageSegments) {
    row._earlierPageSegments = new Map();
    row._laterPageProcessItems = row._persistedProcessItems || [];
    row._laterPageProcessParts = row._persistedProcessParts || [{ items: row._laterPageProcessItems }];
  }
  let processChanged = false;
  for (const record of records) {
    const seg = Number(record.seg);
    if (seg >= _rowSegmentIndex(row)) continue;
    if (_isSettledAnswerRecord(record)) {
      // An older page can hold a reply that preceded background work.
      _paintSettledAnswer(row, seg, String(record.text || ''));
      if (!row._earlierPageSegments.has(seg)) {
        row._earlierPageSegments.set(seg, record);
        processChanged = true;
      }
      continue;
    }
    const known = row._narration?.some(item => item.seg === seg);
    _appendNarrationBlock(row, seg, String(record.text || ''), { canonical: true, paint: false });
    if (!known) {
      row._earlierPageSegments.set(seg, record);
      processChanged = true;
    }
  }
  if (processChanged) {
    const process = [...row._earlierPageSegments.values()]
      .sort((a, b) => Number(a.seg) - Number(b.seg))
      .flatMap(_nativeSegmentProcessItems)
      .concat(row._laterPageProcessItems);
    const details = row.querySelector('.stream-process');
    // History reconciliation updates content, never the reader's open/closed choice.
    const expanded = details?.open === true;
    details?.remove();
    const parts = [...row._earlierPageSegments.values()].sort((a, b) => Number(a.seg) - Number(b.seg))
      .flatMap(record => _processPartsForRecord(record, true)).concat(row._laterPageProcessParts || []);
    _renderPersistedProcess(row, process, { expanded, parts });
  }
  return true;
}

/** Retain one earlier segment's text as process commentary.
 * One entry per segment index. The streamed copy is provisional: a renderer
 * that attached or rebuilt mid-turn streamed nothing for the segment, so the
 * persisted record (`canonical`) fills an empty slot or replaces a partial
 * copy; a non-canonical repeat is ignored. */
function _appendNarrationBlock(row, seg, text, { canonical = false, paint = true, before = null } = {}) {
  if (!row || !row.dataset) return;
  const index = Number(seg);
  const body = String(text || '').trim();
  if (!Array.isArray(row._narration)) row._narration = [];
  const entry = row._narration.find((item) => item.seg === index);
  if (entry) {
    if (!canonical || entry.text === body) return;
    entry.text = body;
    if (paint) _paintNarrationBlock(row, index, body, { before });
    return;
  }
  const segs = String(row.dataset.narrationSegs || '').split(',').filter(Boolean);
  if (!segs.includes(String(index))) {
    segs.push(String(index));
    row.dataset.narrationSegs = segs.join(',');
  }
  row._narration.push({ seg: index, text: body });
  if (body && paint) _paintNarrationBlock(row, index, body, { before });
}

function _paintNarrationBlock(row, index, text, { before = null } = {}) {
  const process = row.querySelector?.('[data-role="process"]');
  if (!process || typeof process.appendChild !== 'function') return;
  let block = process.querySelector?.(`.stream-process-commentary[data-native-seg="${index}"]`);
  if (!text) { block?.remove(); return; }
  if (!block) {
    block = document.createElement('div');
    block.dataset.nativeSeg = String(index);
    if (before && before.parentElement === process) process.insertBefore(block, before);
    else process.appendChild(block);
  }
  block.hidden = false;
  _setProcessCommentaryLineContent(block, text);
  const container = row.querySelector?.('[data-role="process-container"]');
  if (container) container.style.display = '';
}

/** The body streamed so far is process information: move it there and clear
 * the live body. Runs when the segment ends, and once before that when its
 * message starts a tool call; the later run keeps the note where it is and
 * places the next segment after those tools. */
function _demoteBodyToNarration(row, seg, classifiedText = null) {
  if (!row || !row.dataset) return;
  const finalEl = typeof row.querySelector === 'function' ? row.querySelector('[data-role="final"]') : null;
  const text = typeof classifiedText === 'string' ? classifiedText
    : String(row.dataset.streamBuf || row.dataset.finalText || (finalEl && finalEl.textContent) || '');
  if (typeof classifiedText === 'string') row.dataset.nativeClassifiedSeg = String(seg);
  try { _cancelPendingStreamRaf(row); } catch (_) { /* minimal DOM shims */ }
  const process = row.querySelector?.('[data-role="process"]');
  let boundary = row._nativeProcessBoundary;
  const moved = Array.isArray(row._narration) && row._narration.some((item) => item.seg === Number(seg));
  if (!moved && process && typeof process.insertBefore === 'function') {
    if (!boundary || boundary.parentElement !== process) {
      boundary = document.createElement('span');
      process.insertBefore(boundary, process.firstChild);
    }
    boundary.hidden = true;
    boundary.className = 'stream-process-commentary';
    boundary.dataset.nativeSeg = String(seg);
  }
  _appendNarrationBlock(row, seg, text, { canonical: moved && !!text, before: boundary });
  // A hidden element separates operation groups until the next native
  // message boundary tells us where that message's prose belongs.
  if (process && typeof process.appendChild === 'function') {
    row._nativeProcessBoundary = document.createElement('span');
    row._nativeProcessBoundary.hidden = true;
    process.appendChild(row._nativeProcessBoundary);
  }
  row.dataset.streamBuf = '';
  row.dataset.finalText = '';
  delete row.dataset.streamDisplay;
  delete row.dataset.streamPaintedDisplay;
  delete row.dataset.streamPhase;
  if (finalEl) {
    try { finalEl.innerHTML = ''; } catch (_) { /* shim */ }
    finalEl.textContent = '';
    if (finalEl.style) finalEl.style.display = 'none';
  }
}

/** True for an earlier native segment that closed a completed reply before
 * live background work resumed the turn. It belongs to the bubble body. */
function _isSettledAnswerRecord(record) {
  return record?.display_phase === 'final_answer' && record.turn_end !== true
    && !!String(record.text || '').trim();
}

/** Paint one settled reply above the turn's live or final body. The terminal
 * record repaints the body from merged text (`_mergeSegmentGroup`), which then
 * removes these blocks; until then they keep the reply where the user read it. */
function _paintSettledAnswer(row, seg, text) {
  if (!row || typeof row.querySelector !== 'function') return;
  const body = String(text || '').trim();
  const index = Number(seg);
  if (!body || !Number.isInteger(index)) return;
  const bubble = row.querySelector('.chat-bubble');
  const anchor = row.querySelector('[data-role="final"]')
    || row.querySelector('.chat-bubble > .markdown-body');
  const parent = anchor?.parentElement || bubble;
  if (!parent || typeof parent.insertBefore !== 'function') return;
  let block = row.querySelector(`[data-role="settled-answer"][data-answer-seg="${index}"]`);
  if (!block) {
    block = document.createElement('div');
    block.className = 'stream-final stream-final-settled';
    block.dataset.role = 'settled-answer';
    block.dataset.answerSeg = String(index);
    // A recovery or an older page can paint an earlier reply late.
    const later = Array.from(row.querySelectorAll('[data-role="settled-answer"]'))
      .find((node) => Number(node.dataset.answerSeg) > index && node.parentElement === parent);
    parent.insertBefore(block, later || (anchor && anchor.parentElement === parent ? anchor : null));
  }
  block.innerHTML = `<div class="markdown-body">${_renderMessageMarkdown(body)}</div>`;
}

/** The body streamed so far is a completed reply: keep it in the bubble above
 * the next segment instead of moving it into process information. */
function _settleBodyAsAnswer(row, seg, text = null) {
  if (!row || !row.dataset) return;
  const finalEl = typeof row.querySelector === 'function' ? row.querySelector('[data-role="final"]') : null;
  const body = typeof text === 'string' ? text
    : String(row.dataset.streamBuf || row.dataset.finalText || (finalEl && finalEl.textContent) || '');
  row.dataset.nativeClassifiedSeg = String(seg);
  try { _cancelPendingStreamRaf(row); } catch (_) { /* minimal DOM shims */ }
  _paintSettledAnswer(row, seg, body);
  // Later operations group after this reply's own operations.
  const process = row.querySelector?.('[data-role="process"]');
  if (process && typeof process.appendChild === 'function') {
    row._nativeProcessBoundary = document.createElement('span');
    row._nativeProcessBoundary.hidden = true;
    process.appendChild(row._nativeProcessBoundary);
  }
  row.dataset.streamBuf = '';
  row.dataset.finalText = '';
  delete row.dataset.streamDisplay;
  delete row.dataset.streamPaintedDisplay;
  delete row.dataset.streamPhase;
  if (finalEl) {
    try { finalEl.innerHTML = ''; } catch (_) { /* shim */ }
    finalEl.textContent = '';
    if (finalEl.style) finalEl.style.display = 'none';
  }
}

function _advanceTurnRowToSegment(cid, row, renderKey, seg, record = null) {
  const previousSeg = _rowSegmentIndex(row);
  const previousKey = String(row.dataset.renderKey || '');
  if (record?.display_phase === 'commentary') {
    if (row.dataset.nativeClassifiedSeg !== String(record.seg)) {
      _demoteBodyToNarration(row, Number(record.seg), String(record.text || ''));
    }
  } else if (_isSettledAnswerRecord(record)) {
    if (row.dataset.nativeClassifiedSeg !== String(record.seg)) {
      _settleBodyAsAnswer(row, Number(record.seg), String(record.text || ''));
    }
  } else if (row.dataset.nativeClassifiedSeg !== String(previousSeg)) _demoteBodyToNarration(row, previousSeg);
  if (previousKey) _groupPlaceholders.delete(_phKey(cid, previousKey));
  _stampRenderKey(row, cid, renderKey);
  void seg;
}

/** A persisted earlier segment of a turn whose row already moved past it:
 * keep the record for the turn's merged rail and body, show its text as
 * narration. `replayProcess` paints its process items into the live rail for
 * a row minted after the events streamed (history rebuild mid-turn). */
function _absorbSegmentRecord(cid, gm, row, { replayProcess = false } = {}) {
  const key = `${cid}|${_normaliseTurnId(gm.turn_id)}`;
  const list = _absorbedTurnSegments.get(key) || [];
  const known = list.some((item) => String(item.id) === String(gm.id));
  if (!known) list.push(gm);
  _absorbedTurnSegments.set(key, list);
  // The record is canonical: a renderer that attached mid-turn never streamed
  // this text, and a demoted stream copy may be partial.
  if (!gm.display_phase || (gm.display_phase === 'commentary' && !replayProcess)) {
    _appendNarrationBlock(row, Number(gm.seg), String(gm.text || ''), { canonical: true });
  } else if (_isSettledAnswerRecord(gm)) {
    _paintSettledAnswer(row, Number(gm.seg), String(gm.text || ''));
  }
  if (!known && replayProcess) _replayPersistedProcessItems(row, gm.process);
}

/** A mid-turn record joins the turn's live row. When the row has not moved
 * past the record's segment yet (the record reached the renderer before the
 * next segment's first token, or the row was rebuilt behind the records), the
 * row advances now instead of on that token. */
function _absorbRecordIntoLiveTurnRow(cid, gm, row, opts = {}) {
  const recSeg = Number(gm && gm.seg);
  if (!row || !Number.isInteger(recSeg)) return false;
  if (recSeg >= _rowSegmentIndex(row)) {
    _advanceTurnRowToSegment(cid, row, _segmentRenderKey(gm.turn_id, recSeg + 1), recSeg + 1, gm);
  }
  _absorbSegmentRecord(cid, gm, row, opts);
  return true;
}

/** Paint persisted process items into a live row's rail, the way the live
 * `progress`/`event` path does. Best effort: the terminal record rebuilds the
 * rail from its merged process list anyway. */
function _replayPersistedProcessItems(row, items) {
  if (!row || !Array.isArray(items) || !items.length) return;
  let displayItems = items;
  try { displayItems = _processItemsForDisplay(items); } catch (_) { /* keep raw */ }
  for (const item of displayItems) {
    if (!item || typeof item !== 'object') continue;
    try {
      const itemEvent = item.type === 'event' || item.type === 'progress' ? item.event : null;
      if (item.type === 'progress' && itemEvent?.stream === 'assistant'
          && itemEvent.data?.phase === 'commentary') {
        if (Number.isInteger(itemEvent.data.native_segment)) {
          _appendNarrationBlock(row, itemEvent.data.native_segment, item.text, { canonical: true });
        } else _streamingAppendCommentaryDelta(row, item.text);
        continue;
      }
      const projection = _projectProcessRow(
        itemEvent,
        _processDisplayContextForMessage(row),
        item.type === 'progress' ? item.text : '',
      );
      if (projection) _appendProjectedProcessRow(row, projection);
    } catch (_) { /* a rail line is cosmetic during recovery */ }
  }
}

/** Merge the ordered records of one turn into its last record. */
function _mergeSegmentGroup(records) {
  const ordered = [...records].sort((a, b) => Number(a.seg) - Number(b.seg));
  const final = ordered[ordered.length - 1];
  const earlier = ordered.slice(0, -1);
  if (!earlier.length) return { merged: final, base: final };
  const process = [];
  for (const gm of earlier) process.push(..._nativeSegmentProcessItems(gm));
  if (Array.isArray(final.process)) process.push(...final.process);
  // Replies completed before background work resumed the turn stay in the
  // body, above the last record; only the rest is process narration.
  const answers = earlier.filter(_isSettledAnswerRecord);
  const narrated = earlier.filter((gm) => !answers.includes(gm));
  // A history page can end on a commentary record; its text is already in
  // its own process items, so the body is the replies alone.
  const finalIsCommentary = final.display_phase === 'commentary';
  const body = answers.length
    ? [...answers.map((gm) => String(gm.text || '').trim()), finalIsCommentary ? '' : String(final.text || '')]
      .filter((part) => part.trim()).join('\n\n')
    : null;
  const merged = {
    ...final,
    ...(body !== null ? {
      text: body,
      ...(finalIsCommentary ? { display_phase: 'final_answer' } : {}),
      _answer_segs: answers.map((gm) => Number(gm.seg)),
    } : {}),
    ...(process.length ? { process } : {}),
    ...(ordered.some(record => record.process_parts?.length)
      ? { process_parts: ordered.flatMap(record => _processPartsForRecord(record, record !== final)) } : {}),
    _narration: (body !== null ? narrated : earlier).map((gm) => ({
      id: gm.id, seg: Number(gm.seg), ts: gm.ts, text: String(gm.text || ''),
    })),
  };
  return { merged, base: final };
}

/** The terminal record of a turn whose earlier segments were absorbed live. */
function _mergedTurnRecord(cid, gm) {
  if (!gm || !_isFoldableSegmentActor(String(gm.from || ''))) return gm;
  const key = `${cid}|${_normaliseTurnId(gm.turn_id)}`;
  const absorbed = _absorbedTurnSegments.get(key);
  if (!absorbed || !absorbed.length) return gm;
  _absorbedTurnSegments.delete(key);
  return _mergeSegmentGroup([...absorbed, gm]).merged;
}

/** Batch form for history pages, cold loads and recovery polls: one merged
 * record per foldable turn. A turn that a live row owns contributes nothing to
 * the output; segments the row never streamed join it as narration. With
 * `rebuild` the DOM is about to be replaced, so live rows are not consulted:
 * a turn listed in `activeTurnIds` is handed back through `liveTurnGroups`
 * for `_restoreLiveTurnRows` once the transcript is rebuilt. */
function _mergeNativeSegmentRecords(records, cid, {
  rebuild = false, activeTurnIds = null, liveTurnGroups = null,
} = {}) {
  if (!Array.isArray(records) || !records.length) return [];
  const groups = new Map();
  for (const gm of records) {
    if (!gm) continue;
    const actor = String(gm.from || '');
    const tid = _normaliseTurnId(gm.turn_id);
    if (!tid || !_isFoldableSegmentActor(actor) || gm.seg === undefined || gm.seg === null) continue;
    const key = `${actor}|${tid}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(gm);
  }
  if (!groups.size) return records;
  const replacement = new Map();
  for (const [key, group] of groups) {
    const [actor, tid] = key.split('|');
    const hasTerminal = group.some(_isTerminalGroupHistoryRecord);
    if (rebuild) {
      if (!hasTerminal && activeTurnIds && activeTurnIds.has(tid)) {
        if (Array.isArray(liveTurnGroups)) liveTurnGroups.push({ actor, turnId: tid, records: group });
        for (const gm of group) replacement.set(gm, null);
        continue;
      }
    } else {
      const liveRow = _liveTurnRow(cid, actor, tid);
      if (liveRow && !hasTerminal) {
        const ordered = [...group].sort((a, b) => Number(a.seg) - Number(b.seg));
        for (const gm of ordered) _absorbRecordIntoLiveTurnRow(cid, gm, liveRow);
        for (const gm of group) replacement.set(gm, null);
        continue;
      }
      if (_absorbEarlierTurnPage(cid, actor, tid, group)) {
        for (const gm of group) replacement.set(gm, null);
        continue;
      }
    }
    const { merged, base } = _mergeSegmentGroup(group);
    for (const gm of group) replacement.set(gm, gm === base ? merged : null);
  }
  const out = [];
  for (const gm of records) {
    if (!replacement.has(gm)) { out.push(gm); continue; }
    const value = replacement.get(gm);
    if (value) out.push(value);
  }
  return out;
}

/** After a transcript rebuild while a foldable turn is still running: its
 * persisted segments belong to the turn's live row, not to a settled history
 * bubble the next segment could not join. Reuse the row the pending state
 * re-attached, otherwise mint one keyed past the last persisted segment. */
function _restoreLiveTurnRows(cid, groups, activeTurns) {
  if (!Array.isArray(groups)) return;
  for (const group of groups) {
    if (!group || !Array.isArray(group.records) || !group.records.length) continue;
    const { actor, turnId } = group;
    const ordered = [...group.records].sort((a, b) => Number(a.seg) - Number(b.seg));
    const last = ordered[ordered.length - 1];
    const turn = (Array.isArray(activeTurns) ? activeTurns : [])
      .find((item) => item && item.turn_id === turnId && item.actor === actor);
    let row = _liveTurnRow(cid, actor, turnId);
    const minted = !row;
    if (!row) {
      row = _ensureActorPlaceholder(
        cid, actor, null, turnId, last.source_message_id,
        turn ? turn.started_at_ms : _msTs(ordered[0].ts), Number(last.seg) + 1,
      );
    }
    if (!row) continue;
    for (const gm of ordered) _absorbRecordIntoLiveTurnRow(cid, gm, row, { replayProcess: minted });
  }
}

function _dropSupersededTurnRows(cid, actorId, turnId, currentSeg) {
  const seg = Number(currentSeg);
  if (!Number.isInteger(seg)) return;
  for (const row of _unpersistedTurnRows(cid, actorId, turnId)) {
    const key = row.dataset.renderKey || '';
    const rowSeg = Number(key.slice(key.lastIndexOf(':') + 1));
    if (!Number.isInteger(rowSeg) || rowSeg >= seg) continue;
    _groupPlaceholders.delete(_phKey(cid, key));
    row.remove();
  }
}

/** Mark the row that holds a turn's official end-of-turn record. Once it
 * exists the turn is over: no later stream, snapshot or bookkeeping event may
 * open another row for that turn id. */
function _stampTurnEndRow(node, gm, isTurnEnd) {
  if (!node || !node.dataset || !gm) return;
  if (gm.turn_id && !node.dataset.turnId) node.dataset.turnId = String(gm.turn_id);
  if (isTurnEnd && gm.turn_id) node.dataset.turnEnd = '1';
}

/** True when this turn already rendered its official end-of-turn record. A
 * level-triggered `state_changed` snapshot can still list the turn (it was
 * captured while the hand-off admission and the end-of-turn write raced), and
 * a bookkeeping event for it can arrive after the record; neither may mint a
 * fresh streaming row — that row would sit as an empty "thinking" bubble
 * beside the delegate's reply with nothing left to consume it. */
function _turnHasEndedRow(cid, turnId) {
  const tid = _normaliseTurnId(turnId);
  if (!tid) return false;
  const container = document.getElementById('chat-history');
  if (!container) return false;
  for (const node of Array.from(container.querySelectorAll('.chat-message[data-turn-id]'))) {
    const ds = node && node.dataset ? node.dataset : null;
    if (ds && ds.turnId === tid && ds.turnEnd === '1') return true;
  }
  return false;
}

function _unpersistedTurnRows(cid, actorId, turnId) {
  const tid = _normaliseTurnId(turnId);
  const container = document.getElementById('chat-history');
  if (!container) return [];
  const selectors = [`.chat-message[data-render-key^="s:${CSS.escape(tid)}:"]:not([data-msg-id])`];
  // A turn that never got far enough to stream still owns its actor-level
  // pending row.
  if (actorId) selectors.push(`.chat-message[data-render-key="p:${CSS.escape(actorId)}"]:not([data-msg-id])`);
  const out = [];
  for (const selector of tid ? selectors : selectors.slice(1)) {
    for (const node of Array.from(container.querySelectorAll(selector))) {
      if (actorId && node.dataset.fromActor && node.dataset.fromActor !== actorId) continue;
      if (node.dataset.frozenSilent === '1') continue;
      if (!out.includes(node)) out.push(node);
    }
  }
  return out;
}

function _eventTurnId(evData) {
  return _normaliseTurnId(evData && (evData.turn_id || evData.turnId));
}

function _normaliseActiveTurns(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t) => {
      const startedAtMs = Number(t?.started_at_ms ?? t?.startedAtMs);
      return {
        actor: String(t?.actor || t?.actor_id || ''),
        turn_id: _normaliseTurnId(t?.turn_id || t?.turnId),
        msg_id: _normaliseTurnId(t?.msg_id || t?.msgId || t?.source_msg_id || t?.sourceMsgId),
        steerable: t?.steerable === true,
        ...(t?.accepts_queued_sends === true ? { accepts_queued_sends: true } : {}),
        started_at_ms: Number.isFinite(startedAtMs) && startedAtMs > 0 ? startedAtMs : 0,
      };
    })
    .filter((t) => t.actor && t.turn_id);
}

// A live placeholder is disposable DOM: history reconciliation, task switches,
// and reconnect recovery may replace it while the same backend turn continues.
// Seed each replacement from the bus-owned turn start, and only ever move an
// existing start earlier, so a late recovery snapshot cannot reset the clock.
function _seedPlaceholderActivityStart(ph, startedAtMs) {
  if (!ph) return;
  const next = Number(startedAtMs);
  if (!Number.isFinite(next) || next <= 0) return;
  const current = Number(ph.dataset.activityStart);
  if (!Number.isFinite(current) || current <= 0 || next < current) {
    ph.dataset.activityStart = String(next);
  }
}

function _startPlaceholderActivity(ph, startedAtMs) {
  if (!ph) return;
  _seedPlaceholderActivityStart(ph, startedAtMs);
  // Empty label preserves a more specific existing state ("writing", retry)
  // while still starting the generic liveness strip and total-time clock for
  // a newly claimed turn.
  _streamingUpdateActivity(ph, '');
}

function _stampPlaceholderTriggerMsg(ph, msgId) {
  const id = _normaliseTurnId(msgId);
  if (ph && id) ph.dataset.triggerMsgId = id;
}

// A placeholder minted AFTER its turn began (history reload into a running
// conversation, view re-entry, runtime recovery) used to carry the mint
// moment as `data-ts` and sit at the bottom — below user messages NEWER than
// its own turn. The transcript is ts-ordered, and active_turns carries the
// turn's real start: stamp that and put the bubble back where the turn
// actually happened (2026-08-31 report: Claude Code's live bubble rendered
// below the next query and its sibling agent's bubble).
function _anchorPlaceholderToTurnStart(ph, startedAtMs) {
  const startMs = Number(startedAtMs);
  if (!ph || !Number.isFinite(startMs) || startMs <= 0) return;
  const activitySortAfter = Number(ph.dataset.activitySortAfter || 0);
  // A crossed user boundary owns the row's position. Its persisted clock has
  // second precision and can precede this turn's millisecond start; replacing
  // it with the start would cross still-newer users on the next runtime poll.
  ph.dataset.ts = String(Number.isFinite(activitySortAfter) && activitySortAfter > 0
    ? activitySortAfter : startMs);
  // Recovery creates the DOM now, but this header describes the running turn,
  // not when the user reopened the page. Keep it aligned with the row anchor.
  const timeEl = ph.querySelector?.('.chat-msg-time');
  if (timeEl) timeEl.textContent = formatTime(new Date(Number(ph.dataset.ts)).toISOString());
  const container = ph.parentElement;
  if (!container) return;
  if (!_isTimestampPositionCorrect(container, ph)) _insertByTimestamp(container, ph);
}

function _knownGroupActorLabel(cid, actorId) {
  if (!actorId) return '';
  if (actorId === 'commander') return t('chat.from_commander');
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const a = _agentsCache.find((x) => x && x.agent_id === actorId);
    if (a && a.name) return a.name;
  }
  const cached = _groupMembersCache.get(cid) || [];
  const a = cached.find((x) => x && x.id === actorId);
  return a && a.name ? a.name : '';
}

function _setPlaceholderActor(ph, actorId, opts = {}) {
  if (!ph) return;
  const cid = opts.cid || currentCid;
  const force = !!opts.force;
  ph.dataset.fromActor = actorId || '';
  const label = _knownGroupActorLabel(cid, actorId);
  const ready = !!actorId && (actorId === 'commander' || !!label || !!opts.allowFallback);
  const chip = ph.querySelector('[data-role="from-chip"]');
  if (chip && (force || !chip.textContent)) {
    chip.textContent = label || (opts.allowFallback ? t('chat.from_agent_unknown') : '');
  }
  const avatarSlot = ph.querySelector('[data-role="from-avatar"]');
  if (avatarSlot && actorId && (force || !avatarSlot.firstChild)) {
    avatarSlot.innerHTML = label
      ? _renderActorAvatarHtml(actorId)
      : '';
  }
  _decorateActorHeader(ph, actorId);
  if (ph.dataset.identityPending === '1') {
    if (ready) {
      ph.style.display = '';
      delete ph.dataset.identityPending;
    } else {
      ph.style.display = 'none';
    }
  }
  if (actorId && ph.parentElement) {
    _removeSupersededInterruptionBubbles(ph.parentElement);
  }
}

function _refreshActorPlaceholders(cid, actorId) {
  if (!cid) return;
  for (const [key, ph] of _groupPlaceholders.entries()) {
    if (!key.startsWith(`${cid}|`)) continue;
    const id = ph?.dataset?.fromActor || key.slice(`${cid}|`.length);
    if (actorId && id !== actorId) continue;
    _setPlaceholderActor(ph, id, { cid, force: true, allowFallback: !!id && id !== 'commander' });
  }
}

function _ensureActorPlaceholder(cid, actorId, fallbackPh, turnId, triggerMsgId, startedAtMs, seg) {
  const tid = _normaliseTurnId(turnId);
  const sourceMsgId = _normaliseTurnId(triggerMsgId);
  const allowFallback = !!actorId && actorId !== 'commander';
  const renderKey = tid ? _segmentRenderKey(tid, seg) : _pendingRenderKey(actorId);
  if (!renderKey) return null;
  // The turn already delivered its end-of-turn record: it is over, whatever a
  // stale snapshot or a late bookkeeping event still says about it.
  if (tid && _turnHasEndedRow(cid, tid)) return null;

  // A foldable turn owns one live row. A later segment continues in it. A
  // runtime snapshot names no segment, and a bookkeeping event can trail the
  // segment it belongs to; both target that same row. Deriving a segment-0 key
  // for them minted an empty sibling bubble beside the advanced row (2026-09-17).
  if (tid && _isFoldableSegmentActor(actorId)) {
    const turnRow = _liveTurnRow(cid, actorId, tid);
    if (turnRow && turnRow.dataset.renderKey !== renderKey) {
      const wantSeg = Number(seg);
      if (Number.isInteger(wantSeg) && wantSeg > _rowSegmentIndex(turnRow)) {
        _advanceTurnRowToSegment(cid, turnRow, renderKey, seg);
      }
      _stampPlaceholderTriggerMsg(turnRow, sourceMsgId);
      _startPlaceholderActivity(turnRow, startedAtMs);
      _anchorPlaceholderToTurnStart(turnRow, startedAtMs);
      return turnRow;
    }
  }

  let ph = _findRenderNode(cid, renderKey);
  if (ph) {
    // A finalized row is a history record, never a streaming target again:
    // reusing it would overwrite persisted content with the next turn's text.
    if (ph.dataset.finalized === '1') return null;
    _stampPlaceholderTriggerMsg(ph, sourceMsgId);
    _startPlaceholderActivity(ph, startedAtMs);
    _anchorPlaceholderToTurnStart(ph, startedAtMs);
    return ph;
  }

  // A turn's first real event upgrades the actor-level pending row it created
  // before its turn id was known, so the "thinking" bubble keeps its position
  // instead of being replaced by a second one below it.
  if (tid) {
    const pendingKey = _pendingRenderKey(actorId);
    const pendingPh = pendingKey ? _findRenderNode(cid, pendingKey) : null;
    if (pendingPh && pendingPh.dataset.finalized !== '1') {
      _groupPlaceholders.delete(_phKey(cid, pendingKey));
      pendingPh.dataset.turnId = tid;
      _stampRenderKey(pendingPh, cid, renderKey);
      _stampPlaceholderTriggerMsg(pendingPh, sourceMsgId);
      _startPlaceholderActivity(pendingPh, startedAtMs);
      _anchorPlaceholderToTurnStart(pendingPh, startedAtMs);
      _setPlaceholderActor(pendingPh, actorId, { cid, allowFallback });
      return pendingPh;
    }
  }

  // The recipient floor routes the user's next message; it does not identify
  // the current worker. A capability handback runs Commander while preserving
  // a user-selected Agent. Turn/segment lifecycle owns placeholder retirement.

  // Adopt the controller's initial placeholder for the first actor seen, so we
  // don't waste it on an empty bubble when only one actor runs. Skip adoption
  // once it has been claimed by another row or finalized in a prior turn.
  if (_canAdoptFallbackRow(fallbackPh, actorId)) {
    if (tid) fallbackPh.dataset.turnId = tid;
    _stampRenderKey(fallbackPh, cid, renderKey);
    _stampPlaceholderTriggerMsg(fallbackPh, sourceMsgId);
    _startPlaceholderActivity(fallbackPh, startedAtMs);
    _anchorPlaceholderToTurnStart(fallbackPh, startedAtMs);
    _setPlaceholderActor(fallbackPh, actorId, { cid, allowFallback });
    return fallbackPh;
  }
  const container = document.getElementById('chat-history');
  if (!container) return null;
  ph = _createStreamingAssistantMessage(container, { hiddenUntilActor: true, triggerMsgId: sourceMsgId });
  if (tid) ph.dataset.turnId = tid;
  _stampRenderKey(ph, cid, renderKey);
  _startPlaceholderActivity(ph, startedAtMs);
  _anchorPlaceholderToTurnStart(ph, startedAtMs);
  _setPlaceholderActor(ph, actorId, { cid, allowFallback });
  if (actorId && actorId !== 'commander' && !_knownGroupActorLabel(cid, actorId)) {
    _refreshGroupMembers(cid).then(() => _refreshActorPlaceholders(cid, actorId)).catch(() => {});
  }
  return ph;
}

/** Resolve the live row a persisted record belongs to. Identity is the record's
 * own render key — the same key its stream already wrote to — so there is no
 * fallback chain to mis-resolve. Returns null when the record has no live row
 * (a turn that never streamed), and the caller renders it fresh. */
function _claimRenderNodeForMessage(cid, gm) {
  const renderKey = _messageRenderKey(gm);
  if (!renderKey) return null;
  let ph = _findRenderNode(cid, renderKey);
  if (!ph && _isTerminalGroupHistoryRecord(gm)) ph = _liveTurnRow(cid, String(gm.from || ''), gm.turn_id);
  if (!ph || !ph.parentElement) return null;
  // An actor-level pending row belongs to whichever turn is streaming; only a
  // segment row can be claimed by a persisted record.
  if (ph.dataset.finalized === '1') return null;
  if (ph.dataset.renderKey !== renderKey) {
    _groupPlaceholders.delete(_phKey(cid, ph.dataset.renderKey || ''));
    _stampRenderKey(ph, cid, renderKey);
  }
  ph.dataset.finalized = '1';
  return ph;
}

/**
 * Is the controller's initial row still free to become this actor's row?
 *
 * Shared by the streaming path and the persisted-record path so both adopt on
 * the same terms. While only the streaming path could adopt, a record whose
 * stream never opened a keyed row appended beside that row instead — two
 * bubbles with the same text and the same process rail, surviving until
 * reload (reported 2026-07-30 and again 2026-08-19).
 */
function _canAdoptFallbackRow(fallbackPh, actorId) {
  return !!fallbackPh
    && !!fallbackPh.parentElement
    && fallbackPh.dataset.finalized !== '1'
    && !fallbackPh.dataset.renderKey
    && (!fallbackPh.dataset.fromActor || fallbackPh.dataset.fromActor === actorId);
}

/** Give a persisted record the unkeyed row already showing its text, rather
 *  than appending a second one beside it. */
function _adoptFallbackRowForMessage(cid, gm, fallbackPh) {
  const renderKey = _messageRenderKey(gm);
  if (!renderKey) return null;
  if (!_canAdoptFallbackRow(fallbackPh, String((gm && gm.from) || ''))) return null;
  if (gm && gm.turn_id) fallbackPh.dataset.turnId = String(gm.turn_id);
  _stampRenderKey(fallbackPh, cid, renderKey);
  fallbackPh.dataset.finalized = '1';
  return fallbackPh;
}

/** Log a record that reached the append fallback, with the identity needed to
 *  place it and nothing else: no message text, no conversation id.
 *  `unkeyed_content_rows` is the population such a miss is drawn from, and the
 *  number that has to stay at zero for the duplicate class to stay closed. */
function _reportUnclaimedKeyedRecord(cid, gm, renderKey) {
  try {
    const existing = _findRenderNode(cid, renderKey);
    const container = document.getElementById('chat-history');
    const unkeyed = container
      ? container.querySelectorAll('.chat-message:not([data-render-key])').length
      : -1;
    _convLog.warn('keyed record found no live row', {
      reason: existing ? 'row_already_finalized' : 'no_live_row',
      render_key: renderKey,
      from_kind: String(gm && gm.from) === 'commander' ? 'commander'
        : String(gm && gm.from) === 'user' ? 'user' : 'agent',
      seg: gm && gm.seg !== undefined && gm.seg !== null ? Number(gm.seg) : -1,
      unkeyed_content_rows: unkeyed,
    });
  } catch (_) { /* diagnostics must never break rendering */ }
}

/** A second event stream can deliver the same persisted terminal record after
 * its first delivery already finalized the row. Treat that as an idempotent
 * replay only when the durable message id matches; a finalized silent row with
 * no message id still has to be replaced if a real record arrives later. */
function _isFinalizedGroupMessageReplay(cid, gm) {
  if (!gm || !gm.id) return false;
  const container = document.getElementById('chat-history');
  const existing = _findRenderedGroupMessage(container, gm);
  if (!existing || existing.dataset.finalized !== '1') return false;
  if (String(existing.dataset.msgId || '') !== String(gm.id)) return false;
  _syncRenderedGroupMessageIdentity(existing, gm);
  return true;
}

// Transform a streaming placeholder bubble into its finalized form:
// freeze the process rail (keep visible + collapsed by default),
// render markdown into [data-role="final"], append produced-files chip /
// form widget / created-agent chip / submission-tag stripping for user
// messages — everything appendChatMessage would have done. Pre-existing
// stream content (live deltas) is replaced with the canonical text from
// the GroupMessage so the bubble matches the persisted record.
function _finalizeActorPlaceholder(ph, gm, cid, archive) {
  if (!ph || !gm) return;
  if (gm.id) {
    const container = document.getElementById('chat-history');
    const existing = container?.querySelector(`.chat-message[data-msg-id="${CSS.escape(String(gm.id))}"]`);
    if (existing && existing !== ph) {
      _syncRenderedGroupMessageIdentity(existing, gm);
      ph.remove();
      return;
    }
  }
  const container = document.getElementById('chat-history');
  const existingByKey = _findRenderedGroupMessage(container, gm, ph);
  if (existingByKey) {
    if (gm.id && !existingByKey.dataset.msgId) {
      existingByKey.remove();
    } else {
      _syncRenderedGroupMessageIdentity(existingByKey, gm);
      ph.remove();
      return;
    }
  }
  ph.dataset.fromActor = String(gm.from || '');
  ph.dataset.msgId = String(gm.id || '');
  if (gm.failure_kind) ph.dataset.failureKind = String(gm.failure_kind);
  if (gm.failure_code) ph.dataset.failureCode = String(gm.failure_code);

  // The placeholder was positioned at execution start. Once the canonical
  // reply arrives, adopt its persisted timestamp and move the row to the same
  // chronological position a history reload would use. This is especially
  // important when the user sends a queued message into the active run: the
  // final AI reply must settle after that newer user message instead of
  // remaining visually pinned above it.
  _syncRenderedGroupMessageIdentity(ph, gm);
  const timeEl = ph.querySelector('.chat-msg-time');
  const displayTime = _messageDisplayTime(gm);
  if (timeEl && displayTime) timeEl.textContent = _formatMessageTime(displayTime);
  // Also fill the from chip in case state_changed never set it.
  _setPlaceholderActor(ph, gm.from, { cid, force: true, allowFallback: true });

  // Plan-announcement label (commander first plan_set).
  if (gm.plan_announcement) {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble && !bubble.querySelector('.chat-plan-announce')) {
      const lbl = document.createElement('div');
      lbl.className = 'chat-plan-announce';
      lbl.innerHTML = `${_uiIconHtml('clipboard-list', 'ui-icon chat-plan-announce-icon')}<span>${escapeHtml(t('chat.plan_announce'))}</span>`;
      bubble.insertBefore(lbl, bubble.firstChild);
    }
  }

  // Final markdown body: reuses the legacy helper which preserves the
  // .stream-process rail (collapsed if non-empty, hidden if empty) so
  // tool calls stay scannable after the reply lands.
  const text = gm.display_phase === 'commentary' ? '' : String(gm.text || '');
  const failedAssistant = _isStructuredFailure(gm);
  const interruptedAssistant = _isInterruptedAssistantMessage(gm);
  // The merged body already carries the replies settled earlier in the turn.
  if (Array.isArray(gm._answer_segs) && gm._answer_segs.length && typeof ph.querySelectorAll === 'function') {
    for (const block of Array.from(ph.querySelectorAll('[data-role="settled-answer"]'))) {
      if (gm._answer_segs.includes(Number(block.dataset.answerSeg))) block.remove();
    }
  }
  _streamingSetFinal(ph, text, { archive: archive && !failedAssistant && !interruptedAssistant });
  // The canonical message owns the settled process history. A dispatch
  // boundary may have retired the live row that rendered early commentary,
  // while the replacement row saw only the post-handback synthesis. Rebuild
  // from `gm.process` so live settlement and a cold history load expose the
  // same complete, de-duplicated rail.
  if (gm.process?.length || gm.process_parts?.length) {
    ph.querySelector('.stream-process')?.remove();
    _renderPersistedProcess(ph, gm.process || [], {
      expanded: !gm.display_phase && !text.trim() && _processItemsHavePublicCommentary(gm.process),
      parts: gm.process_parts,
    });
  }
  // Earlier segments of a foldable turn appear inside the shared process disclosure. The
  // records are canonical: a slot the stream left empty (renderer attached or
  // rebuilt mid-turn) is filled here, matching a cold history load.
  if (Array.isArray(gm._narration) && gm._narration.length) {
    for (const item of gm._narration) {
      _appendNarrationBlock(ph, item.seg, item.text, { canonical: true, paint: false });
    }
  }
  if (failedAssistant) {
    _mountEmptyResponseNotice(ph, gm);
    _attachFailedAssistantActions(ph, () => _messageTextForActions(ph, text));
  } else if (interruptedAssistant) {
    _attachInterruptedAssistantActions(ph, () => _messageTextForActions(ph, text), { archive });
  }
  // NB: the conversation-level failed mark is NOT set here. It is owned by the
  // cross-cid message hook in `_handleGroupBusEvent` (fires for foreground AND
  // background convs, before finalize) and by `_syncFailedFromHistory` (cold
  // load / polled recovery). Keeping it out of this DOM-finalize path avoids
  // missing background convs and no-placeholder appends.

  // Lazily allocate the below-bubble actions row (post-stream placeholders
  // didn't get one at creation time; appendChatMessage history bubbles do).
  let actionsRow = ph.querySelector('[data-role="msg-actions"]');
  if (!actionsRow) {
    actionsRow = document.createElement('div');
    actionsRow.className = 'chat-msg-actions';
    actionsRow.dataset.role = 'msg-actions';
    ph.appendChild(actionsRow);
  }

  // Created-agent chips (commander quick-create / quick-edit) — stable footer
  // inside the bubble, independent of hover-only message actions.
  const gmCreated = _normalizeCreatedAgents(gm);
  if (gmCreated) {
    for (const payload of gmCreated) _mountCreatedAgentChip(ph, payload);
  }
  // Created-skill chip (commander skill create / edit).
  const gmSkills = _normalizeCreatedSkills(gm);
  if (gmSkills) {
    for (const payload of gmSkills) _mountCreatedSkillChip(ph, payload);
  }
  _mountSavedTaskChips(ph, gm.saved_tasks);

  // Form widget (agent → user input form).
  if (gm.form && typeof window.renderChatInputForm === 'function') {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble && !bubble.querySelector('.chat-input-form')) {
      const host = document.createElement('div');
      bubble.appendChild(host);
      const formMessage = {
        role: 'assistant',
        form: gm.form,
        _msg_id: gm.id,
      };
      _mountChatInputForm(host, ph, formMessage, { cid });
    }
  }

  if (Array.isArray(gm.marketplace_requests) && gm.marketplace_requests.length) {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble) {
      const reqMessage = {
        role: 'assistant',
        marketplace_requests: gm.marketplace_requests,
        _msg_id: gm.id,
      };
      _mountMarketplaceInstallRequests(bubble, ph, reqMessage, { cid });
    }
  }
  if (Array.isArray(gm.app_nav_requests) && gm.app_nav_requests.length) {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble) _mountAppNavRequests(bubble, { app_nav_requests: gm.app_nav_requests });
  }

  // Interactive web-app artifacts (chat-app:// iframe). Idempotent — skips
  // ids already mounted in this bubble.
  if (Array.isArray(gm.artifacts) && gm.artifacts.length && typeof window.mountMessageArtifacts === 'function') {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble) window.mountMessageArtifacts(bubble, gm.artifacts, cid);
  }
  if (Array.isArray(gm.produced) && gm.produced.length) {
    _mountMessageProducedFooter(ph, gm.produced);
  }
  _mountMessageRunFactsFooter(ph, gm.run_facts);
  _scheduleConversationInfoFileRefresh(cid);
}

// Group-chat bus event router. Each event is one of:
//   { type: 'message', cid, msg: GroupMessage, turn_id? }
//   { type: 'process', cid, actor, turn_id?, data: { type, text?, event? } }
//   { type: 'artifact_created', cid, actor, turn_id?, artifact: { id, title, agent_id } }
//   { type: 'state_changed', cid, state: { status, in_flight }, active_turns? }
//   { type: 'member_joined', cid, actor }
//   { type: 'aborted', cid }
function _handleGroupBusEvent(cid, streamingMsg, evData, { archive = false } = {}) {
  if (!evData || typeof evData !== 'object') return;
  if (evData.type === 'message') {
    window.CliAsyncInput?.observe(cid, evData.msg);
    _rememberHistoryLoadMessage(cid, evData.msg, !!evData.turn_end);
    if (evData.msg?.form?.closed_by_reply) {
      const key = `${cid}::${evData.msg.form.agent_id}`;
      const mount = _agentFormMounts.get(key);
      if (mount?.formId === evData.msg.form.form_id) {
        if (mount.el?.isConnected) {
          mount.el.innerHTML = '';
          window.renderChatInputForm(mount.el, evData.msg, { cid });
        }
        _agentFormMounts.delete(key);
      }
      return;
    }
  }
  if (evData.type === 'state_changed') {
    window.CliAsyncInput?.setActiveTurns(cid, Array.isArray(evData.active_turns)
      ? _normaliseActiveTurns(evData.active_turns) : undefined);
  } else if (evData.type === 'aborted') {
    window.CliAsyncInput?.setActiveTurns(cid, []);
  }
  if (
    evData.type === 'process'
    || evData.type === 'artifact_created'
    || (evData.type === 'message' && evData.msg && evData.msg.from !== 'user')
  ) {
    _lastGroupWorkEventAt.set(cid, Date.now());
  }
  // Bump the conv to the top of the sidebar list whenever a user-visible
  // message lands — applies to both currently-viewed and background convs,
  // so the sidebar stays ordered by last activity in real time. Skip
  // internal commander→agent dispatch records (they're not visible in the
  // user's view; visible end-of-turn replies will bump shortly after).
  if (evData.type === 'message' && evData.msg && !evData.msg.dispatch) {
    // Conversation-level failed mark — evaluated here for BOTH the open conv and
    // BACKGROUND convs (this runs before the cross-cid buffer/return below), so a
    // task that fails while the user is looking elsewhere lights up its sidebar
    // row immediately. That's the whole point: surface which conversations
    // failed without having to open them. Keys off the actor's END-OF-TURN reply
    // and the STRUCTURED failure signal only — last reply wins, a clean reply
    // clears. `onAssistantStart` clears on the next turn (covers Retry).
    if (evData.turn_end && evData.msg.from !== 'user') {
      _setConvTurnSettlement(
        cid,
        _isStructuredFailure(evData.msg) ? 'failed' : 'completed',
        {
          source: 'turn_end_reply',
          runId: evData.turn_id,
          // Do not manufacture a canonical ordering timestamp from renderer
          // receive time when an older producer omits `msg.ts`.
          finishedAtMs: Date.parse(evData.msg.ts || ''),
        },
      );
      // Video review panel: production state only changes through agent
      // turns, so refresh (debounced, current-conversation-only) here.
      try { window.VideoCanvas?.notifyTurnEnd?.(cid); } catch (_) { /* optional surface */ }
    }
    _bumpConvToTop(cid, evData.msg.ts);
    if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid);
    // Mark commander as "in chat" the moment it speaks here, so the
    // chat header's actor stack adds the commander avatar without waiting
    // for the next `listConversations` to re-derive it from <cid>.jsonl.
    if (evData.msg.from === 'commander' && Array.isArray(conversations)) {
      const conv = conversations.find((x) => x && x.conversation_id === cid);
      if (conv && !conv.commander_in_chat) {
        conv.commander_in_chat = true;
        if (cid === currentCid) {
          try { _refreshChatHeader(); } catch (_) { /* not yet bound */ }
        }
      }
    }
    if (evData.msg.from !== 'user') _scheduleConversationInfoFileRefresh(cid);
    // Global cache refresh — must happen BEFORE the cross-cid early-return
    // below, since the agents/skills tabs are global UI surfaces. Without
    // this hop, creating a skill / agent from a background conv leaves
    // `_agentsCache` / `_skillsCache` stale: the tab still shows the old
    // list until manual refresh. The per-bubble chip mount path also calls
    // these (via `_mountCreatedAgentChip` / `_mountCreatedSkillChip`),
    // but only for the conv the user is currently viewing — this branch
    // is the catch-all so background-conv creates still propagate.
    if (_normalizeCreatedAgents(evData.msg)) { try { loadAgents?.(true); } catch (_) {} }
    if (_normalizeCreatedSkills(evData.msg) && typeof loadSkills === 'function') {
      try { loadSkills(true); } catch (_) {}
    }
  }
  // The task board consumes events even when the conversation is offscreen.
  // Only reposition the active reply when this conversation is visible.
  // Dropping offscreen events was a durable corruption instead of a
  // cosmetic one — task state is absorbing, the once-per-cid `/tasks` seed
  // never re-reads, and the board's only repair runs on a stream (re)connect.
  // Observed 2026-08-27: a 5.6-minute CLI turn settled `done` at 21:23:39
  // while the user was in another conversation; both event streams relayed the
  // terminal, this guard dropped it, and the row was still painted 运行中
  // twelve minutes later with tasks.json already reading `done`.
  if (_taskBoardEventBypassesViewGuard(evData)) {
    if (window.TaskBoard) window.TaskBoard.onEvent(cid, evData);
    return;
  }
  // Cross-cid leakage guard: per-cid controllers stay alive when the user
  // navigates away mid-stream (a legit pattern — let the conv finish in
  // the background, sidebar badge tracks completion). But all cids share
  // the SAME `chat-history` DOM, and `_createStreamingAssistantMessage`
  // appends fresh placeholder bubbles to whatever element
  // `getElementById('chat-history')` returns — i.e. the currently-viewed
  // conv. Without this guard, switching from cid A (still streaming) to
  // cid B causes A's process / state_changed events to mint NEW bubbles
  // inside B's view, so users see "two streams running simultaneously".
  // Persistence isn't affected (jsonl is written by the bus regardless).
  // Observer-delivered events are dropped here to avoid a second delivery
  // path. A view rebuild reads the main process's active display snapshot;
  // only legacy unsequenced producers need the bounded milestone buffer.
  if (evData.type === 'process') {
    if (_isSnapshottedProcess(cid, evData) || _deferHistoryLoadProcess(cid, evData)) return;
  }
  const recoveringVisible = _conversationHistoryLoad?.cid === cid && _conversationHistoryLoad.painted;
  if (!_isConversationDisplayVisible(cid) || (_offViewLiveDisplayDirty.has(cid) && !recoveringVisible)) {
    // Level state and task completion remain current even while transcript
    // rendering is suspended. No execution, storage or cancellation is changed.
    if (evData.type === 'state_changed') {
      const st = evData.state || {};
      const inFlight = Array.isArray(st.in_flight) ? st.in_flight.slice() : [];
      const activeTurns = _normaliseActiveTurns(evData.active_turns);
      _rememberServerFloor(cid, st);
      _latestInFlight.set(cid, inFlight);
      _latestActiveTurns.set(cid, activeTurns);
      setGroupConversationBusy(cid, st.status === 'running' || inFlight.length > 0 || activeTurns.length > 0);
    } else if (evData.type === 'aborted') {
      setGroupConversationBusy(cid, false);
      _latestInFlight.set(cid, []);
      _latestActiveTurns.set(cid, []);
    }
    _offViewLiveDisplayDirty.add(cid);
    if (evData.type === 'process' && !Number.isSafeInteger(evData.display_seq)) {
      _bufferOffViewGroupProcessEvent(cid, { type: 'event', event: { stream: 'group', data: evData } });
    }
    _refreshVisibleConversationDisplay(cid);
    return;
  }
  if (evData.type === 'message') {
    const gm = evData.msg;
    if (!gm) return;
    _rememberHistoryLoadMessage(cid, gm, !!evData.turn_end);
    // Edit chats may already have an optimistic node; main conversations do
    // not paint one until this persisted event arrives. The shared helper
    // claims an existing node when present or creates the admitted bubble.
    if (gm.from === 'user') {
      _renderOrClaimPersistedUserMessage(cid, gm);
      return;
    }
    // Internal plan-step dispatch (commander → agent) stays in canonical
    // history for recovery; the user view ignores it. See loadConversationHistory's
    // matching filter for refresh consistency.
    if (gm.dispatch) return;
    // `turn_end: true` ONLY when this message is the actor's own end-of-turn
    // reply (bus marks it via runTurn). Tool-emitted side-effect messages
    // (plan_set's plan announcement, plan_executor's commander → agent
    // dispatch) come WITHOUT this flag — they're "the actor said this
    // mid-turn", not "the actor is done." Consuming the streaming
    // placeholder for mid-turn messages causes a stuck-bubble bug:
    // post-tool process events recreate a new placeholder that nothing
    // ends up consuming when the actor's actual turn finishes silent.
    const isTurnEnd = !!evData.turn_end;
    // A persisted native assistant or Commander segment owns its live row.
    // Mid-turn side-effect messages have no segment and remain independent.
    const isSegment = !isTurnEnd && gm.seg !== undefined && gm.seg !== null;
    if (isTurnEnd || isSegment) {
      // `conversations.sendStream` and its recovery observer both carry
      // persisted messages. Whichever reaches the DOM first owns finalization;
      // the second is a replay, not a missing-row failure and not another
      // auto-recipient trigger.
      if (_isFinalizedGroupMessageReplay(cid, gm)) return;
      // Finalize THIS actor's placeholder in place — preserves the process
      // rail (tool calls, progress lines) accumulated during the turn so
      // it stays readable after the reply settles. If we don't have a
      // placeholder (history-replay race, or message arrived before any
      // state_changed), fall back to a fresh appendChatMessage.
      // Rows opened by earlier segments of this same turn that never got a
      // record of their own are superseded by this reply.
      if (gm.turn_id && gm.seg !== undefined && gm.seg !== null) {
        // A mid-turn record of a foldable turn joins the turn's live row as
        // narration, whether it lands after the next segment's first token
        // (the usual order) or before it.
        if (isSegment && _isFoldableSegmentActor(String(gm.from || ''))) {
          const turnRow = _liveTurnRow(cid, String(gm.from || ''), gm.turn_id);
          if (turnRow && _absorbRecordIntoLiveTurnRow(cid, gm, turnRow)) return;
          // A turn can settle before every segment record has been delivered:
          // an abnormal end (idle timeout, killed process) emits the terminal
          // record first and flushes the earlier segments after the stream
          // closed. By then no live row is left to join, so hand the record to
          // the settled row the way a history page does. Without this each
          // late record appends a bubble of its own and only a reload — which
          // goes through the batch merge — folds them back into one.
          if (_absorbEarlierTurnPage(
            cid, String(gm.from || ''), _normaliseTurnId(gm.turn_id), [gm],
          )) return;
        }
        _dropSupersededTurnRows(cid, String(gm.from || ''), gm.turn_id, gm.seg);
      }
      // Identity first, then the controller's initial row. Appending is the
      // last resort, not the fallback for a lookup miss: a keyed record that
      // appends beside a row already showing its text is the duplicate-bubble
      // class this render-key scheme exists to close.
      const ph = _claimRenderNodeForMessage(cid, gm)
        || _adoptFallbackRowForMessage(cid, gm, streamingMsg);
      if (ph && ph.parentElement) {
        _finalizeActorPlaceholder(ph, _mergedTurnRecord(cid, gm), cid, archive);
        _stampTurnEndRow(ph, gm, isTurnEnd);
      } else {
        const recordKey = _messageRenderKey(gm);
        if (recordKey) _reportUnclaimedKeyedRecord(cid, gm, recordKey);
        const legacy = _groupMsgToLegacy(_mergedTurnRecord(cid, gm));
        const bubble = appendChatMessage(legacy, true, { cid, archive });
        if (bubble) bubble.dataset.fromActor = String(gm.from || '');
        if (bubble) _stampTurnEndRow(bubble, gm, isTurnEnd);
        // Cache-refresh parity with `_mountCreatedAgentChip`: the placeholder
        // path goes through it (which calls loadAgents/loadSkills(true)),
        // but this fallback runs appendChatMessage directly which only
        // paints the chip — without this hop, fast turns that emit zero
        // process events leave _agentsCache / _skillsCache stale, so the
        // newly-created agent is missing from the agents tab and the @
        // picker until a manual refresh.
        if (_normalizeCreatedAgents(gm)) { try { loadAgents?.(true); } catch (_) {} }
        if (_normalizeCreatedSkills(gm) && typeof loadSkills === 'function') {
          try { loadSkills(true); } catch (_) {}
        }
      }
      if (isTurnEnd) _evaluateAutoRecipient(cid);
    } else {
      // Mid-turn side-effect message (plan announcement etc., no `seg`) —
      // append a new bubble alongside, leave the streaming placeholder alive
      // for the rest of the actor's turn.
      const legacy = _groupMsgToLegacy(gm);
      const bubble = appendChatMessage(legacy, true, { cid, archive });
      if (bubble) bubble.dataset.fromActor = String(gm.from || '');
    }
    // (Removed pre-seed-recipient-placeholder logic.) Earlier I pre-created
    // placeholders for each `gm.to` agent on commander's dispatch message,
    // hoping to pin bubble order to dispatch sequence. But that interleaves
    // dispatch bubbles with placeholders in the DOM (`A_dispatch, A_ph,
    // B_dispatch, B_ph, ...`) — exactly the "messy realtime order" the user
    // complained about.
    //
    // Bus naturally serializes top-level turns (one per-conversation runtime
    // inbox; sync queue.push + wake → microtask), and `markInFlight` is
    // mutex-guarded. So
    // `state_changed` events arrive at renderer in dispatch order. The
    // `state_changed` handler creates each agent's placeholder at the end
    // of `chat-history` in turn, AFTER all dispatch bubbles. Final layout:
    // `[A_dispatch, B_dispatch, C_dispatch, A_ph, B_ph, C_ph]` — matches
    // the post-refresh / jsonl order.
  } else if (evData.type === 'process') {
    const actor = String(evData.actor || '');
    const turnId = _eventTurnId(evData);
    const data = evData.data || {};
    if (!actor) return;
    // No duplicate rejection here: the observer skips `process` events while
    // the primary stream is alive (`_isPrimaryOwnedLiveEvent`), so a stable
    // event is delivered once. A re-delivered one could no longer recreate a
    // consumed Commander bubble anyway — rows are addressed by render key, and
    // a settled row is never reopened as a streaming target.
    // Once Commander has flushed a segment it is inside a dispatch loop, and
    // its remaining tool progress is orchestration bookkeeping while a delegated
    // agent works. Opening a row for that would put an empty "thinking"
    // Commander bubble beside the agent's reply for the whole hand-off. Wait for
    // real output: a delta (or the persisted record) opens the row instead.
    const visiblePlanEvent = data.type === 'event' && _isProcessPlanEvent(data.event);
    const orchestrationIdle = actor === 'commander'
      && Number(evData.seg) > 0
      && data.type !== 'delta'
      && !visiblePlanEvent
      && !_findRenderNode(cid, _segmentRenderKey(turnId, evData.seg));
    const target = orchestrationIdle ? null : _ensureActorPlaceholder(
      cid, actor, streamingMsg, turnId, undefined, undefined, evData.seg,
    );
    // A settled turn can receive events for another (or missing) segment.
    // Reject those before recovering the busy UI. Live targets were already
    // checked by _ensureActorPlaceholder; avoid another scan on every token.
    if (!target && turnId && _turnHasEndedRow(cid, turnId)) return;
    if (!target && !orchestrationIdle) {
      // Terminal content is authoritative. A process event buffered by a
      // redundant stream can arrive after that row is finalized; dropping it
      // preserves the final text and makes terminal-late delivery idempotent.
      const renderKey = turnId ? _segmentRenderKey(turnId, evData.seg) : _pendingRenderKey(actor);
      const settledTarget = renderKey ? _findRenderNode(cid, renderKey) : null;
      if (settledTarget?.dataset?.finalized === '1') return;
      _convLog.warn('group process target missing', {
        cid,
        actor,
        kind: data.type || '',
      });
      return;
    }
    // A renderer can attach after the actor's initial `state_changed(running)`
    // event has already passed (refresh, tab switch, scheduled/remote run).
    // Process events are proof that work is still active, so recover the
    // composer state here instead of leaving the button in blue "send" mode
    // while a live placeholder is visibly thinking.
    if (!isGroupConversationBusy(cid)) {
      setGroupConversationBusy(cid, true);
      _updateConvSidebarBadge(cid, true);
      startPolling(cid);
      if (cid === currentCid) _updateConvSendUI(cid);
    }
    if (orchestrationIdle) return;
    // Diagnostic — count how many deltas reach the renderer per actor.
    // If this number is much smaller than the bus emit count from the
    // turn-end log, the bottleneck is upstream (IPC batching). If it's
    // similar, the bottleneck is in the rAF flush / markdown render.
    if (typeof window !== 'undefined') {
      window._convDeltaCount = window._convDeltaCount || {};
      if (data.type === 'delta') {
        window._convDeltaCount[actor] = (window._convDeltaCount[actor] || 0) + 1;
      }
    }
    try {
      if (data.type === 'native-message-commentary' && typeof data.text === 'string') {
        // The message is calling a tool. Its segment stays open for the tools.
        if (Number(evData.seg) === _rowSegmentIndex(target)) {
          _demoteBodyToNarration(target, Number(evData.seg), data.text);
        }
      } else if (data.type === 'native-message-finalized' && data.phase === 'commentary' && typeof data.text === 'string') {
        if (Number(evData.seg) === _rowSegmentIndex(target)) {
          _demoteBodyToNarration(target, Number(evData.seg), data.text);
        } else {
          _appendNarrationBlock(target, Number(evData.seg), data.text, { canonical: true });
        }
      } else if (data.type === 'native-message-finalized' && data.phase === 'final_answer'
          && typeof data.text === 'string') {
        if (Number(evData.seg) === _rowSegmentIndex(target)) {
          _settleBodyAsAnswer(target, Number(evData.seg), data.text);
        } else {
          _paintSettledAnswer(target, Number(evData.seg), data.text);
        }
      } else if (data.type === 'draft-discard') {
        _streamingDiscardDraft(target, data.text, data.keepChars);
      } else if (data.type === 'commentary-finalized') {
        _advanceStreamingMessageActivityPosition(target);
        _streamingFinalizeCommentary(target, data.text);
        _streamingUpdateActivity(target, t('chat.activity_writing'));
      } else if (data.type === 'delta' && typeof data.text === 'string') {
        // Token-by-token streaming → write into the placeholder's final
        // body so the user sees the reply form character-by-character.
        if (data.text) _advanceStreamingMessageActivityPosition(target);
        _streamingAppendFinalDelta(target, data.text, data.phase);
        _streamingUpdateActivity(target, t('chat.activity_writing'));
      } else if (data.type === 'progress' && data.text) {
        _advanceStreamingMessageActivityPosition(target);
        const evt = data.event && data.event.stream ? data.event : null;
        if (_runtimeDurationMsFromEvent(evt) != null) {
          _updateStreamingRuntimeSummary(target, evt);
        } else {
          _appendProjectedProcessRow(target, _projectProcessRow(
            evt,
            _processDisplayContextForMessage(target),
            data.text,
          ));
        }
        if (evt) _streamingUpdateActivityFromEvent(target, evt);
        else _streamingUpdateActivity(target, t('chat.activity_working'));
      } else if (data.type === 'event') {
        _advanceStreamingMessageActivityPosition(target);
        const evt = data.event || {};
        // `_renderAgentEvent` owns both formatting and lifecycle-keyed row
        // upserts. A terminal event normally replaces its start row in place,
        // so an unchanged row count is success rather than a render failure.
        _renderAgentEvent(target, evt);
        _streamingUpdateActivityFromEvent(target, evt);
      }
    } catch (err) {
      const evt = data.event || {};
      // Rendering may fail after the keyed row was already appended (for
      // example while following scroll position). Retrying here without a
      // transaction boundary would turn a recoverable UI error into a visible
      // duplicate, so the single projection attempt remains authoritative.
      _convLog.warn('group process render failed', {
        cid,
        actor,
        kind: data.type || '',
        stream: evt.stream || '',
        error: String(err && err.message || err),
      });
    }
  } else if (evData.type === 'artifact_created') {
    const actor = String(evData.actor || evData.artifact?.agent_id || '');
    const turnId = _eventTurnId(evData);
    const artifact = evData.artifact || {};
    if (!actor || !artifact.id) return;
    if (!isGroupConversationBusy(cid)) {
      setGroupConversationBusy(cid, true);
      _updateConvSidebarBadge(cid, true);
      startPolling(cid);
      if (cid === currentCid) _updateConvSendUI(cid);
    }
    const target = _ensureActorPlaceholder(
      cid, actor, streamingMsg, turnId, undefined, undefined, evData.seg,
    );
    const bubble = target?.querySelector?.('.chat-bubble');
    if (bubble && typeof window.mountMessageArtifacts === 'function') {
      _advanceStreamingMessageActivityPosition(target);
      window.mountMessageArtifacts(bubble, [artifact], cid);
      _stickBottomFromMsg(target);
    }
  } else if (evData.type === 'segment_boundary') {
    // A dispatch boundary. Whatever live row this actor still holds for the turn
    // is orchestration bookkeeping — the tool call that performed the dispatch —
    // and would otherwise sit as an empty bubble beside the delegated agent's
    // reply for the whole hand-off. Rows the bus already persisted carry a
    // message id and are left alone, so a narration segment survives untouched.
    const actorId = String(evData.actor || '');
    if (actorId) {
      for (const row of _unpersistedTurnRows(cid, actorId, _eventTurnId(evData))) {
        _groupPlaceholders.delete(_phKey(cid, row.dataset.renderKey || ''));
        row.remove();
      }
    }
  } else if (evData.type === 'state_changed') {
    // Each in_flight actor gets a placeholder so its delta tokens / tool
    // calls render in its own bubble even before its `message` arrives.
    // Adopt the controller's initial placeholder for the first actor.
    const st = evData.state || {};
    const inFlight = Array.isArray(st.in_flight) ? st.in_flight.slice() : [];
    const hasActiveTurnsField = Array.isArray(evData.active_turns);
    const activeTurns = _normaliseActiveTurns(evData.active_turns);
    // Mirror the recipient choice independently from the active workers below.
    _rememberServerFloor(cid, st);
    setGroupConversationBusy(cid, st.status === 'running' || inFlight.length > 0 || activeTurns.length > 0);
    const primary = _ensureRuntimeActorPlaceholders(
      cid, streamingMsg, activeTurns, inFlight, hasActiveTurnsField,
    );
    const pendingState = pendingConvs.get(cid);
    if (primary && pendingState && !pendingState.aborted) pendingState.loadingEl = primary;
    // Reconcile against the snapshot. `state` is level-triggered — the relay
    // Server stores it last-write-wins and replays it on every WS reconnect —
    // so an actor that has dropped out of `in_flight` is no longer running.
    // Drop its EMPTY streaming placeholder: an orphan dancing-dots bubble that
    // no `message` / `turn_silent` will ever consume (the stuck "thinking"
    // bubble seen on iOS when a stale running snapshot trails the turn-end one).
    // Same content guard as the `aborted` sweep below — a placeholder that
    // accumulated a process rail / final text is owned by a worker whose
    // turn-end event will finalize it, so leave those alone.
    const _liveKeys = new Set();
    for (const actorId of inFlight) {
      _liveKeys.add(_phKey(cid, _pendingRenderKey(actorId)));
    }
    const _liveSegmentPrefixes = [];
    for (const turn of activeTurns) {
      _liveKeys.add(_phKey(cid, _pendingRenderKey(turn.actor)));
      _liveSegmentPrefixes.push(_phKey(cid, `s:${turn.turn_id}:`));
    }
    for (const k of Array.from(_groupPlaceholders.keys())) {
      if (!k.startsWith(`${cid}|`)) continue;
      if (_liveKeys.has(k) || _liveSegmentPrefixes.some((prefix) => k.startsWith(prefix))) continue;
      const ph = _groupPlaceholders.get(k);
      // The map is only a lookup cache; duplicate delivery or history recovery
      // can cache a persisted row here too. A state snapshot may retire live
      // placeholders, but it must never remove a canonical history record.
      if (ph?.dataset?.msgId) {
        _groupPlaceholders.delete(k);
        continue;
      }
      const processBody = ph?.querySelector('[data-role="process"]');
      const hasProcess = !!processBody && processBody.children.length > 0;
      const finalBody = ph?.querySelector('[data-role="final"]');
      const hasFinalText = !!finalBody && (finalBody.textContent || '').trim().length > 0;
      if (hasProcess || hasFinalText) continue;
      _groupPlaceholders.delete(k);
      if (ph && ph.parentElement) ph.remove();
    }
    _latestInFlight.set(cid, inFlight);
    _latestActiveTurns.set(cid, hasActiveTurnsField ? activeTurns : []);
    // Floor already mirrored above (before seeding). Re-point the composer chip.
    _evaluateAutoRecipient(cid);
    if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid, { silent: true });
    _updateConvSidebarBadge(cid, false);
    if (cid === currentCid) {
      _syncTaskBoardForRuntimeState(cid);
      _updateConvSendUI(cid);
    }
  } else if (evData.type === 'aborted') {
    _stopRuntimeActorRecovery(cid);
    setGroupConversationBusy(cid, false);
    _latestInFlight.set(cid, []);
    _latestActiveTurns.set(cid, []);
    _refreshTaskSurfacesAfterAbort(cid);
    // Only drop EMPTY placeholders here (queued-but-not-yet-running workers
    // whose queue got cleared by bus.abort never fire runTurn → no follow-up
    // message/turn_silent → their dancing-dot placeholder would be orphaned
    // forever without this sweep).
    //
    // Placeholders that already accumulated process content (tool calls,
    // progress lines, deltas) belong to a worker whose `runTurn` IS in
    // flight — its abort path will emit a `message` (persist with process
    // info attached) or `turn_silent` event right after this; let those
    // handlers consume the same DOM node so the user sees a single
    // continuous bubble (process rail rendered during streaming → text body
    // finalized in place) instead of the original "process info disappears,
    // then reappears in a new bubble" jump caused by aggressive removal.
    for (const k of Array.from(_groupPlaceholders.keys())) {
      if (!k.startsWith(`${cid}|`)) continue;
      const ph = _groupPlaceholders.get(k);
      const processBody = ph?.querySelector('[data-role="process"]');
      const hasProcess = !!processBody && processBody.children.length > 0;
      const finalBody = ph?.querySelector('[data-role="final"]');
      const hasFinalText = !!finalBody && (finalBody.textContent || '').trim().length > 0;
      if (hasProcess || hasFinalText) continue; // owned by a running worker — leave for message/turn_silent
      _groupPlaceholders.delete(k);
      if (ph && ph.parentElement) ph.remove();
    }
    _updateConvSidebarBadge(cid, false);
    if (cid === currentCid) {
      _syncTaskBoardForRuntimeState(cid);
      _updateConvSendUI(cid);
    }
  } else if (evData.type === 'turn_silent') {
    // The actor's turn ended without producing a persisted message
    // (executor returned outcome=silent). Two sub-cases:
    //   (a) Placeholder accumulated process info (tool calls, progress
    //       lines, deltas) — FREEZE it as a finalized "thinking trail"
    //       bubble. Don't delete: user wants to see what the actor did
    //       during the silent turn (e.g. commander wrote a plan via
    //       plan_set; the process trail shows the tool call + reasoning).
    //   (b) Placeholder is empty (no process events) — DELETE it. Nothing
    //       useful to preserve; an empty zombie bubble is just noise.
    const actorId = String(evData.actor || '');
    if (actorId) {
      // The turn's live rows, oldest first. Everything before the last one is
      // superseded residue from earlier segments of the same silent turn.
      const rows = _unpersistedTurnRows(cid, actorId, _eventTurnId(evData));
      const ph = rows.pop() || null;
      for (const stale of rows) {
        _groupPlaceholders.delete(_phKey(cid, stale.dataset.renderKey || ''));
        stale.remove();
      }
      if (ph) {
        ph.dataset.finalized = '1';
        const processBody = ph.querySelector('[data-role="process"]');
        const procLines = processBody ? Array.from(processBody.children) : [];
        const hasProcess = procLines.length > 0;
        // A silent turn that ONLY routed (a delegation call, plus the reads the
        // commander did to decide the routing) carries nothing worth showing:
        // the commander already announced the delegation in its own prose
        // message (a seg bubble), and the delegate's reply follows. Freezing it
        // leaves a redundant, out-of-order process-only bubble (it settles at
        // the silent turn's end — AFTER the delegate has already rendered — so
        // it reads as the commander "speaking again" below the reply). Treat it
        // like an empty turn and drop the bubble. Any real work in the trail
        // (a plan_set, write_file, bash, a non-routing tool) keeps the freeze
        // path. A common trigger is `read_file <agent>/agent.json` before
        // `hand_off_to`, which the old "every line is hand_off_to" check missed.
        const eventNames = procLines.map((el) => (el.dataset && el.dataset.eventName) || '');
        const routingOnly = hasProcess && _isRoutingOnlyEventNames(eventNames);
        // Do not infer terminal-delivery semantics from the tool mix. The main
        // process marks a successful hand_off_to explicitly because prep tools
        // (including failed manage_execution_plan calls) may precede it. In
        // that case the target agent's bubble is already the answer, so even a
        // process-bearing commander placeholder must be removed.
        const terminalHandoff = evData.reason === 'terminal_handoff';
        const discardPlaceholder = hasProcess
          && _shouldDiscardSilentPlaceholder(evData.reason, eventNames);
        if (hasProcess && !discardPlaceholder) {
          // Freeze the bubble: hide thinking dots, leave process rail as
          // a folded "completed thinking" bubble. Empty final body = no main text.
          // `data-frozen-silent="1"` opts this bubble out of the stream-end
          // orphan purge — see `_settleDanglingActorPlaceholders`. Without
          // the opt-out the purge (which uses "no msg-id" as the orphan
          // signal) would sweep this intentional process-only trail too.
          if (typeof _streamingSetFinal === 'function') {
            _streamingSetFinal(ph, '', { archive: false });
          }
          ph.dataset.finalized = '1';
          ph.dataset.frozenSilent = '1';
          _convLog.info('turn_silent received (frozen)', { cid, actor: actorId });
        } else if (ph.parentElement) {
          ph.remove();
          _convLog.info('turn_silent received (removed)', { cid, actor: actorId, routingOnly, terminalHandoff });
        }
      }
    }
  } else if (evData.type === 'member_joined') {
    // Refresh the cache so subsequent bubbles and already-mounted
    // placeholders can render the agent's real name/avatar instead of the
    // neutral streaming shell.
    _rememberGroupActor(cid, evData.actor);
    _refreshGroupMembers(cid);
  }
}

// Append a "view details" chip to the bottom of a streaming bubble.
// Idempotent per agent_id — repeat calls for the same id no-op; calls for
// different ids accumulate into the same `.chat-msg-created-agent` row.
function _mountCreatedAgentChip(msg, payload) {
  if (!msg || !payload || !payload.agent_id) return;
  const bubble = msg.querySelector('.chat-bubble');
  if (!bubble) return;
  const aid = payload.agent_id;
  if (bubble.querySelector(`.chat-msg-created-agent-chip[data-agent-id="${CSS.escape(aid)}"]`)) return;
  let wrap = bubble.querySelector('.chat-msg-created-agent:has(.chat-msg-created-agent-chip[data-agent-id])');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'chat-msg-created-agent';
    bubble.appendChild(wrap);
  }
  // Render an array of one + extract the inner chip(s) so we append into
  // the existing wrap rather than nesting `.chat-msg-created-agent` rows.
  const tmp = document.createElement('div');
  tmp.innerHTML = _renderMessageCreatedAgentHtml([payload]);
  const newChips = tmp.querySelectorAll('.chat-msg-created-agent-chip');
  for (const chip of newChips) wrap.appendChild(chip);
  _hydrateMessageCreatedAgentChip(msg);
  // Refresh the agents-cache lazily so the user sees the new agent in the
  // sidebar list when they jump over. Non-fatal if it fails.
  try { if (typeof loadAgents === 'function') loadAgents(true); } catch (_) {}
}

// Skill mirror of `_mountCreatedAgentChip`. Skill chips and agent chips share
// CSS but remain in separate bubble-footer wrappers.
function _mountCreatedSkillChip(msg, payload) {
  if (!msg || !payload || !payload.skill_id) return;
  const bubble = msg.querySelector('.chat-bubble');
  if (!bubble) return;
  const sid = payload.skill_id;
  if (bubble.querySelector(`.chat-msg-created-agent-chip[data-skill-id="${CSS.escape(sid)}"]`)) return;
  // Find or create a wrapper that already holds skill chips. `:has(...)`
  // keeps us from accidentally appending into the agent-chip wrapper.
  let wrap = bubble.querySelector('.chat-msg-created-agent:has(.chat-msg-created-agent-chip[data-skill-id])');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'chat-msg-created-agent';
    bubble.appendChild(wrap);
  }
  const tmp = document.createElement('div');
  tmp.innerHTML = _renderMessageCreatedSkillHtml([payload]);
  const newChips = tmp.querySelectorAll('.chat-msg-created-agent-chip');
  for (const chip of newChips) wrap.appendChild(chip);
  _hydrateMessageCreatedSkillChip(msg);
  try { if (typeof loadSkills === 'function') loadSkills(true); } catch (_) {}
  // Invalidate the skill-detail file-tree cache so a user currently viewing
  // this skill sees the file set the commander just wrote (e.g. new
  // `scripts/foo.py`). Without this hop the tree on the detail page keeps
  // showing the pre-edit file list until the user navigates away and back.
  try {
    if (typeof invalidateSkillTreeCacheFor === 'function') invalidateSkillTreeCacheFor(payload.skill_id);
  } catch (_) {}
}

// `_splitMarkdownProseCode`, `_findOuterAgentRanges`, `_stripSurvivingAgentBlocks`,
// `_replaceOuterAgentBlocks` are defined in `./strip-structural-blocks.js` (loaded earlier
// in `index.html`). They live in their own file so vitest can pin the set-A /
// set-B fixtures (`test/renderer/strip-structural-blocks.test.ts`) — see that file for
// the invariant matrix. Wrap the i18n-aware placeholder here and delegate.
//
// Wrap placeholder text in an HTML `<em>` instead of markdown `_text_`:
// standard markdown requires word-boundary chars on each side of `_` for
// italic emphasis, and CJK glyphs don't count as word boundaries, so
// `_<CJK placeholder>_` renders with the underscores visible. `<em>` passes through
// renderMarkdownFull as-is (HTML inline tags are preserved by the markdown
// pipeline) and actually italicises the CJK text.
function _streamPlaceholderHtml(key) {
  return `\n<em class="stream-placeholder">${escapeHtml(t(key))}</em>\n`;
}

function _stripAgentCreateBlocksForStream(buf) {
  return _replaceOuterAgentBlocks(buf, _streamPlaceholderHtml('chat.create_agent_streaming_placeholder'));
}

function _skillStreamPlaceholderHtml() {
  return _streamPlaceholderHtml('chat.create_skill_streaming_placeholder');
}

// `<<<skill-file path=X ... >>>` blocks (skill edit chat). Different fence
// shape from `<agent>` (see strip-structural-blocks.js header) but same user-facing
// contract: streaming placeholder hides raw file content while the skill is
// being assembled. Do not surface per-file paths here: one skill can emit
// several file blocks, and repeating "Writing SKILL.md" made the stream noisy.
function _stripSkillFileBlocksForStream(buf) {
  const placeholder = _skillStreamPlaceholderHtml();
  return _replaceOuterSkillFileBlocks(buf, () => placeholder);
}

function _stripSkillEditProtocolBlocksForStream(buf) {
  const placeholder = _skillStreamPlaceholderHtml();
  let out = _replaceOuterTagBlocks(buf, 'skill-meta', placeholder);
  out = _replaceOuterTagBlocks(out, 'skill-as-package', placeholder);
  return _collapseRepeatedStructuralPlaceholders(out, placeholder);
}

// `<skill>` container (commander create / edit). Pure logic lives in
// `strip-structural-blocks.js::_stripSkillCreateContainer` — see that header for the
// closed-vs-unclosed mode rules. This wrapper only builds the i18n-aware
// fallback placeholder and delegates so DOM / i18n / escapeHtml stay out
// of the pure-function module (parallel to how `_stripAgentCreateBlocksForStream`
// composes `_replaceOuterAgentBlocks`). Set A / set B fixtures pinned in
// `test/renderer/strip-structural-blocks.test.ts`.
function _stripSkillCreateBlocksForStream(buf) {
  const placeholder = _skillStreamPlaceholderHtml();
  return _collapseRepeatedStructuralPlaceholders(_stripSkillCreateContainer(
    buf,
    placeholder,
  ), placeholder);
}

function _stripAutoTaskBlocksForStream(buf) {
  const placeholder = _streamPlaceholderHtml('chat.create_auto_task_streaming_placeholder');
  return _collapseRepeatedStructuralPlaceholders(
    _replaceOuterTagBlocks(buf, 'auto-task', placeholder),
    placeholder,
  );
}

function _stripAgentFormBlockForStream(buf) {
  // Primary: XML `<agent-input-form>...</agent-input-form>` (symmetric
  // with submission reply tag, token-stable). Legacy: fenced
  // ```agent-input-form block — tolerated with `[\s\-]*` inside the
  // header to also catch "```agent\n-input-form" token-split outputs.
  // Both stream to the same placeholder; main's final pass mounts the
  // actual form widget.
  if (!buf) return buf;
  const placeholder = _streamPlaceholderHtml('chat.form.streaming_placeholder');
  // XML branch: atomic-container handling via strip-structural-blocks.js — same
  // prose/code guard as `<agent>` so a fenced ```xml example or inline
  // backtick mention of `<agent-input-form>` survives instead of being
  // eaten as a real form.
  let out = _replaceOuterTagBlocks(buf, 'agent-input-form', placeholder);
  // Legacy fenced-block branch — kept for old-protocol compatibility.
  // No prose/code guard here: the legacy fence IS itself a code fence,
  // and outer fenced quoting of legacy form blocks is implausible.
  if (/```\s*agent[\s\-]*input[\s\-]*form/.test(out)) {
    out = out.replace(
      /(?:^|\n)```\s*agent[\s\-]*input[\s\-]*form[ \t]*\r?\n[\s\S]*?\n```(?=\n|$)/g,
      placeholder,
    );
    out = out.replace(/(?:^|\n)```\s*agent[\s\-]*input[\s\-]*form[\s\S]*$/, placeholder);
  }
  return out;
}

function _stripDashboardBlocksForStream(buf) {
  if (!buf || typeof _replaceUnclosedDashboardBlocks !== 'function') return buf;
  return _replaceUnclosedDashboardBlocks(
    buf,
    _streamPlaceholderHtml('chat.dashboard_streaming_placeholder'),
  );
}

// Phase-aware streaming renderer. Commentary stays in the chronological work
// body. The first final-answer (or legacy unphased) delta folds the work body,
// then reveals `[data-role=final]` while the execution clock remains live.
// `_streamingSetFinal` still performs the canonical terminal repaint.
//
// Render throttling: every delta accumulates into `dataset.streamBuf`
// synchronously, but the actual `renderMarkdownFull` + DOM swap only runs
// once per animation frame (via `requestAnimationFrame`). Each delta in
// the wild is ~2-4 chars and they can arrive ~50/sec; without throttling
// we'd run renderMarkdown × 500 in one event loop turn (each O(n) on the
// growing buffer = O(n²) total ≈ multi-second sync stall) and the user
// would see nothing until the stall ended. With rAF throttling the
// reader loop stays cheap and the browser paints between frames.
function _formatStreamingCommentary(text) {
  // Newline normalization only. Author-supplied paragraph breaks must
  // survive: commentary renders as markdown, where collapsing `\n\n` would
  // merge paragraphs and — worse — turn a `---` thematic break into a setext
  // underline that promotes the preceding line to a heading. Vertical rhythm
  // is owned by the scoped `.stream-process-commentary` markdown styles.
  return String(text || '').replace(/\r\n?/g, '\n');
}

function _streamingDisplayText(buf, phase = '') {
  const rawDisplay = _stripSkillCreateBlocksForStream(
    _stripAgentCreateBlocksForStream(
      _stripAutoTaskBlocksForStream(
        _stripAgentFormBlockForStream(
          _stripDashboardBlocksForStream(
            _stripSkillEditProtocolBlocksForStream(
              _stripSkillFileBlocksForStream(buf),
            ),
          ),
        ),
      ),
    ),
  );
  return phase === 'commentary' ? _formatStreamingCommentary(rawDisplay) : rawDisplay;
}

// Leave time for input and scrolling between full Markdown passes. The first
// paint uses the next frame; later deltas share one trailing paint of the
// latest buffer. Measure the interval after work completes so a costly paint
// cannot immediately enqueue another full pass. Terminal paths bypass this.
const STREAMING_MARKDOWN_PAINT_INTERVAL_MS = 80;

function _cancelStreamingPaint(msg, slot) {
  const state = msg?._streamPaints?.[slot];
  if (!state) return;
  delete msg._streamPaints[slot];
  if (state.timer != null) clearTimeout(state.timer);
  if (state.frame != null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(state.frame);
  }
}

function _queueStreamingPaint(msg, slot, paint) {
  const slots = msg._streamPaints || (msg._streamPaints = Object.create(null));
  const state = slots[slot] || (slots[slot] = { pending: false, finishedAt: null });
  if (state.pending) return;
  state.pending = true;
  const flush = () => {
    // Identity also protects runtimes where cancellation cannot remove an
    // already-dispatched callback, and rows reused after history recovery.
    if (slots[slot] !== state || !state.pending) return;
    state.pending = false;
    state.frame = null;
    state.timer = null;
    if (msg.isConnected === false) return;
    try { paint(); } finally { state.finishedAt = Date.now(); }
  };
  const frame = () => {
    state.timer = null;
    if (slots[slot] !== state) return;
    if (typeof requestAnimationFrame === 'function') state.frame = requestAnimationFrame(flush);
    else state.timer = setTimeout(flush, 0);
  };
  const delay = state.finishedAt == null ? 0
    : Math.min(STREAMING_MARKDOWN_PAINT_INTERVAL_MS,
      Math.max(0, STREAMING_MARKDOWN_PAINT_INTERVAL_MS - (Date.now() - state.finishedAt)));
  if (delay) state.timer = setTimeout(frame, delay);
  else frame();
}

function _sealStreamingCommentary(msg) {
  if (!msg) return;
  // A frame-deferred repaint must not race the seal: paint the full buffered
  // text now so the sealed row holds everything that streamed into it.
  _cancelStreamingPaint(msg, 'commentary');
  _flushStreamingCommentaryPaint(msg);
  const line = msg._commentaryLine;
  if (line) {
    _setProcessClassFlag(line, 'stream-process-commentary-live', false);
    _releaseStreamingMarkdown(line);
  }
  msg._commentaryLine = null;
  msg._commentaryBuf = '';
}

// Repaint the live commentary row from its buffer. No-op once the row is
// sealed (`_commentaryLine` cleared), which also disarms a stale rAF callback.
function _flushStreamingCommentaryPaint(msg) {
  if (!msg) return;
  const line = msg._commentaryLine;
  if (!line) return;
  const display = _streamingDisplayText(String(msg._commentaryBuf || ''), 'commentary');
  if (line._streamPaintedDisplay === display) return;
  _setProcessCommentaryLineContent(line, display);
  line._streamPaintedDisplay = display;
  _setProcessClassFlag(line, 'stream-process-commentary-live', true);
  const body = msg.querySelector?.('[data-role="process"]');
  if (body) _stickProcessBottomIfPinned(body);
  _stickBottomFromMsg(msg);
}

// Commentary is working text, not the final answer. Paint it directly into
// the same chronological body as tool and status events. A later non-text
// event seals this row; subsequent commentary then starts a new adjacent group
// at its true position in time.
//
// Same render-throttle contract as the final-answer stream: deltas accumulate
// synchronously, but full markdown repaints share a bounded cadence. Without
// rAF (renderer test bridge, non-browser) the repaint stays
// synchronous so callers observe settled DOM.
function _streamingAppendCommentaryDelta(msg, piece) {
  if (!msg || !piece) return;
  _hideThinking(msg);
  const container = msg.querySelector?.('[data-role="process-container"]');
  const body = msg.querySelector?.('[data-role="process"]');
  if (!container || !body) return;
  container.style.display = '';
  container.open = true;
  _bindProcessStickToBottom(body);

  let line = msg._commentaryLine;
  if (!line) {
    line = document.createElement('div');
    body.appendChild(line);
    msg._commentaryLine = line;
    msg._commentaryBuf = '';
  }
  msg._commentaryBuf = String(msg._commentaryBuf || '') + piece;
  msg.dataset.commentaryStreamed = '1';
  if (typeof requestAnimationFrame === 'function') {
    _queueStreamingPaint(msg, 'commentary', () => _flushStreamingCommentaryPaint(msg));
  } else {
    _flushStreamingCommentaryPaint(msg);
  }
}

function _streamingAppendFinalDelta(msg, piece, phase = '') {
  if (!piece) return;
  if (phase === 'commentary') {
    _streamingAppendCommentaryDelta(msg, piece);
    return;
  }
  _sealStreamingCommentary(msg);
  if (phase === 'pending' && msg.dataset.streamPhase !== 'pending') {
    // Each unclassified model round has its own later commentary boundary.
    // CLI's existing one-boundary replay guard must not suppress later rounds.
    delete msg.dataset.commentaryFinalized;
    delete msg.dataset.commentaryStreamed;
  }
  const finalEl = msg.querySelector('[data-role="final"]');
  if (!finalEl) return;
  finalEl._streamMarkdownComplete = false;
  if (phase) msg.dataset.streamPhase = String(phase);
  const prev = msg.dataset.streamBuf || '';
  // Fold at the first body token, then respect manual reopening while the
  // remaining text streams. Async questions can precede more work, so leave
  // the execution clock running until the authoritative terminal event.
  const details = msg.querySelector('.stream-process');
  if (!prev && details && phase !== 'pending') {
    _setProcessSummaryState(msg, 'complete');
    details.removeAttribute('open');
  }
  const next = prev + piece;
  msg.dataset.streamBuf = next;
  msg.dataset.finalText = next;
  if (finalEl.style.display === 'none') finalEl.style.display = '';
  _queueStreamingPaint(msg, 'final', () => {
    const buf = msg.dataset.streamBuf || '';
    const display = _streamingDisplayText(buf, msg.dataset.streamPhase);
    msg.dataset.streamDisplay = display;
    _paintStreamingFinalMarkdown(msg, finalEl, display, { stickBottom: true });
  });
}

// Format a raw openclaw event into one process-pane line. Returns null for
// events that shouldn't have their own line (assistant deltas — handled by
// the live-generating row; tool/function/message items — redundant with
// their dedicated streams).
//
// Icon palette (Unicode Geometric Shapes per CLAUDE.md §8). Each glyph has
// exactly one semantic role — stick to this table when adding new streams:
//
//   ▶   reasoning start      ●   reasoning done
// Process-pane text is plain content; _eventProcessKind maps events to SVG
// icons and semantic CSS classes.
function _formatEventLine(evt, displayContext) {
  if (!evt || typeof evt !== 'object') return null;
  const { stream, data } = evt;
  if (!stream || stream === 'assistant') return null;
  if (stream === 'usage') return null;

  const phaseCn = (p) => (
    p === 'start' ? t('chat.stream.phase_start')
      : p === 'end' ? t('chat.stream.phase_end')
        : p === 'progress' ? t('chat.stream.phase_progress')
        : (p || '')
  );

  if (stream === 'lifecycle') {
    const p = data?.phase;
    if (p === 'error') {
      const failure = _processFailureSummary(data);
      return failure
        ? t('chat.stream.reasoning_error_with', { msg: failure })
        : t('chat.stream.reasoning_error');
    }
    return null;
  }

  if (stream === 'reasoning') {
    const detail = String(data?.summary || '').replace(/\s+/g, ' ').trim();
    return detail || null;
  }

  if (stream === 'item') {
    const itemType = String(data?.itemType || data?.type || '').toLowerCase();
    // Tool / function / message items duplicate what the dedicated streams
    // emit with much richer detail — skip them here to keep the log scannable.
    if (itemType.includes('tool') || itemType.includes('function') ||
        itemType.includes('message')) return null;
    return null;
  }

  if (stream === 'plan') {
    const steps = data?.steps;
    return _processPlanLinesFromSteps(steps, displayContext)
      || _processActionLine('chat.process.action_update_plan');
  }

  if (stream === 'context') {
    const phase = String(data?.phase || '');
    if (phase === 'history_summary_start') return t('chat.stream.context_history_start');
    if (phase === 'history_summary_done') return t('chat.stream.context_history_done');
    if (phase === 'history_summary_failed') return t('chat.stream.context_history_failed');
    if (phase === 'active_process_compaction_start') return t('chat.stream.context_active_start');
    if (phase === 'active_process_compaction_done') return t('chat.stream.context_active_done');
    if (phase === 'active_process_compaction_failed') return t('chat.stream.context_active_failed');
    return t('chat.stream.context_update');
  }

  if (stream === 'compaction') {
    return _formatProcessCompaction(data);
  }

  if (stream === 'runtime') {
    const runtimeDurationMs = _runtimeDurationMsFromEvent(evt);
    if (runtimeDurationMs == null) return null;
    // Keep the process summary compact: expose only total wall time. Provider,
    // aggregate tool, compaction, and retry breakdowns remain internal
    // diagnostics; individual completed tool rows show their persisted E2E time.
    return t('chat.stream.runtime_total', { duration: _runtimeDurationFromEvent(evt) });
  }

  if (stream === 'tool') {
    const name = data?.name || data?.toolName || 'tool';
    const phase = data?.phase || data?.status;
    const args = data?.arguments || data?.args || data?.input || data?.parameters;
    const friendly = _formatKnownToolProcessLine(name, data, args, phase, displayContext, 'tool');
    if (friendly === null) return null;
    if (friendly) return friendly;

    const failed = (phase === 'end' || phase === 'result') && _processToolResultFailed(data);
    const p = data?.execution_state === 'skipped'
      ? t('chat.process.status_not_executed')
      : (failed ? t('chat.process.status_failed') : phaseCn(phase));
    const fallbackDurationValue = data?.end_to_end_duration_ms
      ?? data?.endToEndDurationMs
      ?? data?.duration_ms
      ?? data?.durationMs;
    const duration = phase === 'end' && Number.isFinite(Number(fallbackDurationValue))
      ? _formatToolElapsed(data, Number(fallbackDurationValue))
      : '';
    const displayName = typeof data?.display_name === 'string' && data.display_name.trim()
      ? data.display_name.trim().slice(0, 128)
      : t('chat.process.action_execute');
    if (data?.execution_state === 'proposed') return t('chat.process.preparing_action', { label: displayName });
    return `${displayName}${p ? ' · ' + p : ''}${duration ? ' · ' + duration : ''}`;
  }

  if (stream === 'command_output') {
    // Raw command output remains in the stored event/tool-result expansion.
    // The concise process rail is reserved for the command action + outcome.
    return null;
  }

  if (stream === 'patch') {
    const p = data?.path || data?.file || '';
    const summary = data?.summary || data?.action || '';
    const target = _processDisplayPath(p) || _processBoundedDetail(summary);
    return _processActionLine('chat.process.action_modify_file', target);
  }

  if (stream === 'approval') {
    const prompt = data?.prompt || data?.message;
    const detail = _processStatusDetail(prompt);
    return detail ? t('chat.stream.approval_with', { p: detail }) : t('chat.stream.approval');
  }

  if (stream === 'error') {
    const failure = _processFailureSummary(data);
    return failure
      ? t('chat.stream.error', { msg: failure })
      : t('chat.process.status_failed');
  }

  if (stream === 'attachment') {
    if (data?.phase === 'skipped') {
      const items = Array.isArray(data?.items) ? data.items : [];
      if (!items.length) return null;
      const detail = items.map((it) => {
        const nm = it?.name || '';
        const reason = it?.reason || '';
        return reason ? `${nm} — ${reason}` : nm;
      }).filter(Boolean).join('; ');
      return detail ? t('chat.stream.attachment_skipped', { items: detail }) : null;
    }
    return null;
  }

  // CLI-backed agents (claude code / codex / openclaw / opencode / hermes)
  // emit `LocalEvent`s that bus.ts wraps verbatim as `{stream:'cli', data:e}`.
  // Without this branch the catch-all below dumped them as
  // `cli {json}` which is (a) unreadable JSON and (b) lands in
  // kind-meta — exactly the "all gray" symptom users see for CLI runs.
  // Field shapes mirror `local_agents/backends/base.ts::LocalEvent`.
  if (stream === 'cli') {
    const cliType = String(data?.type || '').toLowerCase();
    if (cliType === 'thinking') {
      const summary = _processBoundedDetail(data?.summary);
      return summary || null;
    }
    if (cliType === 'file-change') {
      return _formatCliFileChangeLine(data, displayContext);
    }
    if (cliType === 'tool-event') {
      const name = String(data?.tool || 'tool');
      const isResult = data?.phase === 'result';
      // Some CLI adapters can only recover a completed call from their
      // durable session, so the first event Orkas sees is the result. Its
      // input still goes through the same bounded/redacted presentation
      // helpers below. When a live `use` event was already cached by call id,
      // `_formatKnownToolProcessLine` deliberately keeps that presentation.
      const input = data?.input;
      const friendly = _formatKnownToolProcessLine(
        name,
        data,
        input,
        isResult ? 'result' : 'use',
        displayContext,
        'cli',
      );
      if (friendly === null) return null;
      if (friendly) return friendly;
      if (['apply_patch', 'patch_apply'].includes(_processToolKey(name))) return null;
      const phase = isResult
        ? (_processToolResultFailed(data) ? 'chat.process.status_failed' : 'chat.process.status_done')
        : '';
      return _processActionLine('chat.process.action_execute', '', phase);
    }
    if (cliType === 'process-info') {
      return null;
    }
    if (cliType === 'status') {
      // Bucket statuses into milestone, warn and error so they pick up the
      // right kind class downstream.
      const st = String(data?.status || '').toLowerCase();
      if (!st) return null;
      if (st === 'usage') {
        // Usage events stay in persisted/debug streams, but process
        // information should not render token/cost counters inline.
        return null;
      }
      if (st === 'retrying') {
        const attempt = Math.max(1, Math.round(Number(data?.attempt) || 1));
        const maxRetries = Math.max(0, Math.round(Number(data?.maxRetries) || 0));
        const retry = maxRetries
          ? t('chat.stream.retry_attempt_total', { attempt, total: maxRetries })
          : t('chat.stream.retry_attempt', { attempt });
        const delayMs = Number(data?.retryDelayMs);
        const wait = Number.isFinite(delayMs) && delayMs > 0
          ? t('chat.stream.retry_continue', { duration: _formatProcessDuration(delayMs) })
          : '';
        const reason = _formatCliRetryReason(data);
        return `${reason} · ${retry}${wait ? ` · ${wait}` : ''}`;
      }
      if (st === 'plan-updated') {
        const steps = Array.isArray(data?.steps) ? data.steps : [];
        return _processPlanLinesFromSteps(steps, displayContext)
          || _processActionLine('chat.process.action_update_plan');
      }
      if (st === 'compacting') return t('chat.stream.compacting');
      if (st === 'compacted') return _formatProcessCompaction(data);
      if (st === 'waiting-approval' || st === 'waiting-input') {
        const label = t(st === 'waiting-approval'
          ? 'chat.stream.approval'
          : 'chat.stream.waiting_input');
        const detail = _processStatusDetail(data?.prompt || data?.message);
        return detail ? `${label} · ${detail}` : label;
      }
      if (st.startsWith('background-')) {
        // Prefer the semantic task type, but retain a sanitized status summary
        // when it is the only concrete description. The command-style
        // sanitizer removes credentials, absolute paths and multiline bodies.
        const taskType = _processStatusDetail(data?.taskType || data?.subagent_type || '', 96);
        const statusKey = {
          'background-completed': 'chat.process.status_done',
          'background-failed': 'chat.process.status_failed',
          'background-stopped': 'chat.process.status_stopped',
        }[st] || '';
        if (st === 'background-failed') {
          const line = _processActionLine(
            'chat.process.action_background_task',
            taskType,
            statusKey,
          );
          const failure = _processFailureSummary(data);
          return failure ? `${line} · ${failure}` : line;
        }
        const detail = taskType || _processStatusDetail(data?.message, 160);
        if (st === 'background-started' || st === 'background-running') {
          const key = st === 'background-started'
            ? 'chat.stream.background_started'
            : 'chat.stream.background_running';
          return t(key, { detail: detail ? ` · ${detail}` : '' });
        }
        return _processActionLine('chat.process.action_background_task', detail, statusKey);
      }
      if (st === 'tool-progress') {
        const toolName = String(data?.tool || '').trim();
        const label = _formatKnownToolProcessLine(
          toolName,
          data,
          null,
          'progress',
          displayContext,
          'cli',
        ) || t('chat.process.action_execute');
        const elapsed = Number(data?.elapsedSeconds);
        const elapsedText = Number.isFinite(elapsed) && elapsed > 0
          ? ` · ${_formatProcessDuration(elapsed * 1000)}`
          : '';
        return `${label}${elapsedText}`;
      }
      if (st === 'model-rerouted') {
        const transition = _processModelTransitionDetail(data);
        return t('chat.stream.model_rerouted', {
          detail: transition ? ` · ${transition}` : '',
        });
      }
      if (st === 'authenticating') return t('chat.stream.authenticating');
      if (st === 'rate-limit') {
        // History can contain Claude events persisted before the backend
        // distinguished informational limit updates from rejected requests.
        // A present provider status is authoritative: only exact rejection is
        // visible. Statuses without this field belong to other CLI adapters
        // and retain their existing generic rate-limit presentation.
        const rateLimitStatus = String(data?.rateLimitStatus || '').trim().toLowerCase();
        if (rateLimitStatus && rateLimitStatus !== 'rejected') return null;
        const delayMs = Number(data?.retryAfterMs ?? data?.retry_after_ms ?? data?.retryDelayMs);
        const wait = Number.isFinite(delayMs) && delayMs > 0
          ? t('chat.stream.retry_wait', { duration: _formatProcessDuration(delayMs) })
          : '';
        return `${t('chat.stream.rate_limit')}${wait ? ` · ${wait}` : ''}`;
      }
      if (st === 'session_ready') return null;
      if (st === 'running') {
        return null;
      }
      if (st === 'result' || st === 'completed') {
        return displayContext?.cliRetryActive ? t('chat.process.task_done') : null;
      }
      if (st === 'error' || st === 'failed') {
        const failure = _processFailureSummary(data);
        return failure
          ? _processActionLine('chat.process.status_failed', failure)
          : t('chat.process.status_failed');
      }
      if (st === 'timeout') {
        const timeoutMs = Number(data?.timeoutMs ?? data?.timeout_ms);
        const duration = Number.isFinite(timeoutMs) && timeoutMs > 0
          ? _formatProcessDuration(timeoutMs)
          : '';
        return `${t('chat.process.response_timeout')}${duration ? ` · ${duration}` : ''}`;
      }
      if (st === 'cancelled' || st === 'aborted') return t('chat.process.status_stopped');
      return null;
    }
    if (cliType === 'stderr-line' || cliType === 'log' || cliType === 'raw-line') {
      // Unstructured diagnostics remain in the process archive. User-facing
      // state comes from status, tool-result, and terminal protocol events.
      return null;
    }
    if (cliType === 'permission-request') {
      if (data?.autoDecided !== 'deny') return null;
      const presentation = _processToolPresentation(String(data?.tool || ''), data, data?.input);
      const target = presentation
        ? _processActionLine(presentation.actionKey, presentation.target)
        : '';
      return _processActionLine('chat.process.action_not_allowed', target);
    }
    if (cliType === 'idle') {
      const ms = Number(data?.stalledMs || 0);
      const duration = _formatProcessDuration(Math.max(1000, ms));
      // A run with an open background task is not silent for an unknown
      // reason — the CLI is holding the turn for that task. Say which one, so
      // a wait that can outlast the model call is legible rather than a
      // spinner with no explanation.
      const waitingOn = Array.isArray(data?.waitingOn) ? data.waitingOn : [];
      if (waitingOn.length) {
        const label = _processStatusDetail(String(waitingOn[0]?.label || ''), 96);
        const more = waitingOn.length > 1 ? ` +${waitingOn.length - 1}` : '';
        return t('chat.process.wait_background_task', {
          detail: label ? ` · ${label}${more}` : more,
          duration,
        });
      }
      return t('chat.process.wait_agent_response', { duration });
    }
    // Unknown CLI event types: hide rather than dump JSON. Devtools archive
    // still records them verbatim under `<uid>/local/test/` for debugging.
    return null;
  }

  return null;
}

// One projection owns the facts that identify a visible process row. Live
// streams and restored history both consume this shape, so formatting changes
// cannot accidentally omit lifecycle identity, semantic kind, or result
// expansion metadata in only one path.
function _projectProcessRow(evt, displayContext, fallbackText = '') {
  const event = evt && typeof evt === 'object' && evt.stream ? evt : null;
  const text = (event ? _formatEventLine(event, displayContext) : '')
    || String(fallbackText || '');
  if (!text) return null;
  // Hidden diagnostics must not split one visible wait into multiple rows.
  const idleLifecycle = event ? _processCliIdleLifecycle(event, displayContext) : null;
  const kind = event ? _eventProcessKind(event, text) : _processKindOf(text);
  const lifecycle = kind === 'plan'
    ? null
    : (idleLifecycle || _processToolLifecycle(event) || _processCliRetryLifecycle(event, displayContext));
  const data = event?.data && typeof event.data === 'object' ? event.data : {};
  const commentary = event?.stream === 'assistant'
    && String(data.phase || '') === 'commentary';
  const cliResult = event?.stream === 'cli'
    && String(data.type || '').toLowerCase() === 'tool-event'
    && data.phase === 'result';
  const toolResult = event?.stream === 'tool' && data.phase === 'end';
  const resultPath = cliResult
    ? (typeof data.outputPath === 'string' ? data.outputPath : '')
    : (toolResult && typeof data.result_path === 'string' ? data.result_path : '');
  const resultRef = cliResult && typeof data.outputRef === 'string' ? data.outputRef : '';
  const fullOutput = (cliResult || toolResult) && typeof data.output === 'string'
    ? data.output
    : '';
  return {
    text,
    kind,
    eventName: _processEventName(event),
    lifecycleKey: lifecycle?.key || '',
    lifecycleTerminal: lifecycle?.terminal === true,
    resultPath,
    resultRef,
    fullOutput,
    expandable: kind !== 'plan' && !!(resultPath || resultRef || fullOutput),
    commentary,
  };
}

function _appendProcessCommentaryToBody(body, text) {
  if (!body || !String(text || '').trim()) return 0;
  const line = document.createElement('div');
  _setProcessCommentaryLineContent(line, _formatStreamingCommentary(text));
  body.appendChild(line);
  return 1;
}

// Append one process projection into an already-resolved process body. This
// is the shared DOM boundary for live and restored history, including result
// expansion metadata and its discoverability affordance.
function _appendProjectedProcessRowToBody(body, projection) {
  if (!body || !projection) return 0;
  if (projection.commentary) {
    return _appendProcessCommentaryToBody(body, projection.text);
  }
  if (!projection.expandable) {
    return _appendProcessTextLines(
      body,
      projection.text,
      projection.kind,
      projection.eventName,
      projection.lifecycleKey,
      projection.lifecycleTerminal,
    );
  }

  const kind = projection.kind || _processKindOf(projection.text);
  const existing = _processLifecycleRow(body, projection.lifecycleKey);
  const line = existing || document.createElement('div');
  _setProcessRowPresentation(
    line,
    projection.text,
    kind,
    projection.eventName,
    projection.lifecycleKey,
    true,
    projection.lifecycleTerminal,
  );
  if (projection.resultPath) line.dataset.toolResultPath = projection.resultPath;
  else if (line.dataset) delete line.dataset.toolResultPath;
  if (projection.resultRef) line.dataset.toolResultRef = projection.resultRef;
  else if (line.dataset) delete line.dataset.toolResultRef;
  line._fullOutput = projection.fullOutput || '';
  line.title = t('chat.tool_result_expand_hint');
  if (!existing) {
    body.appendChild(line);
    if (projection.lifecycleKey) body._processLifecycleRows.set(projection.lifecycleKey, line);
    _compactAdjacentProcessRows(body, line);
  }

  // One delegated handler per process body. Persisted messages use the same
  // handler as the live bubble once the outer process disclosure is opened.
  if (!body._toolResultClickBound && typeof body.addEventListener === 'function') {
    body._toolResultClickBound = true;
    body.addEventListener('click', _onToolResultRowClick);
  }
  if (!body._toolResultKeydownBound && typeof body.addEventListener === 'function') {
    body._toolResultKeydownBound = true;
    body.addEventListener('keydown', _onToolResultRowKeydown);
  }
  return 1;
}

function _appendProjectedProcessRow(msg, projection) {
  if (!projection) return;
  if (projection.byokFallback && msg?.dataset) msg.dataset.billingByok = '1';
  _sealStreamingCommentary(msg);
  if (projection.expandable) {
    _streamingAppendToolResultRow(
      msg,
      projection.text,
      projection.resultPath,
      projection.resultRef,
      projection.fullOutput,
      projection.kind,
      projection.eventName,
      projection.lifecycleKey,
      projection.lifecycleTerminal,
    );
    return;
  }
  _streamingAppendProgress(
    msg,
    projection.text,
    projection.kind,
    projection.eventName,
    projection.lifecycleKey,
    projection.lifecycleTerminal,
  );
}

// Model reasoning progress uses prefix-replacement patches so the main
// process never retransmits the complete growing summary on every provider
// delta. Materialize the safe text at the renderer boundary, then let the
// ordinary lifecycle-row projection update the same visible row.
function _materializeReasoningSummary(msg, evt) {
  if (!msg || evt?.stream !== 'reasoning' || !evt.data || typeof evt.data !== 'object') {
    return evt;
  }
  const data = evt.data;
  const id = String(data.id || '').trim();
  if (!id) return evt;
  if (!msg._reasoningSummaryById) msg._reasoningSummaryById = new Map();
  const summaries = msg._reasoningSummaryById;
  const phase = String(data.phase || '').toLowerCase();
  if (phase === 'start') {
    summaries.delete(id);
    return evt;
  }

  let summary = typeof data.summary === 'string' ? data.summary : null;
  if (summary === null
      && Number.isInteger(data.summary_from)
      && typeof data.summary_delta === 'string') {
    const current = String(summaries.get(id) || '');
    const from = Math.max(0, Math.min(current.length, data.summary_from));
    summary = current.slice(0, from) + data.summary_delta;
    data.summary = summary;
  }
  if (summary !== null) summaries.set(id, summary);
  if (phase === 'end') summaries.delete(id);
  return evt;
}

// Render a live openclaw agent event into the streaming bubble. Assistant
// text deltas update the single "live" line; everything else becomes a new
// process-pane line (via _formatEventLine).
function _renderAgentEvent(msg, evt) {

  if (!evt || typeof evt !== 'object') return;
  evt = _materializeReasoningSummary(msg, evt);
  const { stream, data } = evt;
  if (!stream) return;
  if (stream === 'runtime' && _runtimeDurationMsFromEvent(evt) != null) {
    _updateStreamingRuntimeSummary(msg, evt);
    return;
  }

  if (stream === 'assistant') {
    const text = data?.text;
    const delta = data?.delta;
    if (typeof text === 'string' && text.length) {
      _streamingUpdateLive(msg, t('chat.stream_generating'), text);
    } else if (typeof delta === 'string' && delta.length) {
      _streamingUpdateLive(msg, t('chat.stream_generating'), (msg._liveBuf || '') + delta, true);
    }
    return;
  }

  // Most activity heartbeats refresh only the summary clock and watchdog. A
  // reasoning pulse with a safe summary is allowed through so it can update
  // the one lifecycle-keyed process row instead of adding rows.
  if (data?.heartbeat === true) {
    const hasReasoningDetail = stream === 'reasoning'
      && (Boolean(String(data?.summary || '').trim())
        || (Number.isInteger(data?.summary_from) && typeof data?.summary_delta === 'string'));
    if (!hasReasoningDetail) return;
  }

  // CLI status:'usage' pulses are intentionally hidden from process
  // information. The raw events are still persisted for devtools/debug.
  if (stream === 'cli'
      && String(data?.type || '').toLowerCase() === 'status'
      && String(data?.status || '').toLowerCase() === 'usage') {
    return;
  }

  const projection = _projectProcessRow(
    evt,
    _processDisplayContextForMessage(msg),
  );
  _appendProjectedProcessRow(msg, projection);
}

/** Append a tool-event result row that can expand its full output. Two
 *  storage paths for the full body, decided at append time:
 *    - `outputRef` (string)    → runner spilled locally; click resolves the
 *                                 opaque ref for the active user via IPC.
 *    - `outputPath` (string)   → legacy/local tool path compatibility.
 *    - `fullOutput` (string)   → live event body (<50KB), stash on the
 *                                 row's JS prop; click renders directly.
 *  Exactly one of the two is required — caller (_renderAgentEvent) gates.
 *
 *  Path is stored in a data attribute; the in-memory fullOutput hangs
 *  off `row._fullOutput` (raw JS prop, not dataset — dataset stringifies
 *  and would double the memory). A delegated click handler set up once
 *  per bubble does the lookup so we don't bind a closure per row.
 */
function _streamingAppendToolResultRow(
  msg,
  previewText,
  outputPath,
  outputRef,
  fullOutput,
  kindHint,
  eventName,
  lifecycleKey = '',
  lifecycleTerminal = false,
) {
  const container = msg.querySelector('[data-role="process-container"]');
  if (container) container.style.display = '';
  const body = msg.querySelector('[data-role="process"]');
  if (!body) return;
  _bindProcessStickToBottom(body);
  _appendProjectedProcessRowToBody(body, {
    text: previewText,
    kind: kindHint || _processKindOf(previewText),
    eventName,
    lifecycleKey,
    lifecycleTerminal,
    resultPath: outputPath,
    resultRef: outputRef,
    fullOutput,
    expandable: true,
  });

  _stickProcessBottomIfPinned(body);
  _stickBottomFromMsg(msg);
}

async function _toggleToolResultRow(row) {
  if (!row) return;
  const next = row.nextElementSibling;
  if (next && next.classList.contains('stream-process-line-full')) {
    row._toolResultDisclosure = null;
    next.remove();
    _setExpandableProcessRowSemantics(row, true, false);
    _compactAdjacentProcessRows(row.parentElement);
    return;
  }
  const ref = row.dataset.toolResultRef;
  const path = row.dataset.toolResultPath;
  const inline = row._fullOutput;
  const inv = window.orkas && window.orkas.invoke;
  if ((ref || path) && typeof inv !== 'function') return;
  const pre = document.createElement('pre');
  pre.className = 'stream-process-line-full';
  const ownerCid = currentCid;
  row._toolResultDisclosure = pre;
  row.insertAdjacentElement('afterend', pre);
  _setExpandableProcessRowSemantics(row, true, true);

  if (!ref && !path) {
    pre.textContent = typeof inline === 'string' && inline ? inline : '[no content recorded for this row]';
    return;
  }
  let cursor = 0;
  let loading = false;
  let more = null;
  const active = () => row._toolResultDisclosure === pre && pre.isConnected !== false
    && row.isConnected !== false && currentCid === ownerCid;
  const ensureMore = () => {
    if (more) return;
    more = document.createElement('button');
    more.type = 'button';
    more.className = 'chat-process-load-more';
    more.addEventListener('click', load);
    pre.appendChild(more);
  };
  const load = async () => {
    if (loading || !active()) return;
    loading = true;
    if (more) { more.disabled = true; more.setAttribute('aria-busy', 'true'); more.textContent = t('common.loading'); }
    try {
      const request = ref ? { ref } : { path };
      if (cursor) request.cursor = cursor;
      const res = await inv('localAgents.readToolResult', request);
      if (!active()) return;
      if (!res?.ok || typeof res.content !== 'string') throw new Error('Result page unavailable');
      const nextCursor = res.next_cursor ?? null;
      if (nextCursor !== null && (!Number.isSafeInteger(nextCursor) || nextCursor <= cursor)) {
        throw new Error('Invalid result continuation');
      }
      if (!more) pre.textContent = res.content;
      else {
        const chunk = document.createElement('span');
        chunk.textContent = res.content;
        pre.insertBefore(chunk, more);
      }
      // Older hosts return a head-only receipt without a continuation.
      if (res.truncated && res.next_cursor === undefined) {
        pre.textContent += '\n\n[…truncated for display, open file for full content]';
      }
      if (nextCursor !== null) {
        cursor = nextCursor;
        ensureMore();
        more.hidden = false;
        more.classList.remove('is-error');
        more.textContent = t('sidebar.load_more_conversations');
      } else if (more) more.hidden = true;
    } catch (_) {
      if (!active()) return;
      ensureMore();
      more.hidden = false;
      more.classList.add('is-error');
      more.textContent = t('chat.history_retry_newer');
    } finally {
      loading = false;
      if (more) { more.disabled = false; more.setAttribute('aria-busy', 'false'); }
    }
  };
  await load();
}

async function _onToolResultRowClick(ev) {
  const row = ev?.target?.closest?.('.stream-process-line.is-expandable');
  if (!row) return;
  await _toggleToolResultRow(row);
}

async function _onToolResultRowKeydown(ev) {
  if (!['Enter', ' ', 'Spacebar'].includes(ev?.key)) return;
  const row = ev?.target?.closest?.('.stream-process-line.is-expandable');
  if (!row) return;
  ev.preventDefault?.();
  await _toggleToolResultRow(row);
}

// Update or create a single "live" line in the process pane.
// Used for streaming text (assistant deltas) that grows over time.
function _streamingUpdateLive(msg, prefix, text, appendDelta) {
  // Assistant deltas are still "in progress" from the user's perspective —
  // leave the "thinking" row alone; it's cleared by _streamingSetFinal.
  _sealStreamingCommentary(msg);
  const container = msg.querySelector('[data-role="process-container"]');
  if (container) container.style.display = '';
  const body = msg.querySelector('[data-role="process"]');
  if (!body) return;
  _bindProcessStickToBottom(body);
  let line = body.querySelector('.stream-process-live');
  if (!line) {
    line = document.createElement('div');
    line.className = 'stream-process-line stream-process-live kind-live';
    line.dataset.processKind = 'live';
    body.appendChild(line);
    msg._liveBuf = '';
  }
  if (appendDelta) msg._liveBuf = text; // already concatenated outside
  else msg._liveBuf = text;
  // Show last ~200 chars to keep the row compact
  const preview = msg._liveBuf.length > 200 ? '…' + msg._liveBuf.slice(-200) : msg._liveBuf;
  _setProcessLineContent(line, prefix + preview, 'live');
  _stickProcessBottomIfPinned(body);
  _stickBottomFromMsg(msg);
}

function _updateConvInputPlaceholder(cid) {
  if (!cid || cid !== currentCid) return;
  const input = document.getElementById('chat-input');
  if (!input || input.disabled || input.getAttribute?.('aria-disabled') === 'true') return;
  if (typeof _isQueueItemEditing === 'function' && _isQueueItemEditing(cid)) return;
  // Request/observer lifetime is broader than execution. Match the selected
  // actor against runtime state, including suspended executions in in_flight.
  const actors = new Set(_latestInFlight.get(cid) || []);
  for (const turn of _latestActiveTurns.get(cid) || []) actors.add(turn.actor);
  if (!isConvPending(cid) || !actors.size) {
    const source = _appEditingSource(cid);
    const initialEdit = source && _chatAttachList(cid).some(item => item.name === source.sourceFileName && !item.reused);
    composerSetPlaceholder(input, t(initialEdit ? 'skills.chat_input_placeholder' : 'chat.input_placeholder'));
    return;
  }
  const recipient = _activeRecipient('conversation');
  const actor = recipient.kind === 'agent' ? recipient.id : 'commander';
  const agent = recipient.kind === 'agent'
    ? _recipientPrefixName(recipient) : t('chat.recipient_commander');
  composerSetPlaceholder(input, t(actors.has(actor)
    ? 'chat.input_placeholder_queue' : 'chat.input_placeholder_immediate', { agent }));
}

// While any reply is streaming, clicking Stop aborts the conversation. Enter
// still sends normally; the scheduler owns execution and queue admission.
function _updateConvSendUI(cid) {
  if (cid !== currentCid) return;
  const sendBtn = document.getElementById('chat-send-btn');
  const input = document.getElementById('chat-input');
  if (!sendBtn) return;
  const editing = typeof _isQueueItemEditing === 'function' && _isQueueItemEditing(cid);
  const recovered = editing && _queueComposerEditFor(cid)?.recovered;
  sendBtn.classList.toggle('queue-editing', editing && !recovered);
  if (editing) {
    const saving = _queueComposerSaving.has(cid);
    sendBtn.classList.remove('streaming', 'aborting');
    sendBtn.disabled = saving;
    const labelKey = recovered ? 'chat.send_title' : 'chat.queue_save';
    sendBtn.setAttribute('data-i18n-aria-label', labelKey);
    sendBtn.setAttribute('aria-label', t(labelKey));
    if (input) {
      composerSetDisabled(input, saving);
      composerSetPlaceholder(input, t('chat.queue_editing_placeholder'));
    }
    return;
  }
  if (pendingConvs.get(cid)?.confirmingSend) {
    sendBtn.classList.remove('streaming', 'aborting');
    sendBtn.disabled = true;
    sendBtn.setAttribute('data-i18n-aria-label', 'chat.send_unconfirmed');
    sendBtn.setAttribute('aria-label', t('chat.send_unconfirmed'));
    return;
  }
  const pending = isConvPending(cid);
  _ensureConvCreateAgentInline();
  // While `.aborting` is set, pin the button as send-style + disabled. The
  // class self-clears once the stream truly terminates (pending flips false).
  if (sendBtn.classList.contains('aborting')) {
    if (pending) return;
    sendBtn.classList.remove('aborting');
  }
  // Conv-bound agent disabled → input + send button locked. Backend also
  // refuses the send (defense-in-depth), but we lock the UI so the user
  // can't even queue a message that's guaranteed to fail.
  const agentEnabled = convAgentEnabledByCid.get(cid) !== false;
  if (!agentEnabled) {
    sendBtn.classList.remove('streaming');
    sendBtn.disabled = true;
    sendBtn.setAttribute('data-i18n-aria-label', 'component.send_blocked_disabled');
    sendBtn.setAttribute('aria-label', t('component.send_blocked_disabled'));
    if (input) {
      composerSetDisabled(input, true);
      composerSetPlaceholder(input, t('component.send_blocked_disabled'));
    }
    return;
  }
  if (input) composerSetDisabled(input, false);
  sendBtn.classList.toggle('streaming', pending);
  sendBtn.disabled = false;
  const labelKey = pending ? 'chat.stop_reply' : 'chat.send_title';
  sendBtn.setAttribute('data-i18n-aria-label', labelKey);
  sendBtn.setAttribute('aria-label', t(labelKey));
  _updateConvInputPlaceholder(cid);
  if (!pending) focusChatComposerIfIdle(input);
}

/** Show / hide a banner above the chat input warning the user that the
 *  bound agent is disabled. Idempotent — can be called on every history load. */
function _renderConvDisabledBanner(cid) {
  const wrap = document.querySelector('#panel-conversation .chat-input-wrapper');
  if (!wrap) return;
  const existing = wrap.querySelector('.detail-disabled-banner');
  const enabled = convAgentEnabledByCid.get(cid) !== false;
  if (enabled) {
    if (existing) existing.remove();
    return;
  }
  if (!existing) {
    const banner = document.createElement('div');
    banner.className = 'detail-disabled-banner';
    banner.textContent = t('component.conv_agent_disabled_banner');
    wrap.insertBefore(banner, wrap.firstChild);
  }
  // Always re-call _updateConvSendUI so the input lock is in sync with the banner.
  if (cid === currentCid) _updateConvSendUI(cid);
}

const _taskSurfaceAbortRefreshOwners = new Map();
const _forgottenTaskSurfaceObservers = new WeakSet();

function _forgetConversationRuntime(cid) {
  const state = pendingConvs.get(cid);
  if (state) state.aborted = true;
  const sources = new Set([
    _convChatCtrls.get(cid), _groupObserverReservations.get(cid),
    _groupObserverCtrls.get(cid), state?.controller,
  ].filter(Boolean));
  // Remove the cached identities before abort callbacks can settle. Restoring
  // this cid must create fresh controllers through the normal entry points.
  _convChatCtrls.delete(cid);
  _groupObserverReservations.delete(cid);
  _groupObserverCtrls.delete(cid);
  pendingConvs.delete(cid);
  _stopRuntimeActorRecovery(cid);
  stopPolling(cid);
  for (const source of sources) {
    if (typeof source === 'object' || typeof source === 'function') _forgottenTaskSurfaceObservers.add(source);
    try { source.abort?.(); } catch (_) {}
  }
}

function _beginTaskSurfaceAbortRefresh(cid) {
  const previous = _taskSurfaceAbortRefreshOwners.get(cid);
  if (previous && previous.timer != null) clearTimeout(previous.timer);
  const owner = { timer: null, settled: false };
  _taskSurfaceAbortRefreshOwners.set(cid, owner);
  return owner;
}

function _refreshTaskSurfacesAfterAbort(cid, owner) {
  if (!owner) {
    // This entry is the bus-owned abort, independent of a local Stop request.
    // Its active transport was already checked by the original reader loop.
    // Confirmed forget removes and aborts all three cid source identities.
    if (!cid || !(_convChatCtrls.has(cid) || _groupObserverReservations.has(cid) || _groupObserverCtrls.has(cid))) return;
    owner = _taskSurfaceAbortRefreshOwners.get(cid);
    if (!owner) {
      owner = _beginTaskSurfaceAbortRefresh(cid);
      owner.settled = true;
    }
  }
  // A confirmed forget invalidates both queued timers and abort responses that
  // are still in flight. A restored conversation gets a fresh owner identity.
  if (!cid || _taskSurfaceAbortRefreshOwners.get(cid) !== owner) return;
  try {
    if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid, { silent: true });
  } catch (_) {}
  // Conversation teardown can detach streams before task settlement. Keep the immediate refresh
  // and one refresh after the latest settlement window, owned by this abort.
  try {
    if (window.TaskBoard && typeof window.TaskBoard.resync === 'function') {
      window.TaskBoard.resync(cid);
    }
  } catch (_) {}
  if (owner.timer != null) clearTimeout(owner.timer);
  owner.timer = setTimeout(() => {
    owner.timer = null;
    if (_taskSurfaceAbortRefreshOwners.get(cid) !== owner) return;
    try { window.TaskBoard?.resync?.(cid); } catch (_) {}
    if (owner.settled) _taskSurfaceAbortRefreshOwners.delete(cid);
  }, 1500);
}

// A restored/reconnected run is owned by the group-events observer rather than
// `createChatController`. Its controller abort only closes that observer; it
// does not know about the live process rows currently mounted in the chat.
// Settle every live row at the conversation boundary so a Stop click cannot
// leave an elapsed clock or "working" indicator running while the backend
// unwinds. Normal sends also pass through here; `_streamingMarkAborted` is
// idempotent, so their controller-local abort remains a harmless second pass.
function _settleConversationPlaceholdersOnAbort(cid, state) {
  const rows = new Set();
  if (state?.loadingEl) rows.add(state.loadingEl);
  for (const [key, ph] of _groupPlaceholders.entries()) {
    if (key.startsWith(`${cid}|`) && ph) rows.add(ph);
  }
  for (const ph of rows) {
    if (!ph?.parentElement || ph.dataset?.finalized === '1' || ph.dataset?.msgId) continue;
    try { _streamingMarkAborted(ph); } catch (_) {}
  }
}

function abortConvStream(cid, options = {}) {
  const taskSurfaceOwner = _beginTaskSurfaceAbortRefresh(cid);
  const state = pendingConvs.get(cid);
  if (options && options.userInitiated) {
    if (state?.confirmingSend) return;
    _cancelChatSendPreflight(cid);
    // Keep listening as the active tasks settle and a queued successor starts.
    try {
      const request = apiFetch(`/api/conversations/${encodeURIComponent(cid)}/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep_queue: true }),
      }).then(response => response.json()).then(result => {
        if (_taskSurfaceAbortRefreshOwners.get(cid) !== taskSurfaceOwner) return;
        // Only the stop receipt knows which source was interrupted across the
        // handoff from a completed turn to its queued successor.
        const sources = result?.stopped_sources;
        if (result?.ok && Array.isArray(sources) && sources.length === 1
            && sources[0]?.message_id && typeof _restoreSentComposerSnapshot === 'function') {
          _restoreSentComposerSnapshot(cid, sources[0]);
        }
      }).catch(() => {}).finally(() => {
        taskSurfaceOwner.settled = true;
        _refreshTaskSurfacesAfterAbort(cid, taskSurfaceOwner);
      });
      _refreshTaskSurfacesAfterAbort(cid, taskSurfaceOwner);
      return request;
    } catch (_) {
      taskSurfaceOwner.settled = true;
      _refreshTaskSurfacesAfterAbort(cid, taskSurfaceOwner);
      return;
    }
  }
  _stopRuntimeActorRecovery(cid);
  _stopGroupEventObserver(cid);
  setGroupConversationBusy(cid, false);
  // The detached streams cannot deliver the cancelled turns' final state.
  // Expire their question cards locally without answering or forgetting drafts;
  // a later authoritative update can still describe a replacement turn.
  _latestActiveTurns.set(cid, []);
  window.CliAsyncInput?.setActiveTurns(cid, []);
  // Group chat: also tell the bus to abort all in-flight worker turns + clear
  // queues. Cancelling just the IPC stream would leave agents running in the
  // background. Fire-and-forget — no need to block the UI on the response.
  try {
    apiFetch(`/api/conversations/${cid}/abort`, { method: 'POST' })
      .catch(() => {})
      .finally(() => {
        taskSurfaceOwner.settled = true;
        _refreshTaskSurfacesAfterAbort(cid, taskSurfaceOwner);
      });
  } catch (_) {
    taskSurfaceOwner.settled = true;
    _refreshTaskSurfacesAfterAbort(cid, taskSurfaceOwner);
  }
  if (!state) {
    _updateConvSidebarBadge(cid, false);
    _refreshTaskSurfacesAfterAbort(cid, taskSurfaceOwner);
    if (cid === currentCid) _updateConvSendUI(cid);
    return;
  }
  state.aborted = true;
  _settleConversationPlaceholdersOnAbort(cid, state);
  // No-controller case: the pendingConvs entry was minted by
  // `loadConversationHistory`'s polling-rescue branch (user opened a conv
  // whose worker was started from outside this renderer — scheduled-task
  // fire, or a refresh mid-turn). There's no in-process stream to cancel;
  // the bus.abort POST above does the actual work. Clear the placeholder
  // and the pending entry so the send button flips back to "send" and the
  // sidebar badge drops. Without this, the button stayed pinned as "stop"
  // and re-clicks were no-ops.
  if (!state.controller) {
    pendingConvs.delete(cid);
    stopPolling(cid);
    if (state.loadingEl && state.loadingEl.isConnected) state.loadingEl.remove();
    _updateConvSidebarBadge(cid, false);
    _refreshTaskSurfacesAfterAbort(cid, taskSurfaceOwner);
    if (cid === currentCid) _updateConvSendUI(cid);
    return;
  }
  try { state.controller.abort(); } catch (_) {}
  // Repaint the sidebar badge now — `_updateConvSidebarBadge` reads
  // `state.aborted` and drops the streaming indicator immediately, rather
  // than waiting for _finishStreamingMsg (which runs only when main emits
  // `done`, often seconds later).
  _updateConvSidebarBadge(cid, false);
  if (cid === currentCid) {
    const btn = document.getElementById('chat-send-btn');
    if (btn) {
      btn.classList.remove('streaming');
      btn.classList.add('aborting');
      btn.disabled = true;
    }
  }
}

// Paint a prominent status badge on the sidebar conversation item that
// reflects the streaming state. The second arg is ignored (kept for
// call-site compatibility) — state is computed from pendingConvs directly so
// callers don't have to stay in sync. The internal third arg lets a bulk
// repaint defer the shared count pass; the fourth supplies that refresh's
// row/metadata snapshot. Queued work lives on the task board
// (server-side); a conversation with queued rows is running, so the
// streaming badge already covers it.
function _isConvRunningInSidebar(cid, state = pendingConvs.get(cid)) {
  return !state?.aborted && (groupBusyConvs.has(cid) || (!!state && !state.sidebarRunSettled));
}

function _updateConvSidebarBadge(cid, _unused, deferRunningChips, snapshot) {
  const menu = document.getElementById('conversation-action-menu');
  if (menu && menu.dataset.cid === cid) {
    const move = menu.querySelector('[data-action="to-project"]');
    if (move) {
      const disabled = isConvPending(cid);
      move.classList.toggle('is-disabled', disabled);
      move.setAttribute('aria-disabled', String(disabled));
    }
  }

  if (!deferRunningChips) _refreshSidebarRunningChips();
  // A task can be mounted in several sidebar copies at once (the Today
  // aggregate plus its Project or the Tasks list); every copy shows the same
  // live state, so paint all of them rather than the first match.
  const items = snapshot ? snapshot.items : document.querySelectorAll(`.conv-item[data-cid="${CSS.escape(cid)}"]`);
  if (!items.length) return;
  // Treat aborted-but-still-draining as not streaming. `pendingConvs` only
  // clears when main emits `done`, which can trail the stop click; until then
  // the bubble already shows the "stopped" state so the streaming badge would lie.
  const pending = _isConvRunningInSidebar(cid);
  const conv = snapshot ? snapshot.conversation : conversations.find(c => c.conversation_id === cid);
  const status = _convRowStatus(conv || { conversation_id: cid });
  if (!pending || status === 'failed') {
    // Settled or failed work has no live pulse.
    // The failed mark is maintained by the structured hooks
    // (`_finalizeActorPlaceholder`, history sync, onDone) — nothing to derive here.
    items.forEach((item) => item.querySelector('.conv-status-badge')?.remove());
    _repaintConvRowStatus(cid, snapshot);
    return;
  }
  // A question can leave its turn running. Keep both the leading live pulse
  // and the trailing attention label until the user answers or the turn ends.
  const awaitingUser = status === 'waiting' || status === 'approval';
  if (awaitingUser) _repaintConvRowStatus(cid, snapshot);
  items.forEach((item) => {
    if (!awaitingUser) item.querySelector('.conv-item-status-label')?.remove();
    const existing = item.querySelector('.conv-status-badge');
    // Preserve an unchanged running indicator and its breathing animation.
    if (existing?.classList.contains('is-streaming')) return;
    existing?.remove();
    const badge = document.createElement('span');
    badge.className = 'conv-status-badge is-streaming';
    badge.innerHTML = '<span class="conv-status-dot"></span>';
    // Keep the live indicator before pin/source icons, including during rename.
    const row = item.querySelector('.conv-item-row');
    if (row) row.insertBefore(badge, row.firstChild);
    else item.prepend(badge);
  });
}

// Repaint badges on every visible conversation item. Called after re-render
// of the sidebar list so previously-known pending/queued state is reapplied.
function _refreshAllConvBadges() {
  // One refresh-local snapshot avoids a full DOM and metadata scan per task.
  // Never retain it across paints: lists can remount and accounts can change.
  const metadata = new Map();
  for (const conversation of Array.isArray(conversations) ? conversations : []) {
    const cid = conversation && conversation.conversation_id;
    if (cid && !metadata.has(cid)) metadata.set(cid, conversation);
  }
  const rows = new Map();
  document.querySelectorAll('.conv-item').forEach((el) => {
    const cid = el.dataset.cid;
    if (!cid) return;
    if (!rows.has(cid)) rows.set(cid, { items: [], conversation: metadata.get(cid) });
    rows.get(cid).items.push(el);
  });
  rows.forEach((snapshot, cid) => _updateConvSidebarBadge(cid, undefined, true, snapshot));
  _refreshSidebarRunningChips();
  if (typeof _refreshUnreadTaskIndicators === 'function') _refreshUnreadTaskIndicators();
}

window.addEventListener('cli-waiting-changed', _refreshAllConvBadges);
window.addEventListener('i18n-change', _refreshAllConvBadges);

function _sidebarRunningConversationIds() {
  const ids = new Set();
  pendingConvs.forEach((state, cid) => {
    if (_isConvRunningInSidebar(cid, state) && !(window.CliAsyncInput?.waitingCount(cid) > 0)) ids.add(cid);
  });
  // Group runtime activity can become visible just before a request-backed
  // pending entry is attached (for example during recovery). Include it so
  // project and Commander counts do not briefly disappear in that window.
  groupBusyConvs.forEach((_busy, cid) => {
    if (_isConvRunningInSidebar(cid) && !(window.CliAsyncInput?.waitingCount(cid) > 0)) ids.add(cid);
  });
  return ids;
}

function _sidebarRunningLabel(count) {
  const label = t('sidebar.commander_running', { n: count });
  // t() returns the raw key on miss — keep a neutral fallback for partially
  // upgraded locale bundles.
  return (label && label !== 'sidebar.commander_running') ? label : `${count} running`;
}

// Right-aligned chips on Commander, catch-all Tasks, and each Project surface
// live group-chat work from the same state as the task-row streaming dot.
// Project ownership comes from the canonical conversations cache; a task
// contributes only to its owning surface while Commander retains the app-wide
// total.
function _refreshSidebarRunningChips() {
  const runningIds = _sidebarRunningConversationIds();
  const chip = document.getElementById('commander-running-chip');
  if (chip) {
    chip.hidden = runningIds.size <= 0;
    chip.textContent = runningIds.size > 0 ? _sidebarRunningLabel(runningIds.size) : '';
  }

  const projectByConversation = new Map();
  if (Array.isArray(conversations)) {
    for (const conversation of conversations) {
      const cid = conversation && conversation.conversation_id;
      const pid = conversation && conversation.project_id;
      if (!cid || !pid) continue;
      projectByConversation.set(cid, pid);
    }
  }
  const countsByProject = new Map();
  let globalTaskCount = 0;
  runningIds.forEach((cid) => {
    const pid = projectByConversation.get(cid);
    if (pid) {
      countsByProject.set(pid, (countsByProject.get(pid) || 0) + 1);
    } else {
      globalTaskCount += 1;
    }
  });
  const tasksChip = document.getElementById('tasks-running-chip');
  if (tasksChip) {
    tasksChip.hidden = globalTaskCount <= 0;
    tasksChip.textContent = globalTaskCount > 0 ? _sidebarRunningLabel(globalTaskCount) : '';
  }
  document.querySelectorAll('[data-project-running-chip]').forEach((projectChip) => {
    const count = countsByProject.get(projectChip.dataset.projectRunningChip) || 0;
    projectChip.hidden = count <= 0;
    projectChip.textContent = count > 0 ? _sidebarRunningLabel(count) : '';
  });
}

// ─── Chat-history right-click menu (selection-only) ───────────────────────
// Two items: Copy / Edit copy. Without an active selection we let the
// browser's default context menu show (which still carries the Devtools
// "Inspect" entry that we rely on in dev). Wired once via event delegation
// on the chat-history root — works for every bubble, present and future.
function _initChatSelectionMenu() {
  const container = document.getElementById('chat-history');
  if (!container) return;
  if (container.dataset.selectionMenuBound === '1') return;
  container.dataset.selectionMenuBound = '1';
  container.addEventListener('contextmenu', (e) => {
    const sel = window.getSelection();
    const text = sel && !sel.isCollapsed ? sel.toString() : '';
    if (!text.trim()) return;
    // Only intercept when the cursor target is inside a rendered message.
    // Right-click on the empty area between bubbles falls through to the
    // browser default. Class is `.chat-message` (see appendChatMessage in
    // this file) — not `.chat-msg` (that's the attachment / produced-chip
    // namespace).
    if (!(e.target instanceof Element) || !e.target.closest('.chat-message')) return;
    if (!sel.anchorNode || !sel.focusNode
      || !container.contains(sel.anchorNode) || !container.contains(sel.focusNode)) return;
    e.preventDefault();
    const snapshot = String(text);   // copy now — getSelection() can be cleared by the click
    if (typeof showContextMenu !== 'function') return;
    showContextMenu(e, [
      {
        label: t('chat.menu.copy'),
        onClick: async () => {
          try {
            await navigator.clipboard.writeText(snapshot);
          } catch (_) {
            if (typeof uiToast === 'function') uiToast(t('chat.copy_failed'), { variant: 'error' });
            else if (typeof uiAlert === 'function') await uiAlert(t('chat.copy_failed'));
          }
        },
      },
      {
        label: t('chat.menu.scratch_edit'),
        onClick: () => {
          if (typeof openChatMdDrawer !== 'function') return;
          openChatMdDrawer({
            source: { kind: 'ephemeral', initialText: snapshot },
            initialMode: 'edit',
            title: t('chat.md_drawer.scratch_title'),
          });
        },
      },
    ]);
  });
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _initChatSelectionMenu, { once: true });
  } else {
    _initChatSelectionMenu();
  }
}

// Reuse the transcript's exact display projection without mounting a second
// conversation, starting media, or mutating the current reading position.
async function readConversationPreviewImages(cid, before) {
  const args = { cid, limit: 100 };
  if (before != null) args.before = before;
  const data = await window.orkas.invoke('conversations.history', args);
  if (!data?.ok) return { ok: false };
  const template = document.createElement('template');
  const rows = [];
  for (const gm of _collapseSupersededInterruptionRecords((data.history || []).filter(_isVisibleGroupHistoryRecord))) {
    const message = _groupMsgToLegacy(gm);
    const row = document.createElement('template');
    const attachments = message.role === 'user' && Array.isArray(message.attachments)
      ? _renderMessageAttachmentsHtml(message.attachments, message.attachment_cid || message.attachments_cid || cid) : '';
    row.innerHTML = _messageDisplayProjection(message).contentHtml + attachments;
    const supporting = _producedSupportingFlags(Array.isArray(message.produced) ? message.produced : []);
    const produced = message.role === 'assistant' && Array.isArray(message.produced)
      ? _renderProducedMediaHtml(message.produced.filter((_, index) => !supporting[index]), _bubbleRenderedMediaPaths(row.content)) : '';
    const key = message._render_key || message._msg_id || gm.id || '';
    rows.push(`<div class="chat-message" data-render-key="${escapeHtml(key)}">${row.innerHTML}${produced}</div>`);
  }
  template.innerHTML = rows.join('');
  const items = _lightboxGalleryItems({ root: template.content, cid }).map(({ node, ...item }) => item);
  return { ok: true, items, nextCursor: data.next_cursor ?? null };
}

function _logConversationManageResult(action, startedAt, result, errorCode = '', extra = {}) {
  const payload = {
    action: String(action || 'unknown'),
    result: String(result || 'failure'),
    duration_ms: Math.max(0, Date.now() - startedAt),
    ...(errorCode ? { error_code: String(errorCode) } : {}),
    ...(extra || {}),
  };
  try {
    const level = result === 'failure' ? 'warn' : 'info';
    _convLog[level]('conversation management result', payload);
  } catch (_) {}
}


try {
  if (window.orkas && typeof window.orkas.onPushEvent === 'function') {
    window.orkas.onPushEvent('conversation:media_materialized', _conversationMediaHandleMaterialized);
    window.orkas.onPushEvent('conversation:task_terminal', _taskTerminalHandlePresentation);
    // A panel save can outlive the model stream. The persisted message is
    // independent of any live turn and may already be present after reload.
    window.orkas.onPushEvent('conversations:recording-saved', (payload) => {
      if (!payload?.cid || !payload.msg?.id || payload.userId !== currentUserId) return;
      const { cid, msg } = payload;
      if (cid === currentCid && _findRenderedGroupMessage(document.getElementById('chat-history'), msg)) return;
      _handleGroupBusEvent(cid, null, { type: 'message', cid, msg });
    });
    window.orkas.onPushEvent('conversations:automation_run_ended', _onConversationAutomationRunEnded);
    window.orkas.onPushEvent('projects:tasks-changed', _scheduleConversationTaskLinksRefresh);
  }
} catch (_) {}
