/**
 * Клиент Saby (WasabyTimetable) для WorkAnalytics.
 *
 * Один запрос с Expansion=true по корню «Электронный документооборот» отдаёт
 * всех сотрудников, их подразделения и события за диапазон дат. Сессия (cookies)
 * читается из data/saby-session.json и никогда не выводится в логи.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, pad2, periodKey, writeJsonFile } from './history.mjs';

export const SABY_ROOT_DEPT_ID = '21688918'; // Электронный документооборот
export const SABY_ROOT_NAME = 'Электронный документооборот';
const SESSION_FILE = path.join(DATA_DIR, 'saby-session.json');
const SABY_URL = 'https://online.saby.ru/service/?x_version=26.2241-242.5';

export const MONTHS_RU = [
  'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь',
];

export const SIGNIFICANT_CATEGORIES = new Set(['vacation', 'sick_leave', 'timeoff', 'downtime']);

export function monthLabel(year, month) {
  return `${MONTHS_RU[month - 1] || month} ${year}`;
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function loadSabyCookies() {
  let cookies = null;
  if (fs.existsSync(SESSION_FILE)) {
    try {
      cookies = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new Error(`Не удалось прочитать data/saby-session.json: ${err.message}`);
    }
  }
  if (!cookies && process.env.SABY_COOKIES) {
    try {
      cookies = JSON.parse(process.env.SABY_COOKIES);
    } catch {
      cookies = null;
    }
  }
  if (!cookies || typeof cookies !== 'object' || !Object.keys(cookies).length) {
    throw new Error('Не найдена сессия Saby. Сохраните cookies в data/saby-session.json');
  }
  return cookies;
}

function cookieHeader(cookies) {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

function moscowTimestamp(date = new Date()) {
  // Saby ждёт локальное время клиента (МСК, UTC+3) без миллисекунд
  const ms = date.getTime() + 3 * 60 * 60 * 1000;
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}.000000+03`;
}

function buildPayload({ parentId, visibleRoot, startDate, days, expansion = true, pageSize = 500, page = 0 }) {
  const fieldNames = [
    'ActivityFlagList', 'Breadcrumbs', 'CWTFlag', 'CalcWorkState', 'DaysCommentsFlag',
    'EmploymentState', 'ExcludeRanges', 'Expansion', 'ExpiredPVFlag', 'GetRightsInfo',
    'HideHolidaysFlag', 'IncludeRanges', 'NewRootIds', 'NormWorkStateFlagList', 'OrgID',
    'Parent', 'PlanVacIntersectFlag', 'PositionIDList', 'ScheduleIDList', 'SearchString',
    'TimetableFlagList', 'TranslitListCall', 'TypeTree', 'UserTimeZoneName', 'VisibleRoot',
    'WorkTimeSumFlag', 'dynamicColumnsData', 'eventsSaturation', 'quantum',
  ];
  const fieldTypes = [
    'Строка', 'Логическое', 'Логическое', 'Логическое', 'Логическое', 'JSON-объект',
    'Строка', 'Логическое', 'Логическое', 'Логическое', 'Логическое', 'Строка',
    { n: 'Массив', t: 'Строка' }, 'Строка', 'Число целое', 'Число целое', 'Логическое',
    { n: 'Массив', t: 'Строка' }, { n: 'Массив', t: 'Строка' }, 'Строка', 'Строка',
    'Логическое', 'Строка', 'Строка', 'Число целое', 'Логическое', 'Запись', 'Строка', 'Строка',
  ];
  const schema = fieldNames.map((n, i) => ({ n, t: fieldTypes[i] }));
  const values = [
    null, true, false, true, true,
    { emplType: ['working'], workRange: 'visibilityRange' },
    null, Boolean(expansion), false, true, false, null, [], null, -2,
    Number(parentId), true, [], [], '', null, true, 'All', null,
    Number(visibleRoot), false,
    {
      d: [1, 'day', Number(days), `${startDate} 00:00:00+03`, 'forward'],
      s: [
        { t: 'Строка', n: 'scale' }, { t: 'Строка', n: 'quantum' },
        { t: 'Число целое', n: 'limit' }, { t: 'Дата и время', n: 'position' },
        { t: 'Строка', n: 'direction' },
      ],
      _type: 'record', f: 1,
    },
    'mid', 'day',
  ];
  return {
    jsonrpc: '2.0',
    protocol: 7,
    method: 'ГрафикиРабочегоВремениИОтпусков.WasabyTimetable',
    params: {
      Фильтр: { d: values, s: schema, _type: 'record', f: 0 },
      Сортировка: null,
      Навигация: {
        d: [true, Number(pageSize), Number(page)],
        s: [
          { t: 'Логическое', n: 'ЕстьЕще' },
          { t: 'Число целое', n: 'РазмерСтраницы' },
          { t: 'Число целое', n: 'Страница' },
        ],
        _type: 'record', f: 0,
      },
      ДопПоля: [],
    },
    id: 1,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestPage({ parentId, visibleRoot, startDate, days, expansion, pageSize, page, cookies, timeoutMs }) {
  const res = await fetch(SABY_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/javascript, */*; q=0.01',
      'accept-language': 'ru-RU;q=0.8,en-US;q=0.5,en;q=0.3',
      'content-type': 'application/json; charset=UTF-8',
      origin: 'https://online.saby.ru',
      referer: 'https://online.saby.ru/page/vacations-schedule',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      cookie: cookieHeader(cookies),
      'x-adaptive': 'false',
      'x-calledmethod': 'GrafikiRabochegoVremeniIOtpuskov.WasabyTimetable',
      'x-saby-appid': 'd7b1d6a5-e59d-4b03-b823-726fbdc35d09',
      'x-saby-appversion': '26.2241',
      'x-saby-cfgid': '2725babf-70e1-4f04-8e78-1b4272de7b21',
      'x-lastmodification': moscowTimestamp(),
    },
    body: JSON.stringify(buildPayload({ parentId, visibleRoot, startDate, days, expansion, pageSize, page })),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Saby HTTP ${res.status}: ${text.slice(0, 180).replace(/\s+/g, ' ')}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Saby вернул не JSON: ${text.slice(0, 120).replace(/\s+/g, ' ')}`);
  }
  if (data?.error) {
    throw new Error(`Saby error: ${data.error.message || JSON.stringify(data.error).slice(0, 160)}`);
  }
  if (!data || !data.result || !Array.isArray(data.result.d)) {
    throw new Error('Saby вернул ответ без result.d');
  }
  return { data, bytes: text.length };
}

/**
 * Загружает таблицу WasabyTimetable (сотрудники + события за диапазон дат).
 * При необходимости добирает следующие страницы.
 */
export async function fetchSabyTimetable({
  parentId = SABY_ROOT_DEPT_ID,
  visibleRoot = parentId,
  startDate,
  days,
  expansion = true,
  pageSize = 500,
  cookies,
  attempts = 3,
  timeoutMs = 120000,
  onRetry = null,
} = {}) {
  if (!cookies) cookies = loadSabyCookies();
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const first = await requestPage({
        parentId, visibleRoot, startDate, days, expansion, pageSize, page: 0, cookies, timeoutMs,
      });
      const result = first.data.result;
      const allItems = [...result.d];
      let bytes = first.bytes;
      let more = Boolean(result.p?.d?.[0]);
      let page = 1;
      while (more && page < 6) {
        const next = await requestPage({
          parentId, visibleRoot, startDate, days, expansion, pageSize, page, cookies, timeoutMs,
        });
        const nextItems = next.data.result?.d || [];
        if (!nextItems.length) break;
        allItems.push(...nextItems);
        bytes += next.bytes;
        more = Boolean(next.data.result?.p?.d?.[0]);
        page += 1;
      }
      return {
        ...first.data,
        result: { ...result, d: allItems },
        _meta: { bytes, fetchedAt: new Date().toISOString() },
      };
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        if (onRetry) onRetry(err, attempt);
        await sleep(attempt === 1 ? 1500 : 4000);
      }
    }
  }
  throw lastError || new Error('Не удалось запросить Saby');
}

/* ------------------------------------------------------------------ */
/*  Разбор ответа: структура, события, сотрудники                      */
/* ------------------------------------------------------------------ */

function isDeptRow(item) {
  return Array.isArray(item) && typeof item[1] === 'string' && item[1].includes('СтруктураПредприятия');
}

function pathNodes(item) {
  const rows = Array.isArray(item?.[17]?.d) ? item[17].d : [];
  return rows
    .filter((row) => Array.isArray(row) && row.length >= 3)
    .map(([id, parentId, name]) => ({
      id: String(id),
      parentId: parentId == null ? null : String(parentId),
      name: String(name || ''),
    }));
}

function buildDeptInfo(items) {
  const deptInfo = new Map();
  for (const item of items) {
    if (!isDeptRow(item)) continue;
    const id = String(item[2]);
    const meta = item[5] && typeof item[5] === 'object' ? item[5] : {};
    deptInfo.set(id, {
      id,
      name: String(item[3] || ''),
      chiefShort: meta.Chief ? String(meta.Chief) : '',
      employeesCount: meta.EmployeesCount ?? null,
    });
  }
  if (!deptInfo.has(SABY_ROOT_DEPT_ID)) {
    deptInfo.set(SABY_ROOT_DEPT_ID, {
      id: SABY_ROOT_DEPT_ID,
      name: SABY_ROOT_NAME,
      chiefShort: '',
      employeesCount: null,
    });
  }
  return deptInfo;
}

/**
 * Определяет группу (подразделение руководителя) для пути сотрудника.
 * Стажёрские подразделения («... (стажеры)») не выделяются в отдельную группу,
 * а относятся к ближайшему руководителю выше по иерархии.
 */
function resolveGroupAnchor(path, deptInfo, rootId = SABY_ROOT_DEPT_ID) {
  const rootIdx = path.findIndex((n) => n.id === String(rootId));
  const tail = rootIdx >= 0 ? path.slice(rootIdx + 1) : path;
  const rootInfo = deptInfo.get(String(rootId));
  if (!tail.length) {
    return {
      id: String(rootId),
      name: rootInfo?.name || SABY_ROOT_NAME,
      chiefShort: rootInfo?.chiefShort || '',
      branch: rootInfo?.name || SABY_ROOT_NAME,
    };
  }
  const branch = tail[0];
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const node = tail[i];
    if (node.name.includes('(стажеры)')) continue;
    const meta = deptInfo.get(node.id);
    if (meta?.chiefShort) {
      return { id: node.id, name: meta.name || node.name, chiefShort: meta.chiefShort, branch: branch.name };
    }
  }
  const top = tail[0];
  const topMeta = deptInfo.get(top.id);
  return {
    id: top.id,
    name: topMeta?.name || top.name,
    chiefShort: topMeta?.chiefShort || '',
    branch: top.name,
  };
}

function detectCategory(eventType) {
  const t = String(eventType || '').toLowerCase();
  // Пересечения отпусков — служебные события, не отдельные отсутствия
  if (t.includes('overlap')) return 'other';
  if (['vacation', 'отпуск', 'pvs'].some((w) => t.includes(w))) return 'vacation';
  if (['sick', 'больничный', 'allowance'].some((w) => t.includes(w))) return 'sick_leave';
  if (['timeoff', 'отгул'].some((w) => t.includes(w))) return 'timeoff';
  if (['idletime', 'простой'].some((w) => t.includes(w))) return 'downtime';
  return 'other';
}

/**
 * Извлекает нормализованный снимок периода (месяца) из ответа Saby.
 * Логика категоризации повторяет проверенный скрипт «Нарушения/parcing1.py».
 */
export function extractPeriodSnapshot(data, { year, month, capturedAt = new Date().toISOString(), source = 'saby' }) {
  const items = Array.isArray(data?.result?.d) ? data.result.d : [];
  const deptInfo = buildDeptInfo(items);
  const monthStart = `${year}-${pad2(month)}-01`;
  const monthEnd = `${year}-${pad2(month)}-${pad2(daysInMonth(year, month))}`;

  const peopleByGroup = new Map(); // groupId -> count
  const groupInfo = new Map(); // groupId -> { id, name }
  const events = [];
  const seen = new Set();

  for (const person of items) {
    if (!Array.isArray(person) || isDeptRow(person)) continue;
    const name = String(person[3] || '').trim();
    if (!name) continue;
    const path = pathNodes(person);
    const group = resolveGroupAnchor(path, deptInfo);
    groupInfo.set(group.id, { id: group.id, name: group.name });
    peopleByGroup.set(group.id, (peopleByGroup.get(group.id) || 0) + 1);

    const eventRows = Array.isArray(person[15]?.d) ? person[15].d : [];
    for (const ev of eventRows) {
      if (!Array.isArray(ev) || ev.length < 25) continue;
      const docCaption = ev[12] != null ? String(ev[12]) : '';
      const startDate = ev[16] != null ? String(ev[16]) : '';
      const endDate = ev[17] != null ? String(ev[17]) : '';
      const caption = ev[19] != null ? String(ev[19]) : '';
      const eventType = ev[23] != null ? String(ev[23]) : '';
      const eventCaption = ev[24] != null ? String(ev[24]) : '';
      if (!startDate || !endDate) continue;

      const category = detectCategory(eventType);
      if (!SIGNIFICANT_CATEGORIES.has(category)) continue;

      let typeLabel;
      if (category === 'vacation') typeLabel = docCaption || 'Отпуск';
      else if (category === 'sick_leave') typeLabel = docCaption || 'Больничный';
      else if (category === 'timeoff') typeLabel = eventCaption || 'Отгул';
      else typeLabel = eventCaption || 'Простой';

      if (!(startDate <= monthEnd && endDate >= monthStart)) continue;

      const dedupeKey = `${name}_${startDate}_${endDate}_${category}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      events.push({
        name,
        type: typeLabel,
        start: startDate,
        end: endDate,
        duration: 0,
        comment: caption && caption !== typeLabel ? caption : '',
        category,
        dept: group.name,
        deptId: group.id,
      });
    }
  }

  events.sort((a, b) =>
    String(a.start).localeCompare(String(b.start))
    || String(a.name).localeCompare(String(b.name), 'ru')
    || String(a.type).localeCompare(String(b.type), 'ru')
    || String(a.end).localeCompare(String(b.end)));

  const byCategory = { vacation: 0, sick_leave: 0, timeoff: 0, downtime: 0 };
  const deptMap = new Map();
  const ensureDept = (id) => {
    if (!deptMap.has(id)) {
      const info = groupInfo.get(id) || { id, name: id === SABY_ROOT_DEPT_ID ? SABY_ROOT_NAME : String(id) };
      deptMap.set(id, {
        name: info.name,
        employees: peopleByGroup.get(id) || 0,
        events: 0,
        vacation: 0,
        sick_leave: 0,
        timeoff: 0,
        downtime: 0,
      });
    }
    return deptMap.get(id);
  };
  for (const groupId of peopleByGroup.keys()) ensureDept(groupId);
  for (const e of events) {
    byCategory[e.category] += 1;
    const d = ensureDept(e.deptId);
    d.events += 1;
    d[e.category] += 1;
  }
  const deptStats = [...deptMap.values()].sort((a, b) => b.events - a.events || b.employees - a.employees || a.name.localeCompare(b.name, 'ru'));

  return {
    key: periodKey(year, month),
    year,
    month,
    source,
    capturedAt,
    timestamp: new Date(capturedAt).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'),
    totalEvents: events.length,
    byCategory,
    deptStats,
    events,
  };
}

function matchManager(chiefShort, groupPeople, directory = []) {
  if (!chiefShort) {
    const chief = groupPeople.find((p) => p.isChief);
    return chief ? chief.name : '';
  }
  const parts = String(chiefShort).trim().split(/\s+/);
  const surname = (parts[0] || '').toLowerCase();
  const initials = (parts[1] || '').replace(/\./g, '').toLowerCase();
  const findIn = (list) => {
    const candidates = list.filter((p) => String(p.name).toLowerCase().startsWith(surname));
    const byInitials = candidates.find((p) => {
      const nameParts = String(p.name).toLowerCase().split(/\s+/).slice(1);
      const personInitials = nameParts.map((w) => w[0] || '').join('');
      return initials && personInitials.startsWith(initials);
    });
    return candidates.find((p) => p.isChief) || byInitials || candidates[0] || null;
  };
  return (findIn(groupPeople) || findIn(directory))?.name || chiefShort;
}

const BRANCH_ORDER = {
  'ЭДО': 1,
  'EDI': 2,
  'Подключение роуминга': 3,
  'Премиум поддержка ЭДО, ЭПД и EDI': 4,
  'Администраторы': 5,
  [SABY_ROOT_NAME]: 6,
};

/**
 * Извлекает из ответа WasabyTimetable справочник UUID сотрудника → ФИО/отдел/должность.
 * UUID совпадает с UUID оператора в виджетах контакт-центра, поэтому справочник
 * служит надёжным резервом, когда WidgetOperatorsChats не отдал operator_info.
 */
export function extractPersonDirectoryFromTimetable(data) {
  const items = Array.isArray(data?.result?.d) ? data.result.d : [];
  const deptInfo = buildDeptInfo(items);
  const out = {};
  for (const person of items) {
    if (!Array.isArray(person) || isDeptRow(person)) continue;
    const meta = person[4] && typeof person[4] === 'object' ? person[4] : {};
    const uuid = meta.Person ? String(meta.Person) : '';
    const name = String(person[3] || '').trim();
    if (!uuid || !name) continue;
    const path = pathNodes(person);
    const group = resolveGroupAnchor(path, deptInfo);
    out[uuid] = {
      name,
      dept: group.name || '',
      position: meta.Position ? String(meta.Position) : '',
    };
  }
  return out;
}

/**
 * Строит актуальный реестр сотрудников, сгруппированный по руководителям.
 */
export function buildOrgSnapshot(data, { capturedAt = new Date().toISOString() } = {}) {
  const items = Array.isArray(data?.result?.d) ? data.result.d : [];
  const deptInfo = buildDeptInfo(items);
  const today = new Date().toISOString().slice(0, 10);

  const groupsMap = new Map(); // groupId -> { id, name, chiefShort, branch, people: [] }
  const directory = [];
  for (const person of items) {
    if (!Array.isArray(person) || isDeptRow(person)) continue;
    const name = String(person[3] || '').trim();
    if (!name) continue;
    const meta = person[4] && typeof person[4] === 'object' ? person[4] : {};
    directory.push({ name, isChief: Boolean(meta.IsChief) });
    const path = pathNodes(person);
    const group = resolveGroupAnchor(path, deptInfo);
    if (!groupsMap.has(group.id)) {
      groupsMap.set(group.id, {
        id: group.id,
        name: group.name,
        chiefShort: group.chiefShort,
        branch: group.branch,
        people: [],
      });
    }
    const leaf = path.length ? path[path.length - 1] : { id: SABY_ROOT_DEPT_ID, name: SABY_ROOT_NAME };
    const firedDate = meta.FiredDate ? String(meta.FiredDate) : '';
    groupsMap.get(group.id).people.push({
      id: String(person[2] ?? meta.Person ?? meta.PersonnelNumber ?? `${name}-${groupsMap.get(group.id).people.length}`),
      name,
      position: meta.Position ? String(meta.Position) : '',
      dept: leaf.name,
      deptId: leaf.id,
      isChief: Boolean(meta.IsChief),
      isIntern: path.some((n) => n.name.includes('(стажеры)')),
      firedDate,
      isActive: !firedDate || firedDate > today,
    });
  }

  const groups = [...groupsMap.values()]
    .map((g) => {
      const manager = matchManager(g.chiefShort, g.people, directory);
      const employees = g.people
        .filter((p) => p.isActive)
        .map(({ firedDate, isActive, ...rest }) => rest)
        .sort((a, b) => Number(b.isChief) - Number(a.isChief) || a.name.localeCompare(b.name, 'ru'));
      return {
        id: g.id,
        name: g.name,
        manager,
        managerShort: g.chiefShort || (manager || ''),
        branch: g.branch,
        employees,
      };
    })
    .filter((g) => g.employees.length > 0);

  groups.sort((a, b) => {
    const ao = BRANCH_ORDER[a.branch] ?? 50;
    const bo = BRANCH_ORDER[b.branch] ?? 50;
    if (ao !== bo) return ao - bo;
    const aGroup = a.name.startsWith('Группа ') ? 0 : 1;
    const bGroup = b.name.startsWith('Группа ') ? 0 : 1;
    if (aGroup !== bGroup) return aGroup - bGroup;
    if (aGroup === 0) return a.name.localeCompare(b.name, 'ru');
    return b.employees.length - a.employees.length || a.name.localeCompare(b.name, 'ru');
  });

  const total = groups.reduce((sum, g) => sum + g.employees.length, 0);
  return {
    syncedAt: capturedAt,
    source: 'saby',
    rootDeptId: SABY_ROOT_DEPT_ID,
    total,
    groups,
  };
}

export function saveRawSampleForDebug() {
  // намеренно пусто: сырые ответы Saby содержат персональные данные и не сохраняются
}
