/* Project view of the desktop updates list. */
let _projectUpdates = null;
let _projectUpdatesRefreshTimer = null;

function _openProjectUpdate(row) {
  if (row.projectId !== _projectDetailPid) return;
  if (row.kind === 'todo') {
    _focusProjectTodo(row.projectId, row.id);
  } else {
    _openUpdatesConversation(row, 'project');
  }
}

async function loadProjectRecap(pid) {
  if (!pid || pid !== _projectDetailPid) return;
  if (!_projectUpdates) {
    _projectUpdates = new ProjectUpdatesList('project-recap-list', {
      onOpen: _openProjectUpdate,
      onState: (_, data) => {
        const total = data && !data.incomplete ? data.totals.attention + data.totals.recent : 0;
        const count = document.getElementById('project-recap-count');
        if (count) count.textContent = total ? String(total) : '';
      },
    });
  }
  await _projectUpdates.load(pid);
}

_subscribeToUpdates(payload => {
  if (currentView !== 'project' || !_projectDetailPid
    || (payload?.projectId !== undefined && payload.projectId !== _projectDetailPid)) return;
  const pid = _projectDetailPid;
  clearTimeout(_projectUpdatesRefreshTimer);
  _projectUpdatesRefreshTimer = setTimeout(() => {
    if (currentView === 'project' && pid === _projectDetailPid) void loadProjectRecap(pid);
  }, 300);
});
window.addEventListener('i18n-change', () => _projectUpdates?.render());
