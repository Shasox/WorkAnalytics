/**
 * Планирование смен чатовых сотрудников и справочные данные для карточек:
 * категории/нормы чатов в час, графики смен, обед, 10-минутные перерывы,
 * отсутствия и прогноз спроса по истории чатов.
 */

export const PLANNING_BREAK_MINUTES = 10;
export const TARGET_ITERATION_MIN = 5;
export const TARGET_SOLUTION_MIN = 20;

export const CHAT_CATEGORY_RATES = [
  { group: '1/1+', label: '1 / 1+ категории', shortLabel: '1 / 1+', rate: 4.5 },
  { group: '2/2+', label: '2 / 2+ категории', shortLabel: '2 / 2+', rate: 4 },
  { group: '3/3+', label: '3 / 3+ категории', shortLabel: '3 / 3+', rate: 3.5 },
];

export const ABSENCE_CATEGORY_LABELS = {
  vacation: 'Отпуск',
  sick_leave: 'Больничный',
  timeoff: 'Отгул / освобождение',
  downtime: 'Простой',
};

export const FORECAST_WEIGHTS = {
  prev: 0.4,
  sameWeekday: 0.35,
  history: 0.25,
};

const pad2 = (n) => String(n).padStart(2, '0');

export function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseMs(value) {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

export function mskDayHour(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  // Локальные строки Saby (МСК) вида «2026-12-17 14:33:46.568643+03»:
  // день и час уже в МСК, поэтому берём их напрямую (микросекунды не мешают).
  const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):/.exec(raw);
  if (local && !/[zZ]$/.test(raw)) {
    const h = Number(local[2]);
    if (h >= 0 && h <= 23) return { day: local[1], hour: h };
  }
  // ISO-строки (…Z) — UTC, переводим в МСК (+3 часа).
  if (/[zZ]$/.test(raw)) {
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms + 3 * 60 * 60 * 1000);
    return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
  }
  const ms = parseMs(raw);
  if (ms == null) return null;
  const d = new Date(ms + 3 * 60 * 60 * 1000);
  return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}

export function dayShort(day) {
  const s = String(day || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s || '—';
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', timeZone: 'UTC' });
}

export function dayLong(day) {
  const s = String(day || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s || '—';
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function weekdayShort(day) {
  const s = String(day || '').slice(0, 10);
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('ru-RU', { weekday: 'short', timeZone: 'UTC' });
}

export function addDays(day, delta) {
  const d = new Date(`${String(day).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  d.setUTCDate(d.getUTCDate() + Number(delta || 0));
  return d.toISOString().slice(0, 10);
}

export function weekdayOf(day) {
  const d = new Date(`${String(day).slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d.getUTCDay();
}

export function parseHM(value) {
  if (value == null) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(String(value).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function fmtHM(minutes) {
  if (minutes == null || !Number.isFinite(Number(minutes))) return '—';
  const total = ((Math.round(Number(minutes)) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

export function fmtShiftRange(planStart, planEnd) {
  if (planStart == null || planEnd == null || !Number.isFinite(Number(planStart)) || !Number.isFinite(Number(planEnd))) {
    return '—';
  }
  const start = Number(planStart);
  const end = Number(planEnd);
  const nextDay = end > 1440;
  return `${fmtHM(start)}–${fmtHM(end)}${nextDay ? ' (след. день)' : ''}`;
}

export function fmtMinutesHuman(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  if (!total) return '0 мин';
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (!h) return `${m} мин`;
  return m ? `${h} ч ${m} мин` : `${h} ч`;
}

/** Категория из должности и норма закрытия чатов в час. */
export function categoryRateInfo(position) {
  const text = String(position || '');
  const m = /\((\d)\s*(\+)?\s*категор/i.exec(text);
  if (m) {
    const digit = m[1];
    const plus = Boolean(m[2]);
    const group = digit === '1' ? '1/1+' : digit === '2' ? '2/2+' : '3/3+';
    const rate = digit === '1' ? 4.5 : digit === '2' ? 4 : 3.5;
    const category = `${digit}${plus ? '+' : ''}`;
    const groupLabel = digit === '1' ? '1 / 1+' : digit === '2' ? '2 / 2+' : '3 / 3+';
    return {
      category,
      group,
      rate,
      label: `${category} категория`,
      groupLabel,
      rateLabel: `${groupLabel} — ${String(rate).replace('.', ',')} чата/ч`,
      assumed: false,
    };
  }
  return {
    category: null,
    group: 'unknown',
    rate: 3.5,
    label: 'Категория не указана',
    groupLabel: 'Без категории',
    rateLabel: 'базовая 3,5 чата/ч',
    assumed: true,
  };
}

function normalizeLunch(lunch, planStart) {
  if (!lunch || !lunch.start || !lunch.end) return null;
  let start = parseHM(lunch.start);
  let end = parseHM(lunch.end);
  if (start == null || end == null) return null;
  const shiftStart = Number(planStart);
  if (Number.isFinite(shiftStart) && start < shiftStart && end <= shiftStart) {
    start += 1440;
    end += 1440;
  }
  if (end <= start) end += 1440;
  return { start, end };
}

/**
 * Разбивает смену на часовые слоты и считает доступные минуты и ёмкость (чатов)
 * с учётом обеда и 10-минутных перерывов (кроме первого/последнего часа смены
 * и часа до/после обеда).
 */
export function buildScheduleSlots(record, categoryInfo = null) {
  if (!record || !record.workday) return [];
  const start = Number(record.planStart);
  const end = Number(record.planEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
  const info = categoryInfo || categoryRateInfo(record.position);
  const rate = Number(info.rate) || 3.5;
  const lunch = normalizeLunch(record.lunch, start);
  const firstSlot = Math.floor(start / 60) * 60;
  const lastSlot = Math.ceil(end / 60) * 60;
  const totalSlots = Math.max(1, Math.round((lastSlot - firstSlot) / 60));
  const lunchHourFrom = lunch ? Math.floor(lunch.start / 60) : null;
  const lunchHourTo = lunch ? Math.floor((lunch.end - 1) / 60) : null;
  const out = [];

  for (let i = 0; i < totalSlots; i += 1) {
    const slotStart = firstSlot + i * 60;
    const slotEnd = slotStart + 60;
    const overlapStart = Math.max(slotStart, start);
    const overlapEnd = Math.min(slotEnd, end);
    const workMinutes = Math.max(0, overlapEnd - overlapStart);
    if (workMinutes <= 0) continue;
    const lunchMinutes = lunch
      ? Math.max(0, Math.min(overlapEnd, lunch.end) - Math.max(overlapStart, lunch.start))
      : 0;
    const slotHourAbs = Math.floor(slotStart / 60);
    const isFirst = i === 0;
    const isLast = i === totalSlots - 1;
    const beforeLunch = lunch && slotHourAbs === lunchHourFrom - 1;
    const afterLunch = lunch && slotHourAbs === lunchHourTo + 1;
    const breakEligible = workMinutes >= 60
      && !isFirst
      && !isLast
      && lunchMinutes <= 0
      && !beforeLunch
      && !afterLunch;
    const breakMinutes = breakEligible ? PLANNING_BREAK_MINUTES : 0;
    const availableMinutes = Math.max(0, workMinutes - lunchMinutes - breakMinutes);
    const dayOffset = Math.floor(slotStart / 1440);
    const hour = Math.floor((slotStart - dayOffset * 1440) / 60);
    out.push({
      slotStart,
      dayOffset,
      hour,
      workMinutes,
      lunchMinutes,
      breakMinutes,
      availableMinutes,
      capacityChats: rate * (availableMinutes / 60),
      breakEligible,
      isFirst,
      isLast,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  Профили сотрудников (реестр + графики + отсутствия + чаты)         */
/* ------------------------------------------------------------------ */

export function lineMetaList(dataset) {
  const list = [];
  const primaryKey = dataset.chats?.line?.folder || dataset.chats?.line?.key || 'channel,334073';
  list.push({
    key: primaryKey,
    name: dataset.chats?.line?.name || '1-я линия ЭДО',
    data: dataset.chats || {},
    primary: true,
  });
  for (const [key, data] of Object.entries(dataset.chats?.byLine || {})) {
    if (key === primaryKey) continue;
    list.push({
      key,
      name: data?.line?.name || key,
      data: data || {},
      primary: false,
    });
  }
  return list;
}

export function getLineMeta(dataset, lineKey) {
  const list = lineMetaList(dataset);
  return list.find((l) => l.key === lineKey || l.data?.line?.folder === lineKey) || list[0];
}

export function buildEmployeeProfiles(dataset) {
  const planning = dataset.planning || {};
  const schedulesByDate = planning.schedulesByDate || {};
  const scheduleDays = (planning.scheduleDays?.length
    ? [...planning.scheduleDays]
    : Object.keys(schedulesByDate)).sort();
  const latestScheduleDate = planning.latestScheduleDate
    || scheduleDays[scheduleDays.length - 1]
    || null;
  const profiles = new Map();

  const ensure = (name) => {
    const key = String(name || '').trim();
    if (!key) return null;
    let p = profiles.get(key);
    if (!p) {
      p = {
        name: key,
        id: '',
        uuid: null,
        group: '',
        branch: '',
        dept: '',
        position: '',
        isChief: false,
        isIntern: false,
        managerOf: [],
        chatLines: new Set(),
        chatSessions: 0,
        chatClosedSessions: 0,
        chatProcessedIds: new Set(),
        scheduleByDate: {},
        absences: [],
      };
      profiles.set(key, p);
    }
    return p;
  };

  const groupBranch = new Map();
  for (const group of dataset.employees?.groups || []) {
    if (group?.name) groupBranch.set(group.name, group.branch || '');
    for (const emp of group.employees || []) {
      if (!emp?.name) continue;
      const p = ensure(emp.name);
      p.id = p.id || String(emp.id || '');
      p.group = p.group || group.name;
      p.dept = p.dept || emp.dept || group.name;
      p.branch = p.branch || group.branch || '';
      p.position = p.position || emp.position || '';
      p.isChief = Boolean(emp.isChief);
      p.isIntern = Boolean(emp.isIntern);
      if (group.manager && group.manager === emp.name && !p.managerOf.includes(group.name)) {
        p.managerOf.push(group.name);
      }
    }
  }

  for (const line of lineMetaList(dataset)) {
    const data = line.data || {};
    for (const op of data.operators || []) {
      if (!op?.name) continue;
      const p = ensure(op.name);
      p.chatLines.add(line.name);
      if (!p.uuid && op.uuid) p.uuid = op.uuid;
      if (!p.dept && op.dept) p.dept = op.dept;
      if (!p.group && op.dept) p.group = op.dept;
      if (!p.branch && op.dept && groupBranch.has(op.dept)) p.branch = groupBranch.get(op.dept) || '';
    }
    for (const t of data.chatTimings || []) {
      if (!t?.operatorName) continue;
      const p = ensure(t.operatorName);
      p.chatLines.add(line.name);
      if (!p.uuid && t.operatorUuid) p.uuid = t.operatorUuid;
      if (!p.dept && t.operatorDept) p.dept = t.operatorDept;
      if (!p.group && t.operatorDept) p.group = t.operatorDept;
      if (!p.branch && t.operatorDept && groupBranch.has(t.operatorDept)) {
        p.branch = groupBranch.get(t.operatorDept) || '';
      }
      p.chatSessions += 1;
      if (t.id) p.chatProcessedIds.add(String(t.id));
      if (t.status === 'closed') p.chatClosedSessions += 1;
    }
  }

  for (const date of scheduleDays) {
    const day = schedulesByDate[date];
    for (const rec of day?.employees || []) {
      if (!rec?.name) continue;
      const p = ensure(rec.name);
      p.scheduleByDate[date] = rec;
      if (!p.id && rec.id) p.id = String(rec.id);
      if (!p.uuid && rec.uuid) p.uuid = rec.uuid;
      if (!p.position && rec.position) p.position = rec.position;
      if (!p.group && rec.group) p.group = rec.group;
      if (!p.dept) p.dept = rec.dept || rec.group || p.group;
      if (!p.branch && rec.group && groupBranch.has(rec.group)) p.branch = groupBranch.get(rec.group) || '';
    }
  }

  const absenceSeen = new Set();
  for (const period of dataset.violations?.periods || []) {
    for (const ev of period.events || []) {
      if (!ev?.name || !ev.start) continue;
      if (!['vacation', 'sick_leave', 'timeoff'].includes(ev.category)) continue;
      const key = `${ev.name}|${ev.category}|${ev.start}|${ev.end || ev.start}|${ev.type || ''}`;
      if (absenceSeen.has(key)) continue;
      absenceSeen.add(key);
      const p = profiles.get(ev.name);
      if (!p) continue;
      p.absences.push({
        category: ev.category,
        categoryLabel: ABSENCE_CATEGORY_LABELS[ev.category] || ev.category,
        type: ev.type || '',
        start: ev.start,
        end: ev.end || ev.start,
        days: Number(ev.days) || 1,
        comment: ev.comment || '',
        dept: ev.dept || '',
      });
    }
  }

  for (const p of profiles.values()) {
    p.absences.sort((a, b) => String(b.start).localeCompare(String(a.start)));
    p.categoryInfo = categoryRateInfo(p.position);
    p.chatLines = [...p.chatLines];
    p.latestScheduleDate = null;
    p.latestSchedule = null;
    for (let i = scheduleDays.length - 1; i >= 0; i -= 1) {
      const rec = p.scheduleByDate[scheduleDays[i]];
      if (rec) {
        p.latestScheduleDate = scheduleDays[i];
        p.latestSchedule = rec;
        break;
      }
    }
  }

  return {
    profiles,
    scheduleDays,
    latestScheduleDate,
    schedulesByDate,
  };
}

export function absencesOnDate(profile, date) {
  if (!profile || !date) return [];
  return (profile.absences || []).filter((a) => a.start && a.end && a.start <= date && date <= a.end);
}

export function absencesUpcoming(profile, fromDate, daysAhead = 30) {
  if (!profile?.absences?.length) return [];
  const end = addDays(fromDate, daysAhead);
  return profile.absences.filter((a) => a.end && a.end >= fromDate && a.start && a.start <= end);
}

/* ------------------------------------------------------------------ */
/*  Прогноз спроса по истории чатов                                    */
/* ------------------------------------------------------------------ */

export function buildChatDemandHistory(dataset, lineKey = 'all') {
  const lines = lineKey === 'all'
    ? lineMetaList(dataset)
    : [getLineMeta(dataset, lineKey)];
  const unique = new Map();

  for (const line of lines) {
    const data = line.data || {};
    const isSecondary = !line.primary && lineKey !== 'all';
    for (const t of data.chatTimings || []) {
      if (!t) continue;
      const chatKey = lineKey === 'all' ? String(t.id || '') : `${line.key}:${t.id}`;
      if (!chatKey) continue;
      const raw = isSecondary
        ? (t.lineArrivalAt || t.sessionStartRaw || t.createdAt || t.sessionStartAt || t.createdAt)
        : (t.createdAt || t.sessionStartRaw || t.lineArrivalAt || '');
      const dh = mskDayHour(raw);
      if (!dh) continue;
      const prev = unique.get(chatKey);
      if (!prev || `${dh.day} ${dh.hour}` < `${prev.day} ${prev.hour}`) {
        unique.set(chatKey, dh);
      }
    }
  }

  const byDay = {};
  for (const { day, hour } of unique.values()) {
    if (!day) continue;
    if (!byDay[day]) byDay[day] = Array.from({ length: 24 }, () => 0);
    byDay[day][hour] += 1;
  }
  const days = Object.keys(byDay).sort();
  return { byDay, days };
}

function averageVectors(days, byDay) {
  const vec = Array.from({ length: 24 }, () => 0);
  if (!days.length) return vec;
  for (const day of days) {
    const row = byDay[day];
    if (!row) continue;
    for (let h = 0; h < 24; h += 1) vec[h] += Number(row[h]) || 0;
  }
  for (let h = 0; h < 24; h += 1) vec[h] /= days.length;
  return vec;
}

/**
 * Прогноз новых чатов по часам на targetDate:
 *  - предыдущий день (40%);
 *  - те же дни недели прошлых недель, до 4 дат (35%);
 *  - прочие исторические дни / месяцы (25%).
 * Доступные веса нормируются; если истории до targetDate нет — берётся
 * фактический день targetDate (или ближайший доступный) с пометкой fallback.
 */
export function forecastChatDemand(historyOrDataset, targetDate, lineKey = 'all') {
  const history = historyOrDataset?.byDay
    ? historyOrDataset
    : buildChatDemandHistory(historyOrDataset, lineKey);
  const { byDay, days } = history;
  const dayTotals = days.map((d) => (byDay[d] || []).reduce((sum, v) => sum + (Number(v) || 0), 0));
  const maxDayTotal = dayTotals.length ? Math.max(...dayTotals) : 0;
  // Отбрасываем явно неполные дни (например, обрывки первых/последних суток,
  // где есть 2–5 чатов против сотен в полный день), чтобы они не искажали прогноз.
  const minUsableTotal = Math.max(8, maxDayTotal * 0.05);
  const usableDays = days.filter((d) => (
    (byDay[d] || []).reduce((sum, v) => sum + (Number(v) || 0), 0) >= minUsableTotal
  ));
  const priorDays = usableDays.filter((d) => d < targetDate).sort();
  const weekday = weekdayOf(targetDate);
  const prevDate = addDays(targetDate, -1);
  const prevDays = priorDays.includes(prevDate) ? [prevDate] : [];
  const sameWeekdayDays = priorDays
    .filter((d) => weekdayOf(d) === weekday)
    .slice(-4);
  const historyDays = priorDays.filter((d) => !prevDays.includes(d) && !sameWeekdayDays.includes(d));
  const parts = [];
  if (prevDays.length) {
    parts.push({
      key: 'prev',
      label: 'Предыдущий день',
      weight: FORECAST_WEIGHTS.prev,
      days: prevDays,
      hours: averageVectors(prevDays, byDay),
    });
  }
  if (sameWeekdayDays.length) {
    parts.push({
      key: 'sameWeekday',
      label: 'Те же дни недели прошлых недель',
      weight: FORECAST_WEIGHTS.sameWeekday,
      days: sameWeekdayDays,
      hours: averageVectors(sameWeekdayDays, byDay),
    });
  }
  if (historyDays.length) {
    parts.push({
      key: 'history',
      label: 'Исторические дни / месяцы',
      weight: FORECAST_WEIGHTS.history,
      days: historyDays,
      hours: averageVectors(historyDays, byDay),
    });
  }

  let rawHours = Array.from({ length: 24 }, () => 0);
  let fallback = false;
  let fallbackDay = null;
  if (parts.length) {
    const totalWeight = parts.reduce((sum, p) => sum + p.weight, 0) || 1;
    for (const part of parts) {
      for (let h = 0; h < 24; h += 1) {
        rawHours[h] += (part.hours[h] * part.weight) / totalWeight;
      }
    }
  } else {
    fallback = true;
    if (usableDays.includes(targetDate)) fallbackDay = targetDate;
    else {
      const before = priorDays[priorDays.length - 1];
      fallbackDay = before || usableDays[usableDays.length - 1] || days[days.length - 1] || null;
    }
    if (fallbackDay && byDay[fallbackDay]) {
      rawHours = byDay[fallbackDay].map((v) => Number(v) || 0);
      parts.push({
        key: 'fallback',
        label: 'Факт доступного дня (история за прошлые дни пока не загружена)',
        weight: 1,
        days: [fallbackDay],
        hours: [...rawHours],
      });
    }
  }

  return {
    rawHours,
    hours: rawHours.map(round1),
    parts,
    fallback,
    fallbackDay,
    availableDays: days,
  };
}

/* ------------------------------------------------------------------ */
/*  Расчёт планирования на день                                        */
/* ------------------------------------------------------------------ */

export function getEligibleChatNames(dataset, lineKey, bundle) {
  const lines = lineKey === 'all'
    ? lineMetaList(dataset)
    : [getLineMeta(dataset, lineKey)];
  const names = new Set();
  for (const line of lines) {
    for (const op of line.data?.operators || []) {
      if (op?.name) names.add(op.name);
    }
    for (const t of line.data?.chatTimings || []) {
      if (t?.operatorName) names.add(t.operatorName);
    }
  }
  if (!names.size) {
    for (const p of bundle.profiles.values()) {
      if (p.chatLines?.length) names.add(p.name);
    }
  }
  return names;
}

export function computePlanningModel(dataset, options = {}) {
  const bundle = options.bundle || buildEmployeeProfiles(dataset);
  const schedulesByDate = bundle.schedulesByDate || {};
  const scheduleDays = bundle.scheduleDays || [];
  const date = scheduleDays.includes(options.date)
    ? options.date
    : bundle.latestScheduleDate;
  const lineKey = options.lineKey || 'all';
  const utilizationTarget = Math.min(0.98, Math.max(0.5, Number(options.utilizationTarget) || 0.85));
  const lineMeta = lineKey === 'all' ? { key: 'all', name: 'Все чатовые линии' } : getLineMeta(dataset, lineKey);
  const scheduleDay = date ? schedulesByDate[date] : null;
  if (!scheduleDay) {
    return {
      available: false,
      date,
      lineKey,
      lineName: lineMeta.name,
      message: 'Нет данных графиков на выбранную дату. Синхронизируйте графики или выберите другую дату.',
      scheduleDays,
      bundle,
    };
  }

  const demand = forecastChatDemand(dataset, date, lineKey);
  const eligibleNames = getEligibleChatNames(dataset, lineKey, bundle);
  const eligibleProfiles = [...eligibleNames]
    .map((name) => bundle.profiles.get(name))
    .filter((p) => Boolean(p && p.position));
  const lineAvgRate = eligibleProfiles.length
    ? eligibleProfiles.reduce((sum, p) => sum + (p.categoryInfo?.rate || 3.5), 0) / eligibleProfiles.length
    : 4;

  const hourlyRaw = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    plannedNames: new Set(),
    absentNames: new Set(),
    people: new Map(),
  }));
  const employeeStats = new Map();

  const ensureStat = (rec, profile, categoryInfo, isAbsent, absences, sourceDate) => {
    let stat = employeeStats.get(rec.name);
    if (!stat) {
      stat = {
        name: rec.name,
        profile,
        categoryInfo,
        record: rec,
        sourceDate,
        isAbsent: Boolean(isAbsent),
        absences: absences || [],
        availableMinutes: 0,
        breakMinutes: 0,
        lunchMinutes: 0,
        capacityChats: 0,
        breakHours: 0,
        hours: new Set(),
      };
      employeeStats.set(rec.name, stat);
    }
    if (isAbsent) {
      stat.isAbsent = true;
      stat.absences = absences || stat.absences;
    }
    if (!stat.record && rec) stat.record = rec;
    return stat;
  };

  const processRecords = (records, sourceDate, targetDayOffset) => {
    for (const rec of records || []) {
      if (!rec?.name || !eligibleNames.has(rec.name)) continue;
      if (!(rec.workday && rec.planStart != null && rec.planEnd != null && Number(rec.planEnd) > Number(rec.planStart))) {
        continue;
      }
      const profile = bundle.profiles.get(rec.name) || null;
      const categoryInfo = profile?.categoryInfo && !profile.categoryInfo.assumed
        ? profile.categoryInfo
        : categoryRateInfo(rec.position || profile?.position);
      const absences = absencesOnDate(profile, date);
      const isAbsent = absences.length > 0;
      const slots = buildScheduleSlots(rec, categoryInfo).filter((s) => s.dayOffset === targetDayOffset);
      if (!slots.length) continue;
      const stat = ensureStat(rec, profile, categoryInfo, isAbsent, absences, sourceDate);
      for (const slot of slots) {
        const row = hourlyRaw[slot.hour];
        row.plannedNames.add(rec.name);
        if (isAbsent) {
          row.absentNames.add(rec.name);
          continue;
        }
        if (slot.availableMinutes <= 0) continue;
        const prev = row.people.get(rec.name) || {
          name: rec.name,
          categoryInfo,
          availableMinutes: 0,
          capacityChats: 0,
          breakMinutes: 0,
          lunchMinutes: 0,
        };
        prev.availableMinutes += slot.availableMinutes;
        prev.capacityChats += slot.capacityChats;
        prev.breakMinutes += slot.breakMinutes;
        prev.lunchMinutes += slot.lunchMinutes;
        row.people.set(rec.name, prev);
        stat.availableMinutes += slot.availableMinutes;
        stat.breakMinutes += slot.breakMinutes;
        stat.lunchMinutes += slot.lunchMinutes;
        stat.capacityChats += slot.capacityChats;
        stat.hours.add(slot.hour);
      }
    }
  };

  processRecords(scheduleDay.employees, date, 0);
  const prevDate = addDays(date, -1);
  const prevScheduleDay = schedulesByDate[prevDate];
  if (prevScheduleDay) processRecords(prevScheduleDay.employees, prevDate, 1);

  const hourly = hourlyRaw.map((row) => {
    const demandRaw = Number(demand.rawHours[row.hour]) || 0;
    const capacityChats = round1([...row.people.values()].reduce((sum, p) => sum + p.capacityChats, 0));
    const scheduledPeople = row.people.size;
    const scheduledBySchedule = row.plannedNames.size;
    const absentPeople = row.absentNames.size;
    const requiredMin = demandRaw > 0 ? Math.ceil(demandRaw / lineAvgRate - 1e-9) : 0;
    const requiredTarget = demandRaw > 0
      ? Math.ceil(demandRaw / (lineAvgRate * utilizationTarget) - 1e-9)
      : 0;
    const targetCapacity = demandRaw / utilizationTarget;
    const utilization = capacityChats > 0
      ? demandRaw / capacityChats
      : (demandRaw > 0 ? null : 0);
    let status = 'idle';
    let statusLabel = 'Нет смены';
    if (demandRaw > 1e-9) {
      if (capacityChats <= 0) {
        status = 'deficit';
        statusLabel = 'Нет сотрудников';
      } else if (capacityChats < demandRaw - 1e-9) {
        status = 'deficit';
        statusLabel = 'Дефицит мощности';
      } else if (capacityChats < targetCapacity - 1e-9) {
        status = 'risk';
        statusLabel = 'Высокая загрузка';
      } else {
        status = 'ok';
        statusLabel = 'В цели';
      }
    } else if (capacityChats > 0) {
      status = 'free';
      statusLabel = 'Свободно';
    }
    return {
      hour: row.hour,
      demand: round1(demandRaw),
      demandRaw,
      requiredMin,
      requiredTarget,
      scheduledPeople,
      scheduledBySchedule,
      absentPeople,
      capacityChats,
      targetCapacity: round1(targetCapacity),
      utilization,
      status,
      statusLabel,
      gapPeople: requiredTarget - scheduledPeople,
      capacityGapChats: round1(capacityChats - targetCapacity),
      onShift: [...row.people.keys()],
    };
  });

  const absentToday = eligibleProfiles
    .map((profile) => ({ profile, absences: absencesOnDate(profile, date) }))
    .filter((item) => item.absences.length > 0);

  const employeeRows = [...employeeStats.values()]
    .map((stat) => {
      const rec = stat.record || {};
      const profile = stat.profile || {};
      const slots = buildScheduleSlots(rec, stat.categoryInfo);
      return {
        name: stat.name,
        group: profile.group || rec.group || rec.dept || 'Без группы',
        branch: profile.branch || '',
        position: profile.position || rec.position || '',
        uuid: profile.uuid || rec.uuid || null,
        categoryInfo: stat.categoryInfo,
        scheduleName: rec.scheduleName || '',
        shiftLabel: fmtShiftRange(rec.planStart, rec.planEnd),
        planStart: rec.planStart,
        planEnd: rec.planEnd,
        lunch: rec.lunch || null,
        lunchLabel: rec.lunch?.start && rec.lunch?.end ? `${rec.lunch.start}–${rec.lunch.end}` : '—',
        breakHours: slots.filter((s) => s.breakEligible).length,
        availableMinutes: stat.availableMinutes,
        availableLabel: fmtMinutesHuman(stat.availableMinutes),
        lunchMinutes: stat.lunchMinutes,
        breakMinutes: stat.breakMinutes,
        capacityChats: round1(stat.capacityChats),
        isAbsent: stat.isAbsent,
        absences: stat.absences || [],
        sourceDate: stat.sourceDate,
        hours: [...stat.hours].sort((a, b) => a - b),
      };
    })
    .sort((a, b) => (
      String(a.group).localeCompare(String(b.group), 'ru')
      || String(a.name).localeCompare(String(b.name), 'ru')
    ));

  const categorySummary = CHAT_CATEGORY_RATES.map((cat) => {
    const employees = eligibleProfiles.filter((p) => p.categoryInfo?.group === cat.group);
    const scheduled = employeeRows.filter((r) => r.categoryInfo?.group === cat.group);
    return {
      ...cat,
      chatEmployees: employees.length,
      scheduledToday: scheduled.filter((r) => !r.isAbsent).length,
      absentToday: scheduled.filter((r) => r.isAbsent).length,
      capacityToday: round1(scheduled.reduce((sum, r) => sum + (r.isAbsent ? 0 : r.capacityChats), 0)),
    };
  });
  const uncategorized = eligibleProfiles.filter((p) => p.categoryInfo?.group === 'unknown');
  if (uncategorized.length) {
    const scheduled = employeeRows.filter((r) => r.categoryInfo?.group === 'unknown');
    categorySummary.push({
      group: 'unknown',
      label: 'Без категории (стажёры / нет данных)',
      shortLabel: '—',
      rate: 3.5,
      chatEmployees: uncategorized.length,
      scheduledToday: scheduled.filter((r) => !r.isAbsent).length,
      absentToday: scheduled.filter((r) => r.isAbsent).length,
      capacityToday: round1(scheduled.reduce((sum, r) => sum + (r.isAbsent ? 0 : r.capacityChats), 0)),
    });
  }

  const peak = hourly.reduce((best, h) => (!best || h.demand > best.demand ? h : best), null);
  const demandHours = hourly.filter((h) => h.demandRaw > 1e-9);
  const deficitHours = hourly.filter((h) => h.status === 'deficit');
  const riskHours = hourly.filter((h) => h.status === 'risk');
  const okHours = hourly.filter((h) => h.status === 'ok');
  const activeHours = hourly.filter((h) => (
    h.demand > 0 || h.scheduledBySchedule > 0 || h.capacityChats > 0
  ));
  const totalDemand = round1(hourly.reduce((sum, h) => sum + h.demandRaw, 0));
  const totalCapacity = round1(hourly.reduce((sum, h) => sum + h.capacityChats, 0));
  const maxScheduled = hourly.reduce((max, h) => Math.max(max, h.scheduledPeople), 0);
  const peakHour = peak && peak.demandRaw > 1e-9 ? peak : null;

  const summary = {
    totalDemand,
    totalCapacity,
    overallUtilization: totalCapacity > 0 ? totalDemand / totalCapacity : null,
    peakHour,
    peakDemand: peakHour?.demand || 0,
    peakRequiredTarget: peakHour?.requiredTarget || 0,
    peakRequiredMin: peakHour?.requiredMin || 0,
    peakScheduledPeople: peakHour?.scheduledPeople || 0,
    peakCapacity: peakHour?.capacityChats || 0,
    peakGapPeople: peakHour?.gapPeople || 0,
    maxScheduled,
    demandHoursCount: demandHours.length,
    deficitHoursCount: deficitHours.length,
    riskHoursCount: riskHours.length,
    okHoursCount: okHours.length,
    targetCoveragePct: demandHours.length
      ? Math.round((okHours.length / demandHours.length) * 100)
      : null,
    coverageDemandPct: totalDemand > 0
      ? Math.round((Math.min(totalDemand, totalCapacity) / totalDemand) * 100)
      : null,
    scheduledEmployees: employeeRows.filter((r) => !r.isAbsent).length,
    absentScheduled: employeeRows.filter((r) => r.isAbsent).length,
    absentLineEmployees: absentToday.length,
    lineAvgRate: round2(lineAvgRate),
    eligibleEmployees: eligibleProfiles.length,
  };

  return {
    available: true,
    date,
    lineKey,
    lineName: lineMeta.name,
    scheduleDays,
    scheduleDay,
    prevScheduleDate: prevScheduleDay ? prevDate : null,
    utilizationTarget,
    demand,
    lineAvgRate: round2(lineAvgRate),
    eligibleProfiles,
    hourly,
    activeHours,
    employeeRows,
    categorySummary,
    absentToday,
    summary,
    bundle,
  };
}

export function categoryLabelOf(info) {
  if (!info) return '—';
  if (info.assumed) return 'Категория не указана';
  return info.label;
}
