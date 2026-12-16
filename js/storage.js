'use strict';

import { PREFS_KEY, SESSION_KEY } from './config.js';

function readJson(storage, key) {
  try {
    return JSON.parse(storage.getItem(key)) || {};
  } catch (e) {
    return {};
  }
}

function writeJson(storage, key, value) {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch (e) {
    /* приватный режим / переполнение */
  }
}

export function loadPrefs() {
  return readJson(localStorage, PREFS_KEY);
}

export function savePrefs(prefs) {
  writeJson(localStorage, PREFS_KEY, prefs);
}

export function loadSession() {
  return readJson(sessionStorage, SESSION_KEY);
}

export function saveSession(session) {
  writeJson(sessionStorage, SESSION_KEY, session);
}

export function clearSession() {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch (e) {
    /* приватный режим */
  }
}
