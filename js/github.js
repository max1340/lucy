'use strict';

import { CONFIG, POLL_TIMEOUT_MS } from './config.js';

const CRON_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const CRON_MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const CRON_DAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const CRON_NAMES = [null, null, null, CRON_MONTHS, CRON_DAYS];

function cronNumber(token, names) {
  if (/^\d+$/.test(token)) return Number(token);
  const lower = token.toLowerCase();
  if (names && Object.hasOwn(names, lower)) return names[lower];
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

export function isValidCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((part, i) => validCronField(part, CRON_RANGES[i], CRON_NAMES[i]));
}

export function validateMoodleUrl(url, { required = false } = {}) {
  if (!url) return required ? 'Укажите ссылку экспорта Moodle (.ics) для предпросмотра.' : '';
  if (!/^https?:\/\//i.test(url)) return 'Ссылка Moodle должна начинаться с http(s)://.';
  return '';
}

export function ghFetch(token, path, options = {}) {
  const headers = Object.assign({
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }, options.headers || {});
  if (options.body) headers['Content-Type'] = 'application/json';
  return fetch('https://api.github.com' + path, Object.assign({}, options, { headers }));
}

export async function fetchSummary() {
  const resp = await fetch('summary.json?t=' + Date.now(), { cache: 'no-store' });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const data = await resp.json();
  if (!data || typeof data !== 'object') throw new Error('некорректный JSON');
  return data;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function pollForUpdate(baseline, onUpdate) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let delay = 8000;
  while (Date.now() < deadline) {
    await sleep(delay);
    try {
      const data = await fetchSummary();
      const checked = String(data.checked_at || '');
      if (checked && checked > baseline) {
        if (onUpdate) onUpdate(data);
        return data;
      }
    } catch (e) {
      /* повторяем */
    }
    delay = Math.min(Math.round(delay * 1.5), 30000);
  }
  return null;
}

export async function triggerWorkflowSync(token, cronChanged, cron) {
  const repoResp = await ghFetch(token, '/repos/' + CONFIG.REPO);
  if (repoResp.status === 401) {
    return { ok: false, message: 'GitHub отклонил токен (401). Проверьте срок действия.' };
  }
  if (repoResp.status === 403 || repoResp.status === 404) {
    return { ok: false, message: 'Токену недоступен репозиторий ' + CONFIG.REPO + ' (' + repoResp.status + ').' };
  }
  if (!repoResp.ok) {
    return { ok: false, message: 'Не удалось проверить доступ к GitHub: HTTP ' + repoResp.status };
  }

  const secretResp = await ghFetch(token, '/repos/' + CONFIG.REPO + '/actions/secrets/MOODLE_ICS_URL');
  if (secretResp.status === 404) {
    return {
      ok: false,
      message:
        'Секрет MOODLE_ICS_URL не найден. Создайте его в GitHub Secrets — ссылка Moodle содержит authtoken. ' +
        'Если секрет уже создан, проверьте право токена Secrets: read.',
      linkHref: CONFIG.SECRETS_URL,
      linkText: 'Открыть настройки секретов',
    };
  }
  if (secretResp.status === 401 || secretResp.status === 403) {
    return {
      ok: false,
      message: 'Недостаточно прав токена для чтения секретов (' + secretResp.status + '). Нужно право Secrets: read.',
    };
  }
  if (!secretResp.ok) {
    return { ok: false, message: 'Не удалось проверить секрет: HTTP ' + secretResp.status };
  }

  const body = { ref: 'main' };
  if (cronChanged) body.inputs = { cron_schedule: cron };

  const dispatch = await ghFetch(token, '/repos/' + CONFIG.REPO + '/actions/workflows/sync.yml/dispatches', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (dispatch.status === 401 || dispatch.status === 403) {
    return {
      ok: false,
      message: 'GitHub отклонил запуск (' + dispatch.status + '). Нужны права Actions: read/write и Contents: read.',
    };
  }
  if (dispatch.status === 404) {
    return { ok: false, message: 'Workflow sync.yml не найден в ветке main (404).' };
  }
  if (dispatch.status !== 204) {
    const errorBody = (await dispatch.text()).slice(0, 200);
    return { ok: false, message: 'Не удалось запустить workflow: HTTP ' + dispatch.status + ' ' + errorBody };
  }
  return { ok: true };
}
