// ─── Project detail panel ───────────────────────────────────────────────
// Drives `#panel-project`: shows the project composer, task panes, and a
// right-side rail for project agents + files.
//
// Header carries the title and a menu with Invite members, Rename and Delete.
// The sidebar provides back navigation.
//
// Add picker and project-file viewer are centered modals (`.modal-overlay`)
// so they don't get clipped by the project panel's scrolling regions.

const _projectDetailLog = createLogger('project-detail');
const PROJECT_LIBRARY_INTERNAL_DRAG_TYPE = 'application/x-project-library-path';

// Keep DOM drag uploads aligned with the native project-file picker and the
// main-process allow-list. Project Libraries additionally support video files.
const PROJECT_LIBRARY_ALLOWED_EXTS = [
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.jsonl', '.ndjson', '.rst', '.tex', '.srt', '.vtt', '.json', '.yaml', '.yml', '.log',
  '.html', '.htm', '.xml', '.toml', '.ini', '.conf',
  '.py', '.pyi', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat', '.rb', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.css', '.scss', '.less',
  '.sql', '.graphql', '.gql',
  '.pdf', '.docx', '.docm', '.xlsx', '.xlsm', '.xls', '.pptx', '.pptm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.mp4', '.webm', '.mov', '.m4v', '.ogv',
];

function _projectLogFailure(action, data) {
  _projectDetailLog.warn('project detail operation failed', { action, ...(data || {}) });
}

const _PROJECT_DETAIL_STABLE_ERROR_CODES = new Set([
  'name_dup',
  'name_empty',
  'not_found',
  'target_exists',
  'forbidden',
  'invalid_target',
  'agent_disabled',
  'task_edit_conflict',
]);

function _projectDetailFailureCode(errLike, fallback) {
  const rawMessage = String((errLike && (errLike.error || errLike.message)) || '').trim();
  if (_PROJECT_DETAIL_STABLE_ERROR_CODES.has(rawMessage)) return rawMessage;
  const rawCode = errLike && (errLike.error_code || errLike.code);
  if (typeof rawCode === 'string' && /^E_[A-Z0-9_]{1,64}$/.test(rawCode) && rawCode !== 'E_UNKNOWN') {
    return rawCode;
  }
  return fallback;
}

function _projectDetailFailureType(errLike, code) {
  const text = `${code || ''} ${String((errLike && (errLike.error || errLike.message)) || '')}`.toLowerCase();
  if (/invalid|name_dup|name_empty|forbidden|files_rejected/.test(text)) return 'validation';
  if (/target_exists|conflict/.test(text)) return 'conflict';
  if (/storage|disk|enospc/.test(text)) return 'storage';
  if (/timeout|timed out/.test(text)) return 'timeout';
  if (/network|fetch failed|econnreset|econnrefused|eai_again|enotfound/.test(text)) return 'network';
  if (/auth|not_logged_in|unauthor|agent_disabled/.test(text)) return 'auth';
  return 'exception';
}

function _projectDetailFailure(errLike, fallback) {
  const errorCode = _projectDetailFailureCode(errLike, fallback);
  return { error_code: errorCode, error_type: _projectDetailFailureType(errLike, errorCode) };
}

let _projectLibraryScopeGeneration = 0;
let _projectDetailPid = '';     // pid currently rendered in the panel
let _projectDetailMeta = null;  // { project, agentDetails (added), availableAgents (added + built-in), files, libraryStatus? }
let _projectKbStatusByName = {}; // {[name]: {status, chunks?, error?, kind?}}
let _projectKbEventsHandle = null;
let _projectKbEventsPid = '';
let _projectKbEventsScope = null;
let _projectLibraryActiveName = '';
let _projectLibraryViewerSeq = 0;
let _projectLibraryMveController = null;
let _projectOfficeBlobUrl = null;
const _projectLibraryExpanded = new Set();
const _projectLibrarySelected = new Set();
let _projectLibrarySelectionAnchor = null;
const _projectLibraryDrafts = new Map();
let _projectLibraryRevision = 0;
let _projectKbStatusRefreshTimer = null;
let _projectKbReconcileInFlight = false;
let _projectKbReconciledLoadSeq = -1;
let _projectDetailLoadSeq = 0;
let _projectDetailResolvedPid = '';
let _projectAutoTabLoad = null;
let _projectAutoLoadedSeq = 0;
let _projectRenameCommitInFlight = false;

function _projectCachedSummary(pid) {
  if (!pid || !Array.isArray(typeof _projectsCache !== 'undefined' ? _projectsCache : null)) return null;
  return _projectsCache.find((project) => project && project.project_id === pid) || null;
}

function _setProjectDetailBusy(busy) {
  const content = document.getElementById('project-detail-content');
  if (!content) return;
  content.setAttribute('aria-busy', busy ? 'true' : 'false');
}

// ── Public: navigate-into ──────────────────────────────────────────────

/** Called by boot.js setView('project', pid) on entry. */
async function loadProjectDetail(pid, { refreshShared = false, recordVisit = refreshShared, projectTab = 'recap' } = {}) {
  _closeProjectDriverHint();
  const loadSeq = ++_projectDetailLoadSeq;
  const libraryRevision = _projectLibraryRevision;
  const instructionsRevision = _projectInstructionsRevision;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const isCurrent = () => loadSeq === _projectDetailLoadSeq && pid === _projectDetailPid
    && account === (typeof currentUserId === 'string' ? currentUserId : '');
  const prevPid = _projectDetailPid;
  if (prevPid !== pid) {
    if (typeof _closeAutoRowMenu === 'function') _closeAutoRowMenu();
    const autoList = document.getElementById('project-auto-list');
    const autoEmpty = document.getElementById('project-auto-empty');
    if (autoList) autoList.innerHTML = '';
    if (autoEmpty) autoEmpty.style.display = 'none';
    _projectTodoPendingFocus = null;
    _projectDetailResolvedPid = '';
    _projectLibraryScopeGeneration++;
  }
  if (prevPid && prevPid !== pid) {
    _projectLibraryDrafts.clear();
    _projectLibraryExpanded.clear();
    _projectLibrarySelected.clear();
    _projectLibrarySelectionAnchor = null;
    _clearProjectLibraryViewer();
  }
  _projectDetailPid = pid || '';
  composerBindOwner('project-chat-input', _projectDetailPid);
  if (!_projectDetailPid) {
    _setProjectDetailBusy(false);
    _renderProjectDetailEmpty();
    return;
  }
  const newVisit = recordVisit || prevPid !== _projectDetailPid;
  if (newVisit) {
    _projectDetailActiveTab = projectTab;
    _projectSideActiveTabs.context = 'goal';
  }
  if (typeof loadProjectGoal === 'function') void loadProjectGoal(pid);
  if (typeof loadProjectRecap === 'function') void loadProjectRecap(pid);
  if (prevPid !== _projectDetailPid || !_projectDetailMeta) {
    _projectTodos = [];
    _projectTodoMemberScope = '';
    _setTodoLoadError(false);
    _renderProjectTodosList();
    _projectMemory = [];
    _projectMemoryItems = [];
    _projectMemoryFull = false;
    _projectMemoryEditor = null;
    _projectMemoryLoadSeq += 1;
    _projectKbStatusByName = {};
    _projectDetailMeta = {
      project: _projectCachedSummary(_projectDetailPid) || {
        project_id: _projectDetailPid,
        name: '',
      },
      agentDetails: [],
      availableAgents: [],
      files: [],
      libraryStatus: null,
      instructions: null,
    };
    _setProjectAutoTabCount(0);
    // Paint the project shell immediately while independent local reads fill
    // its cards without loading placeholders.
    _renderProjectDetail({ hydrateSecondary: false });
    if (_projectDetailActiveTab === 'auto') {
      _ensureProjectAutoTabLoaded(_projectDetailPid);
    }
  } else if (newVisit) {
    _syncProjectDetailTabState();
    _syncProjectSideTabState('context');
  }
  _setProjectDetailBusy(true);
  // The visible Tasks tab needs this project's conversation rows. Batch 25
  // makes this a physical-root read, so it no longer reconstructs all projects.
  if (typeof loadConversationProject === 'function') {
    loadConversationProject(_projectDetailPid).catch((err) => {
      _projectDetailLog.warn('load project conversations failed', err);
    });
  }
  // Surface any pending commander-draft attachment for this project (e.g. a KB
  // file queued via "ask the commander about this file").
  if (typeof _chatAttachRenderChips === 'function') _chatAttachRenderChips(_projectChatDraftCid(_projectDetailPid));
  if (typeof _renderQuotePreview === 'function') _renderQuotePreview(_projectChatDraftCid(_projectDetailPid));
  if (_projectKbEventsPid && _projectKbEventsPid !== _projectDetailPid) {
    _stopProjectKbEventSubscription();
  }
  try {
    // The project composer's recipient chip is one ephemeral value shared by
    // every project, so a pick made in another project — or an agent unbound
    // while this page stayed open — can leave it aimed at an agent this project
    // does not have. The send path turns that chip into an `@name` prefix and
    // the bus resolves mentions against the global agent registry, so the stale
    // pick would really dispatch an out-of-project agent into the new
    // conversation. Same rule the auto-task dialog applies when its project
    // scope changes (`auto.js::_autoClearRecipientIfOutsideProject`). Decided
    // off the bindings response alone rather than the whole batch below:
    // waiting for a large library's file tree would leave the stale target
    // sendable for that long.
    const getCall = window.orkas.invoke('projects.get', { projectId: pid });
    const bindingsCall = window.orkas.invoke('projects.bindings.list', { projectId: pid, localOnly: true });
    const filesCall = window.orkas.invoke('projects.files.tree', { projectId: pid });
    const instructionsCall = window.orkas.invoke('projects.instructions.get', { projectId: pid })
      .catch((err) => ({ ok: false, error: err?.message || String(err) }));
    bindingsCall.then((res) => {
      if (!isCurrent()) return;
      if (!res?.ok || typeof validateRecipientAgainstProject !== 'function') return;
      validateRecipientAgainstProject('project', pid, projectAvailableAgentIds(res));
    }).catch(() => { /* the batch below owns the load failure */ });
    // Paint the Agent rail as soon as its own data is ready. A large file tree
    // or slow secondary card must not delay a newly added binding from showing.
    Promise.all([getCall, bindingsCall]).then(([getRes, listRes]) => {
      if (!isCurrent()) return;
      if (!getRes?.ok || !listRes?.ok || !_projectDetailMeta) return;
      _projectDetailMeta = {
        ..._projectDetailMeta,
        project: getRes.project,
        agentDetails: Array.isArray(listRes.agentDetails) ? listRes.agentDetails : [],
        availableAgents: _projectAvailableAgents(listRes),
      };
      _renderProjectAgents();
    }).catch(() => { /* the batch below owns the load failure */ });
    void _loadProjectMemory(pid);
    // These cards read persisted project files. Show each answer as soon as it
    // arrives, even if an unrelated card or startup refresh is still pending.
    instructionsCall.then((res) => {
      if (!isCurrent() || !res?.ok || !_projectDetailMeta || instructionsRevision !== _projectInstructionsRevision) return;
      _projectDetailMeta.instructions = { content: String(res.content || ''), limit: Number(res.limit) || 4000 };
      _renderProjectInstructions();
    }).catch(() => { /* the batch below owns the load failure */ });
    filesCall.then((res) => {
      if (!isCurrent() || !res?.ok || !_projectDetailMeta || libraryRevision !== _projectLibraryRevision) return;
      _projectDetailMeta.files = Array.isArray(res.tree) ? res.tree : [];
      _renderProjectFiles(_projectDetailMeta.files);
      _bindProjectFileRows();
      if (typeof hydrateUiIcons === 'function') hydrateUiIcons(document.getElementById('project-files-list'));
    }).catch(() => { /* the batch below owns the load failure */ });
    const [getRes, listRes, filesRes, kbRes, instrRes, autoRes] = await Promise.all([
      getCall,
      bindingsCall,
      filesCall,
      window.orkas.invoke('projects.files.status', { projectId: pid, skipReconcile: true }).catch((err) => ({ ok: false, error: err?.message || String(err) })),
      instructionsCall,
      window.orkas.invoke('autoTasks.list', { projectId: pid }).catch((err) => ({ ok: false, error: err?.message || String(err) })),
    ]);
    if (!isCurrent()) return;
    if (!getRes?.ok || !listRes?.ok || !filesRes?.ok) {
      throw new Error((getRes && getRes.error) || (listRes && listRes.error) || (filesRes && filesRes.error) || 'load_failed');
    }
    const fileTree = libraryRevision === _projectLibraryRevision
      ? (Array.isArray(filesRes.tree) ? filesRes.tree : []) : (_projectDetailMeta?.files || []);
    const flatFiles = _flattenProjectLibraryFiles(fileTree);
    _projectKbStatusByName = _buildProjectKbStatusMap(flatFiles, kbRes?.ok ? (kbRes.files || []) : []);
    _projectDetailMeta = {
      project: getRes.project,
      agentDetails: Array.isArray(listRes.agentDetails) ? listRes.agentDetails : [],
      availableAgents: _projectAvailableAgents(listRes),
      files: fileTree,
      libraryStatus: kbRes?.ok ? kbRes : null,
      instructions: instructionsRevision !== _projectInstructionsRevision
        ? _projectDetailMeta.instructions
        : (instrRes?.ok ? { content: String(instrRes.content || ''), limit: Number(instrRes.limit) || 4000 } : null),
    };
    _projectDetailResolvedPid = pid;
    _renderProjectDetail({ refreshMemory: false });
    _setProjectAutoTabCount(Array.isArray(autoRes?.tasks) ? autoRes.tasks.length : 0);
    _kickProjectKbReconcileIfNeeded();
    _scheduleProjectKbStatusRefreshIfNeeded();
    _setProjectDetailBusy(false);
  } catch (err) {
    if (!isCurrent()) return;
    _projectDetailLog.warn('load project detail failed', err);
    if (typeof setView === 'function') setView('new-chat');
    if (typeof uiAlert === 'function') uiAlert(t('project.detail_load_failed'));
  } finally {
    if (isCurrent()) {
      _setProjectDetailBusy(false);
    }
  }
}

function _renderProjectDetailEmpty() {
  _projectKbStatusByName = {};
  _stopProjectKbEventSubscription();
  _setProjectDetailRenameMode(false);
  const titleEl = document.getElementById('project-detail-title');
  if (titleEl) titleEl.textContent = titleEl.title = '';
  const agents = document.getElementById('project-agents-list');
  const files = document.getElementById('project-files-list');
  if (agents) agents.innerHTML = '';
  if (files) files.innerHTML = '';
  _clearProjectLibraryViewer();
  _setCardCount('project-detail-agents-count', 0);
  _setCardCount('project-detail-files-count', 0);
  const taskCount = document.getElementById('project-tasks-count');
  if (taskCount) taskCount.textContent = '0';
  _setProjectAutoTabCount(0);
  if (typeof _refreshUnreadTaskIndicators === 'function') _refreshUnreadTaskIndicators('');
}

/** Agents usable in the project (added + every built-in) from a
 *  `projects.bindings.list` answer or the page state built from one; the
 *  added Agents when it has no such field (an older cached state). */
function _projectAvailableAgents(res) {
  if (Array.isArray(res?.availableAgents)) return res.availableAgents;
  return (Array.isArray(res?.agentDetails) ? res.agentDetails : []).filter((agent) => agent && !agent.unavailable);
}

function _renderProjectAgents() {
  // Built-in Agents work in every project without being added (the panel note
  // says so), so the rail lists only the Agents the project added. A built-in
  // an older project added stays saved but is not listed.
  const agentDetails = (_projectDetailMeta?.agentDetails || []).filter((agent) => !agent?.builtin);
  const hasAgents = agentDetails.length > 0;
  const agentsList = document.getElementById('project-agents-list');
  if (agentsList) {
    agentsList.innerHTML = _renderProjectAgentCards(agentDetails);
    agentsList.style.display = hasAgents ? '' : 'none';
  }
  _setCardCount('project-detail-agents-count', agentDetails.length);
  _bindProjectAgentCards();
}

function _renderProjectDetail({ hydrateSecondary = true, refreshMemory = hydrateSecondary } = {}) {
  if (!_projectDetailMeta) { _renderProjectDetailEmpty(); return; }
  const { project, files } = _projectDetailMeta;
  const addAgentBtn = document.getElementById('project-add-agent-btn');
  if (addAgentBtn) addAgentBtn.hidden = false;

  const titleEl = document.getElementById('project-detail-title');
  if (titleEl) titleEl.textContent = titleEl.title = project?.name || '';
  if (typeof _refreshUnreadTaskIndicators === 'function') {
    _refreshUnreadTaskIndicators(_projectDetailPid);
  }

  _renderProjectAgents();
  _renderProjectFiles(files || []);
  _renderProjectAllTasks();
  _renderProjectInstructions();
  _renderProjectMemoryList();
  _bindProjectDetailTabs();
  _bindProjectSideTabs();
  window.TodoDue?.paint();
  _bindProjectAutoAddBtn();
  _bindProjectInstructions();
  _bindProjectMemory();
  _bindProjectTodos();
  _bindProjectDriver();
  if (hydrateSecondary) {
    _loadProjectTodos(_projectDetailPid).catch(() => { /* ignore */ });
    if (refreshMemory) _loadProjectMemory(_projectDetailPid).catch(() => { /* ignore */ });
    _loadProjectDriver(_projectDetailPid).catch(() => { /* ignore */ });
  }

  // Per-card count chips beside each card title.
  _setCardCount('project-detail-files-count', _flattenProjectLibraryFiles(files || []).length);

  applyDomI18n();
  _setProjectDetailRenameMode(_isProjectDetailRenameMode());
  _bindProjectFileRows();
  if (typeof refreshWorkspaceChip === 'function') refreshWorkspaceChip();
  if (typeof hydrateUiIcons === 'function') hydrateUiIcons(document.getElementById('project-detail-content'));
  if (hydrateSecondary) {
    _ensureProjectKbEventSubscription(_projectDetailPid);
    if (_projectDetailActiveTab === 'auto') {
      _ensureProjectAutoTabLoaded(_projectDetailPid);
    }
  }
}

/** Tab nav binding: switch panel visibility + remember the active tab. */
let _projectDetailActiveTab = 'recap';
function _bindProjectDetailTabs() {
  const tabs = Array.from(document.querySelectorAll('.project-detail-tab'));
  if (!tabs.length) return;
  const available = new Set(tabs.map((tab) => tab.dataset.projectTab));
  if (!available.has(_projectDetailActiveTab)) _projectDetailActiveTab = 'recap';
  for (const tab of tabs) {
    if (tab.dataset.bound !== '1') {
      tab.dataset.bound = '1';
      tab.addEventListener('click', () => {
        _projectDetailActiveTab = tab.dataset.projectTab || 'recap';
        _syncProjectDetailTabState();
        if (_projectDetailActiveTab === 'auto') {
          _ensureProjectAutoTabLoaded(_projectDetailPid);
        } else if (_projectDetailActiveTab === 'todo') {
          // Re-read the persisted project setting on entry so a change made by
          // another surface/device is reflected by this tab's toggle.
          _loadProjectDriver(_projectDetailPid);
          void _loadProjectTodos(_projectDetailPid);
        }
      });
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const step = event.key === 'ArrowRight' ? 1 : -1;
        const visible = tabs.filter((item) => !item.hidden);
        const current = visible.indexOf(tab);
        const next = visible[(current + step + visible.length) % visible.length] || tab;
        next.click();
        next.focus();
      });
    }
  }
  _syncProjectDetailTabState();
}

async function _ensureProjectAutoTabLoaded(pid) {
  if (!pid || pid !== _projectDetailPid) return;
  // The shell render and the hydrated render can both observe a persisted
  // Automation tab. They belong to the same detail-load generation and must
  // share one list refresh even when the first request finishes very quickly.
  const loadSeq = _projectDetailLoadSeq;
  if (_projectAutoLoadedSeq === loadSeq) return;
  if (_projectAutoTabLoad?.loadSeq === loadSeq) return _projectAutoTabLoad.promise;
  const isCurrent = () => loadSeq === _projectDetailLoadSeq && pid === _projectDetailPid
    && _projectDetailActiveTab === 'auto';
  const run = (async () => {
    const loader = typeof loadRendererFeature === 'function'
      ? loadRendererFeature
      : window.loadRendererFeature;
    if (typeof loadProjectAutoList !== 'function' && typeof loader === 'function') {
      await loader('auto');
    }
    if (!isCurrent()) return;
    _bindProjectAutoAddBtn();
    if (typeof loadProjectAutoList === 'function') {
      await loadProjectAutoList(pid);
      if (isCurrent()) _projectAutoLoadedSeq = loadSeq;
    }
  })();
  _projectAutoTabLoad = { loadSeq, promise: run };
  try {
    await run;
  } catch (err) {
    _projectDetailLog.warn('load project automation failed', err);
  } finally {
    if (_projectAutoTabLoad?.promise === run) _projectAutoTabLoad = null;
  }
}

/** A narrow tab strip scrolls sideways; keep the selected tab fully in it
 *  without scrolling anything else. */
function _keepProjectTabInStrip(tab) {
  const strip = tab?.parentElement;
  if (!strip || typeof tab.getBoundingClientRect !== 'function' || !(strip.scrollWidth > strip.clientWidth)) return;
  const tabBox = tab.getBoundingClientRect();
  const stripBox = strip.getBoundingClientRect();
  if (tabBox.left < stripBox.left) strip.scrollLeft -= stripBox.left - tabBox.left;
  else if (tabBox.right > stripBox.right) strip.scrollLeft += tabBox.right - stripBox.right;
}

function _syncProjectDetailTabState() {
  const tabs = document.querySelectorAll('.project-detail-tab');
  if (_projectDetailActiveTab !== 'todo') {
    _projectTodoPendingFocus = null;
    _closeProjectDriverHint();
    if (_todoAssignPicker) _closeTodoAssignPicker(document.getElementById('project-todo-list'));
  }
  const panels = document.querySelectorAll('.project-detail-tab-panel');
  let selectedTab = null;
  for (const tab of tabs) {
    const selected = tab.dataset.projectTab === _projectDetailActiveTab;
    if (selected) selectedTab = tab;
    tab.classList.toggle('is-active', selected);
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
  }
  for (const panel of panels) {
    panel.hidden = (panel.dataset.projectPanel !== _projectDetailActiveTab);
    panel.setAttribute('role', 'tabpanel');
  }
  // The tab row carries only the active tab's tools.
  for (const tools of document.querySelectorAll('[data-project-tools]')) {
    tools.hidden = tools.dataset.projectTools !== _projectDetailActiveTab;
  }
  _keepProjectTabInStrip(selectedTab);
}

/** The right rail has two compact tab groups. Their cards stay fixed in the
 *  three-row rail while only the content inside each card switches. */
const _projectSideActiveTabs = {
  context: 'goal',
  resources: 'agents',
};

function _bindProjectSideTabs() {
  const tablists = document.querySelectorAll('[data-project-side-tabs]');
  for (const tablist of tablists) {
    const group = tablist.dataset.projectSideTabs || '';
    const tabs = Array.from(tablist.querySelectorAll('[data-project-side-tab]'));
    if (!group || !tabs.length) continue;
    const available = new Set(tabs.map((tab) => tab.dataset.projectSideTab || ''));
    if (!available.has(_projectSideActiveTabs[group])) {
      _projectSideActiveTabs[group] = tabs[0].dataset.projectSideTab || '';
    }
    for (const tab of tabs) {
      tab.setAttribute('role', 'tab');
      if (tab.dataset.bound === '1') continue;
      tab.dataset.bound = '1';
      tab.addEventListener('click', () => {
        _projectSideActiveTabs[group] = tab.dataset.projectSideTab || '';
        _syncProjectSideTabState(group);
      });
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const step = event.key === 'ArrowRight' ? 1 : -1;
        const current = tabs.indexOf(tab);
        const visible = tabs.filter((item) => !item.hidden);
        const next = visible[(visible.indexOf(tab) + step + visible.length) % visible.length] || tabs[(current + step + tabs.length) % tabs.length];
        _projectSideActiveTabs[group] = next.dataset.projectSideTab || '';
        _syncProjectSideTabState(group);
        next.focus();
      });
    }
    _syncProjectSideTabState(group);
  }
}

function _syncProjectSideTabState(group) {
  const tablist = document.querySelector(`[data-project-side-tabs="${group}"]`);
  const card = tablist?.closest('.project-side-card');
  if (!tablist || !card) return;
  const active = _projectSideActiveTabs[group] || '';
  for (const tab of tablist.querySelectorAll('[data-project-side-tab]')) {
    const selected = tab.dataset.projectSideTab === active;
    tab.classList.toggle('is-active', selected);
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
  }
  for (const panel of card.querySelectorAll('[data-project-side-panel]')) {
    const selected = panel.dataset.projectSidePanel === active;
    panel.hidden = !selected;
    panel.setAttribute('role', 'tabpanel');
  }
  if (group === 'resources') {
    for (const action of card.querySelectorAll('[data-project-resource-action]')) {
      action.hidden = action.dataset.projectResourceAction !== active;
    }
  }
  if (group === 'context') {
    for (const action of card.querySelectorAll('[data-project-context-action]')) {
      action.hidden = action.dataset.projectContextAction !== active;
    }
  }
}

/** Bind the "+ 新建任务" button in the project's automation tab. Opens the
 *  shared auto-task modal with this project pre-bound (locked mode). */
function _bindProjectAutoAddBtn() {
  const btn = document.getElementById('project-auto-add-btn');
  if (!btn || btn.dataset.bound === '1') return;
  btn.dataset.bound = '1';
  btn.addEventListener('click', () => {
    if (!_projectDetailPid || typeof openAutoTaskDialog !== 'function') return;
    openAutoTaskDialog({
      projectId: _projectDetailPid,
      onSaved: () => {
        if (typeof loadProjectAutoList === 'function') loadProjectAutoList(_projectDetailPid).catch(() => {});
      },
    });
  });
}

// ── Project instructions (user-authored ORKAS.md) ─────────────────────────
// The user's own rules for this project — injected into every conversation
// in the project. User-owned: saved only from here, agents just read it.
//
// The rail reads: it shows the last saved rules as copy. Editing happens in
// a dialog, so a draft is never mistaken for what conversations actually get.

let _projectInstructionsStatusTimer = 0;
let _projectInstructionsRevision = 0;
let _projectInstructionsEditorEpoch = 0;
let _projectInstructionsReadSeq = 0;
let _projectInstructionsSaveSeq = 0;
let _projectInstructionsLastSaveSeq = 0;
let _projectInstructionsScopeEpoch = 0;

function _renderProjectInstructions() {
  const input = document.getElementById('project-instructions-input');
  if (!input) return;
  const meta = _projectDetailMeta?.instructions;
  const limit = (meta && Number(meta.limit)) || 4000;
  const editing = input.dataset.projectId === _projectDetailPid
    && document.getElementById('project-instructions-modal')?.classList.contains('open');
  if (!editing) input.value = meta ? meta.content : '';
  if (input.dataset.projectId !== _projectDetailPid) {
    _projectInstructionsEditorEpoch++;
    _projectInstructionsScopeEpoch++;
    _projectInstructionsLastSaveSeq = 0;
  }
  input.dataset.savedValue = meta ? meta.content : '';
  input.dataset.projectId = String(_projectDetailPid || '');
  input.dataset.limit = String(limit);
  // Instructions failed to load (e.g. legacy main) → disable rather than
  // let a save blank out content we never saw.
  input.disabled = !meta;
  _renderProjectInstructionsRead();
  _updateProjectInstructionsFoot();
}

/** Mirror the saved rules into the rail. Reads `savedValue`, never the live
 *  textarea, so an open draft cannot leak into the read view. */
function _renderProjectInstructionsRead() {
  const input = document.getElementById('project-instructions-input');
  const readEl = document.getElementById('project-instructions-read');
  const emptyEl = document.getElementById('project-instructions-empty');
  const headEl = document.querySelector('.project-side-instructions-panel .project-context-section-head');
  const editBtn = document.getElementById('project-instructions-edit-btn');
  const setupBtn = document.getElementById('project-instructions-setup-btn');
  if (!readEl) return;
  const saved = String(input?.dataset.savedValue || '');
  const hasContent = !!saved.trim();
  readEl.textContent = saved;
  readEl.hidden = !hasContent;
  if (emptyEl) emptyEl.hidden = hasContent;
  // With no rules yet the empty state owns the call to action, so the
  // "rules in effect" heading and its Edit button step aside.
  if (headEl) headEl.hidden = !hasContent;
  const locked = !input || input.disabled;
  if (editBtn) editBtn.disabled = locked;
  if (setupBtn) setupBtn.disabled = locked;
}

function _setProjectInstructionsStatus(text) {
  const el = document.getElementById('project-instructions-status');
  if (!el) return;
  el.textContent = text || '';
  clearTimeout(_projectInstructionsStatusTimer);
  if (text) _projectInstructionsStatusTimer = setTimeout(() => { el.textContent = ''; }, 2400);
}

function _openProjectInstructionsEditor() {
  const modal = document.getElementById('project-instructions-modal');
  const input = document.getElementById('project-instructions-input');
  if (!modal || !input || input.disabled) return;
  _projectInstructionsEditorEpoch++;
  input.value = input.dataset.savedValue || '';
  _setProjectInstructionsStatus('');
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  _updateProjectInstructionsFoot();
  input.focus();
  const end = input.value.length;
  input.setSelectionRange(end, end);
}

/** Close the editor. An unsaved draft asks first; `force` is for the path
 *  that already persisted the content. */
async function _closeProjectInstructionsEditor({ force = false } = {}) {
  const modal = document.getElementById('project-instructions-modal');
  const input = document.getElementById('project-instructions-input');
  if (!modal || !modal.classList.contains('open')) return;
  const saved = input ? (input.dataset.savedValue || '') : '';
  const dirty = !!input && !input.disabled && input.value !== saved;
  if (!force && dirty && typeof uiConfirm === 'function') {
    const projectId = _projectDetailPid;
    const account = typeof currentUserId === 'string' ? currentUserId : '';
    const editorEpoch = _projectInstructionsEditorEpoch;
    const scopeEpoch = _projectInstructionsScopeEpoch;
    const draft = input.value;
    const ok = await uiConfirm(t('project.instructions.discard_confirm'));
    // A discard decision belongs only to the draft that requested it.
    if (!ok || projectId !== _projectDetailPid
      || account !== (typeof currentUserId === 'string' ? currentUserId : '')
      || editorEpoch !== _projectInstructionsEditorEpoch || scopeEpoch !== _projectInstructionsScopeEpoch
      || input.dataset.projectId !== projectId || input.value !== draft
      || !modal.classList.contains('open')) return;
  }
  _projectInstructionsEditorEpoch++;
  if (input) input.value = input.dataset.savedValue || '';
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
  _updateProjectInstructionsFoot();
  const returnTo = String(input?.dataset.savedValue || '').trim()
    ? document.getElementById('project-instructions-edit-btn')
    : document.getElementById('project-instructions-setup-btn');
  returnTo?.focus();
}

function _updateProjectInstructionsFoot() {
  const input = document.getElementById('project-instructions-input');
  const counter = document.getElementById('project-instructions-counter');
  const saveBtn = document.getElementById('project-instructions-save-btn');
  if (!input) return;
  const limit = Number(input.dataset.limit) || 4000;
  const len = input.value.length;
  const dirty = !input.disabled && input.value !== (input.dataset.savedValue || '');
  const over = len > limit;
  if (counter) {
    counter.textContent = `${len}/${limit}`;
    counter.classList.toggle('is-over', over);
  }
  if (saveBtn) saveBtn.disabled = !dirty || over;
}

function _bindProjectInstructions() {
  const input = document.getElementById('project-instructions-input');
  const saveBtn = document.getElementById('project-instructions-save-btn');
  if (!input || input.dataset.bound === '1') return;
  input.dataset.bound = '1';
  input.addEventListener('input', _updateProjectInstructionsFoot);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
    if (saveBtn?.disabled) return;
    e.preventDefault();
    saveBtn?.click();
  });
  document.getElementById('project-instructions-edit-btn')?.addEventListener('click', _openProjectInstructionsEditor);
  document.getElementById('project-instructions-setup-btn')?.addEventListener('click', _openProjectInstructionsEditor);
  document.getElementById('project-instructions-cancel-btn')?.addEventListener('click', () => {
    _closeProjectInstructionsEditor();
  });
  document.getElementById('project-instructions-close-btn')?.addEventListener('click', () => {
    _closeProjectInstructionsEditor();
  });
  document.getElementById('project-instructions-modal')?.addEventListener('mousedown', (e) => {
    if (e.target === e.currentTarget) _closeProjectInstructionsEditor();
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
    if (!document.getElementById('project-instructions-modal')?.classList.contains('open')) return;
    e.preventDefault();
    _closeProjectInstructionsEditor();
  });
  saveBtn?.addEventListener('click', async () => {
    if (!_projectDetailPid || input.disabled) return;
    const projectId = _projectDetailPid;
    const account = typeof currentUserId === 'string' ? currentUserId : '';
    const editorEpoch = _projectInstructionsEditorEpoch;
    const scopeEpoch = _projectInstructionsScopeEpoch;
    const saveSeq = ++_projectInstructionsSaveSeq;
    const content = input.value;
    const ownsProject = () => projectId === _projectDetailPid
      && account === (typeof currentUserId === 'string' ? currentUserId : '')
      && input.dataset.projectId === projectId && scopeEpoch === _projectInstructionsScopeEpoch;
    const ownsEditor = () => ownsProject() && editorEpoch === _projectInstructionsEditorEpoch
      && input.value === content && (typeof currentView !== 'string' || currentView === 'project');
    saveBtn.disabled = true;
    try {
      const res = await window.orkas.invoke('projects.instructions.set', { projectId, content });
      if (!res?.ok) {
        const failure = _projectDetailFailure(res, 'instructions_save_failed');
        _projectLogFailure('project_instructions_update', { source: 'detail', ...failure });
        if (ownsEditor() && typeof uiAlert === 'function') uiAlert(t('project.instructions.save_failed'));
        _updateProjectInstructionsFoot();
        return;
      }
      // The user may switch projects while this save is in flight. The
      // mutation still belongs to the captured project and its result is
      // valid, but the shared detail input may already render another one.
      const closeEditor = ownsEditor();
      const newerSave = _projectInstructionsLastSaveSeq > saveSeq;
      if (ownsProject() && !newerSave) {
        _projectInstructionsLastSaveSeq = saveSeq;
        _projectInstructionsRevision++;
        input.dataset.savedValue = content;
        if (_projectDetailMeta?.instructions) _projectDetailMeta.instructions.content = content;
        _renderProjectInstructionsRead();
      }
      if (closeEditor) {
        _closeProjectInstructionsEditor({ force: true });
        _setProjectInstructionsStatus(t('project.instructions.saved'));
      }
    } catch (err) {
      const failure = _projectDetailFailure(err, 'instructions_save_exception');
      _projectLogFailure('project_instructions_update', { source: 'detail', ...failure });
      _projectDetailLog.warn('save project instructions failed', err);
      if (ownsEditor() && typeof uiAlert === 'function') uiAlert(t('project.instructions.save_failed'));
    }
    _updateProjectInstructionsFoot();
  });
}

// The auto-advance driver creates its run conversation in the main process, so
// (unlike a human-started run, which the renderer adds locally) the renderer
// never learns of it. Main broadcasts `projects:advance` with the new
// conversation; merge it into the shared list exactly like _submitProjectChat
// does so it shows up as a running task immediately.
function _onProjectAdvance(payload) {
  const conv = payload && payload.conversation;
  const pid = payload && payload.projectId;
  if (!conv || !conv.conversation_id) return;
  if (typeof conversations === 'undefined' || !Array.isArray(conversations)) return;
  _cacheCreatedConversation(conv);
  if (typeof renderConversationList === 'function') renderConversationList();
  if (currentView === 'project' && _projectDetailMeta && pid === _projectDetailPid) {
    _renderProjectAllTasks();
  }
  // Observe the background run so the conversation shows the same "in progress"
  // breathing badge as a human-started one — a manual send observes its own run
  // and marks the conv pending; a driver-started run has no such observer until
  // we attach one here (idempotent; streams into no transcript when not open).
  if (typeof _observeConversationRunFromPlanAction === 'function') {
    _observeConversationRunFromPlanAction(conv.conversation_id, { attachExisting: true, allowWithController: true });
  }
}

// A task was created/updated/deleted somewhere in the main process (the driver
// flipping it to progress, the model's todo_tasks tool, sync). Refresh the
// open project's to-do list so its status shows live instead of only after a
// view reload.
// Main fires one `projects:tasks-changed` per task file write, and a burst
// (model creating N tasks, an advance plus its status flip, attachment
// uploads) used to reload the full list N times (2026-08-28 review E1-7).
const _PROJECT_TASKS_RELOAD_DEBOUNCE_MS = 150;
let _projectTasksReloadTimer = null;
/** A model wrote this project's rules during a conversation: reread them so
 *  the rail shows what conversations now get. An open editor keeps its draft;
 *  only the saved copy behind it moves. */
function _onProjectInstructionsChanged(payload) {
  const pid = payload && payload.projectId;
  if (!pid || pid !== _projectDetailPid || currentView !== 'project' || !_projectDetailMeta) return;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const loadSeq = _projectDetailLoadSeq;
  const revision = _projectInstructionsRevision;
  const readSeq = ++_projectInstructionsReadSeq;
  window.orkas.invoke('projects.instructions.get', { projectId: pid }).then((res) => {
    if (!res?.ok || pid !== _projectDetailPid || !_projectDetailMeta
      || account !== (typeof currentUserId === 'string' ? currentUserId : '')
      || loadSeq !== _projectDetailLoadSeq || revision !== _projectInstructionsRevision
      || readSeq !== _projectInstructionsReadSeq) return;
    _projectInstructionsRevision++;
    _projectDetailMeta.instructions = { content: String(res.content || ''), limit: Number(res.limit) || 4000 };
    _renderProjectInstructions();
  }).catch(() => { /* the next page load reads the saved rules */ });
}

function _onProjectTasksChanged(payload) {
  if (window.TodoCleanup?.deferRefresh()) return;
  const pid = payload && payload.projectId;
  if (typeof _scheduleGlobalTodosRefresh === 'function') _scheduleGlobalTodosRefresh(pid);
  if (!pid || pid !== _projectDetailPid || currentView !== 'project' || !_projectDetailMeta) return;
  if (_projectTasksReloadTimer) clearTimeout(_projectTasksReloadTimer);
  _projectTasksReloadTimer = setTimeout(() => {
    _projectTasksReloadTimer = null;
    if (pid !== _projectDetailPid || currentView !== 'project') return;
    _loadProjectTodos(pid).catch(() => { /* the next reload will reconcile */ });
  }, _PROJECT_TASKS_RELOAD_DEBOUNCE_MS);
}

/** "All tasks" tab pane: full list of conversations belonging to this
 *  project. Replaces the earlier capped "recent conversations" section
 *  (no view-all button — this IS the full list). */
function _renderProjectAllTasks() {
  const listEl = document.getElementById('project-tasks-list');
  const emptyEl = document.getElementById('project-tasks-empty');
  const countEl = document.getElementById('project-tasks-count');
  if (!listEl) return;
  const hasRenderer = typeof _renderConversationSidebarItem === 'function'
    && typeof conversations !== 'undefined'
    && Array.isArray(conversations);
  if (!_projectDetailPid || !hasRenderer) {
    listEl.innerHTML = '';
    if (emptyEl) emptyEl.style.display = '';
    if (countEl) countEl.textContent = '0';
    return;
  }
  const convs = conversations.filter((c) => c && c.project_id === _projectDetailPid);
  const pagedTotal = typeof _projectConversationTotal === 'function'
    ? _projectConversationTotal(_projectDetailPid) : 0;
  const total = Math.max(convs.length, pagedTotal);
  if (countEl) countEl.textContent = String(total);
  if (!convs.length) {
    listEl.innerHTML = '';
    if (emptyEl) emptyEl.style.display = '';
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';
  listEl.innerHTML = (typeof _renderConversationTimeBucketList === 'function')
    ? _renderConversationTimeBucketList(convs, { nested: true, listId: 'project-tasks-list' })
    : convs
        .slice()
        .sort((a, b) => {
          const ta = a.last_active_at || a.updated_at || a.created_at || '';
          const tb = b.last_active_at || b.updated_at || b.created_at || '';
          return tb.localeCompare(ta);
        })
        .map((c) => _renderConversationSidebarItem(c, { nested: true }))
        .join('');
  if (typeof _projectConversationHasMore === 'function'
      && _projectConversationHasMore(_projectDetailPid)) {
    listEl.insertAdjacentHTML('beforeend', `<button type="button" class="conversation-list-load-more" data-i18n="sidebar.load_more_conversations" data-project-detail-conv-more="1">
      ${escapeHtml(t('sidebar.load_more_conversations'))}</button>`);
    listEl.querySelector('[data-project-detail-conv-more]')?.addEventListener('click', async (e) => {
      const button = e.currentTarget;
      if (button.disabled) return;
      const projectId = _projectDetailPid;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      try { await loadConversationProject(projectId, { append: true }); }
      catch (err) { _projectDetailLog.warn('load more project conversations failed', err); }
      finally {
        if (button.isConnected) {
          button.disabled = false;
          button.removeAttribute('aria-busy');
        }
      }
    });
  }
  if (typeof _bindConversationSidebarItems === 'function') {
    _bindConversationSidebarItems(listEl, {
      selector: '.conv-item',
      async afterDelete() {
        if (typeof loadProjects === 'function') await loadProjects(true);
      },
    });
  }
  if (typeof _refreshAllConvBadges === 'function') _refreshAllConvBadges();
}

function _setCardCount(id, n) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = Number(n) > 0 ? String(n) : '';
}

function _setProjectAutoTabCount(n) {
  const el = document.getElementById('project-auto-tab-count');
  if (el) el.textContent = String(Math.max(0, Number(n) || 0));
}

// ── Project memory — the project's MEMORY.md: durable facts, decisions and
//    outcomes scoped to this project. The commander and the user can write it;
//    dispatched project agents receive it as read-only context.
let _projectMemory = [];
// Listed entries in the same order: who wrote each one and when.
let _projectMemoryItems = [];
let _projectMemoryLoadSeq = 0;
let _projectMemoryLoadedPid = '';
let _projectMemoryEditor = null; // { mode:'add'|'edit', oldText:string } | null
let _projectMemoryMutating = false;
let _projectMemoryFull = false; // the store refuses new entries until the AI consolidates it

async function _loadProjectMemory(pid) {
  const loadSeq = ++_projectMemoryLoadSeq;
  _projectMemoryLoadedPid = '';
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  if (!pid) { _projectMemory = []; _projectMemoryItems = []; _projectMemoryFull = false; _renderProjectMemoryList(); return; }
  let nextMemory = [];
  let nextItems = [];
  let nextFull = false;
  let loaded = false;
  try {
    const res = await window.orkas.invoke('memory.list', { target: 'project', projectId: pid });
    loaded = !!res?.ok && Array.isArray(res.entries);
    nextMemory = loaded ? res.entries : [];
    nextItems = loaded && Array.isArray(res.items) ? res.items : [];
    nextFull = loaded && !!res.usage?.full;
  } catch (err) {
    _projectDetailLog.warn('load project memory failed', _projectMemoryFailure(err, true));
    nextMemory = [];
  }
  if (loadSeq !== _projectMemoryLoadSeq || pid !== _projectDetailPid
      || account !== (typeof currentUserId === 'string' ? currentUserId : '')) return;
  _projectMemory = nextMemory;
  _projectMemoryItems = nextItems;
  _projectMemoryFull = nextFull;
  _projectMemoryLoadedPid = loaded ? pid : '';
  _renderProjectMemoryList();
}

function _renderProjectMemoryList() {
  const listEl = document.getElementById('project-memory-list');
  const emptyEl = document.getElementById('project-memory-empty');
  const countEl = document.getElementById('project-memory-count');
  if (!listEl) return;
  const entries = Array.isArray(_projectMemory) ? _projectMemory : [];
  listEl.innerHTML = '';
  let shown = 0;
  entries.forEach((entry, index) => {
    const text = String(entry == null ? '' : entry).trim();
    if (!text) return;
    const row = document.createElement('div');
    row.className = 'project-memory-item';

    const body = document.createElement('div');
    body.className = 'project-memory-item-body';
    const textEl = document.createElement('div');
    textEl.className = 'project-memory-item-text';
    textEl.textContent = text;
    body.appendChild(textEl);
    const item = _projectMemoryItems[index];
    const meta = item && String(item.text || '').trim() === text ? memoryEntryMetaText(item) : '';
    if (meta) {
      const metaEl = document.createElement('div');
      metaEl.className = 'memory-entry-meta muted project-memory-item-meta';
      metaEl.textContent = meta;
      body.appendChild(metaEl);
    }
    row.appendChild(body);

    const actions = document.createElement('div');
    actions.className = 'project-memory-item-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'project-memory-item-action';
    edit.dataset.action = 'project-memory-edit';
    edit.dataset.memoryIndex = String(index);
    edit.setAttribute('data-action-tooltip', '');
    edit.setAttribute('data-i18n-aria-label', 'project.memory.edit');
    edit.setAttribute('aria-label', t('project.memory.edit'));
    edit.innerHTML = _projectUiIconHtml('edit-pencil');
    actions.appendChild(edit);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'project-memory-item-action is-danger';
    remove.dataset.action = 'project-memory-delete';
    remove.dataset.memoryIndex = String(index);
    remove.setAttribute('data-action-tooltip', '');
    remove.setAttribute('data-i18n-aria-label', 'project.memory.delete');
    remove.setAttribute('aria-label', t('project.memory.delete'));
    remove.innerHTML = _projectUiIconHtml('trash');
    actions.appendChild(remove);
    row.appendChild(actions);

    listEl.appendChild(row);
    shown += 1;
  });
  listEl.style.display = shown ? '' : 'none';
  if (countEl) countEl.textContent = shown > 0 ? String(shown) : '';
  if (emptyEl) emptyEl.style.display = shown ? 'none' : '';
  // Guidance until there is something saved, heading after — the same swap
  // the goals-and-rules panel makes.
  const headEl = document.getElementById('project-memory-section-head');
  if (headEl) headEl.hidden = !shown;
  const fullEl = document.getElementById('project-memory-full');
  if (fullEl) fullEl.hidden = !(shown && _projectMemoryFull);
}

function _updateProjectMemoryEditor() {
  const input = document.getElementById('project-memory-editor-input');
  const counter = document.getElementById('project-memory-editor-counter');
  const save = document.getElementById('project-memory-editor-save');
  if (!input) return;
  const text = input.value.trim();
  if (counter) counter.textContent = `${input.value.length}/${input.maxLength}`;
  if (save) {
    save.disabled = _projectMemoryMutating
      || !text
      || (_projectMemoryEditor?.mode === 'edit' && text === _projectMemoryEditor.oldText);
  }
}

function _openProjectMemoryEditor(mode, oldText = '') {
  const editor = document.getElementById('project-memory-editor');
  const input = document.getElementById('project-memory-editor-input');
  if (!editor || !input) return;
  _projectMemoryEditor = { mode: mode === 'edit' ? 'edit' : 'add', oldText: String(oldText || '') };
  input.value = _projectMemoryEditor.oldText;
  editor.hidden = false;
  _updateProjectMemoryEditor();
  setTimeout(() => {
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }, 0);
}

function _closeProjectMemoryEditor() {
  const editor = document.getElementById('project-memory-editor');
  const input = document.getElementById('project-memory-editor-input');
  _projectMemoryEditor = null;
  if (input) input.value = '';
  if (editor) editor.hidden = true;
  _updateProjectMemoryEditor();
}

function _projectMemoryFailure(value, invoked = false) {
  const message = String((value && (value.error || value.message)) || value || '').trim().toLowerCase();
  if (message.startsWith('blocked:')) {
    return { error_type: 'validation', error_code: 'memory_content_blocked' };
  }
  if (message.includes('empty content')) {
    return { error_type: 'validation', error_code: 'memory_content_empty' };
  }
  if (message.startsWith('memory full')) {
    return { error_type: 'validation', error_code: 'memory_full' };
  }
  if (message.includes('old_text is required')) {
    return { error_type: 'validation', error_code: 'memory_entry_selector_missing' };
  }
  if (message.includes('old_text not found')) {
    return { error_type: 'validation', error_code: 'memory_entry_not_found' };
  }
  if (message.includes('old_text is ambiguous')) {
    return { error_type: 'validation', error_code: 'memory_entry_ambiguous' };
  }
  if (!value) return { error_type: 'ipc', error_code: 'memory_ipc_no_response' };
  if (invoked) return { error_type: 'ipc', error_code: 'memory_ipc_invoke_failed' };
  return { error_type: 'runtime', error_code: 'memory_operation_failed' };
}

async function _mutateProjectMemory(channel, payload) {
  if (!_projectDetailPid || _projectMemoryMutating) {
    return {
      ok: false,
      failure: { error_type: 'state', error_code: 'memory_mutation_blocked' },
    };
  }
  const pid = _projectDetailPid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const isAccountCurrent = () => account === (typeof currentUserId === 'string' ? currentUserId : '');
  const isCurrent = () => pid === _projectDetailPid && isAccountCurrent();
  _projectMemoryMutating = true;
  _projectMemoryLoadSeq += 1;
  _updateProjectMemoryEditor();
  try {
    let res;
    try {
      res = await window.orkas.invoke(channel, {
        target: 'project',
        projectId: pid,
        ...(payload || {}),
      });
    } catch (err) {
      if (isAccountCurrent()) _projectDetailLog.warn('project memory mutate failed', _projectMemoryFailure(err, true));
      if (isCurrent() && typeof uiAlert === 'function') uiAlert(t('project.memory.failed'));
      return { ok: false, failure: _projectMemoryFailure(err, true) };
    }
    if (!res || res.ok === false) {
      const failure = _projectMemoryFailure(res);
      if (isAccountCurrent()) _projectDetailLog.warn('project memory mutate rejected', failure);
      if (isCurrent() && failure.error_code === 'memory_full') {
        _projectMemoryFull = true;
        _renderProjectMemoryList();
      }
      if (isCurrent() && typeof uiAlert === 'function') {
        uiAlert(t(failure.error_code === 'memory_full' ? 'memory.error_full' : 'project.memory.failed'));
      }
      return { ok: false, failure };
    }
    if (!isCurrent()) return { ok: true, failure: null };
    try {
      if (Array.isArray(res.entries)) {
        _projectMemory = res.entries;
        _projectMemoryItems = Array.isArray(res.items) ? res.items : [];
        _projectMemoryFull = !!res.usage?.full;
        _renderProjectMemoryList();
      } else {
        await _loadProjectMemory(pid);
      }
    } catch (err) {
      _projectDetailLog.warn('refresh project memory after mutation failed', _projectMemoryFailure(err));
    }
    return { ok: true, failure: null };
  } finally {
    _projectMemoryMutating = false;
    _updateProjectMemoryEditor();
  }
}

async function _saveProjectMemoryEditor() {
  const input = document.getElementById('project-memory-editor-input');
  const content = String(input?.value || '').trim();
  if (!content || !_projectMemoryEditor) return;
  const editor = _projectMemoryEditor;
  const projectId = _projectDetailPid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';

  const isEdit = _projectMemoryEditor.mode === 'edit';
  const oldText = _projectMemoryEditor.oldText;

  const outcome = await _mutateProjectMemory(
    isEdit ? 'memory.replace' : 'memory.add',
    isEdit ? { oldText, content } : { content },
  );

  if (outcome.ok && projectId === _projectDetailPid
    && account === (typeof currentUserId === 'string' ? currentUserId : '')
    && editor === _projectMemoryEditor && input.value.trim() === content) _closeProjectMemoryEditor();
}

function _bindProjectMemory() {
  // Two ways in, one action: the header button once entries exist, and the
  // empty state's own call to action before that.
  const addButtons = [
    document.getElementById('project-memory-add-btn'),
    document.getElementById('project-memory-add-empty-btn'),
  ];
  const input = document.getElementById('project-memory-editor-input');
  const cancel = document.getElementById('project-memory-editor-cancel');
  const save = document.getElementById('project-memory-editor-save');
  const list = document.getElementById('project-memory-list');

  for (const add of addButtons) {
    if (!add || add.dataset.bound === '1') continue;
    add.dataset.bound = '1';
    add.addEventListener('click', () => _openProjectMemoryEditor('add'));
  }
  if (input && input.dataset.bound !== '1') {
    input.dataset.bound = '1';
    input.addEventListener('input', _updateProjectMemoryEditor);
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        _closeProjectMemoryEditor();
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        _saveProjectMemoryEditor();
      }
    });
  }
  if (cancel && cancel.dataset.bound !== '1') {
    cancel.dataset.bound = '1';
    cancel.addEventListener('click', _closeProjectMemoryEditor);
  }
  if (save && save.dataset.bound !== '1') {
    save.dataset.bound = '1';
    save.addEventListener('click', _saveProjectMemoryEditor);
  }
  if (list && list.dataset.bound !== '1') {
    list.dataset.bound = '1';
    list.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-action^="project-memory-"]');
      if (!button) return;
      const index = Number(button.dataset.memoryIndex);
      const text = String(_projectMemory[index] || '').trim();
      if (!text) return;
      if (button.dataset.action === 'project-memory-edit') {
        _openProjectMemoryEditor('edit', text);
        return;
      }
      if (button.dataset.action !== 'project-memory-delete') return;
      const projectId = _projectDetailPid;
      const account = typeof currentUserId === 'string' ? currentUserId : '';
      const editor = _projectMemoryEditor;
      const isCurrent = () => projectId === _projectDetailPid
        && account === (typeof currentUserId === 'string' ? currentUserId : '');
      const confirmed = typeof uiConfirm === 'function'
        ? await uiConfirm({
          message: t('project.memory.delete_confirm'),
          okLabel: t('project.memory.delete'),
          cancelLabel: t('project.memory.cancel'),
        })
        : false;
      if (!confirmed || !isCurrent()) return;

      const outcome = await _mutateProjectMemory('memory.remove', { oldText: text });

      if (outcome.ok && isCurrent() && editor === _projectMemoryEditor
        && _projectMemoryEditor?.oldText === text) _closeProjectMemoryEditor();
    });
  }
  if (!_projectMemoryEditor) _closeProjectMemoryEditor();
}

let _projectTodos = [];
let _projectTodoLoadSeq = 0;
let _projectTodoPendingFocus = null;
let _projectTodoMutating = false;
let _todoEditorTaskId = null;
// null means the editor is closed; '' is the valid account-global scope.
let _todoEditorPid = null;
let _todoEditorGeneration = 0;
let _todoEditorReturnFocus = null;
let _todoEditorReleaseFocus = null;
let _todoEditorInitial = null;
let _todoEditorDuePicker = null;
const _TODO_DUE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
let _todoEditorProjectSelect = null;
let _todoEditorStatusSelect = null;
let _todoEditorAgentSelect = null;
let _todoEditorAgents = [];
let _todoEditorOwnerChanged = false;
let _todoEditorAgentLoadSeq = 0;
let _todoEditorAgentLoading = false;
// Existing tasks use a separate local draft for newly selected attachments.
// For a new task, the pre-allocated task id still owns its creation draft.
// `_todoEditorAttachments` = [{ tempId?, name, displayName, kind, bytes, status }],
// same shape the composer/auto editors use so the chip render can be shared.
let _todoEditorTid = null;
let _todoEditorAttachmentDraftId = null;
let _todoEditorCreateId = null;
let _todoEditorAttachments = [];
// Existing tasks keep their files until the user commits the editor.
let _todoEditorRemovedAttachments = new Set();
let _todoEditorSavedTid = false; // true once a create-draft's files are adopted

// A fresh `t_<12hex>` matching the backend TASK_ID_RE, so the editor can stage
// attachments before the task JSON exists (create adopts the draft dir).
function _genTodoTaskId() {
  return 't_' + Array.from(crypto.getRandomValues(new Uint8Array(6)), byte => byte.toString(16).padStart(2, '0')).join('');
}

// Lazily pin the id attachments upload to. Edit mode already has one.
function _ensureTodoEditorTid() {
  if (!_todoEditorTid) _todoEditorTid = (_todoEditorCreateId ||= _genTodoTaskId());
  return _todoEditorTid;
}

function _todoAttachExtOf(name) {
  if (typeof _chatAttachExtOf === 'function') return _chatAttachExtOf(name);
  const i = String(name || '').lastIndexOf('.');
  return i >= 0 ? String(name || '').slice(i).toLowerCase() : '';
}

function _todoAttachKind(name) {
  if (typeof _chatAttachKindFromExt === 'function') return _chatAttachKindFromExt(_todoAttachExtOf(name));
  return 'text';
}

// The composer's accepted-extension whitelist, so the to-do editor takes exactly
// the same file types as the main chat composer.
function _todoAttachAccept() {
  return (typeof CHAT_ATTACH_ACCEPT !== 'undefined' && Array.isArray(CHAT_ATTACH_ACCEPT)) ? CHAT_ATTACH_ACCEPT : [];
}

function _focusProjectTodo(pid, id) {
  const tab = document.querySelector('.project-detail-tab[data-project-tab="todo"]');
  if (!tab || pid !== _projectDetailPid) return;
  _projectTodoPendingFocus = { pid, id, account: currentUserId };
  tab.click();
  tab.focus({ preventScroll: true });
}

async function _loadProjectTodos(pid) {
  const loadSeq = ++_projectTodoLoadSeq;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const isCurrent = () => loadSeq === _projectTodoLoadSeq && pid === _projectDetailPid
    && account === (typeof currentUserId === 'string' ? currentUserId : '');
  if (!pid) {
    _projectTodos = [];
    _projectTodoMemberScope = '';
    _renderProjectTodosList();
    return;
  }
  let nextTodos = [];
  try {
    const res = await window.orkas.invoke('projects.tasks.list', { projectId: pid });
    if (!res?.ok || !Array.isArray(res.tasks)) throw new Error('load_failed');
    nextTodos = res.tasks;
    if (isCurrent()) _setTodoLoadError(false);
  } catch (err) {
    _projectDetailLog.warn('load project todos failed');
    if (isCurrent()) _setTodoLoadError(true);
    return;
  }
  // Ignore responses superseded by a mutation/newer refresh as well as
  // responses that belong to a project the user has already left.
  if (!isCurrent()) return;
  _projectTodos = nextTodos;
  _renderProjectTodosList();
  const target = _projectTodoPendingFocus;
  if (target?.pid === pid && target.account === account &&
      currentView === 'project' && _projectDetailActiveTab === 'todo') {
    const found = _revealTodoCard(document.getElementById('project-todo-list'), pid, target.id);
    if (found || fresh) _projectTodoPendingFocus = null;
    if (!found && fresh) uiToast(t('todo.notification.unavailable'));
  }
}

// Disclosure preferences are presentation-only and never rewrite task records.
const _todoCollapsed = new Map();
function _todoBoardStatus(status) {
  return _PROJECT_TODO_STATUSES.includes(status) ? status : 'todo';
}

function _projectTodoContext() {
  return { pid: _projectDetailPid, tasks: _projectTodos, agents: _projectAvailableAgents(_projectDetailMeta),
    project: _projectDetailMeta?.project };
}

// To-dos a task still waits for in its own scope. A dependency missing from the
// loaded list counts as resolved, as it does for auto-advance; the main process
// re-checks before Process now starts anything.
function _todoOpenDependencies(task, context) {
  const deps = Array.isArray(task?.depends_on) ? task.depends_on : [];
  if (!deps.length) return [];
  const byId = new Map((context?.tasks || []).filter(Boolean).map((item) => [item.id, item]));
  return deps.map((id) => byId.get(id)).filter((dep) => dep && (dep.status || 'todo') !== 'done');
}

function _todoDependencyName(task) {
  const first = String(task?.content || '').split('\n').map((line) => line.trim()).find(Boolean) || '';
  return first.length > 24 ? `${first.slice(0, 24)}…` : first;
}

/** Today as the same local `YYYY-MM-DD` a due date is stored in. */
function _todoLocalToday() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** A due date for the eye: short month and day in the UI language, with the
 *  year only when it is not this year. Falls back to the stored text. */
function _todoDueLabel(dueAt) {
  const match = _TODO_DUE_DATE_RE.test(dueAt) ? dueAt.split('-').map(Number) : null;
  if (!match) return String(dueAt || '');
  const date = new Date(match[0], match[1] - 1, match[2]);
  try {
    const locale = typeof getLocaleMeta === 'function' && typeof getLang === 'function'
      ? getLocaleMeta(getLang()).intlLocale : undefined;
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) }).format(date);
  } catch (_) {
    return dueAt;
  }
}

function _todoContextHasScope(context) {
  return !!context && (context.global === true || !!context.pid);
}

// Capture immediately before a paint, so scrolling during an async reload is
// retained. Keep only the mounted board's positions; never carry them across
// accounts, projects or grouping modes. Browsers clamp after content shrinks.
function _captureTodoScroll(host) {
  const boards = new Map();
  for (const board of host.querySelectorAll?.('.todo-board') || []) {
    const columns = new Map();
    for (const body of board.querySelectorAll('.todo-column-body')) {
      columns.set(body.parentElement.dataset.status, [body.scrollTop, body.scrollLeft]);
    }
    boards.set(board.dataset.todoScrollKey, { top: board.scrollTop, left: board.scrollLeft, columns });
  }
  return { top: host.scrollTop, left: host.scrollLeft, boards };
}

function _restoreTodoScroll(host, snapshot) {
  let matched = false;
  for (const board of host.querySelectorAll?.('.todo-board') || []) {
    const previous = snapshot.boards.get(board.dataset.todoScrollKey);
    if (!previous) continue;
    matched = true;
    board.scrollTop = previous.top;
    board.scrollLeft = previous.left;
    for (const body of board.querySelectorAll('.todo-column-body')) {
      const position = previous.columns.get(body.parentElement.dataset.status);
      if (!position) continue;
      [body.scrollTop, body.scrollLeft] = position;
    }
  }
  if (matched) {
    host.scrollTop = snapshot.top;
    host.scrollLeft = snapshot.left;
  }
}

function _setTodoColumnCollapsed(body, collapsed) {
  const column = body.parentElement;
  body.hidden = collapsed;
  column.classList.toggle('is-collapsed', collapsed);
  column.querySelector('.todo-collapse').setAttribute('aria-expanded', String(!collapsed));
}

function _revealTodoCard(host, pid, id) {
  const row = Array.from(host?.querySelectorAll('.project-todo-item[data-tid]') || [])
    .find(el => el.dataset.tid === id && (el.dataset.pid || '') === pid);
  if (!row) return false;
  // Reveal the card temporarily if its column is normally collapsed.
  const body = row.closest('.todo-column-body');
  if (body?.hidden) _setTodoColumnCollapsed(body, false);
  row.classList.add('is-highlighted');
  row.scrollIntoView({ block: 'center' });
  setTimeout(() => row.classList.remove('is-highlighted'), 2500);
  return true;
}

function _renderTodoBoard(tasks, context, scope) {
  const board = document.createElement('div');
  board.className = 'todo-board';
  board.dataset.todoScrollKey = JSON.stringify([
    typeof currentUserId === 'string' ? currentUserId : '', scope,
  ]);
  for (const status of _PROJECT_TODO_STATUSES) {
    const items = tasks.filter((task) => task?.id && _todoBoardStatus(task.status) === status);
    const key = scope + ':' + status;
    const collapsed = _todoCollapsed.has(key) ? _todoCollapsed.get(key) : status === 'done';
    const column = document.createElement('section');
    // Both boards retain the horizontal status header when cards are folded.
    column.className = 'todo-column is-' + status + (collapsed ? ' is-collapsed' : '');
    column.dataset.status = status;
    const header = document.createElement('div');
    header.className = 'todo-column-head';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'todo-collapse';
    toggle.title = t('project.todo.status_' + status);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    const statusIcon = typeof uiIconHtml === 'function' ? uiIconHtml(_PROJECT_TODO_STATUS_ICONS[status], 'todo-status-icon') : '';
    toggle.innerHTML = statusIcon + '<span class="todo-collapse-label">'
      + escapeHtml(toggle.title) + '</span><span class="project-detail-tab-count">'
      + items.length + '</span>'
      + (typeof uiIconHtml === 'function' ? uiIconHtml('chevron-down', 'todo-disclosure-chevron') : '');
    const body = document.createElement('div');
    body.className = 'todo-column-body';
    body.hidden = collapsed;
    toggle.addEventListener('click', () => {
      const nextCollapsed = !body.hidden;
      _setTodoColumnCollapsed(body, nextCollapsed);
      _todoCollapsed.set(key, nextCollapsed);
    });
    header.appendChild(toggle);
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'project-todo-menu todo-lane-add';
    add.title = t('project.todo.add') + ' · ' + toggle.title;
    add.setAttribute('aria-label', add.title);
    add.innerHTML = typeof uiIconHtml === 'function' ? uiIconHtml('plus') : '+';
    add.addEventListener('click', () => {
      const createContext = context.resolve ? _globalTodoCreateContext() : context;
      _openProjectTodoEditor(null, createContext, status);
    });
    header.appendChild(add);
    for (const task of items) {
      const taskContext = context.resolve ? context.resolve(task) : context;
      body.appendChild(_renderTodoCard(task, taskContext));
    }
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'todo-column-empty muted';
      empty.textContent = t('project.todo.empty');
      body.appendChild(empty);
    }
    column.appendChild(header);
    column.appendChild(body);
    board.appendChild(column);
  }
  return board;
}

function _setTodoLoadError(failed) {
  const error = document.getElementById('project-todo-error');
  if (error) error.hidden = !failed;
}

function _renderProjectTodosList() {
  let tasks = _projectTodos || [];
  const countEl = document.getElementById('project-todo-count');
  if (countEl) countEl.textContent = String(tasks.length);
  const listEl = document.getElementById('project-todo-list');
  if (!listEl) return;
  const scroll = _captureTodoScroll(listEl);
  _closeTodoAssignPicker(listEl);
  listEl.innerHTML = '';
  listEl.style.display = '';
  const context = _projectTodoContext();
  // The board always renders its four columns; each column carries its own
  // empty hint, so there is no list-level empty element.
  listEl.appendChild(_renderTodoBoard(tasks, context, 'project:' + _projectDetailPid));
  _restoreTodoScroll(listEl, scroll);
}

function _renderTodoCard(task, context) {
  const status = task.status || 'todo';
  const row = document.createElement('div');
  row.className = 'project-todo-item' + (status === 'done' ? ' is-done' : '');
  row.dataset.tid = task.id;
  row.dataset.status = status;
  const top = document.createElement('div');
  top.className = 'todo-card-top';
  row.appendChild(top);

  // Keep the same status chip on project and account boards.
  const statusSel = document.createElement('button');
  statusSel.type = 'button';
  statusSel.className = 'btn btn-sm project-todo-status-select is-' + status;
  statusSel.dataset.action = 'todo-status';
  statusSel.dataset.status = status;
  statusSel.title = t('todo.status') + ' · ' + t('project.todo.status_' + status);
  statusSel.setAttribute('aria-label', statusSel.title);
  statusSel.setAttribute('aria-haspopup', 'menu');
  statusSel.innerHTML = `<span class="project-todo-status-label">${escapeHtml(t('todo.status'))}</span>`
    + (typeof uiIconHtml === 'function' ? uiIconHtml('chevron-down', 'project-todo-status-caret') : '');
  top.appendChild(statusSel);
  const content = document.createElement('button');
  content.type = 'button';
  content.dataset.action = 'todo-toggle-content';
  content.className = 'project-todo-title';
  const parts = _todoReadingParts(task.content);
  content.textContent = parts.title;
  content.setAttribute('aria-haspopup', 'dialog');
  row.appendChild(content);
  if (parts.description) {
    const summary = document.createElement('p');
    summary.className = 'todo-card-summary';
    summary.textContent = _todoPlainPreview(parts.description);
    row.appendChild(summary);
  }
  if (task.note_kind === 'result' && typeof task.note === 'string' && task.note.trim()) {
    const result = document.createElement('div');
    result.className = 'project-todo-result';
    const label = document.createElement('div');
    label.className = 'project-todo-result-label';
    label.textContent = t('project.todo.result_note');
    const text = document.createElement('p');
    text.textContent = task.note;
    result.appendChild(label);
    result.appendChild(text);
    row.appendChild(result);
  }
  const menuBtn = document.createElement('button');
  menuBtn.type = 'button';
  menuBtn.className = 'project-todo-menu';
  menuBtn.dataset.action = 'todo-menu';
  menuBtn.setAttribute('data-action-tooltip', '');
  menuBtn.setAttribute('data-i18n-aria-label', 'project.todo.more');
  menuBtn.setAttribute('aria-label', t('project.todo.more'));
  menuBtn.setAttribute('aria-haspopup', 'menu');
  menuBtn.innerHTML = typeof uiIconHtml === 'function'
    ? uiIconHtml('more-horizontal', 'project-todo-menu-icon')
    : '…';
  top.appendChild(menuBtn);
  row.dataset.pid = context.pid || '';
  row.dataset.todoScope = context.global ? 'global' : 'project';
  const metaRow = document.createElement('div');
  metaRow.className = 'todo-card-meta';
  const appendMeta = (element) => metaRow.appendChild(element);
  const actions = document.createElement('div');
  actions.className = 'todo-card-actions';
  if (context.showProject && context.project) {
    const project = document.createElement(context.pid ? 'button' : 'span');
    if (context.pid) {
      project.type = 'button';
      project.dataset.action = 'todo-project';
    }
    project.className = 'todo-card-project';
    const projectIcon = typeof uiIconHtml === 'function'
      ? uiIconHtml(typeof projectIconName === 'function' ? projectIconName(context.project) : 'folder', 'todo-card-project-icon')
      : '';
    project.innerHTML = projectIcon
      + `<span class="todo-card-project-name">${escapeHtml(context.project.name)}</span>`;
    project.title = context.project.name;
    row.appendChild(project);
  }

  // Attachment indicator: a paperclip + localized count label when the task carries files (they
  // get copied into the conversation the task starts, like a chat attachment).
  const attachCount = Array.isArray(task.attachments) ? task.attachments.length : 0;
  if (attachCount > 0) {
    const att = document.createElement('button');
    att.type = 'button';
    att.dataset.action = 'todo-attachments';
    att.className = 'project-todo-attach-badge';
    att.title = t('project.todo.attach_count', { n: attachCount });
    att.setAttribute('aria-label', att.title);
    att.innerHTML = (typeof uiIconHtml === 'function' ? uiIconHtml('paperclip', 'project-todo-attach-badge-icon') : '')
      + `<span>${escapeHtml(t('conversation_info.tab_attachments'))} ${attachCount}</span>`;
    actions.appendChild(att);
  }

  // Dates precede the task text; completed work never shows an overdue warning.
  if (typeof task.due_at === 'string' && _TODO_DUE_DATE_RE.test(task.due_at)) {
    const overdue = status !== 'done' && task.due_at < _todoLocalToday();
    const due = document.createElement('span');
    due.className = 'project-todo-due' + (overdue ? ' is-overdue' : '')
      + (status !== 'done' && task.due_at === _todoLocalToday() ? ' is-today' : '');
    due.textContent = t(overdue ? 'project.todo.due_overdue' : 'project.todo.due_on', { date: _todoDueLabel(task.due_at) });
    due.title = due.textContent;
    if (typeof uiIconHtml === 'function') {
      due.innerHTML = uiIconHtml('calendar', 'project-todo-due-icon') + `<span>${escapeHtml(due.textContent)}</span>`;
    }
    if (window.TodoDue) due.appendChild(window.TodoDue.createDot(task));
    top.appendChild(due);
  }

  // Dependencies: an open to-do names the to-dos it still waits for. Auto-advance
  // and Process now start it only after they are done (requester, 2026-11-30).
  const waiting = status === 'done' ? [] : _todoOpenDependencies(task, context);
  if (waiting.length) {
    const names = waiting.map(_todoDependencyName);
    const wait = document.createElement('span');
    wait.className = 'project-todo-waiting';
    wait.textContent = t('project.todo.waiting_on', {
      items: names.slice(0, 2).join(' · ') + (names.length > 2 ? ` +${names.length - 2}` : ''),
    });
    wait.title = t('project.todo.waiting_on', { items: names.join(' · ') });
    appendMeta(wait);
  }

  // Open the latest successfully dispatched execution on every todo board.
  const conversationId = typeof task.origin_cid === 'string' ? task.origin_cid.trim() : '';
  if (conversationId) {
    const conversation = document.createElement('button');
    conversation.type = 'button';
    conversation.className = 'project-todo-conversation';
    conversation.dataset.action = 'todo-conversation';
    conversation.title = t('project.todo.open_conversation');
    conversation.setAttribute('aria-label', conversation.title);
    conversation.innerHTML = (typeof uiIconHtml === 'function'
      ? uiIconHtml('message-square', 'project-todo-conversation-icon')
      : '') + `<span>${escapeHtml(t('project.todo.conversation'))}</span>`;
    actions.appendChild(conversation);
  } else if (_todoCanRun(task)) {
    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'project-todo-conversation project-todo-run';
    run.dataset.action = 'todo-run';
    run.title = t('project.todo.run');
    run.setAttribute('aria-label', run.title);
    run.innerHTML = (typeof uiIconHtml === 'function' ? uiIconHtml('play', 'project-todo-conversation-icon') : '')
      + `<span>${escapeHtml(run.title)}</span>`;
    actions.appendChild(run);
  }

  // Assignment chip: (re)assign the task to one of the project's bound agents
  // or clear it. Global tasks use the account registry. Both assigned and
  // unassigned Agents show an icon and label. The picker writes through projects.tasks.update
  // (owner_agent + owner_agent_id), the same fields the agent/LLM path uses.
  {
    const assignee = document.createElement('div');
    assignee.className = 'project-todo-assignee';
    const assign = document.createElement('button');
    assign.type = 'button';
    assign.className = 'btn btn-sm project-todo-assign';
    assign.dataset.action = 'todo-assign';
    assign.setAttribute('aria-haspopup', 'listbox');
    assign.setAttribute('aria-expanded', 'false');
    let clear = null;
    if (task.owner_agent_id || task.owner_agent) {
      const ownerAgent = _findProjectAgent(task.owner_agent_id, task.owner_agent, context.agents);
      const label = (ownerAgent && ownerAgent.name) || task.owner_agent || task.owner_agent_id || '';
      const avatarHtml = typeof uiIconHtml === 'function'
        ? `<span class="project-todo-agent-icon">${uiIconHtml('users', 'project-todo-assign-icon')}</span>` : '';
      assign.innerHTML = `${avatarHtml}<span class="project-todo-assign-name">${escapeHtml(label)}</span>`;
      assign.title = t('project.todo.assigned_to', { name: label });
      assignee.classList.add('is-assigned');
      clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'project-todo-assign-clear';
      clear.dataset.action = 'todo-unassign';
      clear.dataset.actionTooltip = '';
      clear.setAttribute('aria-label', t('project.todo.assign_none'));
      clear.innerHTML = typeof uiIconHtml === 'function'
        ? uiIconHtml('x', 'project-todo-assign-clear-icon')
        : '×';
    } else {
      assign.classList.add('is-empty');
      const emptyIcon = typeof uiIconHtml === 'function'
        ? `<span class="project-todo-agent-icon">${uiIconHtml('users', 'project-todo-assign-icon')}</span>`
        : '+';
      assign.innerHTML = emptyIcon
        + `<span class="project-todo-assign-name">${escapeHtml(t('todo.unassigned'))}</span>`;
      assign.title = t('project.todo.assign');
    }
    assign.setAttribute('aria-label', assign.title);
    assignee.appendChild(assign);
    if (clear) assignee.appendChild(clear);
    appendMeta(assignee);
  }

  const createdDay = typeof _todoCardDateLabel === 'function' ? _todoCardDateLabel(task.created_at) : '';
  if (createdDay) {
    const created = document.createElement('span');
    created.className = 'todo-card-created';
    created.textContent = t('project.todo.created_on', { date: createdDay });
    created.title = created.textContent;
    appendMeta(created);
  }
  row.appendChild(metaRow);
  row.appendChild(actions);

  return row;
}

// Content remains a single persisted field. Splitting its first line is display
// only: the complete original Markdown is always shown and edited unchanged.
function _todoReadingParts(content) {
  const text = String(content || '').trim();
  const newline = text.indexOf('\n');
  const first = newline < 0 ? text : text.slice(0, newline);
  return {
    title: first.replace(/^#{1,6}\s+/, '').replace(/\*\*|__/g, ''),
    description: newline < 0 ? '' : text.slice(newline + 1).trim(),
  };
}

function _todoPlainPreview(content) {
  // A bounded preview avoids parsing every long document on each board paint.
  const text = String(content || '').slice(0, 1200);
  if (typeof renderMarkdown !== 'function') return text;
  const preview = document.createElement('template');
  preview.innerHTML = _todoMarkdown(text);
  for (const node of preview.content.querySelectorAll('p,li,h1,h2,h3,h4,pre,tr')) node.appendChild(document.createTextNode(' '));
  return preview.content.textContent.replace(/\s+/g, ' ').trim();
}

function _todoMarkdown(content) {
  // To-do content was previously literal text. Preserve tag-shaped literals
  // instead of silently dropping them as unknown HTML. Code and standard
  // angle-bracket URL/email autolinks retain the shared Markdown behavior.
  const escaped = _splitMarkdownProseCode(String(content || '')).map(segment =>
    segment.kind === 'code' ? segment.text
      : segment.text.replace(/<(?=\/?[A-Za-z][\w:-]*(?:\s[^<>]*?)?\/?>)/g, '&lt;')
        // Dotted filenames in prose are parsed as tags, while ](<...>) is a Markdown link destination.
        .replace(/(?<!\]\()<(?=[A-Za-z][\w-]*\.[\w.-]+>)/g, '&lt;')).join('');
  return renderMarkdown(escaped);
}

let _todoDetail = null;

function _closeTodoDetail(restoreFocus = true) {
  const state = _todoDetail;
  if (!state) return;
  _todoDetail = null;
  state.observer.disconnect();
  document.removeEventListener('keydown', state.keydown, true);
  window.removeEventListener('i18n-change', state.repaint);
  state.host.closest('.panel')?.removeAttribute('inert');
  _closeTodoAssignPicker();
  state.overlay.remove();
  _restoreTodoScroll(state.host, state.scroll);
  if (restoreFocus) {
    const row = Array.from(state.host.querySelectorAll('.project-todo-item'))
      .find(el => el.dataset.tid === state.tid && (el.dataset.pid || '') === state.pid);
    row?.querySelector('.project-todo-title')?.focus({ preventScroll: true });
  }
}

function _openTodoDetail(tid, context, host, resolveContext) {
  _closeTodoDetail(false);
  const overlay = document.createElement('div');
  overlay.id = 'todo-detail-overlay';
  overlay.className = 'modal-overlay todo-detail-overlay open';
  overlay.innerHTML = '<section class="todo-detail-panel" role="dialog" aria-modal="true" aria-labelledby="todo-detail-title"></section>';
  document.querySelector('.main-content').appendChild(overlay);
  const state = {
    overlay, host, tid, pid: context.pid || '', resolveContext,
    account: currentUserId, scroll: _captureTodoScroll(host), signature: '',
  };
  _todoDetail = state;
  host.closest('.panel')?.setAttribute('inert', '');
  state.repaint = () => _paintTodoDetail();
  state.keydown = (event) => {
    if (event.isComposing || event.keyCode === 229 || !_uiIsTopDialogOverlay(overlay)) return;
    if (Array.from(document.querySelectorAll('.modal-overlay.open'))
      .some(element => element !== overlay && element.getClientRects().length)) return;
    // Shared menus own their first Escape and keyboard navigation, even
    // when the AiSelect popover is portaled outside the reading dialog.
    if (document.querySelector('.context-menu, .ai-select-popover:not([hidden])')) return;
    if (_uiTrapDialogTab(overlay, event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      _closeTodoDetail();
    }
  };
  document.addEventListener('keydown', state.keydown, true);
  window.addEventListener('i18n-change', state.repaint);
  state.observer = new MutationObserver(() => {
    const panel = host.closest('.panel');
    if (state.account !== currentUserId || !host.isConnected || panel?.style.display === 'none'
        || (panel && !panel.classList.contains('active'))) {
      _closeTodoDetail(false);
    } else _paintTodoDetail();
  });
  state.observer.observe(host, { childList: true });
  const panel = host.closest('.panel');
  if (panel) state.observer.observe(panel, { attributes: true, attributeFilter: ['class', 'style'] });
  overlay.addEventListener('click', event => {
    if (event.target === overlay) _closeTodoDetail();
  });
  _paintTodoDetail();
  overlay.querySelector('[data-detail-action="close"]')?.focus();
}

function _paintTodoDetail() {
  const state = _todoDetail;
  if (!state) return;
  const context = state.resolveContext(state.pid);
  const task = context?.tasks?.find(item => item.id === state.tid);
  if (!task || state.account !== currentUserId) { _closeTodoDetail(false); return; }
  const signature = JSON.stringify([task, context.members, context.agents, t('todo.detail')]);
  if (signature === state.signature) return;
  state.signature = signature;
  const panel = state.overlay.querySelector('.todo-detail-panel');
  const scrollTop = state.resetReading ? 0 : panel.querySelector('.todo-detail-scroll')?.scrollTop || 0;
  const recordsOpen = state.resetReading ? [] : Array.from(panel.querySelectorAll('details')).map(el => el.open);
  state.resetReading = false;
  const focusAction = panel.contains(document.activeElement) ? document.activeElement?.dataset?.action : '';
  const focusDetailAction = panel.contains(document.activeElement) ? document.activeElement?.dataset?.detailAction : '';
  panel.innerHTML = '<header class="todo-detail-nav"><span></span><div class="todo-detail-nav-actions"></div></header>'
    + '<div class="todo-detail-scroll"><article class="todo-detail-reading"><h1 id="todo-detail-title"></h1>'
    + '<div class="todo-detail-meta"></div><h2 class="todo-detail-section-title"></h2>'
    + '<div class="todo-detail-description markdown-body"></div><section class="todo-detail-records"></section>'
    + '</article></div><footer class="todo-detail-footer"></footer>';
  const nav = panel.querySelector('.todo-detail-nav-actions');
  const button = (action, label, icon) => {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'btn btn-sm';
    node.dataset.detailAction = action;
    node.title = label;
    node.setAttribute('aria-label', label);
    node.innerHTML = icon ? uiIconHtml(icon) : escapeHtml(label);
    return node;
  };
  const rows = Array.from(state.host.querySelectorAll('.todo-board:not([hidden]) .project-todo-item'));
  const index = rows.findIndex(row => row.dataset.tid === state.tid && (row.dataset.pid || '') === state.pid);
  panel.querySelector('.todo-detail-nav > span').textContent = t('todo.detail')
    + (index >= 0 ? ` · ${index + 1} / ${rows.length}` : '');
  for (const [action, delta, icon] of [['previous', -1, 'chevron-down'], ['next', 1, 'chevron-down']]) {
    const control = button(action, t('todo.' + action), icon);
    const next = index >= 0 ? rows[index + delta] : null;
    control.disabled = !next;
    control.onclick = () => {
      if (!next) return;
      state.tid = next.dataset.tid;
      state.pid = next.dataset.pid || '';
      state.signature = '';
      state.resetReading = true;
      _paintTodoDetail();
      panel.querySelector('.todo-detail-scroll').scrollTop = 0;
      panel.querySelector(`[data-detail-action="${action}"]`)?.focus();
    };
    nav.appendChild(control);
  }
  const edit = button('edit', t('project.todo.edit'));
  edit.onclick = () => _openProjectTodoEditor(task, context);
  nav.appendChild(edit);
  const close = button('close', t('common.close'), 'x');
  close.onclick = () => _closeTodoDetail();
  nav.appendChild(close);
  panel.querySelector('#todo-detail-title').textContent = _todoReadingParts(task.content).title;
  const meta = panel.querySelector('.todo-detail-meta');
  // Reuse the actual board controls and its action dispatcher, not a second
  // implementation of assignment, conflict, attachment or execution permissions.
  const controls = _renderTodoCard(task, context);
  const status = controls.querySelector('[data-action="todo-status"]');
  status.querySelector('.project-todo-status-label').textContent = t('project.todo.status_' + (task.status || 'todo'));
  meta.appendChild(status);
  const date = controls.querySelector('.project-todo-due');
  if (date) meta.appendChild(date);
  const assignment = controls.querySelector('.todo-card-meta');
  meta.appendChild(assignment);
  const project = controls.querySelector('.todo-card-project');
  if (project) meta.appendChild(project);
  const attachments = controls.querySelector('[data-action="todo-attachments"]');
  if (attachments) meta.appendChild(attachments);
  panel.querySelector('.todo-detail-section-title').textContent = t('todo.description');
  const description = _todoReadingParts(task.content).description;
  panel.querySelector('.todo-detail-section-title').hidden = !description;
  panel.querySelector('.todo-detail-description').innerHTML = _todoMarkdown(description);
  const records = panel.querySelector('.todo-detail-records');
  const heading = document.createElement('h2');
  heading.className = 'todo-detail-section-title';
  heading.textContent = t('todo.records');
  records.appendChild(heading);
  const notes = [];
  if (typeof task.note === 'string' && task.note.trim()) notes.push([
    t(task.note_kind === 'blocker' ? 'project.todo.status_blocked' : 'project.todo.result_note'), task.note,
  ]);
  for (const [index, [label, note]] of notes.entries()) {
    const record = document.createElement('details');
    record.className = 'todo-detail-record';
    record.open = recordsOpen[index] ?? index === 0;
    const summary = document.createElement('summary');
    summary.textContent = label;
    const body = document.createElement('div');
    body.className = 'markdown-body';
    body.innerHTML = _todoMarkdown(note);
    record.append(summary, body);
    records.appendChild(record);
  }
  if (!notes.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = t('todo.records_empty');
    records.appendChild(empty);
  }
  const footer = panel.querySelector('.todo-detail-footer');
  footer.appendChild(controls.querySelector('.todo-card-actions'));
  // A dispatched task may still be processable; keep both existing actions.
  if (_todoCanRun(task) && !footer.querySelector('[data-action="todo-run"]')) {
    const run = button('run', t('project.todo.run'));
    run.dataset.action = 'todo-run';
    footer.querySelector('.todo-card-actions').appendChild(run);
  }
  const conflict = controls.querySelector('.todo-card-conflict-footer');
  if (conflict) footer.prepend(conflict);
  panel.dataset.tid = state.tid;
  panel.dataset.pid = state.pid;
  _bindTodoListActions(panel, state.resolveContext);
  for (const table of panel.querySelectorAll('.markdown-body table')) {
    if (table.parentElement.classList.contains('todo-detail-table')) continue;
    const wrap = document.createElement('div');
    wrap.className = 'todo-detail-table';
    wrap.tabIndex = 0;
    table.replaceWith(wrap);
    wrap.appendChild(table);
  }
  panel.querySelector('.todo-detail-scroll').scrollTop = scrollTop;
  if (focusAction) panel.querySelector(`[data-action="${focusAction}"]`)?.focus({ preventScroll: true });
  if (focusDetailAction) panel.querySelector(`[data-detail-action="${focusDetailAction}"]`)?.focus({ preventScroll: true });
}

function _updateProjectTodoEditor() {
  const input = document.getElementById('project-todo-input');
  const counter = document.getElementById('project-todo-counter');
  const save = document.getElementById('project-todo-save');
  if (!input) return;
  if (counter) counter.textContent = `${input.value.length}/${input.maxLength}`;
  const busy = _projectTodoMutating || _todoEditorAttachments.some((a) => a.status === 'uploading');
  if (save) save.disabled = busy || !input.value.trim() || input.value.length > input.maxLength;
  const cancel = document.getElementById('project-todo-cancel');
  if (cancel) cancel.disabled = busy;
  const project = document.getElementById('project-todo-project');
  const projectTrigger = project?.querySelector?.('.ai-select-trigger');
  const projectDisabled = project?.dataset?.locked === '1' || _todoEditorAttachments.length > 0;
  if (projectTrigger) {
    projectTrigger.disabled = projectDisabled;
    project?.classList?.toggle('is-disabled', projectDisabled);
    if (projectDisabled) _todoEditorProjectSelect?.close?.();
  }
  const agentTrigger = document.getElementById('project-todo-agent')?.querySelector?.('.ai-select-trigger');
  if (agentTrigger) {
    agentTrigger.disabled = busy || _todoEditorAgentLoading;
    if (agentTrigger.disabled) _todoEditorAgentSelect?.close?.();
  }
}

function _ensureTodoEditorSelects() {
  if (typeof _aiSelectMount !== 'function') return;
  const project = document.getElementById('project-todo-project');
  if (project && !_todoEditorProjectSelect) {
    _todoEditorProjectSelect = _aiSelectMount(project, {
      options: [],
      value: '',
      onChange: (value) => {
        if (_todoEditorPid === null || _todoEditorTid || _todoEditorAttachments.length || _projectTodoMutating) return;
        if (value !== _todoEditorPid) _todoEditorCreateId = null;
        _todoEditorPid = value;
        _todoEditorOwnerChanged = false;
        void _loadTodoEditorAgents();
      },
    });
  }
  const status = document.getElementById('project-todo-status');
  if (status && !_todoEditorStatusSelect) {
    _todoEditorStatusSelect = _aiSelectMount(status, { options: [], value: 'todo' });
  }
  const agent = document.getElementById('project-todo-agent');
  if (agent && !_todoEditorAgentSelect) {
    _todoEditorAgentSelect = _aiSelectMount(agent, {
      options: [], value: '', ariaLabel: t('project.todo.assign'),
      search: _TODO_AGENT_SEARCH, showCheck: true,
      onChange: () => { _todoEditorOwnerChanged = true; },
    });
  }
  const duePicker = document.getElementById('project-todo-due-picker');
  if (duePicker && !_todoEditorDuePicker && typeof _autoDatePickerMount === 'function') {
    _todoEditorDuePicker = _autoDatePickerMount(duePicker, {
      labelKey: 'project.todo.due_label', portalRoot: duePicker.closest('.ui-dialog-overlay'),
    });
  }
}

async function _loadTodoEditorAgents(task) {
  if (!_todoEditorAgentSelect) return;
  const seq = ++_todoEditorAgentLoadSeq;
  const generation = _todoEditorGeneration;
  const pid = _todoEditorPid;
  _todoEditorAgents = [];
  _todoEditorAgentLoading = true;
  _todoEditorAgentSelect.close();
  const unassigned = { value: '', label: t('todo.unassigned') };
  // Keep historical owners visible without re-saving them on title-only edits.
  const ownerValue = task?.owner_agent_id || task?.owner_agent || '';
  const historicalOwner = ownerValue ? {
    value: ownerValue, label: task.owner_agent || ownerValue, avatar: { seed: ownerValue }, displayOnly: true,
  } : null;
  _todoEditorAgentSelect.setOptions(historicalOwner ? [unassigned, historicalOwner] : [unassigned], { value: ownerValue });
  _updateProjectTodoEditor();
  try {
    const res = await window.orkas.invoke(pid ? 'projects.bindings.list' : 'agents.list',
      pid ? { projectId: pid, localOnly: true } : { summary: true });
    if (seq !== _todoEditorAgentLoadSeq || generation !== _todoEditorGeneration || pid !== _todoEditorPid) return;
    // Project owners: the added Agents plus every built-in.
    const agents = pid ? (Array.isArray(res?.availableAgents) ? res.availableAgents : res?.agentDetails) : res?.agents;
    if (res?.ok === false || !Array.isArray(agents)) throw new Error('load_failed');
    _todoEditorAgents = _todoAssignableAgents(agents.filter((a) => a?.agent_id && (pid || a.enabled !== false)));
    const owner = _findProjectAgent(task?.owner_agent_id, task?.owner_agent, _todoEditorAgents);
    const value = owner?.agent_id || ownerValue;
    const next = [{ value: '', label: t('todo.unassigned') }, ..._todoAgentOptions(_todoEditorAgents)];
    if (historicalOwner && !next.some((option) => option.value === value)) next.push(historicalOwner);
    _todoEditorAgentSelect.setOptions(next, { value });
  } catch {
    if (seq === _todoEditorAgentLoadSeq && generation === _todoEditorGeneration) {
      if (typeof uiAlert === 'function') uiAlert(t('project.todo.failed'));
    }
  } finally {
    if (seq === _todoEditorAgentLoadSeq && generation === _todoEditorGeneration) {
      _todoEditorAgentLoading = false;
      _updateProjectTodoEditor();
    }
  }
}

// Render the editor's attachment chips, reusing the composer's chip markup +
// file-icon helper so the look matches the main chat composer exactly.
function _renderTodoEditorAttachments() {
  const wrap = document.getElementById('project-todo-attachments');
  if (!wrap) return;
  const items = Array.isArray(_todoEditorAttachments) ? _todoEditorAttachments : [];
  if (!items.length) { wrap.innerHTML = ''; wrap.hidden = true; return; }
  wrap.hidden = false;
  wrap.innerHTML = items.map((a, idx) => {
    const displayName = (a && (a.displayName || a.name)) || '';
    const kind = (a && a.kind) || _todoAttachKind(displayName);
    const icon = (typeof _chatFileIconHtml === 'function') ? _chatFileIconHtml(displayName, kind) : '';
    const busy = a && a.status === 'uploading';
    const label = escapeHtml(displayName);
    const spinner = busy ? `<span class="chat-attach-spinner" aria-label="${escapeHtml(t('chat.attach_uploading'))}"></span>` : '';
    const removeBtn = busy ? '' : `<button data-action-tooltip type="button" class="chat-attach-remove" data-idx="${idx}" title="" aria-label="${escapeHtml(t('chat.attach_remove_title'))}">×</button>`;
    return `<div class="chat-attach-chip${busy ? ' is-uploading' : ''}"${busy ? '' : ' role="button" tabindex="0"'} data-idx="${idx}" data-name="${escapeHtml((a && a.name) || '')}" title="${label}">`
      + `<span class="chat-attach-icon">${icon}</span>`
      + `<span class="chat-attach-label">${label}</span>${spinner}${removeBtn}</div>`;
  }).join('');
  for (const chip of wrap.querySelectorAll('.chat-attach-chip:not(.is-uploading)')) {
    const preview = (event) => {
      if (event.target?.closest?.('.chat-attach-remove')) return;
      if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      const item = _todoEditorAttachments[Number(chip.dataset.idx)];
      if (item?.status === 'ready') void _previewTodoAttachment(_todoEditorPid, _todoEditorTid, item.name, chip,
        item.staged ? _todoEditorAttachmentDraftId : undefined);
    };
    chip.addEventListener('click', preview);
    chip.addEventListener('keydown', preview);
  }
  for (const rm of wrap.querySelectorAll('.chat-attach-remove')) {
    rm.addEventListener('click', (event) => {
      event.stopPropagation();
      const item = _todoEditorAttachments[Number(rm.dataset.idx)];
      if (item && item.name) _removeTodoEditorAttachment(item.name);
    });
  }
}

async function _previewTodoAttachment(pid, taskId, name, sourceElement, draftId) {
  if (pid === null || !taskId || !name || typeof openChatFileViewer !== 'function') return;
  try {
    const result = await window.orkas.invoke('projects.tasks.attachments.absPath', { projectId: pid, taskId, name,
      ...(draftId ? { draftId } : {}) });
    if (result?.error === 'loading') {
      if (typeof uiToast === 'function') uiToast(t('common.loading'));
      return;
    }
    if (!result?.ok || !result.path) throw new Error('attachment_unavailable');
    await openChatFileViewer(result.path, name, { projectId: pid || null, cid: null, readOnly: true, sourceElement });
  } catch (_) {
    _projectDetailLog.warn('todo attachment preview failed');
    if (typeof uiAlert === 'function') await uiAlert(t('chat.file_missing_toast', { name }));
  }
}

function _openTodoAttachments(event, task, context) {
  const names = Array.isArray(task?.attachments) ? task.attachments : [];
  if (!names.length) return;
  const source = event.target?.closest?.('[data-action="todo-attachments"]');
  if (names.length === 1) return _previewTodoAttachment(context.pid || '', task.id, names[0], source);
  if (typeof showContextMenu === 'function') showContextMenu(event, names.map((name) => ({
    label: name,
    onClick: () => _previewTodoAttachment(context.pid || '', task.id, name, source),
  })));
}

function _setTodoEditorAttachments(items) {
  _todoEditorAttachments = Array.isArray(items) ? items : [];
  _renderTodoEditorAttachments();
  _updateProjectTodoEditor();
}

// Read files, keep only composer-accepted types, upload each (base64) to the
// task's (possibly draft) attachment dir, showing an optimistic uploading chip.
async function _todoPickAndUploadFiles(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length || _todoEditorPid === null || _projectTodoMutating) return;
  const pid = _todoEditorPid;
  const generation = _todoEditorGeneration;
  const accept = _todoAttachAccept();
  const rejected = [];
  const pending = [];
  for (const file of files) {
    const ext = _todoAttachExtOf(file.name);
    if (accept.length && !accept.includes(ext)) { rejected.push(t('chat.attach_unsupported', { name: file.name || 'file' })); continue; }
    pending.push(file);
  }
  if (rejected.length && typeof uiAlert === 'function') await uiAlert(t('chat.attach_rejected_prefix', { list: rejected.join('\n') }));
  if (!pending.length || generation !== _todoEditorGeneration || _projectTodoMutating) return;

  const tid = _ensureTodoEditorTid();
  const draftId = _todoEditorTaskId ? (_todoEditorAttachmentDraftId ||= _genTodoTaskId()) : null;
  const placeholders = pending.map((file) => {
    const tempId = `todo-att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return { file, tempId, displayName: file.name, kind: _todoAttachKind(file.name) };
  });
  _setTodoEditorAttachments([
    ..._todoEditorAttachments,
    ...placeholders.map((p) => ({ tempId: p.tempId, name: p.displayName, displayName: p.displayName, kind: p.kind, bytes: p.file.size || 0, status: 'uploading' })),
  ]);

  await Promise.all(placeholders.map(async (p) => {
    let ok = false;
    let finalName = p.displayName;
    try {
      const dataBase64 = _arrayBufferToBase64(await p.file.arrayBuffer());
      const res = await window.orkas.invoke('projects.tasks.attachments.upload', {
        projectId: pid, taskId: tid, name: p.file.name, dataBase64,
        ...(draftId ? { draftId } : {}),
      });
      if (res && res.name) { ok = true; finalName = res.name; }
    } catch (err) {
      _projectDetailLog.warn('todo attachment upload failed', err);
    }
    if (generation !== _todoEditorGeneration) return;
    // Replace the placeholder by tempId: ready (with the server name) or drop it.
    const next = _todoEditorAttachments.slice();
    const idx = next.findIndex((it) => it && it.tempId === p.tempId);
    if (idx < 0) return;
    if (ok) {
      _todoEditorRemovedAttachments.delete(finalName);
      const item = { name: finalName, displayName: p.displayName, kind: _todoAttachKind(finalName), bytes: p.file.size || 0,
        status: 'ready', ...(draftId ? { staged: true } : {}) };
      const replaced = draftId ? next.findIndex(entry => entry.name === finalName && entry.status === 'ready') : -1;
      if (replaced >= 0) {
        next[replaced] = item;
        next.splice(idx, 1);
      } else next[idx] = item;
    } else next.splice(idx, 1);
    _setTodoEditorAttachments(next);
    _updateProjectTodoEditor();
  }));
}

async function _removeTodoEditorAttachment(name) {
  if (!name || _todoEditorPid === null || !_todoEditorTid || _projectTodoMutating) return;
  if (_todoEditorTaskId) {
    if (_todoEditorInitial.attachments.includes(name)) _todoEditorRemovedAttachments.add(name);
    _setTodoEditorAttachments(_todoEditorAttachments.filter((a) => !a || a.name !== name));
    return;
  }
  const generation = _todoEditorGeneration;
  try {
    const res = await window.orkas.invoke('projects.tasks.attachments.delete', {
      projectId: _todoEditorPid, taskId: _todoEditorTid, name,
    });
    if (!res?.ok) throw new Error('delete_failed');
  } catch (_) {
    _projectDetailLog.warn('todo attachment delete failed');
    if (generation === _todoEditorGeneration && typeof uiAlert === 'function') uiAlert(t('project.todo.failed'));
    return;
  }
  if (generation !== _todoEditorGeneration) return;
  _setTodoEditorAttachments(_todoEditorAttachments.filter((a) => !a || a.name !== name));
}

// The shared dialog doubles as the create and edit surface. A task
// argument switches it to edit mode (pre-filled content, Save updates that task);
// no argument is create mode. _todoEditorTaskId is the current edit target.
function _openProjectTodoEditor(task, context = _projectTodoContext(), status = 'todo') {
  const editor = document.getElementById('project-todo-add');
  const input = document.getElementById('project-todo-input');
  if (!editor || !input || !_todoContextHasScope(context) || _projectTodoMutating || _todoEditorAttachments.some((a) => a.status === 'uploading')) return;
  _closeProjectTodoEditor();
  _todoEditorGeneration += 1;
  _todoEditorPid = context.pid || '';
  _todoEditorReturnFocus = document.activeElement;
  _todoEditorTaskId = task && task.id ? task.id : null;
  _todoEditorInitial = task ? { content: String(task.content || '').trim(), status: task.status || 'todo',
    owner_agent: task.owner_agent, owner_agent_id: task.owner_agent_id,
    owner: task.owner_agent_id || task.owner_agent || '',
    due_at: task.due_at || '', attachments: task.attachments || [] } : null;
  // Existing chips use the saved task id. New bytes get a draft on first attach.
  _todoEditorTid = _todoEditorTaskId;
  _todoEditorSavedTid = false;
  _ensureTodoEditorSelects();
  _todoEditorOwnerChanged = false;
  void _loadTodoEditorAgents(task);
  input.value = _todoEditorTaskId && task ? (task.content || '') : '';
  const dueField = document.getElementById('project-todo-due-field');
  if (dueField) dueField.hidden = false;
  const dueInput = document.getElementById('project-todo-due');
  if (dueInput) dueInput.value = _todoEditorTaskId && task ? (task.due_at || '') : '';
  if (_todoEditorDuePicker?.setValue) _todoEditorDuePicker.setValue(dueInput?.value || '');
  const existing = (_todoEditorTaskId && task && Array.isArray(task.attachments)) ? task.attachments : [];
  _setTodoEditorAttachments(existing.map((name) => ({ name, displayName: name, kind: _todoAttachKind(name), status: 'ready' })));
  if (_todoEditorStatusSelect) {
    const current = task?.status || status;
    const statuses = [...new Set([..._PROJECT_TODO_STATUSES, current])];
    _todoEditorStatusSelect.setOptions(
      statuses.map((value) => ({ value, label: t('project.todo.status_' + value) })),
      { value: current },
    );
  }
  const projectInput = document.getElementById('project-todo-project');
  if (projectInput && _todoEditorProjectSelect) {
    const projects = context.projects || [context.project || { project_id: context.pid, name: _projectDetailMeta?.project?.name || '' }];
    const options = [{ project_id: '', name: t('todo.global') }];
    const seen = new Set(['']);
    for (const project of projects) {
      if (!project?.project_id || seen.has(project.project_id)) continue;
      seen.add(project.project_id);
      options.push(project);
    }
    _todoEditorProjectSelect.setOptions(
      options.map((project) => ({
        value: project.project_id,
        label: project.name,
        iconName: project.project_id
          ? (typeof projectIconName === 'function' ? projectIconName(project) : 'folder') : '',
      })),
      { value: context.pid || '' },
    );
    projectInput.dataset.locked = (!context.projects || !!task?.id) ? '1' : '0';
  }
  const heading = document.getElementById('project-todo-editor-title');
  if (heading) {
    heading.dataset.i18n = task?.id ? 'project.todo.edit' : 'project.todo.add';
    heading.textContent = t(heading.dataset.i18n);
  }
  const overlay = document.getElementById('todo-editor-modal');
  overlay?.classList.add('open');
  if (overlay && typeof _uiKeepDialogFocus === 'function') _todoEditorReleaseFocus = _uiKeepDialogFocus(overlay, input);
  editor.hidden = false;
  _updateProjectTodoEditor();
  setTimeout(() => {
    input.focus();
    // Edit: select the whole content for quick replace. Create: caret at end.
    if (_todoEditorTaskId) input.setSelectionRange(0, input.value.length);
    else { const end = input.value.length; input.setSelectionRange(end, end); }
  }, 0);
}

function _closeProjectTodoEditor() {
  if (_projectTodoMutating || _todoEditorAttachments.some((a) => a.status === 'uploading')) return;
  _todoEditorGeneration += 1;
  document.getElementById('todo-editor-modal')?.classList.remove('open');
  _todoEditorAgentSelect?.close?.();
  _todoEditorDuePicker?.close?.();
  _todoEditorAgentLoading = false;
  document.getElementById('project-todo-composer')?.classList.remove('drag-over');
  _todoEditorReleaseFocus?.();
  _todoEditorReleaseFocus = null;
  if (_todoEditorTid && _todoEditorPid !== null
      && (_todoEditorAttachmentDraftId || (!_todoEditorSavedTid && !_todoEditorTaskId))) {
    window.orkas.invoke('projects.tasks.attachments.discardDraft', { projectId: _todoEditorPid, taskId: _todoEditorTid,
      ...(_todoEditorAttachmentDraftId ? { draftId: _todoEditorAttachmentDraftId } : {}) })
      .catch((err) => _projectDetailLog.warn('todo draft discard failed', err));
  }
  _todoEditorPid = null;
  _todoEditorReturnFocus?.focus?.();
  if (_todoDetail && !_todoEditorReturnFocus?.isConnected) {
    _todoDetail.overlay.querySelector('[data-detail-action="edit"]')?.focus();
  }
  _todoEditorReturnFocus = null;
  _todoEditorTaskId = null;
  _todoEditorInitial = null;
  _todoEditorTid = null;
  _todoEditorAttachmentDraftId = null;
  _todoEditorCreateId = null;
  _todoEditorSavedTid = false;
  _todoEditorRemovedAttachments.clear();
  _setTodoEditorAttachments([]);
  const editor = document.getElementById('project-todo-add');
  const input = document.getElementById('project-todo-input');
  if (input) input.value = '';
  if (editor) editor.hidden = true;
  _updateProjectTodoEditor();
  if (typeof _applyPendingTodoGrouping === 'function') _applyPendingTodoGrouping();
}

async function _todoMutate(fn, pid = _projectDetailPid) {
  if (pid === null || pid === undefined || _projectTodoMutating) {
    return { ok: false, failure: { error_code: 'mutation_blocked', error_type: 'state' } };
  }
  _projectTodoMutating = true;
  _updateProjectTodoEditor();
  // Invalidate any list request that started before this mutation. Otherwise
  // its stale payload can repaint a task immediately after a successful delete.
  _projectTodoLoadSeq += 1;
  if (typeof _invalidateGlobalTodoLoad === 'function') _invalidateGlobalTodoLoad();
  let ok = false;
  let failure = null;
  let conflict = null;
  try {
    const res = await fn();
    if (res && res.ok === false) {
      failure = _projectDetailFailure(res, 'mutation_failed');
      if (res.error === 'task_edit_conflict' && res.latest) conflict = res;
    } else {
      ok = true;
    }
  } catch (err) {
    failure = _projectDetailFailure(err, 'mutation_exception');
    _projectDetailLog.warn('project todo mutate failed', err);
  }
  if (!ok && !conflict && typeof uiAlert === 'function') uiAlert(t('project.todo.failed'));
  try {
    if (pid && pid === _projectDetailPid) await _loadProjectTodos(pid);
    if (typeof _refreshGlobalTodos === 'function') void _refreshGlobalTodos(pid).catch(() => {});
  } finally {
    _projectTodoMutating = false;
    _updateProjectTodoEditor();
    if (typeof _applyPendingTodoGrouping === 'function') _applyPendingTodoGrouping();
  }
  return { ok, failure, conflict };
}

async function _reviewTodoEditorConflict(conflict, generation) {
  if (generation !== _todoEditorGeneration || !_todoEditorInitial) return;
  const { latest, ownerName } = conflict;
  const values = [];
  if (latest.content !== undefined) values.push(latest.content);
  if (latest.status !== undefined) values.push(t('project.todo.status_' + latest.status));
  if (latest.due_at !== undefined) values.push(latest.due_at || '—');
  if (latest.owner !== undefined) values.push(ownerName || t('todo.unassigned'));
  const accepted = await uiConfirm({
    message: [t('project.todo.edit_conflict'), ...values].join('\n\n'),
    okLabel: t('project.todo.edit_conflict_reviewed'),
  });
  // Review only the values that were shown. A later edit still conflicts.
  if (accepted && generation === _todoEditorGeneration && _todoEditorInitial) {
    Object.assign(_todoEditorInitial, latest);
  }
}

async function _saveProjectTodoEditor() {
  const input = document.getElementById('project-todo-input');
  const content = String(input?.value || '').trim();
  if (!content || _todoEditorPid === null || _projectTodoMutating || _todoEditorAttachments.some((a) => a.status === 'uploading')) return;
  const pid = _todoEditorPid;
  const generation = _todoEditorGeneration;
  const status = _todoEditorStatusSelect?.getValue?.() || 'todo';
  const taskId = _todoEditorTaskId;
  const agentId = _todoEditorAgentSelect?.getValue?.() || '';
  const agent = _todoEditorAgents.find((a) => a.agent_id === agentId)
    || (agentId && agentId === (_todoEditorInitial?.owner_agent_id || _todoEditorInitial?.owner_agent)
      ? { agent_id: _todoEditorInitial.owner_agent_id, name: _todoEditorInitial.owner_agent } : null);
  const owner = (!taskId && agent) || (taskId && _todoEditorOwnerChanged && agentId !== _todoEditorInitial.owner)
    ? { owner_agent: agent?.name || '', owner_agent_id: agent?.agent_id || '' } : {};
  // The due date is a local calendar day; a malformed one is corrected here
  // rather than refused by the host after the content was already saved.
  const dueValue = String(document.getElementById('project-todo-due')?.value || '').trim();
  if (dueValue && !_autoLocalDateParts(dueValue)) {
    if (typeof uiAlert === 'function') uiAlert(t('project.todo.due_invalid'));
    return;
  }
  const due = taskId
    ? (dueValue !== (_todoEditorInitial?.due_at || '') ? { due_at: dueValue } : {})
    : (dueValue ? { due_at: dueValue } : {});
  const attachmentOrder = _todoEditorAttachments.filter(item => item.status === 'ready').map(item => item.name);
  const attachmentAdded = _todoEditorAttachments.filter(item => item.status === 'ready' && item.staged).map(item => item.name);
  const attachmentRemoved = [..._todoEditorRemovedAttachments];
  const changedContent = taskId && content !== _todoEditorInitial.content;
  const changedStatus = taskId && status !== _todoEditorInitial.status;
  const editorBase = taskId ? {
    ...(changedContent ? { content: _todoEditorInitial.content } : {}),
    ...(changedStatus ? { status: _todoEditorInitial.status } : {}),
    ...(due.due_at !== undefined ? { due_at: _todoEditorInitial.due_at } : {}),
    ...(owner.owner_agent_id !== undefined ? { owner: _todoEditorInitial.owner } : {}),
  } : undefined;
  // Keep the ID across retries of this editor submission and reuse the
  // attachment draft ID when the user has staged files.
  const createId = taskId ? null : (_todoEditorCreateId ||= _genTodoTaskId());
  const outcome = await _todoMutate(() => (taskId
      ? window.orkas.invoke('projects.tasks.update', {
        projectId: pid,
        taskId,
        editorBase,
        ...(changedContent ? { content } : {}),
        ...(JSON.stringify(attachmentOrder) !== JSON.stringify(_todoEditorInitial.attachments)
          ? { attachment_order: attachmentOrder } : {}),
        ...(attachmentAdded.length || attachmentRemoved.length ? { attachmentEdit: {
          ...(_todoEditorAttachmentDraftId ? { draftId: _todoEditorAttachmentDraftId } : {}),
          added: attachmentAdded, removed: attachmentRemoved,
        } } : {}),
        ...(changedStatus ? { status } : {}),
        ...owner,
        ...due,
      })
      : window.orkas.invoke('projects.tasks.create', {
        projectId: pid,
        content,
        status,
        attachment_order: attachmentOrder,
        ...owner,
        ...due,
        taskId: createId,
      })), pid);
  if (!outcome.ok) {
    _projectLogFailure('project_todo_action', { action: taskId ? 'edit' : 'create', ...outcome.failure });
    if (outcome.conflict) await _reviewTodoEditorConflict(outcome.conflict, generation);
  } else if (generation === _todoEditorGeneration) {
    if (!taskId) _todoEditorSavedTid = true;
    _closeProjectTodoEditor();
  }
}

// The four workflow statuses shared by the board and its editing controls.
const _PROJECT_TODO_STATUS_ICONS = { todo: 'todo-pending', progress: 'todo-progress', review: 'todo-review', done: 'check-circle' };
const _PROJECT_TODO_STATUSES = Object.keys(_PROJECT_TODO_STATUS_ICONS);

// Row status control: a dropdown of the four statuses, current one checked.
function _openTodoStatusMenu(evt, tid, context = _projectTodoContext()) {
  if (typeof showContextMenu !== 'function') return;
  const task = (context.tasks || []).find((x) => x && x.id === tid);
  if (!task) return;
  const current = task.status || 'todo';
  const items = _PROJECT_TODO_STATUSES.map((s) => ({
    label: t('project.todo.status_' + s),
    trailingIcon: s === current ? 'check' : undefined,
    onClick: () => (s === current ? undefined : _setTodoStatus(tid, s, context)),
  }));
  showContextMenu(evt, items);
}

async function _setTodoStatus(tid, status, context = _projectTodoContext()) {
  const task = (context.tasks || []).find((x) => x && x.id === tid);
  if (!task) return;
  const fromStatus = (task && task.status) || 'todo';
  if (fromStatus === status) return;
  const outcome = await _todoMutate(() => window.orkas.invoke('projects.tasks.update', {
    projectId: context.pid,
    taskId: tid,
    status,
  }), context.pid);
  if (!outcome.ok) {
    _projectLogFailure('project_todo_toggle', {
      from_status: fromStatus, to_status: status, ...outcome.failure,
    });
  }
}

function _todoCommanderAgent() {
  const avatar = typeof _commanderAvatarFallback === 'function' ? _commanderAvatarFallback()
    : { icon: 'crown', color: 'gold' };
  return { agent_id: 'commander', name: t('chat.recipient_commander'), enabled: true, ...avatar };
}

// An unavailable binding cannot run; an existing owner keeps its stored name.
function _todoAssignableAgents(list = []) {
  return [_todoCommanderAgent(), ...list.filter((a) => a?.agent_id && a.agent_id !== 'commander' && !a.unavailable)];
}

const _TODO_AGENT_SEARCH = { placeholderKey: 'agent_picker.search_placeholder', emptyKey: 'agents.no_match' };
const _TODO_AGENT_GROUPS = ['', 'agents.source_custom', 'agents.source_marketplace'];

function _todoAgentOptions(agents) {
  const groups = _TODO_AGENT_GROUPS.map(() => []);
  for (const agent of agents) {
    const platform = agent.source && isMarketplaceCatalogSource(agent.source);
    const group = agent.agent_id === 'commander' ? 0 : platform ? 2 : 1;
    const label = agent.name || agent.agent_id;
    const sortKey = typeof pinyinSortKey === 'function' ? pinyinSortKey(label) : label.toLowerCase();
    groups[group].push({ sortKey, option: {
      value: agent.agent_id, label, group: _TODO_AGENT_GROUPS[group],
      avatar: { icon: agent.icon, color: agent.color, seed: agent.agent_id },
    } });
  }
  return groups.flatMap(group => group
    .sort((a, b) => a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0)
    .map(entry => entry.option));
}

// Commander is always available. Other owners resolve from the scope's agent
// details; missing owners keep their stored display name on the chip.
function _findProjectAgent(agentId, name, list = _projectAvailableAgents(_projectDetailMeta)) {
  if (agentId === 'commander' || (!agentId && (name === 'commander' || name === 'Commander'))) {
    return _todoCommanderAgent();
  }
  if (agentId) {
    const byId = list.find((a) => a && a.agent_id === agentId);
    if (byId) return byId;
  }
  if (name) {
    const byName = list.find((a) => a && a.agent_id !== 'commander' && a.name === name);
    if (byName) return byName;
  }
  return null;
}

// Assign / reassign / clear the owner of a task. Owners must be project-bound
// agents, available account agents for global tasks, or Commander; an empty
// owner clears both fields. Passing agent=null unassigns.
async function _assignTodoAgent(tid, agent, context = _projectTodoContext()) {
  if (!_todoContextHasScope(context)) return;
  const outcome = await _todoMutate(() => window.orkas.invoke('projects.tasks.update', {
    projectId: context.pid,
    taskId: tid,
    owner_agent: agent ? String(agent.name || '') : '',
    owner_agent_id: agent ? String(agent.agent_id || '') : '',
  }), context.pid);
  if (!outcome.ok) {
    _projectLogFailure('project_todo_assign', {
      action: agent ? 'assign' : 'clear', ...outcome.failure,
    });
  }
}

const _pendingTodoStarts = new Set();
let _latestTodoStart = 0;

function _todoStartKey(account, pid, tid) {
  return JSON.stringify([account, pid || '', tid]);
}

// Dispatch a task in a new conversation through the project Commander or the
// global assistant, then open it so the user can follow the work. Completion
// and review decisions belong to the executor, not this navigation action.
async function _runTodoTask(tid, context = _projectTodoContext()) {
  const task = (context?.tasks || []).find((item) => item.id === tid);
  const account = currentUserId;
  const key = _todoStartKey(account, context?.pid, tid);
  if (_pendingTodoStarts.has(key) || !task || task.status === 'done'
      || _todoOpenDependencies(task, context).length) return;
  if (typeof ensureModelConfigured === 'function' && !ensureModelConfigured()) return;
  _pendingTodoStarts.add(key);
  const start = ++_latestTodoStart;
  const navigation = _composerNavigationEpoch;
  let ok = false;
  let cid = '';
  let conversation = null;
  let reused = false;
  let busy = false;
  let waiting = false;
  let originUnavailable = false;
  try {
    const res = await window.orkas.invoke('projects.tasks.run', {
      projectId: context.pid,
      taskId: tid,
    });
    ok = !!(res && res.ok);
    cid = (res && res.cid) || '';
    conversation = (res && res.conversation) || null;
    reused = !!(res && res.reused);
    busy = !ok && !!(res && res.error === 'conversation_busy' && cid);
    waiting = !ok && !!(res && res.error === 'dependencies_open');
    originUnavailable = !ok && !!(res && res.error === 'origin_unavailable');
  } catch (err) {
    _projectDetailLog.warn('project todo run failed', err);
  } finally {
    _pendingTodoStarts.delete(key);
  }
  if (account !== currentUserId) return;
  const ownsNavigation = start === _latestTodoStart && navigation === _composerNavigationEpoch;
  if (!ok) {
    if (originUnavailable) {
      if (typeof uiToast === 'function') uiToast(t('project.todo.run_origin_unavailable'), { variant: 'warning' });
      return;
    }
    if (!busy && !waiting) _projectLogFailure('project_todo_run', { error_type: 'run_failed' });
    if (busy && ownsNavigation && typeof setView === 'function') setView('conversation', cid);
    const message = t(busy ? 'project.todo.run_busy' : waiting ? 'project.todo.run_waiting' : 'project.todo.run_failed');
    if (ownsNavigation && typeof uiAlert === 'function') uiAlert(message);
    else if (typeof uiToast === 'function') uiToast(message, { variant: busy || waiting ? 'warning' : 'error' });
    if (waiting && typeof loadProjects === 'function') loadProjects(true);
    return;
  }
  // Surface a newly created conversation in the list, then open it. A run in
  // the to-do's own conversation is already listed.
  if (!reused && conversation && typeof conversations !== 'undefined' && Array.isArray(conversations)) {
    _cacheCreatedConversation(conversation);
    if (typeof renderConversationList === 'function') renderConversationList();
  }
  if (typeof loadProjects === 'function') loadProjects(true);
  if (cid && ownsNavigation && typeof setView === 'function') setView('conversation', cid);
}

async function _deleteTodoTask(tid, context = _projectTodoContext()) {
  const task = (context.tasks || []).find((item) => item.id === tid);
  const account = currentUserId;
  const confirmed = await uiConfirmDanger({
    title: t('project.todo.delete_confirm'),
    message: task?.content || '',
    dangerLabel: t('project.todo.delete'),
  });
  if (!confirmed || account !== currentUserId) return;
  const outcome = await _todoMutate(() => window.orkas.invoke('projects.tasks.delete', {
    projectId: context.pid,
    taskId: tid,
  }), context.pid);
  if (!outcome.ok) _projectLogFailure('project_todo_action', { action: 'delete', ...outcome.failure });
}

// Match the direct Process action to the existing menu's eligibility.
function _todoCanRun(task) {
  return !!task && task.status !== 'done' && !task.pending_delete;
}

// Row overflow ("…") menu: process an open task, edit, delete. Uses the
// shared body-level context menu so the list re-render can't tear it down.
function _openTodoRowMenu(evt, tid, context = _projectTodoContext()) {
  if (typeof showContextMenu !== 'function') return;
  const task = (context.tasks || []).find((x) => x && x.id === tid);
  if (!task) return;
  const items = [];
  const uid = typeof currentUserId === 'string' ? currentUserId : '';
  if (_todoCanRun(task)) {
    // Greyed out while the to-dos it depends on are open (requester, 2026-11-30).
    items.push({ label: t('project.todo.run'),
      disabled: _pendingTodoStarts.has(_todoStartKey(uid, context.pid, tid)) || _todoOpenDependencies(task, context).length > 0,
      onClick: () => _runTodoTask(tid, context) });
  }
  items.push({ label: t('project.todo.edit'), onClick: () => _openProjectTodoEditor(task, context) });
  if (typeof window.openTodoForwardPicker === 'function') {
    const agent = task.owner_agent_id || task.owner_agent
      ? _findProjectAgent(task.owner_agent_id, task.owner_agent, context.agents) : null;
    items.push({ label: t('project.todo.forward'), onClick: () => window.openTodoForwardPicker({
      project_id: context.pid || '', task_id: task.id, content: task.content, status: task.status,
      project_name: context.project?.name, due_at: task.due_at, created_at: task.created_at,
      owner_agent: agent?.name || task.owner_agent, owner_agent_id: task.owner_agent_id,
      attachment_count: Array.isArray(task.attachments) ? task.attachments.length : 0,
    }) });
  }
  items.push({ label: t('project.todo.delete'), danger: true, onClick: () => _deleteTodoTask(tid, context) });
  showContextMenu(evt, items);
}

let _todoAssignPicker = null;

function _closeTodoAssignPicker(host) {
  if (_todoAssignPicker && (!host || host.contains(_todoAssignPicker.anchor))) _todoAssignPicker.select.close();
}

function _openTodoAssignPicker(anchor, tid, context = _projectTodoContext()) {
  if (!_todoContextHasScope(context) || anchor.disabled || typeof _aiSelectMount !== 'function') return;
  const task = (context.tasks || []).find((x) => x && x.id === tid);
  if (!task) return;
  const wasOpen = _todoAssignPicker?.anchor === anchor;
  _closeTodoAssignPicker();
  if (wasOpen) return;
  const agents = _todoAssignableAgents(context.agents);
  const select = _aiSelectMount(document.createElement('span'), {
    anchor,
    options: _todoAgentOptions(agents),
    value: task.owner_agent_id || _findProjectAgent('', task.owner_agent, agents)?.agent_id,
    ariaLabel: t('project.todo.assign'),
    search: _TODO_AGENT_SEARCH,
    showCheck: true,
    onClose: () => { _todoAssignPicker = null; },
    onChange: (value) => {
      const agent = agents.find(candidate => candidate.agent_id === value);
      if (agent) return _assignTodoAgent(tid, agent, context);
    },
  });
  _todoAssignPicker = { anchor, select };
  select.open();
}

function _bindProjectTodos() {
  const retry = document.getElementById('project-todo-retry');
  if (retry && retry.dataset.bound !== '1') {
    retry.dataset.bound = '1';
    retry.addEventListener('click', () => _loadProjectTodos(_projectDetailPid));
  }
  const addBtn = document.getElementById('project-todo-add-btn');
  const input = document.getElementById('project-todo-input');
  const cancel = document.getElementById('project-todo-cancel');
  const save = document.getElementById('project-todo-save');
  const listEl = document.getElementById('project-todo-list');
  const attachBtn = document.getElementById('project-todo-attach-btn');
  const fileInput = document.getElementById('project-todo-file-input');

  if (addBtn && addBtn.dataset.bound !== '1') {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', () => _openProjectTodoEditor());
  }
  if (attachBtn && attachBtn.dataset.bound !== '1') {
    attachBtn.dataset.bound = '1';
    attachBtn.addEventListener('click', () => fileInput?.click());
  }
  if (fileInput && fileInput.dataset.bound !== '1') {
    fileInput.dataset.bound = '1';
    const accept = _todoAttachAccept();
    if (accept.length) fileInput.setAttribute('accept', accept.join(','));
    fileInput.addEventListener('change', async () => {
      // Snapshot to a real array BEFORE clearing the value: clearing empties the
      // live FileList that `.files` returns, so capturing the reference then
      // resetting would hand _todoPickAndUploadFiles an empty list.
      const files = Array.from(fileInput.files || []);
      fileInput.value = ''; // allow re-picking the same file
      await _todoPickAndUploadFiles(files);
    });
  }
  if (input && input.dataset.bound !== '1') {
    input.dataset.bound = '1';
    input.addEventListener('input', _updateProjectTodoEditor);
    input.addEventListener('paste', (event) => {
      if (_todoEditorPid === null) return;
      const files = event.clipboardData?.files;
      if (!files?.length) return;
      event.preventDefault();
      void _todoPickAndUploadFiles(files);
    });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return; // IME composition guard
      if (e.key === 'Escape') {
        e.preventDefault();
        _closeProjectTodoEditor();
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        _saveProjectTodoEditor();
      }
    });
  }
  if (cancel && cancel.dataset.bound !== '1') {
    cancel.dataset.bound = '1';
    cancel.addEventListener('click', _closeProjectTodoEditor);
  }
  if (save && save.dataset.bound !== '1') {
    save.dataset.bound = '1';
    save.addEventListener('click', _saveProjectTodoEditor);
  }
  _bindTodoDropAttach();
  _bindTodoListActions(listEl, () => _projectTodoContext());
}

function _bindTodoDropAttach() {
  const area = document.getElementById('project-todo-composer');
  if (!area || area.dataset.dropBound === '1') return;
  const isFileDrag = (event) => {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    for (let index = 0; index < types.length; index += 1) {
      if (types[index] === 'Files') return true;
    }
    return false;
  };
  const allow = (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    area.classList.add('drag-over');
  };
  area.addEventListener('dragover', allow);
  area.addEventListener('dragenter', allow);
  area.addEventListener('dragleave', (event) => {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    area.classList.remove('drag-over');
  });
  area.addEventListener('drop', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    area.classList.remove('drag-over');
    _todoPickAndUploadFiles(event.dataTransfer.files);
  });
  area.dataset.dropBound = '1';
}

function _bindTodoListActions(listEl, resolveContext) {
  if (!listEl || listEl.dataset.bound === '1') return;
  listEl.dataset.bound = '1';
  listEl.addEventListener('click', (e) => {
    const row = e.target?.closest?.('.project-todo-item') || e.target?.closest?.('.todo-detail-panel');
    const tid = row?.dataset.tid;
    if (!tid || _projectTodoMutating) return;
    const context = resolveContext(row.dataset.pid);
    if (!_todoContextHasScope(context)) return;
    const assign = e.target.closest('[data-action="todo-assign"]');
    if (e.target.closest('[data-action="todo-attachments"]')) {
      e.stopPropagation();
      void _openTodoAttachments(e, context.tasks.find((task) => task.id === tid), context);
    } else if (e.target.closest('[data-action="todo-project"]')) {
      setView('project', context.pid, { projectTab: 'todo' });
    } else if (e.target.closest('[data-action="todo-conversation"]')) {
      const task = context.tasks.find((item) => item.id === tid);
      const cid = typeof task?.origin_cid === 'string' ? task.origin_cid.trim() : '';
      if (cid && typeof setView === 'function') {
        setView('conversation', cid, { entryPoint: 'todo_associated_conversation' });
      }
    } else if (e.target.closest('[data-action="todo-run"]')) {
      const task = context.tasks.find((item) => item.id === tid);
      if (_todoCanRun(task)) void _runTodoTask(tid, context);
    } else if (e.target.closest('[data-action="todo-unassign"]')) _assignTodoAgent(tid, null, context);
    else if (e.target.closest('[data-action="todo-menu"]')) _openTodoRowMenu(e, tid, context);
    else if (assign) _openTodoAssignPicker(assign, tid, context);
    else if (e.target.closest('[data-action="todo-status"]')) _openTodoStatusMenu(e, tid, context);
    else if (e.target.closest('[data-action="todo-toggle-content"]')
      || !e.target.closest('button, a, input, select, textarea, [role="button"], .project-todo-result')) {
      if (listEl.closest('#todo-detail-overlay')) return;
      _openTodoDetail(tid, context, listEl, resolveContext);
    }
  });
}

let _projectDriverMutating = false;
let _projectDriverLoadSeq = 0;
let _projectDriverShownPid = '';

let _closeProjectDriverHint = () => {};
let _todoDriverHintBound = false;

function _bindProjectDriverHint() {
  if (_todoDriverHintBound) return;
  _todoDriverHintBound = true;
  // One body-level tooltip and one delegated binding serve static project
  // controls and account controls replaced during backlog refreshes.
  const tooltip = document.createElement('div');
  tooltip.id = 'project-driver-tooltip';
  tooltip.className = 'project-driver-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.dataset.i18n = 'project.driver.toggle_hint';
  tooltip.hidden = true;
  document.body.appendChild(tooltip);
  const triggerSelector = `button[aria-describedby~="${tooltip.id}"]`;
  let button = null;
  let pinned = false;
  let leaveTimer;
  const close = () => {
    clearTimeout(leaveTimer);
    pinned = false;
    tooltip.hidden = true;
    button = null;
  };
  _closeProjectDriverHint = close;
  const position = () => {
    if (tooltip.hidden) return;
    if (!button.checkVisibility()) { close(); return; }
    const rect = button.getBoundingClientRect();
    tooltip.style.maxHeight = '';
    const placement = _dropdownVerticalPlacement(rect, tooltip.offsetHeight, window.innerHeight, { gap: 4 });
    const left = document.documentElement.dir === 'rtl' ? rect.left : rect.right - tooltip.offsetWidth;
    tooltip.style.left = Math.max(8, Math.min(left, window.innerWidth - tooltip.offsetWidth - 8)) + 'px';
    tooltip.style.top = placement.top + 'px';
    tooltip.style.maxHeight = placement.availableHeight + 'px';
  };
  const show = (anchor) => {
    if (anchor !== button) { close(); button = anchor; }
    clearTimeout(leaveTimer);
    tooltip.textContent = t('project.driver.toggle_hint');
    tooltip.hidden = false;
    position();
  };
  const leave = () => {
    clearTimeout(leaveTimer);
    // Allow crossing the small gap to read the tooltip itself.
    leaveTimer = setTimeout(() => {
      if (!tooltip.hidden && !pinned && document.activeElement !== button
          && !button.matches(':hover') && !tooltip.matches(':hover')) close();
    }, 100);
  };
  document.addEventListener('mouseover', event => {
    const anchor = event.target.closest?.(triggerSelector);
    if (anchor && !anchor.contains(event.relatedTarget)) show(anchor);
    if (tooltip.contains(event.target)) clearTimeout(leaveTimer);
  });
  document.addEventListener('mouseout', event => {
    if (button?.contains(event.target) || tooltip.contains(event.target)) leave();
  });
  document.addEventListener('focusin', event => {
    const anchor = event.target.closest?.(triggerSelector);
    if (anchor) show(anchor);
  });
  document.addEventListener('focusout', event => {
    if (button?.contains(event.target)) leave();
  });
  document.addEventListener('click', event => {
    const anchor = event.target.closest?.(triggerSelector);
    if (anchor) {
      if (pinned && button === anchor) close();
      else { show(anchor); pinned = true; }
    } else if (!tooltip.hidden && !tooltip.contains(event.target)) close();
  });
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Escape' || tooltip.hidden) return;
    close();
  });
  window.addEventListener('resize', position);
  document.addEventListener('scroll', position, true);
  window.addEventListener('i18n-change', () => {
    if (!tooltip.hidden) { tooltip.textContent = t('project.driver.toggle_hint'); position(); }
  });
}

function _todoDriverDeviceName(config, device) {
  if (!config?.enabled) return '';
  const local = config.device_id && config.device_id === device?.id;
  if (local) return t('auto.device_current');
  return String(config.device_name || config.device_id || '').trim();
}

function _setProjectDriverToggleState(config, device) {
  const btn = document.getElementById('project-driver-toggle');
  if (!btn) return;
  const enabled = !!config?.enabled;
  btn.hidden = false;
  btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  const suffix = document.getElementById('project-driver-device');
  if (suffix) {
    const name = _todoDriverDeviceName(config, device);
    suffix.textContent = name ? ' · ' + name : '';
  }
}

async function _loadProjectDriver(pid) {
  const btn = document.getElementById('project-driver-toggle');
  if (!pid || !btn) return;
  if (_projectDriverMutating) {
    if (pid !== _projectDriverShownPid) _setProjectDriverToggleState(null);
    return;
  }
  const seq = ++_projectDriverLoadSeq;
  btn.disabled = true;
  if (pid !== _projectDriverShownPid) _setProjectDriverToggleState(null);
  try {
    const res = await window.orkas.invoke('projects.driver.get', { projectId: pid });
    if (pid !== _projectDetailPid || seq !== _projectDriverLoadSeq) return;
    _setProjectDriverToggleState(res?.config, res?.device);
    _projectDriverShownPid = pid;
    btn.disabled = false;
  } catch (err) {
    _projectDetailLog.warn('load project driver failed', err);
  }
}

function _bindProjectDriver() {
  if (document.getElementById('project-driver-hint')) _bindProjectDriverHint();
  const btn = document.getElementById('project-driver-toggle');
  if (!btn || btn.dataset.bound === '1') return;
  btn.dataset.bound = '1';
  btn.addEventListener('click', async () => {
    const pid = _projectDetailPid;
    if (!pid || _projectDriverMutating || btn.disabled) return;
    const next = btn.getAttribute('aria-pressed') !== 'true';
    _projectDriverMutating = true;
    btn.disabled = true;
    ++_projectDriverLoadSeq;
    let ok = false;
    try {
      const res = await window.orkas.invoke('projects.driver.set', { projectId: pid, enabled: next });
      ok = !!(res && res.ok !== false);
      if (ok && pid === _projectDetailPid) {
        _setProjectDriverToggleState(res.config, res.device);
        _projectDriverShownPid = pid;
        // The driver runs silently in the background; confirm the toggle and
        // say what "on" means so the user isn't left guessing.
        if (typeof uiToast === 'function') {
          uiToast(t(next ? 'project.driver.enabled_toast' : 'project.driver.disabled_toast'),
            { variant: next ? 'success' : 'info' });
        }
      }
    } catch (err) {
      _projectDetailLog.warn('project driver toggle failed', err);
      if (typeof uiAlert === 'function') uiAlert(t('project.todo.failed'));
    } finally {
      _projectDriverMutating = false;
      if (pid === _projectDetailPid) btn.disabled = false;
      else void _loadProjectDriver(_projectDetailPid);
    }
    if (!ok) _projectLogFailure('project_driver_toggle', { enabled: next, error_type: 'set_failed' });
  });
}

function _renderProjectAgentCards(items) {
  const sorted = (items || []).slice().sort(_byDisplayName);
  if (!sorted.length) return '';
  const useTitle = escapeHtml(t('agents.use_tooltip'));
  const useLabel = escapeHtml(t('agents.use'));
  const removeTitle = escapeHtml(t('project.bindings.remove'));
  return sorted.map((a) => {
    const id = a.agent_id || a.id || '';
    const enabled = a.enabled !== false;
    const unavailable = a.unavailable === true;
    const avatarHtml = (typeof renderAvatarHtml === 'function')
      ? renderAvatarHtml(a.icon, a.color, {
        size: 28, seed: id, extraClass: 'project-agent-row-avatar',
      })
      : '';
    // Missing local definitions keep their binding until explicit removal.
    const unavailableAttr = unavailable ? ' data-project-agent-unavailable="removable"' : '';
    return `
      <div class="project-agent-row${enabled ? '' : ' is-disabled'}" role="button" tabindex="0"
           data-project-agent-id="${escapeHtml(id)}" data-project-agent-name="${escapeHtml(a.name || '')}" data-source="${escapeHtml(a.source || '')}"${unavailableAttr}>
        ${avatarHtml}
        <span class="project-agent-row-name">${escapeHtml(unavailable ? t('project.bindings.unavailable') : (a.name || t('agents.unnamed')))}</span>
        <div class="project-agent-row-actions">
          <button type="button" class="project-agent-row-run agent-card-use" data-project-agent-run title="${useTitle}" aria-label="${useTitle}" ${unavailable ? 'disabled' : ''}>
            ${useLabel}
          </button>
          <button data-action-tooltip type="button" class="project-agent-row-remove" data-project-agent-remove aria-label="${removeTitle}">
            ${_projectUiIconHtml('x', 'project-agent-remove-icon') || '×'}
          </button>
        </div>
      </div>
    `;
  }).join('');
}

function _bindProjectAgentCards() {
  const root = document.getElementById('project-agents-list');
  if (!root) return;
  root.querySelectorAll('.project-agent-row[data-project-agent-id]').forEach((card) => {
    const id = card.dataset.projectAgentId || '';
    const unavailable = card.dataset.projectAgentUnavailable || '';
    card.addEventListener('click', async () => {
      await _openProjectAgentDetail(id, unavailable);
    });
    card.addEventListener('keydown', async (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.target?.closest?.('button')) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      await _openProjectAgentDetail(id, unavailable);
    });
    card.querySelector('[data-project-agent-run]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      await _selectProjectAgentRecipient(id, card.dataset.projectAgentName || '');
    });
    card.querySelector('[data-project-agent-remove]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      await _removeProjectAgent(id);
    });
  });
}

async function _openProjectAgentDetail(agentId, unavailable = '') {
  if (!agentId) return;
  if (unavailable) {
    if (typeof uiToast === 'function') {
      uiToast(t('project.bindings.unavailable_remove_hint'));
    }
    return;
  }
  try {
    if (typeof openAgentDetail === 'function') {
      await openAgentDetail(agentId);
    } else if (typeof selectAgent === 'function') {
      await selectAgent(agentId);
    }
  } catch (err) {
    _projectDetailLog.warn('open project agent detail failed', err);
  }
}

async function _selectProjectAgentRecipient(agentId, agentName = '') {
  if (!agentId) return;
  try {
    if (typeof setChatRecipient === 'function') {
      setChatRecipient('project', { kind: 'agent', id: agentId, name: agentName || agentId });
    }
    setTimeout(() => {
      try { document.getElementById('project-chat-input')?.focus(); } catch (_) {}
    }, 0);
  } catch (e) {
    if (typeof uiAlert === 'function') await uiAlert(t('agents.launch_failed', { reason: e.message || e }));
  }
}

function _openProjectAgentMenu(anchorBtn, agentId) {
  let menu = document.getElementById('project-agent-row-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'project-agent-row-menu';
    menu.className = 'ctx-row-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  const sameAnchor = menu.dataset.agentId === agentId && menu.style.display !== 'none';
  if (sameAnchor) { _closeProjectAgentMenu(); return; }
  _closeProjectAgentMenu();
  menu.innerHTML = `<div class="ctx-row-menu-item is-danger" data-action="remove">${escapeHtml(t('project.bindings.remove'))}</div>`;
  menu.dataset.agentId = agentId;
  const card = anchorBtn.closest('.agent-card');
  if (card) card.classList.add('is-menu-open');
  _positionProjectFileMenu(menu, anchorBtn);
  menu.querySelector('[data-action="remove"]')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    _closeProjectAgentMenu();
    await _removeProjectAgent(agentId);
  });
  setTimeout(() => {
    document.addEventListener('mousedown', _onProjectAgentMenuOutside, true);
    document.addEventListener('keydown', _onProjectAgentMenuKeyDown, true);
    window.addEventListener('resize', _closeProjectAgentMenu, { once: true });
  }, 0);
}

function _closeProjectAgentMenu() {
  const menu = document.getElementById('project-agent-row-menu');
  if (menu) {
    menu.style.display = 'none';
    delete menu.dataset.agentId;
  }
  document.querySelectorAll('#project-agents-list .agent-card.is-menu-open')
    .forEach((card) => card.classList.remove('is-menu-open'));
  document.removeEventListener('mousedown', _onProjectAgentMenuOutside, true);
  document.removeEventListener('keydown', _onProjectAgentMenuKeyDown, true);
  window.removeEventListener('resize', _closeProjectAgentMenu);
}

function _onProjectAgentMenuOutside(ev) {
  const menu = document.getElementById('project-agent-row-menu');
  if (!menu || menu.style.display === 'none') return;
  if (menu.contains(ev.target)) return;
  if (ev.target && ev.target.closest && ev.target.closest('[data-project-agent-more]')) return;
  _closeProjectAgentMenu();
}

function _onProjectAgentMenuKeyDown(ev) {
  if (ev.key === 'Escape') _closeProjectAgentMenu();
}

async function _removeProjectAgent(agentId) {
  if (!_projectDetailPid || !agentId) return;
  const projectId = _projectDetailPid;
  let removed = false;
  try {
    const res = await window.orkas.invoke('projects.bindings.remove', {
      projectId,
      kind: 'agent',
      id: agentId,
    });
    if (!res?.ok) throw res || new Error('remove_failed');
    removed = true;
  } catch (err) {
    const failure = _projectDetailFailure(err, 'binding_remove_failed');
    _projectLogFailure('project_binding_remove', { binding_kind: 'agent', ...failure });
    _projectDetailLog.warn('remove project agent failed', err);
    return;
  }
  if (removed && projectId === _projectDetailPid) {
    try { await loadProjectDetail(projectId); }
    catch (err) { _projectDetailLog.warn('refresh failed', err); }
  }
}

function _isProjectLibraryVectorizableKind(kind) {
  return ['text', 'pdf', 'docx', 'spreadsheet', 'presentation', 'image'].includes(String(kind || ''));
}

function _projectLibraryRel(node) {
  return String(node?.relPath || node?.name || '');
}

function _projectBasename(rel) {
  const s = String(rel || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function _projectDirname(rel) {
  const s = String(rel || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(0, i) : '';
}

function _projectJoinPath(dir, name) {
  const d = String(dir || '').replace(/\/+$/, '');
  const n = String(name || '').replace(/^\/+/, '');
  return d ? `${d}/${n}` : n;
}

function _projectFormatMtime(mtime) {
  const n = Number(mtime);
  if (!Number.isFinite(n) || n <= 0) return '';
  const ms = n > 100000000000 ? n : n * 1000;
  try {
    const locale = (typeof getLocaleMeta === 'function' && typeof getLang === 'function')
      ? getLocaleMeta(getLang()).intlLocale
      : undefined;
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch (_) {
    return new Date(ms).toLocaleString();
  }
}

function _projectFileIconHtml(name, kind) {
  if (typeof window !== 'undefined' && typeof window.fileKindIconHtml === 'function') {
    return window.fileKindIconHtml(name, kind);
  }
  return _projectUiIconHtml('file', 'skill-tree-node-svg');
}

function _flattenProjectLibraryFiles(nodes) {
  const out = [];
  const walk = (items) => {
    for (const node of items || []) {
      if (!node) continue;
      if (node.type === 'dir') walk(node.children || []);
      else out.push(node);
    }
  };
  walk(nodes || []);
  return out;
}

function _projectLibraryEntryPaths(nodes, out = []) {
  for (const node of nodes || []) {
    const rel = _projectLibraryRel(node);
    if (!rel) continue;
    out.push(rel);
    if (node.type === 'dir') _projectLibraryEntryPaths(node.children || [], out);
  }
  return out;
}

// Comparable timestamp for ordering. Same seconds-or-milliseconds tolerance as
// `_projectFormatMtime`; entries without a usable mtime rank last within their group.
function _projectMtimeRank(mtime) {
  const n = Number(mtime);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 100000000000 ? n : n * 1000;
}

// Recency-first, matching the global Library tree: a deliverable saved or
// replaced just now sits at the top instead of sinking to wherever its name
// sorts. Folders still lead, ordered by their own mtime; name breaks ties.
function _sortProjectLibraryNodes(nodes) {
  return (nodes || []).slice().sort((a, b) => {
    const at = a?.type === 'dir';
    const bt = b?.type === 'dir';
    if (at !== bt) return at ? -1 : 1;
    const aTime = _projectMtimeRank(a?.mtime);
    const bTime = _projectMtimeRank(b?.mtime);
    if (aTime !== bTime) return bTime - aTime;
    const an = a?.name || _projectBasename(_projectLibraryRel(a));
    const bn = b?.name || _projectBasename(_projectLibraryRel(b));
    return an.localeCompare(bn, undefined, { sensitivity: 'base', numeric: true });
  });
}

function _buildProjectKbStatusMap(files, statusRows) {
  const next = {};
  for (const row of statusRows || []) {
    const name = row?.name || row?.path;
    if (!name) continue;
    next[name] = {
      status: row.status,
      chunks: row.chunks,
      error: row.error,
      errorCode: row.errorCode,
      kind: row.kind,
    };
  }
  for (const file of files || []) {
    const name = _projectLibraryRel(file);
    if (!name || !_isProjectLibraryVectorizableKind(file.kind)) continue;
    if (!next[name]) next[name] = { status: 'pending', kind: file.kind };
  }
  return next;
}

function _hasActiveProjectKbStatuses() {
  return Object.values(_projectKbStatusByName || {}).some((st) =>
    st && (st.status === 'pending' || st.status === 'processing'));
}

async function _refreshProjectKbStatusSnapshot(pid) {
  if (!pid || pid !== _projectDetailPid) return;
  const loadSeq = _projectDetailLoadSeq;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const res = await window.orkas.invoke('projects.files.status', { projectId: pid, skipReconcile: true });
  if (!res?.ok || pid !== _projectDetailPid || loadSeq !== _projectDetailLoadSeq
      || account !== (typeof currentUserId === 'string' ? currentUserId : '')) return;
  const flatFiles = _flattenProjectLibraryFiles(_projectDetailMeta?.files || []);
  _projectKbStatusByName = _buildProjectKbStatusMap(flatFiles, res.files || []);
  for (const file of flatFiles) {
    const name = _projectLibraryRel(file);
    if (name) _updateProjectFileKbChip(name);
  }
}

function _kickProjectKbReconcileIfNeeded() {
  // A persisted `processing` row can be left behind when the app closes
  // during extraction or embedding. The main-process reconciler can
  // distinguish a live queue owner from this orphaned state and recover it,
  // so active processing rows must trigger the same repair pass as pending
  // rows. Otherwise a restart leaves the Library chip spinning forever.
  if (
    _projectKbReconcileInFlight
    || _projectKbReconciledLoadSeq === _projectDetailLoadSeq
    || !_hasActiveProjectKbStatuses()
  ) return;
  const pid = _projectDetailPid;
  if (!pid) return;
  const loadSeq = _projectDetailLoadSeq;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const isCurrent = () => pid === _projectDetailPid && loadSeq === _projectDetailLoadSeq
    && account === (typeof currentUserId === 'string' ? currentUserId : '');
  _projectKbReconciledLoadSeq = loadSeq;
  _projectKbReconcileInFlight = true;
  window.orkas.invoke('projects.files.reconcile', { projectId: pid })
    .then(() => isCurrent() && _refreshProjectKbStatusSnapshot(pid))
    .catch((err) => {
      if (!isCurrent()) return;
      // A later polling tick may retry a transient IPC/storage failure.
      if (_projectKbReconciledLoadSeq === loadSeq) _projectKbReconciledLoadSeq = -1;
      _projectDetailLog.warn('project kb reconcile failed', err);
    })
    .finally(() => {
      _projectKbReconcileInFlight = false;
      _scheduleProjectKbStatusRefreshIfNeeded();
    });
}

function _scheduleProjectKbStatusRefreshIfNeeded() {
  if (_projectKbStatusRefreshTimer || !_hasActiveProjectKbStatuses()) return;
  if (typeof currentView !== 'undefined' && currentView !== 'project') return;
  const pid = _projectDetailPid;
  _projectKbStatusRefreshTimer = setTimeout(async () => {
    _projectKbStatusRefreshTimer = null;
    if (!pid || pid !== _projectDetailPid) return;
    if (typeof currentView !== 'undefined' && currentView !== 'project') return;
    try { await _refreshProjectKbStatusSnapshot(pid); }
    catch (err) { _projectDetailLog.warn('project kb status refresh failed', err); }
    if (_hasActiveProjectKbStatuses()) {
      _kickProjectKbReconcileIfNeeded();
      _scheduleProjectKbStatusRefreshIfNeeded();
    }
  }, 2000);
}

function _projectKbStatusChipHtml(name) {
  const st = _projectKbStatusByName[name];
  if (!st) return '';
  if (st.status === 'ready') return '';
  if (st.status === 'processing' || st.status === 'pending') {
    const label = st.status === 'pending' ? t('contexts.kb.pending') : t('contexts.kb.processing');
    return `<span class="ctx-kb-chip is-processing" title="${escapeHtml(label)}"><span class="ctx-kb-spinner"></span></span>`;
  }
  if (st.status === 'failed') {
    if (st.kind === 'image') {
      const label = t('contexts.kb.image_failed');
      const hint = t('contexts.kb.image_failed_hint');
      return `<button type="button" class="ctx-kb-chip is-failed is-image-failed" data-action="project-file-reprocess" title="${escapeHtml(hint)}" aria-label="${escapeHtml(label + ': ' + hint)}">${escapeHtml(label)}</button>`;
    }
    if (st.errorCode === 'E_LIBRARY_FILE_TOO_LARGE' && st.error) {
      return `<span class="ctx-kb-chip is-failed" title="${escapeHtml(st.error)}">!</span>`;
    }
    return `<span class="ctx-kb-chip is-failed" data-action="project-file-reprocess" title="${escapeHtml(t('contexts.kb.failed'))}">!</span>`;
  }
  return '';
}

function _findProjectFileRow(name) {
  const rows = document.querySelectorAll('.project-file-row[data-project-file]');
  for (const row of rows) {
    if ((row.dataset.projectFile || '') === name) return row;
  }
  return null;
}

function _findProjectDirRow(name) {
  const rows = document.querySelectorAll('.project-dir-row[data-project-dir]');
  for (const row of rows) {
    if ((row.dataset.projectDir || '') === name) return row;
  }
  return null;
}

function _renderProjectFiles(files) {
  const list = document.getElementById('project-files-list');
  const status = document.getElementById('project-files-status');
  if (!list) return;
  if (status) {
    status.textContent = '';
    status.style.display = 'none';
  }
  const nodes = Array.isArray(files) ? files : [];
  _setCardCount('project-detail-files-count', _flattenProjectLibraryFiles(nodes).length);
  if (!nodes.length) {
    _projectLibrarySelected.clear();
    _projectLibrarySelectionAnchor = null;
    list.innerHTML = `<div class="empty" data-i18n="project.files.empty">${escapeHtml(t('project.files.empty'))}</div>`;
    _renderProjectLibraryBatchBar();
    if (_projectLibraryActiveName) _clearProjectLibraryViewer();
    return;
  }
  const existing = new Set(_projectLibraryEntryPaths(nodes));
  for (const rel of Array.from(_projectLibrarySelected)) {
    if (!existing.has(rel)) _projectLibrarySelected.delete(rel);
  }
  if (_projectLibrarySelectionAnchor && !existing.has(_projectLibrarySelectionAnchor)) {
    _projectLibrarySelectionAnchor = null;
  }
  const flatFiles = _flattenProjectLibraryFiles(nodes);
  list.innerHTML = _renderProjectFileNodes(nodes);
  _renderProjectLibraryBatchBar();
  if (_projectLibraryActiveName && !flatFiles.some((f) => _projectLibraryRel(f) === _projectLibraryActiveName)) {
    _clearProjectLibraryViewer();
  }
}

function _renderProjectFileNodes(nodes, depth = 0) {
  const moreLabel = escapeHtml(t('common.more'));
  const indent = 10 + depth * 14;
  return _sortProjectLibraryNodes(nodes).map((f) => {
    const rel = _projectLibraryRel(f);
    const name = f.name || _projectBasename(rel);
    const label = escapeHtml(name);
    if (f.type === 'dir') {
      const open = _projectLibraryExpanded.has(rel);
      const selected = _projectLibrarySelected.has(rel) ? ' is-selected' : '';
      const caretCls = open ? 'skill-tree-caret' : 'skill-tree-caret collapsed';
      const icon = open
        ? _projectUiIconHtml('folder-open', 'skill-tree-node-svg')
        : _projectUiIconHtml('folder', 'skill-tree-node-svg');
      const childrenHtml = open
        ? `<div class="skill-tree-children">${_renderProjectFileNodes(f.children || [], depth + 1)}</div>`
        : '';
      return `
        <div class="ctx-tree-wrap project-dir-row" data-project-dir="${escapeHtml(rel)}" data-type="dir" draggable="true">
          <div class="skill-tree-node skill-tree-dir${selected}" style="padding-left:${indent}px" title="${escapeHtml(rel)}">
            <span class="${caretCls}"></span>
            <span class="skill-tree-icon icon-folder">${icon}</span>
            <span class="skill-tree-label">${label}</span>
            <button data-action-tooltip type="button" class="ctx-row-menu-btn project-file-menu-btn" data-action="project-dir-menu"
                    aria-label="${moreLabel}">${_projectUiIconHtml('more-horizontal', 'ctx-row-menu-icon')}</button>
          </div>
          ${childrenHtml}
        </div>
      `;
    }
    if (f.pending) return `<div class="skill-tree-node skill-tree-file muted" style="padding-left:${indent}px">
      <span class="skill-tree-caret skill-tree-caret-empty"></span>
      <span class="skill-tree-icon icon-file">${_projectFileIconHtml(name, f.kind)}</span>
      <span class="skill-tree-label">${label}</span>
    </div>`;
    const chip = _projectKbStatusChipHtml(rel);
    const ext = _projectFileExt(name).replace(/^\./, '');
    const active = _projectLibraryActiveName === rel ? ' active' : '';
    const selected = _projectLibrarySelected.has(rel) ? ' is-selected' : '';
    const mtime = _projectFormatMtime(f.mtime);
    return `
      <div class="ctx-tree-wrap project-file-row" data-project-file="${escapeHtml(rel)}" data-project-file-kind="${escapeHtml(f.kind || '')}" data-type="file" draggable="true">
        <div class="skill-tree-node skill-tree-file${active}${selected}" data-ext="${escapeHtml(ext)}" style="padding-left:${indent}px" title="${escapeHtml(rel)}">
          <span class="skill-tree-caret skill-tree-caret-empty"></span>
          <span class="skill-tree-icon icon-file" data-ext="${escapeHtml(ext)}">${_projectFileIconHtml(name, f.kind)}</span>
          <span class="skill-tree-main"><span class="skill-tree-label">${label}</span>${mtime ? `<span class="skill-tree-meta">${escapeHtml(mtime)}</span>` : ''}</span>
          ${chip}
          <button data-action-tooltip type="button" class="ctx-row-menu-btn project-file-menu-btn" data-action="project-file-menu"
                  aria-label="${moreLabel}">${_projectUiIconHtml('more-horizontal', 'ctx-row-menu-icon')}</button>
        </div>
      </div>
    `;
  }).join('');
}

function _syncProjectLibrarySelectionDom() {
  const root = document.getElementById('project-files-list');
  root?.querySelectorAll('.ctx-tree-wrap[data-type]').forEach((row) => {
    const rel = row.dataset.type === 'dir' ? row.dataset.projectDir : row.dataset.projectFile;
    row.querySelector(':scope > .skill-tree-node')?.classList.toggle('is-selected', _projectLibrarySelected.has(rel));
  });
  _renderProjectLibraryBatchBar();
}

function _selectProjectLibraryEntry(rel, event) {
  const root = document.getElementById('project-files-list');
  if (!root) return false;
  const toggle = !!(event?.metaKey || event?.ctrlKey);
  const range = !!event?.shiftKey;
  if (range && _projectLibrarySelectionAnchor) {
    const visible = Array.from(root.querySelectorAll('.ctx-tree-wrap[data-type]'))
      .filter((row) => row.offsetParent !== null)
      .map((row) => row.dataset.type === 'dir' ? row.dataset.projectDir : row.dataset.projectFile);
    const start = visible.indexOf(_projectLibrarySelectionAnchor);
    const end = visible.indexOf(rel);
    if (start >= 0 && end >= 0) {
      if (!toggle) _projectLibrarySelected.clear();
      const [lo, hi] = start <= end ? [start, end] : [end, start];
      for (const path of visible.slice(lo, hi + 1)) if (path) _projectLibrarySelected.add(path);
    }
  } else if (toggle) {
    if (_projectLibrarySelected.has(rel)) _projectLibrarySelected.delete(rel);
    else _projectLibrarySelected.add(rel);
    _projectLibrarySelectionAnchor = rel;
  } else {
    _projectLibrarySelected.clear();
    _projectLibrarySelected.add(rel);
    _projectLibrarySelectionAnchor = rel;
  }
  _syncProjectLibrarySelectionDom();
  return toggle || range;
}

function _projectLibrarySelectionFor(rel) {
  if (_projectLibrarySelected.has(rel)) return Array.from(_projectLibrarySelected);
  _projectLibrarySelected.clear();
  _projectLibrarySelected.add(rel);
  _projectLibrarySelectionAnchor = rel;
  _syncProjectLibrarySelectionDom();
  return [rel];
}

function _renderProjectLibraryBatchBar() {
  const host = document.querySelector('.project-side-library');
  if (!host) return;
  let bar = document.getElementById('project-library-batch-bar');
  if (_projectLibrarySelected.size < 2) {
    bar?.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'project-library-batch-bar';
    bar.className = 'library-batch-bar';
    host.appendChild(bar);
  }
  bar.innerHTML = `
    <span class="library-batch-count">${escapeHtml(t('contexts.transfer.selected_count', { count: _projectLibrarySelected.size }))}</span>
    <button type="button" class="btn btn-sm btn-primary" data-library-batch-organize>${escapeHtml(t('contexts.transfer.title'))}</button>
    <button data-action-tooltip type="button" class="library-batch-clear" data-library-batch-clear aria-label="${escapeHtml(t('contexts.transfer.clear_selection'))}">${_projectUiIconHtml('x', 'library-batch-clear-icon')}</button>
  `;
  bar.querySelector('[data-library-batch-organize]')?.addEventListener('click', () => {
    _openProjectLibraryTransfer(Array.from(_projectLibrarySelected), 'batch');
  });
  bar.querySelector('[data-library-batch-clear]')?.addEventListener('click', () => {
    _projectLibrarySelected.clear();
    _projectLibrarySelectionAnchor = null;
    _syncProjectLibrarySelectionDom();
  });
}

function _projectLibraryHasDragType(dataTransfer, type) {
  try { return Array.from(dataTransfer?.types || []).includes(type); }
  catch (_) { return false; }
}

function _projectLibraryDragKind(dataTransfer) {
  if (_projectLibraryHasDragType(dataTransfer, PROJECT_LIBRARY_INTERNAL_DRAG_TYPE)) return 'internal';
  if (_projectLibraryHasDragType(dataTransfer, 'Files') || (dataTransfer?.files?.length || 0) > 0) return 'external';
  return '';
}

function _projectLibraryDropPayload(dataTransfer) {
  let src = '';
  try { src = dataTransfer?.getData?.(PROJECT_LIBRARY_INTERNAL_DRAG_TYPE) || ''; }
  catch (_) { /* protected drag data — advertised types are enough until drop */ }
  if (src) return { kind: 'internal', src, files: [] };
  const files = Array.from(dataTransfer?.files || []).filter(Boolean);
  if (_projectLibraryHasDragType(dataTransfer, 'Files') || files.length) {
    return { kind: 'external', src: '', files };
  }
  return { kind: '', src: '', files: [] };
}

function _projectLibraryParentDir(relPath) {
  const rel = String(relPath || '');
  const slash = rel.lastIndexOf('/');
  return slash >= 0 ? rel.slice(0, slash) : '';
}

function _projectLibraryExternalDropTargetDir(target) {
  const row = target?.closest?.('.ctx-tree-wrap');
  if (!row) return '';
  if (row.dataset?.type === 'dir') return String(row.dataset?.projectDir || '');
  return _projectLibraryParentDir(row.dataset?.projectFile || '');
}

function _clearProjectLibraryDropHighlights(root) {
  root.classList.remove('is-root-drag-over');
  root.querySelectorAll('.skill-tree-node.is-drag-over')
    .forEach((node) => node.classList.remove('is-drag-over'));
}

function _showProjectLibraryExternalDropTarget(root, targetDir) {
  _clearProjectLibraryDropHighlights(root);
  if (!targetDir) {
    root.classList.add('is-root-drag-over');
    return;
  }
  const targetRow = Array.from(root.querySelectorAll('.project-dir-row[data-project-dir]'))
    .find((row) => row.dataset?.projectDir === targetDir);
  targetRow?.querySelector(':scope > .skill-tree-node')?.classList.add('is-drag-over');
}

async function _handleProjectLibraryDrop(dataTransfer, targetDir) {
  const payload = _projectLibraryDropPayload(dataTransfer);
  if (payload.kind === 'internal') {
    await _handleProjectLibraryMove(payload.src, targetDir);
    return true;
  }
  if (payload.kind === 'external' && payload.files.length) {
    await _uploadProjectFiles(payload.files, targetDir, 'drop');
    return true;
  }
  return false;
}

function _bindProjectLibraryDetailDrop(container, getTargetDir = () => _projectLibraryParentDir(_projectLibraryActiveName)) {
  if (!container || container.dataset.externalDropBound) return;
  container.dataset.externalDropBound = '1';
  container.addEventListener('dragover', (e) => {
    if (_projectLibraryDragKind(e.dataTransfer) !== 'external') return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    container.classList.add('is-external-drag-over');
  });
  container.addEventListener('dragleave', (e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    container.classList.remove('is-external-drag-over');
  });
  container.addEventListener('drop', async (e) => {
    if (_projectLibraryDragKind(e.dataTransfer) !== 'external') return;
    e.preventDefault();
    e.stopPropagation();
    container.classList.remove('is-external-drag-over');
    await _handleProjectLibraryDrop(e.dataTransfer, getTargetDir());
  });
}

function _bindProjectFileRows() {
  const root = document.getElementById('project-files-list');
  if (!root) return;
  root.querySelectorAll('.project-dir-row[data-project-dir]').forEach((row) => {
    const rel = row.dataset.projectDir || '';
    const node = row.querySelector(':scope > .skill-tree-node') || row;
    node.addEventListener('click', async (e) => {
      if (e.target.closest('[data-action="project-dir-menu"]')) {
        e.stopPropagation();
        _projectLibrarySelectionFor(rel);
        _openProjectDirMenu(e.target.closest('[data-action="project-dir-menu"]'), rel);
        return;
      }
      e.stopPropagation();
      if (_selectProjectLibraryEntry(rel, e)) return;
      if (_projectLibraryExpanded.has(rel)) _projectLibraryExpanded.delete(rel);
      else _projectLibraryExpanded.add(rel);
      _renderProjectFiles(_projectDetailMeta?.files || []);
      _bindProjectFileRows();
      if (typeof hydrateUiIcons === 'function') hydrateUiIcons(document.getElementById('project-files-list'));
    });
  });
  root.querySelectorAll('.project-file-row[data-project-file]').forEach((row) => {
    const name = row.dataset.projectFile || '';
    const node = row.querySelector(':scope > .skill-tree-node') || row;
    node.addEventListener('click', async (e) => {
      if (e.target.closest('[data-action="project-file-menu"]')) {
        e.stopPropagation();
        _projectLibrarySelectionFor(name);
        _openProjectFileMenu(e.target.closest('[data-action="project-file-menu"]'), name);
        return;
      }
      if (e.target.closest('[data-action="project-file-reprocess"]')) {
        e.stopPropagation();
        await _reprocessProjectFile(name);
        return;
      }
      e.stopPropagation();
      if (_selectProjectLibraryEntry(name, e)) return;
      await _openProjectFile(name);
    });
  });

  root.querySelectorAll('.ctx-tree-wrap[data-type]').forEach((row) => {
    const kind = row.dataset.type || '';
    const rel = kind === 'dir'
      ? (row.dataset.projectDir || '')
      : (row.dataset.projectFile || '');
    const node = row.querySelector(':scope > .skill-tree-node');
    if (!rel || !node) return;
    row.addEventListener('dragstart', (e) => {
      e.stopPropagation();
      e.dataTransfer.setData(PROJECT_LIBRARY_INTERNAL_DRAG_TYPE, rel);
      e.dataTransfer.effectAllowed = 'move';
      row.classList.add('is-dragging');
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('is-dragging');
      _clearProjectLibraryDropHighlights(root);
    });
    if (kind !== 'dir') return;
    const hover = (e) => {
      const dragKind = _projectLibraryDragKind(e.dataTransfer);
      if (!dragKind) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = dragKind === 'internal' ? 'move' : 'copy';
      if (dragKind === 'external') _clearProjectLibraryDropHighlights(root);
      node.classList.add('is-drag-over');
    };
    node.addEventListener('dragover', hover);
    node.addEventListener('dragenter', hover);
    node.addEventListener('dragleave', (e) => {
      if (e.currentTarget.contains(e.relatedTarget)) return;
      node.classList.remove('is-drag-over');
    });
    node.addEventListener('drop', async (e) => {
      if (!_projectLibraryDragKind(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      _clearProjectLibraryDropHighlights(root);
      await _handleProjectLibraryDrop(e.dataTransfer, rel);
    });
  });

  if (!root.dataset.projectDropRootBound) {
    root.dataset.projectDropRootBound = '1';
    root.addEventListener('dragover', (e) => {
      const dragKind = _projectLibraryDragKind(e.dataTransfer);
      if (!dragKind) return;
      const overEntry = e.target.closest('.ctx-tree-wrap');
      if (dragKind === 'internal' && overEntry) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = dragKind === 'internal' ? 'move' : 'copy';
      if (dragKind === 'external') {
        _showProjectLibraryExternalDropTarget(root, _projectLibraryExternalDropTargetDir(e.target));
      } else {
        root.classList.add('is-root-drag-over');
      }
    });
    root.addEventListener('dragleave', (e) => {
      if (e.currentTarget.contains(e.relatedTarget)) return;
      _clearProjectLibraryDropHighlights(root);
    });
    root.addEventListener('drop', async (e) => {
      const dragKind = _projectLibraryDragKind(e.dataTransfer);
      if (!dragKind) return;
      const overEntry = e.target.closest('.ctx-tree-wrap');
      if (dragKind === 'internal' && overEntry) return;
      e.preventDefault();
      e.stopPropagation();
      const targetDir = dragKind === 'external'
        ? _projectLibraryExternalDropTargetDir(e.target)
        : '';
      _clearProjectLibraryDropHighlights(root);
      await _handleProjectLibraryDrop(e.dataTransfer, targetDir);
    });
  }
}

async function _resolveProjectFilePath(name) {
  if (!_projectDetailPid || !name) return null;
  try {
    const res = await window.orkas.invoke('projects.files.absPath', {
      projectId: _projectDetailPid,
      name,
    });
    if (!res?.ok || !res.path) throw new Error(res?.error || 'not_found');
    return res.path;
  } catch (err) {
    _projectDetailLog.warn('resolve project file failed', err);
    return null;
  }
}

async function _openProjectFile(name, options = {}) {
  if (!_projectDetailPid || !name) return;
  const row = _findProjectFileRow(name);
  const kind = row?.dataset?.projectFileKind || '';

  _projectLibraryActiveName = name;
  _markProjectLibraryActive();
  try {
    if (kind === 'text') return await _showProjectTextViewer(name);
    if (kind === 'image') return await _showProjectImageViewer(name);
    if (kind === 'pdf') return await _showProjectPdfViewer(name);
    if (kind === 'docx' || kind === 'spreadsheet' || kind === 'presentation') {
      return await _showProjectOfficeViewer(name);
    }
    return await _showProjectBinaryViewer(name, kind || 'other');
  } catch (err) {
    _projectDetailLog.warn('open project file failed', err);
    if (typeof uiAlert === 'function') uiAlert(t('contexts.read_failed'));
  }
}

function _projectFileExt(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  return i >= 0 ? s.slice(i).toLowerCase() : '';
}

function _projectUiIconHtml(name, className) {
  if (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function') {
    return window.uiIconHtml(name, className);
  }
  return '';
}

function _projectChatMediaLocalUrl(absPath) {
  if (typeof _chatMediaLocalUrl === 'function') return _chatMediaLocalUrl(absPath);
  let p = String(absPath || '');
  if (p.includes('\\')) p = p.replace(/\\/g, '/');
  if (p.startsWith('/')) p = p.slice(1);
  return `chat-media://local/${encodeURI(p)}`;
}

function _markProjectLibraryActive() {
  document.querySelectorAll('#project-files-list .project-file-row').forEach((row) => {
    const active = (row.dataset.projectFile || '') === _projectLibraryActiveName;
    row.querySelector(':scope > .skill-tree-node')?.classList.toggle('active', active);
  });
}

function _captureProjectLibraryViewerScope() {
  const seq = _projectLibraryViewerSeq;
  const projectId = _projectDetailPid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  return () => seq === _projectLibraryViewerSeq && projectId === _projectDetailPid
    && account === (typeof currentUserId === 'string' ? currentUserId : '');
}

function _prepProjectLibraryViewer(name) {
  _projectLibraryViewerSeq += 1;
  if (_projectOfficeBlobUrl) {
    try { URL.revokeObjectURL(_projectOfficeBlobUrl); } catch (_) { /* ignore */ }
    _projectOfficeBlobUrl = null;
  }
  if (_projectLibraryMveController) {
    try { _projectLibraryMveController.destroy(); } catch (_) { /* ignore */ }
    _projectLibraryMveController = null;
  }
  const modal = document.getElementById('project-library-viewer-modal');
  const empty = document.getElementById('project-library-editor-empty');
  const wrap = document.getElementById('project-library-viewer-wrap');
  const pathEl = document.getElementById('project-library-editor-path');
  if (!wrap) return null;
  if (modal) {
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
  }
  if (empty) empty.style.display = 'none';
  wrap.style.display = 'flex';
  if (pathEl) pathEl.textContent = name;
  _markProjectLibraryActive();
  return {
    bodyEl: document.getElementById('project-library-viewer-body'),
    actionsEl: document.getElementById('project-library-viewer-actions'),
  };
}

function _clearProjectLibraryViewer() {
  _projectLibraryViewerSeq += 1;
  if (_projectLibraryMveController) {
    try { _projectLibraryMveController.destroy(); } catch (_) { /* ignore */ }
    _projectLibraryMveController = null;
  }
  if (_projectOfficeBlobUrl) {
    try { URL.revokeObjectURL(_projectOfficeBlobUrl); } catch (_) { /* ignore */ }
    _projectOfficeBlobUrl = null;
  }
  _projectLibraryActiveName = '';
  const modal = document.getElementById('project-library-viewer-modal');
  const empty = document.getElementById('project-library-editor-empty');
  const wrap = document.getElementById('project-library-viewer-wrap');
  if (modal) {
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  }
  if (empty) empty.style.display = 'flex';
  if (wrap) wrap.style.display = 'none';
  _markProjectLibraryActive();
}

async function _showProjectTextViewer(name) {
  const els = _prepProjectLibraryViewer(name);
  if (!els || !els.bodyEl || !els.actionsEl) return;
  const isCurrent = _captureProjectLibraryViewerScope();
  const res = await window.orkas.invoke('projects.files.readText', {
    projectId: _projectDetailPid,
    name,
  }).catch((err) => {
    if (isCurrent()) throw err;
    return null;
  });
  if (!isCurrent()) return;
  if (!res?.ok) throw new Error(res?.error || 'read_failed');
  if (typeof mountMdViewEdit !== 'function') {
    els.bodyEl.innerHTML = `<pre class="ctx-viewer-pre">${escapeHtml(res.content || '')}</pre>`;
    els.actionsEl.innerHTML = '';
    return;
  }
  const projectId = _projectDetailPid;
  const currentName = () => controller.getSource?.()?.name || name;
  const controller = mountMdViewEdit({
    bodyEl: els.bodyEl,
    actionsEl: els.actionsEl,
    source: { kind: 'project-file', projectId, name },
    initialContent: res.content || '',
    initialEditRevision: res.editRevision,
    initialDraft: _projectLibraryDrafts.get(name) || null,
    callbacks: {
      onDraftChange: (draft) => {
        if (draft === null) _projectLibraryDrafts.delete(currentName());
        else _projectLibraryDrafts.set(currentName(), draft);
      },
      onReveal: () => _revealProjectFile(currentName()),
      onDelete: () => _deleteProjectFileFromViewer(currentName()),
      onSaved: () => loadProjectDetail(projectId),
    },
  });
  _projectLibraryMveController = controller;
  els.bodyEl.scrollTop = 0;
}

async function _showProjectImageViewer(name) {
  const els = _prepProjectLibraryViewer(name);
  if (!els || !els.bodyEl || !els.actionsEl) return;
  const isCurrent = _captureProjectLibraryViewerScope();
  const res = await window.orkas.invoke('projects.files.image', {
    projectId: _projectDetailPid,
    name,
  }).catch((err) => {
    if (isCurrent()) throw err;
    return null;
  });
  if (!isCurrent()) return;
  if (!res?.ok) throw new Error(res?.error || 'read_failed');
  const src = `data:${res.mediaType};base64,${res.base64}`;
  const sizeKb = res.bytes ? ` · ${Math.round(res.bytes / 1024)}KB` : '';
  els.bodyEl.innerHTML = `
    <div class="ctx-viewer-image-wrap">
      <img class="ctx-viewer-image" src="${src}" alt="${escapeHtml(name)}"/>
      <div class="ctx-viewer-image-meta">${escapeHtml(name)}${sizeKb}</div>
    </div>
  `;
  _renderProjectLibraryViewerActions(els.actionsEl, name);
  els.bodyEl.scrollTop = 0;
}

async function _showProjectPdfViewer(name) {
  const els = _prepProjectLibraryViewer(name);
  if (!els || !els.bodyEl || !els.actionsEl) return;
  const isCurrent = _captureProjectLibraryViewerScope();
  const absPath = await _resolveProjectFilePath(name);
  if (!isCurrent()) return;
  if (!absPath) throw new Error('not_found');
  const src = _projectChatMediaLocalUrl(absPath);
  els.bodyEl.innerHTML = `<iframe class="ctx-viewer-pdf" src="${src}#toolbar=1&navpanes=0" title="${escapeHtml(name)}"></iframe>`;
  _renderProjectLibraryViewerActions(els.actionsEl, name);
}

async function _showProjectDocxViewer(name) {
  const els = _prepProjectLibraryViewer(name);
  if (!els || !els.bodyEl || !els.actionsEl) return;
  const isCurrent = _captureProjectLibraryViewerScope();
  const res = await window.orkas.invoke('projects.files.docxHtml', {
    projectId: _projectDetailPid,
    name,
  }).catch((err) => {
    if (isCurrent()) throw err;
    return null;
  });
  if (!isCurrent()) return;
  if (!res?.ok) throw new Error(res?.error || 'read_failed');
  els.bodyEl.innerHTML = `<div class="ctx-viewer-docx markdown-body">${res.html || `<p class="muted">${escapeHtml(t('contexts.viewer.docx_empty'))}</p>`}</div>`;
  _renderProjectLibraryViewerActions(els.actionsEl, name);
  els.bodyEl.scrollTop = 0;
}

function _projectOfficePreviewLoadingHtml() {
  return `<div class="office-preview-loading" role="status" aria-live="polite">
    <span class="office-preview-loading-spinner" aria-hidden="true"></span>
    <span class="office-preview-loading-label">${escapeHtml(t('common.loading'))}</span>
  </div>`;
}

async function _showProjectOfficeViewer(name) {
  const els = _prepProjectLibraryViewer(name);
  if (!els || !els.bodyEl || !els.actionsEl) return;
  const isCurrent = _captureProjectLibraryViewerScope();
  els.bodyEl.setAttribute('aria-busy', 'true');
  els.bodyEl.innerHTML = _projectOfficePreviewLoadingHtml();
  els.actionsEl.innerHTML = '';
  try {
    const res = await window.orkas.invoke('projects.files.officeHtml', {
      projectId: _projectDetailPid,
      name,
    });
    if (!isCurrent()) return;
    if (!res?.ok) throw new Error(res?.error || 'read_failed');
    if (_projectOfficeBlobUrl) {
      try { URL.revokeObjectURL(_projectOfficeBlobUrl); } catch (_) { /* ignore */ }
    }
    _projectOfficeBlobUrl = URL.createObjectURL(new Blob([String(res.html || '')], { type: 'text/html;charset=utf-8' }));
    const style = res.previewHeight ? ` style="height:${Math.max(120, Number(res.previewHeight) || 0)}px"` : '';
    const sandbox = res.allowScripts === true ? 'allow-scripts' : '';
    els.bodyEl.innerHTML = `<iframe class="ctx-viewer-office" sandbox="${sandbox}" src="${_projectOfficeBlobUrl}"${style} title="${escapeHtml(name)}"></iframe>`;
    _renderProjectLibraryViewerActions(els.actionsEl, name);
    els.bodyEl.scrollTop = 0;
  } catch (err) {
    if (!isCurrent()) return;
    els.bodyEl.innerHTML = `<div class="ctx-viewer-msg">${escapeHtml(t('contexts.read_failed'))}</div>`;
    throw err;
  } finally {
    if (isCurrent()) els.bodyEl.removeAttribute('aria-busy');
  }
}

async function _showProjectBinaryViewer(name, kind) {
  const els = _prepProjectLibraryViewer(name);
  if (!els || !els.bodyEl || !els.actionsEl) return;
  const kindLabel = t(`contexts.viewer.kind_${kind}`) || kind.toUpperCase();
  const icon = (typeof window !== 'undefined' && typeof window.fileKindIconHtml === 'function')
    ? window.fileKindIconHtml(name, kind)
    : _projectUiIconHtml('file', 'chat-file-kind-icon');
  els.bodyEl.innerHTML = `
    <div class="ctx-viewer-binary">
      <div class="ctx-viewer-binary-icon">${icon}</div>
      <div class="ctx-viewer-binary-name">${escapeHtml(name)}</div>
      <div class="ctx-viewer-binary-hint">${escapeHtml(t('contexts.viewer.binary_hint', { kind: kindLabel }))}</div>
      <button class="btn btn-primary" id="project-viewer-reveal-big">${escapeHtml(t('contexts.viewer.open_system'))}</button>
    </div>
  `;
  _renderProjectLibraryViewerActions(els.actionsEl, name);
  els.bodyEl.querySelector('#project-viewer-reveal-big')?.addEventListener('click', () => _revealProjectFile(name));
  await _revealProjectFile(name);
}

function _renderProjectLibraryViewerActions(actionsEl, name) {
  if (!actionsEl) return;
  actionsEl.innerHTML = `
    <button class="btn btn-sm" data-action="project-viewer-reveal">${escapeHtml(t('contexts.viewer.open_system'))}</button>
    <button class="btn btn-sm btn-danger" data-action="project-viewer-delete">${escapeHtml(t('contexts.viewer.delete'))}</button>
  `;
  actionsEl.querySelector('[data-action="project-viewer-reveal"]')?.addEventListener('click', () => _revealProjectFile(name));
  actionsEl.querySelector('[data-action="project-viewer-delete"]')?.addEventListener('click', () => _deleteProjectFileFromViewer(name));
}

async function _deleteProjectFileFromViewer(name) {
  await _deleteProjectFile(name);
}

async function _revealProjectFile(name) {
  if (!_projectDetailPid || !name) return;
  const absPath = await _resolveProjectFilePath(name);
  if (!absPath) return;
  try {
    const res = await window.orkas.invoke('workspace.revealPath', {
      path: absPath,
      projectId: _projectDetailPid,
    });
    if (!res?.ok) throw new Error(res?.error || 'reveal_failed');
  } catch (err) {
    _projectDetailLog.warn('reveal project file failed', err);
    if (typeof uiAlert === 'function') uiAlert(t('project.files.reveal_failed'));
  }
}

async function _reprocessProjectFile(name) {
  if (!_projectDetailPid || !name) return;
  const projectId = _projectDetailPid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const isAccountCurrent = () => account === (typeof currentUserId === 'string' ? currentUserId : '');
  const isCurrent = () => projectId === _projectDetailPid && isAccountCurrent();
  try {
    _projectKbStatusByName[name] = {
      ...(_projectKbStatusByName[name] || {}),
      status: 'pending',
    };
    _updateProjectFileKbChip(name);
    _scheduleProjectKbStatusRefreshIfNeeded();
    const res = await window.orkas.invoke('projects.files.reprocess', {
      projectId,
      name,
    });
    if (!isAccountCurrent()) return;
    if (!res?.ok) throw res || new Error('reprocess_failed');
  } catch (err) {
    if (!isAccountCurrent()) return;
    const failure = _projectDetailFailure(err, 'reprocess_failed');
    _projectLogFailure('project_file_reprocess', failure);
    _projectDetailLog.warn('reprocess project file failed', err);
    if (isCurrent() && typeof uiAlert === 'function') uiAlert(t('project.files.reprocess_failed'));
  }
}

async function _deleteProjectFile(name) {
  if (!_projectDetailPid || !name) return;
  const projectId = _projectDetailPid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const isAccountCurrent = () => account === (typeof currentUserId === 'string' ? currentUserId : '');
  const isCurrent = () => projectId === _projectDetailPid && isAccountCurrent();
  const row = _findProjectFileRow(name);
  const isDir = !!_findProjectDirRow(name);
  const kind = isDir ? 'dir' : (row?.dataset?.projectFileKind || '');
  if (typeof uiConfirm !== 'function') return;
  const prompt = isDir
    ? t('contexts.dir.del_confirm', { name: _projectBasename(name) })
    : t('contexts.file.del_confirm', { name: _projectBasename(name) });
  if (!(await uiConfirm(prompt))) return;
  if (!isCurrent()) return;
  let res;
  try {
    res = await window.orkas.invoke('projects.files.delete', {
      projectId,
      name,
    });
    if (!res?.ok) throw res || new Error('delete_failed');
  } catch (err) {
    if (!isAccountCurrent()) return;
    const failure = _projectDetailFailure(err, 'delete_failed');
    _projectLogFailure('project_file_delete', { file_kind: kind || 'other', ...failure });
    _projectDetailLog.warn('delete project file failed', err);
    if (isCurrent() && typeof uiAlert === 'function') uiAlert(t('project.files.delete_failed'));
    return;
  }

  if (!isAccountCurrent()) return;
  try {
    if (!isCurrent()) return;
    // The local delete is committed. Update this rail immediately and reject
    // older tree responses, without reloading unrelated project cards.
    _projectLibraryRevision += 1;
    const removed = (rel) => rel === name || rel.startsWith(`${name}/`);
    const prune = (nodes) => nodes.filter(node => !removed(_projectLibraryRel(node)))
      .map(node => node.type === 'dir' ? { ...node, children: prune(node.children || []) } : node);
    if (_projectDetailMeta) _projectDetailMeta.files = prune(_projectDetailMeta.files || []);
    for (const key of Array.from(_projectLibraryDrafts.keys())) {
      if (removed(key)) _projectLibraryDrafts.delete(key);
    }
    for (const key of Array.from(_projectLibraryExpanded)) {
      if (removed(key)) _projectLibraryExpanded.delete(key);
    }
    if (_projectLibraryActiveName === name || _projectLibraryActiveName.startsWith(`${name}/`)) {
      _clearProjectLibraryViewer();
    }
    _renderProjectFiles(_projectDetailMeta?.files || []);
    _bindProjectFileRows();
    if (typeof hydrateUiIcons === 'function') hydrateUiIcons(document.getElementById('project-files-list'));
  } catch (err) {
    _projectDetailLog.warn('refresh after project file delete failed', err);
  }
}

function _projectFileMenuItemsFor(name) {
  const row = _findProjectFileRow(name);
  const kind = row?.dataset?.projectFileKind || '';
  const items = [];
  if (kind === 'text') items.push({ action: 'edit', label: t('contexts.menu.edit') });
  items.push({ action: 'rename', label: t('contexts.menu.rename') });
  items.push({ action: 'delete', label: t('contexts.menu.delete'), danger: true });
  items.push({ action: 'ask_commander', label: t('contexts.menu.ask_commander'), dividerBefore: true });
  items.push({ action: 'organize', label: t('contexts.transfer.title') });
  items.push({ action: 'reveal', label: t('project.files.reveal'), dividerBefore: true });
  return items;
}

function _projectLibraryRootMenuItems() {
  return [
    { action: 'new_text', label: t('contexts.menu.new_text') },
    { action: 'new_folder', label: t('contexts.menu.new_folder') },
    { action: 'upload', label: t('contexts.menu.upload') },
  ];
}

function _projectDirMenuItemsFor() {
  return [
    { action: 'new_text', label: t('contexts.menu.new_text') },
    { action: 'new_folder', label: t('contexts.menu.new_folder') },
    { action: 'upload', label: t('contexts.menu.upload') },
    { action: 'organize', label: t('contexts.transfer.title'), dividerBefore: true },
    { action: 'rename', label: t('contexts.menu.rename') },
    { action: 'delete', label: t('contexts.menu.delete'), danger: true, dividerBefore: true },
  ];
}

function _projectLibraryMenuItemsHtml(items) {
  return items.map((it) => `
    ${it.dividerBefore ? '<div class="ctx-row-menu-divider" role="separator"></div>' : ''}
    <div class="ctx-row-menu-item${it.danger ? ' is-danger' : ''}" data-action="${escapeHtml(it.action)}">${escapeHtml(it.label)}</div>
  `).join('');
}

function _openProjectLibraryRootMenu(anchorBtn) {
  let menu = document.getElementById('project-file-row-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'project-file-row-menu';
    menu.className = 'ctx-row-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  const sameAnchor = menu.dataset.kind === 'root' && menu.style.display !== 'none';
  if (sameAnchor) { _closeProjectFileMenu(); return; }
  _closeProjectFileMenu();
  menu.innerHTML = _projectLibraryMenuItemsHtml(_projectLibraryRootMenuItems());
  menu.dataset.kind = 'root';
  anchorBtn.closest('.contexts-section-header')?.classList.add('is-menu-open');
  _positionProjectFileMenu(menu, anchorBtn);
  for (const item of menu.querySelectorAll('.ctx-row-menu-item')) {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = item.dataset.action;
      _closeProjectFileMenu();
      await _runProjectLibraryRootAction(action);
    });
  }
  setTimeout(() => {
    document.addEventListener('mousedown', _onProjectFileMenuOutside, true);
    document.addEventListener('keydown', _onProjectFileMenuKeyDown, true);
    window.addEventListener('resize', _closeProjectFileMenu, { once: true });
  }, 0);
}

function _openProjectFileMenu(anchorBtn, name) {
  let menu = document.getElementById('project-file-row-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'project-file-row-menu';
    menu.className = 'ctx-row-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  const sameAnchor = menu.dataset.fileName === name && menu.style.display !== 'none';
  if (sameAnchor) { _closeProjectFileMenu(); return; }
  _closeProjectFileMenu();

  const items = _projectFileMenuItemsFor(name);
  menu.innerHTML = _projectLibraryMenuItemsHtml(items);
  menu.dataset.fileName = name;
  delete menu.dataset.dirName;

  const srcRow = anchorBtn.closest('.project-file-row');
  for (const r of document.querySelectorAll('.is-menu-open')) r.classList.remove('is-menu-open');
  if (srcRow) srcRow.classList.add('is-menu-open');

  _positionProjectFileMenu(menu, anchorBtn);
  for (const item of menu.querySelectorAll('.ctx-row-menu-item')) {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = item.dataset.action;
      _closeProjectFileMenu();
      await _runProjectFileMenuAction(action, name);
    });
  }
  setTimeout(() => {
    document.addEventListener('mousedown', _onProjectFileMenuOutside, true);
    document.addEventListener('keydown', _onProjectFileMenuKeyDown, true);
    window.addEventListener('resize', _closeProjectFileMenu, { once: true });
  }, 0);
}

function _openProjectDirMenu(anchorBtn, name) {
  let menu = document.getElementById('project-file-row-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'project-file-row-menu';
    menu.className = 'ctx-row-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  const sameAnchor = menu.dataset.dirName === name && menu.style.display !== 'none';
  if (sameAnchor) { _closeProjectFileMenu(); return; }
  _closeProjectFileMenu();

  const items = _projectDirMenuItemsFor(name);
  menu.innerHTML = _projectLibraryMenuItemsHtml(items);
  menu.dataset.dirName = name;
  delete menu.dataset.fileName;

  const srcRow = anchorBtn.closest('.project-dir-row');
  for (const r of document.querySelectorAll('.is-menu-open')) r.classList.remove('is-menu-open');
  if (srcRow) srcRow.classList.add('is-menu-open');

  _positionProjectFileMenu(menu, anchorBtn);
  for (const item of menu.querySelectorAll('.ctx-row-menu-item')) {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = item.dataset.action;
      _closeProjectFileMenu();
      await _runProjectDirMenuAction(action, name);
    });
  }
  setTimeout(() => {
    document.addEventListener('mousedown', _onProjectFileMenuOutside, true);
    document.addEventListener('keydown', _onProjectFileMenuKeyDown, true);
    window.addEventListener('resize', _closeProjectFileMenu, { once: true });
  }, 0);
}

function _positionProjectFileMenu(menuEl, anchorEl) {
  menuEl.style.display = 'block';
  menuEl.style.left = '-9999px';
  menuEl.style.top = '-9999px';
  const rect = anchorEl.getBoundingClientRect();
  const menuRect = menuEl.getBoundingClientRect();
  const margin = 8;
  const gap = 4;
  let left = rect.right - menuRect.width;
  if (left < margin) left = margin;
  if (left + menuRect.width > window.innerWidth - margin) {
    left = window.innerWidth - menuRect.width - margin;
  }
  const below = rect.bottom + gap + menuRect.height <= window.innerHeight - margin;
  const top = below ? rect.bottom + gap : Math.max(margin, rect.top - menuRect.height - gap);
  menuEl.style.left = `${left}px`;
  menuEl.style.top = `${top}px`;
}

function _closeProjectFileMenu() {
  const menu = document.getElementById('project-file-row-menu');
  if (menu) {
    menu.style.display = 'none';
    delete menu.dataset.fileName;
    delete menu.dataset.dirName;
    delete menu.dataset.kind;
  }
  document.querySelectorAll('.project-file-row.is-menu-open, .project-dir-row.is-menu-open')
    .forEach((row) => row.classList.remove('is-menu-open'));
  document.querySelectorAll('#project-library-root-menu-btn')
    .forEach((btn) => btn.closest('.contexts-section-header')?.classList.remove('is-menu-open'));
  document.removeEventListener('mousedown', _onProjectFileMenuOutside, true);
  document.removeEventListener('keydown', _onProjectFileMenuKeyDown, true);
  window.removeEventListener('resize', _closeProjectFileMenu);
}

function _onProjectFileMenuOutside(ev) {
  const menu = document.getElementById('project-file-row-menu');
  if (!menu || menu.style.display === 'none') return;
  if (menu.contains(ev.target)) return;
  if (ev.target && ev.target.closest && ev.target.closest('.project-file-menu-btn, #project-library-root-menu-btn')) return;
  _closeProjectFileMenu();
}

function _onProjectFileMenuKeyDown(ev) {
  if (ev.key === 'Escape') _closeProjectFileMenu();
}

async function _runProjectFileMenuAction(action, name) {
  if (action === 'open') await _openProjectFile(name);
  else if (action === 'edit') await _editProjectFile(name);
  else if (action === 'reveal') await _revealProjectFile(name);
  else if (action === 'rename') await _renameProjectFile(name);
  else if (action === 'delete') await _deleteProjectFile(name);
  else if (action === 'organize') await _openProjectLibraryTransfer(_projectLibrarySelectionFor(name), 'menu');
  else if (action === 'ask_commander') await _askProjectFileCommander(name);
}

// The project composer's per-project draft attachment pool cid.
function _projectChatDraftCid(pid) {
  return 'projchat-' + pid;
}

async function _askProjectFileCommander(name) {
  if (!_projectDetailPid || !name) return;
  if (typeof ensureModelConfigured === 'function' && !ensureModelConfigured()) return;
  const pid = _projectDetailPid;
  try {
    await window.attachKbFileToDraft(
      'projects.files.attachToDraft',
      { projectId: pid, name },
      _projectChatDraftCid(pid),
      () => {
        if (typeof setView === 'function') setView('project', pid);
        document.getElementById('project-chat-input')?.focus();
      },
    );
  } catch (_) {
    if (typeof uiAlert === 'function') await uiAlert(t('contexts.ask_commander_failed'));
  }
}

async function _runProjectDirMenuAction(action, name) {
  if (action === 'upload') {
    await _uploadProjectFilesNative(name || '');
    return;
  }
  if (action === 'new_text') await _createProjectTextFile(name);
  else if (action === 'new_folder') await _createProjectDir(name);
  else if (action === 'organize') await _openProjectLibraryTransfer(_projectLibrarySelectionFor(name), 'menu');
  else if (action === 'rename') await _renameProjectFile(name);
  else if (action === 'delete') await _deleteProjectFile(name);
}

async function _runProjectLibraryRootAction(action) {
  if (action === 'upload') {
    await _uploadProjectFilesNative('');
    return;
  }
  if (action === 'new_text') {
    await _createProjectTextFile('');
  }
  if (action === 'new_folder') {
    await _createProjectDir('');
  }
}

async function _openProjectLibraryTransfer(paths, entryPoint) {
  if (!_projectDetailPid || !window.LibraryTransfer?.open || !paths?.length) return;
  const sourceProjectId = _projectDetailPid;
  const generation = _projectLibraryScopeGeneration;
  const owner = typeof currentUserId === 'string' ? currentUserId : '';
  const isCurrent = () => _projectDetailPid === sourceProjectId && _projectLibraryScopeGeneration === generation
    && (typeof currentUserId === 'string' ? currentUserId : '') === owner;
  if (!await window.LibraryTransfer.confirmUnsaved({
    paths,
    drafts: _projectLibraryDrafts,
    getActivePath: () => _projectLibraryActiveName,
    getController: () => _projectLibraryMveController,
    openFile: async (name) => {
      _projectLibraryActiveName = name;
      await _showProjectTextViewer(name);
    },
    isCurrent,
  }) || !isCurrent()) return;
  await window.LibraryTransfer.open({
    source: { scope: 'project', projectId: sourceProjectId },
    paths,
    entryPoint,
    onComplete: async (result) => {
      if (!isCurrent()) return;
      const successful = (result.results || []).filter((row) => row.ok);
      if (result.mode === 'move') {
        const staysInProject = result.destination?.scope === 'project'
          && result.destination.projectId === sourceProjectId;
        for (const row of successful) {
          if (staysInProject) {
            _applyProjectLibraryPathChange(row.source, row.destination, result.destination.dir || '');
            continue;
          }
          for (const key of Array.from(_projectLibraryDrafts.keys())) {
            if (key === row.source || key.startsWith(`${row.source}/`)) _projectLibraryDrafts.delete(key);
          }
          if (_projectLibraryActiveName === row.source || _projectLibraryActiveName.startsWith(`${row.source}/`)) {
            _clearProjectLibraryViewer();
          }
        }
      }
      _projectLibrarySelected.clear();
      _projectLibrarySelectionAnchor = null;
      await loadProjectDetail(sourceProjectId);
    },
  });
}

async function _createProjectTextFile(parentDir = '') {
  if (!_projectDetailPid) return;
  const projectId = _projectDetailPid;
  const stem = t('contexts.new.untitled_stem');
  const fullPath = _projectJoinPath(parentDir, `${stem}.md`);
  let createdName = fullPath;
  try {
    const res = await window.orkas.invoke('projects.files.createText', {
      projectId,
      name: fullPath,
    });
    if (!res?.ok) throw res || new Error('create_failed');
    createdName = res.info?.relPath || res.info?.name || fullPath;
  } catch (err) {
    const failure = _projectDetailFailure(err, 'create_text_failed');
    _projectLogFailure('project_file_create_text', { has_target_dir: !!parentDir, ...failure });
    _projectDetailLog.warn('create project text failed', err);
    if (typeof uiAlert === 'function') uiAlert(t('contexts.file.create_failed'));
    return;
  }
  try {
    if (parentDir) _projectLibraryExpanded.add(parentDir);
    _projectLibraryActiveName = createdName;
    if (projectId === _projectDetailPid) await loadProjectDetail(projectId);
    if (projectId === _projectDetailPid) await _openProjectFile(createdName);
    if (_projectLibraryMveController) _projectLibraryMveController.setMode('edit');
  } catch (err) {
    _projectDetailLog.warn('open created project text failed', err);
  }
}

async function _createProjectDir(parentDir = '') {
  if (!_projectDetailPid || typeof uiPrompt !== 'function') return;
  const projectId = _projectDetailPid;
  const nameRaw = (await uiPrompt(t('contexts.menu.new_folder'), '') || '').trim();
  if (!nameRaw) return;
  if (nameRaw.includes('/') || nameRaw.includes('..') || nameRaw.includes('\\')) {
    if (typeof uiAlert === 'function') await uiAlert(t('contexts.new.bad_chars'));
    return;
  }
  const rel = _projectJoinPath(parentDir, nameRaw);
  let createdPath = rel;
  try {
    const res = await window.orkas.invoke('projects.files.mkdir', {
      projectId,
      path: rel,
    });
    if (!res?.ok) throw res || new Error('create_failed');
    createdPath = res.path || rel;
  } catch (err) {
    const failure = _projectDetailFailure(err, 'create_folder_failed');
    _projectLogFailure('project_folder_create', { has_target_dir: !!parentDir, ...failure });
    _projectDetailLog.warn('create project folder failed', err);
    if (typeof uiAlert === 'function') uiAlert(t('contexts.dir.create_failed'));
    return;
  }
  try {
    if (parentDir) _projectLibraryExpanded.add(parentDir);
    _projectLibraryExpanded.add(createdPath);
    if (projectId === _projectDetailPid) await loadProjectDetail(projectId);
  } catch (err) {
    _projectDetailLog.warn('refresh after project folder create failed', err);
  }
}

async function _editProjectFile(name) {
  if (!name) return;
  await _openProjectFile(name);
  if (_projectLibraryMveController) _projectLibraryMveController.setMode('edit');
}

function _applyProjectLibraryPathChange(oldName, nextName, targetDir = '') {
  for (const [key, val] of Array.from(_projectLibraryDrafts.entries())) {
    if (key === oldName) {
      _projectLibraryDrafts.set(nextName, val);
      _projectLibraryDrafts.delete(key);
    } else if (key.startsWith(`${oldName}/`)) {
      _projectLibraryDrafts.set(`${nextName}${key.slice(oldName.length)}`, val);
      _projectLibraryDrafts.delete(key);
    }
  }
  for (const expanded of Array.from(_projectLibraryExpanded)) {
    if (expanded === oldName || expanded.startsWith(`${oldName}/`)) {
      _projectLibraryExpanded.delete(expanded);
      _projectLibraryExpanded.add(`${nextName}${expanded.slice(oldName.length)}`);
    }
  }
  if (targetDir) _projectLibraryExpanded.add(targetDir);
  if (_projectLibraryActiveName === oldName || _projectLibraryActiveName.startsWith(`${oldName}/`)) {
    _projectLibraryActiveName = `${nextName}${_projectLibraryActiveName.slice(oldName.length)}`;
    const pathEl = document.getElementById('project-library-editor-path');
    if (pathEl) pathEl.textContent = _projectLibraryActiveName;
    if (_projectLibraryMveController?.setSource) {
      _projectLibraryMveController.setSource({
        kind: 'project-file',
        projectId: _projectDetailPid,
        name: _projectLibraryActiveName,
      });
    }
  }
}

function _flashProjectLibraryMovedEntry(name) {
  const row = _findProjectFileRow(name) || _findProjectDirRow(name);
  const node = row?.querySelector(':scope > .skill-tree-node');
  if (!node) return;
  node.scrollIntoView?.({ block: 'nearest' });
  node.classList.remove('is-move-complete');
  requestAnimationFrame(() => node.classList.add('is-move-complete'));
  setTimeout(() => node.classList.remove('is-move-complete'), 1500);
}

function _projectMoveTargetLabel(targetDir) {
  if (!targetDir) return t('contexts.root_label');
  return _projectBasename(targetDir) || t('contexts.root_label');
}

async function _handleProjectLibraryMove(srcName, targetDir) {
  if (!_projectDetailPid || !srcName) return;
  const projectId = _projectDetailPid;
  const base = _projectBasename(srcName);
  const next = _projectJoinPath(targetDir, base);
  if (next === srcName) return;
  if (targetDir === srcName || targetDir.startsWith(`${srcName}/`)) {
    if (typeof uiAlert === 'function') await uiAlert(t('contexts.dnd.invalid_self'));
    return;
  }
  const row = _findProjectFileRow(srcName) || _findProjectDirRow(srcName);
  const entryType = row?.dataset?.type || 'file';
  let actual = next;
  try {
    const res = await window.orkas.invoke('projects.files.rename', {
      projectId,
      oldName: srcName,
      name: next,
    });
    if (!res?.ok) throw res || new Error('move_failed');
    actual = res.name || next;
  } catch (err) {
    const failure = _projectDetailFailure(err, 'move_failed');
    _projectLogFailure('project_file_move', {
      entry_type: entryType,
      has_target_dir: !!targetDir,
      ...failure,
    });
    _projectDetailLog.warn('move project library entry failed', err);
    if (typeof uiAlert === 'function') {
      const message = failure.error_code === 'target_exists'
        ? t('contexts.dnd.target_exists', { name: base })
        : t('contexts.dnd.move_failed');
      await uiAlert(message);
    }
    return;
  }
  try {
    _applyProjectLibraryPathChange(srcName, actual, targetDir);
    if (projectId === _projectDetailPid) await loadProjectDetail(projectId);
    _flashProjectLibraryMovedEntry(actual);
    if (typeof uiToast === 'function') {
      uiToast(t('contexts.dnd.moved_to', { target: _projectMoveTargetLabel(targetDir) }), { variant: 'success' });
    }
  } catch (err) {
    _projectDetailLog.warn('refresh after project library move failed', err);
  }
}

async function _renameProjectFile(name) {
  if (!_projectDetailPid || !name || typeof uiPrompt !== 'function') return;
  const projectId = _projectDetailPid;
  const base = _projectBasename(name);
  const parentDir = _projectDirname(name);
  const nextBase = (await uiPrompt(t('project.files.rename_prompt'), base) || '').trim();
  if (!nextBase || nextBase === base) return;
  if (nextBase.includes('/') || nextBase.includes('..') || nextBase.includes('\\')) {
    if (typeof uiAlert === 'function') await uiAlert(t('contexts.entry.rename_bad_name'));
    return;
  }
  const next = _projectJoinPath(parentDir, nextBase);
  const row = _findProjectFileRow(name);
  const kind = row?.dataset?.projectFileKind || '';
  let failureKey = 'contexts.entry.rename_failed';
  let actual = next;
  try {
    const res = await window.orkas.invoke('projects.files.rename', {
      projectId,
      oldName: name,
      name: next,
    });
    if (!res?.ok) {
      if (res?.error === 'target_exists') failureKey = 'contexts.entry.rename_target_exists';
      throw res || new Error('rename_failed');
    }
    actual = res.name || next;
  } catch (err) {
    const failure = _projectDetailFailure(err, 'rename_file_failed');
    _projectLogFailure('project_file_rename', { file_kind: kind || 'other', ...failure });
    _projectDetailLog.warn('rename project file failed', err);
    if (typeof uiAlert === 'function') uiAlert(t(failureKey));
    return;
  }
  try {
    _applyProjectLibraryPathChange(name, actual, parentDir);
    if (projectId === _projectDetailPid) await loadProjectDetail(projectId);
  } catch (err) {
    _projectDetailLog.warn('refresh after project file rename failed', err);
  }
}

function _updateProjectFileKbChip(name) {
  const row = _findProjectFileRow(name);
  if (!row) return;
  const existing = row.querySelector('.ctx-kb-chip');
  const html = _projectKbStatusChipHtml(name);
  if (existing) {
    if (html) existing.outerHTML = html;
    else existing.remove();
  } else if (html) {
    const menuBtn = row.querySelector('.project-file-menu-btn');
    if (menuBtn) menuBtn.insertAdjacentHTML('beforebegin', html);
  }
  row.querySelector('[data-action="project-file-reprocess"]')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    await _reprocessProjectFile(name);
  });
}

function _applyProjectKbEvent(ev) {
  if (!ev || ev.projectId !== _projectDetailPid) return;
  const name = ev.name || ev.relPath;
  if (!name) return;
  if (ev.status === 'deleted') {
    delete _projectKbStatusByName[name];
  } else {
    _projectKbStatusByName[name] = {
      status: ev.status,
      ...(ev.chunks != null ? { chunks: ev.chunks } : {}),
      ...(ev.error ? { error: ev.error } : {}),
      ...(ev.errorCode ? { errorCode: ev.errorCode } : {}),
      ...(ev.kind ? { kind: ev.kind } : {}),
    };
  }
  _updateProjectFileKbChip(name);
  _scheduleProjectKbStatusRefreshIfNeeded();
}

function _ensureProjectKbEventSubscription(pid) {
  if (!pid || !window.orkas || typeof window.orkas.stream !== 'function') return;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  if (_projectKbEventsHandle && _projectKbEventsPid === pid && _projectKbEventsScope?.account === account) return;
  _stopProjectKbEventSubscription();
  const scope = { pid, account };
  _projectKbEventsScope = scope;
  _projectKbEventsPid = pid;
  try {
    _projectKbEventsHandle = window.orkas.stream('project.kb.events', { projectId: pid }, (msg) => {
      if (_projectKbEventsScope !== scope || pid !== _projectDetailPid
          || account !== (typeof currentUserId === 'string' ? currentUserId : '')) return;
      if (msg?.type === 'event' && msg.event) _applyProjectKbEvent(msg.event);
    });
    _projectKbEventsHandle.promise.catch(() => {
      /* stream closes on navigation/cancel */
    }).finally(() => {
      if (_projectKbEventsScope === scope) {
        _projectKbEventsHandle = null;
        _projectKbEventsPid = '';
        _projectKbEventsScope = null;
      }
    });
  } catch (err) {
    _projectDetailLog.warn('subscribe project kb events failed', err);
    _projectKbEventsHandle = null;
    _projectKbEventsPid = '';
    _projectKbEventsScope = null;
  }
}

function _stopProjectKbEventSubscription() {
  const handle = _projectKbEventsHandle;
  // Invalidate callbacks before cancellation can synchronously deliver a final event.
  _projectKbEventsScope = null;
  _projectKbEventsHandle = null;
  _projectKbEventsPid = '';
  try { handle?.cancel?.(); } catch { /* ignore */ }
}

function _setProjectFilesStatus(text) {
  const status = document.getElementById('project-files-status');
  if (!status) return;
  const body = text || '';
  status.textContent = body;
  status.style.display = body ? '' : 'none';
}

function _projectUploadFailureMessage(rows) {
  const names = rows
    .map((row) => String((row && (row.name || row.targetName)) || '').trim())
    .filter(Boolean);
  return names.length
    ? t('contexts.upload_failed', { list: names.join('\n') })
    : t('contexts.upload_failed_generic');
}

function _projectUploadHasHiddenPath(file) {
  const name = String(file?.webkitRelativePath || file?.name || '');
  return name.split('/').some((part) => part.startsWith('.'));
}

function _projectUploadIsSupported(file) {
  return PROJECT_LIBRARY_ALLOWED_EXTS.includes(_projectFileExt(file?.name || ''));
}

async function _runProjectUploadPool(items, worker, concurrency = 3) {
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex];
      nextIndex += 1;
      await worker(item);
    }
  }));
}

async function _uploadProjectFiles(fileList, targetDir = '', source = 'drop') {
  if (!_projectDetailPid || !fileList || !fileList.length) return;
  const uploadProjectId = _projectDetailPid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const isAccountCurrent = () => account === (typeof currentUserId === 'string' ? currentUserId : '');
  const isCurrent = () => _projectDetailPid === uploadProjectId && isAccountCurrent();

  const files = Array.from(fileList).filter(Boolean);
  if (!files.length) return;
  if (targetDir) _projectLibraryExpanded.add(targetDir);
  _setProjectFilesStatus(t('project.files.uploading'));
  const hiddenRejected = files
    .filter((file) => _projectUploadHasHiddenPath(file))
    .map((file) => ({ name: file.name || '' }));
  const extRejected = files
    .filter((file) => !_projectUploadHasHiddenPath(file) && !_projectUploadIsSupported(file))
    .map((file) => ({ name: file.name || '' }));
  const uploadable = files.filter((file) => !_projectUploadHasHiddenPath(file) && _projectUploadIsSupported(file));
  const failed = [];
  try {
    await _runProjectUploadPool(uploadable, async (file) => {
      if (!isAccountCurrent()) return;
      try {
        const targetName = _projectJoinPath(targetDir, file.name || 'file');
        let res = null;
        if (window.orkas && typeof window.orkas.importLocalFiles === 'function') {
          const imported = await window.orkas.importLocalFiles('project', [file], {
            projectId: uploadProjectId,
            targetDir,
          });
          if (!isAccountCurrent()) return;
          if (imported && imported.ok === false) res = imported;
          else if (Array.isArray(imported && imported.files) && imported.files.length) res = imported.files[0];
        }
        // Browser-test/synthetic File fallback only. Real desktop files use
        // path-based async copy and never cross IPC as base64.
        if (!res) {
          if (Number(file.size || 0) > 8 * 1024 * 1024) {
            res = { ok: false, error: 'local file path unavailable' };
          } else {
            const buf = await file.arrayBuffer();
            if (!isAccountCurrent()) return;
            res = await window.orkas.invoke('projects.files.upload', {
              projectId: uploadProjectId,
              name: targetName,
              data: _arrayBufferToBase64(buf),
            });
          }
        }
        if (!res?.ok) failed.push({ name: file.name || '' });
      } catch (_) {
        failed.push({ name: file.name || '' });
      }
    });
  } finally {
    if (isCurrent()) _setProjectFilesStatus('');
  }
  if (!isAccountCurrent()) return;
  const rejectedCount = hiddenRejected.length + extRejected.length;
  const unsuccessfulCount = rejectedCount + failed.length;
  const uploadFailure = unsuccessfulCount
    ? {
      error_code: failed.length && rejectedCount
        ? 'multiple'
        : (rejectedCount ? 'files_rejected' : 'upload_failed'),
      error_type: rejectedCount && !failed.length ? 'validation' : 'operation',
    }
    : {};
  if (unsuccessfulCount) {
    _projectLogFailure('project_file_upload', {
      source,
      failed_count: unsuccessfulCount,
      ...uploadFailure,
    });
  }
  if (isCurrent() && extRejected.length && typeof uiAlert === 'function') {
    await uiAlert(t('contexts.upload_rejected', {
      list: extRejected.map((row) => row.name).join('\n'),
    }));
  }
  if (isCurrent() && hiddenRejected.length && typeof uiAlert === 'function') {
    await uiAlert(t('contexts.upload_hidden_rejected', {
      list: hiddenRejected.map((row) => row.name).join('\n'),
    }));
  }
  if (isCurrent() && failed.length && typeof uiAlert === 'function') {
    await uiAlert(_projectUploadFailureMessage(failed));
  }
  if (uploadable.length && isCurrent()) {
    try {
      await loadProjectDetail(uploadProjectId);
    } catch (err) {
      _projectDetailLog.warn('refresh project detail after upload failed', err);
    }
  }
}

async function _uploadProjectFilesNative(targetDir = '') {
  if (!_projectDetailPid) return;
  const uploadProjectId = _projectDetailPid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const isAccountCurrent = () => account === (typeof currentUserId === 'string' ? currentUserId : '');
  const isCurrent = () => _projectDetailPid === uploadProjectId && isAccountCurrent();

  if (targetDir) _projectLibraryExpanded.add(targetDir);
  _setProjectFilesStatus(t('project.files.uploading'));
  let data;
  try {
    data = await window.orkas.invoke('projects.files.pickAndUpload', {
      projectId: uploadProjectId,
      targetDir,
    });
  } catch (err) {
    if (!isAccountCurrent()) return;
    if (isCurrent()) _setProjectFilesStatus('');
    const failure = _projectDetailFailure(err, 'picker_failed');
    _projectLogFailure('project_file_upload', { source: 'picker', ...failure });
    if (isCurrent() && typeof uiAlert === 'function') {
      await uiAlert(t('contexts.upload_picker_failed'));
    }
    return;
  }
  if (!isAccountCurrent()) return;
  if (isCurrent()) _setProjectFilesStatus('');
  if (!data?.ok) {
    const failure = _projectDetailFailure(data, 'picker_failed');
    _projectLogFailure('project_file_upload', { source: 'picker', ...failure });
    if (isCurrent() && typeof uiAlert === 'function') await uiAlert(t('contexts.upload_picker_failed'));
    return;
  }
  if (data.cancelled) {
    return;
  }
  const rows = Array.isArray(data && data.files) ? data.files : [];
  const failed = rows.filter((r) => !r || r.ok === false);
  const pickerFailure = failed.length ? { error_code: 'upload_failed', error_type: 'operation' } : {};
  if (failed.length) {
    _projectLogFailure('project_file_upload', {
      source: 'picker',
      failed_count: failed.length,
      ...pickerFailure,
    });
  }
  if (isCurrent() && failed.length && typeof uiAlert === 'function') {
    await uiAlert(_projectUploadFailureMessage(failed));
  }
  if (isCurrent()) {
    try {
      await loadProjectDetail(uploadProjectId);
    } catch (err) {
      _projectDetailLog.warn('refresh project detail after native upload failed', err);
    }
  }
}

async function _submitProjectChat() {
  if (!_projectDetailPid || !_isProjectSelected(_projectDetailPid)) return;
  const projectId = _projectDetailPid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const input = document.getElementById('project-chat-input');
  const btn = document.getElementById('project-chat-send-btn');
  const submittedDraft = composerSnapshot(input);
  const navigationEpoch = _composerNavigationEpoch;
  const raw = submittedDraft.text().trim();
  const draftCid = _projectChatDraftCid(projectId);
  if (typeof _chatAttachIsSending === 'function' && _chatAttachIsSending(draftCid)) return;
  const quotes = (typeof _getQuotes === 'function') ? _getQuotes(draftCid).slice() : [];
  if (_composerSendIsEmpty(raw, 'project', quotes, _chatAttachList(draftCid))) return;
  const requestText = raw || (window.ChatTodoQuote?.defaultPrompt(quotes) || t('chat.reference_default_prompt'));
  const pendingUseSelections = (typeof getChatUseSelections === 'function')
    ? getChatUseSelections('project')
    : [];
  const recipient = (typeof _recipientSnapshotForSend === 'function')
    ? _recipientSnapshotForSend('project')
    : null;
  const recipientType = recipient && recipient.kind ? recipient.kind : 'commander';
  let draftItems = (typeof _chatAttachList === 'function')
    ? _chatAttachList(draftCid)
    : [];
  if (typeof ensureModelConfigured === 'function' && !ensureModelConfigured()) {
    return;
  }
  const releaseAttachmentSend = typeof _chatAttachTryBeginSend === 'function'
    ? _chatAttachTryBeginSend(draftCid)
    : (draftItems.some((item) => item && (item.status === 'uploading' || item.status === 'deleting'))
      ? null
      : (() => {}));
  if (!releaseAttachmentSend) {
    if (typeof uiAlert === 'function') await uiAlert(t('chat.attach_still_uploading'));
    return;
  }
  try {
    const attachmentSnapshot = typeof _chatAttachSnapshotForSend === 'function'
      ? await _chatAttachSnapshotForSend(draftCid, { requireServerMatch: true })
      : { ok: true, items: draftItems };
    if ((account && currentUserId !== account) || releaseAttachmentSend.cancelled) return;
    if (!attachmentSnapshot.ok) {
      releaseAttachmentSend();

      if (typeof uiAlert === 'function') await uiAlert(t('chat.attach_sync_failed'));
      return;
    }
    draftItems = attachmentSnapshot.items;
    const quoteSelection = _quoteSendSelection(quotes);
    const references = quoteSelection.references;
    const todoCards = window.ChatTodoQuote?.cards(quoteSelection.sent) || [];
    // Keep the resource chips intact until every draft attachment has entered
    // the new conversation. A failed adoption must leave the full composer
    // request available for retry.
    const useSelections = pendingUseSelections;
    const withUse = (typeof transformWithChatUse === 'function')
      ? transformWithChatUse(requestText)
      : requestText;
    const titleSeed = (typeof _titleSeedWithoutRoutingMentions === 'function')
      ? _titleSeedWithoutRoutingMentions(raw, 'project')
      : raw;
    const titleText = (typeof transformChatUseTokens === 'function')
      ? transformChatUseTokens(titleSeed)
      : titleSeed;
    const content = (typeof applyRecipientPrefix === 'function')
      ? applyRecipientPrefix(withUse, 'project', { recipientSnapshot: recipient })
      : withUse;
    const commanderDisplay = typeof _commanderMentionDisplayForSend === 'function'
      ? _commanderMentionDisplayForSend(withUse, recipient, 'project') : {};
    if (btn) btn.disabled = true;
    let convId = '';
    let createdConversation = null;
    try {
      const res = await apiFetch('/api/conversations/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'normal', projectId }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || t('chat.create_conv_failed'));
      const conv = data.conversation;
      convId = conv.conversation_id;
      if (titleText) {
        // Optimistic only: the persisted title comes from the backend
        // `autoTitle`. Without the shared helper loaded there is no width table
        // to cut against, so show the text as typed until the backend replies.
        conv.title = (typeof _autoTitle === 'function') ? _autoTitle(titleText) : titleText;
      }
      createdConversation = conv;
    } catch (err) {

      if (typeof uiAlert === 'function') {
        await uiAlert(t('chat.create_conv_failed_with_reason', { reason: err?.message || err }));
      }
      if (btn) btn.disabled = false;
      releaseAttachmentSend();
      return;
    }

    if (account && currentUserId !== account) return;
    // Adopt the project composer's draft attachments (e.g. a KB file added via
    // "ask the commander about this file") into the new conversation — mirrors the
    // new-chat draft adopt and keep the sent names scoped to this selection.
    const _draftNames = draftItems
      .filter((item) => item && item.status !== 'error')
      .map((item) => item.name)
      .filter(Boolean);
    let _adopted = [];
    let adoptionError = '';
    if (_draftNames.length) try {
      const aRes = await apiFetch('/api/conversations/attachments/adopt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from_cid: draftCid, to_cid: convId }),
      });
      const aData = await aRes.json();
      if (!aData?.ok) {
        adoptionError = String(aData?.error || 'attachment_adopt_failed');
      } else {
        const adoptedItems = (Array.isArray(aData.items) ? aData.items : [])
          .filter((item) => item?.sourceName && item?.targetName);
        const adoptedSources = new Set(adoptedItems.map((item) => String(item.sourceName)));
        if (_draftNames.some((name) => !adoptedSources.has(String(name)))) {
          adoptionError = 'attachment_adopt_incomplete';
        } else {
          _adopted = _chatAttachOrderItems(adoptedItems.filter(item => _draftNames.includes(item.sourceName)), _draftNames, 'sourceName')
            .map((item) => String(item.targetName));
        }
      }
    } catch (err) {
      adoptionError = String(err?.message || err || 'attachment_adopt_failed');
    }
    if (adoptionError) {
      try {
        const cleanup = await window.orkas.invoke('conversations.discardEmpty', {
          cid: convId,
          project_id: projectId,
        });
        if (!cleanup?.discarded) {
          _projectDetailLog.warn('discard empty project conversation rejected', {
            error_code: 'discard_empty_rejected',
          });
        }
      } catch (_) {
        _projectDetailLog.warn('discard empty project conversation failed', {
          error_code: 'discard_empty_failed',
        });
      }

      if (typeof uiAlert === 'function') {
        await uiAlert(t('chat.attach_sync_failed'));
      }
      if (btn) btn.disabled = false;
      releaseAttachmentSend();
      return;
    }
    if (typeof _chatAttachClear === 'function') {
      _chatAttachClear(draftCid);
    }
    releaseAttachmentSend();
    if (createdConversation) {
      _cacheCreatedConversation(createdConversation, createdConversation.title);
      renderConversationList();
      if (typeof loadProjects === 'function') loadProjects(true);
    }
    if (typeof consumeChatUseSelections === 'function') consumeChatUseSelections('project');
    _consumeSubmittedQuotes(draftCid, quotes);

    if (account && currentUserId !== account) return;
    if (quoteSelection.unsent.length) _carryQuotesToTask(convId, quoteSelection.unsent);
    const ownsDraft = submittedDraft.matches();
    const openCreated = ownsDraft && navigationEpoch === _composerNavigationEpoch;
    if (typeof composerDiscardStoredDraft === 'function') {
      composerDiscardStoredDraft(input, projectId, submittedDraft);
    }
    if (ownsDraft) {
      composerSetText(input, '');
      if (typeof _draftHadRecipient !== 'undefined') _draftHadRecipient.delete('project');
    }
    if (recipient) {
      _recipientByCid[convId] = recipient.defaultRecipient || recipient;
      _saveRecipientMap();
    }
    if (openCreated) {
      if (currentCid) _flushDraftSave(currentCid);
      composerBindOwner('chat-input', convId);
      composerSetText('chat-input', '');
      setView('conversation', convId, { skipLoad: true });
      if (recipient) setChatRecipient('conversation', recipient.defaultRecipient || recipient);
    }
    if (btn) btn.disabled = false;
    if (typeof sendInConversation === 'function') {
      const extra = {
        title_text: titleText,
        ...commanderDisplay,
        ...(_adopted.length ? { attachments: _adopted } : {}),
        ...(useSelections.length ? { use_selections: useSelections } : {}),
        ...(references.length ? { references } : {}),
        ...(todoCards.length ? { todo_cards: todoCards } : {}),
      };
      // Stopping this first turn hands the composer state back in the new
      // conversation, so the user can adjust the request instead of retyping it.
      if (typeof _rememberSentComposerSnapshot === 'function') {
        _rememberSentComposerSnapshot(convId, {
          text: requestText,
          recipient,
          references: quoteSelection.sent,
          unsent: quoteSelection.unsent,
          attachments: _adopted.map((name) => ({ name })),
        });
      }
      // Finish composer preparation in finally before waiting for the model reply.
      return sendInConversation(convId, content, Object.keys(extra).length ? extra : undefined, {
        restoreComposerOnFailure: true,
        ...(quoteSelection.unsent.length ? { onAccepted: () => _showUnsentQuotesNotice(quoteSelection) } : {}),
        source_view: 'project',
        content_length: requestText.length,
      });
    }
  } finally {
    releaseAttachmentSend();
    if (btn) btn.disabled = false;
  }
}

function _activeLang() {
  if (typeof getLang === 'function') return getLang();
  return 'en';
}

/** Stable A→Z order by display name (case + diacritic insensitive,
 *  numeric-aware so "Item 2" precedes "Item 10"). Falls back to id when
 *  a name is missing. Used in both the bound-items rail and the candidate
 *  picker so user-facing lists stay legible regardless of insertion
 *  order. zh + en mix sorts reasonably under default locale collation. */
function _byDisplayName(a, b) {
  const na = (a && (a.name || a.agent_id || a.id)) || '';
  const nb = (b && (b.name || b.agent_id || b.id)) || '';
  return na.localeCompare(nb, undefined, { sensitivity: 'base', numeric: true });
}

function _pickItemDescription(item, lang) {
  // Centralised across the renderer: `utils.js::pickDesc` does the
  // cross-locale fallback (zh ?? en ?? '') so a one-language entry never
  // renders blank. Don't duplicate the rule here.
  return (typeof pickDesc === 'function') ? pickDesc(item, lang) : '';
}

function _projectBindingSourceHtml(source) {
  if (!source) return '';
  const label = (typeof catalogSourceLabel === 'function')
    ? catalogSourceLabel(source, 'agents')
    : String(source);
  if (!label) return '';
  const normalized = (typeof normalizeCatalogSource === 'function')
    ? normalizeCatalogSource(source)
    : String(source);
  return `<span class="project-binding-source project-binding-source--${escapeHtml(normalized)}">${escapeHtml(label)}</span>`;
}

// ── Add picker (centered modal with search) ───────────────────────────

async function _openAddPicker() {
  // Dispose any previously-open picker so re-clicks don't stack.
  document.getElementById('project-binding-picker-overlay')?.remove();

  let candidates;
  try {
    const res = await window.orkas.invoke('projects.bindings.candidates', {
      projectId: _projectDetailPid,
    });
    if (!res?.ok) throw new Error(res?.error || 'load_failed');
    // Addable Agents first (custom before platform), then the built-ins that
    // are already available; retain the existing name order within each group.
    candidates = (res.agents || []).slice().sort((a, b) =>
      Number(!!a.builtin) - Number(!!b.builtin)
      || Number(b.source === 'custom') - Number(a.source === 'custom') || _byDisplayName(a, b));
  } catch (err) {
    _projectDetailLog.warn('load candidates failed', err);
    return;
  }

  const titleKey = 'project.bindings.picker_title_agents';
  const emptyKey = 'project.bindings.candidates_empty_agents';
  const closeText = escapeHtml(t('project.bindings.picker_close'));
  const searchPh = escapeHtml(t('project.bindings.picker_search_placeholder'));

  const overlay = document.createElement('div');
  overlay.id = 'project-binding-picker-overlay';
  overlay.className = 'modal-overlay open';
  overlay.innerHTML = `
    <div class="modal modal-standard project-binding-picker-modal" role="dialog" aria-modal="true" aria-labelledby="project-binding-picker-title">
      <div class="modal-header project-binding-picker-header">
        <span class="modal-title project-binding-picker-title" id="project-binding-picker-title" data-i18n="${titleKey}">${escapeHtml(t(titleKey))}</span>
        <button data-action-tooltip type="button" class="modal-close-btn project-binding-picker-close" data-action="close" aria-label="${closeText}">${_projectUiIconHtml('x', 'modal-close-icon') || '×'}</button>
      </div>
      <div class="project-binding-picker-search">
        <input type="text" id="project-binding-picker-search-input"
               placeholder="${searchPh}" autocomplete="off" spellcheck="false" />
      </div>
      <div class="project-binding-picker-body">
        <div class="project-binding-picker-list" id="project-binding-picker-list"></div>
        <div class="empty muted" id="project-binding-picker-empty" style="display:none"></div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const listEl = overlay.querySelector('#project-binding-picker-list');
  const emptyEl = overlay.querySelector('#project-binding-picker-empty');
  const searchEl = overlay.querySelector('#project-binding-picker-search-input');

  // Render current candidate set, applying the search filter. Re-rendered
  // on every keystroke + after each successful add.
  const render = () => {
    const lang = _activeLang();
    const q = (searchEl.value || '').trim().toLocaleLowerCase();
    const filtered = !q ? candidates : candidates.filter((c) => {
      const id = c.agent_id;
      const name = (c.name || '').toLocaleLowerCase();
      const desc = (_pickItemDescription(c, lang) || '').toLocaleLowerCase();
      return name.includes(q) || desc.includes(q) || (id || '').toLocaleLowerCase().includes(q);
    });
    if (!filtered.length) {
      listEl.innerHTML = '';
      const noMatch = q ? t('project.bindings.picker_no_match') : t(emptyKey);
      emptyEl.textContent = noMatch;
      emptyEl.style.display = '';
      return;
    }
    emptyEl.style.display = 'none';
    listEl.innerHTML = filtered.map((c) => {
      const id = c.agent_id;
      const name = escapeHtml(c.name || id);
      const desc = _pickItemDescription(c, lang);
      const descHtml = desc ? `<div class="project-binding-desc muted">${escapeHtml(desc)}</div>` : '';
      const source = _projectBindingSourceHtml(c.source);
      if (c.builtin) {
        // Built-in Agents work in every project without being added.
        const available = escapeHtml(t('project.bindings.builtin_available_short'));
        return `
        <div class="project-binding-picker-item is-disabled" data-kind="agent" data-id="${escapeHtml(id)}" data-source="${escapeHtml(c.source || '')}"
             aria-disabled="true" title="${escapeHtml(t('project.bindings.builtin_available'))}">
          <div class="project-binding-main">
            <div class="project-binding-head">
              <span class="project-binding-name">${name}</span>
              ${source}
            </div>
            ${descHtml}
          </div>
          <span class="project-binding-available">${available}</span>
        </div>
      `;
      }
      return `
        <div class="project-binding-picker-item" data-kind="agent" data-id="${escapeHtml(id)}" data-source="${escapeHtml(c.source || '')}">
          <div class="project-binding-main">
            <div class="project-binding-head">
              <span class="project-binding-name">${name}</span>
              ${source}
            </div>
            ${descHtml}

          </div>
          <button type="button" class="btn btn-sm" data-action="pick" aria-label="${escapeHtml(t('project.bindings.add_agent'))}">${_projectUiIconHtml('plus')}</button>
        </div>
      `;
    }).join('');
    // Only the `+` button adds — clicking the row body itself is a no-op
    // (per design: explicit confirm, no accidental adds when scanning the
    // description).
    listEl.querySelectorAll('.project-binding-picker-item [data-action="pick"]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const row = btn.closest('.project-binding-picker-item');
        if (!row) return;
        const id = row.dataset.id;
        const k = row.dataset.kind;
        const projectId = _projectDetailPid;
        btn.disabled = true;
        btn.textContent = t('common.processing');
        try {
          const res = await window.orkas.invoke('projects.bindings.add', {
            projectId, kind: k, id,
          });
          if (!res?.ok) throw res || new Error('add_failed');
          // Drop the picked id from the local candidate set so it
          // disappears from subsequent renders without a server round-trip.
          candidates = candidates.filter((c) => {
            const cid = c.agent_id;
            return cid !== id;
          });
          render();
          // Background refresh of the detail page list so newly-bound
          // items appear in the rail behind the modal.
          if (projectId === _projectDetailPid) {
            loadProjectDetail(projectId).catch((err) => _projectDetailLog.warn('refresh failed', err));
          }
        } catch (err) {
          btn.disabled = false;
          btn.innerHTML = _projectUiIconHtml('plus');
          const failure = _projectDetailFailure(err, 'binding_add_failed');
          _projectLogFailure('project_binding_add', { binding_kind: k, ...failure });
          _projectDetailLog.warn('add binding failed', err);
          await uiAlert(t('project.bindings.add_failed'));
        }
      });
    });
  };

  searchEl.addEventListener('input', render);
  searchEl.addEventListener('keydown', (e) => {
    // IME guard (CLAUDE.md §8) — Esc while composing should commit the
    // candidate, not close the modal.
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });

  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && document.activeElement !== searchEl) close();
  };
  overlay.querySelector('[data-action="close"]')?.addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);

  render();
  setTimeout(() => searchEl.focus(), 0);
}

// ── Header actions: "⋯" menu with Invite members / Rename / Delete ─────

function _projectHeaderMenuItems() {
  if (!_projectDetailPid || !_projectDetailMeta?.project) return [];
  return [
    { label: t('project.action.rename'), onClick: () => _onRenameAction() },
    { label: t('project.action.delete'), onClick: () => _onDeleteAction() },
  ];
}

function _openProjectHeaderMenu(button) {
  if (typeof showContextMenu !== 'function' || !button) return;
  const rect = button.getBoundingClientRect();
  // Anchored under the button; the menu flips left at the window edge.
  showContextMenu({ clientX: rect.right, clientY: rect.bottom + 4 }, _projectHeaderMenuItems());
}

function _onRenameAction() {
  if (!_projectDetailMeta) return;
  const titleEl = document.getElementById('project-detail-title');
  const inputEl = document.getElementById('project-detail-title-input');
  if (!titleEl || !inputEl) return;
  inputEl.value = _projectDetailMeta.project?.name || '';
  _setProjectDetailRenameMode(true);
  inputEl.focus();
  inputEl.select();
}

async function _commitRename(newName) {
  if (!_projectDetailPid || !_projectDetailMeta || _projectRenameCommitInFlight) return;
  const projectId = _projectDetailPid;
  const account = typeof currentUserId === 'string' ? currentUserId : '';
  const isAccountCurrent = () => account === (typeof currentUserId === 'string' ? currentUserId : '');
  const isCurrent = () => projectId === _projectDetailPid && isAccountCurrent();
  const old = _projectDetailMeta.project?.name || '';
  let trimmed = String(newName || '').trim();
  if (typeof window.limitNameDisplayText === 'function') trimmed = window.limitNameDisplayText(trimmed);
  // No change OR empty → revert silently.
  if (!trimmed || trimmed === old) {
    _exitRenameMode();
    return;
  }
  let code = '';
  let failure = null;
  _projectRenameCommitInFlight = true;
  try {
    let res;
    try {
      res = await window.orkas.invoke('projects.rename', {
        projectId, name: trimmed,
      });
      if (!res || !res.ok) {
        code = (res && res.error) || 'generic';
        failure = _projectDetailFailure(res, 'rename_failed');
      }
    } catch (err) {
      code = (err && err.message) || 'generic';
      failure = _projectDetailFailure(err, 'rename_exception');
    }
    if (!isAccountCurrent()) return;
    if (res?.ok) {

      if (!isCurrent()) return;
      _projectDetailMeta.project = res.project;
      // Refresh failures cannot change the already committed rename outcome.
      try {
        if (typeof loadProjects === 'function') {
          Promise.resolve(loadProjects(true)).catch(() => {
            _projectDetailLog.warn('refresh project list after rename failed');
          });
        }
      } catch (_) {
        _projectDetailLog.warn('refresh project list after rename failed');
      }
      try {
        _exitRenameMode();
        _projectRenameCommitInFlight = false;
        _renderProjectDetail();
      } catch (_) {
        _projectDetailLog.warn('refresh project detail after rename failed');
      }
      return;
    }

    _projectLogFailure('project_rename', {
      source: 'detail',
      ...(failure || _projectDetailFailure(null, 'rename_failed')),
    });
    if (!isCurrent()) return;
    try {
      if (code === 'name_dup') {
        await uiAlert(t('project.name_dup_inline'));
      } else if (code === 'name_empty') {
        await uiAlert(t('project.name_empty'));
      } else if (code) {
        await uiAlert(t('project.error.generic'));
      }
    } finally {
      if (isCurrent()) {
        // Restore before hiding the focused input so blur cannot resubmit a
        // failed rename. A later project/account owns its own input instead.
        const inputEl = document.getElementById('project-detail-title-input');
        if (inputEl) inputEl.value = old;
        _exitRenameMode();
      }
    }
  } finally {
    _projectRenameCommitInFlight = false;
  }
}

function _exitRenameMode() {
  _setProjectDetailRenameMode(false);
}

// While renaming, keep the header focused on committing the new title.
function _setProjectDetailRenameMode(on) {
  const titleEl = document.getElementById('project-detail-title');
  const inputEl = document.getElementById('project-detail-title-input');
  const doneBtn = document.getElementById('project-action-rename');
  const moreBtn = document.getElementById('project-action-more');
  const inviteBtn = document.getElementById('project-action-invite');
  if (titleEl) titleEl.style.display = on ? 'none' : '';
  if (inputEl) inputEl.style.display = on ? '' : 'none';
  if (doneBtn) doneBtn.hidden = !on;
  if (moreBtn) moreBtn.hidden = on;
  if (inviteBtn) inviteBtn.hidden = on;
}

function _isProjectDetailRenameMode() {
  const inputEl = document.getElementById('project-detail-title-input');
  return !!inputEl && inputEl.style.display !== 'none';
}

async function _onDeleteAction() {
  if (!_projectDetailPid || !_projectDetailMeta) return;
  // Reuse the sidebar's delete confirm flow so the danger label / count
  // wording stays in one place. `_confirmDeleteProject` is defined in
  // `projects.js` and runs the IPC + post-delete cleanup, including choosing
  // the next project/task destination when this detail page is deleted.
  if (typeof _confirmDeleteProject === 'function') {
    await _confirmDeleteProject(_projectDetailPid, 'detail');
  }
}

// Kept as a no-op compatibility hook because conversation.js calls it after
// loading history. Empty project-agent guidance now lives only on the project
// detail page's Agents module.
async function refreshConvProjectEmptyBanner(_cid) {
  return undefined;
}

// ── Boot wiring ────────────────────────────────────────────────────────

function _initProjectDetailBindings() {
  const todoOverlay = document.getElementById('todo-editor-modal');
  todoOverlay?.addEventListener('click', (event) => {
    if (event.target === todoOverlay) _closeProjectTodoEditor();
  });
  document.addEventListener('keydown', (event) => {
    if (!todoOverlay?.classList.contains('open') || !_uiIsTopDialogOverlay(todoOverlay)) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (_uiTrapDialogTab(todoOverlay, event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      _closeProjectTodoEditor();
    }
  });
  if (window.orkas && typeof window.orkas.onPushEvent === 'function') {
    window.orkas.onPushEvent('projects:advance', _onProjectAdvance);
    window.orkas.onPushEvent('projects:tasks-changed', _onProjectTasksChanged);
    window.orkas.onPushEvent('projects:instructions-changed', _onProjectInstructionsChanged);
  }
  window.addEventListener('i18n-change', () => {
    _todoEditorDuePicker?.repaint?.();
  });
  document.getElementById('project-add-agent-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    _openAddPicker();
  });
  document.getElementById('project-action-rename')?.addEventListener('mousedown', (e) => {
    if (_isProjectDetailRenameMode()) e.preventDefault();
  });
  document.getElementById('project-action-rename')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const inputEl = document.getElementById('project-detail-title-input');
    if (_isProjectDetailRenameMode() && inputEl) _commitRename(inputEl.value);
  });
  document.getElementById('project-action-more')?.addEventListener('click', (e) => {
    e.stopPropagation();
    _openProjectHeaderMenu(e.currentTarget);
  });
  document.getElementById('project-action-invite')?.addEventListener('click', () => {
    if (_projectDetailPid && _projectDetailMeta?.project && !_isProjectDetailRenameMode()) {
      void _showProjectMemberInviteGate();
    }
  });
  document.getElementById('project-library-root-menu-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    _openProjectLibraryRootMenu(e.currentTarget);
  });
  const projectLibraryViewerModal = document.getElementById('project-library-viewer-modal');
  _bindProjectLibraryDetailDrop(projectLibraryViewerModal?.querySelector('.project-library-viewer-dialog'));
  projectLibraryViewerModal?.querySelector('[data-action="project-library-viewer-close"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    _clearProjectLibraryViewer();
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
    if (projectLibraryViewerModal?.classList.contains('open')) {
      _clearProjectLibraryViewer();
      e.preventDefault();
    }
  });
  document.getElementById('project-chat-attach-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!_projectDetailPid || !_isProjectSelected(_projectDetailPid) || typeof _chatAttachPickAndUpload !== 'function') return;
    _chatAttachPickAndUpload(_projectChatDraftCid(_projectDetailPid), 'picker');
  });
  const projectInput = document.getElementById('project-chat-input');
  if (projectInput) {
    projectInput.addEventListener(composerChangeEvent(projectInput), () => {
      if (typeof autoGrow === 'function') autoGrow(projectInput, 180);
    });

  }
  document.getElementById('project-chat-send-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    _submitProjectChat();
  });
  // Inline rename input handlers.
  const inputEl = document.getElementById('project-detail-title-input');
  if (inputEl) {
    if (typeof window.bindNameLimitControl === 'function') window.bindNameLimitControl(inputEl);
    inputEl.addEventListener('keydown', (e) => {
      // IME guard (CLAUDE.md §8) — Enter while composing must commit
      // the candidate, not the rename.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); _commitRename(inputEl.value); }
      else if (e.key === 'Escape') { e.preventDefault(); _exitRenameMode(); }
    });
    inputEl.addEventListener('blur', () => _commitRename(inputEl.value));
  }
  window.addEventListener('i18n-change', () => {
    if (_todoEditorPid !== null && _todoEditorStatusSelect) {
      _todoEditorStatusSelect.setAriaLabel(t('todo.status'));
      _todoEditorStatusSelect.setOptions(_todoEditorStatusSelect.state.options.map((option) =>
        ({ ...option, label: t('project.todo.status_' + option.value) })));
    }
    if (_todoEditorPid !== null && _todoEditorProjectSelect) {
      _todoEditorProjectSelect.setAriaLabel(t('todo.project'));
      _todoEditorProjectSelect.setOptions(_todoEditorProjectSelect.state.options.map((option) =>
        option.value ? option : { ...option, label: t('todo.global') }));
    }

    if (currentView === 'project' && _projectDetailMeta) _renderProjectDetail();
    if (_todoEditorPid !== null && _todoEditorAgentSelect) {
      _todoEditorAgentSelect.setAriaLabel(t('project.todo.assign'));
      _todoEditorAgentSelect.setOptions(_todoEditorAgentSelect.state.options.map((option) =>
        !option.value ? { ...option, label: t('todo.unassigned') }
          : option.value === 'commander' && !option.displayOnly ? { ...option, label: t('chat.recipient_commander') } : option));
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', _initProjectDetailBindings, { once: true });
} else {
  _initProjectDetailBindings();
}
