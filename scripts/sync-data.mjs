/**
 * Собирает данные WorkAnalytics в public/data/dataset.json
 *
 * Источники:
 *   data/history/violations/<YYYY-MM>/*.json — история периодов (снимки Saby и отчётов)
 *   ../Нарушения/data/report_*.json          — исходные отчёты (только чтение; при первом
 *                                              запуске импортируются в историю как снимки)
 *   data/history/employees/*.json            — история реестра сотрудников из Saby
 *   ../Чатовые скрипты/chats_stats.csv + operator_names.json — срезы по чатам
 *
 * Запуск: npm run sync
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHATS_HISTORY_DIR, EMPLOYEES_HISTORY_DIR, HISTORY_DIR, ROOT, loadChatHistory,
  loadEmployeesHistory, loadLatestEmployeesSnapshot, loadViolationHistory, pad2, periodKey,
  readJsonFile, readSabyState, saveViolationSnapshot,
} from './history.mjs';
import { analyzeChatHandoffs } from './chats-analysis.mjs';
import { buildChatTimings, parseChatTs } from './chat-timings.mjs';
import {
  CHAT_LINE, CHAT_LINES, getChatLine, lineKeyOfSnapshot,
} from './chats-line.mjs';
import {
  fallbackOperatorName, isUsableOperatorName, isUuidValue, loadOperatorDirectory,
  saveOperatorDirectory, seedOperatorDirectoryFromChatArrivals, seedOperatorDirectoryFromHistory,
  seedOperatorDirectoryFromNamesFile, seedOperatorDirectoryFromShiftCache,
} from './operator-directory.mjs';
import { loadShiftCache, mskStamp } from './shifts.mjs';
import { buildMpspData } from './mpsp.mjs';
import { SCHEDULE_THRESHOLDS } from './schedule-violations.mjs';
import { assignedToQueueAtOf, loadChatArrivals } from './chat-arrivals.mjs';
import { applyChatStatusOverridesToSnapshot, readChatStatusOverrides } from './chat-status-overrides.mjs';
import { syncDatasetAnomalyLogs } from './data-anomalies.mjs';

const DESKTOP = path.resolve(ROOT, '..');
const VIOLATIONS_DIR = path.join(DESKTOP, 'Нарушения', 'data');
const CHATS_DIR = path.join(DESKTOP, 'Чатовые скрипты');
const OUT_FILE = path.join(ROOT, 'public', 'data', 'dataset.json');

const MONTHS = [
  'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь',
];

// Фоновая история чатов пишется раз в минуту. Разрыв больше 15 минут
// считаем «дыркой» в дне, которую можно дополнить историческим импортом.
const LIVE_COVERAGE_GAP_MS = 15 * 60 * 1000;

/**
 * Полосы покрытия фоновой выгрузкой по линии и дню: непрерывные серии
 * живых снимков (пауза между соседними снимками ≤ 15 минут).
 */
export function buildLiveCoverageByDay(rawSnapshots) {
  const grouped = new Map();
  for (const snap of rawSnapshots || []) {
    if (!snap || snap.source === 'upload') continue;
    const day = String(snap.day || snap.ts || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const lineKey = lineKeyOfSnapshot(snap);
    const ms = parseChatTs(snap.iso || snap.ts);
    if (ms == null) continue;
    const key = `${lineKey}|${day}`;
    if (!grouped.has(key)) grouped.set(key, { lineKey, day, stamps: [] });
    grouped.get(key).stamps.push(ms);
  }
  const result = new Map();
  for (const [key, info] of grouped) {
    const stamps = [...new Set(info.stamps)].sort((a, b) => a - b);
    if (!stamps.length) continue;
    const intervals = [];
    let startMs = stamps[0];
    let prevMs = stamps[0];
    for (let i = 1; i < stamps.length; i += 1) {
      const ms = stamps[i];
      if (ms - prevMs <= LIVE_COVERAGE_GAP_MS) {
        prevMs = ms;
      } else {
        intervals.push({ startMs, endMs: prevMs });
        startMs = ms;
        prevMs = ms;
      }
    }
    intervals.push({ startMs, endMs: prevMs });
    result.set(key, { lineKey: info.lineKey, day: info.day, intervals });
  }
  return result;
}

export function isMomentCoveredByLiveCoverage(coverage, ms) {
  if (!coverage || ms == null || !Number.isFinite(Number(ms))) return false;
  return (coverage.intervals || []).some(
    (interval) => ms >= interval.startMs && ms <= interval.endMs,
  );
}

function timingMomentForOverlap(t) {
  if (!t) return null;
  const keys = t.status === 'transferred'
    ? ['escalatedAt', 'sessionEndRaw', 'sessionEndAt', 'closedAt', 'takenAt', 'answeredAt', 'createdAt', 'sessionStartRaw', 'sessionStartAt']
    : ['closedAt', 'sessionEndRaw', 'sessionEndAt', 'takenAt', 'answeredAt', 'createdAt', 'sessionStartRaw', 'sessionStartAt'];
  for (const key of keys) {
    const ms = parseChatTs(t[key]);
    if (ms != null) return ms;
  }
  return null;
}

/**
 * Слияние импортированных таймингов с живыми:
 *  - дни без фоновых снимков полностью берутся из импорта (замена старых
 *    сгенерированных таймингов за этот день);
 *  - дни, где шла фоновая выгрузка, НЕ перезаписываются: живые тайминги
 *    сохраняются, а из импорта добавляются только чаты из «дырок» дня
 *    (время вне полос покрытия живых снимков), которых ещё нет в живых данных.
 */
function isPrintedImportSnapshot(snap) {
  return Array.isArray(snap?.operators)
    && snap.operators.some((op) => Array.isArray(op?.closedChats));
}

/**
 * Объединение снимков печатной формы за одну линию и день из нескольких
 * файлов (Saby режет большой экспорт на части по ~10 000 строк, и граничные
 * дни могут попасть в два файла). Чаты объединяются по UUID/ID без двойного
 * счёта; при повторе того же чата поля берутся из более нового файла.
 * Для не-печатных форматов сохраняется прежнее поведение — побеждает новый.
 */
export function mergeImportedSnapshots(prev, next) {
  if (!prev) return next;
  if (!isPrintedImportSnapshot(prev) || !isPrintedImportSnapshot(next)) return next;
  const operators = new Map();
  const addOperator = (op, isNewest) => {
    const key = String(op?.uuid || op?.op || '').toLowerCase() || `op:${operators.size}`;
    let entry = operators.get(key);
    if (!entry) {
      entry = { meta: { ...op }, chats: new Map() };
      operators.set(key, entry);
    } else if (isNewest) {
      entry.meta = { ...entry.meta, ...op };
    }
    for (const chat of op?.closedChats || []) {
      const chatKey = String(chat?.uuid || '').toLowerCase() || `id:${String(chat?.id || '')}`;
      entry.chats.set(chatKey, chat);
    }
  };
  for (const op of prev.operators || []) addOperator(op, false);
  for (const op of next.operators || []) addOperator(op, true);
  const mergedOperators = [...operators.values()].map(({ meta, chats }) => {
    const closedChats = [...chats.values()];
    const { closedChats: _oldClosedChats, ...rest } = meta;
    return { ...rest, c: closedChats.length, closedChats };
  });
  const completed = mergedOperators.reduce((sum, row) => sum + (Number(row.c) || 0), 0);
  return {
    ...next,
    operators: mergedOperators,
    totals: {
      ...(next.totals || {}),
      new: 0,
      unanswered: 0,
      answered: 0,
      inProgress: 0,
      completed,
      alerts: 0,
      overdue: 0,
      flags: 0,
    },
  };
}

export function mergeImportedChatTimings({
  liveTimings = [],
  importedTimings = [],
  lineKey,
  liveCoverageByDay,
}) {
  let result = [...liveTimings];
  const pureImported = [];
  const gapImported = [];
  for (const timing of importedTimings || []) {
    if (!timing?.day) continue;
    const day = String(timing.day).slice(0, 10);
    const coverage = liveCoverageByDay?.get(`${lineKey}|${day}`);
    if (!coverage) {
      pureImported.push(timing);
      continue;
    }
    const momentMs = timingMomentForOverlap(timing);
    if (momentMs != null && !isMomentCoveredByLiveCoverage(coverage, momentMs)) {
      gapImported.push(timing);
    }
  }
  if (pureImported.length) {
    const pureDays = new Set(pureImported.map((t) => String(t.day).slice(0, 10)));
    result = result.filter((t) => !pureDays.has(String(t?.day || '').slice(0, 10)));
    result.push(...pureImported);
  }
  if (gapImported.length) {
    const chatKeys = new Set();
    const addKeys = (timing) => {
      const uuid = String(timing?.uuid || '').toLowerCase();
      const id = String(timing?.id || '');
      if (uuid) chatKeys.add(`u:${uuid}`);
      if (id) chatKeys.add(`i:${id}`);
    };
    for (const timing of result) addKeys(timing);
    for (const timing of gapImported) {
      const uuid = String(timing?.uuid || '').toLowerCase();
      const id = String(timing?.id || '');
      const keys = [];
      if (uuid) keys.push(`u:${uuid}`);
      if (id) keys.push(`i:${id}`);
      if (keys.some((key) => chatKeys.has(key))) continue;
      keys.forEach((key) => chatKeys.add(key));
      result.push(timing);
    }
  }
  result.sort((a, b) => (
    String(a.day || '').localeCompare(String(b.day || ''))
    || String(a.key || '').localeCompare(String(b.key || ''))
  ));
  return result;
}

// Переименования подразделений из старых отчётов в актуальные названия Saby
const LEGACY_DEPT_RENAMES = {
  'Группа Кузнецовой': 'Группа Короткевич',
  'Премиум поддержка': 'Премиум поддержка ЭДО, ЭПД и EDI',
  'EDI 1 линия': '1ая линия EDI',
};

/* ------------------------------------------------------------------ */
/*  Нарушения / отсутствия: импорт отчётов и чтение истории            */
/* ------------------------------------------------------------------ */

function daysBetweenInclusive(start, end) {
  if (!start || !end) return 0;
  const d1 = Date.parse(`${start}T00:00:00Z`);
  const d2 = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(d1) || Number.isNaN(d2) || d2 < d1) return 0;
  return Math.round((d2 - d1) / 86400000) + 1;
}

function reportTimestampToIso(timestamp, file) {
  let m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(String(timestamp || ''));
  if (!m) m = /^report_\d{6}_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(String(file || ''));
  if (!m) return new Date().toISOString();
  const d = new Date(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4]), Number(m[5]), Number(m[6]),
  );
  return d.toISOString();
}

function parseLegacyDeptStats(deptStats) {
  const merged = new Map();
  for (const [rawName, s] of Object.entries(deptStats || {})) {
    const name = LEGACY_DEPT_RENAMES[rawName] || rawName;
    const vacations = Number(s.vacations) || 0;
    const sickLeaves = Number(s.sick_leaves) || 0;
    const timeoffs = Number(s.timeoffs) || 0;
    const events = Number(s.events) || 0;
    const employees = Number(s.total) || 0;
    const prev = merged.get(name) || {
      name, employees: 0, events: 0, vacation: 0, sick_leave: 0, timeoff: 0, downtime: 0,
    };
    prev.employees += employees;
    prev.events += events;
    prev.vacation += vacations;
    prev.sick_leave += sickLeaves;
    prev.timeoff += timeoffs;
    prev.downtime += Math.max(0, events - vacations - sickLeaves - timeoffs);
    merged.set(name, prev);
  }
  return [...merged.values()]
    .filter((d) => d.employees > 0 || d.events > 0)
    .sort((a, b) => b.events - a.events || b.employees - a.employees || a.name.localeCompare(b.name, 'ru'));
}

function normalizeSnapshotEvent(e) {
  const start = e.start || null;
  const end = e.end || start || null;
  return {
    name: String(e.name || 'Без имени'),
    type: String(e.type || '—'),
    category: e.category || 'other',
    start,
    end,
    duration: Number(e.duration) || 0,
    comment: e.comment ? String(e.comment) : '',
    ...(e.dept ? { dept: String(e.dept) } : {}),
    ...(e.deptId ? { deptId: String(e.deptId) } : {}),
  };
}

/** Импортирует локальные отчёты report_*.json в историю (идемпотентно). */
function ingestReportSnapshots(warnings) {
  const sourceFiles = [];
  if (!fs.existsSync(VIOLATIONS_DIR)) {
    warnings.push(`Папка не найдена: ${VIOLATIONS_DIR}`);
    return sourceFiles;
  }
  const files = fs.readdirSync(VIOLATIONS_DIR)
    .filter((f) => /^report_\d{6}_\d{8}_\d{6}\.json$/.test(f))
    .sort();

  for (const file of files) {
    const data = readJsonFile(path.join(VIOLATIONS_DIR, file));
    if (!data || !data.year || !data.month || !Array.isArray(data.events)) {
      warnings.push(`Пропущен файл с неожиданной структурой: ${file}`);
      continue;
    }
    const events = data.events.map(normalizeSnapshotEvent);
    const countCat = (cat) => events.filter((e) => e.category === cat).length;
    const byCategory = data.by_category && typeof data.by_category === 'object'
      ? {
          vacation: Number(data.by_category.vacation) || 0,
          sick_leave: Number(data.by_category.sick_leave) || 0,
          timeoff: Number(data.by_category.timeoff) || 0,
          downtime: Number(data.by_category.downtime) || 0,
        }
      : {
          vacation: countCat('vacation'),
          sick_leave: countCat('sick_leave'),
          timeoff: countCat('timeoff'),
          downtime: countCat('downtime'),
        };

    const snapshot = {
      key: periodKey(data.year, data.month),
      year: Number(data.year),
      month: Number(data.month),
      source: 'report',
      sourceFile: file,
      timestamp: data.timestamp ? String(data.timestamp) : null,
      capturedAt: reportTimestampToIso(data.timestamp, file),
      totalEvents: events.length,
      byCategory,
      deptStats: parseLegacyDeptStats(data.dept_stats),
      events,
    };
    try {
      saveViolationSnapshot(snapshot);
      sourceFiles.push(file);
    } catch (err) {
      warnings.push(`Не удалось сохранить снимок ${file}: ${err.message}`);
    }
  }
  return sourceFiles;
}

function loadViolations(employees, warnings) {
  const sourceFiles = ingestReportSnapshots(warnings);
  const history = loadViolationHistory();
  const nameToGroup = new Map();
  for (const group of employees?.groups || []) {
    for (const emp of group.employees || []) {
      nameToGroup.set(emp.name, { name: group.name, id: group.id });
    }
  }

  const periods = [];
  for (const key of [...history.keys()].sort()) {
    const snapshots = history.get(key) || [];
    const snap = snapshots.at(-1);
    if (!snap) continue;
    const { year, month } = snap;

    const events = (snap.events || []).map((raw, i) => {
      const start = raw.start || null;
      const end = raw.end || start || null;
      const duration = Number(raw.duration) || 0;
      const days = duration > 0 ? duration : daysBetweenInclusive(start, end);
      const reg = nameToGroup.get(raw.name);
      return {
        id: `${key}-${i}`,
        name: raw.name,
        type: raw.type,
        category: raw.category,
        start,
        end,
        duration,
        days,
        comment: raw.comment || '',
        dept: raw.dept || reg?.name || '',
        deptId: raw.deptId || reg?.id || '',
      };
    });

    const deptStats = (snap.deptStats || []).map((d) => ({
      name: LEGACY_DEPT_RENAMES[d.name] || d.name,
      employees: Number(d.employees) || 0,
      events: Number(d.events) || 0,
      vacation: Number(d.vacation) || 0,
      sick_leave: Number(d.sick_leave) || 0,
      timeoff: Number(d.timeoff) || 0,
      downtime: Number(d.downtime) || 0,
    })).sort((a, b) => b.events - a.events || b.employees - a.employees || a.name.localeCompare(b.name, 'ru'));

    const byCategory = {
      vacation: Number(snap.byCategory?.vacation) || 0,
      sick_leave: Number(snap.byCategory?.sick_leave) || 0,
      timeoff: Number(snap.byCategory?.timeoff) || 0,
      downtime: Number(snap.byCategory?.downtime) || 0,
    };

    periods.push({
      key,
      year,
      month,
      label: `${MONTHS[month - 1] || month} ${year}`,
      shortLabel: `${MONTHS[month - 1] || month} ${String(year).slice(2)}`,
      timestamp: snap.timestamp || snap.capturedAt,
      capturedAt: snap.capturedAt,
      source: snap.source || 'report',
      sourceFile: snap.sourceFile || null,
      totalEvents: events.length,
      byCategory,
      deptStats,
      events,
      history: snapshots.map((s) => ({
        source: s.source,
        capturedAt: s.capturedAt,
        totalEvents: s.totalEvents,
        file: s.file,
      })),
    });
  }

  const sourceFilesFromHistory = [...history.entries()].flatMap(([key, list]) =>
    list.map((s) => `${key}/${s.file}`));
  return {
    periods,
    sourceFiles: [...new Set([...sourceFiles, ...sourceFilesFromHistory])],
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/*  Реестр сотрудников                                                  */
/* ------------------------------------------------------------------ */

function loadEmployees() {
  const snap = loadLatestEmployeesSnapshot();
  if (!snap) {
    return { syncedAt: null, source: null, total: 0, groups: [], historyCount: 0 };
  }
  const historyCount = loadEmployeesHistory().length;
  return {
    syncedAt: snap.syncedAt || null,
    source: snap.source || 'saby',
    rootDeptId: snap.rootDeptId || null,
    total: Number(snap.total) || 0,
    groups: (snap.groups || []).map((g) => ({
      id: String(g.id),
      name: g.name,
      manager: g.manager || '',
      managerShort: g.managerShort || '',
      branch: g.branch || '',
      employees: (g.employees || []).map((emp) => ({
        id: String(emp.id),
        name: emp.name,
        position: emp.position || '',
        dept: emp.dept || g.name,
        isChief: Boolean(emp.isChief),
        isIntern: Boolean(emp.isIntern),
      })),
    })),
    historyCount,
  };
}

/* ------------------------------------------------------------------ */
/*  Чаты и операторы                                                   */
/* ------------------------------------------------------------------ */

function parseCsv(text, delimiter = ';') {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else { inQuotes = false; }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function parseMetric(raw) {
  const s = String(raw ?? '').trim();
  const m = s.match(/^\d+/);
  const value = m ? parseInt(m[0], 10) : 0;
  const overdueMatch = s.match(/\((\d+)\s*просроч/i);
  const overdue = overdueMatch ? parseInt(overdueMatch[1], 10) : 0;
  const flag = s.includes('(!)');
  return { value, overdue, flag };
}

// Сколько последних живых срезов хранить в dataset.json вместе с ID чатов.
// Полная история с ID остаётся в data/history/chats/*.jsonl (append-only).
const LIVE_CHAT_TAIL = 288;

function normalizeChatDetail(c, arrivals = null) {
  return {
    id: String(c.id || ''),
    uuid: c.uuid ? String(c.uuid) : '',
    parent: c.parent ? String(c.parent) : '',
    answer: Boolean(c.answer),
    client: String(c.client || ''),
    counterparty: String(c.counterparty || ''),
    channel: String(c.channel || ''),
    createdAt: c.createdAt || null,
    takenAt: c.takenAt || null,
    closedAt: c.closedAt || null,
    lastMessageAt: c.lastMessageAt || null,
    answerTimeSec: c.answerTimeSec != null && Number.isFinite(Number(c.answerTimeSec))
      ? Number(c.answerTimeSec)
      : null,
    assignedToQueueAt: assignedToQueueAtOf(c, arrivals),
  };
}

export function normalizeLiveChatSnapshot(snap, directory = null, arrivals = null) {
  const day = String(snap.day || '').slice(0, 10);
  const ts = snap.ts || String(snap.iso || '').slice(0, 19).replace('T', ' ');
  const lineKey = lineKeyOfSnapshot(snap);
  const lineCfg = getChatLine(lineKey);
  const rows = (snap.operators || []).map((o) => {
    const uuid = o.uuid ? String(o.uuid) : null;
    const saved = uuid && directory ? directory[uuid] : null;
    const rawName = o.op || o.name || '';
    const op = isUsableOperatorName(rawName, uuid)
      ? String(rawName).trim()
      : (saved && isUsableOperatorName(saved.name, uuid)
        ? String(saved.name).trim()
        : (uuid ? fallbackOperatorName(uuid) : String(rawName || 'Неизвестный оператор')));
    const dept = o.dept
      ? String(o.dept)
      : (saved?.dept ? String(saved.dept) : '');
    const position = o.position
      ? String(o.position)
      : (saved?.position ? String(saved.position) : '');
    return {
      op,
      n: Number(o.n) || 0,
      u: Number(o.u) || 0,
      a: Number(o.a) || 0,
      w: Number(o.w) || 0,
      c: Number(o.c) || 0,
      alert: o.alert || null,
      overdue: Number(o.overdue) || 0,
      flag: Boolean(o.flag),
      uuid,
      dept,
      position,
      chats: Array.isArray(o.chats) ? o.chats.map(String) : [],
      ...(Array.isArray(o.chatDetails) ? { chatDetails: o.chatDetails.map((c) => normalizeChatDetail(c, arrivals)) } : {}),
      ...(Array.isArray(o.closedChats) ? {
        closedChats: o.closedChats.map((c) => ({
          id: String(c.id || ''),
          uuid: c.uuid ? String(c.uuid) : '',
          client: String(c.client || ''),
          counterparty: String(c.counterparty || ''),
          channel: String(c.channel || ''),
          createdAt: c.createdAt || null,
          takenAt: c.takenAt || null,
          closedAt: c.closedAt || null,
          lastMessageAt: c.lastMessageAt || null,
          answerTimeSec: c.answerTimeSec != null && Number.isFinite(Number(c.answerTimeSec))
            ? Number(c.answerTimeSec)
            : null,
          assignedToQueueAt: assignedToQueueAtOf(c, arrivals),
        })),
      } : {}),
    };
  });
  const totals = {
    new: Number(snap.totals?.new ?? snap.line?.new) || 0,
    unanswered: 0,
    answered: 0,
    inProgress: 0,
    completed: 0,
    alerts: 0,
    overdue: 0,
    flags: 0,
  };
  for (const row of rows) {
    totals.unanswered += row.u;
    totals.answered += row.a;
    totals.inProgress += row.w;
    totals.completed += row.c;
    totals.overdue += row.overdue;
    if (row.alert) totals.alerts += 1;
    if (row.flag) totals.flags += 1;
  }
  return {
    ts,
    day,
    iso: snap.iso || null,
    source: snap.source === 'upload' ? 'upload' : 'live',
    complete: snap.complete !== false,
    lineKey: lineCfg.key,
    lineFolder: lineCfg.folder,
    lineName: lineCfg.name,
    totals,
    rows,
    queue: Array.isArray(snap.queue) ? snap.queue.map(String) : [],
    ...(Array.isArray(snap.queueChats) ? { queueChats: snap.queueChats.map((c) => normalizeChatDetail(c, arrivals)) } : {}),
  };
}

function loadChats() {
  const result = {
    days: [],
    operators: [],
    snapshots: [],
    handoffs: [],
    chatTimings: [],
    lastSnapshotTs: null,
    liveSnapshots: 0,
    sourceFiles: [],
    warnings: [],
  };

  // Полная живая история нужна и для справочника операторов (UUID → ФИО),
  // и для таймингов/переходов — загружаем её до разбора CSV и срезов.
  let rawLive = [];
  try {
    rawLive = loadChatHistory().filter((s) => (
      s && /^\d{4}-\d{2}-\d{2}$/.test(String(s.day || '').slice(0, 10))
      && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(String(s.ts || ''))
    ));
  } catch (err) {
    result.warnings.push(`История чатов: ${err.message}`);
  }
  // Полосы фоновой выгрузки нужно зафиксировать до добавления импортированных
  // снимков: для таких дней импорт не перезаписывает живой кусок, а только
  // дополняет дырки в таймингах/графике.
  const liveCoverageByDay = buildLiveCoverageByDay(rawLive);
  // Исторические срезы, загруженные вручную через «Сбор срезов» (XML/XLS/XLSX):
  // data/uploads/imported/*.json содержат нормализованные снимки операторов,
  // а для печатных форм «Список чатов» — ещё и готовые тайминги чатов.
  const importedChatTimingsByLine = new Map();
  try {
    const importedDir = path.join(ROOT, 'data', 'uploads', 'imported');
    if (fs.existsSync(importedDir)) {
      const existingKeys = new Set(rawLive.map((s) => `${lineKeyOfSnapshot(s)}|${s.ts}`));
      const files = fs.readdirSync(importedDir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          const full = path.join(importedDir, name);
          let mtime = 0;
          try { mtime = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
          return { name, full, mtime };
        })
        .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
      const importedByKey = new Map();
      for (const file of files) {
        try {
          const data = readJsonFile(file.full, null);
          for (const snap of data?.snapshots || []) {
            if (!snap || !/^\d{4}-\d{2}-\d{2}$/.test(String(snap.day || '').slice(0, 10))) continue;
            if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(String(snap.ts || ''))) continue;
            if (!Array.isArray(snap.operators)) continue;
            const source = snap.source === 'upload' || data?.formType === 'printedChatList' ? 'upload' : 'live';
            const key = `${lineKeyOfSnapshot(snap)}|${snap.ts}`;
            const prepared = { ...snap, source };
            const prev = importedByKey.get(key);
            importedByKey.set(key, prev ? mergeImportedSnapshots(prev, prepared) : prepared);
          }
          if (data?.chatTimingsByLine && typeof data.chatTimingsByLine === 'object') {
            for (const [rawLineKey, list] of Object.entries(data.chatTimingsByLine)) {
              if (!Array.isArray(list) || !list.length) continue;
              const lineKey = getChatLine(rawLineKey).key;
              if (!importedChatTimingsByLine.has(lineKey)) importedChatTimingsByLine.set(lineKey, new Map());
              const lineMap = importedChatTimingsByLine.get(lineKey);
              for (const timing of list) {
                if (!timing || !timing.day) continue;
                const timingKey = `${timing.uuid || ''}|${timing.id || ''}|${timing.key || ''}`;
                lineMap.set(timingKey, timing);
              }
            }
          }
        } catch { /* некорректный файл импорта пропускаем */ }
      }
      for (const [key, snap] of importedByKey) {
        // День, по которому уже шла фоновая выгрузка, не перезаписываем
        // импортным снимком на 23:59 — живая история остаётся основой,
        // а импорт дополняет только дырки (см. mergeImportedChatTimings).
        const coverageKey = `${lineKeyOfSnapshot(snap)}|${String(snap.day || '').slice(0, 10)}`;
        if (liveCoverageByDay.has(coverageKey)) continue;
        if (existingKeys.has(key)) continue;
        rawLive.push(snap);
        existingKeys.add(key);
      }
    }
  } catch (err) {
    result.warnings.push(`Загруженные срезы чатов: ${err.message}`);
  }
  rawLive.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));

  const operatorDirectory = loadOperatorDirectory();
  const chatArrivals = loadChatArrivals();
  // Ручные уточнения операторов для сегментов, где Saby скрыл имя группировкой
  // служебных сообщений (см. README, раздел «Чаты»).
  const chatOperatorOverrides = readJsonFile(path.join(ROOT, 'data', 'chat-operator-overrides.json'), {}) || {};
  let operatorDirectoryChanged = false;
  try {
    if (seedOperatorDirectoryFromHistory(operatorDirectory, rawLive)) operatorDirectoryChanged = true;
  } catch {
    // ignore
  }
  try {
    // Старый справочник UUID → ФИО из «Чатовые скрипты» (запасной источник имён).
    if (seedOperatorDirectoryFromNamesFile(operatorDirectory, path.join(CHATS_DIR, 'operator_names.json'))) {
      operatorDirectoryChanged = true;
    }
  } catch {
    // ignore
  }
  try {
    // ФИО/отдел/должность из кэша графиков WasabyTimetable за сегодня.
    const shiftCache = loadShiftCache(mskStamp().day);
    if (seedOperatorDirectoryFromShiftCache(operatorDirectory, shiftCache, { overwriteNames: true })) {
      operatorDirectoryChanged = true;
    }
  } catch {
    // ignore
  }
  try {
    // Имена операторов из служебных событий чатов (EventsList) — для случаев,
    // когда Saby прислал пустой operator_info («Оператор <uuid8>» в снимках).
    if (seedOperatorDirectoryFromChatArrivals(operatorDirectory, chatArrivals)) {
      operatorDirectoryChanged = true;
    }
  } catch {
    // ignore
  }
  if (operatorDirectoryChanged) {
    try { saveOperatorDirectory(operatorDirectory); } catch { /* ignore */ }
  }

  const createOperatorRegistry = () => {
    const operatorByName = new Map();
    const operatorById = new Map();
    const registerOperator = (entry) => {
      const name = String(entry.name || 'Неизвестный оператор').trim() || 'Неизвестный оператор';
      const existing = (entry.uuid && operatorById.get(entry.uuid)) || operatorByName.get(name);
      if (existing) {
        if (entry.uuid && !existing.uuid) {
          existing.uuid = entry.uuid;
          existing.id = entry.uuid;
          existing.isUuid = true;
          operatorById.set(entry.uuid, existing);
        }
        if (!existing.dept && entry.dept) existing.dept = entry.dept;
        if (!existing.position && entry.position) existing.position = entry.position;
        return existing;
      }
      const obj = {
        id: entry.uuid || name,
        name,
        isUuid: Boolean(entry.uuid),
        ...(entry.dept ? { dept: entry.dept } : {}),
        ...(entry.position ? { position: entry.position } : {}),
      };
      if (entry.uuid) obj.uuid = entry.uuid;
      operatorByName.set(name, obj);
      if (entry.uuid) operatorById.set(entry.uuid, obj);
      return obj;
    };
    return { operatorByName, operatorById, registerOperator };
  };
  const registries = new Map();
  const getRegistry = (lineKey) => {
    const key = getChatLine(lineKey).key;
    if (!registries.has(key)) registries.set(key, createOperatorRegistry());
    return registries.get(key);
  };
  const primaryLineKey = CHAT_LINE.key;
  const primaryRegistry = getRegistry(primaryLineKey);
  const { operatorByName, operatorById, registerOperator } = primaryRegistry;

  /* ---------- исторический CSV из «Чатовые скрипты» ---------- */
  const csvFile = path.join(CHATS_DIR, 'chats_stats.csv');
  const csvSnapshots = [];
  if (!fs.existsSync(csvFile)) {
    result.warnings.push(`Файл не найден: ${csvFile}`);
  } else {
    let nameMap = {};
    const namesFile = path.join(CHATS_DIR, 'operator_names.json');
    if (fs.existsSync(namesFile)) {
      try {
        nameMap = readJsonFile(namesFile, {});
        result.sourceFiles.push('operator_names.json');
      } catch (err) {
        result.warnings.push(`operator_names.json: ${err.message}`);
      }
    }

    const raw = fs.readFileSync(csvFile, 'utf8').replace(/^\uFEFF/, '');
    const table = parseCsv(raw, ';');
    const header = table.length ? table[0].map((h) => h.trim()) : [];
    const col = (name) => header.indexOf(name);
    const idx = {
      ts: col('Дата и время'),
      op: col('Оператор'),
      new: col('Новые'),
      unanswered: col('Неотвеченные'),
      answered: col('Отвеченные'),
      inProgress: col('В работе'),
      completed: col('Завершенные'),
      alert: col('Алерт'),
    };
    if (!table.length) {
      // пустой CSV — не ошибка, живые срезы всё равно загрузим
    } else if (idx.ts < 0 || idx.op < 0 || idx.completed < 0) {
      result.warnings.push('В chats_stats.csv не найдены ожидаемые колонки');
    } else {
      const resolveOperator = (rawName) => {
        const key = String(rawName || '').trim();
        const keyIsUuid = isUuidValue(key);
        const dirInfo = keyIsUuid ? operatorDirectory[key] : null;
        const savedName = (keyIsUuid ? (dirInfo?.name || nameMap[key]) : nameMap[key]) || '';
        let name = isUsableOperatorName(savedName, keyIsUuid ? key : null)
          ? String(savedName).trim()
          : '';
        if (!name) {
          if (keyIsUuid) {
            name = fallbackOperatorName(key);
          } else if (isUuidValue(key)) {
            name = fallbackOperatorName(key);
          } else {
            name = key || 'Неизвестный оператор';
          }
        }
        registerOperator({
          name,
          uuid: keyIsUuid ? key : null,
          dept: dirInfo?.dept || '',
          position: dirInfo?.position || '',
        });
        return name;
      };

      const byTs = new Map();
      let currentTs = null;
      let skipped = 0;

      for (let r = 1; r < table.length; r += 1) {
        const row = table[r];
        const tsRaw = (row[idx.ts] || '').trim();
        if (tsRaw) currentTs = tsRaw;
        if (!currentTs) { skipped += 1; continue; }
        const opRaw = (row[idx.op] || '').trim();
        if (!opRaw) { skipped += 1; continue; }

        const name = resolveOperator(opRaw);
        const n = parseMetric(row[idx.new]);
        const u = parseMetric(row[idx.unanswered]);
        const a = parseMetric(row[idx.answered]);
        const w = parseMetric(row[idx.inProgress]);
        const c = parseMetric(row[idx.completed]);
        const alertRaw = idx.alert >= 0 ? String(row[idx.alert] || '').trim() : '';
        const alert = alertRaw || null;

        if (!byTs.has(currentTs)) byTs.set(currentTs, []);
        byTs.get(currentTs).push({
          op: name,
          n: n.value,
          u: u.value,
          a: a.value,
          w: w.value,
          c: c.value,
          alert,
          overdue: u.overdue,
          flag: n.flag || u.flag || a.flag || w.flag || c.flag,
        });
      }
      if (skipped) result.warnings.push(`Пропущено строк без оператора/времени: ${skipped}`);

      for (const ts of [...byTs.keys()].sort()) {
        const rows = byTs.get(ts);
        const merged = new Map();
        for (const row of rows) {
          const prev = merged.get(row.op);
          if (!prev) {
            merged.set(row.op, { ...row });
          } else {
            prev.n += row.n; prev.u += row.u; prev.a += row.a;
            prev.w += row.w; prev.c += row.c;
            prev.overdue += row.overdue;
            prev.flag = prev.flag || row.flag;
            if (row.alert) prev.alert = row.alert;
          }
        }
        const compactRows = [...merged.values()];
        const totals = { new: 0, unanswered: 0, answered: 0, inProgress: 0, completed: 0, alerts: 0, overdue: 0, flags: 0 };
        // «Новые» в CSV sbor.py — это размер очереди линии, одинаковый во всех
        // строках одного среза; берём его один раз, а не суммируем по операторам.
        totals.new = compactRows.length ? Math.max(...compactRows.map((row) => row.n)) : 0;
        for (const row of compactRows) {
          totals.unanswered += row.u;
          totals.answered += row.a;
          totals.inProgress += row.w;
          totals.completed += row.c;
          totals.overdue += row.overdue;
          if (row.alert) totals.alerts += 1;
          if (row.flag) totals.flags += 1;
        }
        const day = ts.slice(0, 10);
        csvSnapshots.push({ ts, day, source: 'csv', totals, rows: compactRows });
      }
      result.sourceFiles.push('chats_stats.csv');
    }
  }

  /* ---------- живые срезы из data/history/chats/*.jsonl ---------- */
  const liveSnaps = rawLive.map((snap) => normalizeLiveChatSnapshot(snap, operatorDirectory, chatArrivals));

  for (const snap of liveSnaps) {
    const registry = getRegistry(snap.lineKey);
    for (const row of snap.rows) {
      registry.registerOperator({ name: row.op, uuid: row.uuid, dept: row.dept, position: row.position });
    }
  }

  const lineRawGroups = new Map();
  for (const snap of liveSnaps) {
    if (!lineRawGroups.has(snap.lineKey)) lineRawGroups.set(snap.lineKey, []);
    lineRawGroups.get(snap.lineKey).push(snap);
  }

  const buildLineData = (lineCfg, lineLiveSnaps) => {
    const isPrimary = lineCfg.key === primaryLineKey;
    const registry = getRegistry(lineCfg.key);
    const lineResult = {
      line: {
        key: lineCfg.key,
        name: lineCfg.name,
        folder: lineCfg.folder,
        channels: lineCfg.channels,
      },
      days: [],
      operators: [],
      snapshots: [],
      handoffs: [],
      chatTimings: [],
      lastSnapshotTs: null,
      liveSnapshots: lineLiveSnaps.length,
    };

    // События возвратов/передач и тайминги считаем по полной истории линии
    // с нормализованными ФИО операторов. Для 2-й ступени тайминги считаются
    // от поступления чата в линию после передачи с 1-й линии.
    const timingSourceSnaps = lineLiveSnaps.filter((snap) => snap.source !== 'upload');
    const liveChatTimings = buildChatTimings(timingSourceSnaps, {
      secondaryLine: !isPrimary,
      lineFolder: lineCfg.folder,
      lineChannels: lineCfg.channels,
      arrivals: chatArrivals,
      operatorOverrides: chatOperatorOverrides,
    });
    // Тайминги передаём в анализ событий: если снимки не застали чат в очереди,
    // но сегмент оператора в таймингах завершён возвратом (solutionBasis: 'return'),
    // transfer уточняется до return + retake.
    lineResult.handoffs = analyzeChatHandoffs(timingSourceSnaps, { timings: liveChatTimings });
    if (lineResult.handoffs.length > 5000) {
      lineResult.handoffs = lineResult.handoffs.slice(-5000);
    }
    lineResult.chatTimings = liveChatTimings;
    // Тайминги из загруженных печатных форм «Список чатов»: для дней без
    // фоновой выгрузки считаем импорт полным источником, а для дней с живыми
    // снимками сохраняем живые тайминги и только добираем чаты из дырок дня.
    const lineKey = getChatLine(lineCfg.folder).key;
    const importedTimingsMap = importedChatTimingsByLine.get(lineKey);
    if (importedTimingsMap && importedTimingsMap.size) {
      lineResult.chatTimings = mergeImportedChatTimings({
        liveTimings: lineResult.chatTimings,
        importedTimings: [...importedTimingsMap.values()],
        lineKey,
        liveCoverageByDay,
      });
    }
    lineResult.lastSnapshotTs = lineLiveSnaps.length ? lineLiveSnaps[lineLiveSnaps.length - 1].ts : null;

    const tailStart = Math.max(0, lineLiveSnaps.length - LIVE_CHAT_TAIL);
    // Последний срез каждого дня храним целиком (с chatDetails, closedChats и
    // queueChats): он используется для «Детализации чатов» за выбранный день,
    // чтобы исторические живые дни не оставались без списка чатов.
    const lastIndexByDay = new Map();
    lineLiveSnaps.forEach((snap, i) => { lastIndexByDay.set(snap.day, i); });
    const statusOverrides = readChatStatusOverrides();
    const liveForDataset = lineLiveSnaps.map((snap, i) => {
      // Загруженные печатные формы «Список чатов» храним целиком (с closedChats),
      // чтобы историческая детализация выбранного дня показывала импортированные чаты.
      if (snap.source === 'upload') return snap;
      const keepChatIds = i >= tailStart;
      const isLatest = i === lineLiveSnaps.length - 1;
      const isDayLast = lastIndexByDay.get(snap.day) === i;
      if (isLatest || isDayLast) {
        return applyChatStatusOverridesToSnapshot(snap, lineCfg.folder, statusOverrides);
      }
      // ID активных чатов храним у последних 288 срезов, а реестр завершённых
      // чатов (с клиентами и временем закрытия) — у самого свежего среза и
      // последнего среза каждого дня, чтобы не раздувать dataset.json.
      // Полная история остаётся в JSONL.
      const rows = snap.rows.map(({ chats, closedChats, chatDetails, ...rest }) => ({
        ...rest,
        ...(keepChatIds ? { chats } : {}),
      }));
      return {
        ...snap,
        rows,
        queue: keepChatIds ? snap.queue : undefined,
        queueChats: undefined,
        ...(keepChatIds ? {} : { chatsTrimmed: true }),
      };
    });

    const byTs = new Map();
    if (isPrimary) {
      for (const snap of csvSnapshots) byTs.set(snap.ts, snap);
    }
    for (const snap of liveForDataset) byTs.set(snap.ts, snap);
    lineResult.snapshots = [...byTs.values()].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));

    const daysSet = new Set();
    for (const snap of lineResult.snapshots) daysSet.add(snap.day);
    lineResult.days = [...daysSet].sort();
    lineResult.operators = [...new Set([...registry.operatorByName.values(), ...registry.operatorById.values()])]
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    return lineResult;
  };

  const byLine = {};
  const linesList = [];
  for (const lineCfg of CHAT_LINES) {
    const data = buildLineData(lineCfg, lineRawGroups.get(lineCfg.folder) || []);
    byLine[lineCfg.folder] = data;
    linesList.push({
      key: lineCfg.key,
      name: lineCfg.name,
      folder: lineCfg.folder,
      channels: lineCfg.channels,
    });
  }
  const primaryData = byLine[primaryLineKey] || buildLineData(CHAT_LINE, []);

  result.days = primaryData.days;
  result.operators = primaryData.operators;
  result.snapshots = primaryData.snapshots;
  result.handoffs = primaryData.handoffs;
  result.chatTimings = primaryData.chatTimings;
  result.lastSnapshotTs = primaryData.lastSnapshotTs;
  result.liveSnapshots = primaryData.liveSnapshots;
  result.line = primaryData.line;
  result.lines = linesList;
  result.byLine = byLine;

  if (rawLive.length && fs.existsSync(CHATS_HISTORY_DIR)) {
    try {
      for (const name of fs.readdirSync(CHATS_HISTORY_DIR).filter((n) => n.endsWith('.jsonl')).sort()) {
        result.sourceFiles.push(`data/history/chats/${name}`);
      }
    } catch {
      // ignore
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/*  Нарушения рабочего графика (снимки по дням)                        */
/* ------------------------------------------------------------------ */

function loadScheduleViolations() {
  const dir = path.join(HISTORY_DIR, 'schedule-violations');
  const result = {
    days: [],
    violations: [],
    thresholds: SCHEDULE_THRESHOLDS,
    lastUpdatedAt: null,
    sourceFiles: [],
  };
  if (!fs.existsSync(dir)) return result;
  const names = fs.readdirSync(dir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .sort();
  result.schedulesByDate = result.schedulesByDate || {};
  for (const name of names) {
    const snap = readJsonFile(path.join(dir, name), null);
    if (!snap || !snap.date) continue;
    result.sourceFiles.push(`data/history/schedule-violations/${name}`);
    // Полные смены/графики сотрудников за день — для карточек сотрудников и «Планирования».
    result.schedulesByDate[snap.date] = {
      date: snap.date,
      fetchedAt: snap.fetchedAt || null,
      complete: snap.complete !== false,
      totals: snap.totals && typeof snap.totals === 'object' ? snap.totals : {},
      employees: (snap.employees || []).map((emp) => {
        const toNum = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
        return {
          id: String(emp.id || ''),
          uuid: emp.uuid || emp.personUuid || null,
          name: emp.name || '',
          group: emp.group || emp.dept || '',
          dept: emp.dept || '',
          position: emp.position || '',
          status: emp.status || (emp.workday ? 'workday' : 'nonworkday'),
          workday: Boolean(emp.workday),
          scheduleName: emp.scheduleName || '',
          planStart: toNum(emp.planStart),
          planEnd: toNum(emp.planEnd),
          factStart: toNum(emp.factStart),
          factEnd: toNum(emp.factEnd),
          finished: Boolean(emp.finished),
          dayElapsed: Boolean(emp.dayElapsed),
          lunch: emp.lunch
            ? {
                start: emp.lunch.start || null,
                end: emp.lunch.end || null,
                minutes: toNum(emp.lunch.minutes),
              }
            : null,
          pauses: Array.isArray(emp.pauses) ? emp.pauses : [],
          violations: (emp.violations || []).map((v) => ({
            type: v.type || 'other',
            severity: v.severity === 'check' ? 'check' : 'violation',
            title: v.title || '',
            text: v.text || '',
            minutes: toNum(v.minutes),
            time: v.time || null,
            planTime: v.planTime || null,
          })),
        };
      }),
    };
    if (snap.thresholds && typeof snap.thresholds === 'object') {
      result.thresholds = { ...result.thresholds, ...snap.thresholds };
    }
    if (snap.fetchedAt && (!result.lastUpdatedAt || snap.fetchedAt > result.lastUpdatedAt)) {
      result.lastUpdatedAt = snap.fetchedAt;
    }
    const t = snap.totals || {};
    result.days.push({
      date: snap.date,
      fetchedAt: snap.fetchedAt || null,
      complete: snap.complete !== false,
      employeesTotal: Number(t.employeesTotal) || 0,
      scheduled: Number(t.scheduled) || 0,
      withActivity: Number(t.withActivity) || 0,
      noActivity: Number(t.noActivity) || 0,
      nonworkday: Number(t.nonworkday) || 0,
      errors: Number(t.errors) || 0,
      events: Number(t.events) || 0,
      violations: Number(t.violations) || 0,
      checks: Number(t.checks) || 0,
      byType: t.byType && typeof t.byType === 'object' ? t.byType : {},
    });
    let seq = 0;
    for (const emp of snap.employees || []) {
      for (const v of emp.violations || []) {
        seq += 1;
        result.violations.push({
          id: `${snap.date}:${emp.id}:${v.type}:${seq}`,
          date: snap.date,
          employeeId: emp.id,
          uuid: emp.uuid || null,
          employee: emp.name || '',
          group: emp.group || '',
          dept: emp.dept || '',
          position: emp.position || '',
          type: v.type || 'other',
          severity: v.severity === 'check' ? 'check' : 'violation',
          title: v.title || '',
          text: v.text || '',
          minutes: v.minutes != null ? Number(v.minutes) : null,
          time: v.time || null,
          planTime: v.planTime || null,
          endTime: v.endTime || null,
          planStart: emp.planStart ?? null,
          planEnd: emp.planEnd ?? null,
          factStart: emp.factStart ?? null,
          factEnd: emp.factEnd ?? null,
          finished: Boolean(emp.finished),
          scheduleName: emp.scheduleName || '',
        });
      }
    }
  }
  result.days.sort((a, b) => a.date.localeCompare(b.date));
  result.violations.sort((a, b) => (
    String(a.date).localeCompare(String(b.date))
    || String(a.employee).localeCompare(String(b.employee), 'ru')
    || String(a.type).localeCompare(String(b.type))
    || String(a.time || '').localeCompare(String(b.time || ''))
  ));
  return result;
}

/* ------------------------------------------------------------------ */

export function buildDataset() {
  const started = Date.now();
  const warnings = [];
  const employees = loadEmployees();
  const violations = loadViolations(employees, warnings);
  const chats = loadChats();
  const scheduleViolations = loadScheduleViolations();
  const sabyState = readSabyState();
  // МПСП за закрытые дни: новые дни фиксируются один раз (data/history/mpsp),
  // уже сохранённые снимки не перезаписываются. FG/CSAT берутся из KPI-снимка Saby.
  let mpsp = {
    latestDay: null, days: {}, kpi: null, sourceUrl: null, addedDays: [], skippedDays: [],
  };
  try {
    // Тайминги 2-й ступени (2л ЭДО и БП / 2л ЭДО Ир) — для «Эскалации на 2л».
    const secondLineTimings = Object.entries(chats.byLine || {})
      .filter(([lineKey]) => lineKey !== CHAT_LINE.folder)
      .flatMap(([, lineData]) => lineData?.chatTimings || []);
    mpsp = buildMpspData({
      timings: chats.chatTimings || [],
      secondLineTimings,
      lineKey: CHAT_LINE.folder,
      lineName: chats.line?.name || CHAT_LINE.name,
      todayDay: mskStamp().day,
      employeeGroups: employees.groups || [],
      warnings,
    });
  } catch (err) {
    warnings.push(`МПСП: не удалось рассчитать снимки закрытых дней — ${err.message}`);
  }
  // В dataset.chats верхний уровень — это 1-я линия (для совместимости),
  // поэтому в byLine храним только остальные линии, чтобы не дублировать данные.
  const secondaryByLine = {};
  for (const [lineKey, lineData] of Object.entries(chats.byLine || {})) {
    if (lineKey !== CHAT_LINE.folder) secondaryByLine[lineKey] = lineData;
  }

  const dataset = {
    generatedAt: new Date().toISOString(),
    sources: {
      violationsDir: VIOLATIONS_DIR,
      chatsDir: CHATS_DIR,
      historyDir: HISTORY_DIR,
      employeesHistoryDir: EMPLOYEES_HISTORY_DIR,
      violationsFiles: violations.sourceFiles,
      chatsFiles: chats.sourceFiles,
      historySnapshots: violations.periods.reduce((sum, p) => sum + (p.history?.length || 0), 0),
    },
    warnings: [...new Set([...warnings, ...(violations.warnings || []), ...(chats.warnings || [])])],
    mpsp,
    saby: sabyState ? {
      lastSyncAt: sabyState.finishedAt || null,
      ok: Boolean(sabyState.ok),
      partial: Boolean(sabyState.partial),
      periods: sabyState.periods || [],
      employees: sabyState.employees || null,
      errors: sabyState.errors || [],
    } : null,
    violations: {
      periods: violations.periods,
    },
    employees,
    chats: {
      line: chats.line || {
        key: CHAT_LINE.key,
        name: CHAT_LINE.name,
        folder: CHAT_LINE.folder,
        channels: CHAT_LINE.channels,
      },
      lines: chats.lines || [{
        key: CHAT_LINE.key,
        name: CHAT_LINE.name,
        folder: CHAT_LINE.folder,
        channels: CHAT_LINE.channels,
      }],
      days: chats.days,
      operators: chats.operators,
      snapshots: chats.snapshots,
      handoffs: chats.handoffs,
      chatTimings: chats.chatTimings,
      lastSnapshotTs: chats.lastSnapshotTs,
      liveSnapshots: chats.liveSnapshots,
      byLine: secondaryByLine,
    },
    scheduleViolations: {
      thresholds: scheduleViolations.thresholds,
      lastUpdatedAt: scheduleViolations.lastUpdatedAt,
      days: scheduleViolations.days,
      violations: scheduleViolations.violations,
    },
    planning: {
      scheduleDays: scheduleViolations.days.map((d) => d.date),
      latestScheduleDate: scheduleViolations.days.length
        ? scheduleViolations.days[scheduleViolations.days.length - 1].date
        : null,
      schedulesByDate: scheduleViolations.schedulesByDate || {},
    },
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(dataset), 'utf8');
  // Аномалии «0% выполнения» в «Чатах» и МПСП — в «Лог загрузок» (с подсветкой).
  try {
    const anomalyResult = syncDatasetAnomalyLogs(dataset);
    if (anomalyResult.logged) {
      console.log(`[sync] Лог загрузок: новых аномалий 0% выполнения — ${anomalyResult.logged}`);
    }
    if (anomalyResult.resolved) {
      console.log(`[sync] Лог загрузок: аномалий устранено — ${anomalyResult.resolved}`);
    }
  } catch (err) {
    console.warn(`[sync] Не удалось записать аномалии в лог загрузок: ${String(err?.message || err).slice(0, 180)}`);
  }

  const sizeMb = (fs.statSync(OUT_FILE).size / 1024 / 1024).toFixed(2);
  console.log(`[sync] dataset.json собран за ${Date.now() - started} мс (${sizeMb} МБ)`);
  console.log(`[sync] Отсутствия: периодов ${violations.periods.length} — ${violations.periods.map((p) => `${p.key}(${p.totalEvents}, ${p.source})`).join(', ') || 'нет'}`);
  console.log(`[sync] Сотрудники: ${employees.total} чел., групп ${employees.groups.length}${employees.syncedAt ? `, синхронизировано ${employees.syncedAt}` : ''}`);
  for (const lineMeta of chats.lines || []) {
    const lineData = chats.byLine?.[lineMeta.folder] || null;
    const label = lineData ? `${lineData.line.name}, ${lineData.liveSnapshots} живых` : lineMeta.name;
    if (lineData) {
      console.log(`[sync] Чаты [${label}]: срезов ${lineData.snapshots.length}, операторов ${lineData.operators.length}, дней ${lineData.days.length}, событий передач/возвратов ${lineData.handoffs.length}, таймингов чатов ${lineData.chatTimings.length}`);
    } else {
      console.log(`[sync] Чаты [${lineMeta.name}]: данных пока нет`);
    }
  }
  const mpspDays = Object.keys(mpsp.days || {});
  const mpspLatest = mpsp.latestDay ? mpsp.days[mpsp.latestDay] : null;
  console.log(
    `[sync] МПСП: закрытых дней ${mpspDays.length}` +
    `${mpspLatest ? `, последний ${mpsp.latestDay} — ${String(mpspLatest.total).replace('.', ',')}%` : ''}` +
    `${mpsp.addedDays?.length ? `, зафиксировано новых: ${mpsp.addedDays.join(', ')}` : ''}` +
    `${mpsp.kpi ? `, KPI от ${mpsp.kpi.fetchedAt || '—'}` : ', KPI-снимка FG/CSAT нет'}`,
  );
  const svViolations = scheduleViolations.violations.filter((v) => v.severity === 'violation').length;
  const svChecks = scheduleViolations.violations.length - svViolations;
  console.log(`[sync] Нарушения графика: дней ${scheduleViolations.days.length}, нарушений ${svViolations}, на проверку ${svChecks}${scheduleViolations.lastUpdatedAt ? `, обновлено ${scheduleViolations.lastUpdatedAt}` : ''}`);
  for (const w of dataset.warnings) console.warn(`[sync] ⚠ ${w}`);
  return dataset;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    buildDataset();
  } catch (err) {
    console.error('[sync] Ошибка:', err);
    process.exit(1);
  }
}
