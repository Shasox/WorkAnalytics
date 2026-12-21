/**
 * Хранилище истории периодов и реестра сотрудников внутри WorkAnalytics.
 *
 * История — это набор иммутабельных снимков (snapshots) в data/history/:
 *   data/history/violations/<YYYY-MM>/<source>_<timestamp>.json
 *   data/history/employees/employees_<timestamp>.json
 *
 * Каждый новый снимок добавляется только если данные изменились (сравнение по
 * contentHash). Старые снимки не перезаписываются — так сохраняется историчность.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const HISTORY_DIR = path.join(DATA_DIR, 'history');
export const VIOLATIONS_HISTORY_DIR = path.join(HISTORY_DIR, 'violations');
export const EMPLOYEES_HISTORY_DIR = path.join(HISTORY_DIR, 'employees');
export const CHATS_HISTORY_DIR = path.join(HISTORY_DIR, 'chats');
export const SABY_STATE_FILE = path.join(DATA_DIR, 'saby-sync-state.json');
export const CHATS_STATE_FILE = path.join(DATA_DIR, 'chats-sync-state.json');

export const pad2 = (n) => String(n).padStart(2, '0');

export function periodKey(year, month) {
  return `${year}-${pad2(month)}`;
}

export function parsePeriodKey(key) {
  const [year, month] = String(key).split('-').map(Number);
  return { year, month };
}

export function readJsonFile(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

export function writeJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

export function contentHash(value) {
  return crypto.createHash('sha1').update(JSON.stringify(value)).digest('hex');
}

function stampForFilename(iso) {
  return String(iso || new Date().toISOString()).replace(/[^0-9A-Za-z]/g, '');
}

function uniqueFile(dir, baseName) {
  let candidate = path.join(dir, `${baseName}.json`);
  let i = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${baseName}_${i}.json`);
    i += 1;
  }
  return candidate;
}

/* ------------------------------------------------------------------ */
/*  Снимки периодов нарушений                                          */
/* ------------------------------------------------------------------ */

function readSnapshotDir(dir) {
  if (!fs.existsSync(dir)) return [];
  const snapshots = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    const data = readJsonFile(full);
    if (!data || !data.key) continue;
    snapshots.push({ ...data, file: name, _mtime: fs.statSync(full).mtimeMs });
  }
  snapshots.sort((a, b) => {
    const byDate = String(a.capturedAt || '').localeCompare(String(b.capturedAt || ''));
    return byDate || a._mtime - b._mtime;
  });
  return snapshots;
}

/**
 * Сохраняет снимок периода в историю.
 * Если последний снимок периода содержит те же данные — новый файл не создаётся.
 * @returns {{file: string, added: boolean, contentHash: string}}
 */
export function saveViolationSnapshot(snapshot) {
  const key = snapshot.key || periodKey(snapshot.year, snapshot.month);
  const hash = contentHash({
    totalEvents: snapshot.totalEvents,
    byCategory: snapshot.byCategory,
    deptStats: snapshot.deptStats,
    events: snapshot.events,
  });
  const dir = path.join(VIOLATIONS_HISTORY_DIR, key);
  const existing = readSnapshotDir(dir);
  const source = snapshot.source || 'report';
  const sourceFile = snapshot.sourceFile || null;
  // Сравниваем только с последним снимком того же происхождения: у периода может
  // быть несколько разных исходных отчётов (например, несколько выгрузок за месяц),
  // и импорт старого отчёта не должен плодить дубли из-за более свежего соседа.
  const sameOrigin = existing.filter(
    (s) => (s.source || 'report') === source && (s.sourceFile || null) === sourceFile,
  );
  const latest = sameOrigin.at(-1);
  if (latest && latest.contentHash === hash) {
    return { file: latest.file, added: false, contentHash: hash };
  }

  const stamp = stampForFilename(snapshot.capturedAt || new Date().toISOString());
  const file = uniqueFile(dir, `${source}_${stamp}`);
  const payload = {
    key,
    year: snapshot.year,
    month: snapshot.month,
    source,
    sourceFile: snapshot.sourceFile || null,
    timestamp: snapshot.timestamp || null,
    capturedAt: snapshot.capturedAt || new Date().toISOString(),
    totalEvents: snapshot.totalEvents,
    byCategory: snapshot.byCategory,
    deptStats: snapshot.deptStats || [],
    events: snapshot.events || [],
    contentHash: hash,
  };
  writeJsonFile(file, payload);
  return { file: path.basename(file), added: true, contentHash: hash };
}

/**
 * Читает всю историю периодов.
 * @returns {Map<string, Array<object>>} key -> снимки, отсортированные по capturedAt (старые сначала)
 */
export function loadViolationHistory() {
  const map = new Map();
  if (!fs.existsSync(VIOLATIONS_HISTORY_DIR)) return map;
  for (const entry of fs.readdirSync(VIOLATIONS_HISTORY_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const key = entry.name;
    const snapshots = readSnapshotDir(path.join(VIOLATIONS_HISTORY_DIR, key));
    if (snapshots.length) map.set(key, snapshots);
  }
  return map;
}

/* ------------------------------------------------------------------ */
/*  Снимки реестра сотрудников                                         */
/* ------------------------------------------------------------------ */

/**
 * @returns {{file: string, added: boolean, contentHash: string}}
 */
export function saveEmployeesSnapshot(org) {
  const hash = contentHash({ total: org.total, groups: org.groups });
  const existing = [];
  if (fs.existsSync(EMPLOYEES_HISTORY_DIR)) {
    for (const name of fs.readdirSync(EMPLOYEES_HISTORY_DIR)) {
      if (!name.endsWith('.json')) continue;
      const data = readJsonFile(path.join(EMPLOYEES_HISTORY_DIR, name));
      if (data && Array.isArray(data.groups)) {
        existing.push({ ...data, file: name });
      }
    }
  }
  existing.sort((a, b) => String(a.syncedAt || '').localeCompare(String(b.syncedAt || '')));
  const latest = existing.at(-1);
  if (latest && latest.contentHash === hash) {
    return { file: latest.file, added: false, contentHash: hash };
  }
  const file = uniqueFile(EMPLOYEES_HISTORY_DIR, `employees_${stampForFilename(org.syncedAt)}`);
  writeJsonFile(file, { ...org, contentHash: hash });
  return { file: path.basename(file), added: true, contentHash: hash };
}

export function loadEmployeesHistory() {
  if (!fs.existsSync(EMPLOYEES_HISTORY_DIR)) return [];
  const list = [];
  for (const name of fs.readdirSync(EMPLOYEES_HISTORY_DIR)) {
    if (!name.endsWith('.json')) continue;
    const data = readJsonFile(path.join(EMPLOYEES_HISTORY_DIR, name));
    if (data && Array.isArray(data.groups)) list.push({ ...data, file: name });
  }
  list.sort((a, b) => String(a.syncedAt || '').localeCompare(String(b.syncedAt || '')));
  return list;
}

export function loadLatestEmployeesSnapshot() {
  return loadEmployeesHistory().at(-1) || null;
}

/* ------------------------------------------------------------------ */
/*  История чатов и операторов (append-only JSONL по дням)             */
/* ------------------------------------------------------------------ */

function chatDayFromSnapshot(snapshot) {
  const day = String(snapshot.day || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  return new Date().toISOString().slice(0, 10);
}

/**
 * Добавляет снимок чатов в дневной append-only файл.
 * Старые строки не изменяются; каждый опрос добавляет одну JSON-строку.
 * @returns {{file: string, added: boolean}}
 */
export function appendChatSnapshot(snapshot) {
  const day = chatDayFromSnapshot(snapshot);
  fs.mkdirSync(CHATS_HISTORY_DIR, { recursive: true });
  const file = path.join(CHATS_HISTORY_DIR, `${day}.jsonl`);
  const record = { ...snapshot, day };
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  return { file: path.basename(file), added: true };
}

const JSONL_READ_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Построчно читает JSONL-файл кусками (без readFileSync целиком): дневные файлы
 * чатов могут превышать лимит длины строки V8 (~512 МБ), из-за чего
 * readFileSync(..., 'utf8') падал с ERR_STRING_TOO_LONG и файл молча
 * пропускался. Буфер фиксированного размера позволяет читать файлы любого
 * размера; строка (один снимок) остаётся заведомо меньше лимита.
 */
function forEachJsonlLine(file, onLine) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return;
  }
  let chunk = null;
  try {
    chunk = Buffer.allocUnsafe(JSONL_READ_CHUNK_BYTES);
    let rest = null;
    for (;;) {
      const bytes = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytes <= 0) break;
      const part = chunk.subarray(0, bytes);
      const data = rest && rest.length ? Buffer.concat([rest, part]) : part;
      let start = 0;
      for (;;) {
        const nl = data.indexOf(0x0a, start);
        if (nl < 0) break;
        let end = nl;
        if (end > start && data[end - 1] === 0x0d) end -= 1;
        if (end > start) onLine(data.toString('utf8', start, end));
        start = nl + 1;
      }
      rest = start < data.length ? Buffer.from(data.subarray(start)) : null;
    }
    if (rest && rest.length) {
      let end = rest.length;
      if (rest[end - 1] === 0x0d) end -= 1;
      if (end > 0) onLine(rest.toString('utf8', 0, end));
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch { /* ignore */ }
  }
}

function readChatSnapshotsFromFile(file, onSnapshot) {
  forEachJsonlLine(file, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const data = JSON.parse(trimmed);
      if (data && data.day && Array.isArray(data.operators)) onSnapshot(data);
    } catch {
      // повреждённая строка — пропускаем, остальные снимки остаются доступны
    }
  });
}

/**
 * Читает все снимки чатов из истории (старые сначала).
 * @returns {Array<object>}
 */
export function loadChatHistory() {
  if (!fs.existsSync(CHATS_HISTORY_DIR)) return [];
  const snapshots = [];
  const files = fs.readdirSync(CHATS_HISTORY_DIR)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
  for (const name of files) {
    readChatSnapshotsFromFile(path.join(CHATS_HISTORY_DIR, name), (data) => snapshots.push(data));
  }
  snapshots.sort((a, b) => String(a.iso || a.ts || '').localeCompare(String(b.iso || b.ts || '')));
  return snapshots;
}

/**
 * Читает снимки чатов только за указанные дни (файлы <day>.jsonl).
 * Нужно для точечной сборки текущего дня без перечитывания всей истории.
 * @param {string[]} days
 * @returns {Array<object>}
 */
export function loadChatHistoryForDays(days = []) {
  if (!fs.existsSync(CHATS_HISTORY_DIR)) return [];
  const wanted = new Set(
    (Array.isArray(days) ? days : [days])
      .map((d) => String(d || '').slice(0, 10))
      .filter(Boolean),
  );
  const snapshots = [];
  const files = fs.readdirSync(CHATS_HISTORY_DIR)
    .filter((name) => name.endsWith('.jsonl'))
    .filter((name) => !wanted.size || wanted.has(name.replace(/\.jsonl$/i, '')))
    .sort();
  for (const name of files) {
    readChatSnapshotsFromFile(path.join(CHATS_HISTORY_DIR, name), (data) => snapshots.push(data));
  }
  snapshots.sort((a, b) => String(a.iso || a.ts || '').localeCompare(String(b.iso || b.ts || '')));
  return snapshots;
}

export function loadLastChatSnapshot() {
  const all = loadChatHistory();
  return all.at(-1) || null;
}

/* ------------------------------------------------------------------ */
/*  Состояние синхронизации с Saby                                     */
/* ------------------------------------------------------------------ */

export function readChatsState() {
  return readJsonFile(CHATS_STATE_FILE, null);
}

export function writeChatsState(state) {
  writeJsonFile(CHATS_STATE_FILE, state);
}

export function readSabyState() {
  return readJsonFile(SABY_STATE_FILE, null);
}

export function writeSabyState(state) {
  writeJsonFile(SABY_STATE_FILE, state);
}
