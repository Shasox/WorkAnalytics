/**
 * Анализ нарушений рабочего графика по данным Saby
 * (Местоположение.GetPersonDetailedActivityOnline).
 *
 * Логика и допуски повторяют скрипт «Нарушения/all.py»:
 *   - опоздание на смену: начало активности позже плана более чем на 5 мин;
 *   - ранний уход: окончание активности раньше плана более чем на 5 мин;
 *   - обед: дольше 61 мин или не найден (если по графику обед предусмотрен);
 *   - длительные паузы: разрыв «Отключен → Подключен» дольше 11 мин;
 *   - отклонения больше 50 мин помечаются «Проверить рабочее время».
 *
 * Результат по каждому дню сохраняется в
 * data/history/schedule-violations/<YYYY-MM-DD>.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR, HISTORY_DIR, loadLatestEmployeesSnapshot, pad2, readJsonFile, writeJsonFile,
} from './history.mjs';
import { loadSabyCookies } from './saby-client.mjs';

export const SCHEDULE_VIOLATIONS_DIR = path.join(HISTORY_DIR, 'schedule-violations');
export const SCHEDULE_THRESHOLDS = {
  lateStartMin: 5,
  earlyEndMin: 5,
  pauseMin: 11,
  lunchMin: 61,
  checkDeviationMin: 50,
};
const SABY_ACTIVITY_URL = 'https://online.saby.ru/service/?x_version=26.2241-242.5';
const MAX_PAUSE_SECONDS = 4 * 60 * 60; // как в all.py: разрывы >= 4 ч не считаем паузой
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function mskNowParts(now = new Date()) {
  const d = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  return {
    date: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60,
  };
}

export function recentMskDates(days, now = new Date()) {
  const today = mskNowParts(now).date;
  const base = Date.parse(`${today}T00:00:00Z`);
  const out = [];
  const count = Math.max(1, Number(days) || 1);
  for (let i = count - 1; i >= 0; i -= 1) {
    out.push(new Date(base - i * 86400000).toISOString().slice(0, 10));
  }
  return out;
}

function dayDiff(fromDate, baseDate) {
  const a = Date.parse(`${fromDate}T00:00:00Z`);
  const b = Date.parse(`${baseDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((a - b) / 86400000);
}

function parseStamp(value) {
  if (value == null) return null;
  const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  return {
    date: `${m[1]}-${m[2]}-${m[3]}`,
    minutes: Number(m[4]) * 60 + Number(m[5]) + (Number(m[6]) || 0) / 60,
  };
}

/** Относительные минуты от полуночи базовой даты (для ночных смен может быть > 1440). */
function relMinutes(value, baseDate) {
  const p = parseStamp(value);
  if (!p) return null;
  return dayDiff(p.date, baseDate) * 1440 + p.minutes;
}

function toInt(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

export function fmtScheduleMinutes(min) {
  if (min == null || !Number.isFinite(Number(min))) return '—';
  const total = Math.round(Number(min));
  const normalized = ((total % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(normalized / 60))}:${pad2(normalized % 60)}`;
}

function recordToObject(rec) {
  if (!rec || !Array.isArray(rec.s)) return null;
  const out = {};
  rec.s.forEach((col, i) => { out[col?.n] = rec.d?.[i]; });
  return out;
}

function buildActivityPayload(personId, date) {
  return {
    jsonrpc: '2.0',
    protocol: 7,
    method: 'Местоположение.GetPersonDetailedActivityOnline',
    params: {
      Person: Number(personId),
      Date: date,
      Options: {
        EventSources: [],
        WithPhotos: false,
        WithGeoLocations: false,
        EventsPriority: 1,
        ActivityInfo: true,
        Schedule: true,
        ScheduleInfo: false,
        TimeZone: true,
        Deviation: false,
        WorkTime: false,
        DayInfo: false,
        OffsetUTC: null,
        WithPersonSales: true,
        WithEmployeeWorkplace: true,
        MergeMarkerWithActivity: true,
        WithNowMark: true,
        GetCallsCount: true,
      },
    },
    id: 1,
  };
}

export async function fetchPersonActivity({
  personId, date, cookies = null, attempts = 3, timeoutMs = 30000,
}) {
  if (!cookies) cookies = loadSabyCookies();
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  const headers = {
    accept: 'application/json, text/javascript, */*; q=0.01',
    'accept-language': 'ru-RU;q=0.8,en-US;q=0.5,en;q=0.3',
    'content-type': 'application/json; charset=UTF-8',
    origin: 'https://online.saby.ru',
    referer: 'https://online.saby.ru/page/dialogs',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    cookie: cookieHeader,
    'x-adaptive': 'false',
    'x-requested-with': 'XMLHttpRequest',
    'x-calledmethod': 'Mestopolojenie.GetPersonDetailedActivityOnline',
    'x-originalmethodname': '0JzQtdGB0YLQvtC/0L7Qu9C+0LbQtdC90LjQtS5HZXRQZXJzb25EZXRhaWxlZEFjdGl2aXR5T25saW5l',
    'x-saby-appid': 'd7b1d6a5-e59d-4b03-b823-726fbdc35d09',
    'x-saby-appversion': '26.2241',
    'x-saby-cfgid': '2725babf-70e1-4f04-8e78-1b4272de7b21',
    'x-lastmodification': `${date}T074933.535763+03`,
  };
  const body = JSON.stringify(buildActivityPayload(personId, date));
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(SABY_ACTIVITY_URL, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`Saby HTTP ${res.status}: ${text.slice(0, 160).replace(/\s+/g, ' ')}`);
        if (res.status >= 400 && res.status < 500 && res.status !== 429) err.fatal = true;
        throw err;
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`Saby вернул не JSON: ${text.slice(0, 120).replace(/\s+/g, ' ')}`);
      }
      if (data?.error) {
        throw Object.assign(
          new Error(`Saby error: ${data.error.message || JSON.stringify(data.error).slice(0, 160)}`),
          { fatal: true },
        );
      }
      if (!data || !data.result || typeof data.result !== 'object') {
        throw new Error('Saby вернул ответ без result');
      }
      return data;
    } catch (err) {
      lastError = err;
      if (err?.fatal || attempt === attempts) break;
      await sleep(attempt === 1 ? 800 : 2200);
    }
  }
  throw lastError || new Error('Не удалось запросить активность сотрудника');
}

function extractRawEvents(data) {
  const raw = Array.isArray(data?.result?.d) ? data.result.d : [];
  const schema = Array.isArray(data?.result?.s) ? data.result.s.map((c) => c?.n) : [];
  const events = [];
  raw.forEach((row, index) => {
    if (!Array.isArray(row)) return;
    const obj = {};
    schema.forEach((name, i) => { obj[name] = row[i]; });
    const source = Number(obj.EventSource);
    if (!Number.isFinite(source)) return;
    const meta = obj.Meta && typeof obj.Meta === 'object' ? obj.Meta : {};
    events.push({
      index,
      start: obj.DTStart ? String(obj.DTStart) : null,
      end: obj.DTEnd ? String(obj.DTEnd) : null,
      source,
      meta,
      name: meta.Name != null ? String(meta.Name) : '',
      description: meta.Description != null ? String(meta.Description) : '',
      real: meta.RealDTEvent ? String(meta.RealDTEvent) : null,
    });
  });
  return events;
}

function lunchMarkerIntervals(events, date) {
  const intervals = [];
  const starts = [];
  const ends = [];
  for (const ev of events) {
    if (ev.source !== 1007) continue;
    if (!/обед/i.test(ev.name)) continue;
    const s = ev.start ? relMinutes(ev.start, date) : null;
    const e = ev.end ? relMinutes(ev.end, date) : null;
    if (s != null && e != null) {
      if (e > s && e - s < 360) intervals.push([s, e]);
    } else if (s != null) {
      starts.push(s);
    } else if (e != null) {
      ends.push(e);
    }
  }
  starts.sort((a, b) => a - b);
  ends.sort((a, b) => a - b);
  for (const s of starts) {
    const e = ends.find((v) => v > s && v - s < 360);
    if (e != null) intervals.push([s, e]);
  }
  intervals.sort((a, b) => a[0] - b[0]);
  return intervals;
}

function extractQueuePauses(events, lunchIntervals, date) {
  const queueEvents = [];
  for (const ev of events) {
    if (ev.source !== 7) continue;
    if (ev.description !== 'Подключен' && ev.description !== 'Отключен') continue;
    const time = relMinutes(ev.real || (ev.description === 'Отключен' ? (ev.end || ev.start) : (ev.start || ev.end)), date);
    if (time == null) continue;
    queueEvents.push({ time, event: ev });
  }
  queueEvents.sort((a, b) => a.time - b.time || a.event.index - b.event.index);

  const pauses = [];
  let open = null;
  const isLunchPause = (start, end) => {
    for (const [ls, le] of lunchIntervals) {
      if (start < le && end > ls) return true;
    }
    // как в all.py: маркер обеда (1007) рядом с отключением/подключением
    for (const ev of events) {
      if (ev.source !== 1007 || !/обед/i.test(ev.name)) continue;
      const t1 = ev.start ? relMinutes(ev.start, date) : null;
      const t2 = ev.end ? relMinutes(ev.end, date) : null;
      for (const t of [t1, t2]) {
        if (t == null) continue;
        if (Math.abs(t - start) <= 15 || Math.abs(t - end) <= 15) return true;
      }
    }
    return false;
  };

  for (const item of queueEvents) {
    const desc = item.event.description;
    if (desc === 'Отключен') {
      if (!open) open = { start: item.time, eventIndex: item.event.index };
    } else if (desc === 'Подключен') {
      if (!open) continue;
      const start = open.start;
      const end = item.time;
      open = null;
      if (!(end > start)) continue;
      const seconds = Math.round((end - start) * 60);
      if (seconds <= 0 || seconds >= MAX_PAUSE_SECONDS) continue;
      pauses.push({
        start,
        end,
        seconds,
        minutes: Math.floor(seconds / 60),
        isLunch: isLunchPause(start, end),
      });
    }
  }
  return pauses;
}

/**
 * Разбирает ответ API активности по одному сотруднику за день.
 * @returns {object} нормализованный результат без ФИО/отдела (их добавляет сборщик)
 */
export function analyzeActivity(data, { date, now = new Date() } = {}) {
  const result = data?.result || {};
  const r = result.r && Array.isArray(result.r.s) ? result.r : null;
  let schedule = null;
  let info = null;
  let personUuid = null;
  if (r) {
    const byName = {};
    r.s.forEach((col, i) => { byName[col?.n] = r.d?.[i]; });
    schedule = recordToObject(byName.Schedule);
    info = recordToObject(byName.ActivityInfo);
    personUuid = byName.PersonUUID ? String(byName.PersonUUID) : null;
  }
  const events = extractRawEvents(data);
  const scheduleWorkday = Boolean(schedule?.РабочийДень);
  const planStart = toInt(
    info?.НачалоРаботыМинуты
    ?? info?.НачалоРаботы2Минуты
    ?? (scheduleWorkday ? schedule?.НачалоРаботыМинуты : null),
  );
  const planEnd = toInt(
    info?.ОкончаниеРаботыМинуты
    ?? info?.ОкончаниеРаботы2Минуты
    ?? (scheduleWorkday ? schedule?.ОкончаниеРаботыМинуты : null),
  );
  const scheduleName = schedule?.ГрафикРабочегоВремениНазвание
    ? String(schedule.ГрафикРабочегоВремениНазвание)
    : '';
  const plannedLunchMin = toInt(info?.ВремяОбедаМинуты ?? schedule?.ВремяОбедаМинуты) || 0;

  // Фактические границы рабочего дня: в ActivityInfo это «Начало»/«Конец»
  // (в минутах от полуночи даты, для ночных смен могут быть > 1440).
  let factStart = toInt(info?.Начало ?? info?.ПерваяАктивность);
  let factEnd = toInt(info?.Конец ?? info?.ПоследняяАктивность);
  if (factStart == null || factEnd == null) {
    const candidatesStart = [];
    const candidatesEnd = [];
    for (const ev of events) {
      if (ev.source === 6 || ev.source === 7) {
        const s = relMinutes(ev.start || ev.real, date);
        const e = relMinutes(ev.end || (ev.description === 'Отключен' ? ev.real : null), date);
        if (s != null) candidatesStart.push(s);
        if (e != null) candidatesEnd.push(e);
      }
    }
    if (factStart == null && candidatesStart.length) factStart = Math.floor(Math.min(...candidatesStart));
    if (factEnd == null && candidatesEnd.length) factEnd = Math.ceil(Math.max(...candidatesEnd));
  }

  // Если по графику день нерабочий и плановых границ нет — не анализируем
  // (как «Выходной» в скрипте all.py), даже если сотрудник заходил в систему.
  if (!scheduleWorkday && planStart == null && planEnd == null) {
    return {
      status: 'nonworkday',
      workday: false,
      personUuid,
      scheduleName,
      planStart: null,
      planEnd: null,
      factStart: null,
      factEnd: null,
      lunch: null,
      pauses: [],
      violations: [],
    };
  }

  const nowParts = mskNowParts(now);
  const nowRel = dayDiff(nowParts.date, date) * 1440 + nowParts.minutes;
  const dayElapsed = date < nowParts.date || (planEnd != null && nowRel >= planEnd);
  const finished = Boolean(info?.РабочийДеньЗакончен) || dayElapsed;
  const hasActivity = factStart != null || factEnd != null;

  if (!hasActivity) {
    return {
      status: 'workday',
      workday: scheduleWorkday,
      personUuid,
      scheduleName,
      planStart,
      planEnd,
      factStart: null,
      factEnd: null,
      finished,
      dayElapsed,
      lunch: null,
      pauses: [],
      violations: [],
    };
  }

  const violations = [];
  const pushViolation = (type, severity, title, text, extra = {}) => {
    violations.push({
      key: type,
      type,
      severity,
      title,
      text,
      ...extra,
    });
  };
  const { lateStartMin, earlyEndMin, pauseMin, lunchMin, checkDeviationMin } = SCHEDULE_THRESHOLDS;

  /* ---------- Опоздание / раннее начало ---------- */
  if (planStart != null && factStart != null) {
    const diffStart = Math.round(factStart - planStart);
    if (diffStart > lateStartMin) {
      const severity = diffStart > checkDeviationMin ? 'check' : 'violation';
      pushViolation(
        'late_start',
        severity,
        'Опоздание на смену',
        `На ${diffStart} мин позже`,
        {
          minutes: diffStart,
          time: fmtScheduleMinutes(factStart),
          planTime: fmtScheduleMinutes(planStart),
        },
      );
    } else if (diffStart < -checkDeviationMin) {
      const minutes = -diffStart;
      pushViolation(
        'early_start',
        'check',
        'Раннее начало',
        `На ${minutes} мин раньше · проверить рабочее время`,
        {
          minutes,
          time: fmtScheduleMinutes(factStart),
          planTime: fmtScheduleMinutes(planStart),
        },
      );
    }
  }

  /* ---------- Ранний уход / позднее окончание ---------- */
  if (planEnd != null && factEnd != null && finished) {
    const diffEnd = Math.round(planEnd - factEnd);
    if (diffEnd > earlyEndMin) {
      const severity = diffEnd > checkDeviationMin ? 'check' : 'violation';
      pushViolation(
        'early_end',
        severity,
        'Ранний уход',
        `На ${diffEnd} мин раньше`,
        {
          minutes: diffEnd,
          time: fmtScheduleMinutes(factEnd),
          planTime: fmtScheduleMinutes(planEnd),
        },
      );
    } else if (diffEnd < -checkDeviationMin) {
      const minutes = -diffEnd;
      pushViolation(
        'late_end',
        'check',
        'Позднее окончание',
        `На ${minutes} мин позже · проверить рабочее время`,
        {
          minutes,
          time: fmtScheduleMinutes(factEnd),
          planTime: fmtScheduleMinutes(planEnd),
        },
      );
    }
  }

  /* ---------- Обед и паузы ---------- */
  const lunchIntervals = lunchMarkerIntervals(events, date);
  const pauses = extractQueuePauses(events, lunchIntervals, date);
  const lunchPause = pauses.find((p) => p.isLunch) || null;
  let lunch = null;
  let lunchViolation = false;
  if (lunchPause) {
    lunch = {
      start: fmtScheduleMinutes(lunchPause.start),
      end: fmtScheduleMinutes(lunchPause.end),
      minutes: lunchPause.minutes,
    };
    lunchViolation = lunchPause.minutes > lunchMin;
  } else if (lunchIntervals.length) {
    const [ls, le] = lunchIntervals[0];
    const minutes = Math.floor(le - ls);
    lunch = {
      start: fmtScheduleMinutes(ls),
      end: fmtScheduleMinutes(le),
      minutes,
    };
    lunchViolation = minutes > lunchMin;
  }
  if (lunch && lunchViolation) {
    pushViolation(
      'lunch_long',
      'violation',
      'Долгий обед',
      `Обед ${lunch.minutes} мин (${lunch.start}–${lunch.end})`,
      { minutes: lunch.minutes, time: lunch.start, endTime: lunch.end },
    );
  } else if (!lunch && plannedLunchMin > 0 && finished) {
    pushViolation(
      'lunch_missing',
      'violation',
      'Обед не найден',
      'Обед не найден',
      { minutes: null },
    );
  }

  const pauseList = [];
  for (const p of pauses) {
    if (p.isLunch) continue;
    pauseList.push({
      start: fmtScheduleMinutes(p.start),
      end: fmtScheduleMinutes(p.end),
      minutes: p.minutes,
    });
    if (p.seconds > pauseMin * 60) {
      pushViolation(
        'long_pause',
        'violation',
        'Долгая пауза',
        `Пауза ${p.minutes} мин (${fmtScheduleMinutes(p.start)}–${fmtScheduleMinutes(p.end)})`,
        {
          minutes: p.minutes,
          time: fmtScheduleMinutes(p.start),
          endTime: fmtScheduleMinutes(p.end),
        },
      );
    }
  }

  return {
    status: 'workday',
    workday: scheduleWorkday,
    personUuid,
    scheduleName,
    planStart,
    planEnd,
    factStart,
    factEnd,
    finished,
    dayElapsed,
    lunch,
    pauses: pauseList,
    violations,
  };
}

function flattenEmployees(org) {
  const out = [];
  for (const group of org?.groups || []) {
    for (const emp of group.employees || []) {
      const id = String(emp.id || '').trim();
      if (!/^\d+$/.test(id)) continue;
      out.push({
        id,
        name: String(emp.name || '').trim(),
        group: String(group.name || '').trim(),
        dept: String(emp.dept || '').trim(),
        position: String(emp.position || '').trim(),
      });
    }
  }
  return out;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const idx = next;
      next += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function summarizeDay(records, errors, totalsMeta) {
  const byType = {};
  const bySeverity = { violation: 0, check: 0 };
  let withActivity = 0;
  let scheduled = 0;
  let noActivity = 0;
  for (const rec of records) {
    if (rec.status === 'workday') scheduled += 1;
    if (rec.factStart != null || rec.factEnd != null) withActivity += 1;
    else if (rec.status === 'workday') noActivity += 1;
    for (const v of rec.violations || []) {
      byType[v.type] = (byType[v.type] || 0) + 1;
      if (v.severity === 'check') bySeverity.check += 1;
      else bySeverity.violation += 1;
    }
  }
  return {
    employeesTotal: totalsMeta.employeesTotal,
    scheduled,
    withActivity,
    noActivity,
    nonworkday: totalsMeta.nonworkday,
    errors: errors.length,
    events: bySeverity.violation + bySeverity.check,
    violations: bySeverity.violation,
    checks: bySeverity.check,
    byType,
  };
}

/**
 * Собирает срезы нарушений за указанные дни. Прошедшие дни с готовым
 * снимком повторно не запрашиваются (если не force).
 */
export async function collectScheduleViolations({
  dates,
  cookies = null,
  concurrency = 6,
  force = false,
  onProgress = null,
  log = null,
  now = new Date(),
} = {}) {
  if (!cookies) cookies = loadSabyCookies();
  const org = loadLatestEmployeesSnapshot();
  if (!org) throw new Error('Нет снимка реестра сотрудников для анализа нарушений графика');
  const employees = flattenEmployees(org);
  if (!employees.length) throw new Error('В реестре сотрудников нет сотрудников с числовым ID');
  const today = mskNowParts(now).date;
  fs.mkdirSync(SCHEDULE_VIOLATIONS_DIR, { recursive: true });

  const list = [...new Set((dates || [today]).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
  const results = [];
  for (const date of list) {
    const file = path.join(SCHEDULE_VIOLATIONS_DIR, `${date}.json`);
    const existing = readJsonFile(file, null);
    const freshToday = date === today && existing?.fetchedAt
      && (now.getTime() - Date.parse(existing.fetchedAt) < 60000);
    // Прошедший день пропускаем только если его снимок уже финальный
    // (complete !== false): недособранный вчерашний день доберём сегодня.
    const pastComplete = date < today && existing && existing.complete !== false;
    if (!force && (pastComplete || freshToday)) {
      if (log) log(`Нарушения графика: ${date} — уже собрано, пропуск`);
      results.push({ date, skipped: true, file });
      continue;
    }

    let done = 0;
    const errors = [];
    let nonworkday = 0;
    if (log) log(`Нарушения графика: ${date} — опрос ${employees.length} сотрудников…`);
    const analyzed = await mapLimit(employees, concurrency, async (emp) => {
      let rec;
      try {
        const data = await fetchPersonActivity({ personId: emp.id, date, cookies });
        rec = analyzeActivity(data, { date, now });
      } catch (err) {
        const message = String(err?.message || err || 'ошибка').replace(/\s+/g, ' ').slice(0, 240);
        errors.push({ id: emp.id, name: emp.name, error: message });
        rec = {
          status: 'error',
          workday: false,
          personUuid: null,
          scheduleName: '',
          planStart: null,
          planEnd: null,
          factStart: null,
          factEnd: null,
          lunch: null,
          pauses: [],
          violations: [],
          error: message,
        };
      }
      if (rec.status === 'nonworkday') nonworkday += 1;
      done += 1;
      if (onProgress) {
        onProgress({
          date,
          done,
          total: employees.length,
          employee: emp.name,
          scheduled: rec.status === 'workday',
        });
      }
      return {
        id: emp.id,
        uuid: rec.personUuid || null,
        name: emp.name,
        group: emp.group,
        dept: emp.dept,
        position: emp.position,
        ...rec,
      };
    });

    // В файл кладём только рабочие дни и ошибки; выходные/нерабочие дни
    // учитываются в totals, чтобы не раздувать историю.
    const records = analyzed.filter((r) => r.status === 'workday' || r.status === 'error');
    const totals = summarizeDay(
      analyzed,
      errors,
      { employeesTotal: employees.length, nonworkday },
    );
    const snapshot = {
      date,
      fetchedAt: new Date().toISOString(),
      complete: date < today,
      thresholds: SCHEDULE_THRESHOLDS,
      totals,
      employees: records,
      errors: errors.slice(0, 50),
    };
    writeJsonFile(file, snapshot);
    if (log) {
      log(
        `Нарушения графика ${date}: график у ${totals.scheduled}, с активностью ${totals.withActivity}, ` +
        `нарушений ${totals.violations}, на проверку ${totals.checks}, ошибок ${totals.errors}`,
      );
    }
    results.push({
      date,
      file,
      totals,
      skipped: false,
      summary: `Нарушения графика ${date}: нарушений ${totals.violations}, на проверку ${totals.checks}`,
    });
  }
  return results;
}
