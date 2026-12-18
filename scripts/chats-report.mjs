/**
 * Формирование отчётов по чатам для выгрузки из «Сбора срезов».
 *
 * Каждый отчёт возвращается в двух видах:
 *   - .sabydoc (основной формат выгрузки): zip-документ Saby Docs, собранный
 *     из блоков конструктора (заголовки, абзацы, formattedText, таблицы,
 *     списки, blockquote, infoblock, spoiler, columnsLayout, разделители);
 *   - HTML-предпросмотр (для показа в окне и, при необходимости, скачивания).
 *
 * Типы отчётов:
 *   main     — основной отчёт за период по выбранной линии: новые чаты,
 *              просроченные (итерация > 5 мин), длительные (решение > 20 мин),
 *              топ сотрудников по закрытым чатам и скорости решения;
 *   test_2l  — тестовая выгрузка по 2л ЭДО и БП и 2л ЭДО Ир: детализация по
 *              времени и количеству обработанных чатов на сотрудниках +
 *              под катом список длительных чатов (> 20 мин) со ссылками в Saby.
 */
import { CHAT_LINES } from './chats-line.mjs';
import {
  bulletList, buildSabydocBuffer, columnsLayout, H, infoblock, P, P2, P3,
  run, separator, spacer, spoiler, table, blockquote,
} from './sabydoc-builder.mjs';

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseMs(value) {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function fmtNum(n) {
  return new Intl.NumberFormat('ru-RU').format(Number(n) || 0);
}

function fmtDur(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '—';
  const s = Math.max(0, Math.round(Number(sec)));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS ? `${m} мин ${remS} с` : `${m} мин`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 24) return remM ? `${h} ч ${remM} мин` : `${h} ч`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH ? `${d} д ${remH} ч` : `${d} д`;
}

function avg(nums) {
  const list = (nums || []).filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
  if (!list.length) return null;
  return list.reduce((a, b) => a + b, 0) / list.length;
}

function median(nums) {
  const list = (nums || []).filter((v) => v != null && Number.isFinite(Number(v))).map(Number).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

function pluralChats(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'чат';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'чата';
  return 'чатов';
}

function pluralIterations(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'итерация';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'итерации';
  return 'итераций';
}

function iterationLabel(value, count) {
  const base = fmtDur(value);
  if (!count) return base;
  return `${base} (${fmtNum(count)} ${pluralIterations(count)})`;
}

function deptMapOf(lineData) {
  const map = new Map();
  for (const op of lineData?.operators || []) {
    if (op?.name && op.dept) map.set(op.name, op.dept);
  }
  return map;
}

function primaryFolderOf(dataset) {
  const line = dataset?.chats?.line || {};
  return line.folder || line.key || CHAT_LINES[0].folder;
}

function getLineInfo(dataset, folder) {
  const primaryFolder = primaryFolderOf(dataset);
  const lines = dataset?.chats?.lines?.length ? dataset.chats.lines : CHAT_LINES;
  const meta = lines.find((l) => l.folder === folder || l.key === folder)
    || CHAT_LINES.find((l) => l.folder === folder || l.key === folder)
    || { folder, name: folder };
  if (folder === primaryFolder) {
    return { folder, name: dataset?.chats?.line?.name || meta.name, data: dataset.chats, primary: true };
  }
  const data = dataset?.chats?.byLine?.[folder] || null;
  if (data?.line?.name) return { folder, name: data.line.name, data, primary: false };
  return { folder, name: meta.name, data, primary: false };
}

function timingDay(t) {
  return t?.day || String(t?.closedAt || t?.takenAt || t?.createdAt || t?.lastMessageAt || '').slice(0, 10);
}

function fmtRef(value) {
  const ms = parseMs(value);
  if (ms == null) return String(value || '—');
  const d = new Date(ms + 3 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function chatUrl(t) {
  return t?.uuid ? `https://online.saby.ru/consultations/${t.uuid}` : '';
}

function genStamp() {
  return new Date().toLocaleString('ru-RU', {
    day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function pad2(n) {
  return String(Math.max(0, Number(n) || 0)).padStart(2, '0');
}

function fmtNum1(n) {
  const v = round1(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace('.', ',');
}

function fmtDayShort(day) {
  const s = String(day || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s || '—';
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', timeZone: 'UTC' });
}

/**
 * Тепловая карта нагрузки по часам: строки — дни периода, столбцы — часы,
 * значение — среднее число чатов «В работе» за срез в этот час (по живым срезам).
 * При фильтре по группе/сотрудникам нагрузка считается по строкам операторов среза.
 */
function buildLoadHeatmap(snapshots, rangeStart, rangeEnd, options = {}) {
  const group = String(options.group || '').trim();
  const selectedEmployees = Array.isArray(options.selectedEmployees) ? options.selectedEmployees : [];
  const deptMap = options.deptMap || new Map();
  const scopeActive = Boolean(group) || selectedEmployees.length > 0;
  const selectedSet = new Set(selectedEmployees.map((v) => String(v)));
  const dayMap = new Map();
  const hoursSet = new Set();
  const hourTotals = new Map();
  let totalSnapshots = 0;
  let sumInProgressAll = 0;
  let countAll = 0;

  for (const snap of snapshots || []) {
    if (!snap || (snap.source && snap.source !== 'live')) continue;
    const ts = String(snap.ts || '');
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2})/.exec(ts);
    const day = (m && m[1]) || String(snap.day || '').slice(0, 10);
    if (!day || day < rangeStart || day > rangeEnd) continue;
    const hour = m ? Number(m[2]) : Number.NaN;
    if (!Number.isFinite(hour) || hour < 0 || hour > 23) continue;

    let inProgress = 0;
    let queue = 0;
    let unanswered = 0;
    let answered = 0;
    if (!scopeActive) {
      inProgress = Number(snap.totals?.inProgress) || 0;
      queue = Number(snap.totals?.new) || 0;
      unanswered = Number(snap.totals?.unanswered) || 0;
      answered = Number(snap.totals?.answered) || 0;
    } else {
      for (const row of snap.rows || []) {
        const name = row.op || row.name || '';
        if (selectedSet.size && !selectedSet.has(String(name))) continue;
        const dept = row.dept || deptMap.get(name) || '';
        if (group && dept !== group) continue;
        inProgress += Number(row.w) || 0;
        unanswered += Number(row.u) || 0;
        answered += Number(row.a) || 0;
      }
    }

    totalSnapshots += 1;
    sumInProgressAll += inProgress;
    countAll += 1;
    let d = dayMap.get(day);
    if (!d) {
      d = { day, hours: new Map(), count: 0, sumInProgress: 0 };
      dayMap.set(day, d);
    }
    let h = d.hours.get(hour);
    if (!h) {
      h = {
        hour, count: 0, sumInProgress: 0, sumQueue: 0, sumUnanswered: 0, sumAnswered: 0, maxInProgress: 0,
      };
      d.hours.set(hour, h);
    }
    h.count += 1;
    h.sumInProgress += inProgress;
    h.sumQueue += queue;
    h.sumUnanswered += unanswered;
    h.sumAnswered += answered;
    h.maxInProgress = Math.max(h.maxInProgress, inProgress);
    d.count += 1;
    d.sumInProgress += inProgress;

    let ah = hourTotals.get(hour);
    if (!ah) {
      ah = { hour, count: 0, sumInProgress: 0, sumQueue: 0, sumUnanswered: 0 };
      hourTotals.set(hour, ah);
    }
    ah.count += 1;
    ah.sumInProgress += inProgress;
    ah.sumQueue += queue;
    ah.sumUnanswered += unanswered;

    hoursSet.add(hour);
  }

  const days = [...dayMap.values()].filter((d) => d.count > 0).sort((a, b) => a.day.localeCompare(b.day));
  let hours = [...hoursSet].sort((a, b) => a - b);
  if (hours.length) {
    const minH = hours[0];
    const maxH = hours[hours.length - 1];
    hours = Array.from({ length: maxH - minH + 1 }, (_, i) => minH + i);
  } else {
    hours = Array.from({ length: 24 }, (_, i) => i);
  }

  let maxAvgInProgress = 0;
  const rows = days.map((d) => {
    const dayAvg = d.count ? round1(d.sumInProgress / d.count) : 0;
    const cells = hours.map((hour) => {
      const h = d.hours.get(hour);
      const avgInProgress = h && h.count ? round1(h.sumInProgress / h.count) : 0;
      const avgQueue = h && h.count ? round1(h.sumQueue / h.count) : 0;
      const avgUnanswered = h && h.count ? round1(h.sumUnanswered / h.count) : 0;
      const avgAnswered = h && h.count ? round1(h.sumAnswered / h.count) : 0;
      if (avgInProgress > maxAvgInProgress) maxAvgInProgress = avgInProgress;
      return {
        hour,
        samples: h?.count || 0,
        avgInProgress,
        avgQueue,
        avgUnanswered,
        avgAnswered,
        maxInProgress: h?.maxInProgress || 0,
      };
    });
    let peak = null;
    for (const cell of cells) {
      if (!peak || cell.avgInProgress > peak.avgInProgress) peak = cell;
    }
    return {
      day: d.day,
      samples: d.count,
      dayAvg,
      cells,
      peakHour: peak && peak.avgInProgress > 0 ? peak.hour : null,
      peakAvg: peak ? peak.avgInProgress : 0,
    };
  });

  let peak = null;
  for (const ah of hourTotals.values()) {
    const avgInProgress = ah.count ? round1(ah.sumInProgress / ah.count) : 0;
    const avgQueue = ah.count ? round1(ah.sumQueue / ah.count) : 0;
    const avgUnanswered = ah.count ? round1(ah.sumUnanswered / ah.count) : 0;
    if (!peak || avgInProgress > peak.avgInProgress) {
      peak = { hour: ah.hour, avgInProgress, avgQueue, avgUnanswered, samples: ah.count };
    }
  }

  return {
    available: rows.length > 0,
    hours,
    rows,
    maxAvgInProgress: round1(maxAvgInProgress),
    totalSnapshots,
    overallAvgInProgress: countAll ? round1(sumInProgressAll / countAll) : 0,
    peak,
    scoped: scopeActive,
  };
}

function collectHeavyIterationChats(timings) {
  const out = [];
  for (const t of timings || []) {
    const count = Number(t.iterationsCount);
    if (!Number.isFinite(count) || count <= 3) continue;
    const segmentParts = [];
    if (Number(t.sessionsTotal) > 1 || Number(t.session) > 1) segmentParts.push(`сессия ${t.session || 1}`);
    if (Number(t.operatorSegmentsTotal) > 1) segmentParts.push(`сегмент ${t.operatorSegment || 1}/${t.operatorSegmentsTotal}`);
    out.push({
      id: String(t.id || ''),
      uuid: t.uuid || '',
      client: t.client || '',
      counterparty: t.counterparty || '',
      operatorName: t.operatorName || 'Оператор не определён',
      operatorDept: t.operatorDept || '',
      iterationsCount: count,
      iterationSec: Number.isFinite(Number(t.iterationSec)) ? Number(t.iterationSec) : null,
      iterationTotalSec: Number.isFinite(Number(t.iterationTotalSec)) ? Number(t.iterationTotalSec) : null,
      maxIterationSec: Number.isFinite(Number(t.maxIterationSec)) ? Number(t.maxIterationSec) : null,
      solutionSec: Number.isFinite(Number(t.solutionSec)) ? Number(t.solutionSec) : null,
      status: t.status || '',
      segmentNote: segmentParts.join(' · '),
      reference: t.closedAt || t.takenAt || t.sessionStartRaw || t.day || '',
      key: t.key || `${t.id}:${t.session || 1}:${t.operatorSegment || 1}`,
    });
  }
  out.sort((a, b) => (
    b.iterationsCount - a.iterationsCount
    || (b.iterationTotalSec ?? 0) - (a.iterationTotalSec ?? 0)
    || (b.maxIterationSec ?? 0) - (a.maxIterationSec ?? 0)
    || a.id.localeCompare(b.id)
  ));
  return out;
}

/* ------------------------------------------------------------------ */
/*  Расчёт моделей отчётов                                             */
/* ------------------------------------------------------------------ */

function employeeStatsFromTimings(timings, deptMap) {
  const map = new Map();
  for (const t of timings || []) {
    const name = String(t.operatorName || '').trim();
    if (!name) continue;
    let e = map.get(name);
    if (!e) {
      e = {
        name,
        dept: t.operatorDept || deptMap.get(name) || '',
        processed: new Set(),
        sessions: 0,
        closed: new Set(),
        closedSessions: 0,
        noReply: 0,
        reactions: [],
        iterations: [],
        iterationTotalSec: 0,
        iterationTotalCount: 0,
        solutions: [],
        speedSolutions: [],
        closedSpeedSolutions: [],
      };
      map.set(name, e);
    }
    if (!e.dept && t.operatorDept) e.dept = t.operatorDept;
    e.processed.add(String(t.id));
    e.sessions += 1;
    if (Number.isFinite(Number(t.reactionSec)) && Number(t.reactionSec) >= 0) e.reactions.push(Number(t.reactionSec));
    if (Number.isFinite(Number(t.iterationSec)) && Number(t.iterationSec) >= 0) e.iterations.push(Number(t.iterationSec));
    if (Number(t.iterationsCount) > 0 && Number.isFinite(Number(t.iterationSec))) {
      const cnt = Number(t.iterationsCount);
      const total = Number.isFinite(Number(t.iterationTotalSec))
        ? Number(t.iterationTotalSec)
        : Number(t.iterationSec) * cnt;
      e.iterationTotalSec += total;
      e.iterationTotalCount += cnt;
    }
    if (Number.isFinite(Number(t.solutionSec)) && Number(t.solutionSec) >= 0) {
      e.solutions.push(Number(t.solutionSec));
      if (!t.noReply) {
        e.speedSolutions.push(Number(t.solutionSec));
        if (t.status === 'closed') e.closedSpeedSolutions.push(Number(t.solutionSec));
      }
    }
    if (t.noReply) e.noReply += 1;
    if (t.status === 'closed') {
      e.closed.add(String(t.id));
      e.closedSessions += 1;
    }
  }
  return [...map.values()];
}

function collectLongChats(timings) {
  const map = new Map();
  let total = 0;
  for (const t of timings || []) {
    const sol = Number(t.solutionSec);
    if (!Number.isFinite(sol) || sol <= 1200) continue;
    total += 1;
    const name = String(t.operatorName || '').trim() || 'Оператор не определён';
    let group = map.get(name);
    if (!group) {
      group = { name, dept: t.operatorDept || '', chats: [] };
      map.set(name, group);
    }
    if (!group.dept && t.operatorDept) group.dept = t.operatorDept;
    const segmentParts = [];
    if (Number(t.sessionsTotal) > 1 || Number(t.session) > 1) segmentParts.push(`сессия ${t.session || 1}`);
    if (Number(t.operatorSegmentsTotal) > 1) segmentParts.push(`сегмент ${t.operatorSegment || 1}/${t.operatorSegmentsTotal}`);
    group.chats.push({
      id: String(t.id || ''),
      uuid: t.uuid || '',
      client: t.client || '',
      counterparty: t.counterparty || '',
      solutionSec: sol,
      iterationSec: Number.isFinite(Number(t.iterationSec)) ? Number(t.iterationSec) : null,
      iterationsCount: Number(t.iterationsCount) > 0 ? Number(t.iterationsCount) : null,
      reactionSec: Number.isFinite(Number(t.reactionSec)) ? Number(t.reactionSec) : null,
      status: t.status || '',
      noReply: Boolean(t.noReply),
      solutionBasis: t.solutionBasis || '',
      reference: t.closedAt || t.takenAt || t.sessionStartRaw || t.day || '',
      segmentNote: segmentParts.join(' · '),
      key: t.key || `${t.id}:${t.session || 1}:${t.operatorSegment || 1}`,
    });
  }
  const groups = [...map.values()].map((g) => ({
    ...g,
    chats: [...g.chats].sort((a, b) => b.solutionSec - a.solutionSec || a.id.localeCompare(b.id)),
  })).sort((a, b) => b.chats.length - a.chats.length || a.name.localeCompare(b.name, 'ru'));
  return { groups, total };
}

function computeMainReport(dataset, opts = {}) {
  const folder = opts.lineKey || primaryFolderOf(dataset);
  const line = getLineInfo(dataset, folder);
  const rangeStart = opts.rangeStart || '';
  const rangeEnd = opts.rangeEnd || rangeStart;
  const periodLabel = opts.rangeLabel || (rangeStart === rangeEnd ? rangeStart : `${rangeStart} — ${rangeEnd}`);
  const group = String(opts.group || '');
  const selectedEmployees = Array.isArray(opts.selectedEmployees) ? opts.selectedEmployees : [];
  const scopeActive = Boolean(group) || selectedEmployees.length > 0;
  const timings = line.data?.chatTimings || [];
  const deptMap = deptMapOf(line.data);
  const deptOf = (t) => t.operatorDept || deptMap.get(t.operatorName) || '';
  const inRange = timings.filter((t) => {
    const day = timingDay(t);
    return day >= rangeStart && day <= rangeEnd;
  });
  const matchesScope = (t) => {
    if (!scopeActive) return true;
    if (group && deptOf(t) !== group) return false;
    if (selectedEmployees.length && !selectedEmployees.includes(t.operatorName)) return false;
    return true;
  };
  const scoped = inRange.filter(matchesScope);

  const byChat = new Map();
  for (const t of timings) {
    const id = String(t.id || '');
    if (!id) continue;
    if (!byChat.has(id)) byChat.set(id, []);
    byChat.get(id).push(t);
  }
  const newChatIds = new Set();
  for (const [id, list] of byChat) {
    const createdRaw = list.find((t) => t.createdAt)?.createdAt || '';
    const createdDay = /^\d{4}-\d{2}-\d{2}/.test(String(createdRaw))
      ? String(createdRaw).slice(0, 10)
      : (list.map(timingDay).filter(Boolean).sort()[0] || '');
    if (!(createdDay >= rangeStart && createdDay <= rangeEnd)) continue;
    if (scopeActive && !list.some(matchesScope)) continue;
    newChatIds.add(id);
  }
  const overdueIds = new Set();
  const longIds = new Set();
  for (const t of scoped) {
    if (Number.isFinite(Number(t.iterationSec)) && Number(t.iterationSec) > 300) overdueIds.add(String(t.id));
    if (Number.isFinite(Number(t.solutionSec)) && Number(t.solutionSec) > 1200) longIds.add(String(t.id));
  }

  const heatmap = buildLoadHeatmap(line.data?.snapshots || [], rangeStart, rangeEnd, {
    group,
    selectedEmployees,
    deptMap,
  });
  const heavyIterationsChats = collectHeavyIterationChats(scoped);
  const reactions = scoped
    .map((t) => Number(t.reactionSec))
    .filter((v) => Number.isFinite(v) && v >= 0);
  const iterations = scoped
    .map((t) => Number(t.iterationSec))
    .filter((v) => Number.isFinite(v) && v >= 0);
  const solutions = scoped
    .filter((t) => !t.noReply)
    .map((t) => Number(t.solutionSec))
    .filter((v) => Number.isFinite(v) && v >= 0);
  const avgReaction = avg(reactions);
  const medReaction = median(reactions);
  const avgIteration = avg(iterations);
  const medIteration = median(iterations);
  const avgSolution = avg(solutions);
  const medSolution = median(solutions);
  const reactionTargetPct = reactions.length
    ? Math.round((reactions.filter((v) => v <= 60).length / reactions.length) * 100)
    : null;
  const iterationTargetPct = iterations.length
    ? Math.round((iterations.filter((v) => v <= 300).length / iterations.length) * 100)
    : null;
  const solutionTargetPct = solutions.length
    ? Math.round((solutions.filter((v) => v <= 1200).length / solutions.length) * 100)
    : null;
  const noReplyCount = scoped.filter((t) => t.noReply).length;
  const transferredCount = scoped.filter((t) => t.status === 'transferred').length;
  const resumedChatsCount = new Set(scoped.filter((t) => t.resumed).map((t) => String(t.id))).size;
  const employeesWithData = new Set(scoped.map((t) => t.operatorName).filter(Boolean)).size;
  const overduePct = newChatIds.size ? Math.round((overdueIds.size / newChatIds.size) * 100) : null;
  const longPct = newChatIds.size ? Math.round((longIds.size / newChatIds.size) * 100) : null;
  let peakCell = null;
  for (const row of heatmap.rows) {
    for (const cell of row.cells) {
      if (cell.avgInProgress > 0 && (!peakCell || cell.avgInProgress > peakCell.avgInProgress)) {
        peakCell = { ...cell, day: row.day };
      }
    }
  }
  const peakLabel = peakCell
    ? `${fmtDayShort(peakCell.day)} ${pad2(peakCell.hour)}:00 · ${fmtNum1(peakCell.avgInProgress)} в работе`
    : '—';
  const facts = [
    { label: 'Сессий в расчёте', value: fmtNum(scoped.length) },
    { label: 'Сотрудников с данными', value: fmtNum(employeesWithData) },
    { label: 'Передано / возобновлено', value: `${fmtNum(transferredCount)} / ${fmtNum(resumedChatsCount)}` },
    { label: 'Сессий без ответа', value: fmtNum(noReplyCount) },
    {
      label: 'Просрочено / длительных от новых',
      value: overduePct == null ? '—' : `${overduePct}% / ${longPct}%`,
    },
    {
      label: 'Ср. в работе за срез / пик',
      value: heatmap.available
        ? `${fmtNum1(heatmap.overallAvgInProgress)} / ${heatmap.peak ? `${pad2(heatmap.peak.hour)}:00 (${fmtNum1(heatmap.peak.avgInProgress)})` : '—'}`
        : '—',
    },
  ];

  const employees = employeeStatsFromTimings(scoped, deptMap);
  const topPerformance = [...employees]
    .filter((e) => e.closed.size > 0 || e.closedSessions > 0)
    .sort((a, b) => b.closed.size - a.closed.size || b.closedSessions - a.closedSessions || b.processed.size - a.processed.size || a.name.localeCompare(b.name, 'ru'))
    .slice(0, 10)
    .map((e) => ({
      name: e.name,
      dept: e.dept,
      closed: e.closed.size,
      closedSessions: e.closedSessions,
      processed: e.processed.size,
      avgReaction: avg(e.reactions),
    }));
  const topSpeed = [...employees]
    .filter((e) => e.closedSpeedSolutions.length > 0)
    .map((e) => ({
      name: e.name,
      dept: e.dept,
      avgSolution: avg(e.closedSpeedSolutions),
      medSolution: median(e.closedSpeedSolutions),
      resolvedCount: e.closedSpeedSolutions.length,
    }))
    .sort((a, b) => a.avgSolution - b.avgSolution || b.resolvedCount - a.resolvedCount || a.name.localeCompare(b.name, 'ru'))
    .slice(0, 10);

  const metaRight = scopeActive
    ? [group, selectedEmployees.length ? selectedEmployees.join(', ') : ''].filter(Boolean).join(' · ')
    : line.name;
  const subtitle = 'Итоги работы линии за выбранный период: новые обращения, просрочки, длительные решения, нагрузка по часам и лучшие сотрудники.';
  const legend = [
    'Просроченные — чаты, в которых средняя итерация больше 5 минут (среднее по всем итерациям сессии).',
    'Итерация — от первого неотвеченного сообщения клиента (первая — от поступления в линию) до первого ответа оператора; в скобках — число итераций в сессии.',
    'Длительные — чаты, время решения которых больше 20 минут.',
    'Тепловая карта — среднее число чатов «В работе» за срез в течение часа по живым срезам; чем темнее ячейка, тем выше нагрузка.',
    'Чаты с > 3 итерациями — сессии с числом итераций больше трёх, отсортированы по числу итераций.',
    'В расчёте: сессий таймингов ' + fmtNum(scoped.length)
      + (scopeActive ? ' · с учётом фильтра группы/сотрудников.' : '.'),
  ];
  const safeLine = String(line.name || folder).replace(/[^\wа-яёА-ЯЁ]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'line';
  return {
    reportType: 'main',
    title: `Отчёт по чатам: ${line.name}`,
    lineName: line.name,
    filenameBase: `otchet_chaty_${safeLine}_${rangeStart}_${rangeEnd}`,
    subtitle,
    periodLabel,
    metaRight,
    generated: genStamp(),
    newChats: newChatIds.size,
    overdueCount: overdueIds.size,
    longCount: longIds.size,
    scopedEvents: scoped.length,
    kpis: [
      { label: 'Новые чаты за период', value: newChatIds.size, sub: 'чатов создано/поступило в линию', tone: 'blue' },
      {
        label: 'Просроченные',
        value: overdueIds.size,
        sub: overduePct == null ? 'средняя итерация больше 5 минут' : `${overduePct}% от новых · итерация больше 5 минут`,
        tone: 'amber',
      },
      {
        label: 'Длительные',
        value: longIds.size,
        sub: longPct == null ? 'решение больше 20 минут' : `${longPct}% от новых · решение больше 20 минут`,
        tone: 'rose',
      },
      {
        label: 'Ср. реакция',
        value: fmtDur(avgReaction),
        sub: `медиана ${fmtDur(medReaction)} · в цели ≤ 1 мин: ${reactionTargetPct == null ? '—' : `${reactionTargetPct}%`}`,
        tone: 'indigo',
      },
      {
        label: 'Ср. итерация',
        value: fmtDur(avgIteration),
        sub: `медиана ${fmtDur(medIteration)} · в цели ≤ 5 мин: ${iterationTargetPct == null ? '—' : `${iterationTargetPct}%`}`,
        tone: 'blue',
      },
      {
        label: 'Ср. решение',
        value: fmtDur(avgSolution),
        sub: `медиана ${fmtDur(medSolution)} · ≤ 20 мин: ${solutionTargetPct == null ? '—' : `${solutionTargetPct}%`}`,
        tone: 'green',
      },
    ],
    facts,
    heatmap,
    peakLabel,
    heavyIterationsChats,
    heavyIterationsTotal: heavyIterationsChats.length,
    averages: {
      reactionSec: avgReaction,
      medianReactionSec: medReaction,
      iterationSec: avgIteration,
      medianIterationSec: medIteration,
      solutionSec: avgSolution,
      medianSolutionSec: medSolution,
      reactionTargetPct,
      iterationTargetPct,
      solutionTargetPct,
    },
    topPerformance,
    topSpeed,
    legend,
    summary: {
      rows: scoped.length,
      totalEvents: scoped.length,
      newChats: newChatIds.size,
      overdueCount: overdueIds.size,
      longCount: longIds.size,
      heavyIterationsCount: heavyIterationsChats.length,
      avgReactionSec: avgReaction,
      avgIterationSec: avgIteration,
      avgSolutionSec: avgSolution,
      topPerformer: topPerformance[0]?.name || null,
      topSpeed: topSpeed[0]?.name || null,
      message: `Основной отчёт: новых ${newChatIds.size}, просроченных ${overdueIds.size}, длительных ${longIds.size}, чатов с >3 итерациями ${heavyIterationsChats.length}`,
    },
  };
}

function computeTest2LReport(dataset, opts = {}) {
  const rangeStart = opts.rangeStart || '';
  const rangeEnd = opts.rangeEnd || rangeStart;
  const periodLabel = opts.rangeLabel || (rangeStart === rangeEnd ? rangeStart : `${rangeStart} — ${rangeEnd}`);
  const group = String(opts.group || '').trim();
  const selectedEmployees = Array.isArray(opts.selectedEmployees) ? opts.selectedEmployees : [];
  const scopeActive = Boolean(group) || selectedEmployees.length > 0;
  const requestedLine = String(opts.lineKey || '').trim();
  const allSecondFolders = [
    { folder: 'channel,2834849', shortLabel: '2л ЭДО и БП' },
    { folder: 'channel,2834853', shortLabel: '2л ИР · интеграционные решения' },
  ];
  // Если выбрана конкретная линия 2-й ступени — формируем отчёт только по ней;
  // если выбрана 1-я линия (или линия не задана) — по обеим линиям 2л, как раньше.
  const folders = allSecondFolders.some((f) => f.folder === requestedLine)
    ? allSecondFolders.filter((f) => f.folder === requestedLine)
    : allSecondFolders;
  let totalEvents = 0;
  let totalEmployees = 0;
  const lines = [];
  for (const cfg of folders) {
    const line = getLineInfo(dataset, cfg.folder);
    const timingsAll = line.data?.chatTimings || [];
    const deptMap = deptMapOf(line.data);
    const deptOf = (t) => t.operatorDept || deptMap.get(t.operatorName) || '';
    const timings = timingsAll.filter((t) => {
      const day = timingDay(t);
      if (!(day >= rangeStart && day <= rangeEnd)) return false;
      if (group && deptOf(t) !== group) return false;
      if (selectedEmployees.length && !selectedEmployees.includes(t.operatorName)) return false;
      return true;
    });
    const employees = employeeStatsFromTimings(timings, deptMap)
      .map((e) => {
        const speedAvg = avg(e.speedSolutions);
        const speedMed = median(e.speedSolutions);
        const targetCount = e.speedSolutions.filter((v) => Number(v) <= 1200).length;
        return {
          name: e.name,
          dept: e.dept,
          processed: e.processed.size,
          sessions: e.sessions,
          closed: e.closed.size,
          closedSessions: e.closedSessions,
          noReply: e.noReply,
          avgReaction: avg(e.reactions),
          avgIteration: e.iterationTotalCount > 0
            ? e.iterationTotalSec / e.iterationTotalCount
            : avg(e.iterations),
          avgSolution: speedAvg,
          medSolution: speedMed,
          targetPct: e.speedSolutions.length ? Math.round((targetCount / e.speedSolutions.length) * 100) : null,
        };
      })
      .sort((a, b) => b.processed - a.processed || b.closedSessions - a.closedSessions || a.name.localeCompare(b.name, 'ru'));

    const uniqueChats = new Set(timings.map((t) => String(t.id)));
    const closedChats = new Set(timings.filter((t) => t.status === 'closed').map((t) => String(t.id)));
    const noReply = timings.filter((t) => t.noReply).length;
    const lineSpeed = timings
      .filter((t) => !t.noReply && Number.isFinite(Number(t.solutionSec)) && Number(t.solutionSec) >= 0)
      .map((t) => Number(t.solutionSec));
    const lineAvgSolution = avg(lineSpeed);
    const lineMedSolution = median(lineSpeed);
    const lineTarget = lineSpeed.length ? Math.round((lineSpeed.filter((v) => v <= 1200).length / lineSpeed.length) * 100) : null;
    const { groups: longChatGroups, total: longChatsTotal } = collectLongChats(timings);
    totalEvents += timings.length;
    totalEmployees += employees.length;
    lines.push({
      folder: cfg.folder,
      name: line.name,
      shortLabel: cfg.shortLabel,
      uniqueChats: uniqueChats.size,
      closedChats: closedChats.size,
      closedSessions: employees.reduce((s, e) => s + e.closedSessions, 0),
      noReply,
      avgSolution: lineAvgSolution,
      medSolution: lineMedSolution,
      targetPct: lineTarget,
      employees,
      longChatsTotal,
      longChatsGroups: longChatGroups,
    });
  }
  const subtitle = 'Детализация по времени и количеству обработанных чатов на сотрудниках — для анализа корректности руководителем 2-й линии.';
  const legend = [
    'Обработано чатов — уникальные чаты, в которых у сотрудника есть сессия/сегмент за период.',
    'Сессии — число сессий/сегментов сотрудника (с учётом передач и возобновлений).',
    'Ср. решение и «≤ 20 мин» считаются без сессий «не ответил».',
    'Ср. итерация — среднее по всем итерациям сессий: от первого неотвеченного сообщения клиента (первая — от поступления в линию) до первого ответа оператора; в скобках у чата — число итераций в сессии.',
    'Длительные чаты — сессии с решением больше 20 минут; список раскрывается в блоке ниже.',
  ];
  if (scopeActive) {
    legend.push(`Фильтр отчёта: ${[group, selectedEmployees.join(', ')].filter(Boolean).join(' · ')}.`);
  }
  const title = lines.length === 1
    ? `Тестовая выгрузка: ${lines[0].name}`
    : 'Тестовая выгрузка: 2л ЭДО и БП и 2л ИР';
  const metaRight = [
    ...lines.map((l) => l.shortLabel || l.name),
    ...(scopeActive ? [group, selectedEmployees.join(', ')].filter(Boolean) : []),
  ].join(' · ');
  return {
    reportType: 'test_2l',
    title,
    filenameBase: `testovaya_vygruzka_2l_${rangeStart}_${rangeEnd}`,
    subtitle,
    periodLabel,
    metaRight,
    generated: genStamp(),
    totalEmployees,
    totalEvents,
    lines,
    legend,
    summary: {
      rows: totalEvents,
      totalEvents,
      totalEmployees,
      lines: lines.length,
      group: group || null,
      message: `Тестовая выгрузка 2л: сессий ${totalEvents}, сотрудников ${totalEmployees}${group ? `, группа: ${group}` : ''}`,
    },
  };
}

/* ------------------------------------------------------------------ */
/*  HTML-предпросмотр                                                   */
/* ------------------------------------------------------------------ */

function baseShell({ title, subtitle, periodLabel, metaRight, bodyHtml }) {
  const generated = genStamp();
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root {
    --ink: #1e293b; --muted: #64748b; --line: #e2e8f0; --bg: #f1f5f9;
    --indigo: #4f46e5; --blue: #2563eb; --green: #059669; --amber: #d97706; --rose: #e11d48; --orange: #ea580c;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; font-size: 14px; line-height: 1.45; }
  .page { max-width: 1180px; margin: 0 auto; padding: 28px 24px 48px; }
  .hero { background: linear-gradient(120deg, #172554 0%, #312e81 55%, #4c1d95 100%); color: #fff; border-radius: 20px; padding: 26px 28px; display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; box-shadow: 0 18px 36px rgba(30, 41, 59, 0.18); }
  .hero-eyebrow { font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; color: rgba(255,255,255,0.68); font-weight: 700; margin-bottom: 8px; }
  .hero h1 { margin: 0 0 8px; font-size: 27px; line-height: 1.18; letter-spacing: -0.02em; }
  .hero-sub { font-size: 14px; color: rgba(255,255,255,0.86); margin: 0; }
  .hero-meta { margin-top: 14px; display: flex; flex-wrap: wrap; gap: 8px; }
  .hero-chip { display: inline-flex; align-items: center; padding: 5px 10px; border-radius: 999px; background: rgba(255,255,255,0.12); border: 1px solid rgba(255,255,255,0.18); font-size: 12px; white-space: nowrap; }
  .print-btn { flex-shrink: 0; appearance: none; border: 1px solid rgba(255,255,255,0.35); background: rgba(255,255,255,0.14); color: #fff; border-radius: 10px; padding: 9px 14px; font-size: 12.5px; font-weight: 600; cursor: pointer; }
  .print-btn:hover { background: rgba(255,255,255,0.24); }
  .section { margin-top: 22px; background: #fff; border: 1px solid var(--line); border-radius: 18px; padding: 20px 22px; box-shadow: 0 6px 20px rgba(15, 23, 42, 0.04); }
  .section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
  .section-title { margin: 0; font-size: 17px; font-weight: 700; letter-spacing: -0.01em; }
  .section-note { font-size: 12px; color: var(--muted); }
  .kpi-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; margin-top: 18px; }
  .kpi-grid.kpi-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .kpi { background: #fff; border: 1px solid var(--line); border-radius: 16px; padding: 16px 18px; position: relative; overflow: hidden; }
  .kpi::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 4px; background: var(--accent, var(--indigo)); }
  .kpi-label { font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
  .kpi-value { font-size: 30px; font-weight: 750; letter-spacing: -0.03em; line-height: 1.15; margin-top: 7px; font-variant-numeric: tabular-nums; }
  .kpi-sub { margin-top: 4px; font-size: 12px; color: var(--muted); }
  .tone-blue { --accent: var(--blue); }
  .tone-green { --accent: var(--green); }
  .tone-amber { --accent: var(--amber); }
  .tone-rose { --accent: var(--rose); }
  .tone-indigo { --accent: var(--indigo); }
  .tone-orange { --accent: var(--orange); }
  .grid-2 { display: grid; grid-template-columns: 1fr; gap: 18px; margin-top: 18px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.8px; }
  thead th { text-align: left; padding: 8px 10px; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); border-bottom: 2px solid var(--line); white-space: nowrap; }
  tbody td { padding: 8px 10px; border-bottom: 1px solid #eef2f7; vertical-align: middle; }
  tbody tr:last-child td { border-bottom: none; }
  tbody tr:nth-child(even) td { background: #fafbfd; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .rank { display: inline-flex; width: 22px; height: 22px; align-items: center; justify-content: center; border-radius: 999px; background: #eef2ff; color: #4338ca; font-weight: 700; font-size: 11.5px; }
  .rank.top1 { background: #fef3c7; color: #b45309; }
  .rank.top2 { background: #e2e8f0; color: #475569; }
  .rank.top3 { background: #ffedd5; color: #c2410c; }
  .person { font-weight: 650; color: #0f172a; }
  .dept { margin-top: 1px; font-size: 11px; color: var(--muted); }
  .badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 650; white-space: nowrap; }
  .badge-indigo { background: #eef2ff; color: #4338ca; }
  .badge-green { background: #ecfdf5; color: #047857; }
  .badge-amber { background: #fffbeb; color: #b45309; }
  .badge-rose { background: #fff1f2; color: #be123c; }
  .badge-orange { background: #fff7ed; color: #c2410c; }
  .bar { height: 5px; border-radius: 99px; background: #eef2f7; overflow: hidden; margin-top: 2px; }
  .bar > i { display: block; height: 100%; border-radius: 99px; background: linear-gradient(90deg, #6366f1, #8b5cf6); }
  .bar.green > i { background: linear-gradient(90deg, #10b981, #34d399); }
  .line-block + .line-block { margin-top: 26px; padding-top: 22px; border-top: 1px dashed #cbd5e1; }
  .line-heading { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
  .line-heading h3 { margin: 0; font-size: 18px; }
  .line-pill { padding: 3px 10px; border-radius: 999px; background: #eef2ff; color: #4338ca; font-size: 11.5px; font-weight: 650; }
  .empty { padding: 20px; text-align: center; color: var(--muted); background: #f8fafc; border-radius: 12px; border: 1px dashed var(--line); }
  .foot { margin-top: 26px; color: var(--muted); font-size: 11.5px; display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .legend { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 10px; color: var(--muted); font-size: 11.5px; }
  a { color: #4338ca; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .long-chats { margin-top: 16px; border: 1px solid #e2e8f0; border-radius: 12px; background: #f8fafc; overflow: hidden; }
  .long-chats > summary { cursor: pointer; padding: 11px 14px; font-size: 12.8px; font-weight: 700; color: #334155; list-style: none; display: flex; align-items: center; gap: 8px; }
  .long-chats > summary::-webkit-details-marker { display: none; }
  .long-chats > summary::before { content: "▸"; color: #6366f1; font-size: 12px; transition: transform 0.15s; }
  .long-chats[open] > summary::before { transform: rotate(90deg); }
  .long-chats > summary:hover { background: #f1f5f9; }
  .long-body { padding: 2px 14px 14px; border-top: 1px solid #e2e8f0; }
  .long-group { margin-top: 12px; }
  .long-group-head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 7px; margin-bottom: 5px; font-size: 12.8px; }
  .long-group-head .count { font-size: 11px; font-weight: 700; color: #be123c; background: #fff1f2; border-radius: 999px; padding: 1px 7px; }
  .long-table { font-size: 11.8px; background: #fff; border: 1px solid #e2e8f0; border-radius: 9px; overflow: hidden; }
  .long-table thead th { font-size: 9.5px; padding: 6px 8px; }
  .long-table tbody td { padding: 6px 8px; }
  .long-note { font-size: 10.5px; color: var(--muted); margin-top: 1px; }
  .facts-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; margin-top: 14px; }
  .fact { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; }
  .fact-label { font-size: 9.8px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: var(--muted); }
  .fact-value { margin-top: 4px; font-size: 14px; font-weight: 700; color: #0f172a; font-variant-numeric: tabular-nums; line-height: 1.25; }
  .heatmap-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 12px; background: #fff; }
  .heatmap-table { min-width: 640px; border-collapse: separate; border-spacing: 2px; font-size: 11px; }
  .heatmap-table thead th { padding: 5px 4px; font-size: 9px; text-align: center; border-bottom: none; letter-spacing: 0.02em; }
  .heatmap-table tbody td { padding: 0; border-bottom: none; vertical-align: middle; }
  .heatmap-table tbody tr:nth-child(even) td { background: transparent; }
  .heatmap-table tbody th { padding: 4px 8px; text-align: left; font-size: 11px; font-weight: 650; color: #334155; white-space: nowrap; border-bottom: none; }
  .heatmap-table .heat-cell { height: 30px; min-width: 30px; padding: 2px 3px; text-align: center; font-size: 10.5px; font-weight: 650; font-variant-numeric: tabular-nums; border-radius: 5px; cursor: default; }
  .heatmap-table .heat-peak { text-align: right; padding: 4px 8px; font-size: 10.5px; color: #334155; white-space: nowrap; }
  .heatmap-legend { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-top: 10px; font-size: 11px; color: var(--muted); }
  .heat-scale { display: inline-block; width: 150px; height: 10px; border-radius: 99px; background: linear-gradient(90deg, rgba(79,70,229,0.08), rgba(79,70,229,0.88)); }
  .heavy-badge { display: inline-flex; min-width: 24px; justify-content: center; padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 700; background: #eef2ff; color: #4338ca; }
  .heavy-badge.hot { background: #fff1f2; color: #be123c; }
  .heavy-badge.warm { background: #fffbeb; color: #b45309; }
  .muted { color: var(--muted); }
  @media (max-width: 900px) {
    .kpi-grid, .kpi-grid.kpi-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .facts-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .hero { flex-direction: column; }
  }
  @media print {
    body { background: #fff; }
    .page { padding: 0; max-width: none; }
    .hero { border-radius: 12px; box-shadow: none; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .section, .kpi, .fact { box-shadow: none; break-inside: avoid; }
    .heatmap-table .heat-cell { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .print-btn { display: none; }
  }
</style>
</head>
<body>
<div class="page">
  <header class="hero">
    <div>
      <div class="hero-eyebrow">WorkAnalytics · Отчёт по чатам</div>
      <h1>${esc(title)}</h1>
      <p class="hero-sub">${esc(subtitle)}</p>
      <div class="hero-meta">
        <span class="hero-chip">Период: ${esc(periodLabel)}</span>
        ${metaRight ? `<span class="hero-chip">${esc(metaRight)}</span>` : ''}
      </div>
    </div>
    <button type="button" class="print-btn" onclick="window.print()">Печать / сохранить PDF</button>
  </header>
  ${bodyHtml}
  <div class="foot">
    <span>Сформировано: ${esc(generated)} · WorkAnalytics</span>
    <span>Данные: чаты и тайминги выбранной линии за период</span>
  </div>
</div>
</body>
</html>`;
}

function renderFactsHtml(model) {
  const facts = model.facts || [];
  if (!facts.length) return '';
  return `
    <div class="facts-grid">
      ${facts.map((f) => `
        <div class="fact">
          <div class="fact-label">${esc(f.label)}</div>
          <div class="fact-value">${esc(f.value)}</div>
        </div>`).join('')}
    </div>`;
}

function renderHeatmapHtml(model) {
  const heatmap = model.heatmap;
  if (!heatmap || !heatmap.available) {
    return `
      <section class="section">
        <div class="section-head">
          <h2 class="section-title">Тепловая карта нагрузки по часам</h2>
          <span class="section-note">по живым срезам за период</span>
        </div>
        <div class="empty">Нет живых срезов за выбранный период — тепловая карта недоступна</div>
      </section>`;
  }
  const maxAvg = Math.max(0.01, Number(heatmap.maxAvgInProgress) || 0);
  const headHours = heatmap.hours.map((h) => `<th class="num">${pad2(h)}</th>`).join('');
  const rowsHtml = heatmap.rows.map((row) => {
    const cells = row.cells.map((cell) => {
      const ratio = Math.max(0, Math.min(1, (Number(cell.avgInProgress) || 0) / maxAvg));
      const alpha = cell.avgInProgress > 0 ? Math.min(0.88, 0.08 + 0.80 * Math.sqrt(ratio)) : 0;
      const color = ratio > 0.55 ? '#ffffff' : '#1e293b';
      const title = `${fmtDayShort(row.day)} ${pad2(cell.hour)}:00–${pad2(cell.hour)}:59 · срезов: ${fmtNum(cell.samples)} · в работе ср.: ${fmtNum1(cell.avgInProgress)} (макс. ${fmtNum(cell.maxInProgress)}) · очередь ср.: ${fmtNum1(cell.avgQueue)} · неотвеченных ср.: ${fmtNum1(cell.avgUnanswered)} · отвеченных ср.: ${fmtNum1(cell.avgAnswered)}`;
      const style = cell.avgInProgress > 0
        ? `background:rgba(79,70,229,${alpha.toFixed(2)});color:${color};`
        : 'background:transparent;color:#cbd5e1;';
      return `<td class="heat-cell" style="${style}" title="${esc(title)}">${cell.avgInProgress > 0 ? fmtNum1(cell.avgInProgress) : '·'}</td>`;
    }).join('');
    const peak = row.peakHour == null ? '—' : `${pad2(row.peakHour)}:00 · ${fmtNum1(row.peakAvg)}`;
    return `
      <tr>
        <th>${esc(fmtDayShort(row.day))}</th>
        ${cells}
        <td class="heat-peak">${esc(peak)}</td>
      </tr>`;
  }).join('');
  const note = heatmap.scoped
    ? 'Среднее число чатов «В работе» за срез в течение часа по операторам выбранной группы/сотрудников (живые срезы линии).'
    : 'Среднее число чатов «В работе» за срез в течение часа по живым срезам линии; наведите на ячейку для очереди, неотвеченных и отвеченных.';
  return `
    <section class="section">
      <div class="section-head">
        <h2 class="section-title">Тепловая карта нагрузки по часам</h2>
        <span class="section-note">${model.peakLabel && model.peakLabel !== '—' ? `пик: ${esc(model.peakLabel)}` : `срезов: ${fmtNum(heatmap.totalSnapshots)}`}</span>
      </div>
      <div class="heatmap-wrap">
        <table class="heatmap-table">
          <thead>
            <tr>
              <th>День</th>
              ${headHours}
              <th class="num">Пик дня</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <div class="heatmap-legend">
        <span>меньше</span><span class="heat-scale"></span><span>больше</span>
        <span>· ${esc(note)}</span>
      </div>
    </section>`;
}

function chatStatusBadgeHtml(chat) {
  if (chat.status === 'transferred') return '<span class="badge badge-orange">Передан</span>';
  if (chat.status === 'closed') return '<span class="badge badge-indigo">Завершено</span>';
  return `<span class="badge badge-amber">${esc(chat.status || '—')}</span>`;
}

function renderHeavyIterationsHtml(model) {
  const list = model.heavyIterationsChats || [];
  const total = list.length;
  if (!total) {
    return `
      <details class="long-chats heavy-iterations">
        <summary>Чаты с числом итераций &gt; 3: 0</summary>
        <div class="long-body"><div class="empty">Чатов с более чем 3 итерациями за период нет</div></div>
      </details>`;
  }
  const rows = list.map((chat) => {
    const url = chatUrl(chat);
    const chatCell = url
      ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"><b>#${esc(chat.id)}</b></a>`
      : `<b>#${esc(chat.id)}</b>`;
    const client = `${esc(chat.client || '—')}${chat.counterparty && chat.counterparty !== chat.client ? `<div class="long-note">${esc(chat.counterparty)}</div>` : ''}`;
    const badgeCls = chat.iterationsCount >= 6 ? 'hot' : chat.iterationsCount >= 5 ? 'warm' : '';
    return `
      <tr>
        <td>${chatCell}${chat.segmentNote ? `<div class="long-note">${esc(chat.segmentNote)}</div>` : ''}</td>
        <td>${client}</td>
        <td><div class="person">${esc(chat.operatorName || '—')}</div>${chat.operatorDept ? `<div class="long-note">${esc(chat.operatorDept)}</div>` : ''}</td>
        <td class="nowrap">${esc(fmtRef(chat.reference))}</td>
        <td class="num"><span class="heavy-badge ${badgeCls}">${fmtNum(chat.iterationsCount)}</span></td>
        <td class="num">${fmtDur(chat.iterationSec)}</td>
        <td class="num">${fmtDur(chat.iterationTotalSec)}</td>
        <td class="num">${fmtDur(chat.maxIterationSec)}</td>
        <td class="num"><b>${fmtDur(chat.solutionSec)}</b></td>
        <td>${chatStatusBadgeHtml(chat)}</td>
      </tr>`;
  }).join('');
  return `
    <details class="long-chats heavy-iterations">
      <summary>Чаты с числом итераций &gt; 3: ${fmtNum(total)} · отсортированы по числу итераций</summary>
      <div class="long-body">
        <div class="long-note" style="margin-bottom:6px">Показаны все сессии с числом итераций больше 3. Ср. итерация — среднее по итерациям сессии; сумма — общее время итераций.</div>
        <table class="long-table">
          <thead>
            <tr>
              <th>Чат</th><th>Клиент</th><th>Оператор</th><th>Когда</th>
              <th class="num">Итераций</th><th class="num">Ср. итерация</th><th class="num">Сумма</th>
              <th class="num">Макс.</th><th class="num">Решение</th><th>Статус</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </details>`;
}

function renderMainHtml(model) {
  const maxClosed = Math.max(1, ...model.topPerformance.map((e) => e.closed));
  const perfRows = model.topPerformance.length
    ? model.topPerformance.map((e, idx) => `
      <tr>
        <td class="num"><span class="rank ${idx === 0 ? 'top1' : idx === 1 ? 'top2' : idx === 2 ? 'top3' : ''}">${idx + 1}</span></td>
        <td><div class="person">${esc(e.name)}</div>${e.dept ? `<div class="dept">${esc(e.dept)}</div>` : ''}</td>
        <td class="num"><b>${fmtNum(e.closed)}</b><div class="bar"><i style="width:${Math.round((e.closed / maxClosed) * 100)}%"></i></div></td>
        <td class="num">${fmtNum(e.closedSessions)}</td>
        <td class="num">${fmtNum(e.processed)}</td>
        <td class="num">${fmtDur(e.avgReaction)}</td>
      </tr>`).join('')
    : '<tr><td colspan="6"><div class="empty">Нет закрытых чатов за выбранный период</div></td></tr>';
  const maxSpeed = Math.max(1, ...model.topSpeed.map((e) => e.avgSolution || 0));
  const speedRows = model.topSpeed.length
    ? model.topSpeed.map((e, idx) => `
      <tr>
        <td class="num"><span class="rank ${idx === 0 ? 'top1' : idx === 1 ? 'top2' : idx === 2 ? 'top3' : ''}">${idx + 1}</span></td>
        <td><div class="person">${esc(e.name)}</div>${e.dept ? `<div class="dept">${esc(e.dept)}</div>` : ''}</td>
        <td class="num"><b>${fmtDur(e.avgSolution)}</b><div class="bar green"><i style="width:${Math.round(((e.avgSolution || 0) / maxSpeed) * 100)}%"></i></div></td>
        <td class="num">${fmtDur(e.medSolution)}</td>
        <td class="num">${fmtNum(e.resolvedCount)}</td>
        <td class="num"><span class="badge ${e.avgSolution <= 1200 ? 'badge-green' : e.avgSolution <= 1800 ? 'badge-amber' : 'badge-rose'}">${e.avgSolution <= 1200 ? 'в цели' : e.avgSolution <= 1800 ? 'умеренно' : 'долго'}</span></td>
      </tr>`).join('')
    : '<tr><td colspan="6"><div class="empty">Нет данных о времени решения за выбранный период</div></td></tr>';
  const kpiHtml = `
    <div class="kpi-grid">
      ${model.kpis.map((k) => `
        <div class="kpi tone-${esc(k.tone)}">
          <div class="kpi-label">${esc(k.label)}</div>
          <div class="kpi-value">${typeof k.value === 'number' ? fmtNum(k.value) : esc(k.value)}</div>
          <div class="kpi-sub">${esc(k.sub)}</div>
        </div>`).join('')}
    </div>`;
  const bodyHtml = `
    ${kpiHtml}
    ${renderFactsHtml(model)}
    ${renderHeatmapHtml(model)}
    ${renderHeavyIterationsHtml(model)}
    <div class="grid-2">
      <section class="section">
        <div class="section-head">
          <h2 class="section-title">Топ сотрудников по производительности</h2>
          <span class="section-note">по количеству закрытых чатов</span>
        </div>
        <table>
          <thead><tr><th class="num">#</th><th>Сотрудник</th><th class="num">Закрыто чатов</th><th class="num">Закрытий (сессий)</th><th class="num">Обработано чатов</th><th class="num">Ср. реакция</th></tr></thead>
          <tbody>${perfRows}</tbody>
        </table>
      </section>
      <section class="section">
        <div class="section-head">
          <h2 class="section-title">Топ сотрудников по скорости решения</h2>
          <span class="section-note">среднее время решения, без «не ответил»</span>
        </div>
        <table>
          <thead><tr><th class="num">#</th><th>Сотрудник</th><th class="num">Ср. решение</th><th class="num">Медиана</th><th class="num">Решено чатов</th><th class="num">Оценка</th></tr></thead>
          <tbody>${speedRows}</tbody>
        </table>
      </section>
    </div>
    <div class="legend">
      ${model.legend.map((line) => `<span>${esc(line)}</span>`).join('')}
    </div>`;
  return baseShell({
    title: model.title,
    subtitle: model.subtitle,
    periodLabel: model.periodLabel,
    metaRight: model.metaRight,
    bodyHtml,
  });
}

function renderLongChatsHtml(line) {
  const groups = line.longChatsGroups || [];
  const total = line.longChatsTotal || 0;
  if (!total) {
    return '<details class="long-chats"><summary>Длительные чаты (&gt; 20 минут): 0</summary><div class="long-body"><div class="empty">Длительных чатов за период нет</div></div></details>';
  }
  const groupsHtml = groups.map((group) => {
    const rows = group.chats.map((chat) => {
      const url = chatUrl(chat);
      const chatCell = url
        ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"><b>#${esc(chat.id)}</b></a>`
        : `<b>#${esc(chat.id)}</b>`;
      const client = `${esc(chat.client || '—')}${chat.counterparty && chat.counterparty !== chat.client ? `<div class="long-note">${esc(chat.counterparty)}</div>` : ''}`;
      const statusBadge = chat.status === 'transferred'
        ? '<span class="badge badge-orange">Передан</span>'
        : chat.status === 'closed' ? '<span class="badge badge-indigo">Завершено</span>' : `<span class="badge badge-amber">${esc(chat.status || '—')}</span>`;
      return `
        <tr>
          <td>${chatCell}${chat.segmentNote ? `<div class="long-note">${esc(chat.segmentNote)}</div>` : ''}</td>
          <td>${client}</td>
          <td class="nowrap">${esc(fmtRef(chat.reference))}</td>
          <td class="num">${fmtDur(chat.reactionSec)}</td>
          <td class="num">${iterationLabel(chat.iterationSec, chat.iterationsCount)}</td>
          <td class="num"><b>${chat.noReply && chat.status === 'transferred' ? 'передал' : fmtDur(chat.solutionSec)}</b></td>
          <td>${statusBadge}</td>
        </tr>`;
    }).join('');
    return `
      <div class="long-group">
        <div class="long-group-head">
          <span class="person">${esc(group.name)}</span>
          ${group.dept ? `<span class="dept">${esc(group.dept)}</span>` : ''}
          <span class="count">${group.chats.length} ${pluralChats(group.chats.length)}</span>
        </div>
        <table class="long-table">
          <thead><tr><th>Чат</th><th>Клиент</th><th>Когда</th><th class="num">Реакция</th><th class="num">Итерация</th><th class="num">Решение</th><th>Статус</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }).join('');
  return `
    <details class="long-chats">
      <summary>Длительные чаты (&gt; 20 минут): ${fmtNum(total)} · по сотрудникам: ${fmtNum(groups.length)}</summary>
      <div class="long-body">${groupsHtml}</div>
    </details>`;
}

function renderTestHtml(model) {
  const linesHtml = model.lines.map((line) => {
    const rows = line.employees.length
      ? line.employees.map((e) => `
        <tr>
          <td><div class="person">${esc(e.name)}</div>${e.dept ? `<div class="dept">${esc(e.dept)}</div>` : ''}</td>
          <td class="num"><b>${fmtNum(e.processed)}</b></td>
          <td class="num">${fmtNum(e.sessions)}</td>
          <td class="num">${fmtNum(e.closed)}</td>
          <td class="num">${e.noReply ? `<span class="badge badge-rose">${fmtNum(e.noReply)}</span>` : '—'}</td>
          <td class="num">${fmtDur(e.avgReaction)}</td>
          <td class="num">${fmtDur(e.avgIteration)}</td>
          <td class="num">${fmtDur(e.avgSolution)}</td>
          <td class="num">${fmtDur(e.medSolution)}</td>
          <td class="num">${e.targetPct == null ? '—' : `<span class="badge ${e.targetPct >= 80 ? 'badge-green' : e.targetPct >= 60 ? 'badge-amber' : 'badge-rose'}">${e.targetPct}%</span>`}</td>
        </tr>`).join('')
      : '<tr><td colspan="10"><div class="empty">Нет данных по сотрудникам за выбранный период</div></td></tr>';
    return `
      <div class="line-block">
        <div class="line-heading">
          <h3>${esc(line.name)}</h3>
          <span class="line-pill">${esc(line.shortLabel)}</span>
        </div>
        <div class="kpi-grid kpi-4">
          <div class="kpi tone-indigo"><div class="kpi-label">Обработано чатов</div><div class="kpi-value">${fmtNum(line.uniqueChats)}</div><div class="kpi-sub">уникальных чатов в линии</div></div>
          <div class="kpi tone-green"><div class="kpi-label">Закрыто чатов</div><div class="kpi-value">${fmtNum(line.closedChats)}</div><div class="kpi-sub">сессий: ${fmtNum(line.closedSessions)}</div></div>
          <div class="kpi tone-blue"><div class="kpi-label">Ср. время решения</div><div class="kpi-value">${fmtDur(line.avgSolution)}</div><div class="kpi-sub">медиана ${fmtDur(line.medSolution)}</div></div>
          <div class="kpi tone-amber"><div class="kpi-label">Решение ≤ 20 мин</div><div class="kpi-value">${line.targetPct == null ? '—' : `${line.targetPct}%`}</div><div class="kpi-sub">без ответа: ${fmtNum(line.noReply)}</div></div>
        </div>
        <table style="margin-top:16px">
          <thead>
            <tr>
              <th>Сотрудник</th>
              <th class="num">Обработано чатов</th>
              <th class="num">Сессий</th>
              <th class="num">Закрыто чатов</th>
              <th class="num">Не ответил</th>
              <th class="num">Ср. реакция</th>
              <th class="num">Ср. итерация</th>
              <th class="num">Ср. решение</th>
              <th class="num">Медиана решения</th>
              <th class="num">≤ 20 мин</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
        ${renderLongChatsHtml(line)}
      </div>`;
  }).join('');

  const bodyHtml = `
    <div class="kpi-grid">
      <div class="kpi tone-indigo"><div class="kpi-label">Линии в выгрузке</div><div class="kpi-value">${fmtNum(model.lines.length)}</div><div class="kpi-sub">2л ЭДО и БП · 2л ИР</div></div>
      <div class="kpi tone-blue"><div class="kpi-label">Сотрудников с данными</div><div class="kpi-value">${fmtNum(model.totalEmployees)}</div><div class="kpi-sub">за выбранный период</div></div>
      <div class="kpi tone-green"><div class="kpi-label">Сессий в таймингах</div><div class="kpi-value">${fmtNum(model.totalEvents)}</div><div class="kpi-sub">операторских сегментов и сессий</div></div>
    </div>
    <section class="section">
      <div class="section-head">
        <h2 class="section-title">Детализация по линиям и сотрудникам</h2>
        <span class="section-note">обработанные чаты и время обработки</span>
      </div>
      ${linesHtml}
    </section>
    <div class="legend">
      ${model.legend.map((line) => `<span>${esc(line)}</span>`).join('')}
    </div>`;
  return baseShell({
    title: model.title,
    subtitle: model.subtitle,
    periodLabel: model.periodLabel,
    metaRight: model.metaRight,
    bodyHtml,
  });
}

/* ------------------------------------------------------------------ */
/*  SabyDoc (.sabydoc)                                                  */
/* ------------------------------------------------------------------ */

function kpiDocColumns(kpis) {
  return columnsLayout(kpis.map((k) => [
    P([run(String(k.label).toUpperCase(), { bold: true, color: 'color23' })], { align: 'center' }),
    P3([run(String(k.value), { bold: true })], { align: 'center' }),
    P([run(String(k.sub || ''), { italic: true, color: 'color23' })], { align: 'center' }),
  ]), { gap: 12, proportion: 60 });
}

function numCell(value, opts = {}) {
  return { runs: [run(String(value), { bold: Boolean(opts.bold), color: opts.color })], align: 'right' };
}

function linkRunOf(t) {
  const url = chatUrl(t);
  return url
    ? run(`#${t.id}`, { href: url, underline: true })
    : run(`#${t.id}`, { bold: true });
}

function heatBgToken(ratio) {
  if (!(ratio > 0)) return undefined;
  const idx = Math.min(7, Math.max(0, Math.floor(Math.max(0, Math.min(1, ratio)) * 8)));
  return `bgColor${11 + idx}`;
}

function statusRunOf(chat) {
  if (chat.status === 'transferred') return run('Передан', { color: 'color26' });
  if (chat.status === 'closed') return run('Завершено', { color: 'color23' });
  return run(String(chat.status || '—'));
}

function buildMainDocBlocks(model) {
  const blocks = [];
  blocks.push(P2([run(model.subtitle)]));
  blocks.push(P([
    run('Период: ', { bold: true }),
    run(model.periodLabel),
    ...(model.metaRight ? [run('   ·   '), run(model.metaRight, { italic: true, color: 'color23' })] : []),
  ], { align: 'right' }));
  blocks.push(separator());
  blocks.push(H(2, 'Основные показатели'));
  blocks.push(kpiDocColumns(model.kpis.slice(0, 3)));
  if (model.kpis.length > 3) {
    blocks.push(spacer());
    blocks.push(kpiDocColumns(model.kpis.slice(3, 6)));
  }

  if (model.facts?.length) {
    blocks.push(H(2, 'Сводка для руководителя'));
    const factRows = model.facts.map((f) => [
      { runs: [run(f.label, { bold: true, color: 'color23' })] },
      { runs: [run(String(f.value), { bold: true })] },
    ]);
    blocks.push(table(factRows));
    blocks.push(spacer());
  }

  blocks.push(H(2, 'Тепловая карта нагрузки по часам'));
  blocks.push(P([run(
    model.heatmap?.scoped
      ? 'Среднее число чатов «В работе» за срез в течение часа по операторам выбранной группы; чем темнее фон, тем выше нагрузка.'
      : 'Среднее число чатов «В работе» за срез в течение часа по живым срезам линии; чем темнее фон, тем выше нагрузка.',
    { italic: true, color: 'color23' },
  )]));
  if (!model.heatmap?.available) {
    blocks.push(P([run('Нет живых срезов за выбранный период — тепловая карта недоступна.', { italic: true, color: 'color23' })]));
  } else {
    const hm = model.heatmap;
    const maxAvg = Math.max(0.01, Number(hm.maxAvgInProgress) || 0);
    const hmHeader = ['День', ...hm.hours.map((h) => pad2(h)), 'Пик дня'];
    const hmRows = [hmHeader];
    for (const row of hm.rows) {
      const byHour = new Map(row.cells.map((c) => [c.hour, c]));
      const hourCells = hm.hours.map((hour) => {
        const cell = byHour.get(hour) || {
          hour, avgInProgress: 0, avgQueue: 0, avgUnanswered: 0, avgAnswered: 0, maxInProgress: 0, samples: 0,
        };
        const ratio = Math.max(0, Math.min(1, (Number(cell.avgInProgress) || 0) / maxAvg));
        const bg = heatBgToken(ratio);
        const text = cell.avgInProgress > 0 ? fmtNum1(cell.avgInProgress) : '·';
        return {
          runs: [run(text, cell.avgInProgress > 0 ? { bold: true } : { color: 'color23' })],
          align: 'right',
          ...(bg ? { bg } : {}),
        };
      });
      const peak = row.peakHour == null ? '—' : `${pad2(row.peakHour)}:00 · ${fmtNum1(row.peakAvg)}`;
      hmRows.push([fmtDayShort(row.day), ...hourCells, { runs: [run(peak)], align: 'right' }]);
    }
    blocks.push(table(hmRows, { headerRows: 1, numericFrom: 1 }));
    blocks.push(P([run(
      `Пик нагрузки: ${model.peakLabel || '—'}${hm.peak ? ` · очередь в пиковый час в среднем ${fmtNum1(hm.peak.avgQueue)}` : ''}.`,
      { italic: true, color: 'color23' },
    )]));
  }
  blocks.push(spacer());

  blocks.push(H(2, 'Чаты с числом итераций > 3'));
  blocks.push(P([run(
    `Всего сессий с числом итераций больше 3: ${fmtNum(model.heavyIterationsTotal || 0)}${model.heavyIterationsTotal ? ' · отсортированы по числу итераций' : ''}.`,
    { bold: true },
  )]));
  if (!model.heavyIterationsChats?.length) {
    blocks.push(P([run('Чатов с более чем 3 итерациями за период нет.', { italic: true, color: 'color23' })]));
  } else {
    const heavyRows = [[
      'Чат', 'Клиент', 'Оператор', 'Когда', 'Итераций', 'Ср. итерация', 'Сумма', 'Макс.', 'Решение', 'Статус',
    ]];
    for (const chat of model.heavyIterationsChats) {
      const clientRuns = [
        run(chat.client || '—'),
        ...(chat.counterparty && chat.counterparty !== chat.client ? [run(` · ${chat.counterparty}`, { color: 'color23' })] : []),
      ];
      const opRuns = [
        run(chat.operatorName || '—', { bold: true }),
        ...(chat.operatorDept ? [run(` · ${chat.operatorDept}`, { color: 'color23' })] : []),
      ];
      const statusRun = chat.status === 'transferred'
        ? run('Передан', { color: 'color26' })
        : chat.status === 'closed' ? run('Завершено', { color: 'color23' }) : run(String(chat.status || '—'));
      heavyRows.push([
        linkRunOf(chat),
        clientRuns,
        opRuns,
        fmtRef(chat.reference),
        numCell(chat.iterationsCount, { bold: true, color: chat.iterationsCount >= 6 ? 'color22' : undefined }),
        numCell(fmtDur(chat.iterationSec)),
        numCell(fmtDur(chat.iterationTotalSec)),
        numCell(fmtDur(chat.maxIterationSec)),
        numCell(fmtDur(chat.solutionSec)),
        [statusRun],
      ]);
    }
    blocks.push(spoiler([table(heavyRows, { headerRows: 1, numericFrom: 4 })]));
  }
  blocks.push(spacer());

  blocks.push(H(2, 'Топ сотрудников по производительности'));
  blocks.push(P([run('По количеству закрытых чатов за период', { italic: true, color: 'color23' })]));
  const perfRows = [['#', 'Сотрудник', 'Закрыто чатов', 'Закрытий (сессий)', 'Обработано чатов', 'Ср. реакция']];
  model.topPerformance.forEach((e, idx) => {
    perfRows.push([
      numCell(idx + 1),
      e.dept
        ? [run(e.name, { bold: true }), run(` · ${e.dept}`, { italic: true, color: 'color23' })]
        : [run(e.name, { bold: true })],
      numCell(e.closed, { bold: true }),
      numCell(e.closedSessions),
      numCell(e.processed),
      numCell(fmtDur(e.avgReaction)),
    ]);
  });
  if (model.topPerformance.length === 0) perfRows.push(['', 'Нет закрытых чатов за выбранный период', '', '', '', '']);
  blocks.push(table(perfRows, { headerRows: 1, numericFrom: 2 }));
  blocks.push(spacer());

  blocks.push(H(2, 'Топ сотрудников по скорости решения'));
  blocks.push(P([run('Среднее время решения, без сессий «не ответил»', { italic: true, color: 'color23' })]));
  const speedRows = [['#', 'Сотрудник', 'Ср. решение', 'Медиана', 'Решено чатов', 'Оценка']];
  model.topSpeed.forEach((e, idx) => {
    const grade = e.avgSolution <= 1200 ? 'в цели' : e.avgSolution <= 1800 ? 'умеренно' : 'долго';
    const gradeColor = e.avgSolution <= 1200 ? 'color22' : undefined;
    speedRows.push([
      numCell(idx + 1),
      e.dept
        ? [run(e.name, { bold: true }), run(` · ${e.dept}`, { italic: true, color: 'color23' })]
        : [run(e.name, { bold: true })],
      numCell(fmtDur(e.avgSolution), { bold: true }),
      numCell(fmtDur(e.medSolution)),
      numCell(e.resolvedCount),
      { runs: [run(grade, { color: gradeColor })], align: 'right' },
    ]);
  });
  if (model.topSpeed.length === 0) speedRows.push(['', 'Нет данных о времени решения за период', '', '', '', '']);
  blocks.push(table(speedRows, { headerRows: 1, numericFrom: 2 }));

  blocks.push(H(2, 'Методика расчёта'));
  blocks.push(blockquote([bulletList(model.legend.map((line) => [run(line)]))]));
  blocks.push(infoblock([
    P([
      run('Итог: ', { bold: true }),
      run(`новых чатов ${fmtNum(model.newChats)}, просроченных ${fmtNum(model.overdueCount)}, длительных ${fmtNum(model.longCount)}; сессий в расчёте ${fmtNum(model.scopedEvents)}.`),
    ]),
  ]));
  blocks.push(separator());
  blocks.push(P([run(`Сформировано: ${model.generated} · WorkAnalytics`, { italic: true, color: 'color23' })], { align: 'right' }));
  return blocks;
}

function buildTestDocBlocks(model) {
  const blocks = [];
  blocks.push(P2([run(model.subtitle)]));
  blocks.push(P([
    run('Период: ', { bold: true }),
    run(model.periodLabel),
    run('   ·   '),
    run(model.metaRight, { italic: true, color: 'color23' }),
  ], { align: 'right' }));
  blocks.push(separator());
  blocks.push(H(2, 'Сводка по 2-й линии'));
  blocks.push(kpiDocColumns([
    { label: 'Линии в выгрузке', value: fmtNum(model.lines.length), sub: '2л ЭДО и БП · 2л ИР' },
    { label: 'Сотрудников с данными', value: fmtNum(model.totalEmployees), sub: 'за выбранный период' },
    { label: 'Сессий в таймингах', value: fmtNum(model.totalEvents), sub: 'операторских сегментов и сессий' },
  ]));

  model.lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) blocks.push(separator());
    blocks.push(H(3, `${line.name}`));
    blocks.push(P([run(line.shortLabel, { italic: true, color: 'color23' })]));
    blocks.push(kpiDocColumns([
      { label: 'Обработано чатов', value: fmtNum(line.uniqueChats), sub: 'уникальных чатов в линии' },
      { label: 'Закрыто чатов', value: fmtNum(line.closedChats), sub: `сессий: ${fmtNum(line.closedSessions)}` },
      { label: 'Ср. время решения', value: fmtDur(line.avgSolution), sub: `медиана ${fmtDur(line.medSolution)}` },
      { label: 'Решение ≤ 20 мин', value: line.targetPct == null ? '—' : `${line.targetPct}%`, sub: `без ответа: ${fmtNum(line.noReply)}` },
    ]));

    blocks.push(H(4, 'Детализация по сотрудникам'));
    const rows = [[
      'Сотрудник', 'Подразделение', 'Обработано чатов', 'Сессий', 'Закрыто чатов',
      'Не ответил', 'Ср. реакция', 'Ср. итерация', 'Ср. решение', 'Медиана решения', '≤ 20 мин',
    ]];
    line.employees.forEach((e) => {
      rows.push([
        [run(e.name, { bold: true })],
        [run(e.dept || '—', { italic: true, color: 'color23' })],
        numCell(e.processed, { bold: true }),
        numCell(e.sessions),
        numCell(e.closed),
        e.noReply ? numCell(e.noReply, { color: 'color22' }) : numCell('—'),
        numCell(fmtDur(e.avgReaction)),
        numCell(fmtDur(e.avgIteration)),
        numCell(fmtDur(e.avgSolution)),
        numCell(fmtDur(e.medSolution)),
        { runs: [run(e.targetPct == null ? '—' : `${e.targetPct}%`, { bold: true })], align: 'right' },
      ]);
    });
    if (line.employees.length === 0) rows.push(['Нет данных по сотрудникам за выбранный период', '', '', '', '', '', '', '', '', '', '']);
    blocks.push(table(rows, { headerRows: 1, numericFrom: 2 }));
    blocks.push(spacer());

    // Длительные чаты (> 20 минут) — под кат (spoiler), сгруппированы по сотрудникам со ссылками
    const spoilerBlocks = [];
    spoilerBlocks.push(P([
      run(`Длительные чаты (> 20 минут): ${fmtNum(line.longChatsTotal)}`, { bold: true }),
      ...(line.longChatsGroups.length
        ? [run(`   ·   сотрудников: ${fmtNum(line.longChatsGroups.length)}`, { italic: true, color: 'color23' })]
        : []),
    ]));
    if (!line.longChatsGroups.length) {
      spoilerBlocks.push(P([run('Длительных чатов за период нет.', { italic: true, color: 'color23' })]));
    }
    line.longChatsGroups.forEach((group) => {
      spoilerBlocks.push(P([
        run(group.name, { bold: true }),
        ...(group.dept ? [run(` · ${group.dept}`, { italic: true, color: 'color23' })] : []),
        run(` — ${fmtNum(group.chats.length)} ${pluralChats(group.chats.length)}`, { bold: true, color: 'color22' }),
      ]));
      spoilerBlocks.push(bulletList(group.chats.map((chat) => ({
        runs: [
          linkRunOf(chat),
          ...(chat.segmentNote ? [run(` (${chat.segmentNote})`, { italic: true, color: 'color23' })] : []),
          run(` · ${chat.client || '—'}`),
          ...(chat.counterparty && chat.counterparty !== chat.client
            ? [run(` (${chat.counterparty})`, { color: 'color23' })]
            : []),
          run(' · решение ', {}),
          run(chat.noReply && chat.status === 'transferred' ? 'передал' : fmtDur(chat.solutionSec), { bold: true }),
          run(` · ср. итерация ${iterationLabel(chat.iterationSec, chat.iterationsCount)}`),
          run(` · реакция ${fmtDur(chat.reactionSec)}`),
          run(` · ${fmtRef(chat.reference)}`, { color: 'color23' }),
          ...(chat.status === 'transferred' ? [run(' · передан', { color: 'color22' })] : []),
        ],
      }))));
    });
    blocks.push(spoiler(spoilerBlocks));
  });

  blocks.push(separator());
  blocks.push(H(2, 'Как читать отчёт'));
  blocks.push(blockquote([bulletList(model.legend.map((line) => [run(line)]))]));
  blocks.push(infoblock([
    P([run('Тестовая выгрузка для руководителя 2л: ', { bold: true }), run('детализация по 2л ЭДО и БП и 2л ИР для анализа корректности расчёта времени и количества обработанных чатов.')]),
  ]));
  blocks.push(separator());
  blocks.push(P([run(`Сформировано: ${model.generated} · WorkAnalytics`, { italic: true, color: 'color23' })], { align: 'right' }));
  return blocks;
}

/* ------------------------------------------------------------------ */
/*  Публичная точка входа                                               */
/* ------------------------------------------------------------------ */

export async function buildReport(dataset, options = {}) {
  const type = String(options.reportType || 'main');
  const isTest = type === 'test_2l';
  const model = isTest ? computeTest2LReport(dataset, options) : computeMainReport(dataset, options);
  const html = isTest ? renderTestHtml(model) : renderMainHtml(model);
  const blocks = isTest ? buildTestDocBlocks(model) : buildMainDocBlocks(model);
  const sabydocBuffer = await buildSabydocBuffer({
    title: model.title,
    pageName: isTest ? 'Тестовая выгрузка 2л' : 'Отчёт по чатам',
    blocks,
  });
  return {
    reportType: model.reportType,
    filename: `${model.filenameBase}.sabydoc`,
    htmlFilename: `${model.filenameBase}.html`,
    html,
    sabydocBase64: sabydocBuffer.toString('base64'),
    sabydocSize: sabydocBuffer.length,
    title: model.title,
    summary: model.summary,
  };
}

// Совместимость с прежними вызовами (синхронные обёртки только для HTML-моделей)
export function buildMainReport(dataset, opts = {}) {
  const model = computeMainReport(dataset, opts);
  return { reportType: 'main', filename: `${model.filenameBase}.html`, html: renderMainHtml(model), title: model.title, summary: model.summary };
}

export function buildTest2LReport(dataset, opts = {}) {
  const model = computeTest2LReport(dataset, opts);
  return { reportType: 'test_2l', filename: `${model.filenameBase}.html`, html: renderTestHtml(model), title: model.title, summary: model.summary };
}
