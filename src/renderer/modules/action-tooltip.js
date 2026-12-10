// Short action names use the browser toolbar's tooltip chrome. Browser toolbar
// hints stay in their own shell to keep them above the native page.
(() => {
  // AiSelect also ships in app frames that do not load desktop modules.
  const selector = 'button:is([data-action-tooltip], .ai-select-search-clear)';
  const tooltip = document.createElement('div');
  tooltip.className = 'action-tooltip';
  tooltip.setAttribute('popover', 'manual');
  tooltip.setAttribute('aria-hidden', 'true');
  let trigger = null;
  const observer = new MutationObserver(refresh);

  function hide() {
    if (!trigger) return;
    trigger = null;
    observer.disconnect();
    tooltip.hidePopover();
  }

  function refresh() {
    const label = trigger?.getAttribute('aria-label')?.trim();
    if (!label || !trigger.isConnected || !trigger.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
      hide();
      return;
    }
    const bounds = trigger.getBoundingClientRect();
    const viewport = document.documentElement;
    if (bounds.bottom <= 0 || bounds.top >= viewport.clientHeight
      || bounds.right <= 0 || bounds.left >= viewport.clientWidth) {
      hide();
      return;
    }
    // An empty title also blocks a native hint inherited from a containing row.
    if (trigger.getAttribute('title') !== '') trigger.setAttribute('title', '');
    if (tooltip.textContent !== label) tooltip.textContent = label;
    if (!tooltip.matches(':popover-open')) tooltip.showPopover();
    const width = tooltip.offsetWidth;
    const centered = bounds.left + (bounds.width - width) / 2;
    const placement = _dropdownVerticalPlacement(bounds, tooltip.offsetHeight, viewport.clientHeight);
    tooltip.style.left = Math.max(8, Math.min(centered, viewport.clientWidth - width - 8)) + 'px';
    tooltip.style.top = placement.top + 'px';
  }

  function show(button) {
    if (button === trigger) return;
    hide();
    trigger = button;
    if (!tooltip.isConnected) document.body.appendChild(tooltip);
    refresh();
    if (!trigger) return;
    observer.observe(trigger, { attributeFilter: ['aria-label', 'title', 'hidden', 'class', 'style'] });
    // A panel can hide or replace its buttons while the pointer is stationary.
    for (let parent = trigger.parentElement; parent; parent = parent.parentElement) {
      observer.observe(parent, { childList: true, attributeFilter: ['hidden', 'class', 'style', 'open'] });
    }
  }

  document.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    const button = event.target.closest?.(selector);
    if (button && !button.contains(event.relatedTarget)) show(button);
  }, true);
  document.addEventListener('pointerout', event => {
    if (trigger?.contains(event.target) && !trigger.contains(event.relatedTarget)) hide();
  }, true);
  document.addEventListener('focusin', event => {
    if (event.target.matches?.(selector + ':focus-visible')) show(event.target);
  }, true);
  document.addEventListener('focusout', event => { if (event.target === trigger) hide(); }, true);
  for (const event of ['pointerdown', 'click', 'scroll']) document.addEventListener(event, hide, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) hide();
  }, true);
  window.addEventListener('blur', hide);
  window.addEventListener('resize', refresh);
})();
