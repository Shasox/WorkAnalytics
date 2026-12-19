/**
 * Фильтры раздела «Чаты и операторы»: период (день/неделя/месяц/год) + якорная
 * дата в формате выбранного периода, построение серии для «Динамики показателей».
 */

export const PERIOD_OPTIONS = [
  { key: 'day', label: 'День', inputType: 'date' },
  { key: 'week', label: 'Неделя', inputType: 'week' },
  { key: 'month', label: 'Месяц', inputType: 'month' },
  { key: 'year', label: 'Год', inputType: 'year' },
];

const DAY_MS = 86400000;
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
const pad2 = (n) => String(n).padStart(2, '0');

function parseTimestampMs(value) {
  if (value == null || value === '') return null;
  let s = String(value).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s = `${s}T00:00:00+03:00`;
  s = s.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

export function parseDay(day) {
  const [y, m, d] = String(day || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(Date.UTC(y, m - 1, d));
}

export function dayFromDate(date) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

export function addDays(day, delta) {
  const d = parseDay(day);
  if (!d) return day;
  d.setUTCDate(d.getUTCDate() + delta);
  return dayFromDate(d);
}

export function isoWeekMonday(year, week) {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const dow = (jan4.getUTCDay() + 6) % 7;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - dow + (week - 1) * 7);
  return dayFromDate(monday);
}

export function isoWeekInfo(day) {
  const date = parseDay(day);
  if (!date) return { year: 1970, week: 1 };
  const d = new Date(date);
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow + 3);
  const isoYear = d.getUTCFullYear();
  const monday = isoWeekMonday(isoYear, 1);
  const diff = (d - parseDay(monday)) / DAY_MS;
  return { year: isoYear, week: Math.floor(diff / 7) + 1 };
}

export function anchorFromDay(period, day) {
  if (!day) return '';
  if (period === 'week') {
    const { year, week } = isoWeekInfo(day);
    return `${year}-W${pad2(week)}`;
  }
  if (period === 'month') return day.slice(0, 7);
  if (period === 'year') return day.slice(0, 4);
  return day;
}

export function anchorToDay(period, anchor) {
  if (!anchor) return null;
  if (period === 'day') {
    return /^\d{4}-\d{2}-\d{2}$/.test(anchor) && parseDay(anchor) ? anchor : null;
  }
  if (period === 'week') {
    const m = /^(\d{4})-W(\d{1,2})$/.exec(String(anchor));
    if (!m) return null;
    const week = Number(m[2]);
    if (week < 1 || week > 53) return null;
    return isoWeekMonday(Number(m[1]), week);
  }
  if (period === 'month') {
    return /^\d{4}-\d{2}$/.test(anchor) ? `${anchor}-01` : null;
  }
  if (period === 'year') {
    return /^\d{4}$/.test(anchor) ? `${anchor}-01-01` : null;
  }
  return null;
}

export function rangeForAnchor(period, anchor) {
  const anchorDay = anchorToDay(period, anchor);
  if (!anchorDay) return null;
  if (period === 'day') {
    return { start: anchorDay, end: anchorDay, anchorDay };
  }
  if (period === 'week') {
    return { start: anchorDay, end: addDays(anchorDay, 6), anchorDay };
  }
  if (period === 'month') {
    const [y, m] = String(anchor).split('-').map(Number);
    const end = dayFromDate(new Date(Date.UTC(y, m, 0)));
    return { start: `${anchor}-01`, end, anchorDay };
  }
  if (period === 'year') {
    const y = Number(anchor);
    return { start: `${y}-01-01`, end: `${y}-12-31`, anchorDay };
  }
  return null;
}

export function monthLabelRu(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  if (!y || !m) return String(ym);
  const d = new Date(Date.UTC(y, m - 1, 1));
  return d.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function monthShortRu(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  if (!y || !m) return String(ym);
  const d = new Date(Date.UTC(y, m - 1, 1));
  return d.toLocaleDateString('ru-RU', { month: 'short', year: '2-digit', timeZone: 'UTC' });
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

/**
 * Серия для графика «Динамика показателей» за период.
 * Для дня — каждый срез отдельной точкой; для недели/месяца — агрегация по дням,
 * для года — по месяцам. «Завершено» суммируется по максимуму за день (счётчик
 * внутри дня накопительный), остальные метрики усредняются.
 */
export function buildPeriodSeries(snapshots, period, metrics) {
  const keys = metrics && metrics.length ? metrics : ['new', 'inProgress', 'unanswered', 'answered'];
  if (!snapshots || !snapshots.length) return [];
  // Для графика «Завершённые» дополнительно нужны «В работе» (база для свечек)
  // и delta завершенных между соседними срезами/интервалами.
  const allKeys = [...new Set([...keys, 'completed', 'inProgress'])];
  if (period === 'day') {
    let prevCompleted = null;
    return snapshots.map((s, idx) => {
      const row = {
        key: s.ts,
        label: String(s.ts || '').slice(11, 16),
        fullLabel: s.ts,
        day: s.day,
        ts: s.ts,
      };
      for (const m of allKeys) row[m] = Number(s.totals?.[m]) || 0;
      const curCompleted = row.completed;
      const prev = idx === 0 ? curCompleted : (prevCompleted ?? curCompleted);
      // Сколько чатов закрылось между предыдущим и текущим срезом:
      // completed вырос на 4 - 3 = 1 → свечка на 1.
      row.completedDelta = idx === 0 ? 0 : Math.max(0, curCompleted - prev);
      row.completedTotal = curCompleted;
      row.completedPrev = idx === 0 ? curCompleted : prev;
      prevCompleted = curCompleted;
      return row;
    });
  }

  const buckets = new Map();
  for (const snap of snapshots) {
    const bucketKey = period === 'year' ? String(snap.day).slice(0, 7) : snap.day;
    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push(snap);
  }

  const rows = [];
  for (const [bucketKey, snaps] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const byDay = new Map();
    for (const s of snaps) {
      if (!byDay.has(s.day)) byDay.set(s.day, []);
      byDay.get(s.day).push(s);
    }
    const sumDailyMax = (field) => [...byDay.values()].reduce(
      (sum, daySnaps) => sum + Math.max(...daySnaps.map((s) => Number(s.totals?.[field]) || 0)),
      0,
    );
    const dailyCompleted = sumDailyMax('completed');
    const dailyResumed = sumDailyMax('resumed');
    const row = {
      key: bucketKey,
      label: period === 'year' ? monthShortRu(bucketKey) : bucketKey.slice(8, 10) + '.' + bucketKey.slice(5, 7),
      fullLabel: period === 'year' ? monthLabelRu(bucketKey) : bucketKey,
      day: bucketKey,
      polls: snaps.length,
    };
    for (const m of allKeys) {
      if (m === 'completed' || m === 'resumed') {
        row[m] = round1(m === 'completed' ? dailyCompleted : dailyResumed);
      } else {
        const avg = snaps.reduce((sum, s) => sum + (Number(s.totals?.[m]) || 0), 0) / snaps.length;
        row[m] = round1(avg);
      }
    }
    row.completedTotal = row.completed;
    row.completedDelta = round1(dailyCompleted);
    rows.push(row);
  }
  return rows;
}

export function rangeDaysCount(startDay, endDay) {
  const start = parseDay(startDay);
  const end = parseDay(endDay || startDay);
  if (!start || !end) return 1;
  return Math.max(1, Math.floor(Math.abs(end - start) / DAY_MS) + 1);
}

/**
 * Непрерывные полосы покрытия по времени снимков (например, фоновой
 * выгрузки): серия снимков с паузой ≤ gapMinutes считается одной полосой.
 */
export function buildCoverageIntervals(snapshots, gapMinutes = 15) {
  const gapMs = Math.max(1, Number(gapMinutes) || 15) * 60000;
  const stamps = [];
  for (const snap of snapshots || []) {
    const ms = parseTimestampMs(snap?.iso || snap?.ts);
    if (ms != null) stamps.push(ms);
  }
  const sorted = [...new Set(stamps)].sort((a, b) => a - b);
  if (!sorted.length) return [];
  const intervals = [];
  let startMs = sorted[0];
  let prevMs = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    const ms = sorted[i];
    if (ms - prevMs <= gapMs) {
      prevMs = ms;
    } else {
      intervals.push({ startMs, endMs: prevMs });
      startMs = ms;
      prevMs = ms;
    }
  }
  intervals.push({ startMs, endMs: prevMs });
  return intervals;
}

export function isMomentInCoverage(intervals, ms) {
  if (!Number.isFinite(Number(ms))) return false;
  return (intervals || []).some(
    (interval) => ms >= interval.startMs && ms <= interval.endMs,
  );
}

/**
 * Шаг агрегации «Динамики показателей» для периода больше одного дня.
 * Для одного дня точки идут по минутным срезам, для диапазона — по
 * 10/15/30/60/120/360/1440-минутным интервалам в зависимости от длительности.
 */
export function chartStepMinutesForDays(days) {
  const n = Math.max(1, Math.floor(Number(days) || 1));
  if (n <= 1) return 1;
  if (n <= 2) return 10;
  if (n <= 4) return 15;
  if (n <= 7) return 30;
  if (n <= 14) return 60;
  if (n <= 31) return 120;
  if (n <= 92) return 360;
  return 1440;
}

function snapshotDayOf(snap) {
  const day = String(snap?.day || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  const ts = String(snap?.ts || '');
  if (/^\d{4}-\d{2}-\d{2}/.test(ts)) return ts.slice(0, 10);
  const iso = Date.parse(snap?.iso || '');
  if (Number.isFinite(iso)) return dayFromDate(new Date(iso + 3 * 60 * 60 * 1000));
  return '';
}

function snapshotMinuteOfDay(snap) {
  const m = /^\d{4}-\d{2}-\d{2}[ T](\d{2}):(\d{2})/.exec(String(snap?.ts || ''));
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  const iso = Date.parse(snap?.iso || '');
  if (Number.isFinite(iso)) {
    const msk = new Date(iso + 3 * 60 * 60 * 1000);
    return msk.getUTCHours() * 60 + msk.getUTCMinutes();
  }
  return 0;
}

/**
 * Серия для «Динамики показателей» за произвольный календарный период.
 * Для одного дня — поведение buildPeriodSeries(..., 'day') (каждый срез точкой).
 * Для диапазона > 1 дня срезы группируются в интервалы от 10 минут
 * (шаг зависит от длительности периода), внутри интервала метрики состояния
 * усредняются, «Завершённые» считаются как прирост за интервал.
 */
export function buildRangeSeries(snapshots, rangeStart, rangeEnd, metrics) {
  const keys = metrics && metrics.length ? metrics : ['new', 'inProgress', 'unanswered', 'answered'];
  if (!snapshots || !snapshots.length) return [];
  const days = rangeDaysCount(rangeStart, rangeEnd);
  if (days <= 1) return buildPeriodSeries(snapshots, 'day', metrics);
  const step = chartStepMinutesForDays(days);
  const allKeys = [...new Set([...keys, 'completed', 'inProgress'])];
  const sorted = [...snapshots]
    .filter((snap) => {
      const day = snapshotDayOf(snap);
      return Boolean(day) && (!rangeStart || day >= rangeStart) && (!rangeEnd || day <= rangeEnd);
    })
    .sort((a, b) => String(a?.ts || a?.iso || '').localeCompare(String(b?.ts || b?.iso || '')));
  if (!sorted.length) return [];

  const buckets = new Map();
  let prevDay = null;
  let prevCompleted = 0;
  for (const snap of sorted) {
    const day = snapshotDayOf(snap);
    const minuteOfDay = snapshotMinuteOfDay(snap);
    const bucketMinute = Math.floor(minuteOfDay / step) * step;
    const hh = pad2(Math.floor(bucketMinute / 60));
    const mm = pad2(bucketMinute % 60);
    const bucketKey = `${day} ${hh}:${mm}`;
    if (!buckets.has(bucketKey)) {
      buckets.set(bucketKey, {
        key: bucketKey,
        day,
        bucketMinute,
        snaps: [],
        completedDelta: 0,
      });
    }
    const bucket = buckets.get(bucketKey);
    const curCompleted = Number(snap.totals?.completed) || 0;
    if (day !== prevDay) {
      prevDay = day;
      prevCompleted = 0;
    }
    const delta = Math.max(0, curCompleted - prevCompleted);
    prevCompleted = curCompleted;
    bucket.completedDelta += delta;
    bucket.snaps.push(snap);
  }

  const rows = [...buckets.values()]
    .sort((a, b) => a.day.localeCompare(b.day) || a.bucketMinute - b.bucketMinute)
    .map((bucket) => {
      const timeLabel = step >= 1440 ? '' : bucket.key.slice(-5);
      const dateShort = `${bucket.day.slice(8, 10)}.${bucket.day.slice(5, 7)}`;
      const row = {
        key: bucket.key,
        label: timeLabel ? `${dateShort} ${timeLabel}` : dateShort,
        fullLabel: `${bucket.day} ${bucket.key.slice(-5)}`,
        day: bucket.day,
        timeLabel,
        stepMinutes: step,
        polls: bucket.snaps.length,
      };
      for (const m of allKeys) {
        if (m === 'completed') {
          row.completed = round1(bucket.completedDelta);
        } else if (m === 'resumed') {
          row.resumed = 0;
        } else {
          const avg = bucket.snaps.reduce((sum, s) => sum + (Number(s.totals?.[m]) || 0), 0) / bucket.snaps.length;
          row[m] = round1(avg);
        }
      }
      row.completedTotal = row.completed;
      row.completedDelta = round1(bucket.completedDelta);
      row.completedPrev = row.completed;
      return row;
    });
  return rows;
}

/**
 * Синтетическая внутридневная серия срезов для исторического загруженного дня,
 * когда в датасете есть только один снимок печатной формы на 23:59 (или нет
 * живых срезов). Состояния чатов восстанавливаются из таймингов по событиям:
 * создание → постановка в очередь («Новые»), взятие → «Неотвеченные»/«Отвеченные»,
 * ответ оператора, закрытие (накопительно «Завершённые») или передача на 2л.
 */
export function buildEventTimelineSnapshots({ day, timings, stepMinutes = 10 } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return [];
  const list = (timings || []).filter(Boolean);
  if (!list.length) return [];
  const dayStartMs = parseTimestampMs(`${day}T00:00:00+03:00`);
  if (dayStartMs == null) return [];
  const lastPointMs = parseTimestampMs(`${day}T23:59:00+03:00`);
  const chats = [];
  for (const t of list) {
    const tDay = String(t.day || '').slice(0, 10);
    if (tDay && tDay !== day) continue;
    const status = String(t.status || '');
    let created = parseTimestampMs(t.createdAt)
      ?? parseTimestampMs(t.sessionStartRaw)
      ?? parseTimestampMs(t.sessionStartAt)
      ?? parseTimestampMs(t.lineArrivalAt)
      ?? parseTimestampMs(t.reactionStartAt)
      ?? parseTimestampMs(t.takenAt)
      ?? parseTimestampMs(t.answeredAt)
      ?? parseTimestampMs(t.closedAt);
    let taken = parseTimestampMs(t.takenAt)
      ?? parseTimestampMs(t.sessionStartRaw)
      ?? parseTimestampMs(t.sessionStartAt)
      ?? parseTimestampMs(t.lineArrivalAt)
      ?? parseTimestampMs(t.reactionStartAt);
    let answered = parseTimestampMs(t.answeredAt);
    let end = status === 'transferred'
      ? (parseTimestampMs(t.escalatedAt)
        ?? parseTimestampMs(t.sessionEndAt)
        ?? parseTimestampMs(t.sessionEndRaw)
        ?? parseTimestampMs(t.solutionAt)
        ?? parseTimestampMs(t.closedAt))
      : (parseTimestampMs(t.closedAt)
        ?? parseTimestampMs(t.sessionEndAt)
        ?? parseTimestampMs(t.sessionEndRaw)
        ?? parseTimestampMs(t.solutionAt));
    if (created == null) created = taken ?? answered ?? end;
    if (taken == null && answered != null) taken = answered;
    if (created != null && taken != null && taken < created) taken = created;
    if (answered != null && taken != null && answered < taken) answered = taken;
    if (answered != null && created != null && answered < created) answered = created;
    if (end != null) {
      if (taken != null && end < taken) end = taken;
      if (answered != null && end < answered) end = answered;
      if (created != null && end < created) end = created;
    }
    if (created == null) continue;
    chats.push({ created, taken, answered, end, isDone: status === 'closed' });
  }
  if (!chats.length) return [];

  const step = Math.max(1, Math.floor(Number(stepMinutes) || 10));
  const stepMs = step * 60000;
  const points = [];
  for (let ms = dayStartMs; ms < dayStartMs + DAY_MS; ms += stepMs) points.push(ms);
  if (points.length && lastPointMs != null && points[points.length - 1] < lastPointMs) {
    points.push(lastPointMs);
  }

  return points.map((ms) => {
    let queueNew = 0;
    let unanswered = 0;
    let answered = 0;
    let completed = 0;
    for (const chat of chats) {
      if (ms < chat.created) continue;
      if (chat.end != null && ms >= chat.end) {
        if (chat.isDone) completed += 1;
        continue;
      }
      if (chat.taken != null && ms >= chat.taken) {
        if (chat.answered != null && ms >= chat.answered) answered += 1;
        else unanswered += 1;
      } else {
        queueNew += 1;
      }
    }
    const msk = new Date(ms + MSK_OFFSET_MS);
    const datePart = `${msk.getUTCFullYear()}-${pad2(msk.getUTCMonth() + 1)}-${pad2(msk.getUTCDate())}`;
    const timePart = `${pad2(msk.getUTCHours())}:${pad2(msk.getUTCMinutes())}:${pad2(msk.getUTCSeconds())}`;
    return {
      ts: `${datePart} ${timePart}`,
      iso: new Date(ms).toISOString(),
      day: datePart,
      source: 'events',
      generatedFromEvents: true,
      complete: true,
      totals: {
        new: queueNew,
        unanswered,
        answered,
        inProgress: unanswered + answered,
        completed,
        alerts: 0,
        overdue: 0,
        flags: 0,
      },
      rows: [],
      queue: [],
      queueChats: [],
    };
  });
}
