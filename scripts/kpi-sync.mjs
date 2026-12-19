#!/usr/bin/env node
/**
 * Синхронизация KPI-показателей FG и CSAT из раздела Saby
 * «KPI → По сотрудникам» (схема 4893) по всем пяти группам 1-й линии ЭДО.
 *
 * Страница https://online.saby.ru/page/kpi-employees?scheme=4893
 * отдаёт серверный HTML с таблицей сотрудников. Колонки находятся по их
 * свойствам в шапке:
 *   7658 — «Результат аудита» (FG);
 *   8751 — «Оценка клиента по 1 линии» (CSAT).
 *
 * Страница показывает сотрудников той группы, которая выбрана корнем KPI
 * (параметр пользователя KPIRootHistoryId_4893). Поэтому для каждой из пяти
 * групп 1л ЭДО корень временно переключается через Saby Parameter API,
 * запрашивается страница группы, а исходный корень восстанавливается в finally.
 *
 * FG считается с частичным зачётом: цель «не менее 90» (90 включительно) —
 * 100%; 80 <= FG < 90 — 50%; FG < 80 — 0%. CSAT — цель ≥ 4,5 (включая 4,5).
 *
 * Дополнительно для проблемных сотрудников (FG < 90, CSAT < 4,5) через
 * KPIAgg.Detail загружаются:
 *   - проблемные аудиты FG (балл < 90): дата, номер, балл, ссылка на аудит
 *     (https://online.saby.ru/doc/<uuid>) и ссылка на чат из «Дополнительных
 *     полей» карточки аудита;
 *   - низкие оценки CSAT (1–4) по дням, количество негативов и ссылки на
 *     конкретные чаты с этими оценками (Consultation.ByChannelsList — тот же
 *     список чатов, который открывает отчёт «Оценки консультаций» Saby).
 *
 * Результат сохраняется в data/kpi/latest.json и в дневную историю
 * data/history/kpi/<YYYY-MM-DD>.json (дата по МСК). Cookies не логируются.
 *
 * Запуск вручную: npm run kpi:sync (затем пересобирает dataset.json).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DATA_DIR, HISTORY_DIR, ROOT, readJsonFile, writeJsonFile,
} from './history.mjs';
import { loadSabyCookies } from './saby-client.mjs';
import { mskStamp } from './shifts.mjs';

export const KPI_PAGE_URL = 'https://online.saby.ru/page/kpi-employees?scheme=4893';
export const KPI_SCHEME_ID = 4893;
// Версия схемы снимка KPI: 3 — ссылки на чаты с оценками 1–4 (csatLowRatings[].chats).
export const KPI_SCHEMA_VERSION = 3;
export const KPI_FG_PROP = '7658';
export const KPI_CSAT_PROP = '8751';
export const KPI_FG_CHATS_FACT_PROP = '11738';
export const KPI_FG_CALLS_FACT_PROP = '7617';
export const KPI_CSAT_RATING_PROPS = [
  { prop: '9369', rating: 1 },
  { prop: '9370', rating: 2 },
  { prop: '9371', rating: 3 },
  { prop: '9372', rating: 4 },
  { prop: '9373', rating: 5 },
];
export const KPI_CSAT_NEG_PROP = '14265';

export const KPI_FG_THRESHOLD = 90;
export const KPI_FG_PARTIAL_MIN = 80;
export const KPI_FG_PARTIAL_CREDIT = 0.5;
export const KPI_CSAT_THRESHOLD = 4.5;

export const KPI_ROOT_PARAM = 'KPIRootHistoryId_4893';
const SABY_SERVICE_VERSION = '26.6213-98.2';
const SABY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
export const KPI_AUDIT_DOC_URL_PREFIX = 'https://online.saby.ru/doc/';
export const KPI_CHAT_URL_PREFIX = 'https://online.saby.ru/consultations/';
// Каналы 1-й линии ЭДО, по которым отчёт «Оценки консультаций» ищет чаты
// сотрудника (executor_parent_list в Consultation.ByChannelsList).
export const KPI_CHAT_LIST_CHANNELS = ['channel,334073'];
const SABY_CONTACT_CENTER_SERVICE = `https://online.saby.ru/contact-center/service/?x_version=${SABY_SERVICE_VERSION}`;

/**
 * Пять групп 1-й линии ЭДО в KPI-схеме 4893 (id корня KPI → имя группы
 * в реестре сотрудников). Остальные подразделения в расчёт «1л ЭДО» не входят.
 */
export const KPI_EDO_1L_GROUPS = [
  { id: '61108037', name: 'Группа Бачурина' },
  { id: '62214386', name: 'Группа Старухина' },
  { id: '109742201', name: 'Группа Короткевич' },
  { id: '109742176', name: 'Группа Ситниковой' },
  { id: '109742208', name: 'Группа Колесова' },
];
export const KPI_EDO_1L_GROUP_NAMES = KPI_EDO_1L_GROUPS.map((g) => g.name);

/**
 * Колонки KPI-схемы 4893 (по data-property в шапке таблицы Saby).
 * FG и CSAT — ключевые показатели МПСП; остальные сохраняются в снимке
 * как дополнительные KPI-показатели сотрудника и показываются в его карточке.
 */
export const KPI_COLUMNS = [
  { prop: '14692', key: 'norm', label: 'Выполнение нормы 1 линии', unit: '%' },
  { prop: '4797', key: 'bonusOver', label: 'Премия за перевыполнение', unit: '₽' },
  { prop: '2666', key: 'lineTime', label: 'Время работы в линии', unit: '%' },
  { prop: '5580', key: 'longCalls', label: 'Длительные звонки на 1 линии', unit: '%' },
  { prop: '17316', key: 'chats20', label: 'Чаты не дольше 20 минут с момента взятия', unit: '%' },
  { prop: '16374', key: 'overdueChats', label: 'Просроченные чаты по 1 линии', unit: '%' },
  { prop: '4798', key: 'aboveNorm', label: 'Закрытых обращений сверх нормы 1 линии', unit: 'шт.' },
  { prop: '16344', key: 'transferred2l', label: 'Передано обращений на 2 линию', unit: '%' },
  { prop: '7658', key: 'fg', label: 'Результат аудита (FG)', unit: '' },
  { prop: '8751', key: 'csat', label: 'Оценка клиента по 1 линии (CSAT)', unit: '' },
  { prop: '14910', key: 'missedCalls', label: 'Количество пропущенных звонков', unit: '' },
  { prop: '2006', key: 'bonusOrders', label: 'Бонус за работу по нарядам', unit: '₽' },
  { prop: '16513', key: 'normShare', label: 'Доля сотрудников с выполненной нормой 1 линии', unit: '%' },
];
const KPI_COLUMN_BY_PROP = new Map(KPI_COLUMNS.map((c) => [c.prop, c]));

const KPI_GROUP_ID_BY_NAME = new Map(KPI_EDO_1L_GROUPS.map((g) => [g.name.toLowerCase(), g.id]));

export const KPI_DIR = path.join(DATA_DIR, 'kpi');
export const KPI_LATEST_FILE = path.join(KPI_DIR, 'latest.json');
export const KPI_HISTORY_DIR = path.join(HISTORY_DIR, 'kpi');
export const KPI_MONTH_HISTORY_DIR = path.join(KPI_HISTORY_DIR, 'months');
export const KPI_SYNC_STATE_FILE = path.join(DATA_DIR, 'kpi-sync-state.json');
const KPI_ROOT_LOCK_FILE = path.join(DATA_DIR, '.kpi-root.lock');

const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function log(message) {
  console.log(`[kpi] ${message}`);
}

function errorText(err) {
  return String(err?.message || err || 'неизвестная ошибка').replace(/\s+/g, ' ').slice(0, 300);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#x2F;/g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#x2F;/g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function numericValue(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/* ------------------------------------------------------------------ */
/*  FG / CSAT: пороги и частичный зачёт                                 */
/* ------------------------------------------------------------------ */

/**
 * Коэффициент достижения цели FG: «не менее 90» (90 включительно) → 1;
 * 80 <= FG < 90 → 0,5; FG < 80 → 0. Нет оценки → null.
 */
export function fgAchievement(value) {
  const n = numericValue(value);
  if (n == null) return null;
  if (n >= KPI_FG_THRESHOLD) return 1;
  if (n >= KPI_FG_PARTIAL_MIN) return KPI_FG_PARTIAL_CREDIT;
  return 0;
}

/** Статус FG сотрудника: met (>= 90), partial (80–90), below (< 80) или null. */
export function fgStatus(value) {
  const a = fgAchievement(value);
  if (a == null) return null;
  if (a >= 1) return 'met';
  return a > 0 ? 'partial' : 'below';
}

export function isFgMet(value) {
  return fgAchievement(value) === 1;
}

export function isFgProblem(value) {
  const n = numericValue(value);
  return n != null && n < KPI_FG_THRESHOLD;
}

export function csatAchievement(value) {
  const n = numericValue(value);
  if (n == null) return null;
  return n >= KPI_CSAT_THRESHOLD ? 1 : 0;
}

export function isCsatMet(value) {
  const n = numericValue(value);
  return n != null && n >= KPI_CSAT_THRESHOLD;
}

export function isCsatProblem(value) {
  const n = numericValue(value);
  return n != null && n < KPI_CSAT_THRESHOLD;
}

/** Есть ли у сотрудника хоть одно числовое значение KPI (FG, CSAT или доп. показатель). */
export function employeeHasKpiData(employee) {
  if (!employee) return false;
  if (numericValue(employee.fg) != null || numericValue(employee.csat) != null) return true;
  const indicators = Array.isArray(employee.indicators) ? employee.indicators : [];
  return indicators.some((ind) => numericValue(ind?.value) != null);
}

/* ------------------------------------------------------------------ */
/*  Разбор HTML KPI-страницы                                            */
/* ------------------------------------------------------------------ */

/** Числовое значение из ячейки KPI (пустая ячейка → null). */
function parseCellNumber(cellHtml) {
  const text = stripHtml(cellHtml).replace(/\u00a0/g, ' ').trim();
  if (!text) return null;
  // «3 480 .00» / «25.12 %» → «3480.00» / «25.12%»
  const compact = text
    .replace(/(\d)\s+(?=[.,]\d)/g, '$1')
    .replace(/\s+/g, '');
  const m = /-?\d+(?:[.,]\d+)?/.exec(compact);
  if (!m) return null;
  const n = Number(m[0].replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/** Имя сотрудника из ячейки персоны (title у span ФИО). */
function parsePersonName(nameCellHtml) {
  const tag = /<span\b[^>]*data-qa="person-Information__fio"[^>]*>/i.exec(nameCellHtml || '');
  if (!tag) return '';
  const title = /\btitle="([^"]*)"/i.exec(tag[0]);
  if (title) return decodeEntities(title[1]);
  const after = nameCellHtml.slice(tag.index + tag[0].length);
  return stripHtml(after.split(/<\/span>/i)[0] || '');
}

/** Корневое подразделение KPI-схемы (root в состоянии страницы). */
function parseRootFromHtml(html) {
  const m = /"root":"(\d+)"/.exec(String(html || ''));
  return m ? m[1] : null;
}

/** Название группы в «хлебных крошках» страницы («Группа Старухина»). */
function parseBreadcrumbGroup(html) {
  const m = /controls-Back__caption[^>]*>([^<]+)</i.exec(String(html || ''));
  return m ? stripHtml(m[1]) : null;
}

function parsePeriodFromHtml(html) {
  const fallbackMonth = mskStamp().day.slice(0, 7);
  const fallback = {
    dateStart: `${fallbackMonth}-01`,
    dateEnd: mskStamp().day,
  };
  const anchor = html.indexOf('"writeRights":{"indicators"');
  if (anchor < 0) return fallback;
  const seg = html.slice(anchor, anchor + 2500);
  const dates = [...seg.matchAll(/ISO:(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]);
  if (dates.length >= 2) return { dateStart: dates[0], dateEnd: dates[1] };
  return fallback;
}

/**
 * Разбирает HTML страницы KPI и возвращает сотрудников с FG и CSAT.
 * Бросает ошибку, если таблица/колонки не найдены — вызывающий код сохраняет
 * предыдущий снимок и не портит расчёт МПСП.
 */
export function parseKpiEmployeesHtml(html, { allowEmpty = false } = {}) {
  const text = String(html || '');
  if (!text) throw new Error('Пустой ответ KPI-страницы');

  const itemsIdx = text.indexOf('data-qa="items-container"');
  if (itemsIdx < 0) {
    throw new Error('На KPI-странице не найдена таблица сотрудников (возможно, истекла сессия Saby)');
  }

  // Порядок колонок в шапке таблицы (data-property у кнопок сортировки).
  const headerStart = Math.max(0, text.lastIndexOf('data-qa="header"', itemsIdx));
  const headerArea = text.slice(headerStart, itemsIdx);
  const rawColumns = [];
  for (const m of headerArea.matchAll(/data-property="(\d+)"/g)) {
    if (!rawColumns.some((c) => c.prop === m[1])) rawColumns.push({ prop: m[1], index: m.index });
  }
  const columnDefs = rawColumns.map((col, i) => {
    const known = KPI_COLUMN_BY_PROP.get(col.prop);
    if (known) return known;
    const seg = headerArea.slice(col.index, i + 1 < rawColumns.length ? rawColumns[i + 1].index : headerArea.length);
    const title = decodeEntities(/\btitle="([^"]*)"/.exec(seg)?.[1] || '');
    return {
      prop: col.prop,
      key: `kpi${col.prop}`,
      label: title.split(' / ')[0].trim() || `Показатель ${col.prop}`,
      unit: '',
    };
  });
  const fgIndex = columnDefs.findIndex((c) => c.prop === KPI_FG_PROP);
  const csatIndex = columnDefs.findIndex((c) => c.prop === KPI_CSAT_PROP);
  if (fgIndex < 0 || csatIndex < 0) {
    throw new Error('В KPI-таблице не найдены колонки FG (7658) и/или CSAT (8751)');
  }

  const endSearch = text.indexOf('data-qa="loading-trigger-bottom"', itemsIdx);
  const area = text.slice(itemsIdx, endSearch > itemsIdx ? endSearch : Math.min(text.length, itemsIdx + 1_500_000));
  const parts = area.split(/(?=<div tabindex="0" class="[^"]*controls-ListView__itemV[^"]*" item-key=")/);
  const byPerson = new Map();
  const groupRows = [];
  let employeeRows = 0;

  for (const part of parts.slice(1)) {
    const key = /item-key="([^"]+)"/.exec(part)?.[1];
    if (!key) continue;
    const parent = /item-parent-key="([^"]+)"/.exec(part)?.[1] || '';
    const cells = part.split(/(?=<div class="controls-GridReact__cell [^"]*" data-qa="cell">)/);
    const cellHtml = cells.slice(1);
    if (cellHtml.length < 3) continue;

    // cellHtml[0] — чекбокс, cellHtml[1] — имя/группа, далее колонки как в шапке.
    const nameCell = cellHtml[1] || '';
    const hasPerson = /data-qa="person-Information__fio"/i.test(nameCell);
    const isEmployee = key.includes(',') && hasPerson;

    // Значения всех колонок строки: ключ показателя → число (пустые пропускаем).
    const rowValues = new Map();
    for (let ci = 0; ci < columnDefs.length; ci += 1) {
      const val = parseCellNumber(cellHtml[ci + 2] || '');
      if (val != null) rowValues.set(columnDefs[ci].key, val);
    }
    const fg = rowValues.has('fg') ? rowValues.get('fg') : null;
    const csat = rowValues.has('csat') ? rowValues.get('csat') : null;

    if (!isEmployee) {
      const groupNameMatch = /kpi-statistics-departmentName[^>]*>([\s\S]*?)<\/div>/i.exec(nameCell);
      groupRows.push({
        id: key,
        parent,
        name: groupNameMatch ? stripHtml(groupNameMatch[1]) : stripHtml(nameCell),
        fg,
        csat,
      });
      continue;
    }

    employeeRows += 1;
    const name = parsePersonName(nameCell) || stripHtml(nameCell);
    const personId = key.split(',')[0];
    let entry = byPerson.get(personId);
    if (!entry) {
      entry = { id: personId, name, valueMap: new Map(), memberships: [] };
      byPerson.set(personId, entry);
    }
    if (!entry.name && name) entry.name = name;
    for (const [valueKey, value] of rowValues.entries()) {
      if (!entry.valueMap.has(valueKey)) entry.valueMap.set(valueKey, []);
      entry.valueMap.get(valueKey).push(value);
    }
    entry.memberships.push({
      key,
      parent,
      ...(fg != null ? { fg } : {}),
      ...(csat != null ? { csat } : {}),
    });
  }

  if (!employeeRows && !allowEmpty) {
    throw new Error('В KPI-таблице не найдено строк сотрудников');
  }

  const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
  const employees = [...byPerson.values()]
    .map((p) => {
      const fg = avg(p.valueMap.get('fg') || []);
      const csat = avg(p.valueMap.get('csat') || []);
      // Дополнительные KPI-показатели строки (всё, кроме FG и CSAT, которые
      // вынесены в ключевые поля и участвуют в расчёте МПСП).
      const indicators = [];
      for (const def of columnDefs) {
        if (def.key === 'fg' || def.key === 'csat') continue;
        const values = p.valueMap.get(def.key) || [];
        if (!values.length) continue;
        indicators.push({
          key: def.key,
          label: def.label,
          value: round2(avg(values)),
          unit: def.unit || '',
        });
      }
      return {
        id: p.id,
        name: p.name,
        fg: fg != null ? round2(fg) : null,
        csat: csat != null ? round2(csat) : null,
        indicators,
        memberships: p.memberships,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'ru'));

  return {
    period: parsePeriodFromHtml(text),
    rootId: parseRootFromHtml(text),
    breadcrumb: parseBreadcrumbGroup(text),
    employees,
    meta: {
      groupRows: groupRows.length,
      employeeRows,
      uniqueEmployees: employees.length,
      columns: columnDefs.length,
    },
  };
}

/**
 * Сводка FG/CSAT по сотрудникам. FG — с частичным зачётом: >= 90 → 100%,
 * 80–90 → 50%, < 80 → 0%. CSAT — доля сотрудников с оценкой ≥ 4,5.
 */
export function summarizeKpiEmployees(employees) {
  const list = Array.isArray(employees) ? employees : [];
  const fgRows = list
    .map((e) => numericValue(e?.fg))
    .filter((v) => v != null)
    .map((value) => ({ value, achievement: fgAchievement(value) }));
  const csatValues = list
    .map((e) => numericValue(e?.csat))
    .filter((v) => v != null);

  const fgMet = fgRows.filter((r) => r.achievement >= 1).length;
  const fgPartial = fgRows.filter((r) => r.achievement > 0 && r.achievement < 1).length;
  const fgBelow = fgRows.length - fgMet - fgPartial;
  const fgAchieved = fgRows.reduce((sum, r) => sum + r.achievement, 0);
  const csatMet = csatValues.filter((v) => v >= KPI_CSAT_THRESHOLD).length;

  return {
    total: list.length,
    fg: {
      count: fgRows.length,
      met: fgMet,
      partial: fgPartial,
      below: fgBelow,
      achieved: round2(fgAchieved),
      share: fgRows.length ? round2((fgMet / fgRows.length) * 100) : null,
      achievementShare: fgRows.length ? round2((fgAchieved / fgRows.length) * 100) : null,
      threshold: KPI_FG_THRESHOLD,
      partialMin: KPI_FG_PARTIAL_MIN,
      partialCredit: KPI_FG_PARTIAL_CREDIT,
    },
    csat: {
      count: csatValues.length,
      met: csatMet,
      below: csatValues.length - csatMet,
      share: csatValues.length ? round2((csatMet / csatValues.length) * 100) : null,
      threshold: KPI_CSAT_THRESHOLD,
    },
  };
}

/* ------------------------------------------------------------------ */
/*  Saby RPC: Parameter API (переключение корня) и KPIAgg.Detail        */
/* ------------------------------------------------------------------ */

function sabyHeaders(cookieHeader, method, { timeout = 30000 } = {}) {
  const asciiMethod = /^[\x20-\x7e]+$/.test(String(method || ''));
  return {
    accept: 'application/json, text/javascript, */*; q=0.01',
    'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
    'content-type': 'application/json; charset=UTF-8',
    origin: 'https://online.saby.ru',
    referer: 'https://online.saby.ru/page/kpi-employees?scheme=4893',
    'user-agent': SABY_UA,
    ...(cookieHeader ? { cookie: cookieHeader } : {}),
    'x-adaptive': 'false',
    'x-requested-with': 'XMLHttpRequest',
    'x-saby-appid': 'd7b1d6a5-e59d-4b03-b823-726fbdc35d09',
    'x-saby-appversion': '26.6213',
    'x-saby-cfgid': '2725babf-70e1-4f04-8e78-1b4272de7b21',
    // Кириллические имена методов нельзя передать в HTTP-заголовке — Saby
    // принимает их и без x-calledmethod (как это делает браузерный RPC).
    ...(asciiMethod
      ? {
          'x-calledmethod': method,
          'x-originalmethodname': Buffer.from(method).toString('base64'),
        }
      : {}),
    'x-timeout': String(timeout),
  };
}

async function sabyJsonRpc(cookieHeader, { url, method, params, timeout = 60000 }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: sabyHeaders(cookieHeader, method),
    body: JSON.stringify({ jsonrpc: '2.0', protocol: 7, method, params, id: 1 }),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${method}: не JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (json.error) {
    throw new Error(`${method}: ${json.error.details || json.error.message || JSON.stringify(json.error).slice(0, 200)}`);
  }
  return json.result;
}

function parameterCall(cookieHeader, method, params) {
  return sabyJsonRpc(cookieHeader, {
    url: `https://online.saby.ru/parameters/service/?x_version=${SABY_SERVICE_VERSION}`,
    method,
    params,
    timeout: 30000,
  });
}

async function getKpiRootValue(cookieHeader) {
  const result = await parameterCall(cookieHeader, 'ParameterExt.GetByScope', {
    ScopeType: 1,
    AccessTime: null,
    Keys: [KPI_ROOT_PARAM],
  });
  const rows = Array.isArray(result?.d) ? result.d : [];
  const row = rows.find((r) => Array.isArray(r) && r[0] === KPI_ROOT_PARAM) || rows[0];
  return row && row[1] != null ? String(row[1]) : null;
}

async function setKpiRootValue(cookieHeader, rawValue) {
  await parameterCall(cookieHeader, 'ParameterExt.MultiSet', {
    Parameters: {
      d: [[KPI_ROOT_PARAM, 1, rawValue]],
      s: [
        { t: 'Строка', n: 'Key' },
        { t: 'Число целое', n: 'ScopeType' },
        { t: 'Строка', n: 'Value' },
      ],
      _type: 'recordset',
      f: 0,
    },
  });
}

function parseRootParam(rawValue) {
  if (rawValue == null) return null;
  try {
    const parsed = JSON.parse(rawValue);
    return parsed != null ? String(parsed) : null;
  } catch {
    return String(rawValue).replace(/^"|"$/g, '') || null;
  }
}

/** Блокировка переключения корня KPI между процессами (на время обхода групп). */
async function acquireRootLock({ waitMs = 120000, staleMs = 5 * 60 * 1000 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(KPI_ROOT_LOCK_FILE, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try { fs.unlinkSync(KPI_ROOT_LOCK_FILE); } catch { /* ignore */ }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(KPI_ROOT_LOCK_FILE);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(KPI_ROOT_LOCK_FILE);
          continue;
        }
      } catch { /* lock исчез — пробуем снова */ }
      if (Date.now() - started > waitMs) {
        throw new Error('Синхронизация KPI уже выполняется другим процессом (не удалось взять блокировку переключения корня)');
      }
      await sleep(1000);
    }
  }
}

async function fetchKpiPageHtml(url, cookieHeader) {
  const res = await fetch(url, {
    headers: {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
      'user-agent': SABY_UA,
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`KPI-страница Saby вернула HTTP ${res.status}`);
  return res.text();
}

function kpiMonthParam(now = new Date()) {
  const day = mskStamp(now).day; // YYYY-MM-DD
  return `${day.slice(2, 4)}.${day.slice(5, 7)}`;
}

/** Приводит месяц KPI к YYYY-MM: принимает 2026-09 или 26.09. */
export function normalizeKpiMonth(value) {
  const s = String(value || '').trim();
  let m = /^(\d{4})-(\d{1,2})$/.exec(s);
  if (m) {
    const month = Number(m[2]);
    if (month >= 1 && month <= 12) return `${m[1]}-${String(month).padStart(2, '0')}`;
  }
  m = /^(\d{2})\.(\d{1,2})$/.exec(s);
  if (m) {
    const month = Number(m[2]);
    if (month >= 1 && month <= 12) return `${2000 + Number(m[1])}-${String(month).padStart(2, '0')}`;
  }
  throw new Error(`Некорректный месяц KPI: ${value} (ожидается 2026-09 или 26.09)`);
}

export function kpiPageUrlForMonth(month, baseUrl = KPI_PAGE_URL) {
  const normalized = normalizeKpiMonth(month);
  try {
    const u = new URL(baseUrl);
    u.searchParams.set('month', `${normalized.slice(2, 4)}.${normalized.slice(5, 7)}`);
    return u.toString();
  } catch {
    return `${KPI_PAGE_URL}&month=${normalized.slice(2, 4)}.${normalized.slice(5, 7)}`;
  }
}

function buildGroupPageUrl(url, now = new Date()) {
  try {
    const u = new URL(url);
    if (!u.searchParams.has('month')) u.searchParams.set('month', kpiMonthParam(now));
    return u.toString();
  } catch {
    return url;
  }
}

/* ------------------------------------------------------------------ */
/*  KPIAgg.Detail: проблемные аудиты FG и низкие оценки CSAT            */
/* ------------------------------------------------------------------ */

const KPI_DETAIL_PARAM_SCHEMA = [
  { t: 'Число целое', n: 'Person' }, { t: 'Число целое', n: 'Department' },
  { t: 'Дата', n: 'StartDate' }, { t: 'Дата', n: 'EndDate' },
  { t: 'Число целое', n: 'DetailType' }, { t: 'Число целое', n: 'KPI' },
  { t: 'Число целое', n: 'Scheme' }, { t: 'Логическое', n: 'Result' },
  { t: 'Логическое', n: 'ReadOnly' }, { t: 'Запись', n: 'PrevPeriod' },
  { t: { n: 'Массив', t: 'Число целое' }, n: 'Show' }, { t: { n: 'Массив', t: 'Число целое' }, n: 'KPIGroup' },
  { t: { n: 'Массив', t: 'Число целое' }, n: 'KPIList' }, { t: 'Число целое', n: 'ListAllPeriodsPageSize' },
  { t: 'Логическое', n: 'CheckKPIVisibilityRights' }, { t: { n: 'Массив', t: 'Строка' }, n: 'Details' },
  { t: { n: 'Массив', t: 'Строка' }, n: 'ForcedDetails' }, { t: 'Число целое', n: 'Organization' },
  { t: 'Логическое', n: 'Constants' }, { t: 'Логическое', n: 'EditedFlags' },
  { t: 'Логическое', n: 'CalcPersonDepartmentData' }, { t: 'Логическое', n: 'CalcKPIData' },
  { t: 'Запись', n: 'AdditionalFilters' },
];

/** Параметры RPC KPIAgg.Detail (месяц = detailType 1, день = detailType 0). */
export function buildKpiDetailParams(person, department, startDate, endDate, detailType, kpi) {
  return {
    Params: {
      d: [
        Number(person), Number(department), startDate, endDate, detailType, Number(kpi),
        null, false, null, null, null, null, null, null, null, null, null, null, null, false, true, true,
        {
          d: [{
            d: [null],
            s: [{ t: { n: 'Массив', t: 'Число целое' }, n: 'Quanta' }],
            _type: 'record',
            f: 2,
          }],
          s: [{ t: 'Запись', n: 'ListAllPeriods' }],
          _type: 'record',
          f: 1,
        },
      ],
      s: KPI_DETAIL_PARAM_SCHEMA,
      _type: 'record',
      f: 0,
    },
  };
}

function kpiDetailCall(cookieHeader, person, department, startDate, endDate, detailType, kpi) {
  return sabyJsonRpc(cookieHeader, {
    url: `https://online.saby.ru/service/?x_version=${SABY_SERVICE_VERSION}`,
    method: 'KPIAgg.Detail',
    params: buildKpiDetailParams(person, department, startDate, endDate, detailType, kpi),
  });
}

function sabyRecordToObject(record) {
  if (!record || !Array.isArray(record.s) || !Array.isArray(record.d)) return null;
  const obj = {};
  record.s.forEach((col, i) => { obj[col?.n] = record.d[i]; });
  return obj;
}

/** Список документов из ответа KPIAgg.Detail (DocumentDetailList) → записи с полями. */
export function extractKpiDetailDocs(result) {
  const names = Array.isArray(result?.s) ? result.s.map((c) => c?.n) : [];
  const values = Array.isArray(result?.d) ? result.d : [];
  let list = null;
  const byName = values[names.indexOf('DocumentDetailList')];
  if (byName && Array.isArray(byName.d) && Array.isArray(byName.s)) {
    list = byName;
  } else {
    list = values.find((v) => v && Array.isArray(v.s) && Array.isArray(v.d)
      && v.s.some((col) => col?.n === 'DocumentUUID')) || null;
  }
  if (!list) return [];
  const schema = list.s.map((c) => c?.n);
  return list.d.map((row) => {
    if (!row) return null;
    if (!Array.isArray(row)) return null;
    const obj = {};
    schema.forEach((n, i) => { obj[n] = row[i]; });
    return obj;
  }).filter(Boolean);
}

/*
 * Saby JSON-RPC возвращает вложенные записи в разреженном виде: схема (`s`)
 * приходит только при первом появлении формата (`f`), дальше — только `d`.
 * Собираем все схемы по `f` и разворачиваем записи в обычные объекты.
 */
function collectSabyFormats(node, formats) {
  if (Array.isArray(node)) {
    for (const value of node) collectSabyFormats(value, formats);
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (node.f != null && Array.isArray(node.s)) formats.set(String(node.f), node.s);
  for (const value of Object.values(node)) collectSabyFormats(value, formats);
}

function decodeSabyNode(node, formats) {
  if (Array.isArray(node)) return node.map((value) => decodeSabyNode(value, formats));
  if (!node || typeof node !== 'object') return node;
  const schema = Array.isArray(node.s)
    ? node.s
    : (node.f != null ? formats.get(String(node.f)) : null);
  if (schema && Array.isArray(node.d)) {
    const obj = {};
    schema.forEach((col, index) => { obj[col?.n] = decodeSabyNode(node.d[index], formats); });
    return obj;
  }
  const obj = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '_type' || key === 'f' || key === 's' || key === 'd') continue;
    obj[key] = decodeSabyNode(value, formats);
  }
  return obj;
}

export function decodeSabyRecordset(result) {
  const formats = new Map();
  collectSabyFormats(result, formats);
  const columns = Array.isArray(result?.s) ? result.s.map((col) => col?.n) : [];
  const rows = (Array.isArray(result?.d) ? result.d : [])
    .filter(Array.isArray)
    .map((row) => {
      const obj = {};
      columns.forEach((name, index) => { obj[name] = decodeSabyNode(row[index], formats); });
      return obj;
    });
  return { rows, formats };
}

/**
 * Чаты сотрудника за день с оценками клиентов (Consultation.ByChannelsList).
 * Это тот же список, который открывает действие «openChatsList» отчёта Saby
 * «Оценки консультаций»; в ответе у каждого чата есть chat_uuid и rate_info
 * ({ status, rate: { value, type, comment, answer } }). Возвращает только
 * оценённые чаты; ссылка на чат — https://online.saby.ru/consultations/<uuid>.
 */
export async function fetchRatedChatsForDay(cookieHeader, employeeId, date, {
  channels = KPI_CHAT_LIST_CHANNELS, limit = 500,
} = {}) {
  const params = {
    'Фильтр': {
      d: [true, Number(employeeId), channels, [date, date]],
      s: [
        { t: 'Логическое', n: 'by_first_client_msg' },
        { t: 'Число целое', n: 'executor_id' },
        { t: { n: 'Массив', t: 'Строка' }, n: 'executor_parent_list' },
        { t: { n: 'Массив', t: 'Дата' }, n: 'period' },
      ],
      _type: 'record',
      f: 0,
    },
    'Сортировка': null,
    'Навигация': {
      d: ['forward', true, limit, null],
      s: [
        { t: 'Строка', n: 'Direction' },
        { t: 'Логическое', n: 'HasMore' },
        { t: 'Число целое', n: 'Limit' },
        { t: 'Строка', n: 'Position' },
      ],
      _type: 'record',
      f: 0,
    },
    'ДопПоля': [],
  };
  const result = await sabyJsonRpc(cookieHeader, {
    url: SABY_CONTACT_CENTER_SERVICE,
    method: 'Consultation.ByChannelsList',
    params,
    timeout: 45000,
  });
  const { rows } = decodeSabyRecordset(result);
  const chats = [];
  for (const row of rows) {
    const rateInfo = row?.rate_info || null;
    const rate = rateInfo?.rate || null;
    const value = numericValue(rate?.value);
    if (value == null) continue;
    const status = String(rateInfo?.status || '').trim().toLowerCase();
    if (status && status !== 'rated') continue;
    const uuid = String(rateInfo?.chat_uuid || row?.chat_uuid || '').trim();
    if (!uuid) continue;
    const created = row?.cons?.CreateDateTime || row?.cons?.ChatCreation || null;
    chats.push({
      uuid,
      rating: value,
      date,
      chatDate: created ? String(created).slice(0, 10) : null,
      type: rate?.type || null,
      comment: typeof rate?.comment === 'string' && rate.comment.trim() ? rate.comment.trim() : null,
      answer: typeof rate?.answer === 'string' && rate.answer.trim() ? rate.answer.trim() : null,
      url: `${KPI_CHAT_URL_PREFIX}${uuid}`,
    });
  }
  return chats;
}

/** Зависимые показатели KPI (DependsOnList) → массив записей. */
export function extractKpiDepends(result) {
  const names = Array.isArray(result?.s) ? result.s.map((c) => c?.n) : [];
  const values = Array.isArray(result?.d) ? result.d : [];
  const dep = values[names.indexOf('DependsOnList')];
  if (!dep || !Array.isArray(dep.s) || !Array.isArray(dep.d)) return [];
  return dep.d.map((row) => sabyRecordToObject({ s: dep.s, d: row })).filter(Boolean);
}

/** Ищет в ответе СлужЗап.ПрочитатьДляУчастника объект «Дополнительные поля» аудита. */
export function extractAuditExtraFields(result) {
  const seen = new Set();
  let found = null;
  const walk = (node, depth = 0) => {
    if (found || node == null || depth > 60) return;
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (!Array.isArray(node)) {
      const keys = Object.keys(node);
      if (keys.includes('СсылкаЧат') || keys.includes('FG') || keys.includes('СсылкаОбращение')) {
        found = node;
        return;
      }
    }
    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      if (child && typeof child === 'object') walk(child, depth + 1);
      if (found) return;
    }
  };
  walk(result);
  if (!found) return null;
  const fgRaw = found.FG;
  const fg = numericValue(typeof fgRaw === 'string' ? fgRaw.replace(',', '.') : fgRaw);
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    fg,
    chatUrl: pick(found.СсылкаЧат),
    // У аудита звонка вместо ссылки на чат в «Дополнительных полях» —
    // ссылка на звонок (запись/карточка), у аудита чата её нет.
    recordingUrl: pick(found['Ссылка_на_звонок']),
    requestUrl: pick(found.СсылкаОбращение),
    sumScore: numericValue(typeof found.СуммаБаллов === 'string' ? found.СуммаБаллов.replace(',', '.') : found.СуммаБаллов),
    auditType: Array.isArray(found.ВидАудита) ? found.ВидАудита[0] || null : pick(found.ВидАудита),
  };
}

function firstConsultationLink(text) {
  const m = /https?:\/\/online\.(?:saby|sbis)\.ru\/consultations\/[0-9a-f-]{36}/i.exec(String(text || ''));
  return m ? m[0] : null;
}

function auditKindLabel(kind, regulation) {
  if (regulation) return regulation;
  return kind === 'call' ? 'Аудит звонка в ТП' : 'Аудит чата в ТП';
}

/**
 * Читает карточку служебной записи (аудита) и достаёт «Дополнительные поля»:
 * FG, ссылку на чат, ссылку на обращение. Ошибка не критична — возвращает null.
 */
async function readAuditExtraFields(cookieHeader, docId) {
  try {
    const result = await sabyJsonRpc(cookieHeader, {
      url: `https://online.saby.ru/service/?x_version=${SABY_SERVICE_VERSION}`,
      method: 'СлужЗап.ПрочитатьДляУчастника',
      params: { 'ИдО': String(docId), 'ИмяМетода': 'СлужЗап.Список', 'ДопПоля': { 'ИмяОбъекта': 'СлужЗап' } },
      timeout: 45000,
    });
    return extractAuditExtraFields(result);
  } catch {
    return null;
  }
}

async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      results[index] = await fn(list[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Проблемные аудиты FG сотрудника: документы из KPIAgg.Detail по «FG чаты Факт»
 * (11738) и «FG звонки Факт» (7617) с баллом ниже цели (< 90).
 */
async function fetchEmployeeFgAudits(cookieHeader, employee, { departmentId, period }) {
  const kinds = [
    { kind: 'chat', prop: KPI_FG_CHATS_FACT_PROP },
    { kind: 'call', prop: KPI_FG_CALLS_FACT_PROP },
  ];
  const docs = [];
  for (const { kind, prop } of kinds) {
    let result;
    try {
      result = await kpiDetailCall(cookieHeader, employee.id, departmentId, period.dateStart, period.dateEnd, 1, prop);
    } catch {
      continue;
    }
    for (const row of extractKpiDetailDocs(result)) {
      if (row.DeletedToTrash) continue;
      const score = numericValue(row[prop]);
      if (score == null || score >= KPI_FG_THRESHOLD) continue;
      const uuid = row.DocumentUUID ? String(row.DocumentUUID) : '';
      const renderFields = row['РП.ПоляДляРендера'] && typeof row['РП.ПоляДляРендера'] === 'object'
        ? row['РП.ПоляДляРендера']
        : null;
      const description = typeof renderFields?.Description === 'string' ? renderFields.Description : '';
      docs.push({
        kind,
        prop,
        score,
        date: row.Date ? String(row.Date).slice(0, 10) : null,
        docId: row.DocId != null ? String(row.DocId) : null,
        docNumber: row.DocNumber != null ? String(row.DocNumber) : null,
        uuid: uuid || null,
        regulation: auditKindLabel(kind, renderFields?.НазваниеРегламента || null),
        description,
        infoLink: firstConsultationLink(description) || firstConsultationLink(row.Information),
      });
    }
  }

  const seen = new Set();
  const unique = docs.filter((d) => {
    const key = d.uuid || d.docId || `${d.kind}:${d.docNumber}:${d.date}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const enriched = await mapLimit(unique, 4, async (doc) => {
    const extra = doc.docId ? await readAuditExtraFields(cookieHeader, doc.docId) : null;
    const score = extra?.fg != null ? extra.fg : doc.score;
    return {
      kind: doc.kind,
      date: doc.date,
      score,
      docId: doc.docId,
      docNumber: doc.docNumber,
      uuid: doc.uuid,
      regulation: doc.regulation,
      auditUrl: doc.uuid ? `${KPI_AUDIT_DOC_URL_PREFIX}${doc.uuid}` : null,
      chatUrl: extra?.chatUrl || doc.infoLink || null,
      recordingUrl: extra?.recordingUrl || null,
      requestUrl: extra?.requestUrl || null,
      sumScore: extra?.sumScore ?? null,
      auditType: extra?.auditType || null,
    };
  });

  return enriched.sort((a, b) => (
    String(b.date || '').localeCompare(String(a.date || ''))
    || (Number(a.score) || 0) - (Number(b.score) || 0)
  ));
}

/**
 * Проблемные оценки CSAT сотрудника (CSAT < 4,5): низкие оценки 1–4 по дням
 * (из дочерних KPI 9369–9372) и сводка количеств оценок 1–5 + негативов (8751).
 */
async function fetchEmployeeCsatProblems(cookieHeader, employee, { departmentId, period }) {
  const lowRatings = [];
  const counts = { '1': null, '2': null, '3': null, '4': null, '5': null, negatives: null, total: null };

  try {
    const csatResult = await kpiDetailCall(cookieHeader, employee.id, departmentId, period.dateStart, period.dateEnd, 1, Number(KPI_CSAT_PROP));
    for (const dep of extractKpiDepends(csatResult)) {
      const kpiId = Array.isArray(dep['@KPI']) ? Number(dep['@KPI'][0]) : Number(dep['@KPI']);
      const value = numericValue(Array.isArray(dep.Result) ? dep.Result[0] : dep.Result);
      if (value == null) continue;
      const ratingDef = KPI_CSAT_RATING_PROPS.find((r) => Number(r.prop) === kpiId);
      if (ratingDef) counts[String(ratingDef.rating)] = value;
      else if (kpiId === Number(KPI_CSAT_NEG_PROP)) counts.negatives = value;
    }
    const values = ['1', '2', '3', '4', '5'].map((k) => counts[k] ?? 0);
    counts.total = values.reduce((sum, v) => sum + v, 0);
  } catch { /* сводка количеств не критична */ }

  for (const { prop, rating } of KPI_CSAT_RATING_PROPS.filter((r) => r.rating <= 4)) {
    let result;
    try {
      result = await kpiDetailCall(cookieHeader, employee.id, departmentId, period.dateStart, period.dateEnd, 1, prop);
    } catch {
      continue;
    }
    const byDate = new Map();
    for (const row of extractKpiDetailDocs(result)) {
      if (row.DeletedToTrash) continue;
      const count = numericValue(row[prop]);
      if (count == null || count <= 0) continue;
      const date = row.Date ? String(row.Date).slice(0, 10) : null;
      byDate.set(date, (byDate.get(date) || 0) + count);
    }
    for (const [date, count] of byDate.entries()) {
      lowRatings.push({
        rating,
        date,
        count,
        docId: null,
        docNumber: null,
      });
    }
  }

  // Документы по оценкам — ежедневные итоги загрузки KPI; ссылки на конкретные
  // чаты с оценками 1–4 берём из Consultation.ByChannelsList за те даты, где
  // KPI-схема показывает низкие оценки (тот же список, что открывает отчёт
  // «Оценки консультаций» Saby).
  const chatsByDate = new Map();
  const lowDates = [...new Set(lowRatings.map((entry) => entry.date).filter(Boolean))];
  await mapLimit(lowDates, 3, async (date) => {
    try {
      const rated = await fetchRatedChatsForDay(cookieHeader, employee.id, date);
      chatsByDate.set(date, rated.filter((chat) => chat.rating >= 1 && chat.rating <= 4));
    } catch {
      chatsByDate.set(date, []);
    }
    return null;
  });

  const entryByKey = new Map();
  for (const entry of lowRatings) {
    const key = `${entry.date}|${entry.rating}`;
    entryByKey.set(key, { ...entry, chats: [] });
  }
  for (const [date, chats] of chatsByDate.entries()) {
    const grouped = new Map();
    for (const chat of chats) {
      if (!grouped.has(chat.rating)) grouped.set(chat.rating, []);
      grouped.get(chat.rating).push(chat);
    }
    for (const [rating, list] of grouped.entries()) {
      const key = `${date}|${rating}`;
      let entry = entryByKey.get(key);
      if (!entry) {
        entry = { rating, date, count: list.length, chats: [] };
        entryByKey.set(key, entry);
      }
      const seen = new Set(entry.chats.map((chat) => chat.uuid));
      for (const chat of list) {
        if (seen.has(chat.uuid)) continue;
        seen.add(chat.uuid);
        entry.chats.push({
          uuid: chat.uuid,
          url: chat.url,
          type: chat.type || null,
          comment: chat.comment || null,
          answer: chat.answer || null,
        });
      }
      if (entry.count < entry.chats.length) entry.count = entry.chats.length;
    }
  }

  return {
    csatLowRatings: [...entryByKey.values()].sort((a, b) => (
      String(b.date || '').localeCompare(String(a.date || ''))
      || a.rating - b.rating
    )),
    csatRatingCounts: counts,
  };
}

/**
 * Догружает к сотрудникам проблемные аудиты FG и низкие оценки CSAT.
 * Ошибки по отдельным сотрудникам не прерывают синхронизацию KPI.
 */
export async function enrichKpiEmployeesWithDetails(employees, {
  cookieHeader, period, groups = KPI_EDO_1L_GROUPS, logWarning = null, now = new Date(),
} = {}) {
  const list = Array.isArray(employees) ? employees : [];
  const monthDay = mskStamp(now).day.slice(0, 7);
  const detailPeriod = {
    dateStart: period?.dateStart || `${monthDay}-01`,
    dateEnd: period?.dateEnd || monthDay,
  };
  const warnings = [];
  const work = list.filter((emp) => isFgProblem(emp.fg) || isCsatProblem(emp.csat));

  const enriched = await mapLimit(work, 4, async (emp) => {
    const departmentId = KPI_GROUP_ID_BY_NAME.get(String(emp.groupName || '').toLowerCase())
      || groups.find((g) => g.name === emp.groupName)?.id
      || null;
    if (!departmentId) return { id: emp.id, patch: {} };
    const patch = {};
    if (isFgProblem(emp.fg)) {
      const fgAudits = await fetchEmployeeFgAudits(cookieHeader, emp, { departmentId, period: detailPeriod });
      patch.fgAudits = fgAudits;
    }
    if (isCsatProblem(emp.csat)) {
      Object.assign(patch, await fetchEmployeeCsatProblems(cookieHeader, emp, { departmentId, period: detailPeriod }));
    }
    return { id: emp.id, patch };
  });

  const patchById = new Map();
  for (const item of enriched) {
    if (item?.id != null) patchById.set(String(item.id), item.patch || {});
  }
  const merged = list.map((emp) => {
    const patch = patchById.get(String(emp.id));
    if (!patch) {
      return {
        ...emp,
        ...(isFgProblem(emp.fg) ? { fgAudits: [] } : {}),
      };
    }
    return { ...emp, ...patch };
  });

  if (warnings.length && typeof logWarning === 'function') {
    for (const w of warnings) logWarning(w);
  }
  return { employees: merged, warnings };
}

/* ------------------------------------------------------------------ */
/*  Снимок                                                              */
/* ------------------------------------------------------------------ */

function buildSnapshot({ groupsData, originalRootRaw, origRootId, sourceUrl, startedAt, warnings = [] }) {
  const employees = [];
  const seen = new Set();
  const groupsInfo = [];
  let totalGroupRows = 0;
  let totalEmployeeRows = 0;
  let columns = 0;
  let period = null;

  for (const item of groupsData) {
    const parsed = item.parsed;
    const groupName = item.group.name;
    const rawEmployees = (parsed.employees || []).map((emp) => ({ ...emp, groupName }));
    const withData = rawEmployees.filter(employeeHasKpiData);
    groupsInfo.push({
      id: item.group.id,
      name: groupName,
      rootId: parsed.rootId || null,
      breadcrumb: parsed.breadcrumb || null,
      employeeCount: withData.length,
      rawEmployeeCount: rawEmployees.length,
      period: parsed.period || null,
    });
    totalGroupRows += Number(parsed.meta?.groupRows) || 0;
    totalEmployeeRows += Number(parsed.meta?.employeeRows) || 0;
    columns = Math.max(columns, Number(parsed.meta?.columns) || 0);
    if (!period && parsed.period) period = parsed.period;
    for (const emp of withData) {
      const idKey = emp.id != null ? String(emp.id) : `name:${emp.name}`;
      if (seen.has(idKey)) {
        // Сотрудник может встречаться в нескольких группах — объединяем
        // членства, но не удваиваем его в итогах.
        const existing = employees.find((e) => (e.id != null ? String(e.id) : `name:${e.name}`) === idKey);
        if (existing && Array.isArray(emp.memberships)) {
          const keys = new Set((existing.memberships || []).map((m) => m?.key));
          for (const m of emp.memberships) if (!keys.has(m?.key)) existing.memberships.push(m);
        }
        continue;
      }
      seen.add(idKey);
      employees.push(emp);
    }
  }

  employees.sort((a, b) => (
    String(a.groupName || '').localeCompare(String(b.groupName || ''), 'ru')
    || String(a.name).localeCompare(String(b.name), 'ru')
  ));

  return {
    // 3 — сотрудники всех пяти групп 1л ЭДО с groupName, частичный зачёт FG,
    // аудиты FG и низкие оценки CSAT со ссылками на конкретные чаты.
    schemaVersion: KPI_SCHEMA_VERSION,
    source: 'saby-kpi',
    sourceUrl,
    schemeId: KPI_SCHEME_ID,
    // Исходный корень KPI пользователя (не группа) — информационно; сотрудники
    // распределены по groupName, поэтому от rootId расчёт больше не зависит.
    rootId: parseRootParam(originalRootRaw) || origRootId || null,
    fetchedAt: startedAt,
    period,
    groups: groupsInfo,
    employees,
    stats: summarizeKpiEmployees(employees),
    meta: {
      groupCount: groupsInfo.length,
      groups: groupsInfo,
      groupRows: totalGroupRows,
      employeeRows: totalEmployeeRows,
      uniqueEmployees: employees.length,
      columns,
      ...(warnings.length ? { warnings } : {}),
    },
  };
}

/**
 * Загружает KPI всех пяти групп 1л ЭДО из Saby. Для каждой группы корень
 * KPI-страницы временно переключается через Parameter API; исходный корень
 * восстанавливается в finally. Затем для проблемных сотрудников догружаются
 * проблемные аудиты FG и низкие оценки CSAT.
 */
export async function fetchKpiFromSaby({
  url = KPI_PAGE_URL, cookies = null, groups = KPI_EDO_1L_GROUPS, includeDetails = true,
  now = new Date(), logger = log,
} = {}) {
  const cookieMap = cookies || loadSabyCookies();
  const cookieHeader = Object.entries(cookieMap || {})
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
  const startedAt = new Date().toISOString();
  const targets = Array.isArray(groups) && groups.length ? groups : KPI_EDO_1L_GROUPS;
  const pageUrl = buildGroupPageUrl(url, now);
  const warnings = [];

  const releaseLock = await acquireRootLock();
  let originalRootRaw = null;
  let originalRootRestored = false;
  const groupsData = [];
  try {
    originalRootRaw = await getKpiRootValue(cookieHeader);
    if (originalRootRaw == null) {
      warnings.push('KPI: исходный корень KPIRootHistoryId_4893 не найден в параметрах пользователя');
    }
    for (const group of targets) {
      let lastError = null;
      let parsed = null;
      for (let attempt = 0; attempt < 2 && !parsed; attempt += 1) {
        try {
          await setKpiRootValue(cookieHeader, JSON.stringify(String(group.id)));
          const html = await fetchKpiPageHtml(pageUrl, cookieHeader);
          const candidate = parseKpiEmployeesHtml(html, { allowEmpty: true });
          if (candidate.rootId && String(candidate.rootId) !== String(group.id)) {
            throw new Error(`страница открылась для корня ${candidate.rootId} вместо ${group.id}`);
          }
          parsed = candidate;
        } catch (err) {
          lastError = err;
          if (attempt === 0) await sleep(800);
        }
      }
      if (!parsed) {
        throw new Error(`не удалось получить KPI группы «${group.name}» (${group.id}): ${errorText(lastError)}`);
      }
      groupsData.push({ group, parsed });
    }
  } finally {
    if (originalRootRaw != null) {
      try {
        await setKpiRootValue(cookieHeader, originalRootRaw);
        originalRootRestored = true;
      } catch (err) {
        logger(`не удалось восстановить исходный корень KPI (${originalRootRaw}): ${errorText(err)}`);
      }
    }
    releaseLock();
  }

  const snapshot = buildSnapshot({
    groupsData,
    originalRootRaw,
    origRootId: null,
    sourceUrl: url,
    startedAt,
    warnings,
  });
  snapshot.rootRestored = originalRootRestored;

  if (includeDetails) {
    try {
      const detailStart = Date.now();
      const { employees: enriched, warnings: detailWarnings } = await enrichKpiEmployeesWithDetails(snapshot.employees, {
        cookieHeader,
        period: snapshot.period,
        groups: targets,
        now,
      });
      snapshot.employees = enriched;
      snapshot.stats = summarizeKpiEmployees(enriched);
      if (detailWarnings.length) {
        snapshot.meta.warnings = [...(snapshot.meta.warnings || []), ...detailWarnings];
      }
      const detailsCount = enriched.filter((e) => (isFgProblem(e.fg) && (e.fgAudits?.length || 0) > 0) || (isCsatProblem(e.csat) && (e.csatLowRatings?.length || 0) > 0)).length;
      logger(`детали проблемных KPI: сотрудников ${detailsCount}, аудитов FG ${enriched.reduce((s, e) => s + (e.fgAudits?.length || 0), 0)}, низких оценок CSAT ${enriched.reduce((s, e) => s + (e.csatLowRatings?.length || 0), 0)} (${Date.now() - detailStart} мс)`);
    } catch (err) {
      // Детали — дополнение к KPI-снимку; их сбой не должен отменять синхронизацию.
      snapshot.meta.warnings = [...(snapshot.meta.warnings || []), `KPI-детали не загружены: ${errorText(err)}`];
    }
  }

  return snapshot;
}

export function saveKpiSnapshot(snapshot) {
  writeJsonFile(KPI_LATEST_FILE, snapshot);
  const day = mskStamp(new Date(snapshot.fetchedAt || Date.now())).day;
  writeJsonFile(path.join(KPI_HISTORY_DIR, `${day}.json`), snapshot);
  // Текущий месяц дополнительно архивируется в months/<YYYY-MM>.json:
  // после перехода на следующий месяц последний снимок прошлого месяца
  // остаётся доступным для фиксации его закрытых дней в МПСП.
  const periodStart = String(snapshot?.period?.dateStart || '');
  const month = /^\d{4}-\d{2}/.test(periodStart) ? periodStart.slice(0, 7) : day.slice(0, 7);
  writeJsonFile(path.join(KPI_MONTH_HISTORY_DIR, `${month}.json`), snapshot);
  return KPI_LATEST_FILE;
}

export function loadKpiLatest() {
  const data = readJsonFile(KPI_LATEST_FILE, null);
  if (!data || !Array.isArray(data.employees)) return null;
  return data;
}

/** Снимок KPI, сохранённый в конкретный день по МСК (для фиксации на стыке месяцев). */
export function loadKpiSnapshotForDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return null;
  const data = readJsonFile(path.join(KPI_HISTORY_DIR, `${day}.json`), null);
  if (data && Array.isArray(data.employees)) return data;
  // Для исторических месяцев — месячный снимок data/history/kpi/months/<YYYY-MM>.json.
  const monthData = readJsonFile(path.join(KPI_MONTH_HISTORY_DIR, `${String(day).slice(0, 7)}.json`), null);
  if (monthData && Array.isArray(monthData.employees)) return monthData;
  return null;
}

/** Сохраняет исторический месячный KPI-снимок (не затирая текущий latest.json). */
export function saveKpiMonthSnapshot(snapshot) {
  const start = String(snapshot?.period?.dateStart || '');
  const month = /^\d{4}-\d{2}/.test(start) ? start.slice(0, 7) : null;
  if (!month) throw new Error('В KPI-снимке не указан период (period.dateStart)');
  const file = path.join(KPI_MONTH_HISTORY_DIR, `${month}.json`);
  writeJsonFile(file, snapshot);
  return file;
}

/**
 * Загружает KPI FG/CSAT за произвольный исторический месяц по URL
 * https://online.saby.ru/page/kpi-employees?scheme=4893&month=YY.MM
 * и сохраняет снимок в data/history/kpi/months/<YYYY-MM>.json.
 */
export async function syncKpiMonthFromSaby({
  month, cookies = null, includeDetails = true, logSuccess = true,
} = {}) {
  const normalized = normalizeKpiMonth(month);
  const url = kpiPageUrlForMonth(normalized);
  const snapshot = await fetchKpiFromSaby({ url, cookies, includeDetails });
  const periodStart = String(snapshot?.period?.dateStart || '');
  if (periodStart.slice(0, 7) !== normalized) {
    throw new Error(
      `KPI-страница за ${normalized} вернула период ${periodStart || '—'}…${snapshot?.period?.dateEnd || '—'}`,
    );
  }
  saveKpiMonthSnapshot(snapshot);
  if (logSuccess) {
    const fg = snapshot.stats.fg;
    const csat = snapshot.stats.csat;
    log(
      `KPI за ${normalized} сохранены: сотрудников ${snapshot.stats.total} (групп ${snapshot.meta?.groupCount ?? '?'}), ` +
      `FG ≥ ${fg.threshold} — ${fg.met} из ${fg.count}` +
      `${fg.partial ? `, частично 80–90 — ${fg.partial}` : ''}` +
      `${fg.share != null ? ` (${fg.share}%)` : ''}, ` +
      `CSAT ≥ ${String(csat.threshold).replace('.', ',')} — ${csat.met} из ${csat.count}` +
      `${csat.share != null ? ` (${csat.share}%)` : ''}; период ${snapshot.period?.dateStart}…${snapshot.period?.dateEnd}`,
    );
  }
  return snapshot;
}

/** Относится ли период KPI-схемы снимка к указанному дню. */
export function kpiCoversDay(snapshot, day) {
  const period = snapshot?.period;
  if (!period?.dateStart || !period?.dateEnd) return true;
  const d = String(day || '');
  return d >= period.dateStart && d <= period.dateEnd;
}

export function isKpiStale(maxAgeMs = DEFAULT_MAX_AGE_MS, now = Date.now()) {
  const data = loadKpiLatest();
  if (!data) return true;
  const t = Date.parse(data.fetchedAt || '');
  if (!Number.isFinite(t)) return true;
  // Снимок старой версии схемы (без ссылок на чаты CSAT и т.п.) обновляем сразу.
  if (Number(data.schemaVersion) < KPI_SCHEMA_VERSION) return true;
  if (now - t > maxAgeMs) return true;
  // После смены календарного дня (МСК) обновляем KPI сразу, не дожидаясь
  // часового интервала — чтобы закрытый день фиксировался со свежими FG/CSAT.
  return mskStamp(new Date(t)).day !== mskStamp(new Date(now)).day;
}

/**
 * Обновляет KPI-снимок из Saby и сохраняет его. При ошибке не затирает
 * предыдущий снимок и возвращает понятную ошибку вызывающему коду.
 */
export async function syncKpiFromSaby({
  cookies = null, url = KPI_PAGE_URL, logSuccess = true, includeDetails = true,
} = {}) {
  const snapshot = await fetchKpiFromSaby({ url, cookies, includeDetails });
  saveKpiSnapshot(snapshot);
  writeJsonFile(KPI_SYNC_STATE_FILE, {
    ok: true,
    fetchedAt: snapshot.fetchedAt,
    period: snapshot.period,
    groups: snapshot.groups || null,
    stats: snapshot.stats,
    error: null,
  });
  if (logSuccess) {
    const fg = snapshot.stats.fg;
    const csat = snapshot.stats.csat;
    log(
      `KPI обновлены: сотрудников ${snapshot.stats.total} (групп ${snapshot.meta?.groupCount ?? '?'}), ` +
      `FG ≥ ${fg.threshold} — ${fg.met} из ${fg.count}` +
      `${fg.partial ? `, частично 80–90 — ${fg.partial}` : ''}` +
      `${fg.share != null ? ` (${fg.share}%, ср. достижение ${String(fg.achievementShare ?? '').replace('.', ',')}%)` : ''}, ` +
      `CSAT ≥ ${String(csat.threshold).replace('.', ',')} — ${csat.met} из ${csat.count}` +
      `${csat.share != null ? ` (${csat.share}%)` : ''}; период ${snapshot.period?.dateStart}…${snapshot.period?.dateEnd}`,
    );
  }
  return snapshot;
}

/**
 * Обновляет KPI только если снимок отсутствует или старше maxAgeMs.
 * Используется фоновым сбором чатов, чтобы не ходить на KPI-страницу каждую минуту.
 */
export async function syncKpiIfStale({
  maxAgeMs = DEFAULT_MAX_AGE_MS, cookies = null, now = Date.now(), logSuccess = true,
} = {}) {
  if (!isKpiStale(maxAgeMs, now)) {
    return { refreshed: false, snapshot: loadKpiLatest(), error: null };
  }
  try {
    const snapshot = await syncKpiFromSaby({ cookies, logSuccess });
    return { refreshed: true, snapshot, error: null };
  } catch (err) {
    const message = errorText(err);
    // Ошибку KPI не считаем критичной для сбора чатов: старый снимок остаётся.
    writeJsonFile(KPI_SYNC_STATE_FILE, {
      ok: false,
      fetchedAt: new Date().toISOString(),
      error: message,
      previousFetchedAt: loadKpiLatest()?.fetchedAt || null,
    });
    return { refreshed: false, snapshot: loadKpiLatest(), error: message };
  }
}

function parseCliMonths(argv = []) {
  const raw = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--months=')) raw.push(...arg.slice(9).split(','));
    else if (arg === '--months' && argv[i + 1]) { raw.push(...String(argv[i + 1]).split(',')); i += 1; }
    else if (arg.startsWith('--month=')) raw.push(arg.slice(8));
    else if (arg === '--month' && argv[i + 1]) { raw.push(String(argv[i + 1])); i += 1; }
  }
  return [...new Set(raw.map((m) => m.trim()).filter(Boolean).map(normalizeKpiMonth))];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    try {
      const cliMonths = parseCliMonths(process.argv.slice(2));
      if (cliMonths.length) {
        for (const month of cliMonths) {
          await syncKpiMonthFromSaby({ month });
        }
      } else {
        await syncKpiFromSaby();
      }
      const build = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-data.mjs')], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      if (build.stdout) process.stdout.write(build.stdout);
      if (build.stderr) process.stderr.write(build.stderr);
      if (build.status !== 0) process.exitCode = build.status || 1;
    } catch (err) {
      const message = errorText(err);
      try {
        writeJsonFile(KPI_SYNC_STATE_FILE, {
          ok: false,
          fetchedAt: new Date().toISOString(),
          error: message,
          previousFetchedAt: loadKpiLatest()?.fetchedAt || null,
        });
      } catch { /* ignore */ }
      console.error(`[kpi] Ошибка синхронизации KPI: ${message}`);
      process.exitCode = 1;
    }
  })();
}
