'use strict';

/* Конфигурация Lucy. Автоопределение owner/repo для форков на GitHub Pages. */

const DEFAULT_REPO = 'max1340/lucy';

function detectRepo() {
  if (typeof window === 'undefined' || !window.location) return DEFAULT_REPO;
  const host = window.location.hostname || '';
  if (!host.endsWith('.github.io')) return DEFAULT_REPO;
  const owner = host.slice(0, -'.github.io'.length);
  const seg = (window.location.pathname || '/').split('/').filter(Boolean)[0];
  if (!owner || !seg) return DEFAULT_REPO;
  return owner + '/' + seg;
}

function buildConfig() {
  const repo = detectRepo();
  const [owner, name] = repo.split('/');
  const httpsIcs = 'https://' + owner + '.github.io/' + name + '/calendar.ics';
  const webcalIcs = 'webcal://' + owner + '.github.io/' + name + '/calendar.ics';
  return {
    REPO: repo,
    HTTPS_ICS: httpsIcs,
    WEBCAL_ICS: webcalIcs,
    ACTIONS_URL: 'https://github.com/' + repo + '/actions/workflows/sync.yml',
    SECRETS_URL: 'https://github.com/' + repo + '/settings/secrets/actions',
  };
}

export const CONFIG = buildConfig();
export const PREFS_KEY = 'lucy.prefs.v1';
export const SESSION_KEY = 'lucy.session.v1';
export const WINDOW_DAYS = 14;
export const POLL_TIMEOUT_MS = 5 * 60 * 1000;
export const REFRESH_MS = 5 * 60 * 1000;
export const TAB_NAMES = ['calendar', 'subscribe', 'settings'];

export const TYPE_LABELS = {
  lesson: 'Занятие',
  deadline: 'Дедлайн',
  quiz: 'Тест',
  opening: 'Открытие',
  event: 'Событие',
};
