'use strict';

import { classifyText } from './events.js';

function splitUnquoted(str, sep) {
  const parts = [];
  let buf = '';
  let quoted = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"') {
      quoted = !quoted;
      buf += ch;
    } else if (ch === sep && !quoted) {
      parts.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  parts.push(buf);
  return parts;
}

export function icsUnescape(value) {
  return String(value || '').replace(/\\([nN,;\\])/g, (m, c) => (c === 'n' || c === 'N' ? '\n' : c));
}

export function splitCategoryList(raw) {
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

export function htmlToText(htmlStr) {
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(htmlStr, 'text/html');
    return (doc.body.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  }
  return String(htmlStr || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function zonedToUtc(y, mo, d, h, mi, s, tz) {
  const target = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = target;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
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

export function parseIcsDate(prop) {
  if (!prop) return null;
  const value = prop.value.trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (prop.params.VALUE === 'DATE' || m) {
    if (!m) return null;
    return { ymd: m[1] + '-' + m[2] + '-' + m[3], allDay: true };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!m) return null;
  const y = +m[1];
  const mo = +m[2];
  const d = +m[3];
  const h = +m[4];
  const mi = +m[5];
  const s = +m[6];
  if (m[7] === 'Z') return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false };
  const tzid = prop.params.TZID;
  if (tzid) return { date: zonedToUtc(y, mo, d, h, mi, s, tzid), allDay: false };
  return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false };
}

export function parseIsoDuration(value) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
    String(value || '').trim(),
  );
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const weeks = +(m[2] || 0);
  const days = +(m[3] || 0);
  const hours = +(m[4] || 0);
  const minutes = +(m[5] || 0);
  const seconds = +(m[6] || 0);
  return sign * ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

function ymdPlus(ymd, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function buildIcsEvent(fields) {
  if (fields.STATUS && fields.STATUS.value.trim().toUpperCase() === 'CANCELLED') return null;

  const startProp = parseIcsDate(fields.DTSTART);
  if (!startProp) return null;
  const endProp = parseIcsDate(fields.DTEND);
  const duration = fields.DURATION ? parseIsoDuration(fields.DURATION.value) : null;
  const title = fields.SUMMARY ? icsUnescape(fields.SUMMARY.value).trim() : '(без названия)';
  const rawDescription = fields.DESCRIPTION ? icsUnescape(fields.DESCRIPTION.value) : '';
  const description = rawDescription ? htmlToText(rawDescription) : '';
  const location = fields.LOCATION ? icsUnescape(fields.LOCATION.value).trim() : '';

  const categories = [];
  const rawCatEntries = fields._CATEGORIES_LIST || (fields.CATEGORIES ? [fields.CATEGORIES.value] : []);
  for (const rawCat of rawCatEntries) {
    for (const part of splitCategoryList(rawCat)) {
      const cleaned = icsUnescape(part).trim();
      if (cleaned && !categories.includes(cleaned)) categories.push(cleaned);
    }
  }

  const linkMatch = ((fields.URL ? fields.URL.value : '') + ' ' + location + ' ' + rawDescription)
    .match(/https?:\/\/[^\s<>"']+/);
  const cleanLink = linkMatch ? linkMatch[0].replace(/[).,;]+$/, '') : '';

  if (startProp.allDay) {
    let end = endProp && endProp.allDay ? endProp.ymd : '';
    if (!end) end = ymdPlus(startProp.ymd, duration ? Math.max(1, Math.round(duration / 86400000)) : 1);
    if (end <= startProp.ymd) end = ymdPlus(startProp.ymd, 1);
    return {
      uid: fields.UID ? fields.UID.value : title + startProp.ymd,
      title,
      course: categories[0] || '',
      categories,
      type: classifyText(title, categories.join(' ')),
      start: startProp.ymd,
      end,
      all_day: true,
      location,
      link: cleanLink,
      description: description.slice(0, 600),
    };
  }

  let endDate = endProp && !endProp.allDay ? endProp.date : null;
  if (!endDate && duration != null) endDate = new Date(startProp.date.getTime() + duration);
  if (!endDate || endDate < startProp.date) endDate = new Date(startProp.date.getTime());
  return {
    uid: fields.UID ? fields.UID.value : title + startProp.date.toISOString(),
    title,
    course: categories[0] || '',
    categories,
    type: classifyText(title, categories.join(' ')),
    start: startProp.date.toISOString(),
    end: endDate.toISOString(),
    all_day: false,
    location,
    link: cleanLink,
    description: description.slice(0, 600),
  };
}

export function parseICS(text) {
  const lines = String(text || '')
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
    if (/^BEGIN:VEVENT$/i.test(trimmed)) {
      cur = { _CATEGORIES_LIST: [] };
      continue;
    }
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
    const parts = splitUnquoted(head, ';');
    const name = parts[0].trim().toUpperCase();
    const params = {};
    for (let i = 1; i < parts.length; i++) {
      const eq = parts[i].indexOf('=');
      if (eq > 0) {
        params[parts[i].slice(0, eq).trim().toUpperCase()] = parts[i].slice(eq + 1).trim().replace(/^"|"$/g, '');
      }
    }
    if (name === 'CATEGORIES') {
      cur._CATEGORIES_LIST.push(value);
    } else if (!(name in cur)) {
      cur[name] = { params, value };
    }
  }
  return events;
}
