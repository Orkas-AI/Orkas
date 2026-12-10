/* Connector activity controls for this device. */
const _activityScopes = {
  gmail: 'mail', 'm365-mail': 'mail', gcal: 'calendar', 'm365-calendar': 'calendar', 'gdrive': 'documents',
  github: 'github', atlassian: 'issues', linear: 'issues', feishu: 'messages', dingtalk: 'messages',
  slack: 'directMessages', 'microsoft-teams': 'unreadChats', stripe: 'payments', 'shopify-admin': 'orders',
  gitlab: 'reviews', zendesk: 'supportReplies', intercom: 'supportReplies',
  wecom: 'wecomMailAndTasks', asana: 'assignedTasks', clickup: 'assignedTasks',
  boldsign: 'signing', woocommerce: 'orderExceptions', salesforce: 'assignedTasks', 'google-tasks': 'assignedTasks',
  paypal: 'payments', 'amazon-seller-central': 'orders',
  'tiktok-shop': 'afterSales', 'douyin-shop-seller': 'afterSales',
  square: 'payments', sharepoint: 'sharepoint',
};

const _activityResourcePatterns = {
  square: /^[A-Za-z0-9_-]{1,180}$/,
  sharepoint: /^(?:drive:(?!\.{1,2}$)[A-Za-z0-9_!,.\-]{1,300}|list:(?!\.{1,2}\/)[A-Za-z0-9_!,.\-]{1,300}\/(?!\.{1,2}$)[A-Za-z0-9_!,.\-]{1,300})$/,
};

function _activityDialog(title, markup, { onClose = () => {}, showClose = false } = {}) {
  const previous = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay ui-dialog-overlay open';
  const titleId = `${_uiNextDialogId()}-activity-title`;
  const heading = `<div class="modal-title ui-dialog-title" id="${titleId}">${escapeHtml(title)}</div>`;
  const closeLabel = escapeHtml(t('common.close'));
  const header = showClose ? `<div class="modal-header">${heading}
    <button data-action-tooltip type="button" class="modal-close-btn" data-activity-close aria-label="${closeLabel}">${uiIconHtml('x', 'modal-close-icon')}</button></div>` : heading;
  overlay.innerHTML = `<div class="modal ui-dialog modal-standard connector-activity-dialog" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
    ${header}${markup}</div>`;
  document.body.appendChild(overlay);
  const closeButton = overlay.querySelector('[data-activity-close]');
  const releaseFocus = _uiKeepDialogFocus(overlay, closeButton);
  const close = () => {
    onClose();
    document.removeEventListener('keydown', onKey, true);
    releaseFocus();
    overlay.remove();
    _uiRestoreDialogFocus(previous, { preventScroll: true });
  };
  const onKey = event => {
    if (event.isComposing || event.keyCode === 229 || !_uiIsTopDialogOverlay(overlay)) return;
    if (event.key === 'Escape' && (overlay.querySelector('[data-activity-failure-details]:popover-open'))) return;
    if (event.key === 'Escape' && !overlay.dataset.saving) { event.preventDefault(); close(); }
    else _uiTrapDialogTab(overlay, event);
  };
  document.addEventListener('keydown', onKey, true);
  closeButton.addEventListener('click', close);
  closeButton.focus();
  return { overlay, close };
}

async function _activitySettings() {
  const owner = _updatesAccount();
  let stopCheckRefresh;
  let updateCheckLanguage;
  let checkTimer;
  let refreshSettings;
  const sectionId = _uiNextDialogId();
  const settingsMarkup = `
    <section class="activity-settings-controls" aria-labelledby="${sectionId}-controls">
      <div class="settings-sheet">
        <label class="settings-row">
          <span class="settings-row-copy"><span class="settings-row-title" role="heading" aria-level="2" id="${sectionId}-controls">${escapeHtml(t('updates.activity.title'))}</span>
            <span class="settings-row-desc" id="${sectionId}-usage">${escapeHtml(t('updates.activity.explanation'))}</span></span>
          <span class="toggle-switch settings-switch"><input type="checkbox" data-activity-enabled aria-labelledby="${sectionId}-controls"
            aria-describedby="${sectionId}-usage" hidden disabled></span>
        </label>
        <div class="settings-sheet-foot activity-settings-summary">
          <div class="activity-settings-fetch-row">
            <div class="activity-settings-meta-item">
              <span class="settings-row-title">${escapeHtml(t('updates.activity.last_check'))}</span>
              <span class="activity-settings-check-result">
                <span role="status"><span data-activity-check-time></span><span data-activity-check-status>—</span></span>
                <button type="button" class="project-driver-hint activity-settings-failure-button" data-activity-failure-button
                  data-action-tooltip popovertarget="${sectionId}-failures" hidden>${uiIconHtml('info', 'project-driver-hint-icon')}</button>
                <div class="project-driver-tooltip activity-settings-failure-details" id="${sectionId}-failures" data-activity-failure-details popover>
                  <ul tabindex="0"></ul>
                </div>
              </span>
            </div>
            <div class="activity-settings-actions">
              <button type="button" class="btn btn-sm" data-activity-clear disabled>${escapeHtml(t('updates.activity.clear'))}</button>
              <button type="button" class="btn btn-sm" data-activity-check-now disabled>${escapeHtml(t('updates.activity.check_now'))}</button>
            </div>
          </div>
        </div>
      </div>
      <p role="status" class="settings-foot-note" data-activity-error></p>
    </section>
    <section class="activity-settings-connectors" aria-labelledby="${sectionId}-connectors">
      <div class="settings-section-title"><h2 id="${sectionId}-connectors">${escapeHtml(t('connectors.title'))}</h2></div>
      <div class="settings-sheet" data-activity-sources>
        <div class="settings-row muted" data-activity-loading role="status">${escapeHtml(t('common.loading'))}</div>
      </div>
    </section>`;
  const { overlay, close } = _activityDialog(t('updates.activity.manage'),
    `<div class="modal-body" data-activity-body aria-live="polite" aria-busy="true">${settingsMarkup}</div>
     <div class="modal-actions"><button type="button" class="btn" data-activity-close>${escapeHtml(t('common.cancel'))}</button>
       <button type="button" class="btn btn-primary" data-activity-save disabled>${escapeHtml(t('common.save'))}</button></div>`,
    { onClose: () => {
      stopCheckRefresh?.();
      if (updateCheckLanguage) window.removeEventListener('i18n-change', updateCheckLanguage);
      clearTimeout(checkTimer);
    } });
  const body = overlay.querySelector('[data-activity-body]');
  const save = overlay.querySelector('[data-activity-save]');
  let data = await window.orkas.invoke('connectorActivity.settings').catch(() => null);
  if (!overlay.isConnected) return;
  if (owner !== _updatesAccount()) { close(); return; }
  body.removeAttribute('aria-busy');
  if (!data?.ok) {
    body.querySelector('[data-activity-loading]').textContent = t('updates.unavailable');
    return;
  }
  const enabledToggle = body.querySelector('[data-activity-enabled]');
  enabledToggle.checked = data.enabled;
  enabledToggle.disabled = !data.available;
  enabledToggle.hidden = false;
  const renderRow = row => {
    const caption = t(`updates.activity.scope.${row.approvals ? 'messagesAndApprovals' : _activityScopes[row.id]}`);
    const badge = row.credits ? ` <span class="connector-card-credit-badge is-credit">${escapeHtml(t('connectors.badge.credits_required'))}</span>` : '';
    const copy = `<span class="settings-row-copy"><span class="settings-row-title">${escapeHtml(row.name)}${badge}</span>
      <span class="settings-row-desc">${escapeHtml(caption)}</span>
      ${row.requiresApiKey ? `<span class="settings-row-desc">${escapeHtml(t('connectors.errors.api_key_required'))}</span>` : ''}</span>`;
    if (!row.connected || !row.supported) {
      const status = !row.connected
        ? `<button type="button" class="btn btn-sm" data-activity-connect="${escapeHtml(row.id)}">${escapeHtml(t('updates.activity.not_connected'))}</button>`
        : `<span class="muted">${escapeHtml(t('updates.activity.unavailable'))}</span>`;
      // Keep the saved selection editable even when this PC cannot fetch it.
      const selection = row.checked ? `<input type="checkbox" name="activity-source" value="${escapeHtml(row.id)}" aria-label="${escapeHtml(row.name)}" checked ${data.available ? '' : 'disabled'}>` : '';
      return `<div class="settings-row">${copy}${status}${selection}</div>`;
    }
    const resource = typeof row.resourceScope === 'string' ? `
      <label class="settings-row settings-row-stack">
        <span class="settings-row-title">${escapeHtml(t(`updates.activity.resource.${row.id}`))}</span>
        <input type="text" class="form-input" data-activity-resource="${escapeHtml(row.id)}"
          ${row.id === 'sharepoint' ? 'placeholder="drive:ID / list:SITE_ID/LIST_ID"' : ''}
          maxlength="${row.id === 'square' ? 180 : 606}" autocomplete="off" spellcheck="false" required
          value="${escapeHtml(row.resourceScope)}" ${data.available ? '' : 'disabled'}>
      </label>` : '';
    return `<label class="settings-row">${copy}<input type="checkbox" name="activity-source" value="${escapeHtml(row.id)}" ${row.checked ? 'checked' : ''} ${data.available ? '' : 'disabled'}>
      </label>${resource}${row.id === 'woocommerce' && Number.isInteger(row.fulfillmentHours) && Number.isInteger(row.fulfillmentMaxHours)
        ? `<label class="settings-row"><span class="settings-row-title">${escapeHtml(t('updates.activity.fulfillment_hours'))}</span>
           <input type="number" class="form-input" data-activity-fulfillment-hours inputmode="numeric" min="1" max="${row.fulfillmentMaxHours}"
            step="1" required value="${row.fulfillmentHours}" ${data.available ? '' : 'disabled'}></label>` : ''}`;
  };
  const locale = getLang();
  const renderSources = sources => [...sources].sort((a, b) =>
    Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name, locale)).map(renderRow).join('');
  const sourcesSheet = body.querySelector('[data-activity-sources]');
  sourcesSheet.innerHTML = renderSources(data.sources);
  const checkButton = body.querySelector('[data-activity-check-now]');
  const clearButton = body.querySelector('[data-activity-clear]');
  let clearing = false;
  clearButton.addEventListener('click', async () => {
    if (clearing || overlay.dataset.saving || owner !== _updatesAccount()) return;
    await uiConfirmDanger({
      title: t('updates.activity.clear'),
      message: t('updates.activity.clear_local'),
      dangerLabel: t('updates.activity.clear_confirm'),
      errorMessage: t('updates.activity.clear_failed'),
      onConfirm: async () => {
        if (!overlay.isConnected || owner !== _updatesAccount()) throw new Error('activity_unavailable');
        clearing = true;
        renderCheck();
        try {
          const result = await window.orkas.invoke('connectorActivity.clear');
          if (!result?.ok || !result.cleared) throw new Error('activity_clear_failed');
          ++checkRefreshSequence;
          renderCheck({ lastCheck: null, coverageIncomplete: false });
          return true;
        } finally { clearing = false; renderCheck(); }
      },
    });
  });
  const checkStatus = body.querySelector('[data-activity-check-status]');
  const checkTime = body.querySelector('[data-activity-check-time]');
  const failureButton = body.querySelector('[data-activity-failure-button]');
  const failureDetails = body.querySelector('[data-activity-failure-details]');
  const failureList = failureDetails.querySelector('ul');
  const checkLabels = { running: 'updates.activity.check_running', completed: 'project.recap.line_done',
    partial: 'updates.activity.check_partial', failed: 'updates.activity.check_failed', interrupted: 'updates.activity.check_interrupted' };
  let checkView = { ...data };
  let startingCheck = false;
  let checkRefreshSequence = 0;
  const renderCheck = (next = {}) => {
    const previous = checkView.lastCheck;
    checkView = { ...checkView, ...next };
    const { lastCheck } = checkView;
    const status = lastCheck?.status;
    const running = status === 'running';
    checkStatus.dataset.status = status || '';
    checkStatus.textContent = Object.hasOwn(checkLabels, status) ? t(checkLabels[status])
      : lastCheck === null ? t('updates.activity.check_never') : '—';
    const abnormal = status === 'failed' || status === 'partial' || status === 'interrupted';
    const failures = abnormal ? lastCheck.failures : undefined;
    const lines = failures?.length ? failures.map(({ name, reason }) =>
      t('updates.activity.failure_line', { connector: name, reason: t(`updates.activity.failure.${reason}`) }))
      : abnormal ? [t('updates.activity.failure.unknown')] : [];
    if ((!lines.length || previous?.at !== lastCheck?.at || previous?.status !== status) && failureDetails.matches(':popover-open')) {
      failureDetails.hidePopover();
    }
    failureButton.hidden = !lines.length;
    const detailLabel = t('updates.activity.failure_details');
    failureButton.setAttribute('aria-label', detailLabel);
    failureList.setAttribute('aria-label', detailLabel);
    if (lines.length !== failureList.childElementCount
      || lines.some((line, index) => line !== failureList.children[index].textContent)) {
      failureList.replaceChildren(...lines.map(line => {
        const row = document.createElement('li');
        row.textContent = line;
        return row;
      }));
    }
    checkTime.textContent = '';
    const date = new Date(lastCheck?.at);
    if (Number.isFinite(date.getTime()) && !running) {
      const localeCode = getLocaleMeta(getLang()).intlLocale;
      const today = date.toDateString() === new Date().toDateString();
      const clock = new Intl.DateTimeFormat(localeCode, { timeStyle: 'short', ...(!today ? { dateStyle: 'short' } : {}) }).format(date);
      const day = today ? new Intl.RelativeTimeFormat(localeCode, { numeric: 'auto' }).format(0, 'day') + ' ' : '';
      checkTime.textContent = day + clock + ' · ';
    }
    checkButton.textContent = t(startingCheck || running ? 'updates.activity.check_running'
      : 'updates.activity.check_now');
    clearButton.textContent = t('updates.activity.clear');
    clearButton.disabled = clearing || !checkView.available;
    const hasSources = checkView.sources?.some(source => source.checked);
    checkButton.disabled = clearing || startingCheck || running || !checkView.available || !checkView.canCheckNow || !hasSources;
    clearTimeout(checkTimer);
    if (running) checkTimer = setTimeout(() => void refreshSettings?.(), 15_000);
  };
  updateCheckLanguage = () => { renderCheck(); void refreshSettings?.(); };
  window.addEventListener('i18n-change', updateCheckLanguage);
  renderCheck();
  checkButton.addEventListener('click', async () => {
    if (checkButton.disabled || overlay.dataset.saving || owner !== _updatesAccount()) return;
    startingCheck = true;
    renderCheck();
    const result = await window.orkas.invoke('connectorActivity.checkNow').catch(() => null);
    if (!overlay.isConnected || owner !== _updatesAccount()) return;
    startingCheck = false;
    if (result?.ok && result.startedAt > (checkView.lastCheck?.at ?? 0)) {
      renderCheck({ lastCheck: { status: 'running', at: result.startedAt } });
    } else {
      renderCheck();
      if (!result?.ok) uiToast(t(result?.reason === 'activity_busy' ? 'common.processing' : 'updates.activity.check_start_failed'));
    }
    void refreshSettings?.();
  });
  let reading = false;
  let readAgain = false;
  refreshSettings = async () => {
    if (overlay.dataset.saving || !overlay.isConnected || owner !== _updatesAccount()) return;
    if (reading) { readAgain = true; return; }
    reading = true;
    const sequence = ++checkRefreshSequence;
    const result = await window.orkas.invoke('connectorActivity.settings').catch(() => null);
    reading = false;
    if (readAgain) {
      readAgain = false;
      queueMicrotask(() => void refreshSettings());
    }
    if (!result?.ok || !overlay.isConnected || owner !== _updatesAccount() || sequence !== checkRefreshSequence || overlay.dataset.saving) return;
    renderCheck(result);
    if (result.sources) {
    const toggle = body.querySelector('[data-activity-enabled]');
    if (toggle.checked === data.enabled) toggle.checked = result.enabled;
    const previous = new Map(data.sources.map(row => [row.id, row]));
    const sources = new Map(result.sources.map(row => [row.id, row]));
    const inputs = [...body.querySelectorAll('[name="activity-source"]')];
    const hoursInput = sourcesSheet.querySelector('[data-activity-fulfillment-hours]');
    const beforeHours = previous.get('woocommerce')?.fulfillmentHours;
    const hoursDraft = hoursInput && hoursInput.value !== String(beforeHours) ? hoursInput.value : undefined;
    const resources = [...sourcesSheet.querySelectorAll('[data-activity-resource]')];
    const resourceDrafts = new Map(resources.filter(input => input.value !== previous.get(input.dataset.activityResource)?.resourceScope)
      .map(input => [input.dataset.activityResource, input.value]));
    const changes = new Map(inputs.filter(input => input.checked !== previous.get(input.value)?.checked)
      .map(input => [input.value, input.checked]));
    const rowsChanged = previous.size !== sources.size || result.sources.some(row => {
      const before = previous.get(row.id);
      return !before || ['name', 'approvals', 'credits', 'requiresApiKey', 'connected', 'supported', 'fulfillmentMaxHours'].some(key => row[key] !== before[key])
        || typeof row.resourceScope !== typeof before.resourceScope
        || ((!row.connected || !row.supported) && row.checked !== before.checked);
    });
    if (rowsChanged) {
      const focusedElement = document.activeElement;
      const focused = inputs.find(input => input === focusedElement)?.value;
      const bodyScrollTop = body.scrollTop;
      const sourcesScrollTop = sourcesSheet.scrollTop;
      sourcesSheet.innerHTML = renderSources(result.sources);
      for (const input of sourcesSheet.querySelectorAll('[name="activity-source"]')) {
        if (changes.has(input.value)) input.checked = changes.get(input.value);
        if (input.value === focused) input.focus({ preventScroll: true });
      }
      const nextHours = sourcesSheet.querySelector('[data-activity-fulfillment-hours]');
      if (nextHours && hoursDraft !== undefined) nextHours.value = hoursDraft;
      if (nextHours && hoursInput === focusedElement) nextHours.focus({ preventScroll: true });
      for (const input of sourcesSheet.querySelectorAll('[data-activity-resource]')) {
        const id = input.dataset.activityResource;
        if (resourceDrafts.has(id)) input.value = resourceDrafts.get(id);
        if (focusedElement?.dataset?.activityResource === id) input.focus({ preventScroll: true });
      }
      sourcesSheet.scrollTop = sourcesScrollTop;
      body.scrollTop = bodyScrollTop;
    } else {
      for (const input of inputs) if (!changes.has(input.value)) input.checked = sources.get(input.value)?.checked === true;
      if (hoursInput && hoursDraft === undefined) hoursInput.value = String(sources.get('woocommerce')?.fulfillmentHours ?? beforeHours);
      for (const input of resources) {
        const id = input.dataset.activityResource;
        if (!resourceDrafts.has(id)) input.value = sources.get(id)?.resourceScope ?? '';
      }
    }
    }
    data = { ...data, ...result };
    for (const input of body.querySelectorAll('input')) input.disabled = !data.available;
    save.disabled = !data.available;
    body.querySelector('[data-activity-error]').textContent = result.available ? '' : t('updates.unavailable');
  };
  stopCheckRefresh = window.orkas.onPushEvent?.('projects:updates-changed', () => void refreshSettings());
  void refreshSettings();
  body.addEventListener('click', event => {
    const connect = event.target.closest('[data-activity-connect]');
    if (!connect || overlay.dataset.saving) return;
    close();
    setView('connectors', null, { entryPoint: 'home' });
    void Promise.resolve(window.focusConnectorById?.(connect.dataset.activityConnect))
      .then(found => { if (!found) uiToast(t('updates.unavailable')); })
      .catch(() => uiToast(t('updates.unavailable')));
  });
  sourcesSheet.addEventListener('input', event => {
    if (event.target.matches('[data-activity-resource]')) event.target.setCustomValidity('');
  });
  save.disabled = !data.available;
  save.addEventListener('click', async () => {
    if (overlay.dataset.saving || !data.available || owner !== _updatesAccount()) return;
    const enabled = body.querySelector('[data-activity-enabled]').checked;
    const sourceEdits = Array.from(body.querySelectorAll('[name="activity-source"]'))
      .filter(input => data.sources.find(row => row.id === input.value)?.checked !== input.checked)
      .map(input => ({ id: input.value, selected: input.checked }));
    for (const input of sourcesSheet.querySelectorAll('[data-activity-resource]')) {
      const id = input.dataset.activityResource;
      if (!sourcesSheet.querySelector(`[name="activity-source"][value="${id}"]`)?.checked) continue;
      const scope = input.value.trim();
      input.setCustomValidity(_activityResourcePatterns[id]?.test(scope) ? '' : t('updates.activity.resource.invalid'));
      if (!input.reportValidity()) { input.focus(); return; }
      const edit = sourceEdits.find(row => row.id === id);
      if (edit) edit.resourceScope = scope;
      else if (scope !== data.sources.find(row => row.id === id)?.resourceScope) {
        sourceEdits.push({ id, selected: true, resourceScope: scope });
      }
    }
    const hoursInput = sourcesSheet.querySelector('[data-activity-fulfillment-hours]');
    if (hoursInput && sourcesSheet.querySelector('[name="activity-source"][value="woocommerce"]')?.checked) {
      if (!hoursInput.reportValidity()) return;
      const hours = hoursInput.valueAsNumber;
      if (hours !== data.sources.find(row => row.id === 'woocommerce')?.fulfillmentHours) {
        const edit = sourceEdits.find(row => row.id === 'woocommerce');
        if (edit) edit.fulfillmentHours = hours;
        else sourceEdits.push({ id: 'woocommerce', selected: true, fulfillmentHours: hours });
      }
    }
    if (enabled === data.enabled && !sourceEdits.length) { close(); return; }
    const payload = { ...(enabled !== data.enabled ? { enabled } : {}), sourceEdits };
    overlay.dataset.saving = '1';
    for (const input of overlay.querySelectorAll('input,button')) input.disabled = true;
    const result = await window.orkas.invoke('connectorActivity.save', payload).catch(() => null);
    if (owner !== _updatesAccount()) { close(); return; }
    if (result?.ok) {
      close();
      homeRefresh();
      return;
    }
    delete overlay.dataset.saving;
    for (const input of overlay.querySelectorAll('input,button')) input.disabled = false;
    renderCheck();
    const busy = result?.reason === 'activity_busy';
    const key = busy ? 'common.processing' : 'settings.save_failed';
    body.querySelector('[data-activity-error]').textContent = t(key);
    void refreshSettings?.();
    save.focus();
  });
}

window.mountConnectorActivityHome = function mountConnectorActivityHome() {
  const actions = document.getElementById('home-activity-actions');
  if (!actions || actions.querySelector('[data-activity-open]')) return;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-sm';
  button.dataset.activityOpen = '1';
  button.setAttribute('aria-haspopup', 'dialog');
  button.innerHTML = uiIconHtml('settings') + '<span></span>';
  const emptyActions = document.getElementById('home-empty-activity-actions');
  const description = document.createElement('p');
  const emptyButton = document.createElement('button');
  emptyButton.type = 'button';
  emptyButton.className = 'btn';
  emptyButton.setAttribute('aria-haspopup', 'dialog');
  emptyButton.addEventListener('click', () => void _activitySettings());
  const updateLabel = () => {
    button.querySelector('span').textContent = t('updates.activity.manage');
    description.textContent = t('updates.activity.discover');
    emptyButton.textContent = t('updates.activity.manage');
  };
  updateLabel();
  window.addEventListener('i18n-change', updateLabel);
  button.addEventListener('click', () => void _activitySettings());
  actions.append(button);
  emptyActions?.append(description, emptyButton);
};

window.openConnectorActivityDetail = async function openConnectorActivityDetail(id) {
  const owner = _updatesAccount();
  const result = await window.orkas.invoke('connectorActivity.detail', { id }).catch(() => null);
  if (owner !== _updatesAccount()) return;
  const card = result?.card;
  if (!card) {

    uiToast(t('updates.unavailable'));
    return;
  }
  const at = new Intl.DateTimeFormat(getLocaleMeta(getLang()).intlLocale, { dateStyle: 'medium', timeStyle: 'short' }).format(card.at);
  const urls = Array.isArray(card.urls) ? card.urls : [card.url];
  const links = [...new Set(urls.flatMap(value => {
    if (typeof value !== 'string') return [];
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password ? [url.href] : [];
    } catch { return []; }
  }))];
  const progress = card.group === 'recent';
  const actions = progress
    ? `<button type="button" class="btn btn-primary" data-activity-dismiss>${escapeHtml(t('updates.activity.got_it'))}</button>`
    : `<button type="button" class="btn" data-activity-dismiss>${escapeHtml(t('updates.activity.ignore'))}</button>
       <button type="button" class="btn btn-primary" data-activity-handle>${escapeHtml(t('updates.activity.handle'))}</button>`;
  const { overlay, close } = _activityDialog(card.title,
    `<div class="modal-body connector-activity-detail"><p class="muted">${escapeHtml([card.connector, card.account, at].filter(Boolean).join(' · '))}</p><p>${escapeHtml(card.summary)}</p>
      ${card.action ? `<p><strong>${escapeHtml(t('updates.activity.next'))}</strong><br>${escapeHtml(card.action.text)}${card.action.dueDate ? ` · ${escapeHtml(card.action.dueDate)}` : ''}</p>` : ''}
      ${links.map(url => `<div><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a></div>`).join('')}</div>
    <div class="modal-actions">${actions}</div>`, { showClose: true });

  const dismiss = overlay.querySelector('[data-activity-dismiss]');
  const controls = overlay.querySelectorAll('button');
  dismiss.addEventListener('click', async () => {
    if (owner !== _updatesAccount()) { close(); return; }
    if (overlay.dataset.saving) return;
    overlay.dataset.saving = '1';
    for (const control of controls) control.disabled = true;
    const result = await window.orkas.invoke('connectorActivity.ignore', { id, at: card.at }).catch(() => null);

    if (!overlay.isConnected) return;
    if (owner !== _updatesAccount()) { close(); return; }
    if (result?.ok && result.ignored) {
      close();
      window.dispatchEvent(new Event('connector-activity-change'));
      return;
    }
    delete overlay.dataset.saving;
    for (const control of controls) control.disabled = false;
    dismiss.focus();
    uiToast(progress ? t('updates.activity.dismiss_failed') : t('updates.activity.ignore_failed'));
  });
  const handle = overlay.querySelector('[data-activity-handle]');
  handle?.addEventListener('click', async () => {
    if (owner !== _updatesAccount()) { close(); return; }
    if (overlay.dataset.saving) return;
    if (!isModelConfigured()) { close(); ensureModelConfigured(); return; }
    const navigationEpoch = _composerNavigationEpoch;
    overlay.dataset.saving = '1';
    for (const control of controls) control.disabled = true;
    handle.setAttribute('aria-busy', 'true');
    handle.textContent = t('common.loading');
    const result = await window.orkas.invoke('connectorActivity.handle', { id, at: card.at }).catch(() => null);
    const conversation = result?.conversation;
    if (!overlay.isConnected) return;
    if (owner !== _updatesAccount()) { close(); return; }
    if (result?.ok && conversation?.conversation_id) {
      close();
      _cacheCreatedConversation(conversation);
      renderConversationList();
      if (navigationEpoch === _composerNavigationEpoch) {
        setView('conversation', conversation.conversation_id, { entryPoint: conversation.project_id ? 'project' : 'home' });
      }
      return;
    }
    delete overlay.dataset.saving;
    for (const control of controls) control.disabled = false;
    handle.removeAttribute('aria-busy');
    handle.textContent = t('updates.activity.handle');
    handle.focus();
    const errorKey = {
      activity_unavailable: 'updates.unavailable',
      activity_pending: 'common.processing',
      activity_source_required: 'updates.activity.failure.auth',
      activity_read_failed: 'updates.activity.source_read_failed',
    }[result?.reason] || 'chat.create_conv_failed';
    uiToast(t(errorKey));
  });
};
