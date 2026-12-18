import { useMemo } from 'react';
import { CATEGORY_KEYS, CATEGORY_META, CHAT_METRICS, CHAT_METRIC_KEYS } from './constants';

/** Сводка по выбранному периоду отсутствий */
export function useViolationSummary(period) {
  return useMemo(() => {
    if (!period) return null;
    const events = period.events || [];
    const total = period.totalEvents || events.length;

    const uniqueEmployees = new Set(events.map((e) => e.name)).size;
    const byCategory = Object.fromEntries(
      CATEGORY_KEYS.map((k) => [k, Number(period.byCategory?.[k]) || 0]),
    );

    const byType = new Map();
    for (const e of events) {
      byType.set(e.type, (byType.get(e.type) || 0) + 1);
    }
    const types = [...byType.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count);

    const byEmployee = new Map();
    for (const e of events) {
      const prev = byEmployee.get(e.name) || { name: e.name, total: 0 };
      prev.total += 1;
      prev[e.category] = (prev[e.category] || 0) + 1;
      byEmployee.set(e.name, prev);
    }
    const employees = [...byEmployee.values()].sort((a, b) => b.total - a.total);

    const byDayMap = new Map();
    for (const e of events) {
      if (!e.start) continue;
      byDayMap.set(e.start, (byDayMap.get(e.start) || 0) + 1);
    }
    const byDay = [...byDayMap.entries()]
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const departments = [...(period.deptStats || [])]
      .map((d) => ({ ...d, label: d.name.replace('Группа ', '') }))
      .sort((a, b) => b.events - a.events);

    return {
      total,
      uniqueEmployees,
      byCategory,
      types,
      employees,
      byDay,
      departments,
      deptCount: (period.deptStats || []).length,
    };
  }, [period]);
}

/** Данные для графика динамики по месяцам */
export function buildPeriodTrend(periods, category = 'all') {
  return (periods || []).map((p) => {
    const row = {
      key: p.key,
      label: p.shortLabel,
      fullLabel: p.label,
      total: category === 'all' ? p.totalEvents : p.byCategory?.[category] || 0,
    };
    for (const k of CATEGORY_KEYS) row[k] = p.byCategory?.[k] || 0;
    return row;
  });
}

/** Сводка по чатам за выбранный день */
export function summarizeChatDay(snapshots, day) {
  const list = (snapshots || []).filter((s) => s.day === day);
  const latest = list[list.length - 1] || null;
  if (!latest) {
    return { snapshots: [], latest: null, totals: null, operators: [] };
  }
  const operators = [...latest.rows].sort((a, b) => b.c - a.c || b.a - a.a);
  return { snapshots: list, latest, totals: latest.totals, operators };
}

/** Серия для линейного графика по срезам */
export function buildChatSeries(snapshots, metrics) {
  const active = metrics.length ? metrics : ['completed'];
  return (snapshots || []).map((s) => {
    const row = { ts: s.ts, time: String(s.ts).slice(11, 16) };
    for (const m of active) row[m] = s.totals[m] ?? 0;
    return row;
  });
}

export function chatMetricLabel(key) {
  return CHAT_METRICS[key]?.label || key;
}

function emptyOperatorDay(key, uuid, name) {
  return {
    key,
    uuid: uuid || null,
    op: name || '',
    dept: '',
    polls: 0,
    activePolls: 0,
    sumWork: 0,
    maxWork: 0,
    sumUnanswered: 0,
    maxUnanswered: 0,
    avgWork: 0,
    avgUnanswered: 0,
    lastWork: 0,
    lastClosed: 0,
    lastU: 0,
    lastA: 0,
    lastOverdue: 0,
    lastChats: [],
    alert: null,
    lastSeenTs: null,
    returns: 0,
    transfersOut: 0,
    transfersIn: 0,
    retakes: 0,
    resumes: 0,
  };
}

/**
 * Загруженность операторов за день по живым срезам + события передач/возвратов.
 * Возвращает массив по операторам (key = uuid || имя).
 */
export function summarizeOperatorDay(snapshots, handoffs, day = null) {
  const map = new Map();
  const list = (snapshots || []).filter((s) => !day || s.day === day);
  const live = list.filter((s) => s.source === 'live');
  const latest = live[live.length - 1] || null;

  for (const snap of live) {
    for (const row of snap.rows || []) {
      const key = row.uuid || row.op;
      let entry = map.get(key);
      if (!entry) {
        entry = emptyOperatorDay(key, row.uuid, row.op);
        map.set(key, entry);
      }
      if (!entry.dept && row.dept) entry.dept = row.dept;
      entry.polls += 1;
      entry.sumWork += Number(row.w) || 0;
      entry.maxWork = Math.max(entry.maxWork, Number(row.w) || 0);
      entry.sumUnanswered += Number(row.u) || 0;
      entry.maxUnanswered = Math.max(entry.maxUnanswered, Number(row.u) || 0);
      if ((Number(row.w) || 0) > 0) entry.activePolls += 1;
      if (snap === latest) {
        entry.lastWork = Number(row.w) || 0;
        entry.lastClosed = Number(row.c) || 0;
        entry.lastU = Number(row.u) || 0;
        entry.lastA = Number(row.a) || 0;
        entry.lastOverdue = Number(row.overdue) || 0;
        entry.lastChats = Array.isArray(row.chats) ? row.chats : [];
        entry.alert = row.alert || null;
        entry.lastSeenTs = snap.ts;
      }
    }
  }

  const ensureForHandoff = (uuid, name) => {
    const key = uuid || name || '';
    if (!key) return null;
    let entry = map.get(key);
    if (!entry) {
      entry = emptyOperatorDay(key, uuid, name);
      map.set(key, entry);
    }
    if (!entry.op && name) entry.op = name;
    return entry;
  };

  for (const h of handoffs || []) {
    if (day && h.day !== day) continue;
    if (h.kind === 'return') {
      const e = ensureForHandoff(h.from, h.fromName);
      if (e) e.returns += 1;
    } else if (h.kind === 'transfer') {
      const from = ensureForHandoff(h.from, h.fromName);
      const to = ensureForHandoff(h.to, h.toName);
      if (from) from.transfersOut += 1;
      if (to) to.transfersIn += 1;
    } else if (h.kind === 'retake') {
      const e = ensureForHandoff(h.to, h.toName);
      if (e) e.retakes += 1;
    } else if (h.kind === 'resume') {
      const e = ensureForHandoff(h.to || h.from, h.toName || h.fromName);
      if (e) e.resumes += 1;
    }
  }

  for (const entry of map.values()) {
    entry.avgWork = entry.polls ? entry.sumWork / entry.polls : 0;
    entry.avgUnanswered = entry.polls ? entry.sumUnanswered / entry.polls : 0;
  }
  return [...map.values()];
}

/** Лейбл события перелива нагрузки. */
export function handoffMeta(handoff) {
  if (!handoff) return { label: '—', tone: 'neutral' };
  if (handoff.kind === 'return') return { label: 'Возврат в очередь', tone: 'amber' };
  if (handoff.kind === 'transfer') return { label: 'Передача', tone: 'violet' };
  if (handoff.kind === 'retake') {
    return handoff.sameOperator
      ? { label: 'Забрал обратно', tone: 'green' }
      : { label: 'Перехват из очереди', tone: 'blue' };
  }
  if (handoff.kind === 'resume') return { label: 'Возобновление', tone: 'orange' };
  return { label: handoff.kind || '—', tone: 'neutral' };
}

export function categoryLabel(key, plural = true) {
  const meta = CATEGORY_META[key];
  if (!meta) return key;
  return plural ? meta.label : meta.short;
}

export const ALL_CHAT_METRICS = CHAT_METRIC_KEYS;
