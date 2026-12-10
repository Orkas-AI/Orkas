/* New task view. The composer keeps its position across feed states. */
let _homeUpdates = null;
let _homeState = 'pending';
let _homeRefreshTimer = null;
let _homeVisit = null;
let _homeTab = 'home';
let _homeTabAccount = null;

function _homeSetTab(tab) {
  _homeTab = tab;
  const actions = document.getElementById('home-activity-actions');
  if (actions) actions.hidden = tab !== 'activity';
  for (const button of document.querySelectorAll('[data-home-tab]')) {
    const selected = button.dataset.homeTab === tab;
    button.classList.toggle('is-active', selected);
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
  }
}

function _homeApplyState(state, data) {
  _homeState = state;
  const panel = document.getElementById('panel-new-chat');
  if (panel) panel.dataset.homeState = state;
  if (!_homeVisit || state === 'pending' || currentView !== 'new-chat') return;
  const visit = _homeVisit;
  if (visit.selectActivity && state === 'populated' && _homeTab === 'home') _homeSetTab('activity');
  visit.selectActivity = false;
  if (state === 'error' || data?.incomplete) return;
  _homeVisit = null;
}

async function _homeOpenUpdate(row) {
  const account = _updatesAccount();
  const { id, kind, projectId } = row;
  if (kind !== 'todo') {
    _openUpdatesConversation(row, 'home');
    return;
  }
  try {
    if (typeof loadRendererFeature === 'function') await loadRendererFeature('project');
  } catch (_) {
    if (account === _updatesAccount() && currentView === 'new-chat') uiToast(t('updates.unavailable'));
    return;
  }
  if (account === _updatesAccount() && currentView === 'new-chat') {
    focusTodo(projectId, id, { entryPoint: 'home', reportMissing: true });
  }
}

function _homeRenderExploreContext() {
  const el = document.getElementById('home-explore-context');
  if (!el) return;
  const marker = '\u0001';
  const text = t('new_chat.home.explore_context', { connect: marker });
  const at = text.indexOf(marker);
  const link = `<button type="button" class="home-connect-link" data-home-connect="1">${escapeHtml(t('new_chat.home.explore_connect_link'))}</button>`;
  el.innerHTML = at < 0
    ? `${escapeHtml(text)} ${link}`
    : `${escapeHtml(text.slice(0, at))}${link}${escapeHtml(text.slice(at + marker.length))}`;
}

function _homeBind() {
  if (_homeUpdates) return;
  _homeUpdates = new ProjectUpdatesList('home-groups', { onState: _homeApplyState, onOpen: _homeOpenUpdate });
  document.getElementById('home-explore-context')?.addEventListener('click', event => {
    if (event.target.closest?.('[data-home-connect]')) {
      setView('connectors', null, { entryPoint: 'home' });
    }
  });
  const tabs = Array.from(document.querySelectorAll('[data-home-tab]'));
  for (const button of tabs) {
    button.addEventListener('click', () => {
      if (_homeVisit) _homeVisit.selectActivity = false;
      _homeSetTab(button.dataset.homeTab);
    });
    button.addEventListener('keydown', event => {
      const key = event.key;
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
      event.preventDefault();
      const next = key === 'Home' ? tabs[0] : key === 'End' ? tabs.at(-1) : tabs.find(tab => tab !== button);
      next.click();
      next.focus();
    });
  }
  window.addEventListener('i18n-change', () => {
    _homeRenderExploreContext();
    _homeUpdates.render();
  });
  _subscribeToUpdates(homeRefresh);
}

function homeOnEnter(enteringView = true) {
  window.OpenSourceSupport?.onHomeEnter();
  _homeBind();
  const account = _updatesAccount();
  if (_homeTabAccount !== account) {
    _homeTabAccount = account;
    _homeSetTab('home');
  }
  void window.mountConnectorActivityHome?.();
  clearTimeout(_homeRefreshTimer);
  _homeRenderExploreContext();
  if (enteringView) _homeVisit = { selectActivity: true };
  void _homeUpdates.load();
}

function homeRefresh() {
  if (!_homeUpdates || currentView !== 'new-chat') return;
  clearTimeout(_homeRefreshTimer);
  _homeRefreshTimer = setTimeout(() => {
    if (currentView === 'new-chat') void _homeUpdates.load();
  }, 300);
}

function homeSurface() {
  if (_homeState === 'populated') return 'home_populated';
  if (_homeState === 'empty') return 'home_empty';
  return '';
}
