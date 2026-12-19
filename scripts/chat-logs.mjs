/**
 * Логи чатов: ошибки загрузки истории консультаций из Saby (Consultation.EventsList),
 * в том числе удалённые/недоступные чаты. Пишутся в data/chat-logs.jsonl и
 * показываются в отдельной вкладке «Логи чатов» раздела «Логи API».
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './history.mjs';

export const CHAT_LOG_FILE = path.join(DATA_DIR, 'chat-logs.jsonl');
const CHAT_LOG_LIMIT = 1000;
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

/** Помечает удалённый/недоступный чат или прочую ошибку загрузки истории. */
export function classifyChatError(message) {
  const text = String(message || '');
  if (/удал[её]н|неправильн\w*\s+ссылк|not\s*found|does\s*not\s*exist|404/i.test(text)) {
    return 'deleted';
  }
  return 'error';
}

function mskDay(iso) {
  const ms = Date.parse(String(iso || ''));
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + MSK_OFFSET_MS).toISOString().slice(0, 10);
}

function readLines() {
  try {
    return fs.readFileSync(CHAT_LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function readChatLogs(limit = 500) {
  return readLines()
    .slice(-limit)
    .map(parseLine)
    .filter(Boolean)
    .reverse();
}

/**
 * Добавляет запись в лог чатов. Повторные ошибки по тому же чату с тем же
 * текстом в течение дня не плодят строки: у существующей записи увеличивается
 * счётчик попыток и обновляется время последней попытки.
 */
export function appendChatLog(entry) {
  try {
    const item = {
      ts: new Date().toISOString(),
      ...entry,
    };
    if (!item.kind) item.kind = classifyChatError(item.message);
    const lines = readLines();
    const day = mskDay(item.ts);
    const keyOf = (rec) => `${rec?.uuid || rec?.chatId || ''}|${rec?.kind || ''}|${rec?.message || ''}`;
    const key = keyOf(item);
    let merged = false;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const prev = parseLine(lines[i]);
      if (!prev) continue;
      if (mskDay(prev.ts) !== day) break;
      if (keyOf(prev) !== key) continue;
      const next = {
        ...prev,
        ...item,
        ts: prev.ts,
        lastAttemptAt: item.ts,
        attempts: (Number(prev.attempts) || 1) + 1,
      };
      lines[i] = JSON.stringify(next);
      merged = true;
      break;
    }
    if (!merged) {
      lines.push(JSON.stringify({ ...item, attempts: Number(item.attempts) || 1 }));
    }
    fs.mkdirSync(path.dirname(CHAT_LOG_FILE), { recursive: true });
    const trimmed = lines.length > CHAT_LOG_LIMIT + 200
      ? lines.slice(-CHAT_LOG_LIMIT)
      : lines;
    fs.writeFileSync(CHAT_LOG_FILE, `${trimmed.join('\n')}\n`, 'utf8');
  } catch {
    // ошибка записи лога не должна ломать синхронизацию/анализ
  }
}
