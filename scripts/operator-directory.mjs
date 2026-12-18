/**
 * Локальный справочник операторов (UUID → ФИО / отдел / должность).
 *
 * Saby-виджет WidgetOperatorsChats иногда присылает operator_info пустым
 * (например, при частых обновлениях), и тогда имя оператора теряется.
 * Справочник накапливается из удачных ответов API и истории снимков и
 * позволяет сопоставить UUID с человеком на нашей стороне.
 */
import path from 'node:path';
import { DATA_DIR, readJsonFile, writeJsonFile } from './history.mjs';

export const OPERATOR_DIRECTORY_FILE = path.join(DATA_DIR, 'operator-directory.json');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidValue(value) {
  return UUID_RE.test(String(value || '').trim());
}

export function isUsableOperatorName(name, uuid = null) {
  const s = String(name || '').trim();
  if (!s) return false;
  if (uuid && s.toLowerCase() === String(uuid).toLowerCase()) return false;
  if (UUID_RE.test(s)) return false;
  if (/^Оператор\s+[0-9a-f-]{6,}$/i.test(s)) return false;
  if (/^Неизвестный оператор$/i.test(s)) return false;
  return true;
}

export function loadOperatorDirectory() {
  const data = readJsonFile(OPERATOR_DIRECTORY_FILE, null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  return data;
}

export function saveOperatorDirectory(directory) {
  writeJsonFile(OPERATOR_DIRECTORY_FILE, directory);
}

export function fallbackOperatorName(uuid) {
  const id = String(uuid || '').trim();
  return id ? `Оператор ${id.slice(0, 8)}` : 'Неизвестный оператор';
}

export function resolveOperatorName(uuid, rawName, directory) {
  if (isUsableOperatorName(rawName, uuid)) return String(rawName).trim();
  if (uuid && directory?.[uuid]?.name && isUsableOperatorName(directory[uuid].name, uuid)) {
    return String(directory[uuid].name).trim();
  }
  return uuid ? fallbackOperatorName(uuid) : String(rawName || 'Неизвестный оператор').trim();
}

/**
 * Собирает справочник из истории снимков (более поздние данные имеют приоритет).
 * @returns {Record<string, {name: string, dept: string, position: string}>}
 */
export function collectHistoryOperators(snapshots) {
  const out = {};
  for (const snap of snapshots || []) {
    for (const row of snap?.operators || []) {
      const uuid = row?.uuid ? String(row.uuid) : '';
      if (!uuid) continue;
      const cur = out[uuid] || { name: '', dept: '', position: '' };
      if (isUsableOperatorName(row.op || row.name, uuid)) {
        cur.name = String(row.op || row.name).trim();
      }
      if (row.dept) cur.dept = String(row.dept);
      if (row.position) cur.position = String(row.position);
      if (cur.name) out[uuid] = cur;
    }
  }
  return out;
}

/**
 * Добавляет в directory сведения из карты UUID → { name, dept, position }.
 * @param {object} directory
 * @param {Record<string, {name?: string, dept?: string, position?: string}>} infoByUuid
 * @param {{overwriteNames?: boolean}} [options] — перезаписывать ли уже известное имя
 * @returns {boolean} были ли изменения
 */
export function seedOperatorDirectoryFromMap(directory, infoByUuid, { overwriteNames = false } = {}) {
  let changed = false;
  for (const [uuid, info] of Object.entries(infoByUuid || {})) {
    if (!isUuidValue(uuid)) continue;
    const name = String(info?.name || '').trim();
    if (!isUsableOperatorName(name, uuid)) continue;
    const cur = directory[uuid] || { name: '', dept: '', position: '' };
    let touched = false;
    const curNameUsable = isUsableOperatorName(cur.name, uuid);
    if (!curNameUsable || (overwriteNames && cur.name !== name)) {
      cur.name = name;
      touched = true;
    }
    if (!cur.dept && info.dept) { cur.dept = String(info.dept); touched = true; }
    if (!cur.position && info.position) { cur.position = String(info.position); touched = true; }
    if (touched) {
      directory[uuid] = cur;
      changed = true;
    }
  }
  return changed;
}

/**
 * Справочник UUID → ФИО из старого operator_names.json («Чатовые скрипты»).
 * Имена оттуда используются только как запасной вариант, если в directory
 * ещё нет актуального имени для UUID.
 */
export function seedOperatorDirectoryFromNamesFile(directory, file) {
  const map = readJsonFile(file, null);
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
  const info = {};
  for (const [uuid, value] of Object.entries(map)) {
    const name = typeof value === 'string' ? value : value?.name;
    if (isUuidValue(uuid) && isUsableOperatorName(name, uuid)) {
      info[uuid] = { name: String(name).trim() };
    }
  }
  return seedOperatorDirectoryFromMap(directory, info, { overwriteNames: false });
}

/**
 * Справочник UUID → ФИО/отдел/должность из кэша графиков WasabyTimetable
 * (answer contains person[3] = ФИО, meta.Person = UUID, meta.Position).
 */
export function seedOperatorDirectoryFromShiftCache(directory, cache, options = {}) {
  const info = {};
  for (const dept of Object.values(cache?.departments || {})) {
    for (const [uuid, person] of Object.entries(dept?.directory || {})) {
      if (person?.name) {
        info[uuid] = {
          ...(info[uuid] || {}),
          name: person.name,
          dept: person.dept || info[uuid]?.dept || '',
          position: person.position || info[uuid]?.position || '',
        };
      }
    }
  }
  return seedOperatorDirectoryFromMap(directory, info, options);
}

/**
 * Добавляет в directory ФИО операторов из таймлайнов Consultation.EventsList
 * (события взятия/передачи/возврата в очередь). Нужно для операторов, по
 * которым Saby вернул пустой operator_info (в снимках они видны как
 * «Оператор <uuid8>»), — имена восстанавливаются из служебных событий чатов.
 */
export function seedOperatorDirectoryFromChatArrivals(directory, arrivals) {
  const info = {};
  for (const entry of Object.values(arrivals || {})) {
    const events = Array.isArray(entry?.timeline?.events) ? entry.timeline.events : [];
    for (const ev of events) {
      if (!ev) continue;
      let uuid = null;
      let name = '';
      if (ev.type === 'take') {
        uuid = ev.uuid;
        name = ev.name;
      } else if (ev.type === 'reassign') {
        uuid = ev.toUuid;
        name = ev.toName;
      } else if (ev.type === 'queue_return') {
        uuid = ev.uuid;
        name = ev.name;
      } else {
        continue;
      }
      if (!isUuidValue(uuid) || !isUsableOperatorName(name, uuid)) continue;
      if (!info[uuid]?.name) info[uuid] = { name: String(name).trim() };
    }
  }
  return seedOperatorDirectoryFromMap(directory, info, { overwriteNames: false });
}

/**
 * Добавляет в directory недостающие/более свежие имена из истории.
 * @returns {boolean} были ли изменения
 */
export function seedOperatorDirectoryFromHistory(directory, snapshots) {
  const fromHistory = collectHistoryOperators(snapshots);
  let changed = false;
  for (const [uuid, info] of Object.entries(fromHistory)) {
    const cur = directory[uuid] || { name: '', dept: '', position: '' };
    let touched = false;
    if (!isUsableOperatorName(cur.name, uuid) && isUsableOperatorName(info.name, uuid)) {
      cur.name = info.name;
      touched = true;
    }
    if (!cur.dept && info.dept) { cur.dept = info.dept; touched = true; }
    if (!cur.position && info.position) { cur.position = info.position; touched = true; }
    if (touched && cur.name) {
      directory[uuid] = cur;
      changed = true;
    }
  }
  return changed;
}
