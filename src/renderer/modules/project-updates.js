/* Shared rows and read lifecycle for the two desktop updates lists. */
const _UPDATE_STATUS = {
  attention: ['todo-review', 'project.todo.status_review'],
  progress: ['info', 'updates.progress'],
  review: ['todo-review', 'project.todo.status_review'],
  blocked: ['warning', 'project.todo.status_blocked'],
  waiting_input: ['message-circle-more', 'new_chat.home.result.waiting_input'],
  failed: ['x-circle', 'chat.task_status_failed'],
  stopped: ['stop', 'chat.task_status_stopped'],
  completed: ['check-circle', 'project.recap.line_done'],
  added: ['plus-circle', 'project.recap.line_added'],
  todo: ['todo-pending', 'project.todo.status_todo'],
  in_progress: ['todo-progress', 'project.todo.status_progress'],
};
const _UPDATE_KIND = {
  connector: ['connection', 'connectors.title'],
  todo: ['clipboard-list', 'project.todo.title'],
  task: ['message-square', 'project.todo.conversation'],
  automation: ['clock', 'project.tab_auto'],
};
const _UPDATE_GROUPS = ['attention', 'recent'];
const _UPDATE_PREVIEW_SIZE = 5;
const _UPDATE_PAGE_SIZE = 15; // Matches the cursor page size in the updates IPC.
const _UPDATE_FAILURE_TEXT = {
  network: 'chat.stream.network_unavailable',
  timeout: 'chat.process.response_timeout',
  rate_limit: 'chat.stream.rate_limit',
  unavailable: 'chat.stream.service_unavailable',
};

function _updatesAccount() {
  return typeof currentUserId === 'string' ? currentUserId : '';
}

function _subscribeToUpdates(refresh) {
  window.addEventListener('task-unread-change', refresh);
  window.addEventListener('automation-activity-change', refresh);
  window.addEventListener('connector-activity-change', refresh);
  window.addEventListener('i18n-change', refresh);
  if (typeof window.orkas?.onPushEvent !== 'function') return;
  window.orkas.onPushEvent('projects:tasks-changed', refresh);
  window.orkas.onPushEvent('projects:updates-changed', refresh);
  window.orkas.onPushEvent('conversations:automation_run_ended', refresh);
  window.orkas.onPushEvent('projects:renamed', refresh);
  window.orkas.onPushEvent('conversations:filed', refresh);
}

function _updatesTime(at) {
  if (!Number.isFinite(at) || at <= 0) return '';
  const elapsed = Math.max(0, Date.now() - at);
  const locale = getLocaleMeta(getLang()).intlLocale;
  if (elapsed < 60000) return t('common.just_now');
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (elapsed < 3600000) return relative.format(-Math.floor(elapsed / 60000), 'minute');
  if (elapsed < 86400000) return relative.format(-Math.floor(elapsed / 3600000), 'hour');
  if (elapsed < 7 * 86400000) return relative.format(-Math.floor(elapsed / 86400000), 'day');
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(new Date(at));
}

function _updatesRowKey(row) {
  return JSON.stringify([row.kind, row.projectId, row.queueTaskId ? row.id + ':' + row.queueTaskId : row.id]);
}

function _automationLaunchFailureText(reason) {
  switch (reason) {
    case 'attachments_unavailable': return t('auto.run_attachments_unavailable');
    case 'schedule_failed': return t('auto.launch_schedule_failed');
    case 'create_failed': return t('auto.launch_create_failed');
    case 'agent_disabled': return t('auto.launch_agent_disabled');
    case 'unconfirmed': return t('auto.launch_unconfirmed');
    default: return t('auto.launch_not_sent');
  }
}

function _updatesRow(row, projectPage) {
  if (!Object.hasOwn(_UPDATE_STATUS, row.status) || !Object.hasOwn(_UPDATE_KIND, row.kind)) return '';
  const [typeIcon, typeKey] = _UPDATE_KIND[row.kind];
  const [statusIcon, statusKey] = _UPDATE_STATUS[row.status];
  const type = row.connectorName || t(typeKey);
  const renderIcon = window.uiIconHtml || (() => '');
  const title = row.title || t('new_chat.home.untitled');
  const source = projectPage ? '' : row.projectName;
  const unread = row.kind !== 'todo' && row.status === 'completed';
  const failure = row.launchFailure ? _automationLaunchFailureText(row.launchFailure) : Object.hasOwn(_UPDATE_FAILURE_TEXT, row.failureReason) ? t(_UPDATE_FAILURE_TEXT[row.failureReason]) : '';
  const note = row.note || failure;
  const action = row.kind === 'connector' ? 'chat.header.details' : row.kind === 'todo' ? 'updates.view_todo'
    : row.launchFailure ? 'updates.view_automation'
    : row.status === 'waiting_input' ? 'new_chat.home.action.reply'
    : row.status === 'failed' || row.status === 'stopped' || row.status === 'blocked' ? 'updates.view_task'
    : 'new_chat.home.action.view_result';
  return '<button type="button" class="home-row updates-row' + (projectPage ? ' project-recap-row' : '') + '"'
    + ' data-update-row="' + escapeHtml(_updatesRowKey(row)) + '">'
    + '<span class="updates-row-status is-' + row.status + '">' + renderIcon(statusIcon, 'updates-row-status-icon')
    + '<span class="updates-row-status-label">' + escapeHtml(t(statusKey)) + '</span></span>'
    + '<span class="home-row-main"><span class="home-row-heading">'
    + '<span class="home-row-title" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</span>'
    + (unread ? '<span class="task-unread-dot" role="img" aria-label="' + escapeHtml(t('settings.cleanup.unread')) + '"></span>' : '')
    + '</span><span class="home-row-meta" title="' + escapeHtml([type, source, note].filter(Boolean).join(' · ')) + '">'
    + '<span class="updates-row-kind">' + renderIcon(typeIcon, 'updates-row-kind-icon') + escapeHtml(type) + '</span>'
    + (source ? '<span class="home-row-source">· ' + escapeHtml(source) + '</span>' : '')
    + (note ? '<span class="updates-row-note">· ' + escapeHtml(note) + '</span>' : '') + '</span></span>'
    + '<span class="updates-row-end"><time class="updates-row-time" datetime="' + new Date(row.at).toISOString() + '">'
    + escapeHtml(_updatesTime(row.at)) + '</time><span class="home-row-action">' + escapeHtml(t(action))
    + renderIcon('chevron-right', 'home-row-action-icon') + '</span></span></button>';
}

function _openUpdatesConversation(row, entryPoint) {
  const historyTarget = row.messageId ? { msgId: row.messageId, onMiss: () => uiToast(t('updates.unavailable')) } : undefined;
  setView('conversation', row.id, { entryPoint, historyTarget, queueTaskId: row.queueTaskId });
}

class ProjectUpdatesList {
  constructor(id, { onState, onOpen }) {
    this.host = document.getElementById(id);
    this.onState = onState;
    this.onOpen = onOpen;
    this.sequence = 0;
    this.host?.addEventListener('click', event => this.click(event));
  }

  async load(projectId = '', group) {
    const account = _updatesAccount();
    if (this.account !== account || this.projectId !== projectId) {
      this.account = account;
      this.projectId = projectId;
      this.data = null;
      this.limits = { attention: _UPDATE_PREVIEW_SIZE, recent: _UPDATE_PREVIEW_SIZE };
      this.pending = '';
      this.refreshing = false;
      this.refreshQueued = false;
      this.error = false;
      this.partial = false;
      this.render();
    }
    // A partial snapshot has no complete cursor ordering. Expand by reloading
    // both visible ranges rather than mixing old and newly recovered sources.
    const boundary = !this.data?.incomplete && group && this.data?.[group]?.at(-1);
    if (!boundary && this.pending) {
      // Keep the user's page read and coalesce refreshes behind it.
      this.refreshQueued = true;
      return null;
    }
    // A page can start during a background read. Reconcile with a fresh snapshot
    // at the expanded depth once the page lands.
    this.refreshQueued = !!boundary && this.refreshing;
    this.refreshing = !boundary;
    this.pending = boundary ? group : '';
    const sequence = ++this.sequence;
    this.error = false;
    this.partial = false;
    this.retryGroup = '';
    if (!this.data || boundary) this.render();
    // Reload both visible ranges together so moving rows cannot leave gaps at old page boundaries.
    const limits = {};
    for (const key of _UPDATE_GROUPS) {
      if (this.limits[key] > _UPDATE_PREVIEW_SIZE) limits[key] = this.limits[key];
    }
    const unreadRuns = window.TaskUnread?.list()
      .filter(row => row.finishedAt > 0 && (!row.status || row.status === 'completed'))
      .map(({ cid, finishedAt }) => [cid, finishedAt]);
    const res = await window.orkas.invoke('projects.updates.list', {
      ...(projectId ? { projectId } : {}),
      ...(boundary ? { page: { group, after: { at: boundary.at, key: _updatesRowKey(boundary), priority: boundary.priority } } }
        : Object.keys(limits).length ? { limits } : {}),
      ...(unreadRuns?.length ? { unreadRuns } : {}),
    }).catch(() => null);
    if (sequence !== this.sequence || account !== _updatesAccount()) return null;
    this.pending = '';
    this.refreshing = false;
    if (!res?.ok || !_UPDATE_GROUPS.every(key => Array.isArray(res[key]))) {
      if (res?.error === 'project_not_found') this.data = null;
      this.error = true;
      this.retryGroup = boundary ? group : '';
    } else if (boundary && res.incomplete === true) {
      // The earlier page may include rows from an unavailable source. Rebuild
      // once at the current depth instead of keeping a misleading mixed list.
      return this.load(projectId);
    } else if (boundary) {
      const rows = new Map([...this.data[group], ...res[group]].map(row => [_updatesRowKey(row), row]));
      this.data = { ...res, attention: this.data.attention, recent: this.data.recent, [group]: [...rows.values()] };
    } else {
      this.data = res;
      this.partial = res.incomplete === true;
      this.error = this.partial;
      // A collapse may have reduced the visible range since this read began.
      for (const key of _UPDATE_GROUPS) {
        if (this.data[key].length > this.limits[key]) this.data[key] = this.data[key].slice(0, this.limits[key]);
      }
    }
    this.render();
    if (this.refreshQueued) return this.load(projectId);
    return this.error ? null : this.data;
  }

  render() {
    if (!this.host) return;
    const sections = this.data ? _UPDATE_GROUPS.filter(group => this.data[group].length) : [];
    const status = !this.data ? (this.error ? 'error' : 'pending') : sections.length ? 'populated' : 'empty';
    let html;
    if (!this.data) {
      html = this.error ? this.errorHtml() : this.projectId
        ? '<div class="empty muted" role="status">' + escapeHtml(t('common.loading')) + '</div>' : '';
    } else {
      html = sections.map(group => this.groupHtml(group)).join('')
        || (this.projectId && !this.error ? '<div class="empty muted">' + escapeHtml(t('updates.empty')) + '</div>' : '');
      if (this.error) html += this.errorHtml();
    }
    const changed = html !== this.renderedMarkup;
    const active = changed ? document.activeElement : null;
    const focused = active && this.host.contains?.(active) ? active.dataset : null;
    if (changed) {
      this.host.innerHTML = html;
      this.renderedMarkup = html;
    }
    this.onState?.(this.error && status === 'empty' ? 'error' : status, this.data);
    const { updateRow: rowKey, updateMore: moreKey, updateCollapse: collapseKey, updateRetry: retry } = focused || {};
    if (rowKey || moreKey || collapseKey || retry) {
      const controls = Array.from(this.host.querySelectorAll?.('button') || []);
      const next = controls.find(button =>
        (rowKey && button.dataset.updateRow === rowKey) ||
        (moreKey && button.dataset.updateMore === moreKey) ||
        (collapseKey && button.dataset.updateCollapse === collapseKey) ||
        (retry && button.dataset.updateRetry));
      const paired = controls.find(button =>
        (moreKey && button.dataset.updateCollapse === moreKey) ||
        (collapseKey && button.dataset.updateMore === collapseKey));
      (next || paired || controls[0])?.focus({ preventScroll: true });
    }
  }

  errorHtml() {
    return '<div class="updates-state muted" role="status">' + escapeHtml(t(this.partial ? 'updates.partial_unavailable' : 'updates.unavailable'))
      + ' <button type="button" class="home-text-btn" data-update-retry="1">' + escapeHtml(t('chat.retry_btn')) + '</button></div>';
  }

  groupHtml(group) {
    const rows = this.data[group].slice(0, this.limits[group]);
    const remaining = this.data.totals[group] - rows.length;
    return '<section class="home-group"><div class="home-group-head"><h3 class="home-group-title">'
      + escapeHtml(t('updates.' + group)) + '</h3></div><div class="home-list">'
      + rows.map(row => _updatesRow(row, !!this.projectId)).join('') + '</div>'
      + (remaining > 0 ? '<button type="button" class="home-text-btn home-group-more" data-update-more="' + group
        + '" aria-disabled="' + !!this.pending + '">'
        + escapeHtml(t('new_chat.home.expand', { count: remaining })) + '</button>' : '')
      + (this.limits[group] > _UPDATE_PREVIEW_SIZE && this.data.totals[group] > _UPDATE_PREVIEW_SIZE
        ? '<button type="button" class="home-text-btn home-group-more" data-update-collapse="' + group
          + '">' + escapeHtml(t('new_chat.home.collapse')) + '</button>' : '') + '</section>';
  }

  click(event) {
    if (this.account !== _updatesAccount()) return;
    const button = event.target.closest?.('button');
    if (!button) return;
    if (button.dataset.updateRetry) { void this.load(this.projectId, this.retryGroup); return; }
    const collapse = button.dataset.updateCollapse;
    if (this.data && _UPDATE_GROUPS.includes(collapse)) {
      this.limits[collapse] = _UPDATE_PREVIEW_SIZE;
      if (this.retryGroup === collapse) this.retryGroup = '';
      if (this.pending === collapse) {
        this.sequence++;
        this.pending = '';
      }
      this.data[collapse] = this.data[collapse].slice(0, _UPDATE_PREVIEW_SIZE);
      this.render();
      if (!this.pending && this.refreshQueued) void this.load(this.projectId);
      return;
    }
    const group = button.dataset.updateMore;
    if (_UPDATE_GROUPS.includes(group) && this.data && !this.pending) {
      this.limits[group] = Math.max(this.limits[group], this.data[group].length + _UPDATE_PAGE_SIZE);
      void this.load(this.projectId, group);
      return;
    }
    const key = button.dataset.updateRow;
    if (!key || !this.data) return;
    const row = [...this.data.attention, ...this.data.recent].find(item => _updatesRowKey(item) === key);
    if (row?.kind === 'automation' && row.launchFailure) {
      setView('auto', null, {
        async onAutoReady() {
          if (currentView !== 'auto') return;
          try { if (await window.focusAutoTaskById(row.id, { expand: true })) return; } catch {}
          if (currentView === 'auto') uiToast(t('chat.app_nav_failed'));
        },
      });
    } else if (row?.kind === 'connector') void window.openConnectorActivityDetail(row.id);
    else if (row) this.onOpen(row);
  }
}
