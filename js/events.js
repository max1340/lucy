'use strict';

import { TYPE_LABELS, WINDOW_DAYS } from './config.js';

export const fmtTime = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
export const fmtDay = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });
export const fmtDayShort = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
export const fmtFull = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'long',
  hour: '2-digit',
  minute: '2-digit',
});

export function dayKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

export function dayDiff(date, now) {
  const a = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const b = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((a - b) / 86400000);
}

export function parseYmd(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  const date = new Date(+m[1], +m[2] - 1, +m[3]);
  return isNaN(date.getTime()) ? null : date;
}

export function classifyText(title, cats) {
  const titleLower = String(title || '').toLowerCase();
  if (titleLower.includes('closes') || titleLower.includes('תאריך הגשה')) return 'deadline';
  if (titleLower.includes('opens') || titleLower.includes('פתיחת')) return 'opening';
  const t = (title + ' ' + (cats || '')).toLowerCase();
  const has = (...words) => words.some((w) => t.includes(w));
  if (has('quiz', 'exam', 'тест', 'экзамен', 'контрольн', 'מבחן', 'בוחן')) return 'quiz';
  if (has('due', 'deadline', 'assign', 'submission', 'дедлайн', 'срок', 'задолж', 'הגשה', 'מטלה')) return 'deadline';
  if (has('lecture', 'lesson', 'class', 'занят', 'лекци', 'урок', 'семинар', 'практик', 'שיעור', 'הרצאה', 'תרגול')) {
    return 'lesson';
  }
  return 'event';
}

export function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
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
  const categories = Array.isArray(raw.categories) ? raw.categories : [];
  const serverType = typeof raw.type === 'string' && Object.hasOwn(TYPE_LABELS, raw.type)
    ? raw.type
    : null;
  return {
    uid: raw.uid || '',
    title,
    course: raw.course || '',
    categories,
    type: serverType || classifyText(title, categories.join(' ')),
    start,
    end,
    allDay,
    location: raw.location || '',
    link: raw.link || '',
    description: raw.description || '',
    recurring: !!raw.recurring,
  };
}

export function sortEvents(list) {
  return list.sort((a, b) => (a.start - b.start) || (a.end - b.end) || a.title.localeCompare(b.title));
}

export function timeRange(ev) {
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

export function isHappeningNow(ev, now) {
  if (ev.allDay) return dayDiff(ev.start, now) <= 0 && ev.end > now;
  return ev.start <= now && ev.end >= now;
}

export function isUrgentDeadline(ev, now) {
  if (ev.type !== 'deadline' || ev.allDay) return false;
  const diffMs = ev.start.getTime() - now.getTime();
  return diffMs >= 0 && diffMs <= 24 * 3600 * 1000;
}

export function countdownText(ev, now) {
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

/* Разбирает «80125-Название» на код и название; без совпадения код пустой. */
export function splitCourse(course) {
  const trimmed = String(course || '').trim();
  const m = /^(\d+)-\s*(.+)$/.exec(trimmed);
  if (!m) return { code: '', name: trimmed };
  return { code: m[1], name: m[2].trim() };
}

export function eventHaystack(ev) {
  return [ev.title, ev.course, ev.location, ev.description, ev.categories.join(' ')].join(' ').toLowerCase();
}

export function pluralEvents(n) {
  const a = n % 10;
  const b = n % 100;
  if (a === 1 && b !== 11) return 'событие';
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return 'события';
  return 'событий';
}

export function visibleEvents(events, { now, query = '', filter = 'all', course = '', windowDays = WINDOW_DAYS }) {
  const q = String(query || '').trim().toLowerCase();
  const horizon = new Date(now.getTime() + windowDays * 86400000);
  return events
    .filter((e) => e.end >= now && e.start <= horizon)
    .filter((e) => !q || eventHaystack(e).includes(q))
    .filter((e) => filter !== 'deadlines' || e.type === 'deadline')
    .filter((e) => !course || e.course === course);
}

export function groupEvents(events, now) {
  const groups = [
    { title: 'Сегодня', items: [] },
    { title: 'Завтра', items: [] },
    { title: 'Позже', items: [] },
  ];
  for (const ev of events) {
    const d = dayDiff(ev.start, now);
    groups[d <= 0 ? 0 : d === 1 ? 1 : 2].items.push(ev);
  }
  return groups;
}

export function extractCourses(events, now, windowDays = WINDOW_DAYS) {
  const horizon = new Date(now.getTime() + windowDays * 86400000);
  const seen = new Set();
  const list = [];
  for (const ev of events) {
    if (ev.end < now || ev.start > horizon || !ev.course || seen.has(ev.course)) continue;
    seen.add(ev.course);
    list.push(ev.course);
  }
  return list;
}
