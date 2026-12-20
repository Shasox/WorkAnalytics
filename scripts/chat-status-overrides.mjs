/**
 * Актуализированные статусы чатов (data/chat-status-overrides.json).
 *
 * Фоновый часовой проход (scripts/chat-status-recheck.mjs) проверяет чаты,
 * которые в исторических срезах остались в активных статусах («Отвеченные» /
 * «Неотвеченные» / «Новые»), хотя фактически уже закрыты, и сохраняет
 * исправление статуса. sync-data применяет его к последнему срезу дня, чтобы
 * «Детализация чатов» не показывала закрытые чаты как активные.
 */
import path from 'node:path';
import { DATA_DIR, readJsonFile, writeJsonFile } from './history.mjs';

export const CHAT_STATUS_OVERRIDES_FILE = path.join(DATA_DIR, 'chat-status-overrides.json');

export function parseChatMs(value) {
  if (!value) return null;
  let s = String(value).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s = `${s}T00:00:00+03:00`;
  s = s.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

export function readChatStatusOverrides() {
  const data = readJsonFile(CHAT_STATUS_OVERRIDES_FILE, null);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

export function writeChatStatusOverrides(overrides) {
  writeJsonFile(CHAT_STATUS_OVERRIDES_FILE, overrides || {});
}

export function chatOverrideKeys(lineKey, chat) {
  const line = String(lineKey || '').trim();
  const uuid = String(chat?.uuid || '').trim().toLowerCase();
  const id = String(chat?.id || '').trim();
  const keys = [];
  if (line && uuid) keys.push(`${line}|${uuid}`);
  if (line && id) keys.push(`${line}|${id}`);
  return keys;
}

export function lookupChatStatusOverride(overrides, lineKey, chat) {
  if (!overrides) return null;
  for (const key of chatOverrideKeys(lineKey, chat)) {
    if (overrides[key]) return overrides[key];
  }
  return null;
}

/**
 * Подставляет актуализированный статус «Завершено» в активные chatDetails
 * снимка, если чат закрыт позже момента снимка. Исходные счётчики среза
 * (KPI) не меняются.
 */
export function applyChatStatusOverridesToSnapshot(snap, lineKey, overrides) {
  if (!snap || !overrides) return snap;
  if (!Object.keys(overrides).length) return snap;
  const snapMs = parseChatMs(snap.iso || snap.ts);
  if (snapMs == null) return snap;
  let changed = false;
  const rows = (snap.rows || []).map((row) => {
    if (!Array.isArray(row?.chatDetails) || !row.chatDetails.length) return row;
    let rowChanged = false;
    const chatDetails = row.chatDetails.map((chat) => {
      if (!chat || chat.closedAt) return chat;
      const override = lookupChatStatusOverride(overrides, lineKey, chat);
      if (!override || override.status !== 'closed') return chat;
      const closedAtMs = Number(override.closedAtMs) || parseChatMs(override.closedAt);
      if (closedAtMs == null || closedAtMs <= snapMs) return chat;
      rowChanged = true;
      changed = true;
      return {
        ...chat,
        resolvedStatus: 'closed',
        resolvedClosedAt: override.closedAt || null,
        resolvedClosedAtMs: closedAtMs,
      };
    });
    return rowChanged ? { ...row, chatDetails } : row;
  });
  return changed ? { ...snap, rows } : snap;
}
