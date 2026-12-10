const _MODEL_THINKING_LABELS = Object.freeze({
  off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max',
});

function _modelLabelWithThinking(name, level) {
  return _MODEL_THINKING_LABELS[level] ? `${name} · ${_MODEL_THINKING_LABELS[level]}` : name;
}

async function _saveModelThinking(entryId, model, level) {
  const result = await window.orkas.invoke('auth.setEntryThinking', { entryId, model, level });
  if (result?.ok) window.dispatchEvent(new CustomEvent('orkas:model-thinking-changed', { detail: result.updates }));
  return result;
}

function _applyModelThinkingUpdates(entries, updates) {
  const updated = new Set();
  if (!Array.isArray(updates)) return updated;
  const byId = new Map(updates.map(update => [update.entryId, update]));
  for (const entry of entries) {
    const update = byId.get(entry.entryId);
    if (update?.model !== entry.model) continue;
    entry.thinkingLevel = update.level;
    updated.add(entry.entryId);
  }
  return updated;
}

function _createModelThinkingBar({ read, save, onLayout }) {
  const element = document.createElement('div');
  element.className = 'model-thinking-options';
  element.hidden = true;
  const label = document.createElement('div');
  label.className = 'model-thinking-label';
  label.textContent = t('model.thinking_level');
  const bar = document.createElement('div');
  bar.className = 'model-thinking-segments project-detail-tab-group project-todo-shared-filter todo-scroll-track';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', label.textContent);
  element.append(label, bar);

  let revision = 0;
  let saving = false;
  const updateEdges = () => {
    const offset = Math.abs(bar.scrollLeft);
    const more = offset + bar.clientWidth < bar.scrollWidth - 1;
    const rtl = getComputedStyle(bar).direction === 'rtl';
    bar.classList.toggle('is-fade-left', rtl ? more : offset > 1);
    bar.classList.toggle('is-fade-right', rtl ? offset > 1 : more);
  };
  const select = (value) => {
    for (const button of bar.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.value === (value ?? '')));
    }
  };
  bar.addEventListener('scroll', updateEdges, { passive: true });
  bar.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229 || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const options = [...bar.querySelectorAll('button')];
    const at = options.indexOf(event.target);
    if (at < 0) return;
    const rtl = getComputedStyle(bar).direction === 'rtl';
    const step = (event.key === 'ArrowRight') !== rtl ? 1 : -1;
    const next = options[(at + options.length + step) % options.length];
    event.preventDefault();
    event.stopPropagation();
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  async function refresh() {
    const current = ++revision;
    element.hidden = true;
    const data = await read().catch(() => null);
    if (!data?.ok || !data.levels.length || current !== revision) return;
    bar.replaceChildren();
    for (const level of [null, ...data.levels]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-sm';
      button.value = level ?? '';
      button.textContent = level === null ? t('agents.cli_default') : _MODEL_THINKING_LABELS[level];
      button.addEventListener('click', async () => {
        // Default also clears a provider preference that this model cannot use.
        if (saving || (level !== null && button.getAttribute('aria-pressed') === 'true')) return;
        saving = true;
        try {
          const result = await save(data.model, level);
          if (result?.ok) {
            if (current === revision) select(result.level);
          } else uiToast(t('settings.save_failed'), { variant: 'error' });
        } catch (_) {
          uiToast(t('settings.save_failed'), { variant: 'error' });
        } finally {
          saving = false;
        }
      });
      bar.appendChild(button);
    }
    element.hidden = false;
    select(data.level);
    // The localized Default label and longer levels need their natural width.
    // Include the popover and section insets before applying the viewport cap.
    bar.style.width = 'max-content';
    const naturalWidth = bar.scrollWidth;
    bar.style.width = '';
    onLayout(Math.max(220, Math.min(384, naturalWidth + 30)));
    const active = bar.querySelector('[aria-pressed="true"]');
    if (active && bar.scrollWidth > bar.clientWidth) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateEdges();
  }

  return { element, refresh, updateEdges };
}
