/**
 * Проверка рабочих графиков операторов для фонового мониторинга чатов.
 *
 * Saby-виджет WidgetOperatorsChats показывает всех, кто работал за период
 * (вчера..сегодня): сотрудник мог завершить смену час назад, но его
 * closed_cnt всё ещё остаётся в виджете. Поэтому перед записью среза сверяем
 * график из WasabyTimetable (как в sbor.py): сотрудник вне смены / на больничном /
 * в отпуске / выходной — не попадает в мониторинг.
 *
 * Графики запрашиваются одним запросом WasabyTimetable по корню
 * «Электронный документооборот» (Expansion=true, горизонт «вчера..завтра»)
 * и кэшируются на день в data/shifts-cache/<day>.json (в .gitignore).
 * Если графика нет или он не загрузился — мягкий режим: сотрудник остаётся
 * в мониторинге (аналогично is_shift_active_now в sbor.py).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, pad2, readJsonFile, writeJsonFile } from './history.mjs';
import {
  SABY_ROOT_DEPT_ID, extractPersonDirectoryFromTimetable, fetchSabyTimetable,
} from './saby-client.mjs';

export const SHIFTS_CACHE_DIR = path.join(DATA_DIR, 'shifts-cache');
const SHIFT_ROOT_KEY = 'root';

function shiftDayBefore(day) {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function cacheFile(day) {
  return path.join(SHIFTS_CACHE_DIR, `${day}.json`);
}

export function loadShiftCache(day) {
  const data = readJsonFile(cacheFile(day), null);
  if (data && data.departments && typeof data.departments === 'object') return data;
  return { day, departments: {} };
}

export function saveShiftCache(cache) {
  if (!cache?.day) return;
  fs.mkdirSync(SHIFTS_CACHE_DIR, { recursive: true });
  writeJsonFile(cacheFile(cache.day), cache);
}

/** Строка времени МСК "YYYY-MM-DD HH:MM:SS" для сравнения с DTStart/DTEnd. */
export function mskStamp(date = new Date()) {
  const ms = date.getTime() + 3 * 60 * 60 * 1000;
  const d = new Date(ms);
  const day = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  return {
    day,
    stamp: `${day} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`,
  };
}

function normalizeDt(value) {
  if (value == null) return '';
  return String(value).trim().slice(0, 19).replace('T', ' ');
}

function sliceDate(value) {
  const s = normalizeDt(value);
  return s.slice(0, 10);
}

/**
 * Извлекает из ответа WasabyTimetable сведения о сменах/отсутствиях по людям.
 * @returns {Record<string, {shifts: Array, vacations: Array, holidays: string[], workDays: string[]}>}
 */
export function extractShiftInfoFromTimetable(data) {
  const items = Array.isArray(data?.result?.d) ? data.result.d : [];
  const persons = {};
  for (const person of items) {
    if (!Array.isArray(person)) continue;
    if (typeof person[1] === 'string' && person[1].includes('СтруктураПредприятия')) continue;
    const meta = person[4] && typeof person[4] === 'object' ? person[4] : null;
    const uuid = meta?.Person ? String(meta.Person) : '';
    if (!uuid) continue;
    const events = Array.isArray(person[15]?.d) ? person[15].d : [];
    const info = { shifts: [], vacations: [], holidays: [], workDays: [] };
    for (const ev of events) {
      if (!Array.isArray(ev) || ev.length < 25) continue;
      const type = String(ev[23] || '');
      if (!type) continue;
      const startDt = normalizeDt(ev[14]);
      const endDt = normalizeDt(ev[15]);
      const startDate = ev[16] != null ? String(ev[16]).slice(0, 10) : sliceDate(startDt);
      const endDate = ev[17] != null ? String(ev[17]).slice(0, 10) : sliceDate(endDt);

      if (type.startsWith('evShift')) {
        if (startDt && endDt) info.shifts.push({ start: startDt, end: endDt });
      } else if (
        type.startsWith('evVacation') || type.startsWith('evPVS') || type.startsWith('evAllowance')
      ) {
        if (startDate && endDate) {
          info.vacations.push({
            start: startDt || startDate,
            end: endDt || `${endDate} 23:59:59`,
            startDate,
            endDate,
          });
        }
      } else if (type.startsWith('evHoliday')) {
        if (startDate) info.holidays.push(startDate);
      } else if (type.startsWith('evWorkDay')) {
        if (startDate) info.workDays.push(startDate);
      }
    }
    persons[uuid] = info;
  }
  return persons;
}

/**
 * Активна ли смена сотрудника в момент now (МСК).
 * Мягкий режим: если info нет — считаем активным (true).
 */
export function isShiftActive(info, now = new Date()) {
  if (!info) return true;
  const { day: today, stamp: nowStamp } = mskStamp(now);

  const isVacation = (info.vacations || []).some((v) => {
    if (v.start && v.end && v.start.length >= 16 && v.end.length >= 16) {
      if (v.start <= nowStamp && nowStamp <= v.end) return true;
    }
    if (v.startDate && v.endDate) return v.startDate <= today && today <= v.endDate;
    return false;
  });
  if (isVacation) return false;

  const shifts = info.shifts || [];
  const current = shifts.find((s) => s.start <= nowStamp && nowStamp <= s.end);
  if (current) return true;

  // Есть смена, пересекающая сегодняшний день, но сейчас мы вне её интервала
  const todayShift = shifts.find(
    (s) => s.start.slice(0, 10) <= today && today <= s.end.slice(0, 10),
  );
  if (todayShift) return false;

  if ((info.holidays || []).includes(today)) return false;
  if ((info.workDays || []).includes(today)) return true;
  return true;
}

/**
 * Загружает графики всех сотрудников за нужный день (кэш на день).
 * Один запрос по корню оргструктуры с Expansion=true отдаёт все подразделения
 * и события смен/отсутствий (те же данные, что использует синк отсутствий).
 */
export async function ensureShifts({
  day,
  cookies,
  cache = null,
  onWarning = null,
}) {
  const store = cache || loadShiftCache(day);
  const cachedRoot = store.departments[SHIFT_ROOT_KEY];
  // directory появился позже persons: старый кэш без него перезапрашиваем один раз,
  // чтобы получить ФИО/отдел/должность сотрудников по UUID.
  if (cachedRoot?.persons && cachedRoot?.directory) return store;

  try {
    const startDate = shiftDayBefore(day);
    const data = await fetchSabyTimetable({
      parentId: SABY_ROOT_DEPT_ID,
      visibleRoot: SABY_ROOT_DEPT_ID,
      startDate,
      days: 3,
      expansion: true,
      cookies,
    });
    store.departments[SHIFT_ROOT_KEY] = {
      fetchedAt: new Date().toISOString(),
      persons: extractShiftInfoFromTimetable(data),
      directory: extractPersonDirectoryFromTimetable(data),
    };
    store.day = day;
    saveShiftCache(store);
  } catch (err) {
    const message = `графики смен: ${String(err?.message || err).replace(/\s+/g, ' ').slice(0, 180)}`;
    if (onWarning) onWarning(message);
  }
  return store;
}

/** Ищет info сотрудника в кэше по всем подразделениям. */
export function findShiftInfo(cache, personUuid) {
  if (!cache || !personUuid) return null;
  for (const dept of Object.values(cache.departments || {})) {
    const info = dept?.persons?.[personUuid];
    if (info) return info;
  }
  return null;
}
