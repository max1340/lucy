'use strict';

/* Lucy — календарь Moodle. Без фреймворков, только браузерные API. */

const REPO = 'max1340/lucy';
const HTTPS_ICS = 'https://max1340.github.io/lucy/calendar.ics';
const WEBCAL_ICS = 'webcal://max1340.github.io/lucy/calendar.ics';
const ACTIONS_URL = 'https://github.com/' + REPO + '/actions/workflows/sync.yml';
const LS_KEY = 'lucy.settings.v1';
const WINDOW_DAYS = 14;

const $ = (id) => document.getElementById(id);

const state = {
  summary: null, // последний summary.json с сервера
  events: [],    // нормализованные предстоящие события
  local: false,  // режим локального предпросмотра
  eventFilter: 'all', // сегментный фильтр списка: all | deadlines
};

const fmtTime = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const fmtDay = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtFull = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

const TYPE_LABELS = { lesson: 'Занятие', deadline: 'Дедлайн', quiz: 'Тест', opening: 'Открытие', event: 'Событие' };

function loadSettings() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch (e) { return {}; }
}

function saveSettings(s) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(s)); } catch (e) { /* приватный режим */ }
}

function normalizeEvent(e) {
  const title = e.title || '(без названия)';
  // Классификация по названию: явные правила closes/opens переопределяют переданный тип;
  // при общем результате 'event' сохраняется исходный тип сервера как запасной вариант.
  const classified = classifyText(title, '');
  const type = classified !== 'event' ? classified : (e.type || 'event');
  return {
    uid: e.uid || '',
    title: title,
    course: e.course || '',
    type: type,
    start: new Date(e.start),
    end: new Date(e.end || e.start),
    allDay: !!e.all_day,
    location: e.location || '',
    link: e.link || '',
    description: e.description || '',
  };
}

function dayDiff(date, now) {
  const a = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const b = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((a - b) / 86400000);
}

function timeRange(ev) {
  if (ev.allDay) return 'весь день';
  const s = fmtTime.format(ev.start);
  return ev.end > ev.start ? s + '–' + fmtTime.format(ev.end) : s;
}

/* ---------- Вкладки календаря и настроек ---------- */

function hashTab() {
  return window.location.hash === '#settings' ? 'settings' : 'calendar';
}

function activateTab(name, options) {
  const target = name === 'settings' ? 'settings' : 'calendar';
  const tabs = Array.from(document.querySelectorAll('[role="tab"][data-tab]'));
  const panels = Array.from(document.querySelectorAll('[role="tabpanel"][data-panel]'));
  const selected = tabs.find((tab) => tab.dataset.tab === target);
  if (!selected) return;

  // Фокус внутри панели, которая сейчас будет скрыта, нужно перенести на вкладку.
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
    // historyMode: 'push' (по умолчанию, мышь/предпросмотр) или 'replace' (клавиатура).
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

function init() {
  initTabs();
  const s = loadSettings();
  $('moodle-url').value = s.url || '';
  $('gh-token').value = s.token || '';
  const freq = $('frequency');
  const known = Array.from(freq.options).some((o) => o.value === s.cron);
  if (s.cron && known) {
    freq.value = s.cron;
  } else if (s.cron) {
    freq.value = 'custom';
    $('custom-cron').value = s.cron;
    $('custom-cron-field').hidden = false;
  }
  freq.addEventListener('change', () => {
    $('custom-cron-field').hidden = freq.value !== 'custom';
  });

  $('google-btn').href = 'https://calendar.google.com/calendar/render?cid=' + encodeURIComponent(HTTPS_ICS);
  $('apple-btn').href = WEBCAL_ICS;

  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => copyLink(btn));
  });
  $('search').addEventListener('input', renderEvents);
  initEventFilter();
  $('save-btn').addEventListener('click', saveAndSync);
  $('preview-btn').addEventListener('click', () => localPreview($('moodle-url').value.trim()));

  loadSummary();
  setInterval(renderNext, 30000);
}

document.addEventListener('DOMContentLoaded', init);
/* ---------- Загрузка summary.json и статус ---------- */

async function loadSummary() {
  try {
    const resp = await fetch('summary.json?t=' + Date.now(), { cache: 'no-store' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    if (state.local) return; // не перетираем локальный предпросмотр
    state.summary = data;
    state.events = (data.events || []).map(normalizeEvent);
    renderAll();
  } catch (err) {
    if (state.local) return;
    $('status-pill').textContent = 'нет данных';
    $('status-pill').className = 'pill pill-err';
    showStatusMessage('Не удалось загрузить summary.json (' + err.message +
      '). Откройте вкладку «Настройки», укажите ссылку Moodle и запустите синхронизацию.');
    renderAll();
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
}

function renderStatus() {
  const pill = $('status-pill');
  const last = $('last-sync');
  if (state.local) {
    pill.textContent = 'локальный предпросмотр';
    pill.className = 'pill pill-muted';
    showStatusMessage('Данные загружены напрямую в ваш браузер и не сохранены в репозитории. ' +
      'Для автообновления введите GitHub-токен и нажмите «Сохранить и обновить сейчас».');
    last.textContent = 'Событий в предпросмотре: ' + state.events.length;
    return;
  }
  const s = state.summary;
  if (!s) { last.textContent = ''; return; }
  const map = {
    ok: ['синхронизировано', 'pill pill-ok'],
    error: ['ошибка синхронизации', 'pill pill-err'],
    not_configured: ['ожидает настройки', 'pill pill-muted'],
  };
  const info = map[s.status] || ['неизвестно', 'pill pill-muted'];
  pill.textContent = info[0];
  pill.className = info[1];
  showStatusMessage(s.status === 'ok' ? '' : (s.message || ''));
  const parts = [];
  if (s.updated_at) parts.push('Последняя успешная синхронизация: ' + fmtFull.format(new Date(s.updated_at)));
  if (s.checked_at) parts.push('проверка: ' + fmtFull.format(new Date(s.checked_at)));
  if (s.source_host) parts.push('источник: ' + s.source_host);
  if (typeof s.event_count === 'number') parts.push('всего событий: ' + s.event_count);
  last.textContent = parts.join(' · ');
}

/* ---------- Ближайшее занятие и обратный отсчёт ---------- */

function makeElement(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function bidiDirection(text) {
  return /[\u0590-\u05FF\uFB1D-\uFB4F\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text || '')
    ? 'rtl'
    : 'ltr';
}

function setBidiText(el, text) {
  el.textContent = text;
  el.setAttribute('dir', bidiDirection(text));
  return el;
}

function makeBidiElement(tag, className, text) {
  const el = makeElement(tag, className);
  return setBidiText(el, text);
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

/* Узел курса: span.course-code (если есть код) и span.course-name.bidi-text. */
function courseNode(course, className) {
  const wrap = makeElement('div', className);
  const parts = splitCourse(course);
  if (parts.code) wrap.appendChild(makeElement('span', 'course-code', parts.code));
  if (parts.name) wrap.appendChild(makeBidiElement('span', 'course-name bidi-text', parts.name));
  return wrap;
}

function renderNext() {
  const now = new Date();
  const next = state.events.find((e) => e.end >= now);
  const title = $('next-title');
  const meta = $('next-meta');
  const cd = $('next-countdown');
  if (!next) {
    setBidiText(title, 'Нет предстоящих событий');
    meta.textContent = 'На ближайшие 14 дней ничего не найдено.';
    cd.textContent = '';
    return;
  }
  setBidiText(title, next.title);
  const bits = [];
  if (next.course) bits.push({ node: courseNode(next.course, 'next-course') });
  bits.push({
    text: next.allDay
      ? fmtDay.format(next.start) + ', весь день'
      : fmtDay.format(next.start) + ', ' + timeRange(next),
    bidi: false,
  });
  if (next.location) bits.push({ text: next.location, bidi: true });
  renderMeta(meta, bits);
  cd.textContent = countdownText(next, now);
}

/* Только относительный отсчёт: дата и время выводятся в #next-meta. */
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
  const d = dayDiff(ev.start, now);
  return 'через ' + d + ' дн.';
}
/* ---------- Список событий: группы, поиск, фильтр ---------- */

/* Сегментный фильтр: принимает только all и deadlines. */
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

function renderEvents() {
  const now = new Date();
  const q = $('search').value.trim().toLowerCase();
  const horizon = new Date(now.getTime() + WINDOW_DAYS * 86400000);
  const list = state.events
    .filter((e) => e.end >= now && e.start <= horizon)
    .filter((e) => !q || (e.title + ' ' + e.course + ' ' + e.location).toLowerCase().includes(q))
    .filter((e) => state.eventFilter !== 'deadlines' || e.type === 'deadline')
    .sort((a, b) => a.start - b.start);

  const groups = [
    { title: 'Сегодня', items: [] },
    { title: 'Завтра', items: [] },
    { title: 'Далее на неделе', items: [] },
  ];
  for (const ev of list) {
    const d = dayDiff(ev.start, now);
    groups[d <= 0 ? 0 : d === 1 ? 1 : 2].items.push(ev);
  }

  const root = $('events');
  root.innerHTML = '';
  let shown = 0;
  for (const g of groups) {
    if (!g.items.length) continue;
    const h = document.createElement('div');
    h.className = 'group-title';
    h.textContent = g.title;
    root.appendChild(h);
    for (const ev of g.items) {
      root.appendChild(eventNode(ev, now));
      shown++;
    }
  }
  const deadlinesOnly = state.eventFilter === 'deadlines';
  const empty = $('events-empty');
  empty.hidden = shown > 0;
  if (q) {
    empty.textContent = 'Ничего не найдено по запросу «' + $('search').value.trim() + '»' +
      (deadlinesOnly ? ' среди дедлайнов' : '') + '.';
  } else if (deadlinesOnly) {
    empty.textContent = 'Нет дедлайнов на ближайшие 14 дней (фильтр «Только дедлайны»).';
  } else {
    empty.textContent = 'Нет предстоящих событий на ближайшие 14 дней.';
  }
  $('upcoming-count').textContent = shown ? shown + ' за 14 дней' : '';
}

function eventNode(ev, now) {
  const wrap = makeElement('div', 'event');

  const time = makeElement('div', 'event-time');
  const d = dayDiff(ev.start, now);
  const dayLabel = d > 1 ? fmtDay.format(ev.start) : '';
  if (ev.allDay) {
    time.appendChild(makeElement('strong', '', 'весь день'));
  } else {
    time.appendChild(makeElement('strong', '', fmtTime.format(ev.start)));
    if (ev.end > ev.start) {
      time.appendChild(makeElement('span', 'event-time-end', fmtTime.format(ev.end)));
    }
  }
  if (dayLabel) time.appendChild(makeElement('span', 'event-time-date', dayLabel));

  const body = makeElement('div', 'event-body');
  const titleRow = makeElement('div', 'event-title-row');
  const title = makeBidiElement('span', 'event-title bidi-text', ev.title);
  const label = TYPE_LABELS[ev.type] || TYPE_LABELS.event;
  const badgeCls = ev.type === 'deadline' ? 'badge badge-deadline' : ev.type === 'opening' ? 'badge badge-opening' : 'badge';
  const badge = makeElement('span', badgeCls, label);
  titleRow.appendChild(title);
  titleRow.appendChild(badge);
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
    appendMetaItem(extras, link);
  }
  if (extras.childElementCount) body.appendChild(extras);

  wrap.appendChild(time);
  wrap.appendChild(body);
  return wrap;
}

/* ---------- Копирование ссылок подписки ---------- */

async function copyLink(btn) {
  const text = btn.dataset.copy === 'webcal' ? WEBCAL_ICS : HTTPS_ICS;
  const old = btn.textContent;
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Скопировано ✓';
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      btn.textContent = 'Скопировано ✓';
    } catch (e2) {
      btn.textContent = 'Не удалось';
    }
    ta.remove();
  }
  setTimeout(() => { btn.textContent = old; }, 1600);
}
/* ---------- Настройки: GitHub API (токен только в localStorage) ---------- */

function currentCron() {
  const freq = $('frequency').value;
  return freq === 'custom' ? $('custom-cron').value.trim() : freq;
}

function setSettingsStatus(text, kind, asHtml) {
  const el = $('settings-status');
  el.className = 'settings-status' + (kind ? ' ' + kind : '');
  if (asHtml) el.innerHTML = text; else el.textContent = text;
}

function ghFetch(token, path, options) {
  options = options || {};
  return fetch('https://api.github.com' + path, Object.assign({}, options, {
    headers: Object.assign({
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }, options.headers || {}),
  }));
}

async function saveAndSync() {
  const url = $('moodle-url').value.trim();
  const token = $('gh-token').value.trim();
  const cron = currentCron();
  if (cron && !/^[0-9A-Za-z*/,\-]+( [0-9A-Za-z*/,\-]+){4}$/.test(cron)) {
    setSettingsStatus('Некорректное cron-выражение. Пример: 0 */6 * * *', 'err');
    return;
  }
  if (url && !/^https?:\/\//i.test(url)) {
    setSettingsStatus('Ссылка Moodle должна начинаться с http(s)://', 'err');
    return;
  }
  saveSettings({ url: url, token: token, cron: cron });
  if (!token) {
    setSettingsStatus('Токен не введён — запускаю локальный предпросмотр…');
    await localPreview(url);
    return;
  }
  if (!url) {
    setSettingsStatus('Укажите ссылку экспорта Moodle (.ics).', 'err');
    return;
  }
  const btn = $('save-btn');
  btn.disabled = true;
  try {
    setSettingsStatus('Сохраняю ссылку в переменные репозитория…');
    let varSaved = true;
    let resp = await ghFetch(token, '/repos/' + REPO + '/actions/variables/MOODLE_ICS_URL', {
      method: 'PATCH',
      body: JSON.stringify({ name: 'MOODLE_ICS_URL', value: url }),
    });
    if (resp.status === 404) {
      resp = await ghFetch(token, '/repos/' + REPO + '/actions/variables', {
        method: 'POST',
        body: JSON.stringify({ name: 'MOODLE_ICS_URL', value: url }),
      });
    }
    if (!resp.ok && resp.status !== 204) varSaved = false;

    setSettingsStatus('Запускаю синхронизацию через GitHub Actions…');
    const inputs = { moodle_url: url };
    if (cron) inputs.cron_schedule = cron;
    const disp = await ghFetch(token, '/repos/' + REPO + '/actions/workflows/sync.yml/dispatches', {
      method: 'POST',
      body: JSON.stringify({ ref: 'main', inputs: inputs }),
    });
    if (disp.status === 204) {
      const warn = varSaved ? '' :
        ' (Переменную сохранить не удалось — проверьте право токена Variables: write; ссылка передана в этот запуск напрямую.)';
      setSettingsStatus('Готово: синхронизация запущена.' + warn +
        ' Страница обновится автоматически через 1–2 минуты. ' +
        '<a href="' + ACTIONS_URL + '" target="_blank" rel="noopener">Ход выполнения</a>', 'ok', true);
      setTimeout(loadSummary, 60000);
      setTimeout(loadSummary, 120000);
    } else if (disp.status === 401 || disp.status === 403) {
      setSettingsStatus('GitHub отклонил токен (' + disp.status +
        '). Проверьте срок действия и права: Actions read/write, Contents read/write.', 'err');
    } else if (disp.status === 404) {
      setSettingsStatus('Workflow sync.yml не найден в ветке main (404). ' +
        'Проверьте, что проект запушен и токен имеет доступ к репозиторию.', 'err');
    } else {
      const body = (await disp.text()).slice(0, 200);
      setSettingsStatus('Не удалось запустить workflow: HTTP ' + disp.status + ' ' + body, 'err');
    }
  } catch (err) {
    setSettingsStatus('Ошибка сети при обращении к api.github.com: ' + err.message, 'err');
  } finally {
    btn.disabled = false;
  }
}
/* ---------- Локальный предпросмотр (без токена GitHub) ---------- */

async function localPreview(url) {
  if (!url) {
    setSettingsStatus('Укажите ссылку экспорта Moodle для предпросмотра.', 'err');
    return;
  }
  setSettingsStatus('Загружаю .ics напрямую…');
  const attempts = [
    url,
    'https://api.allorigins.win/raw?url=' + encodeURIComponent(url),
    'https://corsproxy.io/?url=' + encodeURIComponent(url),
  ];
  let text = null;
  let lastErr = '';
  for (let i = 0; i < attempts.length; i++) {
    try {
      if (i > 0) setSettingsStatus('Прямой доступ закрыт CORS — пробую публичный прокси ' + i + '…');
      const resp = await fetch(attempts[i], { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const t = await resp.text();
      if (t.indexOf('BEGIN:VCALENDAR') === -1) throw new Error('ответ не похож на .ics');
      text = t;
      break;
    } catch (err) {
      lastErr = err.message;
    }
  }
  if (text === null) {
    setSettingsStatus('Не удалось загрузить календарь (' + lastErr +
      '). Возможно, Moodle запрещает доступ из браузера — используйте режим с GitHub-токеном.', 'err');
    return;
  }
  const now = new Date();
  const horizon = new Date(now.getTime() + WINDOW_DAYS * 86400000);
  const events = parseICS(text)
    .filter((e) => e.end >= now && e.start <= horizon)
    .sort((a, b) => a.start - b.start);
  state.local = true;
  state.events = events;
  renderAll();
  setSettingsStatus('Предпросмотр построен локально: ' + events.length +
    ' событий на 14 дней. Для автообновления добавьте GitHub-токен.', 'ok');
  activateTab('calendar', { updateHash: true });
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
    const upper = line.toUpperCase();
    if (upper.indexOf('BEGIN:VEVENT') === 0) { cur = {}; continue; }
    if (upper.indexOf('END:VEVENT') === 0) {
      if (cur) {
        const ev = buildIcsEvent(cur);
        if (ev) events.push(ev);
      }
      cur = null;
      continue;
    }
    if (upper.indexOf('BEGIN:VALARM') === 0) { inAlarm = true; continue; }
    if (upper.indexOf('END:VALARM') === 0) { inAlarm = false; continue; }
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
function icsUnescape(v) {
  return v.replace(/\\([nN,;\\])/g, (m, c) => (c === 'n' || c === 'N' ? '\n' : c));
}

function htmlToText(htmlStr) {
  const doc = new DOMParser().parseFromString(htmlStr, 'text/html');
  return (doc.body.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

function zonedToUtc(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    const map = {};
    for (const p of dtf.formatToParts(new Date(guess))) map[p.type] = p.value;
    const asUtc = Date.UTC(+map.year, +map.month - 1, +map.day, (+map.hour) % 24, +map.minute, +map.second);
    return new Date(guess - (asUtc - guess));
  } catch (e) {
    return new Date(guess);
  }
}

function parseIcsDate(prop) {
  if (!prop) return null;
  const v = prop.value.trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (prop.params.VALUE === 'DATE' || m) {
    if (!m) return null;
    return { date: new Date(+m[1], +m[2] - 1, +m[3]), allDay: true };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], s = +m[6];
  if (m[7] === 'Z') return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false };
  const tzid = prop.params.TZID;
  if (tzid) return { date: zonedToUtc(y, mo, d, h, mi, s, tzid), allDay: false };
  return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false };
}

function classifyText(title, cats) {
  // Явные правила по названию имеют приоритет (без учёта регистра для английских слов).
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

function buildIcsEvent(f) {
  const startP = parseIcsDate(f.DTSTART);
  if (!startP) return null;
  const endP = parseIcsDate(f.DTEND);
  let end = endP ? endP.date : startP.date;
  if (startP.allDay && (!endP || end <= startP.date)) end = new Date(startP.date.getTime() + 86400000);
  const title = f.SUMMARY ? icsUnescape(f.SUMMARY.value).trim() : '(без названия)';
  const description = f.DESCRIPTION ? htmlToText(icsUnescape(f.DESCRIPTION.value)) : '';
  const location = f.LOCATION ? icsUnescape(f.LOCATION.value).trim() : '';
  const cats = f.CATEGORIES
    ? icsUnescape(f.CATEGORIES.value).split(',').map((c) => c.trim()).filter(Boolean)
    : [];
  const linkMatch = ((f.URL ? f.URL.value : '') + ' ' + location + ' ' + description)
    .match(/https?:\/\/[^\s<>"']+/);
  return {
    uid: f.UID ? f.UID.value : title + startP.date.toISOString(),
    title: title,
    course: cats[0] || '',
    type: classifyText(title, cats.join(' ')),
    start: startP.date,
    end: end,
    allDay: startP.allDay,
    location: location,
    link: linkMatch ? linkMatch[0].replace(/[).,;]+$/, '') : '',
    description: description.slice(0, 600),
  };
}





