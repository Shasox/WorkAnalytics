import { useEffect, useState } from 'react';

/**
 * Отслеживание последнего открытого чата Saby.
 *
 * Все ссылки на чаты (`https://online.saby.ru/consultations/...`) помечаются
 * при клике (глобальный capture-обработчик), а последний открытый чат
 * сохраняется в localStorage. Это позволяет при ручной вычитке видеть, какой
 * чат открывали последним, в детализации МПСП, «Чатах» и «Проработках».
 */
const STORAGE_KEY = 'workanalytics:last-opened-chat';
const CHANGE_EVENT = 'workanalytics:last-opened-chat-change';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

let cached = null;
let loaded = false;
let clickTrackerInstalled = false;

function normalizeUuid(value) {
  const m = UUID_RE.exec(String(value || ''));
  return m ? m[0].toLowerCase() : '';
}

function normalizeUrlForCompare(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return `${url.origin.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return raw.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
  }
}

export function isChatUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return false;
  return /\/consultations\/[^/?#\s]+/i.test(raw);
}

export function chatUuidFromUrl(value) {
  const raw = String(value || '');
  if (!isChatUrl(raw) && !/^[0-9a-f-]{36}$/i.test(raw.trim())) return '';
  return normalizeUuid(raw);
}

function normalizeRecord(value) {
  if (!value || typeof value !== 'object') return null;
  const url = String(value.url || '').trim();
  const uuid = normalizeUuid(value.uuid) || chatUuidFromUrl(url);
  if (!url && !uuid) return null;
  return {
    url,
    uuid,
    chatId: value.chatId != null ? String(value.chatId) : null,
    openedAt: value.openedAt || new Date().toISOString(),
  };
}

function loadFromStorage() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return normalizeRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function readLastOpenedChat() {
  if (loaded) return cached;
  loaded = true;
  cached = typeof window !== 'undefined' ? loadFromStorage() : null;
  return cached;
}

export function markChatOpened(target, meta = {}) {
  const url = typeof target === 'string'
    ? target
    : (target?.url || target?.chatUrl || '');
  const uuidFromTarget = typeof target === 'object' && target
    ? (target.uuid || target.chatUuid || '')
    : '';
  const uuid = normalizeUuid(meta.uuid || uuidFromTarget) || chatUuidFromUrl(url);
  if (!uuid && !isChatUrl(url)) return null;
  const next = {
    url: String(url || ''),
    uuid: uuid || '',
    chatId: meta.chatId != null ? String(meta.chatId) : null,
    openedAt: new Date().toISOString(),
  };
  cached = next;
  loaded = true;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // localStorage может быть недоступен — остаёмся в памяти на сессию
  }
  try {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: next }));
  } catch {
    // ignore
  }
  return next;
}

export function isSameChatTarget(target, lastOpened) {
  if (!target || !lastOpened) return false;
  const targetUrl = typeof target === 'string'
    ? target
    : (target.url || target.chatUrl || '');
  const targetUuidRaw = typeof target === 'object' && target
    ? (target.uuid || target.chatUuid || '')
    : '';
  const targetUuid = normalizeUuid(targetUuidRaw) || chatUuidFromUrl(targetUrl);
  if (targetUuid && lastOpened.uuid) return targetUuid === lastOpened.uuid;
  if (targetUrl && lastOpened.url) {
    return normalizeUrlForCompare(targetUrl) === normalizeUrlForCompare(lastOpened.url);
  }
  return false;
}

function installClickTracker() {
  if (clickTrackerInstalled || typeof document === 'undefined') return;
  clickTrackerInstalled = true;
  document.addEventListener('click', (event) => {
    const anchor = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('a[href]')
      : null;
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (!isChatUrl(href)) return;
    markChatOpened(href, { chatId: anchor.dataset?.chatId || null });
  }, true);
}

export function useLastOpenedChat() {
  const [state, setState] = useState(() => readLastOpenedChat());
  useEffect(() => {
    installClickTracker();
    const sync = () => setState(readLastOpenedChat());
    const onStorage = (event) => {
      if (event.key !== STORAGE_KEY) return;
      loaded = false;
      cached = null;
      setState(readLastOpenedChat());
    };
    const onLocalChange = (event) => {
      setState(event?.detail || readLastOpenedChat());
    };
    sync();
    window.addEventListener(CHANGE_EVENT, onLocalChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CHANGE_EVENT, onLocalChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return state;
}
