'use strict';

import { CONFIG, TYPE_LABELS } from './config.js';
import {
  countdownText,
  dayDiff,
  dayKey,
  extractCourses,
  fmtDay,
  fmtDayShort,
  fmtFull,
  fmtTime,
  groupEvents,
  isHappeningNow,
  isUrgentDeadline,
  pluralEvents,
  splitCourse,
  timeRange,
  visibleEvents,
} from './events.js';

export const $ = (id) => document.getElementById(id);

const copyTimers = new WeakMap();

export function makeElement(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

export function textLang(text) {
  if (/[\u0590-\u05FF\uFB1D-\uFB4F]/.test(text || '')) return 'he';
  if (/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text || '')) return 'ar';
  return '';
}

export function bidiDirection(text) {
  return textLang(text) ? 'rtl' : 'ltr';
}

export function setBidiText(el, text) {
  el.textContent = text;
  const lang = textLang(text);
  el.setAttribute('dir', bidiDirection(text));
  if (lang) el.setAttribute('lang', lang);
  else el.removeAttribute('lang');
  return el;
}

export function makeBidiElement(tag, className, text) {
  return setBidiText(makeElement(tag, className), text);
}

export function appendMetaItem(parent, node) {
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

export function renderMeta(target, bits) {
  target.textContent = '';
  for (const bit of bits) {
    const node = bit.node || (bit.bidi
      ? makeBidiElement('span', 'bidi-text', bit.text)
      : makeElement('span', '', bit.text));
    appendMetaItem(target, node);
  }
}

export function courseNode(course, className, onSelectCourse) {
  const wrap = makeElement('div', className);
  const parts = splitCourse(course);
  if (parts.code) {
    if (onSelectCourse) {
      const btn = makeElement('button', 'course-code course-code-btn', parts.code);
      btn.type = 'button';
      btn.title = 'Фильтровать по курсу ' + course;
      btn.setAttribute('aria-label', 'Фильтровать по курсу ' + parts.code);
      btn.addEventListener('click', () => onSelectCourse(course));
      wrap.appendChild(btn);
    } else {
      wrap.appendChild(makeElement('span', 'course-code', parts.code));
    }
  }
  if (parts.name) wrap.appendChild(makeBidiElement('span', 'course-name bidi-text', parts.name));
  return wrap;
}

export function typeBadge(type) {
  const label = TYPE_LABELS[type] || TYPE_LABELS.event;
  const cls = type === 'deadline' ? 'badge badge-deadline' : type === 'opening' ? 'badge badge-opening' : 'badge';
  return makeElement('span', cls, label);
}

function makeDescriptionNode(description) {
  if (!description) return null;
  const details = makeElement('details', 'event-desc');
  const summary = makeElement('summary', 'event-desc-summary', 'Описание');
  const body = makeBidiElement('p', 'event-desc-body bidi-text', description);
  details.appendChild(summary);
  details.appendChild(body);
  return details;
}

export function announce(text) {
  const el = $('sr-status');
  el.textContent = '';
  setTimeout(() => {
    el.textContent = text;
  }, 80);
}

export function showStatusMessage(text) {
  const el = $('status-message');
  el.textContent = text || '';
  el.hidden = !text;
}

export function setSettingsStatus(text, kind, linkHref, linkText) {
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

function formatValidDate(raw) {
  if (!raw) return '';
  const dt = new Date(raw);
  return isNaN(dt.getTime()) ? '' : fmtFull.format(dt);
}

export function renderStatus(state) {
  const pill = $('status-pill');
  const last = $('last-sync');
  $('exit-preview-btn').hidden = !state.local;

  if (state.local) {
    pill.textContent = 'локальный предпросмотр';
    pill.className = 'pill pill-muted';
    showStatusMessage(
      'Данные загружены напрямую в ваш браузер и не сохранены. ' +
      'Для автообновления задайте секрет MOODLE_ICS_URL и запустите синхронизацию из «Настроек».',
    );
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
  const updatedStr = formatValidDate(summary.updated_at);
  const checkedStr = formatValidDate(summary.checked_at);
  if (updatedStr) parts.push('Обновлено: ' + updatedStr);
  if (checkedStr) parts.push('проверено: ' + checkedStr);
  if (summary.source_host) parts.push('источник: ' + summary.source_host);
  if (typeof summary.event_count === 'number') parts.push('всего событий: ' + summary.event_count);
  last.textContent = parts.join(' · ');
}

export function renderUpdated(state) {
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
    el.classList.remove('warn');
    return;
  }
  const minutes = Math.max(0, Math.floor((Date.now() - checked.getTime()) / 60000));
  let relative = 'только что';
  if (minutes >= 1440) relative = Math.floor(minutes / 1440) + ' дн. назад';
  else if (minutes >= 60) relative = Math.floor(minutes / 60) + ' ч назад';
  else if (minutes >= 1) relative = minutes + ' мин назад';
  const stale = minutes > 26 * 60;
  el.textContent = 'Проверено ' + relative + ' · ' + (
    summary.status === 'ok' ? 'календарь синхронизирован' : 'синхронизация не удалась'
  );
  el.classList.toggle('warn', stale || summary.status !== 'ok');
  const updatedStr = formatValidDate(summary.updated_at);
  if (summary.status === 'ok' && updatedStr) {
    el.textContent += ' · обновлён ' + updatedStr;
  }
  if (stale) el.textContent += ' · данные могли устареть';
}

export function renderNext(state) {
  const now = new Date();
  const next = state.events.find((e) => e.end >= now);
  const card = $('next-card');
  const title = $('next-title');
  const courseEl = $('next-course');
  const meta = $('next-meta');
  const countdown = $('next-countdown');
  const descSlot = $('next-desc');

  if (!next) {
    card.classList.remove('is-live', 'is-urgent');
    setBidiText(title, 'Нет предстоящих событий');
    courseEl.textContent = '';
    courseEl.hidden = true;
    meta.textContent = 'На ближайшие 14 дней ничего не найдено.';
    countdown.textContent = '';
    countdown.className = 'next-countdown';
    countdown.hidden = true;
    descSlot.textContent = '';
    descSlot.hidden = true;
    return;
  }

  const live = isHappeningNow(next, now);
  const urgent = !live && isUrgentDeadline(next, now);
  card.classList.toggle('is-live', live);
  card.classList.toggle('is-urgent', urgent);

  setBidiText(title, next.title);

  courseEl.textContent = '';
  if (next.course) {
    courseEl.appendChild(courseNode(next.course, 'next-course-inner'));
    courseEl.hidden = false;
  } else {
    courseEl.hidden = true;
  }

  const bits = [
    { node: typeBadge(next.type) },
    { text: fmtDay.format(next.start) + ', ' + timeRange(next), bidi: false },
  ];
  if (next.location) bits.push({ text: next.location, bidi: true });
  renderMeta(meta, bits);

  countdown.textContent = countdownText(next, now);
  countdown.className = 'next-countdown' + (live ? ' is-live' : urgent ? ' is-urgent' : '');
  countdown.hidden = false;

  descSlot.textContent = '';
  const descNode = makeDescriptionNode(next.description);
  if (descNode) {
    descSlot.appendChild(descNode);
    descSlot.hidden = false;
  } else {
    descSlot.hidden = true;
  }
}

export function renderCourseFilter(state, onSelectCourse) {
  const root = $('course-filter');
  const now = new Date();
  const courses = extractCourses(state.events, now);
  if (state.selectedCourse && !courses.includes(state.selectedCourse)) {
    state.selectedCourse = '';
  }

  root.textContent = '';
  if (courses.length < 2) {
    root.hidden = true;
    return;
  }
  root.hidden = false;

  const makeChip = (label, value, isBidi) => {
    const active = state.selectedCourse === value;
    const btn = makeElement('button', 'chip' + (active ? ' is-active' : ''));
    btn.type = 'button';
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    if (isBidi) setBidiText(btn, label);
    else btn.textContent = label;
    btn.addEventListener('click', () => onSelectCourse(active && value ? '' : value));
    return btn;
  };

  root.appendChild(makeChip('Все курсы', '', false));
  for (const course of courses) {
    const parts = splitCourse(course);
    const label = parts.code ? parts.code : parts.name;
    const chip = makeChip(label, course, !parts.code);
    chip.title = course;
    root.appendChild(chip);
  }
}

function eventNode(ev, now, onSelectCourse) {
  const item = makeElement('li', 'event');

  const time = makeElement('div', 'event-time');
  const d = dayDiff(ev.start, now);
  if (ev.allDay) {
    time.appendChild(makeElement('strong', '', 'весь день'));
    const days = Math.round((ev.end - ev.start) / 86400000);
    if (days > 1) {
      time.appendChild(
        makeElement('span', 'event-time-date', 'до ' + fmtDayShort.format(new Date(ev.end.getTime() - 86400000))),
      );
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
    body.appendChild(courseNode(ev.course, 'event-course', onSelectCourse));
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

  const desc = makeDescriptionNode(ev.description);
  if (desc) body.appendChild(desc);

  item.appendChild(time);
  item.appendChild(body);
  return item;
}

export function computeListSignature(list, state, now) {
  return [
    dayKey(now),
    state.eventFilter,
    state.selectedCourse,
    $('search').value,
    state.local ? '1' : '0',
    list.map((e) => e.uid + '@' + e.start.getTime() + '-' + e.end.getTime() + '-' + e.title).join('|'),
  ].join('~');
}

export function getFilteredEvents(state, now) {
  return visibleEvents(state.events, {
    now,
    query: $('search').value,
    filter: state.eventFilter,
    course: state.selectedCourse,
  });
}

export function renderEvents(state, onSelectCourse) {
  const now = new Date();
  const query = $('search').value.trim();
  const list = getFilteredEvents(state, now);
  const groups = groupEvents(list, now);

  const root = $('events');
  root.textContent = '';
  let shown = 0;
  groups.forEach((group, index) => {
    if (!group.items.length) return;
    const section = makeElement('section', 'event-group');
    const heading = makeElement('h3', 'group-title');
    heading.id = 'event-group-' + index;
    heading.appendChild(makeElement('span', '', group.title));
    heading.appendChild(makeElement('span', 'group-count', String(group.items.length)));
    section.appendChild(heading);

    const listEl = makeElement('ul', 'event-list');
    listEl.setAttribute('aria-labelledby', heading.id);
    for (const ev of group.items) {
      listEl.appendChild(eventNode(ev, now, onSelectCourse));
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
    empty.append(makeElement('bdi', '', query), '»' + (deadlinesOnly ? ' среди дедлайнов' : '') + '.');
  } else if (state.selectedCourse) {
    empty.textContent = deadlinesOnly
      ? 'Нет дедлайнов по выбранному курсу на ближайшие 14 дней.'
      : 'Нет событий по выбранному курсу на ближайшие 14 дней.';
  } else if (deadlinesOnly) {
    empty.textContent = 'Нет дедлайнов на ближайшие 14 дней (фильтр «Только дедлайны»).';
  } else {
    empty.textContent = 'Нет предстоящих событий на ближайшие 14 дней.';
  }

  $('upcoming-count').textContent = shown ? shown + ' ' + pluralEvents(shown) + ' за 14 дней' : '';
  state.listSignature = computeListSignature(list, state, now);
}

export async function copyLink(btn) {
  const text = btn.dataset.copy === 'webcal' ? CONFIG.WEBCAL_ICS : CONFIG.HTTPS_ICS;
  if (!btn.dataset.defaultLabel) btn.dataset.defaultLabel = btn.textContent;
  const old = btn.dataset.defaultLabel;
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
    try {
      copied = document.execCommand('copy') === true;
    } catch (e2) {
      copied = false;
    }
    ta.remove();
  }
  btn.textContent = copied ? 'Скопировано ✓' : 'Не удалось — выделите вручную';
  if (copied) announce('Ссылка скопирована');
  const prevTimer = copyTimers.get(btn);
  if (prevTimer) clearTimeout(prevTimer);
  copyTimers.set(btn, setTimeout(() => {
    btn.textContent = old;
  }, 2000));
}
