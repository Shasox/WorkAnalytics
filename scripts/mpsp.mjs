/**
 * МПСП — мульти-показательная система поддержки.
 *
 * Итог за закрытый день — сумма баллов по семи показателям (веса в сумме 100%):
 *   1. Время решения ............. 30%  цель ≤ 20 мин; доля сессий в цели × 30
 *   2. Время итерации ............ 15%  цель ≤ 5 мин;  доля сессий в цели × 15
 *   3. Время реакции ............. 15%  цель ≤ 1 мин;  доля сессий в цели × 15
 *   4. Возобновлённые чаты .......  5%  цель ≤ 5% от поступивших уникальных чатов
 *                                        за день; при превышении — 5 × (5% / факт)
 *   5. Количество итераций ....... 10%  цель ≤ 3 итерации; доля сессий в цели × 10
 *   6. Оценка качества FG ........ 15%  доля сотрудников с FG > 90 × 15
 *   7. Оценка клиента CSAT ....... 10%  доля сотрудников с CSAT > 4,5 × 10
 *
 * Чатовые показатели считаются по chatTimings линии за закрытый день (та же
 * логика, что в KPI-карточках раздела «Чаты»: значения reactionSec/iterationSec/
 * solutionSec/iterationsCount и доля попаданий в цель). FG/CSAT берутся из
 * KPI-снимка Saby (scripts/kpi-sync.mjs, схема 4893).
 *
 * Расчёт фиксируется один раз для каждого закрытого дня в
 * data/history/mpsp/<YYYY-MM-DD>.json и дальше не пересчитывается — при
 * последующих сборках датасета используется сохранённый снимок.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HISTORY_DIR, readJsonFile, writeJsonFile } from './history.mjs';
import {
  KPI_PAGE_URL, kpiCoversDay, loadKpiLatest, loadKpiSnapshotForDay, summarizeKpiEmployees,
} from './kpi-sync.mjs';

export const MPSP_HISTORY_DIR = path.join(HISTORY_DIR, 'mpsp');
export const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

export const MPSP_INDICATOR_DEFS = [
  {
    key: 'solution',
    title: 'Время решения',
    weight: 30,
    targetLabel: '≤ 20 мин',
    scoring: 'share',
    field: 'solutionSec',
    target: 20 * 60,
    unit: 'сессий',
  },
  {
    key: 'iteration',
    title: 'Время итерации',
    weight: 15,
    targetLabel: '≤ 5 мин',
    scoring: 'share',
    field: 'iterationSec',
    target: 5 * 60,
    unit: 'сессий',
  },
  {
    key: 'reaction',
    title: 'Время реакции',
    weight: 15,
    targetLabel: '≤ 1 мин',
    scoring: 'share',
    field: 'reactionSec',
    target: 60,
    unit: 'сессий',
  },
  {
    key: 'resumed',
    title: 'Возобновлённые чаты',
    weight: 5,
    targetLabel: '≤ 5%',
    scoring: 'target_ratio',
    targetPct: 5,
  },
  {
    key: 'iterations',
    title: 'Количество итераций',
    weight: 10,
    targetLabel: '≤ 3 итерации',
    scoring: 'share',
    field: 'iterationsCount',
    target: 3,
    unit: 'сессий',
  },
  {
    key: 'fg',
    title: 'Оценка качества FG',
    weight: 15,
    targetLabel: '100% (FG > 90)',
    scoring: 'share',
    unit: 'сотрудников',
  },
  {
    key: 'csat',
    title: 'Оценка клиента CSAT',
    weight: 10,
    targetLabel: '100% (CSAT > 4,5)',
    scoring: 'share',
    unit: 'сотрудников',
  },
];

export const MPSP_WEIGHTS_TOTAL = MPSP_INDICATOR_DEFS.reduce((sum, d) => sum + d.weight, 0);

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/* ------------------------------------------------------------------ */
/*  Даты и дни (МСК)                                                    */
/* ------------------------------------------------------------------ */

function parseMs(value) {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const ms = Date.parse(`${raw}T00:00:00+03:00`);
    return Number.isFinite(ms) ? ms : null;
  }
  let s = raw.replace(' ', 'T');
  // "+03" на конце → "+03:00"; "-" в дате не трогаем.
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function mskDayOfMs(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return null;
  return new Date(Number(ms) + MSK_OFFSET_MS).toISOString().slice(0, 10);
}

function addIsoDays(day, delta) {
  const ms = parseMs(day);
  if (ms == null) return day;
  return mskDayOfMs(ms + delta * 86400000);
}

function timingDayOf(t) {
  const raw = t?.day || String(t?.closedAt || t?.takenAt || t?.createdAt || '').slice(0, 10);
  return String(raw || '').slice(0, 10);
}

/* ------------------------------------------------------------------ */
/*  Расчёт показателей                                                  */
/* ------------------------------------------------------------------ */

/** Доля сессий, у которых числовое значение поля не превышает цель. */
export function calcTimingShare(timings, field, target) {
  const values = [];
  for (const t of timings || []) {
    const v = t?.[field];
    if (v == null) continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) continue;
    values.push(n);
  }
  if (!values.length) return { count: 0, met: 0, share: null };
  const met = values.filter((v) => v <= target).length;
  return { count: values.length, met, share: met / values.length };
}

/**
 * Уникальные чаты, поступившие в линию за день.
 *
 * Для каждого чата берём самый ранний момент начала сессии (sessionStartAt /
 * sessionStartRaw / lineArrivalAt / createdAt) по всем его таймингам и относим
 * чат к дню этого момента по МСК. Если ни у одного тайминга нет даты, используем
 * день самого тайминга как запасной вариант.
 */
export function arrivedChatIdsForDay(timings, day) {
  const earliestMs = new Map();
  const fallbackDay = new Map();
  for (const t of timings || []) {
    const id = String(t?.id || '');
    if (!id) continue;
    const candidates = [
      t.sessionStartAt,
      t.sessionStartRaw,
      t.lineArrivalAt,
      t.createdAt,
    ];
    let ms = null;
    for (const candidate of candidates) {
      const parsed = parseMs(candidate);
      if (parsed != null) { ms = parsed; break; }
    }
    if (ms != null) {
      const prev = earliestMs.get(id);
      if (prev == null || ms < prev) earliestMs.set(id, ms);
    }
    const d = timingDayOf(t);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      const prev = fallbackDay.get(id);
      if (!prev || d < prev) fallbackDay.set(id, d);
    }
  }
  const ids = new Set();
  const allIds = new Set([...earliestMs.keys(), ...fallbackDay.keys()]);
  for (const id of allIds) {
    const ms = earliestMs.get(id);
    const arrivalDay = ms != null ? mskDayOfMs(ms) : fallbackDay.get(id);
    if (arrivalDay === day) ids.add(id);
  }
  return ids;
}

function buildShareIndicator(def, stats, labelBuilder) {
  const { count, met, share } = stats;
  const hasData = share != null;
  const achievement = hasData ? Math.min(1, Math.max(0, share)) : 0;
  const earnedExact = def.weight * achievement;
  return {
    key: def.key,
    title: def.title,
    weight: def.weight,
    targetLabel: def.targetLabel,
    scoring: def.scoring,
    factLabel: hasData ? `${round1(share * 100).toFixed(1).replace('.', ',')}%` : '—',
    detailLabel: hasData ? labelBuilder({ count, met, share }) : 'нет данных',
    actualPct: hasData ? round2(share * 100) : null,
    achievement,
    achievementPct: round2(achievement * 100),
    earnedExact: Math.round(earnedExact * 1000) / 1000,
    earned: round1(earnedExact),
    count,
    met,
    ...(def.target != null ? { target: def.target } : {}),
    ...(def.targetPct != null ? { targetPct: def.targetPct } : {}),
  };
}

/** Собирает массив показателей МПСП и итоговый процент по дню. */
export function computeMpspIndicators({ day, timings, kpiSnapshot = null }) {
  const allTimings = Array.isArray(timings) ? timings : [];
  const dayTimings = allTimings.filter((t) => timingDayOf(t) === day);
  const kpiStats = kpiSnapshot && Array.isArray(kpiSnapshot.employees)
    ? summarizeKpiEmployees(kpiSnapshot.employees)
    : null;

  const indicators = MPSP_INDICATOR_DEFS.map((def) => {
    if (def.scoring === 'share' && def.field) {
      const stats = calcTimingShare(dayTimings, def.field, def.target);
      return buildShareIndicator(def, stats, ({ count, met }) => (
        `${met} из ${count} ${def.unit || 'замеров'} ${def.targetLabel}`
      ));
    }

    if (def.key === 'resumed') {
      const resumedIds = new Set(
        dayTimings.filter((t) => t.resumed).map((t) => String(t.id)).filter(Boolean),
      );
      const arrivedIds = arrivedChatIdsForDay(allTimings, day);
      const count = arrivedIds.size;
      const met = resumedIds.size;
      const hasData = count > 0;
      const actual = hasData ? met / count : null;
      const targetRatio = def.targetPct / 100;
      // Цель «не более 5%»: при факте ≤ 5% вес получен полностью; при
      // превышении — пропорциональное снижение target / факт.
      const achievement = !hasData
        ? 0
        : actual <= targetRatio
          ? 1
          : Math.min(1, targetRatio / actual);
      const earnedExact = def.weight * achievement;
      const pctText = hasData ? `${round1(actual * 100).toFixed(1).replace('.', ',')}%` : '—';
      return {
        key: def.key,
        title: def.title,
        weight: def.weight,
        targetLabel: def.targetLabel,
        scoring: def.scoring,
        factLabel: pctText,
        detailLabel: hasData
          ? `${met} из ${count} поступивших уникальных чатов`
          : 'нет данных о поступивших чатах',
        actualPct: hasData ? round2(actual * 100) : null,
        achievement,
        achievementPct: round2(achievement * 100),
        earnedExact: Math.round(earnedExact * 1000) / 1000,
        earned: round1(earnedExact),
        count,
        met,
        targetPct: def.targetPct,
        resumedChats: met,
        arrivedChats: count,
      };
    }

    const key = def.key; // fg | csat
    const stats = kpiStats ? kpiStats[key] : null;
    const pseudo = {
      count: stats?.count || 0,
      met: stats?.met || 0,
      // Долю считаем из нерокруглённых count/met, чтобы не накапливать
      // погрешность округления в earnedExact.
      share: stats && stats.count > 0 ? stats.met / stats.count : null,
    };
    return buildShareIndicator(def, pseudo, ({ count, met }) => {
      if (!count) return 'нет сотрудников с оценкой в KPI';
      return `${met} из ${count} сотрудников с ${key === 'fg' ? 'FG > 90' : 'CSAT > 4,5'}`;
    });
  });

  const totalExact = indicators.reduce((sum, ind) => sum + ind.earnedExact, 0);
  const total = round1(totalExact);
  return {
    indicators,
    total,
    totalExact: Math.round(totalExact * 1000) / 1000,
    dayTimings: dayTimings.length,
    kpiStats,
  };
}

/* ------------------------------------------------------------------ */
/*  Снимки закрытых дней                                                */
/* ------------------------------------------------------------------ */

function kpiMetaFromSnapshot(kpiSnapshot) {
  if (!kpiSnapshot || !Array.isArray(kpiSnapshot.employees)) return null;
  return {
    fetchedAt: kpiSnapshot.fetchedAt || null,
    period: kpiSnapshot.period || null,
    sourceUrl: kpiSnapshot.sourceUrl || KPI_PAGE_URL,
    schemeId: kpiSnapshot.schemeId || 4893,
    stats: summarizeKpiEmployees(kpiSnapshot.employees),
    employees: kpiSnapshot.employees.map((e) => ({
      id: e.id,
      name: e.name,
      fg: e.fg ?? null,
      csat: e.csat ?? null,
      ...(Array.isArray(e.indicators) ? {
        indicators: e.indicators.map((ind) => ({
          key: ind.key,
          label: ind.label,
          value: ind.value,
          unit: ind.unit || '',
        })),
      } : {}),
    })),
  };
}

/** Создаёт полный снимок МПСП за закрытый день (без записи на диск). */
export function buildMpspSnapshot({
  day, lineKey, lineName, timings, kpiSnapshot, fixedAt = new Date().toISOString(), kpiRequired = true,
}) {
  const result = computeMpspIndicators({ day, timings, kpiSnapshot });
  const fixedDay = mskDayOfMs(parseMs(fixedAt) ?? Date.now());
  const expectedNextDay = addIsoDays(day, 1);
  const backfilled = Boolean(fixedDay && expectedNextDay && fixedDay > expectedNextDay);
  return {
    schemaVersion: 1,
    day,
    lineKey: lineKey || null,
    lineName: lineName || '',
    fixedAt,
    backfilled,
    total: result.total,
    maxTotal: 100,
    indicators: result.indicators,
    chat: {
      dayTimings: result.dayTimings,
    },
    kpi: kpiMetaFromSnapshot(kpiSnapshot),
    ...(kpiRequired && !kpiSnapshot ? { kpiMissing: true } : {}),
  };
}

/** Читает все сохранённые снимки МПСП из data/history/mpsp. */
export function loadMpspSnapshots() {
  const map = new Map();
  if (!fs.existsSync(MPSP_HISTORY_DIR)) return map;
  for (const name of fs.readdirSync(MPSP_HISTORY_DIR).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort()) {
    const snap = readJsonFile(path.join(MPSP_HISTORY_DIR, name), null);
    if (snap && snap.day && Array.isArray(snap.indicators)) map.set(snap.day, snap);
  }
  return map;
}

function saveMpspSnapshot(snapshot) {
  writeJsonFile(path.join(MPSP_HISTORY_DIR, `${snapshot.day}.json`), snapshot);
  return snapshot;
}

/**
 * Гарантирует наличие зафиксированных снимков МПСП для всех закрытых дней
 * линии. Уже существующие файлы не перезаписываются. Если KPI-снимка ещё нет,
 * новый день не фиксируется (ждём синхронизации KPI), чтобы не заморозить
 * нулевые FG/CSAT.
 */
export function ensureMpspSnapshots({
  lineKey, lineName, timings, todayDay, kpiSnapshot = loadKpiLatest(), warnings = [], now = new Date(),
}) {
  const existing = loadMpspSnapshots();
  const closedDays = new Set(existing.keys());
  for (const t of timings || []) {
    const d = timingDayOf(t);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && todayDay && d < todayDay) closedDays.add(d);
  }
  const added = [];
  const skipped = [];
  for (const day of [...closedDays].sort()) {
    if (existing.has(day)) continue;
    // На стыке месяцев свежий KPI-снимок уже относится к новому месяцу и не
    // покрывает закрытый день — берём снимок, сохранённый в сам закрытый день.
    let snapKpi = kpiSnapshot;
    if (!snapKpi || !Array.isArray(snapKpi.employees) || !kpiCoversDay(snapKpi, day)) {
      const dayKpi = loadKpiSnapshotForDay(day);
      if (dayKpi && kpiCoversDay(dayKpi, day)) snapKpi = dayKpi;
    }
    if (!snapKpi || !Array.isArray(snapKpi.employees) || !kpiCoversDay(snapKpi, day)) {
      skipped.push(day);
      continue;
    }
    const snap = buildMpspSnapshot({
      day,
      lineKey,
      lineName,
      timings,
      kpiSnapshot: snapKpi,
      fixedAt: now.toISOString(),
      kpiRequired: true,
    });
    if (snap.kpiMissing) {
      skipped.push(day);
      continue;
    }
    saveMpspSnapshot(snap);
    existing.set(day, snap);
    added.push(day);
  }
  if (skipped.length && Array.isArray(warnings)) {
    warnings.push(`МПСП: закрытые дни без KPI-снимка Saby не зафиксированы — ${skipped.join(', ')}`);
  }
  return { snapshots: existing, added, skipped };
}

/** Данные МПСП для dataset.json: снимки по дням + актуальный KPI-снимок. */
export function buildMpspData({
  timings, lineKey, lineName, todayDay, kpiSnapshot = loadKpiLatest(), warnings = [], now = new Date(),
}) {
  const { snapshots, added, skipped } = ensureMpspSnapshots({
    lineKey, lineName, timings, todayDay, kpiSnapshot, warnings, now,
  });
  const days = {};
  for (const day of [...snapshots.keys()].sort()) days[day] = snapshots.get(day);
  const latestDay = Object.keys(days).length ? Object.keys(days).sort().at(-1) : null;
  return {
    latestDay,
    days,
    kpi: kpiMetaFromSnapshot(kpiSnapshot),
    sourceUrl: KPI_PAGE_URL,
    addedDays: added,
    skippedDays: skipped,
  };
}
