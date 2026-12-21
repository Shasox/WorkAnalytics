/**
 * МПСП — мульти-показательная система поддержки.
 *
 * Итог за закрытый день — сумма баллов по семи показателям (веса в сумме 100%):
 *   1. Время решения ............. 20%  цель ≤ 20 мин; доля сессий в цели × 20
 *   2. Время итерации ............ 15%  цель ≤ 5 мин;  доля сессий в цели × 15
 *   3. Время реакции ............. 15%  цель ≤ 1 мин;  доля сессий в цели × 15
 *   4. Возобновлённые чаты ....... 10%  цель ≤ 10% от поступивших уникальных чатов
 *                                        за день; при превышении — 10 × (10% / факт).
 *                                        В детализации реопен относится к сотруднику,
 *                                        который консультировал клиента перед
 *                                        возобновлением (последний ответ до реопена)
 *   5. Количество итераций ....... 15%  цель ≤ 3 итерации; доля сессий в цели × 15
 *   6. Эскалация на 2л ........... 10%  цель ≤ 5% от поступивших уникальных чатов
 *                                        за день; при превышении — 10 × (5% / факт)
 *   7. Оценка качества FG ........ 10%  средний коэффициент достижения по
 *                                        сотрудникам с оценкой × 10: FG ≥ 90 — 1,
 *                                        80 ≤ FG < 90 — 0,5, FG < 80 — 0
 *   8. Оценка клиента CSAT .......  5%  доля сотрудников с CSAT ≥ 4,5 × 5
 *
 * Чатовые показатели считаются по chatTimings линии за закрытый день (та же
 * логика, что в KPI-карточках раздела «Чаты»: значения reactionSec/iterationSec/
 * solutionSec/iterationsCount и доля попаданий в цель). МПСП считается только по
 * сотрудникам, которые в этот день обрабатывали чаты (есть тайминги дня):
 * FG/CSAT берутся из KPI-снимка Saby (scripts/kpi-sync.mjs, схема 4893) только
 * по этим активным сотрудникам пяти групп 1л ЭДО.
 *
 * Снимок закрытого дня хранит расчёт для всей 1-й линии («1л ЭДО» — только пять
 * групп 1-й линии ЭДО и сотрудники с данными KPI) и для каждой группы реестра
 * сотрудников (чатовые показатели — по операторам группы, FG/CSAT — по
 * сотрудникам группы в KPI-схеме). Для детализации в снимке хранятся и
 * показатели каждого сотрудника: чатовые метрики по его таймингам, FG/CSAT.
 *
 * Расчёт фиксируется один раз для каждого закрытого дня в
 * data/history/mpsp/<YYYY-MM-DD>.json и дальше не пересчитывается — при
 * последующих сборках датасета используется сохранённый снимок.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HISTORY_DIR, readJsonFile, writeJsonFile } from './history.mjs';
import {
  KPI_CSAT_THRESHOLD, KPI_EDO_1L_GROUP_NAMES, KPI_FG_PARTIAL_CREDIT, KPI_FG_PARTIAL_MIN,
  KPI_FG_THRESHOLD, KPI_PAGE_URL, employeeHasKpiData, fgAchievement, kpiCoversDay,
  loadKpiLatest, loadKpiSnapshotForDay, summarizeKpiEmployees,
} from './kpi-sync.mjs';

export const MPSP_HISTORY_DIR = path.join(HISTORY_DIR, 'mpsp');
export const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
// Версия схемы снимка: 7 — CSAT с целью ≥ 4,5 (включая 4,5), реопены в
// детализации относятся к сотруднику, после которого чат был возобновлён;
// для каждого активного сотрудника сохраняются проблемные чаты по чатовым
// показателям (solution/iteration/reaction/iterations/resumed/escalation);
// 8 — группы 2-й линии («ЭДО и БП», «Интеграционные решения», агрегат
// «2л ЭДО и БП») считаются по таймингам 2-й ступени;
// 9 — FG/CSAT считаются по всему KPI-снимку выбранной группы/пяти групп 1л ЭДО
// (все сотрудники с заполненной оценкой, как в месячном KPI Saby), без
// пересчёта по активным в чатах дня; цель «Возобновлённых чатов» — ≤ 10%;
// 10 — МПСП считается только по сотрудникам, которые в этот день обрабатывали
// чаты (есть тайминги дня): в FG/CSAT входят только их оценки KPI, в детализации
// и в группах 2-й линии — только они (с чатовыми метриками).
// Снимки предыдущих версий игнорируются и пересоздаются при следующей сборке.
export const MPSP_SCHEMA_VERSION = 10;
export const PROBLEM_CHAT_KEYS = ['solution', 'iteration', 'reaction', 'iterations', 'resumed', 'escalation'];

/** Пять групп 1-й линии ЭДО, участвующих в расчёте «1л ЭДО». */
export const MPSP_EDO_1L_GROUPS = [...KPI_EDO_1L_GROUP_NAMES];
const EDO_1L_GROUP_SET = new Set(MPSP_EDO_1L_GROUPS.map((name) => name.toLowerCase()));

export function isEdo1lGroup(name) {
  return Boolean(name) && EDO_1L_GROUP_SET.has(String(name).trim().toLowerCase());
}

export const MPSP_INDICATOR_DEFS = [
  {
    key: 'solution',
    title: 'Время решения',
    weight: 20,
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
    weight: 10,
    targetLabel: '≤ 10%',
    scoring: 'target_ratio',
    targetPct: 10,
  },
  {
    key: 'iterations',
    title: 'Количество итераций',
    weight: 15,
    targetLabel: '≤ 3 итерации',
    scoring: 'share',
    field: 'iterationsCount',
    target: 3,
    unit: 'сессий',
  },
  {
    key: 'escalation',
    title: 'Эскалация на 2л',
    weight: 10,
    targetLabel: '≤ 5%',
    scoring: 'target_ratio',
    targetPct: 5,
  },
  {
    key: 'fg',
    title: 'Оценка качества FG',
    weight: 10,
    targetLabel: `≥ ${KPI_FG_THRESHOLD}`,
    scoring: 'fg',
    unit: 'сотрудников',
    threshold: KPI_FG_THRESHOLD,
    partialMin: KPI_FG_PARTIAL_MIN,
    partialCredit: KPI_FG_PARTIAL_CREDIT,
  },
  {
    key: 'csat',
    title: 'Оценка клиента CSAT',
    weight: 5,
    targetLabel: `≥ ${String(KPI_CSAT_THRESHOLD).replace('.', ',')}`,
    scoring: 'share',
    unit: 'сотрудников',
    threshold: KPI_CSAT_THRESHOLD,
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

function normPerson(value) {
  return String(value || '').trim().toLowerCase();
}

/**
 * Контекст групп сотрудников: список групп реестра, сопоставление
 * сотрудник → группа (по ID и ФИО) и корневая группа KPI-схемы.
 */
export function buildGroupContext(employeeGroups = [], kpiSnapshot = null) {
  const groupNames = [];
  const nameByLower = new Map();
  const groupAliasByLower = new Map();
  const idToGroup = new Map();
  const nameToGroup = new Map();
  for (const g of employeeGroups || []) {
    const name = String(g?.name || '').trim();
    if (!name) continue;
    const lower = name.toLowerCase();
    if (!nameByLower.has(lower)) {
      nameByLower.set(lower, name);
      groupNames.push(name);
    }
    for (const alias of g?.deptAliases || []) {
      const aliasLower = String(alias || '').trim().toLowerCase();
      if (aliasLower && !nameByLower.has(aliasLower) && !groupAliasByLower.has(aliasLower)) {
        groupAliasByLower.set(aliasLower, name);
      }
    }
    if (g?.id != null && !idToGroup.has(String(g.id))) idToGroup.set(String(g.id), name);
    for (const emp of g.employees || []) {
      if (emp?.id != null && !idToGroup.has(String(emp.id))) idToGroup.set(String(emp.id), name);
      const nm = normPerson(emp?.name);
      if (nm && !nameToGroup.has(nm)) nameToGroup.set(nm, name);
    }
  }
  groupNames.sort((a, b) => a.localeCompare(b, 'ru'));
  const rootId = kpiSnapshot?.rootId ? String(kpiSnapshot.rootId) : '';
  // Мульти-групповой снимок (есть groupName) не зависит от корня страницы:
  // сотрудники уже распределены по группам при синхронизации. Старое правило
  // «корень — группа → все сотрудники относятся к ней» оставлено для снимков
  // без groupName (тесты и совместимость).
  const hasGroupNames = (Array.isArray(kpiSnapshot?.employees) ? kpiSnapshot.employees : [])
    .some((emp) => Boolean(emp?.groupName));
  const rootGroup = !hasGroupNames && rootId
    ? (idToGroup.get(rootId) || nameByLower.get(rootId.toLowerCase()) || null)
    : null;
  return {
    groupNames, nameByLower, groupAliasByLower, idToGroup, nameToGroup, rootId, rootGroup,
  };
}

/**
 * Группа сотрудника из KPI-снимка.
 * 1. Явное поле groupName (мульти-групповой снимок 5 групп 1л ЭДО).
 * 2. Старый снимок с корнем-группой: все сотрудники страницы — её группа.
 * 3. Иначе сопоставляем по реестру: ID, затем ФИО.
 */
export function kpiEmployeeGroupOf(employee, ctx) {
  if (!employee || !ctx) return null;
  const own = String(employee.groupName || '').trim();
  if (own) {
    const lower = own.toLowerCase();
    return ctx.nameByLower.get(lower) || own;
  }
  if (ctx.rootGroup) return ctx.rootGroup;
  const id = employee.id != null ? String(employee.id) : '';
  if (id && ctx.idToGroup.has(id)) return ctx.idToGroup.get(id);
  const nm = normPerson(employee.name);
  if (nm && ctx.nameToGroup.has(nm)) return ctx.nameToGroup.get(nm);
  return null;
}

/** Группа чатового тайминга: по ФИО оператора в реестре, затем по operatorDept. */
export function timingGroupOf(timing, ctx) {
  if (!timing || !ctx) return null;
  const nm = normPerson(timing.operatorName);
  if (nm && ctx.nameToGroup.has(nm)) return ctx.nameToGroup.get(nm);
  const dept = String(timing.operatorDept || '').trim().toLowerCase();
  if (dept && ctx.nameByLower.has(dept)) return ctx.nameByLower.get(dept);
  if (dept && ctx.groupAliasByLower?.has(dept)) return ctx.groupAliasByLower.get(dept);
  return null;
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

function firstParsedMomentMs(timing, keys) {
  for (const key of keys) {
    const ms = parseMs(timing?.[key]);
    if (ms != null) return ms;
  }
  return null;
}

const SESSION_START_KEYS = ['sessionStartAt', 'sessionStartRaw', 'lineArrivalAt', 'createdAt'];

/**
 * Уникальные чаты, эскалированные на 2-ю линию в указанный день:
 * для каждого чата из таймингов 2-й линии (2л ЭДО и БП / 2л ЭДО Ир) берём
 * самую раннюю сессию; если она начата как transfer/reopen и приходится на
 * этот день по МСК — чат считается эскалированным в этот день.
 */
export function escalatedChatIdsForDay(secondLineTimings, day) {
  const byId = new Map();
  for (const t of secondLineTimings || []) {
    const id = String(t?.id || '');
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(t);
  }
  const ids = new Set();
  for (const [id, list] of byId) {
    let earliestMs = null;
    let reason = null;
    for (const t of list) {
      const ms = firstParsedMomentMs(t, SESSION_START_KEYS);
      if (ms == null) continue;
      if (earliestMs == null || ms < earliestMs) {
        earliestMs = ms;
        reason = t.sessionStartReason || null;
      }
    }
    if (earliestMs != null) {
      if ((reason === 'transfer' || reason === 'reopen') && mskDayOfMs(earliestMs) === day) ids.add(id);
    } else if (list.some((t) => (
      timingDayOf(t) === day && (t.sessionStartReason === 'transfer' || t.sessionStartReason === 'reopen')
    ))) {
      ids.add(id);
    }
  }
  return ids;
}

/** Ключ сотрудника по первым двум словам ФИО (для сопоставления с оператором чата). */
function shortNameKey(name) {
  const parts = normPerson(name).split(/\s+/).filter(Boolean);
  return parts.length >= 2 ? `${parts[0]} ${parts[1]}` : (parts[0] || '');
}

function employeeKeyOf(emp) {
  return emp?.id != null ? String(emp.id) : `name:${emp?.name || ''}`;
}

/** Сопоставление ФИО оператора чата (полное или короткое) → ID сотрудника KPI. */
function buildOperatorEmployeeLookup(kpiEmployees) {
  const lookup = new Map();
  const list = (kpiEmployees || []).filter(Boolean);
  for (const emp of list) {
    const full = normPerson(emp.name);
    if (full && !lookup.has(full)) lookup.set(full, employeeKeyOf(emp));
  }
  for (const emp of list) {
    const short = shortNameKey(emp.name);
    if (short && !lookup.has(short)) lookup.set(short, employeeKeyOf(emp));
  }
  return lookup;
}

function employeeIdForOperator(operatorName, lookup) {
  const nm = normPerson(operatorName);
  if (!nm || !lookup) return null;
  return lookup.get(nm) || lookup.get(shortNameKey(operatorName)) || null;
}

/** Последняя группа 1-й линии по чату — откуда чат ушёл на 2-ю линию. */
function buildEscalationAttribution(primaryTimings, ctx, operatorLookup = null) {
  const best = new Map();
  for (const t of primaryTimings || []) {
    const id = String(t?.id || '');
    if (!id) continue;
    const group = timingGroupOf(t, ctx);
    const employeeId = employeeIdForOperator(t.operatorName, operatorLookup);
    if (!group && !employeeId) continue;
    const ms = firstParsedMomentMs(t, [
      'sessionStartAt', 'sessionStartRaw', 'takenAt', 'closedAt', 'createdAt', 'lineArrivalAt',
    ]) ?? parseMs(timingDayOf(t)) ?? 0;
    const prev = best.get(id);
    if (!prev || ms >= prev.ms) {
      best.set(id, { ms, group: group || null, employeeId: employeeId || null, timing: t });
    }
  }
  return best;
}

/**
 * Покрытие закрытого дня данными для календаря МПСП:
 *   none      — данных нет (день не фиксировался);
 *   partial   — данные есть менее чем за половину дня (< 12 часов);
 *   night_gap — данных ≥ 12 часов, но ночной промежуток 20–24, 0–8
 *               представлен только с одной стороны (нет вечерних или утренних
 *               отметок) либо данных меньше 16 часов;
 *   full      — данные охватывают рабочий день и оба края ночного промежутка
 *               (есть отметки в 20–23 и в 0–7, всего ≥ 16 часов). Отдельные
 *               «тихие» ночные часы без чатов (например, в выходные) не делают
 *               полный экспорт дня неполным.
 */
export function computeDayCoverage(timings, day) {
  const hours = new Set();
  const stampKeys = [
    'createdAt', 'takenAt', 'answeredAt', 'closedAt', 'lastMessageAt', 'solutionAt',
    'reactionStartAt', 'lineArrivalAt', 'sessionStartAt', 'sessionStartRaw',
    'sessionEndAt', 'sessionEndRaw', 'segmentEndAt', 'segmentEndRaw',
  ];
  for (const t of timings || []) {
    for (const key of stampKeys) {
      const ms = parseMs(t?.[key]);
      if (ms == null) continue;
      if (mskDayOfMs(ms) === day) hours.add(new Date(ms + MSK_OFFSET_MS).getUTCHours());
    }
  }
  const hoursCount = hours.size;
  if (!hoursCount) {
    const hasDayTimings = (timings || []).some((t) => timingDayOf(t) === day);
    return {
      status: hasDayTimings ? 'partial' : 'none',
      hours: 0,
      nightHours: 0,
      dayHours: 0,
      estimated: hasDayTimings,
    };
  }
  const nightList = [0, 1, 2, 3, 4, 5, 6, 7, 20, 21, 22, 23];
  const nightHours = nightList.filter((h) => hours.has(h)).length;
  const hasEvening = [20, 21, 22, 23].some((h) => hours.has(h));
  const hasMorning = [0, 1, 2, 3, 4, 5, 6, 7].some((h) => hours.has(h));
  let status = 'full';
  if (hoursCount < 12) status = 'partial';
  // Полный день: есть активность и вечером (20–23), и после полуночи (0–7),
  // а суммарно охвачено не менее 16 часов. Так выходные с редкими ночными
  // чатами (13.09, 19.09, 20.09, 27.09) не помечаются как «нет ночных данных»:
  // ночные отметки в них есть, просто часть ночных часов без обращений.
  else if (hoursCount < 16 || !hasEvening || !hasMorning) status = 'night_gap';
  return {
    status,
    hours: hoursCount,
    nightHours,
    dayHours: hoursCount - nightHours,
  };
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

function buildTargetRatioIndicator(def, { count, met }) {
  const hasData = count > 0;
  const actual = hasData ? met / count : null;
  const targetRatio = def.targetPct / 100;
  // Цель «не более targetPct%» (меньше — лучше): при факте ≤ цели вес
  // получен полностью; при превышении — пропорциональное снижение цель / факт.
  const achievement = !hasData
    ? 0
    : actual <= targetRatio
      ? 1
      : Math.min(1, targetRatio / actual);
  const earnedExact = def.weight * achievement;
  return {
    key: def.key,
    title: def.title,
    weight: def.weight,
    targetLabel: def.targetLabel,
    scoring: def.scoring,
    factLabel: hasData ? `${round1(actual * 100).toFixed(1).replace('.', ',')}%` : '—',
    detailLabel: hasData
      ? `${met} из ${count} уник.чатов`
      : 'нет данных о поступивших чатах',
    actualPct: hasData ? round2(actual * 100) : null,
    achievement,
    achievementPct: round2(achievement * 100),
    earnedExact: Math.round(earnedExact * 1000) / 1000,
    earned: round1(earnedExact),
    count,
    met,
    targetPct: def.targetPct,
  };
}

function numericOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Показатель FG: средний коэффициент достижения (≥90 → 1, 80–90 → 0,5, <80 → 0). */
function buildFgIndicator(def, stats) {
  const count = Number(stats?.count) || 0;
  const met = Number(stats?.met) || 0;
  const partial = Number(stats?.partial) || 0;
  const below = Number(stats?.below) || 0;
  const hasData = count > 0;
  const coefficientSum = met + KPI_FG_PARTIAL_CREDIT * partial;
  const achievement = hasData ? Math.min(1, Math.max(0, coefficientSum / count)) : 0;
  const earnedExact = def.weight * achievement;
  const achievementPct = round2(achievement * 100);
  let detailLabel = 'нет сотрудников с оценкой в KPI';
  if (hasData) {
    detailLabel = `${met} из ${count} сотрудников с FG ≥ ${KPI_FG_THRESHOLD}`
      + (partial ? `, ещё ${partial} с FG ${KPI_FG_PARTIAL_MIN}–${KPI_FG_THRESHOLD} (50%)` : '');
  }
  return {
    key: def.key,
    title: def.title,
    weight: def.weight,
    targetLabel: def.targetLabel,
    scoring: def.scoring,
    factLabel: hasData ? `${round1(achievement * 100).toFixed(1).replace('.', ',')}%` : '—',
    detailLabel,
    actualPct: hasData ? achievementPct : null,
    achievement,
    achievementPct,
    earnedExact: Math.round(earnedExact * 1000) / 1000,
    earned: round1(earnedExact),
    count,
    met,
    partial,
    below,
    threshold: KPI_FG_THRESHOLD,
    partialMin: KPI_FG_PARTIAL_MIN,
    partialCredit: KPI_FG_PARTIAL_CREDIT,
  };
}

/** Компактное описание проблемного чата для детализации и проработок. */
function compactProblemChat(timing, day, extra = {}) {
  if (!timing) return null;
  const uuid = timing.uuid ? String(timing.uuid) : null;
  return {
    chatId: String(timing.id || ''),
    timingKey: timing.key ? String(timing.key) : null,
    segment: numericOrNull(timing.segment) ?? 1,
    uuid,
    url: uuid ? `https://online.saby.ru/consultations/${uuid}` : null,
    day: day || timingDayOf(timing) || null,
    client: timing.client || null,
    channel: timing.channel || null,
    createdAt: timing.createdAt || null,
    solutionSec: numericOrNull(timing.solutionSec),
    iterationSec: numericOrNull(timing.iterationSec),
    reactionSec: numericOrNull(timing.reactionSec),
    iterationsCount: numericOrNull(timing.iterationsCount),
    resumed: Boolean(timing.resumed),
    status: timing.status || null,
    ...extra,
  };
}

const RESUMED_SESSION_START_KEYS = [
  'sessionStartAt', 'sessionStartRaw', 'reactionStartAt', 'lineArrivalAt', 'takenAt', 'createdAt',
];

function timingLookupKey(timing) {
  return timing?.key != null && timing.key !== '' ? `k:${timing.key}` : timing;
}

function resumedSessionKey(timing) {
  if (timing?.session != null && timing.session !== '') return `s:${timing.session}`;
  if (timing?.segment != null && timing.segment !== '') return `s:${timing.segment}`;
  return 's:1';
}

function resumedSessionNum(timing) {
  return numericOrNull(timing?.session ?? timing?.segment);
}

function resumedSessionStartMs(timing) {
  return firstParsedMomentMs(timing, RESUMED_SESSION_START_KEYS);
}

function resumedSessionEndMs(timing) {
  return firstParsedMomentMs(timing, [
    'sessionEndAt', 'sessionEndRaw', 'segmentEndAt', 'segmentEndRaw',
    'closedAt', 'lastMessageAt', 'takenAt', 'createdAt',
  ]);
}

/**
 * Атрибуция возобновлённых чатов (реопенов) по сотрудникам.
 *
 * Возобновлённым считается сегмент с флагом resumed (сессия после того, как
 * клиент вернулся в закрытый чат). В детализации реопен относится не к тому,
 * кто консультировал после возврата, а к тому, кто консультировал клиента и
 * после кого чат был возобновлён — оператору последнего сегмента предыдущей
 * сессии чата (последний ответ до реопена). Общий показатель дня при этом
 * считает уникальные возобновлённые чаты, как и раньше.
 *
 * Возвращает Map: ключ тайминга возобновлённой сессии → { employeeId, group,
 * sourceTiming } (sourceTiming — сегмент сотрудника, после которого был реопен;
 * если предыдущего сегмента в данных нет — сам возобновлённый сегмент).
 */
function buildResumedAttribution(allTimings, ctx, operatorLookup = null) {
  const result = new Map();
  const byChat = new Map();
  for (const t of allTimings || []) {
    const id = String(t?.id || '');
    if (!id) continue;
    if (!byChat.has(id)) byChat.set(id, []);
    byChat.get(id).push(t);
  }
  for (const list of byChat.values()) {
    if (!list.some((t) => t?.resumed)) continue;
    const sessions = new Map();
    for (const t of list) {
      const key = resumedSessionKey(t);
      let session = sessions.get(key);
      if (!session) {
        session = { key, num: resumedSessionNum(t), startMs: null, timings: [] };
        sessions.set(key, session);
      }
      session.timings.push(t);
      const ms = resumedSessionStartMs(t);
      if (ms != null && (session.startMs == null || ms < session.startMs)) session.startMs = ms;
    }
    const sessionList = [...sessions.values()];
    for (const session of sessionList) {
      session.start = session.startMs
        ?? Math.min(...session.timings.map((t) => resumedSessionEndMs(t) ?? Infinity));
      session.timings.sort((a, b) => (
        (numericOrNull(a.operatorSegment) ?? 1) - (numericOrNull(b.operatorSegment) ?? 1)
        || (parseMs(a.takenAt) ?? 0) - (parseMs(b.takenAt) ?? 0)
      ));
    }
    for (const session of sessionList) {
      if (!session.timings.some((t) => t?.resumed)) continue;
      let prev = null;
      for (const other of sessionList) {
        if (other.key === session.key) continue;
        if (session.num != null && other.num != null) {
          if (!(other.num < session.num)) continue;
          if (prev == null || other.num > prev.num) prev = other;
        } else if (other.start < session.start) {
          if (prev == null || other.start > prev.start) prev = other;
        }
      }
      if (!prev) {
        // Более ранней сессии по номеру нет — берём ближайшую по времени.
        for (const other of sessionList) {
          if (other.key === session.key) continue;
          if (!(other.start < session.start)) continue;
          if (prev == null || other.start > prev.start) prev = other;
        }
      }
      let sourceTiming = null;
      if (prev) {
        for (let i = prev.timings.length - 1; i >= 0; i -= 1) {
          const candidate = prev.timings[i];
          if (String(candidate?.operatorName || '').trim() || candidate?.operatorUuid) {
            sourceTiming = candidate;
            break;
          }
        }
        if (!sourceTiming) sourceTiming = prev.timings[prev.timings.length - 1] || null;
      }
      // Предыдущего сегмента в данных нет — оставляем текущего оператора.
      const currentTiming = session.timings.find((t) => t?.resumed) || session.timings[session.timings.length - 1];
      const ownerTiming = sourceTiming || currentTiming || null;
      const info = {
        employeeId: ownerTiming ? employeeIdForOperator(ownerTiming.operatorName, operatorLookup) : null,
        group: ownerTiming ? timingGroupOf(ownerTiming, ctx) : null,
        sourceTiming: ownerTiming,
      };
      for (const t of session.timings) {
        if (t?.resumed) result.set(timingLookupKey(t), info);
      }
    }
  }
  return result;
}

/**
 * Проблемные чаты сотрудника за день по чатовым показателям МПСП:
 *   solution / iteration / reaction — сессии, где значение превышает цель;
 *   iterations — сессии с числом итераций больше 3;
 *   resumed — возобновлённые чаты, закреплённые за сотрудником (sourceTiming —
 *     его сегмент, после которого чат был возобновлён);
 *   escalation — чаты, эскалированные на 2л (по атрибуции последней записи
 *     1-й линии сотрудника).
 * Один чат в списке показателя показывается один раз (по ID чата).
 */
function buildEmployeeProblemChats(empTimings, {
  day, escalatedAll = [], attribution = null, employeeId = null, resumedChats = [],
}) {
  const defByKey = new Map(MPSP_INDICATOR_DEFS.map((def) => [def.key, def]));
  const lists = Object.fromEntries(PROBLEM_CHAT_KEYS.map((key) => [key, []]));
  const seen = Object.fromEntries(PROBLEM_CHAT_KEYS.map((key) => [key, new Set()]));
  const add = (key, timing, extra = {}) => {
    const chatId = String(timing?.id || '');
    if (!chatId || seen[key].has(chatId)) return;
    seen[key].add(chatId);
    lists[key].push(compactProblemChat(timing, day, extra));
  };
  for (const timing of empTimings || []) {
    for (const key of ['solution', 'iteration', 'reaction', 'iterations']) {
      const def = defByKey.get(key);
      if (!def) continue;
      const value = numericOrNull(timing?.[def.field]);
      if (value == null || value < 0) continue;
      if (value > def.target) add(key, timing);
    }
  }
  for (const timing of resumedChats || []) {
    if (timing) add('resumed', timing, { resumed: true });
  }
  if (attribution && escalatedAll) {
    for (const id of escalatedAll) {
      const info = attribution.get(id);
      if (!info || info.employeeId !== employeeId) continue;
      add('escalation', info.timing || null);
    }
  }
  return lists;
}

/**
 * Собирает массив показателей МПСП и итоговый процент по дню.
 * group = null — вся 1-я линия («1л ЭДО»: только пять групп 1-й линии ЭДО и
 * сотрудники с данными KPI); иначе — выбранная группа реестра: чатовые
 * показатели считаются по таймингам операторов группы, FG/CSAT — по
 * сотрудникам группы в KPI-снимке. secondLineTimings — тайминги 2-й ступени
 * (для показателя «Эскалация на 2л»).
 *
 * Дополнительно возвращает employees — показатели каждого сотрудника для
 * детализации: чатовые метрики по его таймингам (count/met по каждому
 * показателю) и FG/CSAT из KPI-снимка.
 */
/** Сотрудники реестра, относящиеся к скоупу (группа или пять групп 1л ЭДО). */
function registryEmployeesForScope(employeeGroups = [], scopeGroup = null) {
  const result = [];
  const seen = new Set();
  for (const g of employeeGroups || []) {
    const groupName = String(g?.name || '').trim();
    if (!groupName) continue;
    const matches = scopeGroup
      ? groupName.toLowerCase() === String(scopeGroup).trim().toLowerCase()
      : isEdo1lGroup(groupName);
    if (!matches) continue;
    for (const emp of g?.employees || []) {
      if (!emp?.name) continue;
      const id = emp.id != null ? String(emp.id) : null;
      const key = id ? `id:${id}` : `name:${normPerson(emp.name)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        id: emp.id ?? null,
        name: emp.name,
        groupName,
        fg: null,
        csat: null,
      });
    }
  }
  return result;
}

/**
 * Каталог сотрудников скоупа для привязки таймингов дня: сотрудники KPI-снимка
 * (включая тех, у кого нет оценок) + сотрудники реестра группы. Нужен и для
 * групп без KPI-схемы (2-я линия, EDI, премиум), чтобы в детализации были
 * видны реально работавшие с чатами операторы.
 */
function buildScopeEmployeeDirectory(kpiEmployees = [], registryEmployees = []) {
  const entries = [];
  const byId = new Map();
  const byName = new Map();
  const add = (emp, kpiEmployee = null) => {
    const id = emp?.id != null ? String(emp.id) : null;
    const name = String(emp?.name || '').trim();
    const full = normPerson(name);
    let existing = id ? byId.get(id) : null;
    if (!existing && full) existing = byName.get(full);
    if (existing) {
      if (!existing.kpiEmployee && kpiEmployee) {
        existing.kpiEmployee = kpiEmployee;
        existing.fg = numericOrNull(kpiEmployee.fg);
        existing.csat = numericOrNull(kpiEmployee.csat);
        if (!existing.groupName && kpiEmployee.groupName) existing.groupName = kpiEmployee.groupName;
      }
      if (!existing.groupName && emp?.groupName) existing.groupName = emp.groupName;
      if (id && !existing.id) existing.id = id;
      return existing;
    }
    const entry = {
      id: emp?.id ?? null,
      name: name || 'Неизвестный оператор',
      groupName: emp?.groupName || null,
      fg: kpiEmployee ? numericOrNull(kpiEmployee.fg) : null,
      csat: kpiEmployee ? numericOrNull(kpiEmployee.csat) : null,
      kpiEmployee: kpiEmployee || null,
    };
    entries.push(entry);
    if (id) byId.set(id, entry);
    if (full) byName.set(full, entry);
    return entry;
  };
  for (const emp of kpiEmployees || []) add(emp, emp);
  for (const emp of registryEmployees || []) add(emp, null);
  const lookup = new Map();
  for (const entry of entries) {
    const full = normPerson(entry.name);
    if (full && !lookup.has(full)) lookup.set(full, entry);
  }
  for (const entry of entries) {
    const short = shortNameKey(entry.name);
    if (short && !lookup.has(short)) lookup.set(short, entry);
  }
  return { entries, byId, byName, lookup };
}

function resolveTimingEmployee(timing, directory) {
  const uuid = timing?.operatorUuid != null ? String(timing.operatorUuid) : '';
  if (uuid && directory.byId.has(uuid)) return directory.byId.get(uuid);
  const nm = normPerson(timing?.operatorName);
  if (nm && directory.lookup.has(nm)) return directory.lookup.get(nm);
  const short = shortNameKey(timing?.operatorName);
  if (short && directory.lookup.has(short)) return directory.lookup.get(short);
  return null;
}

function pseudoEmployeeForTiming(timing, ctx) {
  const uuid = timing?.operatorUuid != null ? String(timing.operatorUuid) : '';
  const rawName = String(timing?.operatorName || '').trim();
  return {
    id: uuid || null,
    name: rawName || (uuid ? `Оператор ${uuid.slice(0, 8)}` : 'Неизвестный оператор'),
    groupName: timingGroupOf(timing, ctx) || null,
    fg: null,
    csat: null,
    kpiEmployee: null,
  };
}

export function computeMpspIndicators({
  day, timings, secondLineTimings = [], kpiSnapshot = null, employeeGroups = [], group = null,
}) {
  const allTimings = Array.isArray(timings) ? timings : [];
  const ctx = buildGroupContext(employeeGroups, kpiSnapshot);
  const requestedGroup = group != null && String(group).trim() !== '' ? String(group).trim() : null;
  const scopeGroup = requestedGroup
    ? (ctx.nameByLower.get(requestedGroup.toLowerCase()) || requestedGroup)
    : null;
  // «1л ЭДО» — агрегат пяти групп 1-й линии ЭДО (и чаты, и KPI); для выбранной
  // группы — только её операторы/сотрудники. Остальные группы реестра
  // (2л ЭДО, EDI и т.д.) остаются в фильтре и считаются каждая по себе.
  const scopedTimings = scopeGroup
    ? allTimings.filter((t) => timingGroupOf(t, ctx) === scopeGroup)
    : allTimings.filter((t) => isEdo1lGroup(timingGroupOf(t, ctx)));
  const dayTimings = scopedTimings.filter((t) => timingDayOf(t) === day);
  const allKpiEmployees = kpiSnapshot && Array.isArray(kpiSnapshot.employees)
    ? kpiSnapshot.employees
    : null;
  // KPI-сотрудники скоупа: для «1л ЭДО» — только пять групп 1-й линии ЭДО;
  // для конкретной группы — её сотрудники (KPI-схема 4893 покрывает 1л ЭДО,
  // для остальных групп сотрудников KPI пока нет). Для привязки таймингов
  // берём всех сотрудников KPI скоупа, а для метаданных KPI-снимка — только
  // тех, у кого есть значения KPI.
  const scopedKpiAll = allKpiEmployees
    ? (scopeGroup
      ? (isEdo1lGroup(scopeGroup)
        ? allKpiEmployees.filter((e) => kpiEmployeeGroupOf(e, ctx) === scopeGroup)
        : [])
      : allKpiEmployees.filter((e) => isEdo1lGroup(kpiEmployeeGroupOf(e, ctx))))
    : [];
  const scopedKpiEmployees = scopedKpiAll.filter(employeeHasKpiData);
  const registryEmployees = registryEmployeesForScope(employeeGroups, scopeGroup);
  const directory = buildScopeEmployeeDirectory(scopedKpiAll, registryEmployees);
  const arrivedIds = arrivedChatIdsForDay(scopedTimings, day);
  const escalatedAll = escalatedChatIdsForDay(secondLineTimings, day);
  const operatorLookup = buildOperatorEmployeeLookup(directory.entries);
  const attribution = buildEscalationAttribution(allTimings, ctx, operatorLookup);
  const resumedAttribution = buildResumedAttribution(allTimings, ctx, operatorLookup);

  // Возобновлённые чаты дня: общий показатель считает уникальные чаты, а в
  // детализации реопен закрепляется за сотрудником, который консультировал
  // клиента перед возобновлением (оператор последнего сегмента до реопена).
  const scopeResumedByChat = new Map();
  const resumedDayTimings = dayTimings
    .map((t, idx) => ({ t, idx, ms: resumedSessionStartMs(t) }))
    .filter(({ t }) => t?.resumed)
    .sort((a, b) => {
      const aMs = a.ms ?? Infinity;
      const bMs = b.ms ?? Infinity;
      if (aMs !== bMs) return aMs < bMs ? -1 : 1;
      return a.idx - b.idx;
    });
  for (const { t } of resumedDayTimings) {
    const chatId = String(t?.id || '');
    if (!chatId || scopeResumedByChat.has(chatId)) continue;
    const attr = resumedAttribution.get(timingLookupKey(t));
    const sourceTiming = attr?.sourceTiming || t;
    scopeResumedByChat.set(chatId, {
      employeeId: attr ? attr.employeeId : employeeIdForOperator(sourceTiming.operatorName, operatorLookup),
      group: attr ? attr.group : timingGroupOf(sourceTiming, ctx),
      sourceTiming,
    });
  }

  // МПСП — метрика чатовой поддержки: в расчёт и детализацию входят только
  // сотрудники, которые в этот день обрабатывали чаты (есть тайминги дня).
  // Чатовые метрики считаются по таймингам оператора, FG/CSAT — из KPI-снимка
  // только у этих активных сотрудников. Работавшие без чатов и сотрудники без
  // чатов в этот день не учитываются.
  const activeByKey = new Map();
  const pseudoByKey = new Map();
  for (const t of dayTimings) {
    let entry = resolveTimingEmployee(t, directory);
    if (!entry) {
      const pseudo = pseudoEmployeeForTiming(t, ctx);
      const pseudoKey = pseudo.id ? `uuid:${pseudo.id}` : `name:${normPerson(pseudo.name)}`;
      entry = pseudoByKey.get(pseudoKey);
      if (!entry) {
        entry = pseudo;
        pseudoByKey.set(pseudoKey, entry);
      }
    }
    const key = employeeKeyOf(entry);
    if (!activeByKey.has(key)) activeByKey.set(key, { entry, timings: [] });
    activeByKey.get(key).timings.push(t);
  }
  const allEmployeeRows = [...activeByKey.values()].map(({ entry, timings: empTimings }) => {
    const eid = employeeKeyOf(entry);
    const emp = entry.kpiEmployee || entry;
    const metrics = {};
    for (const def of MPSP_INDICATOR_DEFS) {
      if (def.scoring === 'share' && def.field) {
        const s = calcTimingShare(empTimings, def.field, def.target);
        metrics[def.key] = { count: s.count, met: s.met };
      }
    }
    const empArrived = arrivedChatIdsForDay(empTimings, day);
    const empResumedChats = [];
    for (const info of scopeResumedByChat.values()) {
      if (info.employeeId === eid && info.sourceTiming) empResumedChats.push(info.sourceTiming);
    }
    metrics.resumed = { count: empArrived.size, met: empResumedChats.length };
    metrics.escalation = {
      count: empArrived.size,
      met: [...escalatedAll].filter((id) => attribution.get(id)?.employeeId === eid).length,
    };
    const problemChats = buildEmployeeProblemChats(empTimings, {
      day, escalatedAll, attribution, employeeId: eid, resumedChats: empResumedChats,
    });
    return {
      id: emp.id ?? entry.id ?? null,
      name: emp.name || entry.name,
      groupName: emp.groupName || entry.groupName || null,
      fg: numericOrNull(emp.fg),
      csat: numericOrNull(emp.csat),
      chat: {
        dayTimings: empTimings.length,
        metrics,
        problemChats,
      },
    };
  }).sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru'));
  const employees = allEmployeeRows;
  const activeKpiEmployees = [...activeByKey.values()]
    .map(({ entry }) => entry.kpiEmployee)
    .filter((emp) => emp && employeeHasKpiData(emp));
  const kpiEmployees = scopedKpiEmployees;
  const kpiStats = allKpiEmployees ? summarizeKpiEmployees(activeKpiEmployees) : null;
  const escalationMet = scopeGroup
    ? [...escalatedAll].filter((id) => attribution.get(id)?.group === scopeGroup).length
    : [...escalatedAll].filter((id) => isEdo1lGroup(attribution.get(id)?.group)).length;

  const indicators = MPSP_INDICATOR_DEFS.map((def) => {
    if (def.scoring === 'share' && def.field) {
      const stats = calcTimingShare(dayTimings, def.field, def.target);
      return buildShareIndicator(def, stats, ({ count, met }) => (
        `${met} из ${count} ${def.unit || 'замеров'}`
      ));
    }

    if (def.key === 'resumed') {
      const resumedIds = new Set(
        dayTimings.filter((t) => t.resumed).map((t) => String(t.id)).filter(Boolean),
      );
      return {
        ...buildTargetRatioIndicator(def, { count: arrivedIds.size, met: resumedIds.size }),
        resumedChats: resumedIds.size,
        arrivedChats: arrivedIds.size,
      };
    }

    if (def.key === 'escalation') {
      return {
        ...buildTargetRatioIndicator(def, { count: arrivedIds.size, met: escalationMet }),
        escalatedChats: escalationMet,
        arrivedChats: arrivedIds.size,
      };
    }

    const key = def.key; // fg | csat
    const stats = kpiStats ? kpiStats[key] : null;
    if (key === 'fg') return buildFgIndicator(def, stats);
    const pseudo = {
      count: stats?.count || 0,
      met: stats?.met || 0,
      // Долю считаем из нерокруглённых count/met, чтобы не накапливать
      // погрешность округления в earnedExact.
      share: stats && stats.count > 0 ? stats.met / stats.count : null,
    };
    return buildShareIndicator(def, pseudo, ({ count, met }) => {
      if (!count) return 'нет сотрудников с оценкой в KPI';
      return `${met} из ${count} сотрудников`;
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
    kpiEmployees,
    activeKpiEmployees,
    employees,
    arrivedChats: arrivedIds.size,
    group: scopeGroup,
    groupContext: ctx,
  };
}

/* ------------------------------------------------------------------ */
/*  Снимки закрытых дней                                                */
/* ------------------------------------------------------------------ */

function kpiMetaFromSnapshot(kpiSnapshot, employees = null, rootGroup = null, statsEmployees = null) {
  if (!kpiSnapshot || !Array.isArray(kpiSnapshot.employees)) return null;
  const list = Array.isArray(employees) ? employees : kpiSnapshot.employees;
  const statsList = Array.isArray(statsEmployees) ? statsEmployees : list;
  return {
    schemaVersion: kpiSnapshot.schemaVersion || null,
    fetchedAt: kpiSnapshot.fetchedAt || null,
    period: kpiSnapshot.period || null,
    sourceUrl: kpiSnapshot.sourceUrl || KPI_PAGE_URL,
    schemeId: kpiSnapshot.schemeId || 4893,
    rootId: kpiSnapshot.rootId || null,
    rootGroup: rootGroup || null,
    groups: Array.isArray(kpiSnapshot.groups) ? kpiSnapshot.groups : null,
    stats: summarizeKpiEmployees(statsList),
    employees: list.map((e) => ({
      id: e.id,
      name: e.name,
      groupName: e.groupName || null,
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
      ...(Array.isArray(e.fgAudits) ? {
        fgAudits: e.fgAudits.map((a) => ({
          kind: a.kind || 'chat',
          date: a.date || null,
          score: a.score ?? null,
          docId: a.docId || null,
          docNumber: a.docNumber || null,
          uuid: a.uuid || null,
          regulation: a.regulation || null,
          auditUrl: a.auditUrl || null,
          chatUrl: a.chatUrl || null,
          recordingUrl: a.recordingUrl || null,
          requestUrl: a.requestUrl || null,
          sumScore: a.sumScore ?? null,
          auditType: a.auditType || null,
        })),
      } : {}),
      ...(Array.isArray(e.csatLowRatings) ? {
        csatLowRatings: e.csatLowRatings.map((r) => ({
          rating: Number(r.rating) || null,
          date: r.date || null,
          count: Number(r.count) || 0,
          ...(Array.isArray(r.chats) && r.chats.length ? {
            chats: r.chats.map((chat) => ({
              uuid: chat.uuid || null,
              url: chat.url || null,
              type: chat.type || null,
              comment: chat.comment || null,
              answer: chat.answer || null,
            })),
          } : {}),
        })),
      } : {}),
      ...(e.csatRatingCounts && typeof e.csatRatingCounts === 'object' ? {
        csatRatingCounts: { ...e.csatRatingCounts },
      } : {}),
    })),
  };
}

/** Результат расчёта для одной группы реестра в форме, пригодной для UI. */
function buildGroupResult(groupName, result, kpiSnapshot) {
  return {
    name: groupName,
    total: result.total,
    maxTotal: 100,
    indicators: result.indicators,
    chat: {
      dayTimings: result.dayTimings,
    },
    employees: result.employees || [],
    kpi: kpiSnapshot
      ? kpiMetaFromSnapshot(
        kpiSnapshot,
        result.kpiEmployees,
        result.groupContext.rootGroup,
        result.activeKpiEmployees,
      )
      : null,
    hasData: result.dayTimings > 0,
    employeeCount: result.employees?.length || 0,
  };
}

// Группы 2-й линии для фильтра «Сводки»: считаются по таймингам 2-й ступени
// (2л ЭДО и БП / 2л ЭДО Ир), а не по основной линии 1л ЭДО. KPI-схема 4893
// покрывает только 1л ЭДО, поэтому FG/CSAT для этих групп пока без данных.
const MPSP_SECOND_LINE_SCOPES = [
  {
    name: 'ЭДО и БП',
    deptAliases: ['ЭДО и БП'],
    employeeDepts: ['ЭДО и БП'],
    lineKey: null,
  },
  {
    name: 'Интеграционные решения',
    deptAliases: ['Интеграционные решения ЮЗДО'],
    employeeDepts: ['Интеграционные решения ЮЗДО', '2ая линия ЭДО'],
    lineKey: null,
  },
  {
    name: '2л ЭДО и БП',
    deptAliases: ['ЭДО и БП', 'Интеграционные решения ЮЗДО', '2ая линия ЭДО'],
    employeeDepts: null,
    lineKey: 'channel,2834849',
  },
];

function buildSecondLineScopeGroups({ day, secondLineTimings = [], employeeGroups = [] }) {
  const allEmployees = [];
  const seen = new Set();
  for (const g of employeeGroups || []) {
    const groupName = String(g?.name || '').trim();
    for (const emp of g?.employees || []) {
      if (!emp?.name) continue;
      const key = emp.id != null ? `id:${emp.id}` : `name:${emp.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      allEmployees.push({
        id: emp.id,
        name: emp.name,
        dept: String(emp.dept || '').trim(),
        groupName: emp.groupName || groupName,
      });
    }
  }
  const result = {};
  for (const def of MPSP_SECOND_LINE_SCOPES) {
    const employees = allEmployees
      .filter((emp) => emp.groupName === '2ая линия ЭДО')
      .filter((emp) => !def.employeeDepts || def.employeeDepts.includes(emp.dept))
      .map(({ id, name, dept }) => ({ id, name, dept }));
    const group = {
      id: `scope:${def.name}`,
      name: def.name,
      deptAliases: def.deptAliases,
      employees,
    };
    const scopedTimings = (secondLineTimings || []).filter((t) => (
      !def.lineKey || !t?.lineKey || t.lineKey === def.lineKey
    ));
    const groupResult = computeMpspIndicators({
      day,
      timings: scopedTimings,
      secondLineTimings: scopedTimings,
      kpiSnapshot: null,
      employeeGroups: [group],
      group: def.name,
    });
    result[def.name] = buildGroupResult(def.name, groupResult, null);
  }
  return result;
}

/** Создаёт полный снимок МПСП за закрытый день (без записи на диск). */
export function buildMpspSnapshot({
  day, lineKey, lineName, timings, secondLineTimings = [], kpiSnapshot, employeeGroups = [],
  fixedAt = new Date().toISOString(), kpiRequired = true,
}) {
  const result = computeMpspIndicators({
    day, timings, secondLineTimings, kpiSnapshot, employeeGroups,
  });
  const fixedDay = mskDayOfMs(parseMs(fixedAt) ?? Date.now());
  const expectedNextDay = addIsoDays(day, 1);
  const backfilled = Boolean(fixedDay && expectedNextDay && fixedDay > expectedNextDay);

  const groups = {};
  for (const groupName of result.groupContext.groupNames) {
    const groupResult = computeMpspIndicators({
      day, timings, secondLineTimings, kpiSnapshot, employeeGroups, group: groupName,
    });
    groups[groupName] = buildGroupResult(groupName, groupResult, kpiSnapshot);
  }
  Object.assign(
    groups,
    buildSecondLineScopeGroups({ day, secondLineTimings, employeeGroups }),
  );

  return {
    schemaVersion: MPSP_SCHEMA_VERSION,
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
      arrivedChats: result.arrivedChats,
    },
    coverage: computeDayCoverage(timings, day),
    kpi: kpiMetaFromSnapshot(
      kpiSnapshot,
      result.kpiEmployees,
      result.groupContext.rootGroup,
      result.activeKpiEmployees,
    ),
    employees: result.employees || [],
    hasData: result.dayTimings > 0,
    groups,
    ...(kpiRequired && !kpiSnapshot ? { kpiMissing: true } : {}),
  };
}

/** Читает все сохранённые снимки МПСП из data/history/mpsp. */
export function loadMpspSnapshots() {
  const map = new Map();
  if (!fs.existsSync(MPSP_HISTORY_DIR)) return map;
  for (const name of fs.readdirSync(MPSP_HISTORY_DIR).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort()) {
    const snap = readJsonFile(path.join(MPSP_HISTORY_DIR, name), null);
    if (!snap || !snap.day || !Array.isArray(snap.indicators)) continue;
    // Снимки старых версий (другие веса, без групп) не используем — они будут
    // пересозданы из истории при ближайшей сборке датасета.
    if (Number(snap.schemaVersion) < MPSP_SCHEMA_VERSION) continue;
    if (!snap.groups || typeof snap.groups !== 'object') continue;
    map.set(snap.day, snap);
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
  lineKey, lineName, timings, secondLineTimings = [], todayDay, kpiSnapshot = loadKpiLatest(),
  employeeGroups = [], warnings = [], now = new Date(),
}) {
  const existing = loadMpspSnapshots();
  // Показатели зафиксированных снимков не перезаписываем, но эвристику
  // покрытия дня для календаря пересчитываем по актуальным таймингам.
  for (const [day, snap] of existing) {
    const nextCoverage = computeDayCoverage(timings, day);
    if (nextCoverage.status === 'none') continue;
    if (
      snap.coverage?.status !== nextCoverage.status
      || snap.coverage?.hours !== nextCoverage.hours
      || snap.coverage?.nightHours !== nextCoverage.nightHours
      || snap.coverage?.dayHours !== nextCoverage.dayHours
    ) {
      const updated = { ...snap, coverage: nextCoverage };
      saveMpspSnapshot(updated);
      existing.set(day, updated);
    }
  }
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
    // покрывает закрытый день — берём снимок, сохранённый в сам закрытый день
    // (или месячный снимок этого месяца), чтобы пересчёт исторических дней
    // использовал KPI того же месяца, а не более поздний снимок.
    let snapKpi = null;
    const dayKpi = loadKpiSnapshotForDay(day);
    if (dayKpi && Array.isArray(dayKpi.employees) && kpiCoversDay(dayKpi, day)) {
      snapKpi = dayKpi;
    } else if (kpiSnapshot && Array.isArray(kpiSnapshot.employees) && kpiCoversDay(kpiSnapshot, day)) {
      snapKpi = kpiSnapshot;
    }
    if (!snapKpi) {
      skipped.push(day);
      continue;
    }
    const snap = buildMpspSnapshot({
      day,
      lineKey,
      lineName,
      timings,
      secondLineTimings,
      kpiSnapshot: snapKpi,
      employeeGroups,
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
  timings, secondLineTimings = [], lineKey, lineName, todayDay, kpiSnapshot = loadKpiLatest(),
  employeeGroups = [], warnings = [], now = new Date(),
}) {
  const { snapshots, added, skipped } = ensureMpspSnapshots({
    lineKey, lineName, timings, secondLineTimings, todayDay, kpiSnapshot, employeeGroups,
    warnings, now,
  });
  const days = {};
  for (const day of [...snapshots.keys()].sort()) days[day] = snapshots.get(day);
  const latestDay = Object.keys(days).length ? Object.keys(days).sort().at(-1) : null;
  const rootGroup = buildGroupContext(employeeGroups, kpiSnapshot).rootGroup;
  return {
    latestDay,
    days,
    kpi: kpiMetaFromSnapshot(kpiSnapshot, null, rootGroup),
    sourceUrl: KPI_PAGE_URL,
    edo1lGroups: MPSP_EDO_1L_GROUPS,
    addedDays: added,
    skippedDays: skipped,
  };
}
