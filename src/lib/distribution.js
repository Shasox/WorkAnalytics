/**
 * Симулятор бота автораспределения чатов для раздела «Планирование → Распределение».
 *
 * Бот в Saby отсутствует, поэтому его работа моделируется на фактических данных
 * раздела «Чаты» и графиков активности:
 *   - поступление чатов в очередь — моменты поступления в линию из таймингов;
 *   - возврат клиента — повторная сессия чата (клиент написал снова после закрытия);
 *   - рабочий статус сотрудника — фактический график активности Saby
 *     (начало/конец смены и обед) + регламентные перерывы 10 минут в каждый полный
 *     час смены, кроме первого и последнего часа смены и часа до/после обеда;
 *     для сотрудников без графика и ночных смен — кластеры активности из
 *     срезов/таймингов «Чатов» с теми же перерывами;
 *   - сотрудники «Премиум поддержки» исключаются из пула распределения и подсчёта;
 *   - длительность обработки — из фактических таймингов чата: взятие → первый ответ,
 *     ответ → завершение. При переназначении чата другому сотруднику используется
 *     та же длительность (она относится к чату, а не к конкретному сотруднику).
 *
 * Логика бота:
 *   1. Сотрудник включил рабочий статус (вышел на смену / вернулся с перерыва) —
 *      если он свободен, ему выдаётся первый чат из очереди.
 *   2. Сотрудник ответил в чате — он снова свободен, ему выдаётся следующий чат.
 *   3. Если клиент вернулся в чат, который вёл сотрудник, чат встаёт в приоритетную
 *      очередь к этому же сотруднику. Если сотрудник освободился в течение 1 минуты —
 *      чат выдаётся ему; если ожидание больше 1 минуты — чат снимается с приоритета
 *      и выдаётся другому свободному сотруднику (или ждёт в общей очереди).
 *   4. «Свободен» = на смене (рабочий статус включён) и нет ни одного выданного,
 *      но ещё не отвеченного чата. Если свободных несколько, приоритет у того, кто
 *      обработал (ответил) меньше чатов; при равенстве — кто быстрее отвечает
 *      (меньше среднее время первого ответа), затем меньше чатов в работе и дольше
 *      без выдачи. Приоритет динамический: быстрее отвечающий чаще освобождается.
 */

const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

export const DISTRIBUTION_PRIORITY_TIMEOUT_MS = 60 * 1000;
const SHIFT_FALLBACK_GAP_MS = 30 * 60 * 1000;
const BREAK_FALLBACK_MAX_MS = 2 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REG_BREAK_MINUTES = 10;
const REG_BREAK_OFFSETS_MIN = [20, 30, 40, 50];
const PREMIUM_RE = /премиум\s*поддержк/i;

function isPremiumText(...parts) {
  return parts.some((part) => part && PREMIUM_RE.test(String(part)));
}

function hashString(value) {
  const s = String(value || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

/**
 * Регламентные перерывы 10 минут: в каждый полный час смены, кроме первого и
 * последнего часа смены и часа до/после обеда (как в модели планирования).
 * Время перерыва внутри часа распределяется по сотрудникам детерминированно
 * (20/30/40/50-я минута часа), чтобы перерывы не совпадали у всех сразу.
 * startMin/endMin/lunchRangeMin — минуты от начала дня.
 */
function regulationBreaks({ startMin, endMin, lunchRangeMin = null, seed = 0 }) {
  const firstSlot = Math.floor(startMin / 60) * 60;
  const lastSlot = Math.ceil(endMin / 60) * 60;
  const totalSlots = Math.max(1, Math.round((lastSlot - firstSlot) / 60));
  const lunchHourFrom = lunchRangeMin ? Math.floor(lunchRangeMin[0] / 60) : null;
  const lunchHourTo = lunchRangeMin ? Math.floor((lunchRangeMin[1] - 1) / 60) : null;
  const breaks = [];
  for (let i = 0; i < totalSlots; i += 1) {
    const slotStart = firstSlot + i * 60;
    const slotEnd = slotStart + 60;
    const overlapStart = Math.max(slotStart, startMin);
    const overlapEnd = Math.min(slotEnd, endMin);
    const workMinutes = Math.max(0, overlapEnd - overlapStart);
    if (workMinutes <= 0) continue;
    const lunchMinutes = lunchRangeMin
      ? Math.max(0, Math.min(overlapEnd, lunchRangeMin[1]) - Math.max(overlapStart, lunchRangeMin[0]))
      : 0;
    const slotHourAbs = Math.floor(slotStart / 60);
    const isFirst = i === 0;
    const isLast = i === totalSlots - 1;
    const beforeLunch = lunchRangeMin && slotHourAbs === lunchHourFrom - 1;
    const afterLunch = lunchRangeMin && slotHourAbs === lunchHourTo + 1;
    const eligible = workMinutes >= 60
      && !isFirst
      && !isLast
      && lunchMinutes <= 0
      && !beforeLunch
      && !afterLunch;
    if (!eligible) continue;
    const offset = REG_BREAK_OFFSETS_MIN[((seed % 4) + i) % 4];
    breaks.push([slotStart + offset, slotStart + offset + REG_BREAK_MINUTES]);
  }
  return breaks;
}

/** Имена/UUID сотрудников «Премиум поддержки» — они исключаются из распределения. */
function buildPremiumIndex(dataset, scheduleEmployees) {
  const names = new Set();
  const ids = new Set();
  const add = (name, uuid, ...meta) => {
    if (!isPremiumText(...meta)) return;
    const n = normName(name);
    if (n) names.add(n);
    if (uuid) ids.add(String(uuid).toLowerCase());
  };
  for (const group of dataset?.employees?.groups || []) {
    const groupPremium = isPremiumText(group?.name, group?.dept);
    for (const emp of group?.employees || []) {
      if (groupPremium) {
        const n = normName(emp?.name);
        if (n) names.add(n);
      }
      add(emp?.name, emp?.uuid || emp?.id, emp?.group, emp?.dept, emp?.position);
    }
  }
  const operatorLists = [dataset?.chats?.operators];
  for (const line of dataset?.chats?.lines || []) {
    const ld = dataset?.chats?.byLine?.[line.folder || line.key];
    if (ld?.operators) operatorLists.push(ld.operators);
  }
  for (const list of operatorLists) {
    for (const op of list || []) {
      add(op?.name || op?.op, op?.uuid || op?.id, op?.dept, op?.group, op?.position);
    }
  }
  for (const emp of scheduleEmployees || []) {
    add(emp?.name, emp?.uuid, emp?.group, emp?.dept, emp?.position);
  }
  return { names, ids };
}

export function parseDistMs(value) {
  if (value == null || value === '') return null;
  let s = String(value).trim().replace(' ', 'T');
  if (!s) return null;
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

export function mskDayStartMs(day) {
  return parseDistMs(`${day}T00:00:00+03:00`);
}

/** Время МСК: «HH:MM» или «HH:MM:SS». */
export function fmtDistClock(ms, withSeconds = false) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  const iso = new Date(Number(ms) + MSK_OFFSET_MS).toISOString();
  return withSeconds ? iso.slice(11, 19) : iso.slice(11, 16);
}

function fmtClockSeconds(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  const iso = new Date(Number(ms) + MSK_OFFSET_MS).toISOString();
  return iso.slice(11, 19);
}

/** Компактная длительность для логов ожидания: «45 с», «3 мин 12 с», «1 ч 5 мин». */
export function fmtDistWait(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  const raw = Math.max(0, Number(ms));
  if (raw > 0 && raw < 1000) return '<1 с';
  const s = Math.round(raw / 1000);
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return rs ? `${m} мин ${rs} с` : `${m} мин`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h} ч ${rm} мин` : `${h} ч`;
}

/** Список линий чатов из датасета. */
export function distributionLines(dataset) {
  const chats = dataset?.chats || {};
  const lines = Array.isArray(chats.lines) ? chats.lines : [];
  if (lines.length) return lines;
  if (chats.line?.key) return [chats.line];
  return [];
}

/** Данные линии чатов: byLine[folder] или корневой chats для основной линии. */
export function lineChatData(dataset, lineKey) {
  const chats = dataset?.chats || {};
  return chats.byLine?.[lineKey] || chats;
}

/** Дни, за которые есть живые срезы и тайминги чатов выбранной линии. */
export function distributionDays(dataset, lineKey) {
  const ld = lineChatData(dataset, lineKey);
  const days = new Set();
  for (const snap of ld.snapshots || []) {
    if (snap?.source === 'live' && snap.day) days.add(snap.day);
  }
  const withTimings = new Set((ld.chatTimings || []).map((t) => t.day).filter(Boolean));
  return [...days].filter((d) => withTimings.has(d)).sort();
}

function normName(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/ё/g, 'е');
}

function parseHMToMinutes(value) {
  if (value == null) return null;
  const m = String(value).trim().match(/^(-?\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function mergeIntervals(list) {
  const sorted = list
    .filter((x) => x && x[1] > x[0])
    .map((x) => [x[0], x[1]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

function subtractIntervals(base, blocked) {
  let parts = [base];
  for (const [bs, be] of mergeIntervals(blocked)) {
    const next = [];
    for (const [s, e] of parts) {
      if (be <= s || bs >= e) {
        next.push([s, e]);
        continue;
      }
      if (bs > s) next.push([s, bs]);
      if (be < e) next.push([be, e]);
    }
    parts = next;
  }
  return parts.filter(([s, e]) => e - s > 0);
}

function scheduleEmployeesForDay(dataset, day) {
  const list = dataset?.planning?.schedulesByDate?.[day]?.employees;
  return Array.isArray(list) ? list : [];
}

/**
 * Рабочие интервалы сотрудника из его фактического графика активности Saby.
 * Обед берётся из графика, перерывы — регламентные 10 минут в час по правилу
 * планирования (вместо фактических пауз «Отключен → Подключен»).
 */
function workingIntervalsFromSchedule(emp, dayStartMs, dayEndMs, opId = '') {
  if (!emp || emp.workday === false) return null;
  const factStart = Number(emp.factStart);
  const factEnd = Number(emp.factEnd);
  if (!Number.isFinite(factStart) || !Number.isFinite(factEnd)) return null;
  if (factEnd <= factStart) return null;
  // Ночные смены с переходом через полночь в отчёте об активности за календарный
  // день обрезаются/склеиваются (00:00–23:59) — для них используем активность из чатов.
  if (Number(emp.planEnd) > 1440) return null;
  if (factEnd - factStart >= 1430) return null;
  if (factStart < 0 || factEnd > 1480) return null;
  const toMs = (min) => dayStartMs + min * 60 * 1000;
  const startMs = Math.max(dayStartMs, toMs(factStart));
  const endMs = Math.min(dayEndMs, toMs(factEnd));
  if (endMs - startMs < 60 * 1000) return null;
  const blocked = [];
  const lunch = emp.lunch;
  let lunchRange = null;
  let lunchRangeMin = null;
  if (lunch?.start && lunch?.end) {
    const ls = parseHMToMinutes(lunch.start);
    const le = parseHMToMinutes(lunch.end);
    if (ls != null && le != null && le > ls) {
      lunchRangeMin = [ls, le];
      lunchRange = [toMs(ls), toMs(le)];
      blocked.push(lunchRange);
    }
  }
  const breakRangesMin = regulationBreaks({
    startMin: factStart,
    endMin: factEnd,
    lunchRangeMin,
    seed: hashString(opId),
  });
  for (const [bs, be] of breakRangesMin) blocked.push([toMs(bs), toMs(be)]);
  const parts = subtractIntervals([startMs, endMs], blocked);
  if (!parts.length) return null;
  const intervals = parts.map(([s, e]) => ({ startMs: s, endMs: e }));
  // Классифицируем перерывы между рабочими интервалами: обед или регламентный перерыв.
  for (let i = 0; i < intervals.length; i += 1) {
    const cur = intervals[i];
    const next = intervals[i + 1];
    if (!next) {
      cur.offReason = 'shift_end';
      cur.offUntilMs = null;
      continue;
    }
    const gapStart = cur.endMs;
    const gapEnd = next.startMs;
    const isLunch = lunchRange
      && gapStart < lunchRange[1] && gapEnd > lunchRange[0];
    cur.offReason = isLunch ? 'lunch' : 'break';
    cur.isRegBreak = !isLunch;
    cur.offUntilMs = gapEnd;
    cur.offGapMs = gapEnd - gapStart;
  }
  intervals[0].onReason = 'shift_start';
  for (let i = 1; i < intervals.length; i += 1) {
    const prev = intervals[i - 1];
    intervals[i].onReason = prev.offReason === 'lunch' ? 'lunch_end' : 'break_end';
  }
  return { source: 'schedule', intervals };
}

function buildAvailability({
  dataset, day, dayStartMs, dayEndMs, timings, snapshots,
}) {
  const scheduleEmployees = scheduleEmployeesForDay(dataset, day);
  const premiumIndex = buildPremiumIndex(dataset, scheduleEmployees);
  const byUuid = new Map();
  const byName = new Map();
  for (const emp of scheduleEmployees) {
    if (emp?.uuid) byUuid.set(String(emp.uuid).toLowerCase(), emp);
    const n = normName(emp?.name);
    if (n && !byName.has(n)) byName.set(n, emp);
  }

  const ops = new Map();
  const ensureOp = (id, name, dept) => {
    if (!id) return null;
    let op = ops.get(id);
    if (!op) {
      op = {
        id,
        name: name || id,
        dept: dept || '',
        activity: [],
        intervals: [],
        source: 'chats',
        shifts: [],
        onShift: false,
        pending: 0,
        pendingJobId: null,
        assignedInInterval: 0,
        inWork: 0,
        inWorkSince: null,
        inWorkAreaMs: 0,
        onlineMs: 0,
        lastAssignedAt: null,
        stats: {
          assigned: 0,
          answered: 0,
          closed: 0,
          priorityAssigned: 0,
          priorityLost: 0,
          maxInWork: 0,
          answerDelaySumMs: 0,
          realTakenCount: 0,
          realMaxWork: 0,
          realActivePolls: 0,
          realWorkSum: 0,
        },
        realSamples: [],
      };
      ops.set(id, op);
    }
    if (name && (!op.name || op.name === op.id)) op.name = name;
    if (dept && !op.dept) op.dept = dept;
    return op;
  };

  // Справочник имён → id из срезов, чтобы сопоставить записи таймингов без uuid.
  const nameToId = new Map();
  const snapOpRows = [];
  for (const snap of snapshots) {
    const snapMs = parseDistMs(`${String(snap.ts || '').slice(0, 19)}`.replace(' ', 'T') + '+03:00');
    for (const row of snap.rows || []) {
      const id = row.uuid || row.op;
      if (!id) continue;
      const op = ensureOp(id, row.op, row.dept);
      if (!op) continue;
      if (row.op) nameToId.set(normName(row.op), id);
      if (snapMs != null && snapMs >= dayStartMs && snapMs < dayEndMs) {
        const active = (Number(row.w) || 0) > 0 || (Number(row.u) || 0) > 0 || (Number(row.a) || 0) > 0;
        const hasChats = (row.chats?.length || 0) > 0 || (row.chatDetails?.length || 0) > 0;
        snapOpRows.push({ id, ms: snapMs, w: Number(row.w) || 0, active: active || hasChats });
      }
    }
  }

  const recordOp = (rawUuid, rawName, rawDept) => {
    const name = String(rawName || '').trim();
    const nameKey = normName(name);
    let id = rawUuid ? String(rawUuid) : '';
    if (!id && nameKey && nameToId.has(nameKey)) id = nameToId.get(nameKey);
    if (!id && nameKey) id = `name:${nameKey}`;
    if (!id) return null;
    return ensureOp(id, name || id, rawDept || '');
  };

  for (const t of timings) {
    const op = recordOp(t.operatorUuid, t.operatorName, t.operatorDept);
    if (!op) continue;
    const takenMs = parseDistMs(t.takenAt);
    if (takenMs != null && takenMs >= dayStartMs && takenMs < dayEndMs) op.stats.realTakenCount += 1;
    for (const key of ['takenAt', 'answeredAt', 'lastMessageAt', 'segmentEndAt', 'segmentEndRaw', 'closedAt', 'sessionEndRaw', 'sessionEndAt']) {
      const ms = parseDistMs(t[key]);
      if (ms != null && ms >= dayStartMs && ms < dayEndMs) op.activity.push(ms);
    }
  }
  for (const sample of snapOpRows) {
    const op = ops.get(sample.id);
    if (op) {
      if (sample.active) op.activity.push(sample.ms);
      op.realSamples.push(sample);
    }
  }

  for (const op of ops.values()) {
    const emp = byUuid.get(String(op.id).toLowerCase()) || byName.get(normName(op.name));
    if (emp) {
      if (!op.dept) op.dept = emp.group || emp.dept || '';
      op.group = emp.group || emp.dept || op.dept || '';
      op.position = emp.position || '';
    }
    const premium = premiumIndex.names.has(normName(op.name))
      || premiumIndex.ids.has(String(op.id).toLowerCase())
      || isPremiumText(op.dept, op.group, op.position, emp?.group, emp?.dept, emp?.position);
    if (premium) {
      op.premium = true;
      op.activity = [];
      continue;
    }
    const fromSchedule = emp ? workingIntervalsFromSchedule(emp, dayStartMs, dayEndMs, op.id) : null;
    if (fromSchedule) {
      op.source = 'schedule';
      op.intervals = fromSchedule.intervals;
    } else {
      op.source = 'chats';
      const ts = [...new Set(op.activity)].sort((a, b) => a - b);
      const clusters = [];
      for (const ms of ts) {
        const last = clusters[clusters.length - 1];
        if (!last || ms - last.endMs > SHIFT_FALLBACK_GAP_MS) {
          clusters.push({ startMs: ms, endMs: ms });
        } else {
          last.endMs = ms;
        }
      }
      // В каждом кластере активности — регламентные перерывы 10 минут в полный час
      // (кроме первого и последнего часа; обед для fallback-сотрудников неизвестен).
      const working = [];
      clusters.forEach((cluster, ci) => {
        const startMs = cluster.startMs;
        const endMs = Math.max(cluster.endMs, cluster.startMs + 60 * 1000);
        const startMin = (startMs - dayStartMs) / 60000;
        const endMin = (endMs - dayStartMs) / 60000;
        const breaks = regulationBreaks({
          startMin,
          endMin,
          lunchRangeMin: null,
          seed: hashString(op.id) + ci * 17,
        }).map(([a, b]) => [dayStartMs + a * 60000, dayStartMs + b * 60000]);
        const parts = subtractIntervals([startMs, endMs], breaks);
        if (!parts.length) working.push({ startMs, endMs, clusterIndex: ci });
        else for (const [s, e] of parts) working.push({ startMs: s, endMs: e, clusterIndex: ci });
      });
      op.intervals = working
        .map((iv) => ({
          ...iv,
          startMs: Math.max(dayStartMs, iv.startMs),
          endMs: Math.min(dayEndMs, iv.endMs),
        }))
        .filter((iv) => iv.endMs > iv.startMs);
      for (let i = 0; i < op.intervals.length; i += 1) {
        const cur = op.intervals[i];
        const next = op.intervals[i + 1];
        if (!next) {
          cur.offReason = 'shift_end';
          cur.offUntilMs = null;
          continue;
        }
        const gap = next.startMs - cur.endMs;
        if (next.clusterIndex === cur.clusterIndex) {
          cur.offReason = 'break';
          cur.isRegBreak = true;
          cur.offUntilMs = next.startMs;
          cur.offGapMs = gap;
        } else if (gap <= BREAK_FALLBACK_MAX_MS) {
          cur.offReason = 'break';
          cur.isRegBreak = false;
          cur.offUntilMs = next.startMs;
          cur.offGapMs = gap;
        } else {
          cur.offReason = 'shift_end';
          cur.offUntilMs = null;
        }
      }
      if (op.intervals.length) {
        op.intervals[0].onReason = 'shift_start';
        for (let i = 1; i < op.intervals.length; i += 1) {
          const prev = op.intervals[i - 1];
          op.intervals[i].onReason = (prev.offReason === 'break' || prev.offReason === 'lunch')
            ? (prev.offReason === 'lunch' ? 'lunch_end' : 'break_end')
            : 'shift_start';
        }
      }
    }
    // «Смены» для показа в таблице: объединяем интервалы, разделённые обедом/перерывом.
    const shifts = [];
    for (let i = 0; i < op.intervals.length; i += 1) {
      const iv = op.intervals[i];
      const prevIv = op.intervals[i - 1];
      const last = shifts[shifts.length - 1];
      if (last && prevIv && (prevIv.offReason === 'break' || prevIv.offReason === 'lunch')) {
        last.endMs = iv.endMs;
      } else {
        shifts.push({ startMs: iv.startMs, endMs: iv.endMs });
      }
    }
    op.shifts = shifts;
    op.onlineMs = op.intervals.reduce((sum, iv) => sum + (iv.endMs - iv.startMs), 0);
    delete op.activity;
  }

  // Реальная загрузка по срезам (для сравнения «факт vs симуляция»).
  for (const op of ops.values()) {
    if (op.premium) continue;
    const intervals = op.intervals;
    let maxW = 0;
    let activePolls = 0;
    let workSum = 0;
    for (const sample of op.realSamples) {
      const inWorkTime = intervals.some((iv) => sample.ms >= iv.startMs && sample.ms <= iv.endMs);
      if (!inWorkTime) continue;
      maxW = Math.max(maxW, sample.w);
      if (sample.active) {
        activePolls += 1;
        workSum += sample.w;
      }
    }
    op.stats.realMaxWork = maxW;
    op.stats.realActivePolls = activePolls;
    op.stats.realWorkSum = workSum;
    delete op.realSamples;
  }

  // Исключаем «Премиум поддержку» из пула распределения и подсчёта.
  let excludedCount = 0;
  for (const [id, op] of [...ops.entries()]) {
    if (op.premium) {
      excludedCount += 1;
      ops.delete(id);
    }
  }
  return { ops, excludedCount };
}

class EventHeap {
  constructor(cmp) {
    this.items = [];
    this.cmp = cmp;
  }

  get size() {
    return this.items.length;
  }

  push(item) {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.cmp(a[i], a[p]) < 0) {
        [a[i], a[p]] = [a[p], a[i]];
        i = p;
      } else break;
    }
  }

  pop() {
    const a = this.items;
    if (!a.length) return null;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let best = i;
        if (l < a.length && this.cmp(a[l], a[best]) < 0) best = l;
        if (r < a.length && this.cmp(a[r], a[best]) < 0) best = r;
        if (best === i) break;
        [a[i], a[best]] = [a[best], a[i]];
        i = best;
      }
    }
    return top;
  }
}

const EVENT_PRIORITY = {
  status_on: 0,
  answer: 1,
  status_off: 2,
  close: 3,
  arrival: 4,
  return: 5,
  timeout: 6,
};

function medianOf(values) {
  const list = values.filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

function averageOf(values) {
  const list = values.filter((v) => v != null && Number.isFinite(v));
  if (!list.length) return null;
  return list.reduce((a, b) => a + b, 0) / list.length;
}

function buildSessions(timings, day, dayStartMs, dayEndMs) {
  const bySession = new Map();
  for (const t of timings) {
    const chatId = String(t.id || '');
    if (!chatId) continue;
    const sid = `${chatId}:s${Number(t.session) || 1}`;
    if (!bySession.has(sid)) bySession.set(sid, []);
    bySession.get(sid).push(t);
  }
  const sessions = [];
  for (const [sid, recs] of bySession) {
    const sorted = [...recs].sort((a, b) => (
      (Number(a.operatorSegment) || 1) - (Number(b.operatorSegment) || 1)
      || (parseDistMs(a.takenAt) || 0) - (parseDistMs(b.takenAt) || 0)
    ));
    const first = sorted[0];
    const arrivalMs = parseDistMs(first.lineArrivalAt)
      ?? parseDistMs(first.sessionStartRaw)
      ?? parseDistMs(first.sessionStartAt)
      ?? parseDistMs(first.createdAt);
    if (arrivalMs == null) continue;
    const takenTimes = sorted.map((r) => parseDistMs(r.takenAt)).filter((x) => x != null).sort((a, b) => a - b);
    const answerTimes = sorted.map((r) => parseDistMs(r.answeredAt)).filter((x) => x != null).sort((a, b) => a - b);
    const takenMs = takenTimes[0] ?? null;
    const answeredMs = answerTimes[0] ?? null;
    // Конец сессии: sessionEndRaw/sessionEndAt (одинаков для всех сегментов сессии),
    // иначе максимальный segmentEnd/closedAt/lastMessageAt.
    const sessionEndTimes = sorted
      .map((r) => parseDistMs(r.sessionEndRaw) ?? parseDistMs(r.sessionEndAt))
      .filter((x) => x != null);
    let endMs = sessionEndTimes.length ? Math.max(...sessionEndTimes) : null;
    if (endMs == null) {
      const ends = [];
      for (const r of sorted) {
        for (const key of ['segmentEndAt', 'segmentEndRaw', 'closedAt', 'lastMessageAt']) {
          const ms = parseDistMs(r[key]);
          if (ms != null) ends.push(ms);
        }
      }
      endMs = ends.length ? Math.max(...ends) : null;
    }
    const operatorId = first.operatorUuid ? String(first.operatorUuid) : null;
    const operatorName = String(first.operatorName || '').trim();
    const chatId = String(first.id || '');
    const sessionNo = Number(first.session) || 1;
    sessions.push({
      sid,
      chatId,
      uuid: String(first.uuid || ''),
      session: sessionNo,
      resumed: Boolean(first.resumed) || sessionNo > 1,
      arrivalMs,
      takenMs,
      answeredMs,
      endMs,
      operatorId,
      operatorName,
      operatorDept: first.operatorDept || '',
      status: first.status || '',
      noReply: Boolean(first.noReply),
      withinDay: arrivalMs >= dayStartMs && arrivalMs < dayEndMs,
    });
  }
  sessions.sort((a, b) => a.arrivalMs - b.arrivalMs || a.sid.localeCompare(b.sid));
  return sessions;
}

function serviceDurations(session) {
  const heldMs = session.takenMs != null && session.endMs != null
    ? Math.max(0, session.endMs - session.takenMs)
    : null;
  let answerDelayMs;
  if (session.takenMs != null && session.answeredMs != null && session.answeredMs >= session.takenMs) {
    answerDelayMs = session.answeredMs - session.takenMs;
  } else if (heldMs != null) {
    answerDelayMs = Math.min(Math.max(15 * 1000, heldMs * 0.25), 120 * 1000);
  } else {
    answerDelayMs = 60 * 1000;
  }
  let workAfterAnswerMs;
  if (session.answeredMs != null && session.endMs != null && session.endMs > session.answeredMs) {
    workAfterAnswerMs = session.endMs - session.answeredMs;
  } else if (heldMs != null) {
    workAfterAnswerMs = Math.max(15 * 1000, heldMs - answerDelayMs);
  } else {
    workAfterAnswerMs = 5 * 60 * 1000;
  }
  return {
    answerDelayMs: Math.max(1000, Math.round(answerDelayMs)),
    workAfterAnswerMs: Math.max(1000, Math.round(workAfterAnswerMs)),
  };
}

const STATUS_ON_TITLES = {
  shift_start: 'Вышел на смену',
  break_end: 'Вернулся после перерыва',
  lunch_end: 'Вернулся с обеда',
};
const STATUS_ON_SHORT = {
  shift_start: 'Начало смены',
  break_end: 'Конец перерыва',
  lunch_end: 'Конец обеда',
};
const STATUS_OFF_TITLES = {
  shift_end: 'Завершил смену',
  break: 'Ушёл на перерыв',
  lunch: 'Ушёл на обед',
};
const STATUS_OFF_SHORT = {
  shift_end: 'Конец смены',
  break: 'Перерыв',
  lunch: 'Обед',
};

/**
 * Прогоняет симуляцию автораспределения за выбранный день и линию.
 * @returns {object} { ok, day, lineKey, logs, summary, checks, operators, ... }
 */
export function simulateChatDistribution(dataset, { lineKey, day, priorityWaitMs = DISTRIBUTION_PRIORITY_TIMEOUT_MS } = {}) {
  const chats = dataset?.chats || {};
  const lines = distributionLines(dataset);
  const resolvedLineKey = lineKey || chats.line?.folder || chats.line?.key || lines[0]?.folder || '';
  const ld = lineChatData(dataset, resolvedLineKey);
  const lineMeta = lines.find((l) => (l.folder || l.key) === resolvedLineKey) || chats.line || null;
  const dayStartMs = mskDayStartMs(day);
  if (dayStartMs == null) {
    return { ok: false, day, lineKey: resolvedLineKey, message: 'Некорректная дата' };
  }
  const dayEndMs = dayStartMs + DAY_MS;
  const timings = (ld.chatTimings || []).filter((t) => t.day === day);
  const snapshots = (ld.snapshots || []).filter((s) => s.day === day && s.source === 'live');

  const { ops, excludedCount } = buildAvailability({
    dataset, day, dayStartMs, dayEndMs, timings, snapshots,
  });
  const hasRealtime = (ld.snapshots || []).some((s) => s.day === day && s.source === 'live')
    || timings.some((t) => parseDistMs(t.answeredAt) != null);
  if (!timings.length) {
    return {
      ok: false,
      day,
      lineKey: resolvedLineKey,
      lineName: lineMeta?.name || resolvedLineKey,
      message: 'За выбранный день нет живых таймингов чатов — симуляция возможна только по дням с фоновыми срезами «Чатов».',
    };
  }

  // --- Сессии и задания симуляции
  const sessions = buildSessions(timings, day, dayStartMs, dayEndMs);
  const sessionsByChat = new Map();
  for (const s of sessions) {
    if (!sessionsByChat.has(s.chatId)) sessionsByChat.set(s.chatId, []);
    sessionsByChat.get(s.chatId).push(s);
  }
  for (const list of sessionsByChat.values()) list.sort((a, b) => a.session - b.session);

  const jobs = [];
  const jobBySid = new Map();
  let jobSeq = 0;
  for (const s of sessions) {
    if (!s.withinDay) continue;
    const { answerDelayMs, workAfterAnswerMs } = serviceDurations(s);
    const job = {
      id: `j${++jobSeq}`,
      sid: s.sid,
      chatId: s.chatId,
      uuid: s.uuid,
      session: s.session,
      resumed: s.resumed,
      kind: (s.resumed || s.session > 1) ? 'return' : 'new',
      arrivalMs: s.arrivalMs,
      arrivedAt: s.arrivalMs,
      returnArrivedAt: null,
      state: 'new',
      opId: null,
      prevOwnerId: null,
      ownerOnShift: null,
      answerDelayMs,
      workAfterAnswerMs,
      realOpId: s.operatorId || (s.operatorName ? `name:${normName(s.operatorName)}` : null),
      realWaitMs: s.takenMs != null ? Math.max(0, s.takenMs - s.arrivalMs) : null,
      priorityDeadline: null,
      priorityTimedOut: false,
      priorityReleased: false,
      sessionInfo: s,
      prevJob: null,
      nextJob: null,
      gapMs: 0,
    };
    jobs.push(job);
    jobBySid.set(s.sid, job);
  }
  // Связываем сессии одного чата: возврат клиента после закрытия предыдущей сессии.
  for (const list of sessionsByChat.values()) {
    for (let i = 0; i < list.length; i += 1) {
      const curSession = list[i];
      const curJob = jobBySid.get(curSession.sid);
      if (!curJob) continue;
      const prevSession = list[i - 1] || null;
      if (prevSession) {
        const prevJob = jobBySid.get(prevSession.sid) || null;
        if (prevJob) {
          curJob.prevJob = prevJob;
          prevJob.nextJob = curJob;
          const realPrevEnd = prevSession.endMs ?? prevSession.arrivalMs;
          curJob.gapMs = Math.max(0, curSession.arrivalMs - realPrevEnd);
          curJob.realPrevOpId = prevSession.operatorId
            || (prevSession.operatorName ? `name:${normName(prevSession.operatorName)}` : null);
          curJob.realPrevOpName = prevSession.operatorName || '';
        } else {
          // Предыдущая сессия началась до симуляционного дня — владельца берём из факта.
          curJob.realPrevOpId = prevSession.operatorId
            || (prevSession.operatorName ? `name:${normName(prevSession.operatorName)}` : null);
          curJob.realPrevOpName = prevSession.operatorName || '';
        }
      }
    }
  }

  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const resolveOp = (id) => (id && ops.get(id)) || null;
  // Сопоставим name-id с uuid-id, если оператор известен в срезах только по имени.
  for (const job of jobs) {
    if (job.realOpId && !ops.has(job.realOpId) && job.realOpId.startsWith('name:')) job.realOpId = null;
    if (job.realPrevOpId && !ops.has(job.realPrevOpId) && job.realPrevOpId.startsWith('name:')) job.realPrevOpId = null;
  }

  // --- Журнал событий
  const logs = [];
  let logSeq = 0;
  const addLog = (atMs, type, data) => {
    logSeq += 1;
    const counts = queueCounts();
    logs.push({ seq: logSeq, atMs, time: fmtClockSeconds(atMs), type, ...counts, ...data });
  };

  const heap = new EventHeap((x, y) => (
    x.atMs - y.atMs
    || EVENT_PRIORITY[x.type] - EVENT_PRIORITY[y.type]
    || x.seq - y.seq
  ));
  let evSeq = 0;
  const pushEvent = (atMs, type, data) => {
    if (atMs == null || atMs < dayStartMs || atMs >= dayEndMs) return;
    evSeq += 1;
    heap.push({ atMs, type, seq: evSeq, ...data });
  };

  // События рабочего статуса
  for (const op of ops.values()) {
    for (const iv of op.intervals) {
      pushEvent(iv.startMs, 'status_on', {
        opId: op.id,
        onReason: iv.onReason || 'shift_start',
        intervalEndMs: iv.endMs,
      });
      pushEvent(iv.endMs, 'status_off', {
        opId: op.id,
        offReason: iv.offReason || 'shift_end',
        offUntilMs: iv.offUntilMs ?? null,
        offGapMs: iv.offGapMs ?? null,
        regBreak: Boolean(iv.isRegBreak),
      });
    }
  }
  // Стартовые события чатов: новые чаты — поступление, возвраты без предыдущей сессии в дне — возврат.
  for (const job of jobs) {
    if (job.prevJob) continue;
    if (job.resumed || job.session > 1) pushEvent(job.arrivalMs, 'return', { jobId: job.id, initial: true });
    else pushEvent(job.arrivalMs, 'arrival', { jobId: job.id });
  }

  const genQueue = [];
  const priorityQueue = [];
  let maxQueueLen = 0;
  let maxQueueAtMs = null;
  const queueLenNow = () => genQueue.length + priorityQueue.length;
  // «Чаты к обработке»: новые, ещё не взятые в работу, и возвраты клиентов,
  // ожидающие выдачи (приоритетно у своего сотрудника или в общей очереди).
  const queueCounts = () => {
    let queueNew = 0;
    let queueReturned = priorityQueue.length;
    for (const job of genQueue) {
      if (job.kind === 'return') queueReturned += 1;
      else queueNew += 1;
    }
    return { queueNew, queueReturned };
  };
  const noteQueue = (atMs) => {
    const len = queueLenNow();
    if (len > maxQueueLen) {
      maxQueueLen = len;
      maxQueueAtMs = atMs;
    }
  };

  // Счётчики проверок и итогов
  const violations = {
    assignOffShift: 0,
    assignWithPending: 0,
    fifo: 0,
    priorityOverTimeout: 0,
    balance: 0,
  };
  let balanceAcrossOpsCount = 0;
  const priorityStats = {
    total: 0,
    toOwner: 0,
    timedOut: 0,
    timedOutReassigned: 0,
    timedOutQueued: 0,
    timedOutOwnerLater: 0,
    ownerOffShift: 0,
    ownerUnknown: 0,
    releasedByStatus: 0,
    ownerWaitingAtEnd: 0,
  };
  const assignWaits = [];
  const realWaits = [];
  let opMatchCount = 0;
  let opComparableCount = 0;
  const opById = ops;

  const isFree = (op) => Boolean(op && op.onShift && op.pending === 0);
  const isOnShiftAt = (op, ms) => op.intervals.some((iv) => ms >= iv.startMs && ms < iv.endMs);
  const avgAnswerMs = (op) => (
    op.stats.answered > 0 ? op.stats.answerDelaySumMs / op.stats.answered : Infinity
  );
  // Балансировка выдачи: приоритет у того, кто обработал (ответил) меньше чатов;
  // при равенстве — кто быстрее отвечает (меньше среднее время первого ответа),
  // затем меньше чатов в работе и дольше без выдачи.
  const compareFreeOps = (a, b) => {
    if (a.stats.answered !== b.stats.answered) return a.stats.answered - b.stats.answered;
    const speedA = avgAnswerMs(a);
    const speedB = avgAnswerMs(b);
    if (speedA !== speedB) return speedA - speedB;
    if (a.inWork !== b.inWork) return a.inWork - b.inWork;
    const lastA = a.lastAssignedAt ?? 0;
    const lastB = b.lastAssignedAt ?? 0;
    if (lastA !== lastB) return lastA - lastB;
    return String(a.name).localeCompare(String(b.name), 'ru');
  };
  const pickBestFree = (list) => list.slice().sort(compareFreeOps)[0];

  const touchInWork = (op, atMs) => {
    if (op.inWorkSince != null) {
      op.inWorkAreaMs += op.inWork * Math.max(0, atMs - op.inWorkSince);
    }
    op.inWorkSince = atMs;
  };
  const setInWork = (op, next, atMs) => {
    touchInWork(op, atMs);
    op.inWork = next;
    op.stats.maxInWork = Math.max(op.stats.maxInWork, next);
  };

  let lastTrigger = null;

  const assignJob = (job, op, ev, reason, extra = {}) => {
    const prevChatId = job.prevAnswerChatId || extra.prevChatId || null;
    const processedBefore = op.stats.answered;
    job.state = 'assigned';
    job.everAssigned = true;
    job.opId = op.id;
    job.assignedAt = ev.atMs;
    job.assignReason = reason;
    op.pending += 1;
    op.pendingJobId = job.id;
    op.lastAssignedAt = ev.atMs;
    setInWork(op, op.inWork + 1, ev.atMs);
    op.stats.assigned += 1;
    op.assignedInInterval += 1;
    if (reason === 'priority') {
      op.stats.priorityAssigned += 1;
    }
    const waitMs = Math.max(0, ev.atMs - job.arrivedAt);
    assignWaits.push(waitMs);
    if (!isOnShiftAt(op, ev.atMs)) violations.assignOffShift += 1;
    if (extra.pendingBefore > 0) violations.assignWithPending += 1;
    if (job.realOpId) {
      opComparableCount += 1;
      if (job.realOpId === op.id) opMatchCount += 1;
    }
    // Текст причины выдачи
    let detail = '';
    if (reason === 'priority') {
      detail = `приоритетный возврат · ждал ${fmtDistWait(waitMs)}`;
    } else if (reason === 'after_timeout') {
      detail = `после снятия приоритета · ждал ${fmtDistWait(waitMs)}`;
    } else if (reason === 'after_answer') {
      detail = prevChatId
        ? `после ответа на #${prevChatId}${waitMs > 1000 ? ` · ожидал ${fmtDistWait(waitMs)}` : ''}`
        : `после ответа на предыдущий чат${waitMs > 1000 ? ` · ожидал ${fmtDistWait(waitMs)}` : ''}`;
    } else if (reason === 'status_on' || (op.assignedInInterval === 1 && reason !== 'after_answer' && reason !== 'return')) {
      detail = `первый чат после включения рабочего статуса${waitMs > 1000 ? ` · ждал ${fmtDistWait(waitMs)}` : ''}`;
    } else if (reason === 'return') {
      detail = waitMs > 1000
        ? `возврат клиента · ожидал ${fmtDistWait(waitMs)}`
        : 'возврат клиента · сразу свободному сотруднику';
    } else {
      detail = waitMs > 1000 ? `из очереди · ожидал ${fmtDistWait(waitMs)}` : 'сразу при поступлении';
    }
    let short = 'Выдан новый';
    if (reason === 'priority') short = 'Выдан после клиента';
    else if (reason === 'after_timeout' || job.kind === 'return') short = 'Назначен от другого';
    addLog(ev.atMs, 'assign', {
      category: 'assign',
      tone: reason === 'priority' ? 'priority' : reason === 'after_timeout' ? 'timeout' : 'assign',
      short,
      opId: op.id,
      opName: op.name,
      inWork: op.inWork,
      chatId: job.chatId,
      chatUuid: job.uuid || null,
      jobId: job.id,
      session: job.session,
      reason,
      waitMs,
      answeredBefore: processedBefore,
      queueLen: queueLenNow(),
      title: `Выдать из очереди чат #${job.chatId}`,
      detail: `${detail} · обработано ${processedBefore}`,
    });
    const answerAt = ev.atMs + job.answerDelayMs;
    const closeAt = answerAt + job.workAfterAnswerMs;
    job.answerAt = answerAt;
    job.closeAt = closeAt;
    pushEvent(answerAt, 'answer', { jobId: job.id, opId: op.id });
    pushEvent(closeAt, 'close', { jobId: job.id, opId: op.id });
    if (job.timedOutMeta && job.timedOutMeta.state === 'queued') {
      if (job.timedOutMeta.ownerId && job.timedOutMeta.ownerId === op.id) {
        job.timedOutMeta.state = 'reassigned_owner';
      } else {
        job.timedOutMeta.state = 'reassigned';
      }
      job.timedOutMeta.reassignedTo = op.name;
    }
  };

  const dispatch = (ev, trigger) => {
    lastTrigger = trigger || null;
    for (let guard = 0; guard < 100000; guard += 1) {
      const freeOps = [];
      for (const op of opById.values()) if (isFree(op)) freeOps.push(op);
      if (!freeOps.length) break;
      // 1) Приоритетные возвраты для освободившихся владельцев
      let pick = null;
      for (const p of priorityQueue) {
        const owner = opById.get(p.ownerId);
        if (!owner || !isFree(owner)) continue;
        if (!pick || p.deadline < pick.deadline || (p.deadline === pick.deadline && p.job.arrivedAt < pick.job.arrivedAt)) {
          pick = p;
        }
      }
      if (pick) {
        priorityQueue.splice(priorityQueue.indexOf(pick), 1);
        const owner = opById.get(pick.ownerId);
        const pendingBefore = owner.pending;
        assignJob(pick.job, owner, ev, 'priority', { pendingBefore, prevChatId: pick.job.prevAnswerChatId });
        continue;
      }
      // 2) Общая очередь — самому разгруженному из свободных, самый старый чат
      if (!genQueue.length) break;
      genQueue.sort((a, b) => a.arrivedAt - b.arrivedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const minArrived = genQueue[0].arrivedAt;
      const job = genQueue.shift();
      if (job.arrivedAt > minArrived) violations.fifo += 1;
      const op = pickBestFree(freeOps);
      const minAnswered = Math.min(...freeOps.map((o) => o.stats.answered));
      if (op.stats.answered > minAnswered) violations.balance += 1;
      if (freeOps.some((o) => o.id !== op.id && o.stats.answered > op.stats.answered)) {
        balanceAcrossOpsCount += 1;
      }
      const pendingBefore = op.pending;
      let reason;
      if (job.priorityTimedOut) {
        reason = 'after_timeout';
      } else if (lastTrigger?.type === 'answer' && lastTrigger.opId === op.id) {
        reason = 'after_answer';
      } else if (lastTrigger?.type === 'status_on' && lastTrigger.opId === op.id) {
        reason = 'status_on';
      } else if (job.returnArrivedAt != null && job.returnArrivedAt === ev.atMs) {
        reason = 'return';
      } else if (lastTrigger?.type === 'arrival' && job.arrivedAt === ev.atMs) {
        reason = 'arrival';
      } else {
        reason = 'queue';
      }
      assignJob(job, op, ev, reason, {
        pendingBefore,
        prevChatId: lastTrigger?.type === 'answer' && lastTrigger.opId === op.id
          ? lastTrigger.chatId
          : job.prevAnswerChatId || null,
      });
    }
  };

  const releasePriorityForOp = (op, ev, reasonKey) => {
    for (let i = priorityQueue.length - 1; i >= 0; i -= 1) {
      const p = priorityQueue[i];
      if (p.ownerId !== op.id) continue;
      priorityQueue.splice(i, 1);
      const job = p.job;
      job.state = 'queue';
      job.priorityReleased = true;
      job.arrivedAt = p.returnArrivedAt;
      genQueue.push(job);
      addLog(ev.atMs, 'priority_release', {
        category: 'timeout',
        tone: 'timeout',
        short: 'Приоритет снят',
        opId: op.id,
        opName: op.name,
        inWork: op.inWork,
        chatId: job.chatId,
        chatUuid: job.uuid || null,
        jobId: job.id,
        title: `Приоритет снят: чат #${job.chatId}`,
        detail: `${op.name}: ${reasonKey === 'lunch' ? 'ушёл на обед' : reasonKey === 'break' ? 'перерыв' : 'смена завершена'} — чат возвращён в общую очередь (ждал ${fmtDistWait(ev.atMs - p.returnArrivedAt)})`,
      });
      noteQueue(ev.atMs);
    }
  };

  const handleReturn = (job, ev) => {
    const prevOwnerId = job.prevJob ? job.prevJob.opId : job.realPrevOpId;
    const owner = resolveOp(prevOwnerId);
    job.returnArrivedAt = ev.atMs;
    job.arrivedAt = ev.atMs;
    job.state = 'priority';
    if (owner && owner.onShift) {
      job.prevOwnerId = owner.id;
      job.priorityOwnerId = owner.id;
      const deadline = ev.atMs + priorityWaitMs;
      job.priorityDeadline = deadline;
      priorityQueue.push({
        job,
        ownerId: owner.id,
        deadline,
        returnArrivedAt: ev.atMs,
      });
      job.timedOutMeta = { state: 'waiting' };
      addLog(ev.atMs, 'return', {
        category: 'return',
        tone: 'return',
        short: 'Клиент ответил',
        opId: owner.id,
        opName: owner.name,
        inWork: owner.inWork,
        chatId: job.chatId,
        chatUuid: job.uuid || null,
        jobId: job.id,
        session: job.session,
        deadlineMs: deadline,
        title: `Клиент вернулся: чат #${job.chatId}`,
        detail: `клиент вернулся — приоритет для ${owner.name} · ожидание до ${fmtClockSeconds(deadline)}${job.session > 1 ? ` · сессия ${job.session}` : ''}`,
      });
      noteQueue(ev.atMs);
      pushEvent(deadline, 'timeout', { jobId: job.id, ownerId: owner.id });
    } else {
      job.prevOwnerId = owner?.id || null;
      job.state = 'queue';
      genQueue.push(job);
      addLog(ev.atMs, 'return', {
        category: 'return',
        tone: 'return',
        short: 'Клиент ответил',
        opId: owner?.id || null,
        opName: owner?.name || job.realPrevOpName || null,
        inWork: owner ? owner.inWork : null,
        chatId: job.chatId,
        chatUuid: job.uuid || null,
        jobId: job.id,
        session: job.session,
        title: `Клиент вернулся: чат #${job.chatId}`,
        detail: owner
          ? `${owner.name} не на смене — чат в общей очереди`
          : job.realPrevOpName
            ? `${job.realPrevOpName} не на смене — чат в общей очереди`
            : 'изначальный сотрудник не определён — чат в общей очереди',
      });
      noteQueue(ev.atMs);
    }
    dispatch(ev, { type: 'return', jobId: job.id });
  };

  // --- Основной цикл событий
  while (heap.size) {
    const ev = heap.pop();
    if (ev.type === 'status_on') {
      const op = opById.get(ev.opId);
      if (!op) continue;
      op.onShift = true;
      op.assignedInInterval = 0;
      const reason = ev.onReason || 'shift_start';
      addLog(ev.atMs, 'status_on', {
        category: 'status',
        tone: 'status',
        short: STATUS_ON_SHORT[reason] || 'Статус включён',
        opId: op.id,
        opName: op.name,
        inWork: op.inWork,
        statusReason: reason,
        title: STATUS_ON_TITLES[reason] || 'Рабочий статус включён',
        detail: `рабочий статус включён${op.pending ? ' · есть неотвеченный чат' : ''}`,
      });
      dispatch(ev, { type: 'status_on', opId: op.id, atMs: ev.atMs });
    } else if (ev.type === 'status_off') {
      const op = opById.get(ev.opId);
      if (!op) continue;
      op.onShift = false;
      const reason = ev.offReason || 'shift_end';
      let offDetail;
      if (reason === 'lunch') {
        offDetail = `обед${ev.offUntilMs ? ` до ${fmtDistClock(ev.offUntilMs)}` : ''} · рабочий статус выключен${op.pending ? ' · есть неотвеченный чат' : ''}`;
      } else if (reason === 'break' && ev.regBreak) {
        offDetail = `регламентный перерыв${ev.offGapMs ? ` ${fmtDistWait(ev.offGapMs)}` : ''}${ev.offUntilMs ? ` до ${fmtDistClock(ev.offUntilMs)}` : ''} · рабочий статус выключен${op.pending ? ' · есть неотвеченный чат' : ''}`;
      } else if (reason === 'break') {
        offDetail = `перерыв в активности${ev.offUntilMs ? ` до ${fmtDistClock(ev.offUntilMs)}` : ''} · рабочий статус выключен${op.pending ? ' · есть неотвеченный чат' : ''}`;
      } else {
        offDetail = `рабочий статус выключен${op.pending ? ' · есть неотвеченный чат' : ''}`;
      }
      addLog(ev.atMs, 'status_off', {
        category: 'status',
        tone: 'status',
        short: STATUS_OFF_SHORT[reason] || 'Статус выключен',
        opId: op.id,
        opName: op.name,
        inWork: op.inWork,
        statusReason: reason,
        title: STATUS_OFF_TITLES[reason] || 'Рабочий статус выключен',
        detail: offDetail,
      });
      releasePriorityForOp(op, ev, reason);
      dispatch(ev, { type: 'status_off', opId: op.id });
    } else if (ev.type === 'arrival') {
      const job = jobById.get(ev.jobId);
      if (!job) continue;
      job.state = 'queue';
      job.arrivedAt = ev.atMs;
      genQueue.push(job);
      const hadFree = [...opById.values()].some(isFree);
      dispatch(ev, { type: 'arrival', atMs: ev.atMs });
      if (!hadFree && job.state === 'queue') {
        addLog(ev.atMs, 'queued', {
          category: 'queue',
          tone: 'queue',
          short: 'В очереди',
          opId: null,
          opName: null,
          inWork: null,
          chatId: job.chatId,
          chatUuid: job.uuid || null,
          jobId: job.id,
          queueLen: queueLenNow(),
          title: `Чат #${job.chatId} встал в очередь`,
          detail: `нет свободных сотрудников · в очереди: ${queueLenNow()}`,
        });
      }
      noteQueue(ev.atMs);
    } else if (ev.type === 'return') {
      const job = jobById.get(ev.jobId);
      if (!job) continue;
      handleReturn(job, ev);
    } else if (ev.type === 'answer') {
      const job = jobById.get(ev.jobId);
      const op = opById.get(ev.opId);
      if (!job || !op) continue;
      job.state = 'answered';
      job.answeredAt = ev.atMs;
      op.pending = Math.max(0, op.pending - 1);
      if (op.pendingJobId === job.id) op.pendingJobId = null;
      op.stats.answered += 1;
      if (job.assignedAt != null) op.stats.answerDelaySumMs += Math.max(0, ev.atMs - job.assignedAt);
      job.prevAnswerChatId = job.chatId;
      addLog(ev.atMs, 'answer', {
        category: 'answer',
        tone: 'answer',
        short: 'Ответ клиенту',
        opId: op.id,
        opName: op.name,
        inWork: op.inWork,
        chatId: job.chatId,
        chatUuid: job.uuid || null,
        jobId: job.id,
        title: `Ответил в чате #${job.chatId}`,
        detail: `оператор ответил — чат перешёл в «Отвеченные»${op.pending === 0 ? ' · можно выдавать следующий' : ''}`,
      });
      dispatch(ev, { type: 'answer', opId: op.id, chatId: job.chatId, atMs: ev.atMs });
    } else if (ev.type === 'close') {
      const job = jobById.get(ev.jobId);
      const op = opById.get(ev.opId);
      if (!job || !op) continue;
      job.state = 'closed';
      job.closedAt = ev.atMs;
      setInWork(op, Math.max(0, op.inWork - 1), ev.atMs);
      op.stats.closed += 1;
      job.wasPriorityTimedOut = job.priorityTimedOut;
      addLog(ev.atMs, 'close', {
        category: 'close',
        tone: 'close',
        short: 'Чат закрыт',
        opId: op.id,
        opName: op.name,
        inWork: op.inWork,
        chatId: job.chatId,
        chatUuid: job.uuid || null,
        jobId: job.id,
        title: `Чат #${job.chatId} завершён`,
        detail: job.nextJob ? 'закрыт · при возврате клиента чат получит приоритет у этого сотрудника' : 'закрыт',
      });
      if (job.nextJob) {
        const next = job.nextJob;
        const returnAt = ev.atMs + (next.gapMs || 0);
        next.plannedReturnAt = returnAt;
        pushEvent(returnAt, 'return', { jobId: next.id });
      }
    } else if (ev.type === 'timeout') {
      const idx = priorityQueue.findIndex((p) => p.job.id === ev.jobId);
      if (idx < 0) continue;
      const p = priorityQueue.splice(idx, 1)[0];
      const job = p.job;
      const owner = opById.get(p.ownerId);
      const waited = ev.atMs - p.returnArrivedAt;
      if (waited > priorityWaitMs + 5) violations.priorityOverTimeout += 1;
      job.state = 'queue';
      job.priorityTimedOut = true;
      job.timedOutMeta = { state: 'queued', ownerId: p.ownerId };
      genQueue.push(job);
      if (owner) owner.stats.priorityLost += 1;
      addLog(ev.atMs, 'priority_timeout', {
        category: 'timeout',
        tone: 'timeout',
        short: 'Таймаут приоритета',
        opId: owner?.id || null,
        opName: owner?.name || null,
        inWork: owner ? owner.inWork : null,
        chatId: job.chatId,
        chatUuid: job.uuid || null,
        jobId: job.id,
        waitMs: waited,
        title: `Ожидание > 1 мин: чат #${job.chatId} снят с приоритета`,
        detail: `${owner?.name || 'Сотрудник'} не освободился за ${fmtDistWait(waited)} (в работе: ${owner ? owner.inWork : '—'}) · чат передан в общую очередь`,
      });
      noteQueue(ev.atMs);
      dispatch(ev, { type: 'timeout', jobId: job.id });
    }
  }

  // --- Итоги
  for (const job of jobs) {
    if (job.realWaitMs != null) realWaits.push(job.realWaitMs);
  }
  const queuedAtEnd = genQueue.length;
  const priorityAtEnd = priorityQueue.length;
  const notClosed = jobs.filter((j) => j.state !== 'closed');
  const closedCount = jobs.length - notClosed.length;
  const answeredCount = jobs.filter((j) => j.state === 'answered' || j.state === 'closed').length;

  // Возвраты клиентов: что решил бот по каждому возврату.
  const priorityReturns = [];
  for (const job of jobs) {
    if (job.returnArrivedAt == null) continue;
    const ownerId = job.priorityOwnerId || job.prevOwnerId || job.prevRealOpId || null;
    const owner = ownerId ? opById.get(ownerId) : null;
    const assignedOp = job.opId ? opById.get(job.opId) : null;
    const assignedOther = Boolean(job.opId && ownerId && job.opId !== ownerId);
    let outcome;
    if (!job.priorityOwnerId) {
      if (owner) outcome = job.opId ? 'owner_off_assigned' : 'owner_off_waiting';
      else outcome = job.opId ? 'owner_unknown_assigned' : 'owner_unknown_waiting';
    } else if (job.priorityTimedOut) {
      if (assignedOther) outcome = 'timed_out_other';
      else if (job.opId) outcome = 'timed_out_owner_later';
      else outcome = 'timed_out_waiting';
    } else if (job.priorityReleased) {
      outcome = job.opId ? 'released_assigned' : 'released_waiting';
    } else if (job.opId === job.priorityOwnerId) {
      outcome = 'owner';
    } else {
      outcome = 'owner_waiting';
    }
    priorityReturns.push({
      atMs: job.returnArrivedAt,
      time: fmtClockSeconds(job.returnArrivedAt),
      chatId: job.chatId,
      uuid: job.uuid || '',
      session: job.session,
      ownerId,
      ownerName: owner?.name || job.realPrevOpName || null,
      assignedOpId: job.opId || null,
      assignedOpName: assignedOp?.name || null,
      assignedOther,
      outcome,
      waitMs: job.returnArrivedAt != null && job.assignedAt != null ? Math.max(0, job.assignedAt - job.returnArrivedAt) : null,
      deadlineMs: job.priorityDeadline || null,
    });
  }
  priorityReturns.sort((a, b) => a.atMs - b.atMs);
  priorityStats.total = priorityReturns.length;
  priorityStats.toOwner = priorityReturns.filter((r) => r.outcome === 'owner').length;
  priorityStats.timedOut = priorityReturns.filter((r) => r.outcome.startsWith('timed_out')).length;
  priorityStats.timedOutReassigned = priorityReturns.filter((r) => r.outcome === 'timed_out_other').length;
  priorityStats.timedOutOwnerLater = priorityReturns.filter((r) => r.outcome === 'timed_out_owner_later').length;
  priorityStats.timedOutQueued = priorityReturns.filter((r) => r.outcome === 'timed_out_waiting').length;
  priorityStats.releasedByStatus = priorityReturns.filter((r) => r.outcome.startsWith('released')).length;
  priorityStats.ownerOffShift = priorityReturns.filter((r) => r.outcome.startsWith('owner_off')).length;
  priorityStats.ownerUnknown = priorityReturns.filter((r) => r.outcome.startsWith('owner_unknown')).length;
  priorityStats.ownerWaitingAtEnd = priorityReturns.filter((r) => r.outcome === 'owner_waiting').length;
  const priorityWaitingToOwner = priorityStats.ownerWaitingAtEnd;

  // Time-weighted средняя загрузка = площадь «чатов в работе» / время онлайн.
  for (const op of opById.values()) {
    touchInWork(op, dayEndMs);
    op.avgInWork = op.onlineMs > 0 ? op.inWorkAreaMs / op.onlineMs : 0;
    op.realAvgWork = op.stats.realActivePolls > 0
      ? op.stats.realWorkSum / op.stats.realActivePolls
      : null;
  }

  const sortedLogs = logs.slice().sort((a, b) => a.seq - b.seq);
  const sortedAssignWaits = assignWaits.slice().sort((a, b) => a - b);
  const waitP90 = sortedAssignWaits.length
    ? sortedAssignWaits[Math.min(sortedAssignWaits.length - 1, Math.floor(sortedAssignWaits.length * 0.9))]
    : null;

  const realAvgWait = averageOf(realWaits);
  const simAvgWait = averageOf(assignWaits);
  const opMatchPct = opComparableCount ? Math.round((opMatchCount / opComparableCount) * 100) : null;

  const operators = [...opById.values()]
    .filter((op) => op.intervals.length || op.stats.assigned || op.stats.realTakenCount)
    .map((op) => ({
      id: op.id,
      name: op.name,
      group: op.group || op.dept || '',
      position: op.position || '',
      source: op.source,
      shifts: op.shifts,
      intervals: op.intervals,
      onlineMs: op.onlineMs,
      assigned: op.stats.assigned,
      answered: op.stats.answered,
      closed: op.stats.closed,
      avgAnswerMs: op.stats.answered > 0 ? op.stats.answerDelaySumMs / op.stats.answered : null,
      priorityAssigned: op.stats.priorityAssigned,
      priorityLost: op.stats.priorityLost,
      maxInWork: op.stats.maxInWork,
      avgInWork: op.avgInWork,
      realTakenCount: op.stats.realTakenCount,
      realMaxWork: op.stats.realMaxWork,
      realAvgWork: op.realAvgWork,
    }))
    .sort((a, b) => b.assigned - a.assigned || String(a.name).localeCompare(String(b.name), 'ru'));

  const queueAssignments = sortedLogs.filter((l) => l.type === 'assign');
  const waitedMoreThanMinute = queueAssignments.filter((l) => (l.waitMs || 0) > 60 * 1000).length;
  const waitedInQueue = queueAssignments.filter((l) => l.reason === 'queue' || l.reason === 'after_timeout' || (l.reason === 'arrival' && (l.waitMs || 0) > 1000)).length;

  const summary = {
    day,
    lineKey: resolvedLineKey,
    lineName: lineMeta?.name || resolvedLineKey,
    periodStartMs: dayStartMs,
    periodEndMs: dayEndMs,
    priorityWaitMs,
    realtime: hasRealtime,
    totalJobs: jobs.length,
    newChats: jobs.filter((j) => !j.resumed && j.session === 1).length,
    clientReturns: jobs.filter((j) => j.resumed || j.session > 1).length,
    assigned: queueAssignments.length,
    answered: answeredCount,
    closed: closedCount,
    openAtEnd: notClosed.length,
    queuedAtEnd,
    priorityAtEnd,
    priorityWaitingToOwner,
    avgWaitMs: simAvgWait,
    medianWaitMs: medianOf(assignWaits),
    maxWaitMs: sortedAssignWaits.length ? sortedAssignWaits[sortedAssignWaits.length - 1] : null,
    p90WaitMs: waitP90,
    waitedMoreThanMinute,
    waitedInQueue,
    maxQueueLen,
    maxQueueAtMs,
    operatorsTotal: operators.length,
    operatorsSchedule: operators.filter((o) => o.source === 'schedule').length,
    operatorsFromChats: operators.filter((o) => o.source === 'chats').length,
    operatorsExcluded: excludedCount,
    balanceAcrossOpsCount,
    priority: { ...priorityStats },
    real: {
      sessions: jobs.length,
      avgWaitMs: realAvgWait,
      medianWaitMs: medianOf(realWaits),
      maxWaitMs: realWaits.length ? Math.max(...realWaits) : null,
      opMatchPct,
      opMatchCount,
      opComparableCount,
    },
  };

  const priority = summary.priority;
  const checks = [
    {
      id: 'assign_on_shift',
      ok: violations.assignOffShift === 0,
      label: 'Выдача только при включённом рабочем статусе',
      value: `${violations.assignOffShift} наруш.`,
      detail: 'Бот не выдаёт чаты сотруднику, у которого выключен рабочий статус (вне смены, в обед или на перерыве).',
    },
    {
      id: 'no_pending_assign',
      ok: violations.assignWithPending === 0,
      label: 'Новый чат не выдаётся сотруднику с неотвеченным чатом',
      value: `${violations.assignWithPending} наруш.`,
      detail: 'Следующий чат выдаётся только после ответа в предыдущем; пока сотрудник не ответил, чат считается неотвеченным.',
    },
    {
      id: 'priority_timeout',
      ok: violations.priorityOverTimeout === 0,
      label: 'Приоритет возврата действует не дольше 1 минуты',
      value: violations.priorityOverTimeout === 0 ? '60 с соблюдены' : `${violations.priorityOverTimeout} наруш.`,
      detail: `Если изначальный сотрудник не освободился за ${fmtDistWait(priorityWaitMs)}, чат снимается с приоритета и становится доступен другим свободным сотрудникам.`,
    },
    {
      id: 'priority_owner',
      ok: true,
      tone: priority.timedOut > 0 ? 'amber' : 'green',
      label: 'Приоритетные возвраты клиентов',
      value: `${priority.total} возвратов`,
      detail: `Своему сотруднику в пределах минуты: ${priority.toOwner} · снято по таймауту: ${priority.timedOut} (из них другому свободному: ${priority.timedOutReassigned}, позже самому сотруднику из общей очереди: ${priority.timedOutOwnerLater}, осталось в очереди на конец дня: ${priority.timedOutQueued}) · сотрудник не на смене: ${priority.ownerOffShift} · приоритет снят из-за перерыва/обеда: ${priority.releasedByStatus} · ещё ждут свою минуту на конец дня: ${priority.ownerWaitingAtEnd}.`,
    },
    {
      id: 'balance',
      ok: violations.balance === 0,
      label: 'Баланс выдачи по обработанным чатам',
      value: `${violations.balance} наруш.`,
      detail: `Свободным сотрудникам чаты выдаются в первую очередь тем, кто обработал меньше чатов (ответил клиенту); при равенстве — кто быстрее отвечает, затем дольше без выдачи. Сотрудник, который быстрее отвечает, чаще освобождается и получает больше чатов. Случаев, когда при нескольких свободных выбор был сделан по балансу обработанных чатов: ${balanceAcrossOpsCount}.`,
    },
    {
      id: 'fifo',
      ok: violations.fifo === 0,
      label: 'Соблюдение очерёдности FIFO',
      value: `${violations.fifo} наруш.`,
      detail: 'При выдаче из общей очереди первым берётся чат с самым ранним временем поступления (или возврата клиента).',
    },
    {
      id: 'queue_end',
      ok: queuedAtEnd === 0 && priorityAtEnd === 0,
      tone: queuedAtEnd + priorityAtEnd > 0 ? 'amber' : 'green',
      label: 'Чаты, ожидающие выдачи на конец дня',
      value: `${queuedAtEnd + priorityAtEnd} чатов`,
      detail: queuedAtEnd + priorityAtEnd === 0
        ? 'Все чаты, поступившие за день, получили сотрудника.'
        : `В общей очереди: ${queuedAtEnd}, в приоритетной: ${priorityAtEnd}.`,
    },
  ];

  return {
    ok: true,
    day,
    lineKey: resolvedLineKey,
    lineName: lineMeta?.name || resolvedLineKey,
    lineFolder: lineMeta?.folder || resolvedLineKey,
    periodStartMs: dayStartMs,
    periodEndMs: dayEndMs,
    priorityWaitMs,
    logs: sortedLogs,
    summary,
    checks,
    operators,
    priorityReturns,
  };
}
