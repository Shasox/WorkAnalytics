/**
 * Часовой проход актуализации статусов чатов.
 *
 * В исторических живых срезах (последний срез дня) часть чатов могла остаться
 * в активных статусах «Отвеченные» / «Неотвеченные» / «Новые», хотя позже они
 * уже закрылись. Проход раз в час:
 *   1) находит такие чаты в последних срезах каждого дня каждой линии;
 *   2) ищет факт закрытия в полной истории (closedChats) и кэше таймлайнов
 *      Consultation.EventsList (событие close без последующего reopen);
 *   3) если закрытие не найдено в кэше — запрашивает EventsList в Saby и
 *      пишет ошибки в «Логи чатов»;
 *   4) сохраняет исправления в data/chat-status-overrides.json, откуда
 *      sync-data подставляет статус «Завершено» в детализацию.
 */
import path from 'node:path';
import { DATA_DIR, loadChatHistory, readJsonFile, writeJsonFile } from './history.mjs';
import { loadChatArrivals } from './chat-arrivals.mjs';
import { fetchChatEvents, mapLimit } from './chats-client.mjs';
import { appendChatLog, classifyChatError } from './chat-logs.mjs';
import {
  chatOverrideKeys,
  lookupChatStatusOverride,
  parseChatMs,
  readChatStatusOverrides,
  writeChatStatusOverrides,
} from './chat-status-overrides.mjs';

export const CHAT_STATUS_RECHECK_FILE = path.join(DATA_DIR, 'chat-status-recheck.json');
const RECHECK_INTERVAL_MS = 60 * 60 * 1000;
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

function mskStampFromMs(ms) {
  const d = new Date(ms + MSK_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.`
    + `${pad(d.getUTCMilliseconds(), 3)}+03`;
}

function activeStatusOf(chat) {
  if (!chat) return '';
  if (chat.parent === 'queue') return 'new';
  if (chat.parent === 'unanswered') return 'unanswered';
  if (chat.parent === 'answered') return 'answered';
  if (chat.parent === 'closed') return 'closed';
  return chat.answer ? 'answered' : 'unanswered';
}

function timelineClosure(events) {
  let lastClose = null;
  let lastReopen = null;
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev) continue;
    const ms = Number(ev.atMs);
    const atMs = Number.isFinite(ms) ? ms : parseChatMs(ev.at);
    if (atMs == null) continue;
    if (ev.type === 'close') lastClose = { closedAtMs: atMs, closedAt: ev.at || mskStampFromMs(atMs) };
    else if (ev.type === 'reopen') lastReopen = { atMs };
  }
  if (!lastClose) return null;
  if (lastReopen && lastReopen.atMs > lastClose.closedAtMs) return null;
  return lastClose;
}

export async function recheckStaleChatStatuses({
  cookies = null,
  force = false,
  now = Date.now(),
  log = () => {},
} = {}) {
  const prevState = readJsonFile(CHAT_STATUS_RECHECK_FILE, null) || {};
  const prevRunMs = parseChatMs(prevState.lastRunAt);
  if (!force && prevRunMs != null && now - prevRunMs < RECHECK_INTERVAL_MS) {
    return { skipped: true, lastRunAt: prevState.lastRunAt };
  }

  const history = loadChatHistory();
  const arrivals = loadChatArrivals();
  const overrides = readChatStatusOverrides();

  // 1. Все известные закрытия чатов из истории и кэша таймлайнов.
  const closures = new Map();
  const addClosure = (keys, closedAt, source) => {
    const ms = parseChatMs(closedAt);
    if (ms == null) return;
    for (const key of keys) {
      if (!key) continue;
      const prev = closures.get(key);
      if (!prev || ms >= prev.closedAtMs) {
        closures.set(key, { closedAt: String(closedAt).trim(), closedAtMs: ms, source });
      }
    }
  };
  for (const snap of history) {
    for (const row of snap.operators || []) {
      for (const chat of row.closedChats || []) {
        const keys = [String(chat?.uuid || '').trim().toLowerCase(), String(chat?.id || '').trim()].filter(Boolean);
        addClosure(keys, chat?.closedAt, 'history');
      }
    }
  }
  for (const [uuid, rec] of Object.entries(arrivals || {})) {
    const closure = timelineClosure(rec?.timeline?.events);
    if (closure) addClosure([String(uuid).trim().toLowerCase()], closure.closedAt, 'timeline');
    const states = rec?.lineState && typeof rec.lineState === 'object' ? Object.values(rec.lineState) : [];
    for (const state of states) {
      if (state?.closedAt) addClosure([String(uuid).trim().toLowerCase()], state.closedAt, 'timeline');
    }
  }

  // 2. Чаты в активных статусах в последнем срезе каждого дня каждой линии.
  const lastByLineDay = new Map();
  for (const snap of history) {
    const day = String(snap?.day || '').slice(0, 10);
    const lineKey = String(snap?.lineKey || snap?.lineFolder || '').trim();
    if (!day || !lineKey) continue;
    const key = `${lineKey}|${day}`;
    const prev = lastByLineDay.get(key);
    if (!prev || String(snap.ts || '') >= String(prev.ts || '')) lastByLineDay.set(key, snap);
  }
  const stale = new Map();
  for (const snap of lastByLineDay.values()) {
    if (snap.source === 'upload') continue;
    const lineKey = String(snap.lineKey || snap.lineFolder || '').trim();
    const snapMs = parseChatMs(snap.iso || snap.ts);
    if (snapMs == null) continue;
    for (const row of snap.operators || []) {
      for (const chat of row.chatDetails || []) {
        if (!chat || chat.closedAt) continue;
        const status = activeStatusOf(chat);
        if (status !== 'answered' && status !== 'unanswered' && status !== 'new') continue;
        const keys = chatOverrideKeys(lineKey, chat);
        if (!keys.length) continue;
        const key = keys[0];
        const prev = stale.get(key);
        if (prev && prev.snapMs >= snapMs) continue;
        stale.set(key, {
          key,
          lineKey,
          id: String(chat.id || '').trim(),
          uuid: String(chat.uuid || '').trim().toLowerCase(),
          status,
          snapDay: snap.day,
          snapTs: snap.ts || '',
          snapMs,
        });
      }
    }
  }

  let updated = 0;
  const unresolved = [];
  const upsertOverride = (item, closure) => {
    let changed = false;
    for (const key of chatOverrideKeys(item.lineKey, item)) {
      const prev = overrides[key];
      if (
        prev && prev.status === 'closed'
        && Number(prev.closedAtMs) === Number(closure.closedAtMs)
        && prev.source === closure.source
      ) continue;
      overrides[key] = {
        status: 'closed',
        closedAt: closure.closedAt,
        closedAtMs: closure.closedAtMs,
        source: closure.source,
        checkedAt: new Date(now).toISOString(),
        snapshotTs: item.snapTs,
      };
      changed = true;
    }
    if (changed) updated += 1;
  };

  for (const item of stale.values()) {
    const closure = closures.get(item.uuid) || closures.get(item.id);
    if (closure && closure.closedAtMs > item.snapMs) {
      upsertOverride(item, closure);
      continue;
    }
    const existing = lookupChatStatusOverride(overrides, item.lineKey, item);
    if (existing?.status === 'closed' && Number(existing.closedAtMs) > item.snapMs) continue;
    unresolved.push(item);
  }

  // 3. Неразрешённые чаты — проверяем в Saby (EventsList), если есть сессия.
  let fetched = 0;
  let fetchErrors = 0;
  if (unresolved.length && cookies) {
    const unique = new Map();
    for (const item of unresolved) {
      if (!item.uuid) continue;
      const arr = arrivals?.[item.uuid];
      const unavailable = Object.values(arr?.lineState || {}).some((state) => state?.unavailable);
      if (unavailable) continue;
      if (!unique.has(item.uuid)) unique.set(item.uuid, []);
      unique.get(item.uuid).push(item);
    }
    const entries = [...unique.entries()];
    if (entries.length) {
      log(`Проверка статусов чатов в Saby: ${entries.length}…`);
      await mapLimit(entries, 4, async ([uuid, items]) => {
        fetched += 1;
        try {
          const data = await fetchChatEvents({ chatUuid: uuid, cookies });
          const closure = timelineClosure(data?.events);
          if (!closure) return;
          for (const item of items) {
            if (closure.closedAtMs > item.snapMs) {
              upsertOverride(item, { ...closure, source: 'saby' });
            }
          }
        } catch (err) {
          fetchErrors += 1;
          const message = String(err?.message || err).slice(0, 300);
          const item = items[0];
          try {
            appendChatLog({
              source: 'chat-status-recheck',
              kind: classifyChatError(message),
              chatId: item?.id || null,
              uuid,
              lineKey: item?.lineKey || '',
              lineName: '',
              url: `https://online.saby.ru/consultations/${uuid}`,
              message,
            });
          } catch { /* ignore */ }
        }
      });
    }
  }

  if (updated > 0) writeChatStatusOverrides(overrides);
  const state = {
    lastRunAt: new Date(now).toISOString(),
    checked: stale.size,
    updated,
    unresolved: unresolved.length,
    fetched,
    fetchErrors,
  };
  writeJsonFile(CHAT_STATUS_RECHECK_FILE, state);
  return { skipped: false, ...state };
}
