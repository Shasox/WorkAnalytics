/**
 * Точечная сборка данных «Чатов» на текущий день по запросу (/api/chats/live).
 *
 * В отличие от buildDataset() не перечитывает всю историю (сотни МБ) и не
 * пересобирает 370+ МБ dataset.json: читает только файл data/history/chats/<day>.jsonl,
 * нормализует снимки выбранной линии и считает её тайминги/передачи для этого дня.
 * Исторические (уже зафиксированные) дни остаются в dataset.json без изменений.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CHATS_HISTORY_DIR, ROOT, loadChatHistoryForDays, readJsonFile,
} from './history.mjs';
import { normalizeLiveChatSnapshot } from './sync-data.mjs';
import { buildChatTimings } from './chat-timings.mjs';
import { analyzeChatHandoffs } from './chats-analysis.mjs';
import { CHAT_LINE, CHAT_LINES, getChatLine, lineKeyOfSnapshot } from './chats-line.mjs';
import {
  loadOperatorDirectory, seedOperatorDirectoryFromHistory,
} from './operator-directory.mjs';
import { loadChatArrivals } from './chat-arrivals.mjs';
import {
  applyChatStatusOverridesToSnapshot, readChatStatusOverrides,
} from './chat-status-overrides.mjs';

function mskDayNow() {
  return new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function normalizeDay(day) {
  const value = String(day || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : mskDayNow();
}

// Кэш последнего результата по линии/дню: пока файл дня не изменился (size+mtimeMs),
// повторные запросы /api/chats/live (StrictMode, несколько вкладок, интервал) не
// перечитывают сотни МБ JSONL и не пересчитывают тайминги заново.
const LIVE_CACHE_MAX = 3;
const liveCache = new Map();

function dayFileStamp(day) {
  try {
    const stat = fs.statSync(path.join(CHATS_HISTORY_DIR, `${day}.jsonl`));
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

function cacheLiveResult(key, stamp, result) {
  if (liveCache.has(key)) liveCache.delete(key);
  liveCache.set(key, { stamp, result });
  while (liveCache.size > LIVE_CACHE_MAX) {
    const oldest = liveCache.keys().next().value;
    liveCache.delete(oldest);
  }
}

function collectOperators(snapshots) {
  const map = new Map();
  for (const snap of snapshots || []) {
    for (const row of snap.rows || snap.operators || []) {
      const uuid = row?.uuid ? String(row.uuid) : '';
      const name = String(row?.op || row?.name || '').trim();
      if (!uuid && !name) continue;
      const key = uuid || name;
      if (!map.has(key)) {
        map.set(key, {
          id: uuid || name,
          name: name || uuid,
          isUuid: Boolean(uuid),
          uuid: uuid || undefined,
          dept: String(row?.dept || '').trim(),
          position: String(row?.position || '').trim(),
        });
      }
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}

/**
 * Возвращает свежий срез одной чатовой линии за один день.
 * @param {{ lineKey?: string, day?: string }} options
 */
export async function loadChatLiveSlice({ lineKey, day } = {}) {
  const dayStr = normalizeDay(day);
  const rawKey = String(lineKey || CHAT_LINE.folder).trim();
  const chatLine = CHAT_LINES.find((line) => line.key === rawKey || line.folder === rawKey) || getChatLine(rawKey);
  const isPrimary = chatLine.key === CHAT_LINE.key;
  const fetchedAt = new Date().toISOString();
  const cacheKey = `${chatLine.key}|${dayStr}`;
  // stamp снимаем до чтения: если файл допишется во время чтения, следующий
  // запрос увидит новый stamp и пересчитает срез, а не закэширует неполный.
  const stamp = dayFileStamp(dayStr);
  const cached = liveCache.get(cacheKey);
  if (cached && cached.stamp === stamp) {
    return { ...cached.result, fetchedAt };
  }

  let rawDay = [];
  try {
    rawDay = loadChatHistoryForDays([dayStr]);
  } catch (err) {
    throw new Error(`Не удалось прочитать историю чатов за ${dayStr}: ${err.message}`);
  }
  const lineRaw = rawDay
    .filter((snap) => snap
      && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(String(snap.ts || ''))
      && lineKeyOfSnapshot(snap) === chatLine.key)
    .sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
  if (!lineRaw.length) {
    const empty = { ok: true, lineKey: chatLine.folder, day: dayStr, fetchedAt, lineData: null };
    cacheLiveResult(cacheKey, stamp, empty);
    return empty;
  }

  const directory = loadOperatorDirectory();
  try {
    seedOperatorDirectoryFromHistory(directory, lineRaw);
  } catch { /* ignore */ }
  const arrivals = loadChatArrivals();
  const operatorOverrides = readJsonFile(path.join(ROOT, 'data', 'chat-operator-overrides.json'), {}) || {};
  const normalized = lineRaw.map((snap) => normalizeLiveChatSnapshot(snap, directory, arrivals));
  const statusOverrides = readChatStatusOverrides();
  const lastIndex = normalized.length - 1;
  const snapsForCalc = normalized.map((snap, index) => (
    index === lastIndex
      ? applyChatStatusOverridesToSnapshot(snap, chatLine.folder, statusOverrides)
      : snap
  ));

  const timingsAll = buildChatTimings(snapsForCalc, {
    secondaryLine: !isPrimary,
    lineFolder: chatLine.folder,
    lineChannels: chatLine.channels,
    arrivals,
    operatorOverrides,
  });
  const handoffsAll = analyzeChatHandoffs(snapsForCalc, { timings: timingsAll });
  const chatTimings = (timingsAll || []).filter((t) => String(t.day || '').slice(0, 10) === dayStr);
  const handoffs = (handoffsAll || []).filter((h) => String(h.day || '').slice(0, 10) === dayStr);
  const operators = collectOperators(snapsForCalc);

  // В ответе полный latest-срез (для детализации/чатов в работе/очереди),
  // у промежуточных снимков дня убираем тяжёлые списки чатов — они нужны только
  // для графика и истории переходов. Полная история остаётся в JSONL.
  const snapshots = snapsForCalc.map((snap, index) => {
    if (index === lastIndex) return snap;
    const rows = (snap.rows || []).map(({ closedChats, chatDetails, ...rest }) => rest);
    return {
      ...snap,
      rows,
      queueChats: undefined,
    };
  });

  const result = {
    ok: true,
    lineKey: chatLine.folder,
    day: dayStr,
    fetchedAt,
    lineData: {
      line: {
        key: chatLine.key,
        name: chatLine.name,
        folder: chatLine.folder,
        channels: chatLine.channels,
      },
      days: [dayStr],
      operators,
      snapshots,
      handoffs,
      chatTimings,
      lastSnapshotTs: snapsForCalc.at(-1)?.ts || null,
      liveSnapshots: snapsForCalc.length,
    },
  };
  cacheLiveResult(cacheKey, stamp, result);
  return result;
}
