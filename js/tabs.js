'use strict';

import { TAB_NAMES } from './config.js';

export function syncSlidingIndicator(container, activeEl) {
  if (!container || !activeEl) return;
  const x = activeEl.offsetLeft;
  const w = activeEl.offsetWidth;
  if (!w) return;
  container.style.setProperty('--indicator-x', x + 'px');
  container.style.setProperty('--indicator-w', w + 'px');
  if (!container.dataset.ready) {
    requestAnimationFrame(() => {
      container.dataset.ready = 'true';
    });
  }
}

export function observeIndicator(container, getActive) {
  if (!container || typeof ResizeObserver === 'undefined') return;
  const ro = new ResizeObserver(() => {
    const active = getActive();
    if (active) syncSlidingIndicator(container, active);
  });
  ro.observe(container);
}

function hashTab() {
  const hash = window.location.hash.replace('#', '');
  return TAB_NAMES.includes(hash) ? hash : 'calendar';
}

export function activateTab(name, options = {}) {
  const target = TAB_NAMES.includes(name) ? name : 'calendar';
  const tabs = Array.from(document.querySelectorAll('[role="tab"][data-tab]'));
  const panels = Array.from(document.querySelectorAll('[role="tabpanel"][data-panel]'));
  const selected = tabs.find((tab) => tab.dataset.tab === target);
  if (!selected) return;

  const focusWillBeHidden = panels.some(
    (panel) => panel.dataset.panel !== target && panel.contains(document.activeElement),
  );

  tabs.forEach((tab) => {
    const isSelected = tab === selected;
    tab.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    tab.tabIndex = isSelected ? 0 : -1;
  });
  panels.forEach((panel) => {
    panel.hidden = panel.dataset.panel !== target;
  });

  syncSlidingIndicator(selected.closest('.tabs'), selected);

  if (options.updateHash && window.location.hash !== '#' + target) {
    const method = options.historyMode === 'replace' ? 'replaceState' : 'pushState';
    history[method]({ tab: target }, '', '#' + target);
  }
  if (options.focus || focusWillBeHidden) selected.focus();
}

function syncTabFromLocation() {
  activateTab(hashTab(), { updateHash: false });
}

export function initTabs() {
  const tablist = document.querySelector('.tabs');
  const tabs = Array.from(document.querySelectorAll('[role="tab"][data-tab]'));
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => {
      activateTab(tab.dataset.tab, { updateHash: true });
    });
    tab.addEventListener('keydown', (event) => {
      let nextIndex = -1;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        nextIndex = (index + 1) % tabs.length;
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = tabs.length - 1;
      }
      if (nextIndex < 0) return;
      event.preventDefault();
      activateTab(tabs[nextIndex].dataset.tab, { updateHash: true, historyMode: 'replace', focus: true });
    });
  });

  observeIndicator(tablist, () => document.querySelector('.tab[aria-selected="true"]'));
  window.addEventListener('popstate', syncTabFromLocation);
  window.addEventListener('hashchange', syncTabFromLocation);
  syncTabFromLocation();
}
