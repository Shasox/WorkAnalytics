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
const pad2 = (n) => String(n).padStart(2, '0');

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
