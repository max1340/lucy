'use strict';

/* Lucy — календарь Moodle. Без фреймворков, только браузерные API. */

const REPO = 'max1340/lucy';
const HTTPS_ICS = 'https://max1340.github.io/lucy/calendar.ics';
const WEBCAL_ICS = 'webcal://max1340.github.io/lucy/calendar.ics';
const ACTIONS_URL = 'https://github.com/' + REPO + '/actions/workflows/sync.yml';
const SECRETS_URL = 'https://github.com/' + REPO + '/settings/secrets/actions';
const PREFS_KEY = 'lucy.prefs.v1';
const SESSION_KEY = 'lucy.session.v1';
const WINDOW_DAYS = 14;
const POLL_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_MS = 5 * 60 * 1000;

const TYPE_LABELS = { lesson: 'Занятие', deadline: 'Дедлайн', quiz: 'Тест', opening: 'Открытие', event: 'Событие' };

const $ = (id) => document.getElementById(id);

const state = {
  summary: null,
  events: [],
  local: false,
  eventFilter: 'all',
  requestId: 0,
  listSignature: '',
  savedCron: '',
  busy: false,
};

const fmtTime = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const fmtDay = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtDayShort = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
const fmtFull = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

/* ---------- localStorage / sessionStorage ---------- */

function readJson(storage, key) {
  try { return JSON.parse(storage.getItem(key)) || {}; } catch (e) { return {}; }
}

function writeJson(storage, key, value) {
  try { storage.setItem(key, JSON.stringify(value)); } catch (e) { /* приватный режим */ }
}

function loadPrefs() { return readJson(localStorage, PREFS_KEY); }
function savePrefs(prefs) { writeJson(localStorage, PREFS_KEY, prefs); }
function loadSession() { return readJson(sessionStorage, SESSION_KEY); }
function saveSession(session) { writeJson(sessionStorage, SESSION_KEY, session); }

/* ---------- Даты и события ---------- */

function makeElement(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function dayKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

function dayDiff(date, now) {
  const a = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const b = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((a - b) / 86400000);
}

function parseYmd(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  const date = new Date(+m[1], +m[2] - 1, +m[3]);
  return isNaN(date.getTime()) ? null : date;
}

function normalizeEvent(raw) {
  const title = String(raw.title || '(без названия)');
  const allDay = !!raw.all_day;
  let start;
  let end;
  if (allDay) {
    start = parseYmd(raw.start);
    end = parseYmd(raw.end) || (start ? new Date(start.getTime() + 86400000) : null);
    if (!start || !end) return null;
    if (end <= start) end = new Date(start.getTime() + 86400000);
  } else {
    start = new Date(raw.start);
    end = new Date(raw.end || raw.start);
    if (isNaN(start.getTime())) return null;
    if (isNaN(end.getTime()) || end < start) end = new Date(start.getTime());
  }
  const inferred = classifyText(title, '');
  const serverType = raw.type || 'event';
  return {
    uid: raw.uid || '',
    title: title,
    course: raw.course || '',
    categories: Array.isArray(raw.categories) ? raw.categories : [],
    type: inferred !== 'event' ? inferred : serverType,
    start: start,
    end: end,
    allDay: allDay,
    location: raw.location || '',
    link: raw.link || '',
    description: raw.description || '',
    recurring: !!raw.recurring,
  };
}

function sortEvents(list) {
  return list.sort((a, b) => (a.start - b.start) || (a.end - b.end) || a.title.localeCompare(b.title));
}

function timeRange(ev) {
  if (ev.allDay) {
    const days = Math.round((ev.end - ev.start) / 86400000);
    if (days > 1) {
      const last = new Date(ev.end.getTime() - 86400000);
      return 'весь день · до ' + fmtDayShort.format(last);
    }
    return 'весь день';
  }
  const start = fmtTime.format(ev.start);
  if (ev.end > ev.start) {
    if (dayKey(ev.start) === dayKey(ev.end)) return start + '–' + fmtTime.format(ev.end);
    return start + ' – ' + fmtDay.format(ev.end) + ', ' + fmtTime.format(ev.end);
  }
  return start;
}

function countdownText(ev, now) {
  if (ev.allDay) {
    const d = dayDiff(ev.start, now);
    if (d <= 0) return 'сегодня';
    if (d === 1) return 'завтра';
    return 'через ' + d + ' дн.';
  }
  if (ev.start <= now && ev.end >= now) return 'идёт сейчас';
  const mins = Math.ceil((ev.start - now) / 60000);
  if (mins < 60) return 'через ' + mins + ' мин';
  if (mins < 1440) return 'через ' + Math.floor(mins / 60) + ' ч ' + (mins % 60) + ' мин';
  return 'через ' + dayDiff(ev.start, now) + ' дн.';
}

/* ---------- Bidi и язык содержимого ---------- */

function textLang(text) {
  if (/[\u0590-\u05FF\uFB1D-\uFB4F]/.test(text || '')) return 'he';
  if (/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text || '')) return 'ar';
  return '';
}

function bidiDirection(text) {
  return textLang(text) ? 'rtl' : 'ltr';
}

function setBidiText(el, text) {
  el.textContent = text;
  const lang = textLang(text);
  el.setAttribute('dir', bidiDirection(text));
  if (lang) el.setAttribute('lang', lang); else el.removeAttribute('lang');
  return el;
}

function makeBidiElement(tag, className, text) {
  return setBidiText(makeElement(tag, className), text);
}

function appendMetaItem(parent, node) {
  if (!node || !node.textContent) return;
  const wrap = makeElement('span', 'meta-item');
  if (parent.childElementCount) {
    const separator = makeElement('span', 'meta-sep', '·');
    separator.setAttribute('aria-hidden', 'true');
    wrap.appendChild(separator);
  }
  wrap.appendChild(node);
  parent.appendChild(wrap);
}

function renderMeta(target, bits) {
  target.textContent = '';
  for (const bit of bits) {
    const node = bit.node || (bit.bidi
      ? makeBidiElement('span', 'bidi-text', bit.text)
      : makeElement('span', '', bit.text));
    appendMetaItem(target, node);
  }
}

/* Разбирает «80125-Название» на код и название; без совпадения код пустой. */
function splitCourse(course) {
  const trimmed = String(course || '').trim();
  const m = /^(\d+)-\s*(.+)$/.exec(trimmed);
  if (!m) return { code: '', name: trimmed };
  return { code: m[1], name: m[2].trim() };
}

function courseNode(course, className) {
  const wrap = makeElement('div', className);
  const parts = splitCourse(course);
  if (parts.code) wrap.appendChild(makeElement('span', 'course-code', parts.code));
  if (parts.name) wrap.appendChild(makeBidiElement('span', 'course-name bidi-text', parts.name));
  return wrap;
}

function typeBadge(type) {
  const label = TYPE_LABELS[type] || TYPE_LABELS.event;
  const cls = type === 'deadline' ? 'badge badge-deadline' : type === 'opening' ? 'badge badge-opening' : 'badge';
  return makeElement('span', cls, label);
}

/* ---------- Вкладки ---------- */

const TAB_NAMES = ['calendar', 'subscribe', 'settings'];

function hashTab() {
  const hash = window.location.hash.replace('#', '');
  return TAB_NAMES.includes(hash) ? hash : 'calendar';
}

function activateTab(name, options) {
  const target = TAB_NAMES.includes(name) ? name : 'calendar';
  const tabs = Array.from(document.querySelectorAll('[role="tab"][data-tab]'));
  const panels = Array.from(document.querySelectorAll('[role="tabpanel"][data-panel]'));
  const selected = tabs.find((tab) => tab.dataset.tab === target);
  if (!selected) return;

  const focusWillBeHidden = panels.some((panel) =>
    panel.dataset.panel !== target && panel.contains(document.activeElement));

  tabs.forEach((tab) => {
    const isSelected = tab === selected;
    tab.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    tab.tabIndex = isSelected ? 0 : -1;
  });
  panels.forEach((panel) => {
    panel.hidden = panel.dataset.panel !== target;
  });

  if (options && options.updateHash && window.location.hash !== '#' + target) {
    const method = options.historyMode === 'replace' ? 'replaceState' : 'pushState';
    history[method]({ tab: target }, '', '#' + target);
  }
  if ((options && options.focus) || focusWillBeHidden) selected.focus();
}

function syncTabFromLocation() {
  activateTab(hashTab(), { updateHash: false });
}

function initTabs() {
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
  window.addEventListener('popstate', syncTabFromLocation);
  window.addEventListener('hashchange', syncTabFromLocation);
  syncTabFromLocation();
}

/* ---------- Загрузка summary.json и статус ---------- */

async function fetchSummary() {
  const resp = await fetch('summary.json?t=' + Date.now(), { cache: 'no-store' });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const data = await resp.json();
  if (!data || typeof data !== 'object') throw new Error('некорректный JSON');
  return data;
}

function applySummary(data) {
  state.summary = data;
  state.local = false;
  state.events = sortEvents((data.events || []).map(normalizeEvent).filter(Boolean));
  renderAll();
}

async function loadSummary(options) {
  options = options || {};
  if (state.local && !options.force) return false;
  const requestId = ++state.requestId;
  try {
    const data = await fetchSummary();
    if (requestId !== state.requestId) return false;
    applySummary(data);
    return true;
  } catch (err) {
    if (requestId !== state.requestId) return false;
    if (!state.summary) {
      $('status-pill').textContent = 'нет данных';
      $('status-pill').className = 'pill pill-err';
      showStatusMessage('Не удалось загрузить summary.json (' + err.message +
        '). Откройте «Настройки» и запустите синхронизацию.');
    }
    return false;
  }
}

function showStatusMessage(text) {
  const el = $('status-message');
  el.textContent = text || '';
  el.hidden = !text;
}

function renderAll() {
  renderStatus();
  renderNext();
  renderEvents();
  renderUpdated();
}

function renderStatus() {
  const pill = $('status-pill');
  const last = $('last-sync');
  $('exit-preview-btn').hidden = !state.local;

  if (state.local) {
    pill.textContent = 'локальный предпросмотр';
    pill.className = 'pill pill-muted';
    showStatusMessage('Данные загружены напрямую в ваш браузер и не сохранены. ' +
      'Для автообновления задайте секрет MOODLE_ICS_URL и запустите синхронизацию из «Настроек».');
    last.textContent = 'Событий в предпросмотре: ' + state.events.length;
    return;
  }

  const summary = state.summary;
  if (!summary) {
    last.textContent = '';
    return;
  }
  const map = {
    ok: ['синхронизировано', 'pill pill-ok'],
    error: ['ошибка синхронизации', 'pill pill-err'],
    not_configured: ['ожидает настройки', 'pill pill-muted'],
  };
  const info = map[summary.status] || ['неизвестно', 'pill pill-muted'];
  pill.textContent = info[0];
  pill.className = info[1];
  showStatusMessage(summary.status === 'ok' ? '' : (summary.message || ''));

  const parts = [];
  if (summary.updated_at) parts.push('Обновлено: ' + fmtFull.format(new Date(summary.updated_at)));
  if (summary.checked_at) parts.push('проверено: ' + fmtFull.format(new Date(summary.checked_at)));
  if (summary.source_host) parts.push('источник: ' + summary.source_host);
  if (typeof summary.event_count === 'number') parts.push('всего событий: ' + summary.event_count);
  last.textContent = parts.join(' · ');
}

function renderUpdated() {
  const el = $('calendar-updated');
  if (state.local) {
    el.textContent = 'Локальный предпросмотр — данные не сохранены.';
    el.classList.remove('warn');
    return;
  }
  const summary = state.summary;
  if (!summary || !summary.checked_at) {
    el.textContent = '';
    el.classList.remove('warn');
    return;
  }
  const checked = new Date(summary.checked_at);
  if (isNaN(checked.getTime())) {
    el.textContent = '';
    return;
  }
  const minutes = Math.max(0, Math.floor((Date.now() - checked.getTime()) / 60000));
  let relative = 'только что';
  if (minutes >= 1440) relative = Math.floor(minutes / 1440) + ' дн. назад';
  else if (minutes >= 60) relative = Math.floor(minutes / 60) + ' ч назад';
  else if (minutes >= 1) relative = minutes + ' мин назад';
  const stale = minutes > 26 * 60;
  el.textContent = 'Проверено ' + relative + ' · ' + (summary.status === 'ok'
    ? 'календарь синхронизирован'
    : 'синхронизация не удалась');
  el.classList.toggle('warn', stale || summary.status !== 'ok');
  if (summary.status === 'ok' && summary.updated_at) {
    el.textContent += ' · обновлён ' + fmtFull.format(new Date(summary.updated_at));
  }
  if (stale) el.textContent += ' · данные могли устареть';
}

/* ---------- Ближайшее событие ---------- */

function renderNext() {
  const now = new Date();
  const next = state.events.find((e) => e.end >= now);
  const title = $('next-title');
  const meta = $('next-meta');
  const countdown = $('next-countdown');
  if (!next) {
    setBidiText(title, 'Нет предстоящих событий');
    meta.textContent = 'На ближайшие 14 дней ничего не найдено.';
    countdown.textContent = '';
    return;
  }
  setBidiText(title, next.title);
  const bits = [{ node: typeBadge(next.type) }];
  if (next.course) bits.push({ node: courseNode(next.course, 'next-course') });
  bits.push({
    text: fmtDay.format(next.start) + ', ' + timeRange(next),
    bidi: false,
  });
  if (next.location) bits.push({ text: next.location, bidi: true });
  renderMeta(meta, bits);
  countdown.textContent = countdownText(next, now);
}

/* ---------- Список событий ---------- */

function setEventFilter(filter) {
  if (filter !== 'all' && filter !== 'deadlines') return;
  state.eventFilter = filter;
  document.querySelectorAll('[data-event-filter]').forEach((btn) => {
    const active = btn.dataset.eventFilter === filter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  renderEvents();
}

function initEventFilter() {
  document.querySelectorAll('[data-event-filter]').forEach((btn) => {
    btn.addEventListener('click', () => setEventFilter(btn.dataset.eventFilter));
  });
}

function eventHaystack(ev) {
  return [ev.title, ev.course, ev.location, ev.description, ev.categories.join(' ')].join(' ').toLowerCase();
}

function pluralEvents(n) {
  const a = n % 10;
  const b = n % 100;
  if (a === 1 && b !== 11) return 'событие';
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return 'события';
  return 'событий';
}

function visibleEvents(now) {
  const q = $('search').value.trim().toLowerCase();
  const horizon = new Date(now.getTime() + WINDOW_DAYS * 86400000);
  return state.events
    .filter((e) => e.end >= now && e.start <= horizon)
    .filter((e) => !q || eventHaystack(e).includes(q))
    .filter((e) => state.eventFilter !== 'deadlines' || e.type === 'deadline');
}

function currentListSignature(now) {
  const list = visibleEvents(now);
  return [
    dayKey(now),
    state.eventFilter,
    $('search').value,
    state.local ? '1' : '0',
    list.map((e) => e.uid + '@' + e.start.getTime() + '-' + e.end.getTime() + '-' + e.title).join('|'),
  ].join('~');
}

function renderEvents() {
  const now = new Date();
  const query = $('search').value.trim();
  const list = visibleEvents(now);

  const groups = [
    { title: 'Сегодня', items: [] },
    { title: 'Завтра', items: [] },
    { title: 'Позже', items: [] },
  ];
  for (const ev of list) {
    const d = dayDiff(ev.start, now);
    groups[d <= 0 ? 0 : d === 1 ? 1 : 2].items.push(ev);
  }

  const root = $('events');
  root.textContent = '';
  let shown = 0;
  groups.forEach((group, index) => {
    if (!group.items.length) return;
    const section = makeElement('section', 'event-group');
    const heading = makeElement('h3', 'group-title', group.title);
    heading.id = 'event-group-' + index;
    section.appendChild(heading);
    const listEl = makeElement('ul', 'event-list');
    listEl.setAttribute('aria-labelledby', heading.id);
    for (const ev of group.items) {
      listEl.appendChild(eventNode(ev, now));
      shown++;
    }
    section.appendChild(listEl);
    root.appendChild(section);
  });

  const empty = $('events-empty');
  const deadlinesOnly = state.eventFilter === 'deadlines';
  empty.hidden = shown > 0;
  if (query) {
    empty.textContent = '';
    empty.append('Ничего не найдено по запросу «');
    const bdi = makeElement('bdi', '', query);
    empty.append(bdi, '»' + (deadlinesOnly ? ' среди дедлайнов' : '') + '.');
  } else if (deadlinesOnly) {
    empty.textContent = 'Нет дедлайнов на ближайшие 14 дней (фильтр «Только дедлайны»).';
  } else {
    empty.textContent = 'Нет предстоящих событий на ближайшие 14 дней.';
  }

  $('upcoming-count').textContent = shown
    ? shown + ' ' + pluralEvents(shown) + ' за 14 дней'
    : '';
  state.listSignature = currentListSignature(now);
}

function eventNode(ev, now) {
  const item = makeElement('li', 'event');

  const time = makeElement('div', 'event-time');
  const d = dayDiff(ev.start, now);
  if (ev.allDay) {
    time.appendChild(makeElement('strong', '', 'весь день'));
    const days = Math.round((ev.end - ev.start) / 86400000);
    if (days > 1) {
      time.appendChild(makeElement('span', 'event-time-date',
        'до ' + fmtDayShort.format(new Date(ev.end.getTime() - 86400000))));
    }
  } else {
    time.appendChild(makeElement('strong', '', fmtTime.format(ev.start)));
    if (ev.end > ev.start) {
      time.appendChild(makeElement('span', 'event-time-end', fmtTime.format(ev.end)));
      if (dayKey(ev.start) !== dayKey(ev.end)) {
        time.appendChild(makeElement('span', 'event-time-date', 'до ' + fmtDayShort.format(ev.end)));
      }
    }
  }
  if (d > 1) time.appendChild(makeElement('span', 'event-time-date', fmtDay.format(ev.start)));

  const body = makeElement('div', 'event-body');
  const titleRow = makeElement('div', 'event-title-row');
  titleRow.appendChild(makeBidiElement('span', 'event-title bidi-text', ev.title));
  titleRow.appendChild(typeBadge(ev.type));
  body.appendChild(titleRow);

  if (ev.course && ev.course !== ev.title) {
    body.appendChild(courseNode(ev.course, 'event-course'));
  }

  const extras = makeElement('div', 'event-extra');
  if (ev.location) {
    appendMetaItem(extras, makeBidiElement('span', 'bidi-text', ev.location));
  }
  if (ev.link && /^https?:/i.test(ev.link)) {
    const link = makeElement('a', '', 'Онлайн-ссылка');
    link.href = ev.link;
    link.target = '_blank';
    link.rel = 'noopener';
    link.setAttribute('aria-label', 'Онлайн-ссылка: ' + ev.title);
    appendMetaItem(extras, link);
  }
  if (ev.recurring) {
    appendMetaItem(extras, makeElement('span', '', 'повторяющееся'));
  }
  if (extras.childElementCount) body.appendChild(extras);

  item.appendChild(time);
  item.appendChild(body);
  return item;
}

/* ---------- Копирование ссылок ---------- */

async function copyLink(btn) {
  const text = btn.dataset.copy === 'webcal' ? WEBCAL_ICS : HTTPS_ICS;
  const old = btn.textContent;
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { copied = document.execCommand('copy') === true; } catch (e2) { copied = false; }
    ta.remove();
  }
  btn.textContent = copied ? 'Скопировано ✓' : 'Не удалось — выделите вручную';
  if (copied) announce('Ссылка скопирована');
  setTimeout(() => { btn.textContent = old; }, 2000);
}

/* ---------- Настройки: GitHub API ---------- */

function currentCron() {
  const freq = $('frequency').value;
  return freq === 'custom' ? $('custom-cron').value.trim() : freq;
}

function setSettingsStatus(text, kind, linkHref, linkText) {
  const el = $('settings-status');
  el.className = 'settings-status' + (kind ? ' ' + kind : '');
  el.textContent = '';
  if (text) el.appendChild(document.createTextNode(text));
  if (linkHref) {
    el.appendChild(document.createTextNode(' '));
    const link = makeElement('a', '', linkText || 'Открыть');
    link.href = linkHref;
    link.target = '_blank';
    link.rel = 'noopener';
    el.appendChild(link);
  }
}

function ghFetch(token, path, options) {
  options = options || {};
  const headers = Object.assign({
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }, options.headers || {});
  if (options.body) headers['Content-Type'] = 'application/json';
  return fetch('https://api.github.com' + path, Object.assign({}, options, { headers: headers }));
}

function setBusy(busy) {
  state.busy = busy;
  $('save-btn').disabled = busy;
  $('preview-btn').disabled = busy;
}

function validateMoodleUrl(url) {
  if (!url) return 'Укажите ссылку экспорта Moodle (.ics) для предпросмотра.';
  if (!/^https?:\/\//i.test(url)) return 'Ссылка Moodle должна начинаться с http(s)://.';
  return '';
}

async function saveAndSync() {
  if (state.busy) return;
  const url = $('moodle-url').value.trim();
  const token = $('gh-token').value.trim();
  const cron = currentCron();
  const frequency = $('frequency').value;

  saveSession({ url: url, token: token });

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

  if (url && !/^https?:\/\//i.test(url)) {
    setSettingsStatus('Ссылка Moodle должна начинаться с http(s)://', 'err');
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
    setSettingsStatus('Проверяю доступ к GitHub…');
    const repoResp = await ghFetch(token, '/repos/' + REPO);
    if (repoResp.status === 401) {
      setSettingsStatus('GitHub отклонил токен (401). Проверьте срок действия.', 'err');
      return;
    }
    if (repoResp.status === 403 || repoResp.status === 404) {
      setSettingsStatus('Токену недоступен репозиторий ' + REPO + ' (' + repoResp.status + ').', 'err');
      return;
    }
    if (!repoResp.ok) {
      setSettingsStatus('Не удалось проверить доступ к GitHub: HTTP ' + repoResp.status, 'err');
      return;
    }

    setSettingsStatus('Проверяю секрет MOODLE_ICS_URL…');
    const secretResp = await ghFetch(token, '/repos/' + REPO + '/actions/secrets/MOODLE_ICS_URL');
    if (secretResp.status === 404) {
      setSettingsStatus(
        'Секрет MOODLE_ICS_URL не найден. Создайте его в GitHub Secrets — ссылка Moodle содержит authtoken. ' +
        'Если секрет уже создан, проверьте право токена Secrets: read.',
        'err', SECRETS_URL, 'Открыть настройки секретов');
      return;
    }
    if (secretResp.status === 401 || secretResp.status === 403) {
      setSettingsStatus('Недостаточно прав токена для чтения секретов (' + secretResp.status +
        '). Нужно право Secrets: read.', 'err');
      return;
    }
    if (!secretResp.ok) {
      setSettingsStatus('Не удалось проверить секрет: HTTP ' + secretResp.status, 'err');
      return;
    }

    if (url) {
      // Секрет из браузера не перезаписываем: сайт может только проверить его
      // наличие. Иначе пришлось бы держать в странице криптомодуль libsodium.
      setSettingsStatus('Синхронизирую по сохранённой ссылке из GitHub Secrets…');
    }

    const cronChanged = cron && cron !== state.savedCron;
    const body = { ref: 'main' };
    if (cronChanged) body.inputs = { cron_schedule: cron };

    setSettingsStatus('Запускаю GitHub Actions…');
    const dispatch = await ghFetch(token, '/repos/' + REPO + '/actions/workflows/sync.yml/dispatches', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (dispatch.status === 401 || dispatch.status === 403) {
      setSettingsStatus('GitHub отклонил запуск (' + dispatch.status +
        '). Нужны права Actions: read/write и Contents: read.', 'err');
      return;
    }
    if (dispatch.status === 404) {
      setSettingsStatus('Workflow sync.yml не найден в ветке main (404).', 'err');
      return;
    }
    if (dispatch.status !== 204) {
      const errorBody = (await dispatch.text()).slice(0, 200);
      setSettingsStatus('Не удалось запустить workflow: HTTP ' + dispatch.status + ' ' + errorBody, 'err');
      return;
    }

    let baseline = state.summary && state.summary.checked_at;
    if (!baseline) {
      try {
        const current = await fetchSummary();
        baseline = current.checked_at || '';
      } catch (e) { /* сеть недоступна — ждём по времени */ }
    }
    if (!baseline) baseline = new Date(Date.now() - 60000).toISOString();

    setSettingsStatus('Синхронизация запущена. Жду обновления данных (обычно до 2 минут)…');
    const updated = await pollForUpdate(baseline);
    if (!updated) {
      setSettingsStatus('Запуск отправлен, но новые данные не появились за 5 минут. Проверьте ход выполнения.',
        'err', ACTIONS_URL, 'Открыть Actions');
      return;
    }
    if (updated.status === 'ok') {
      setSettingsStatus('Готово: календарь обновлён. Событий в сводке: ' +
        (updated.upcoming_count != null ? updated.upcoming_count : updated.events.length) + '.',
        'ok', ACTIONS_URL, 'Ход выполнения');
      announce('Синхронизация завершена. Календарь обновлён.');
      if (state.savedCron !== cron) {
        state.savedCron = cron;
        savePrefs({ cron: cron });
      }
    } else {
      setSettingsStatus('Синхронизация завершилась со статусом «' + (updated.status || 'неизвестно') +
        '»: ' + (updated.message || ''), 'err', ACTIONS_URL, 'Открыть Actions');
    }
  } catch (err) {
    setSettingsStatus('Ошибка сети при обращении к api.github.com: ' + err.message, 'err');
  } finally {
    setBusy(false);
  }
}

async function pollForUpdate(baseline) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let delay = 8000;
  while (Date.now() < deadline) {
    await sleep(delay);
    try {
      const data = await fetchSummary();
      const checked = String(data.checked_at || '');
      if (checked && checked > baseline) {
        applySummary(data);
        return data;
      }
    } catch (e) { /* повторяем */ }
    delay = Math.min(Math.round(delay * 1.5), 30000);
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ---------- Cron ---------- */

const CRON_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const CRON_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const CRON_DAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const CRON_NAMES = [null, null, null, CRON_MONTHS, CRON_DAYS];

function cronNumber(token, names) {
  if (/^\d+$/.test(token)) return Number(token);
  const lower = token.toLowerCase();
  if (names && Object.prototype.hasOwnProperty.call(names, lower)) return names[lower];
  return NaN;
}

function validCronField(field, range, names) {
  return field.split(',').every((part) => {
    if (!part) return false;
    const pieces = part.split('/');
    if (pieces.length > 2) return false;
    const base = pieces[0];
    if (pieces.length === 2 && (!/^\d+$/.test(pieces[1]) || Number(pieces[1]) === 0)) return false;
    if (base === '*') return true;
    const rangeMatch = /^([A-Za-z0-9]+)-([A-Za-z0-9]+)$/.exec(base);
    if (rangeMatch) {
      const a = cronNumber(rangeMatch[1], names);
      const b = cronNumber(rangeMatch[2], names);
      return !isNaN(a) && !isNaN(b) && a <= b && a >= range[0] && b <= range[1];
    }
    const value = cronNumber(base, names);
    return !isNaN(value) && value >= range[0] && value <= range[1];
  });
}

function isValidCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((part, i) => validCronField(part, CRON_RANGES[i], CRON_NAMES[i]));
}

/* ---------- Локальный предпросмотр ---------- */

async function localPreview(url) {
  const error = validateMoodleUrl(url);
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
    const resp = await fetch(url, { cache: 'no-store', credentials: 'omit' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const text = await resp.text();
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('ответ не похож на .ics');
    const now = new Date();
    const horizon = new Date(now.getTime() + WINDOW_DAYS * 86400000);
    const events = sortEvents(parseICS(text)
      .map(normalizeEvent)
      .filter(Boolean)
      .filter((e) => e.end >= now && e.start <= horizon));
    state.local = true;
    state.summary = null;
    state.events = events;
    renderAll();
    setSettingsStatus('Предпросмотр построен локально: ' + events.length +
      ' ' + pluralEvents(events.length) + ' на 14 дней. Для автообновления нужен GitHub-токен.', 'ok');
    announce('Локальный предпросмотр построен.');
    activateTab('calendar', { updateHash: true });
  } catch (err) {
    setSettingsStatus('Не удалось загрузить календарь напрямую: ' + err.message +
      '. Moodle обычно запрещает браузерные запросы (CORS), а публичные прокси не используются, ' +
      'чтобы не раскрывать секретную ссылку. Синхронизация выполняется через GitHub Actions.', 'err');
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
  setSettingsStatus(ok
    ? 'Показаны данные сайта.'
    : 'Не удалось загрузить данные сайта. Проверьте соединение.', ok ? 'ok' : 'err');
}

/* Мини-парсер iCal для предпросмотра (аналог sync.py, упрощённый). */

function parseICS(text) {
  const lines = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n');
  const events = [];
  let cur = null;
  let inAlarm = false;
  for (const line of lines) {
    if (!line) continue;
    const trimmed = line.trim();
    if (/^BEGIN:VEVENT$/i.test(trimmed)) { cur = {}; continue; }
    if (/^END:VEVENT$/i.test(trimmed)) {
      if (cur) {
        const ev = buildIcsEvent(cur);
        if (ev) events.push(ev);
      }
      cur = null;
      continue;
    }
    if (/^BEGIN:VALARM$/i.test(trimmed)) { inAlarm = true; continue; }
    if (/^END:VALARM$/i.test(trimmed)) { inAlarm = false; continue; }
    if (!cur || inAlarm) continue;
    let quoted = false;
    let idx = -1;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') quoted = !quoted;
      else if (ch === ':' && !quoted) { idx = i; break; }
    }
    if (idx < 0) continue;
    const head = line.slice(0, idx);
    const value = line.slice(idx + 1);
    const parts = head.split(';');
    const name = parts[0].toUpperCase();
    const params = {};
    for (let i = 1; i < parts.length; i++) {
      const eq = parts[i].indexOf('=');
      if (eq > 0) params[parts[i].slice(0, eq).toUpperCase()] = parts[i].slice(eq + 1).replace(/^"|"$/g, '');
    }
    if (!(name in cur)) cur[name] = { params: params, value: value };
  }
  return events;
}

function icsUnescape(value) {
  return value.replace(/\\([nN,;\\])/g, (m, c) => (c === 'n' || c === 'N' ? '\n' : c));
}

function splitCategoryList(raw) {
  const parts = [];
  let buf = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      buf += ch + raw[i + 1];
      i++;
    } else if (ch === ',') {
      parts.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  parts.push(buf);
  return parts;
}

function htmlToText(htmlStr) {
  const doc = new DOMParser().parseFromString(htmlStr, 'text/html');
  return (doc.body.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

function zonedToUtc(y, mo, d, h, mi, s, tz) {
  const target = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = target;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    for (let i = 0; i < 4; i++) {
      const map = {};
      for (const p of dtf.formatToParts(new Date(guess))) map[p.type] = p.value;
      const asUtc = Date.UTC(+map.year, +map.month - 1, +map.day, (+map.hour) % 24, +map.minute, +map.second);
      const diff = asUtc - target;
      if (!diff) break;
      guess -= diff;
    }
    return new Date(guess);
  } catch (e) {
    return new Date(target);
  }
}

function parseIcsDate(prop) {
  if (!prop) return null;
  const value = prop.value.trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (prop.params.VALUE === 'DATE' || m) {
    if (!m) return null;
    return { ymd: m[1] + '-' + m[2] + '-' + m[3], allDay: true };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], s = +m[6];
  if (m[7] === 'Z') return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false };
  const tzid = prop.params.TZID;
  if (tzid) return { date: zonedToUtc(y, mo, d, h, mi, s, tzid), allDay: false };
  return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false };
}

function parseIsoDuration(value) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(value || '').trim());
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const weeks = +(m[2] || 0), days = +(m[3] || 0), hours = +(m[4] || 0), minutes = +(m[5] || 0), seconds = +(m[6] || 0);
  return sign * ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

function ymdPlus(ymd, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function classifyText(title, cats) {
  const titleLower = String(title || '').toLowerCase();
  if (titleLower.indexOf('closes') !== -1 || titleLower.indexOf('תאריך הגשה') !== -1) return 'deadline';
  if (titleLower.indexOf('opens') !== -1 || titleLower.indexOf('פתיחת') !== -1) return 'opening';
  const t = (title + ' ' + cats).toLowerCase();
  const has = function () { return Array.from(arguments).some((x) => t.indexOf(x) !== -1); };
  if (has('quiz', 'exam', 'тест', 'экзамен', 'контрольн', 'מבחן', 'בוחן')) return 'quiz';
  if (has('due', 'deadline', 'assign', 'submission', 'дедлайн', 'срок', 'задолж', 'הגשה', 'מטלה')) return 'deadline';
  if (has('lecture', 'lesson', 'class', 'занят', 'лекци', 'урок', 'семинар', 'практик', 'שיעור', 'הרצאה', 'תרגול')) return 'lesson';
  return 'event';
}

function buildIcsEvent(fields) {
  const startProp = parseIcsDate(fields.DTSTART);
  if (!startProp) return null;
  const endProp = parseIcsDate(fields.DTEND);
  const duration = fields.DURATION ? parseIsoDuration(fields.DURATION.value) : null;
  const title = fields.SUMMARY ? icsUnescape(fields.SUMMARY.value).trim() : '(без названия)';
  const rawDescription = fields.DESCRIPTION ? icsUnescape(fields.DESCRIPTION.value) : '';
  const description = rawDescription ? htmlToText(rawDescription) : '';
  const location = fields.LOCATION ? icsUnescape(fields.LOCATION.value).trim() : '';
  const categories = fields.CATEGORIES
    ? splitCategoryList(fields.CATEGORIES.value).map((c) => icsUnescape(c).trim()).filter(Boolean)
    : [];
  const linkMatch = ((fields.URL ? fields.URL.value : '') + ' ' + location + ' ' + rawDescription)
    .match(/https?:\/\/[^\s<>"']+/);

  if (startProp.allDay) {
    let end = endProp && endProp.allDay ? endProp.ymd : '';
    if (!end) end = ymdPlus(startProp.ymd, duration ? Math.max(1, Math.round(duration / 86400000)) : 1);
    if (end <= startProp.ymd) end = ymdPlus(startProp.ymd, 1);
    return {
      uid: fields.UID ? fields.UID.value : title + startProp.ymd,
      title: title,
      course: categories[0] || '',
      categories: categories,
      type: classifyText(title, categories.join(' ')),
      start: startProp.ymd,
      end: end,
      all_day: true,
      location: location,
      link: linkMatch ? linkMatch[0].replace(/[).,;]+$/, '') : '',
      description: description.slice(0, 600),
    };
  }

  let endDate = endProp && !endProp.allDay ? endProp.date : null;
  if (!endDate && duration != null) endDate = new Date(startProp.date.getTime() + duration);
  if (!endDate || endDate < startProp.date) endDate = new Date(startProp.date.getTime());
  return {
    uid: fields.UID ? fields.UID.value : title + startProp.date.toISOString(),
    title: title,
    course: categories[0] || '',
    categories: categories,
    type: classifyText(title, categories.join(' ')),
    start: startProp.date.toISOString(),
    end: endDate.toISOString(),
    all_day: false,
    location: location,
    link: linkMatch ? linkMatch[0].replace(/[).;]+$/, '') : '',
    description: description.slice(0, 600),
  };
}

/* ---------- Инициализация ---------- */

function announce(text) {
  const el = $('sr-status');
  el.textContent = '';
  setTimeout(() => { el.textContent = text; }, 80);
}

function init() {
  initTabs();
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

  $('moodle-url').addEventListener('blur', () => saveSession({
    url: $('moodle-url').value.trim(),
    token: $('gh-token').value.trim(),
  }));
  $('gh-token').addEventListener('blur', () => saveSession({
    url: $('moodle-url').value.trim(),
    token: $('gh-token').value.trim(),
  }));

  $('google-btn').href = 'https://calendar.google.com/calendar/render?cid=' + encodeURIComponent(HTTPS_ICS);
  $('apple-btn').href = WEBCAL_ICS;

  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => copyLink(btn));
  });
  $('search').addEventListener('input', renderEvents);
  initEventFilter();
  $('save-btn').addEventListener('click', saveAndSync);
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

function tick() {
  if (document.hidden) return;
  renderNext();
  renderUpdated();
  const now = new Date();
  if (currentListSignature(now) !== state.listSignature) renderEvents();
}

document.addEventListener('DOMContentLoaded', init);
