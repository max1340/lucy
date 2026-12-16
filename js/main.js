'use strict';

import { CONFIG, REFRESH_MS, WINDOW_DAYS } from './config.js';
import { normalizeEvent, pluralEvents, sortEvents } from './events.js';
import { fetchSummary, isValidCron, pollForUpdate, triggerWorkflowSync, validateMoodleUrl } from './github.js';
import { clearSession, loadPrefs, loadSession, savePrefs, saveSession } from './storage.js';
import { activateTab, initTabs, observeIndicator, syncSlidingIndicator } from './tabs.js';
import {
  $,
  announce,
  computeListSignature,
  copyLink,
  getFilteredEvents,
  renderCourseFilter,
  renderEvents,
  renderNext,
  renderStatus,
  renderUpdated,
  setSettingsStatus,
} from './ui.js';

const state = {
  summary: null,
  events: [],
  local: false,
  eventFilter: 'all',
  selectedCourse: '',
  requestId: 0,
  listSignature: '',
  savedCron: '',
  busy: false,
};

function selectCourse(course) {
  state.selectedCourse = course;
  renderCourseFilter(state, selectCourse);
  renderEvents(state, selectCourse);
}

function renderAll() {
  renderStatus(state);
  renderNext(state);
  renderCourseFilter(state, selectCourse);
  renderEvents(state, selectCourse);
  renderUpdated(state);
}

function applySummary(data) {
  state.summary = data;
  state.local = false;
  state.events = sortEvents((data.events || []).map(normalizeEvent).filter(Boolean));
  renderAll();
}

async function loadSummary(options = {}) {
  if (state.local && !options.force) return false;
  const requestId = ++state.requestId;
  try {
    const data = await fetchSummary();
    if (requestId !== state.requestId) return false;
    applySummary(data);
    return true;
  } catch (err) {
    if (requestId !== state.requestId) return false;
    if (!state.summary && !options.quiet) {
      $('status-pill').textContent = 'нет данных';
      $('status-pill').className = 'pill pill-err';
      const msg = $('status-message');
      msg.textContent = 'Не удалось загрузить summary.json (' + err.message +
        '). Откройте «Настройки» и запустите синхронизацию.';
      msg.hidden = false;
    }
    return false;
  }
}

function setEventFilter(filter) {
  if (filter !== 'all' && filter !== 'deadlines') return;
  state.eventFilter = filter;
  const group = document.querySelector('.segmented-filter');
  let activeBtn = null;
  document.querySelectorAll('[data-event-filter]').forEach((btn) => {
    const active = btn.dataset.eventFilter === filter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    if (active) activeBtn = btn;
  });
  if (group && activeBtn) syncSlidingIndicator(group, activeBtn);
  renderEvents(state, selectCourse);
}

function initEventFilter() {
  const group = document.querySelector('.segmented-filter');
  document.querySelectorAll('[data-event-filter]').forEach((btn) => {
    btn.addEventListener('click', () => setEventFilter(btn.dataset.eventFilter));
  });
  observeIndicator(group, () => group.querySelector('[aria-pressed="true"]'));
  const active = group && group.querySelector('[aria-pressed="true"]');
  if (group && active) syncSlidingIndicator(group, active);
}

function currentCron() {
  const freq = $('frequency').value;
  return freq === 'custom' ? $('custom-cron').value.trim() : freq;
}

function setBusy(busy) {
  state.busy = busy;
  $('save-btn').disabled = busy;
  $('preview-btn').disabled = busy;
}

async function saveAndSync() {
  if (state.busy) return;
  const url = $('moodle-url').value.trim();
  const token = $('gh-token').value.trim();
  const cron = currentCron();
  const frequency = $('frequency').value;

  saveSession({ url, token });

  if (frequency === 'custom' && !cron) {
    setSettingsStatus('Введите cron-выражение или выберите готовый вариант.', 'err');
    $('custom-cron').setAttribute('aria-invalid', 'true');
    $('custom-cron').focus();
    return;
  }
  if (cron && !isValidCron(cron)) {
    setSettingsStatus('Некорректное cron-выражение. Пример: 7 */6 * * *', 'err');
    const field = frequency === 'custom' ? $('custom-cron') : $('frequency');
    field.setAttribute('aria-invalid', 'true');
    field.focus();
    return;
  }
  $('custom-cron').removeAttribute('aria-invalid');
  $('moodle-url').removeAttribute('aria-invalid');

  const urlErr = validateMoodleUrl(url, { required: false });
  if (urlErr) {
    setSettingsStatus(urlErr, 'err');
    $('moodle-url').setAttribute('aria-invalid', 'true');
    $('moodle-url').focus();
    return;
  }

  if (!token) {
    setSettingsStatus('Токен не указан — запускаю локальный предпросмотр…');
    await localPreview(url);
    return;
  }

  setBusy(true);
  try {
    setSettingsStatus('Проверяю доступ к GitHub и запускаю синхронизацию…');
    const cronChanged = Boolean(cron && cron !== state.savedCron);
    const syncRes = await triggerWorkflowSync(token, cronChanged, cron);
    if (!syncRes.ok) {
      setSettingsStatus(syncRes.message, 'err', syncRes.linkHref, syncRes.linkText);
      return;
    }

    let baseline = state.summary && state.summary.checked_at;
    if (!baseline) {
      try {
        const current = await fetchSummary();
        baseline = current.checked_at || '';
      } catch (e) {
        /* сеть недоступна — ждём по времени */
      }
    }
    if (!baseline) baseline = new Date(Date.now() - 60000).toISOString();

    setSettingsStatus('Синхронизация запущена. Жду обновления данных (обычно до 2 минут)…');
    const updated = await pollForUpdate(baseline, applySummary);
    if (!updated) {
      setSettingsStatus(
        'Запуск отправлен, но новые данные не появились за 5 минут. Проверьте ход выполнения.',
        'err',
        CONFIG.ACTIONS_URL,
        'Открыть Actions',
      );
      return;
    }
    if (updated.status === 'ok') {
      const count = updated.upcoming_count != null ? updated.upcoming_count : updated.events.length;
      setSettingsStatus(
        'Готово: календарь обновлён. Событий в сводке: ' + count + '.',
        'ok',
        CONFIG.ACTIONS_URL,
        'Ход выполнения',
      );
      announce('Синхронизация завершена. Календарь обновлён.');
      if (cronChanged) {
        state.savedCron = cron;
        savePrefs({ cron });
      }
    } else {
      setSettingsStatus(
        'Синхронизация завершилась со статусом «' + (updated.status || 'неизвестно') + '»: ' + (updated.message || ''),
        'err',
        CONFIG.ACTIONS_URL,
        'Открыть Actions',
      );
    }
  } catch (err) {
    setSettingsStatus('Ошибка сети при обращении к api.github.com: ' + err.message, 'err');
  } finally {
    setBusy(false);
  }
}

async function localPreview(url) {
  const error = validateMoodleUrl(url, { required: true });
  if (error) {
    setSettingsStatus(error, 'err');
    $('moodle-url').setAttribute('aria-invalid', 'true');
    $('moodle-url').focus();
    return;
  }
  if (state.busy) return;
  setBusy(true);
  setSettingsStatus('Загружаю .ics напрямую в браузер…');
  try {
    const [resp, parser] = await Promise.all([
      fetch(url, { cache: 'no-store', credentials: 'omit' }),
      import('./ics-parser.js'),
    ]);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const text = await resp.text();
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('ответ не похож на .ics');
    const now = new Date();
    const horizon = new Date(now.getTime() + WINDOW_DAYS * 86400000);
    const events = sortEvents(
      parser.parseICS(text)
        .map(normalizeEvent)
        .filter(Boolean)
        .filter((e) => e.end >= now && e.start <= horizon),
    );
    state.local = true;
    state.summary = null;
    state.events = events;
    renderAll();
    setSettingsStatus(
      'Предпросмотр построен локально: ' + events.length + ' ' + pluralEvents(events.length) +
      ' на 14 дней. Для автообновления нужен GitHub-токен.',
      'ok',
    );
    announce('Локальный предпросмотр построен.');
    activateTab('calendar', { updateHash: true });
  } catch (err) {
    setSettingsStatus(
      'Не удалось загрузить календарь напрямую: ' + err.message +
      '. Moodle обычно запрещает браузерные запросы (CORS), а публичные прокси не используются, ' +
      'чтобы не раскрывать секретную ссылку. Синхронизация выполняется через GitHub Actions.',
      'err',
    );
  } finally {
    setBusy(false);
  }
}

async function exitPreview() {
  state.local = false;
  state.summary = null;
  state.events = [];
  $('status-pill').textContent = 'загрузка…';
  $('status-pill').className = 'pill pill-muted';
  renderAll();
  setSettingsStatus('Возвращаюсь к данным сайта…');
  const ok = await loadSummary({ force: true });
  setSettingsStatus(
    ok ? 'Показаны данные сайта.' : 'Не удалось загрузить данные сайта. Проверьте соединение.',
    ok ? 'ok' : 'err',
  );
}

function populateLinks() {
  $('https-link').textContent = CONFIG.HTTPS_ICS;
  $('webcal-link').textContent = CONFIG.WEBCAL_ICS;
  $('google-btn').href = 'https://calendar.google.com/calendar/render?cid=' + encodeURIComponent(CONFIG.HTTPS_ICS);
  $('apple-btn').href = CONFIG.WEBCAL_ICS;
  $('secrets-link').href = CONFIG.SECRETS_URL;
  const repoEl = $('repo-slug');
  if (repoEl) repoEl.textContent = CONFIG.REPO;
}

function tick() {
  if (document.hidden) return;
  renderNext(state);
  renderUpdated(state);
  const now = new Date();
  const list = getFilteredEvents(state, now);
  if (computeListSignature(list, state, now) !== state.listSignature) {
    renderCourseFilter(state, selectCourse);
    renderEvents(state, selectCourse);
  }
}

function init() {
  populateLinks();
  initTabs();
  initEventFilter();

  const prefs = loadPrefs();
  const session = loadSession();
  $('moodle-url').value = session.url || '';
  $('gh-token').value = session.token || '';
  state.savedCron = prefs.cron || '';

  const freq = $('frequency');
  const known = Array.from(freq.options).some((o) => o.value === prefs.cron);
  if (prefs.cron && known) {
    freq.value = prefs.cron;
  } else if (prefs.cron) {
    freq.value = 'custom';
    $('custom-cron').value = prefs.cron;
    $('custom-cron-field').hidden = false;
  }
  freq.addEventListener('change', () => {
    $('custom-cron-field').hidden = freq.value !== 'custom';
    freq.removeAttribute('aria-invalid');
    if (freq.value === 'custom') $('custom-cron').focus();
  });

  const persistSession = () => saveSession({
    url: $('moodle-url').value.trim(),
    token: $('gh-token').value.trim(),
  });
  $('moodle-url').addEventListener('blur', persistSession);
  $('gh-token').addEventListener('blur', persistSession);

  const toggleTokenBtn = $('toggle-token-btn');
  if (toggleTokenBtn) {
    toggleTokenBtn.addEventListener('click', () => {
      const input = $('gh-token');
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      toggleTokenBtn.setAttribute('aria-pressed', reveal ? 'true' : 'false');
      toggleTokenBtn.textContent = reveal ? 'Скрыть' : 'Показать';
    });
  }

  const clearTokenBtn = $('clear-token-btn');
  if (clearTokenBtn) {
    clearTokenBtn.addEventListener('click', () => {
      $('gh-token').value = '';
      clearSession();
      saveSession({ url: $('moodle-url').value.trim(), token: '' });
      setSettingsStatus('Токен удалён из памяти вкладки.');
      announce('Токен удалён');
    });
  }

  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => copyLink(btn));
  });
  $('search').addEventListener('input', () => renderEvents(state, selectCourse));

  const settingsForm = $('settings-form');
  if (settingsForm) {
    settingsForm.addEventListener('submit', (e) => {
      e.preventDefault();
      saveAndSync();
    });
  } else {
    $('save-btn').addEventListener('click', saveAndSync);
  }
  $('preview-btn').addEventListener('click', () => localPreview($('moodle-url').value.trim()));
  $('exit-preview-btn').addEventListener('click', exitPreview);

  loadSummary();
  setInterval(tick, 30000);
  setInterval(() => {
    if (!document.hidden && !state.local) loadSummary({ quiet: true });
  }, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      tick();
      if (!state.local) loadSummary({ quiet: true });
    }
  });
}

document.addEventListener('DOMContentLoaded', init);
