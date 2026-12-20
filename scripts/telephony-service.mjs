/**
 * Живые данные раздела «Телефония» из Saby (страница /page/telephony-employees).
 *
 * Использует ту же сессию Saby, что и остальные синхронизации (data/saby-session.json):
 *   - CallCenter.EmplList       — дерево звонковых групп/линий и операторов со статусами;
 *   - CallCenter.GetWaitingClients — очередь и время ожидания по каждой линии.
 *
 * Корневая звонковая группа «ЭДО» (2270) соответствует странице telephony-employees:
 * под ней находятся 1-я линия ЭДО, 2-я линия Интеграционные решения, 2-я линия ЭДО и БП,
 * а также папка «Стажеры» с дочерними линиями (Интеграция, Контрагент не видит отправленный
 * вами документ, Поиск документа, Работа с МЧД, Роуминг).
 */
import { loadSabyCookies } from './saby-client.mjs';

export const TELEPHONY_SOURCE_URL = 'https://online.saby.ru/page/telephony-employees';
export const TELEPHONY_ROOT_CALL_CENTER_ID = 2270; // «ЭДО» в дереве звонковых групп Saby
const SABY_SERVICE_URL = 'https://online.saby.ru/service/?x_version=26.6213-98.2';
const SABY_TELEPHONY_SERVICE_URL = 'https://online.saby.ru/telephony/service/?x_version=26.6213-98.2';
const SABY_APP_ID = 'd7b1d6a5-e59d-4b03-b823-726fbdc35d09';
const SABY_APP_VERSION = '26.6213';
const SABY_CFG_ID = '2725babf-70e1-4f04-8e78-1b4272de7b21';
const REQUEST_TIMEOUT_MS = 30000;
const EMPL_PAGE_SIZE = 100;

const PHONE_STATE = {
  AVAILABLE: 1,
  NOT_AVAILABLE: 3,
  INCOMING_CALL: 4,
  OUTGOING_CALL: 5,
  PAUSE: 6,
  ERROR: -1,
};

export function statusFromPhoneState(value) {
  const state = Number(value);
  if (state === PHONE_STATE.INCOMING_CALL) {
    return { key: 'incoming', label: 'На звонке · отвечает', short: 'Отвечает', tone: 'blue', onCall: true };
  }
  if (state === PHONE_STATE.OUTGOING_CALL) {
    return { key: 'outgoing', label: 'На звонке · звонит', short: 'Звонит', tone: 'blue', onCall: true };
  }
  if (state === PHONE_STATE.AVAILABLE) {
    return { key: 'available', label: 'Доступен', short: 'Доступен', tone: 'green', onCall: false };
  }
  if (state === PHONE_STATE.PAUSE) {
    return { key: 'paused', label: 'На паузе', short: 'На паузе', tone: 'amber', onCall: false };
  }
  if (state === PHONE_STATE.ERROR) {
    return { key: 'error', label: 'Ошибка телефонии', short: 'Ошибка', tone: 'red', onCall: false };
  }
  if (state === PHONE_STATE.NOT_AVAILABLE || state === 0) {
    // 0 (PausedOrEmpty) в Saby — оператор не на линии/без активного телефона.
    return { key: 'unavailable', label: 'Недоступен', short: 'Недоступен', tone: 'neutral', onCall: false };
  }
  return { key: 'unknown', label: 'Нет данных', short: 'Нет данных', tone: 'neutral', onCall: false };
}

function cookieHeader(cookies) {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

function moscowStamp(date = new Date()) {
  const ms = date.getTime() + 3 * 60 * 60 * 1000;
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}.000000+03`;
}

/**
 * Декодер типизированных JSON-ответов Saby (record/recordset с общими схемами по f).
 */
function createSabyDecoder() {
  const schemas = new Map();
  function decode(val, depth = 0) {
    if (depth > 14) return val;
    if (Array.isArray(val)) return val.map((v) => decode(v, depth + 1));
    if (!val || typeof val !== 'object') return val;
    if (val._type === 'recordset') {
      if (Array.isArray(val.s) && val.f != null) schemas.set(val.f, val.s);
      const schema = Array.isArray(val.s) ? val.s : (val.f != null ? schemas.get(val.f) : null);
      return (val.d || []).map((row) => {
        if (!Array.isArray(row) || !schema) return decode(row, depth + 1);
        const obj = {};
        schema.forEach((col, i) => { obj[col.n] = decode(row[i], depth + 1); });
        return obj;
      });
    }
    if (Array.isArray(val.s) && val.f != null) schemas.set(val.f, val.s);
    const schema = Array.isArray(val.s) ? val.s : (val.f != null ? schemas.get(val.f) : null);
    if (schema && 'd' in val && (val._type === 'record' || val._type === 'recordset' || Array.isArray(val.d))) {
      if (val._type !== 'record' && Array.isArray(val.d) && Array.isArray(val.d[0]) && Array.isArray(val.s)) {
        return val.d.map((row) => {
          const obj = {};
          schema.forEach((col, i) => { obj[col.n] = decode(row[i], depth + 1); });
          return obj;
        });
      }
      const obj = {};
      schema.forEach((col, i) => { obj[col.n] = decode(Array.isArray(val.d) ? val.d[i] : undefined, depth + 1); });
      return obj;
    }
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = decode(v, depth + 1);
    return out;
  }
  return decode;
}

async function sabyRpc(method, params, { url, cookies }) {
  const headers = {
    accept: 'application/json, text/javascript, */*; q=0.01',
    'accept-language': 'ru-RU;q=0.8,en-US;q=0.5,en;q=0.3',
    'content-type': 'application/json; charset=UTF-8',
    referer: TELEPHONY_SOURCE_URL,
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    cookie: cookieHeader(cookies),
    'x-adaptive': 'false',
    'x-requested-with': 'XMLHttpRequest',
    'x-saby-appid': SABY_APP_ID,
    'x-saby-appversion': SABY_APP_VERSION,
    'x-saby-cfgid': SABY_CFG_ID,
    'x-lastmodification': moscowStamp(),
    'x-calledmethod': method,
    'x-originalmethodname': Buffer.from(method, 'utf8').toString('base64'),
  };
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', protocol: 7, method, params, id: 1 }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Saby ${method}: HTTP ${res.status} ${text.slice(0, 160).replace(/\s+/g, ' ')}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Saby ${method}: ответ не JSON (${text.slice(0, 120).replace(/\s+/g, ' ')})`);
  }
  if (data?.error) {
    throw new Error(`Saby ${method}: ${data.error.message || JSON.stringify(data.error).slice(0, 160)}`);
  }
  if (!data || !data.result) throw new Error(`Saby ${method}: пустой ответ`);
  return data.result;
}

function navigationPayload(size, page = 0) {
  return {
    d: [true, Number(size), Number(page)],
    s: [
      { t: 'Логическое', n: 'ЕстьЕще' },
      { t: 'Число целое', n: 'РазмерСтраницы' },
      { t: 'Число целое', n: 'Страница' },
    ],
    _type: 'record',
    f: 0,
  };
}

function emplListParams(compositeParent, size, page) {
  return {
    'Фильтр': {
      d: [[], true, compositeParent],
      s: [
        { t: { n: 'Массив', t: 'Строка' }, n: 'call_center' },
        { t: 'Логическое', n: 'check_main_agent' },
        { t: 'Строка', n: 'composite_parent' },
      ],
      _type: 'record',
      f: 0,
    },
    'Сортировка': null,
    'Навигация': navigationPayload(size, page),
    'ДопПоля': [],
  };
}

async function fetchEmplChildren(compositeParent, cookies) {
  const rows = [];
  for (let page = 0; page < 20; page += 1) {
    const result = await sabyRpc(
      'CallCenter.EmplList',
      emplListParams(compositeParent, EMPL_PAGE_SIZE, page),
      { url: SABY_SERVICE_URL, cookies },
    );
    const decode = createSabyDecoder();
    const batch = decode(result);
    if (Array.isArray(batch)) rows.push(...batch);
    const hasMore = Boolean(result?.n);
    if (!hasMore || !Array.isArray(batch) || batch.length === 0) break;
  }
  return rows;
}

async function fetchLineQueue(lineId, lineCounters, cookies) {
  let waiting = Number(lineCounters?.waiting) || 0;
  let avgWaitSec = null;
  let maxWaitSec = null;
  let activeCalls = false;
  try {
    const result = await sabyRpc('CallCenter.GetWaitingClients', {
      'Фильтр': {
        d: [[Number(lineId)]],
        s: [{ t: { n: 'Массив', t: 'Число целое' }, n: 'call_center' }],
        _type: 'record',
        f: 0,
      },
      'Сортировка': null,
      'Навигация': navigationPayload(1, 0),
      'ДопПоля': [],
    }, { url: SABY_TELEPHONY_SERVICE_URL, cookies });
    const decode = createSabyDecoder();
    const rows = decode({ ...result, _type: 'recordset', s: result.s });
    const meta = result?.r ? decode(result.r) : null;
    if (meta) {
      if (meta.total_wait != null) waiting = Number(meta.total_wait) || 0;
      if (meta.avg_wait != null) avgWaitSec = Number(meta.avg_wait) || 0;
      activeCalls = Boolean(meta.active_calls);
    }
    if (Array.isArray(rows) && rows.length) {
      const first = rows[0];
      const max = Number(first?.max_wait ?? first?.wait);
      if (Number.isFinite(max)) maxWaitSec = max;
    }
  } catch {
    // Если очередь по линии недоступна, оставляем счётчик из EmplList и пустое время.
  }
  return { waiting, avgWaitSec, maxWaitSec, activeCalls };
}

async function collectLineOperators(lineId, cookies, warnings) {
  const operators = new Map();
  const visited = new Set();
  async function walk(compositeParent, depth = 0) {
    if (depth > 6 || visited.has(compositeParent)) return;
    visited.add(compositeParent);
    let rows = [];
    try {
      rows = await fetchEmplChildren(compositeParent, cookies);
    } catch (err) {
      warnings.push(`Не удалось загрузить операторов ${compositeParent}: ${err.message}`);
      return;
    }
    for (const row of rows) {
      const ins = row?.ins && typeof row.ins === 'object' ? row.ins : null;
      if (ins && ins.uuid) {
        const uuid = String(ins.uuid);
        if (!operators.has(uuid)) {
          const status = statusFromPhoneState(ins.phone_state);
          operators.set(uuid, {
            uuid,
            name: String(ins.name || ins.title || 'Оператор').trim(),
            fullName: String(ins.title || ins.name || '').trim(),
            position: String(ins.position || '').trim(),
            department: String(ins.department || '').trim(),
            phone: String(ins.phone_formatted || ins.phone || '').trim(),
            phoneStateRaw: Number.isFinite(Number(ins.phone_state)) ? Number(ins.phone_state) : null,
            statusKey: status.key,
            statusLabel: status.label,
            statusTone: status.tone,
            onCall: status.onCall,
          });
        }
        continue;
      }
      const canExpand = row && row.composite_id
        && row.composite_id !== compositeParent
        && row.have_childs !== false
        && (row.have_childs === true || row['parent@'] === true || row.is_call_center);
      if (canExpand) await walk(String(row.composite_id), depth + 1);
    }
  }
  await walk(`c:${lineId}`, 0);
  return [...operators.values()];
}

async function mapLimit(items, limit, iteratee) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await iteratee(items[index], index);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function summarizeOperators(operators) {
  const counts = {
    total: operators.length,
    onCall: 0,
    incoming: 0,
    outgoing: 0,
    available: 0,
    paused: 0,
    unavailable: 0,
    error: 0,
    unknown: 0,
  };
  for (const op of operators) {
    if (op.statusKey === 'incoming') counts.incoming += 1;
    else if (op.statusKey === 'outgoing') counts.outgoing += 1;
    else if (op.statusKey === 'available') counts.available += 1;
    else if (op.statusKey === 'paused') counts.paused += 1;
    else if (op.statusKey === 'error') counts.error += 1;
    else if (op.statusKey === 'unknown') counts.unknown += 1;
    else counts.unavailable += 1;
    if (op.onCall) counts.onCall += 1;
  }
  return counts;
}

const STATUS_SORT_ORDER = {
  incoming: 0,
  outgoing: 1,
  paused: 2,
  available: 3,
  error: 4,
  unavailable: 5,
  unknown: 6,
};

async function fetchLinesTree(cookies) {
  const lines = [];
  async function walk(parentComposite, folderTitle, depth = 0) {
    if (depth > 5) return;
    const rows = await fetchEmplChildren(parentComposite, cookies);
    for (const row of rows) {
      if (row?.is_queue) {
        lines.push({
          id: Number(row.id),
          title: String(row.title || row.counters?.title || `Линия ${row.id}`).trim(),
          number: String(row.counters?.number || row.number || '').trim(),
          folder: folderTitle || '',
          counters: row.counters || {},
        });
      } else if (row && row.composite_id && row.have_childs !== false
        && (row.have_childs === true || row['parent@'] === true || row.is_call_center)) {
        await walk(String(row.composite_id), String(row.title || folderTitle || '').trim(), depth + 1);
      }
    }
  }
  await walk(`c:${TELEPHONY_ROOT_CALL_CENTER_ID}`, '', 0);
  return lines;
}

export async function loadTelephonyData() {
  const cookies = loadSabyCookies();
  const warnings = [];
  const linesRaw = await fetchLinesTree(cookies);
  if (!linesRaw.length) throw new Error('В Saby не найдены линии телефонии для звонковой группы «ЭДО»');

  const lines = await mapLimit(linesRaw, 4, async (line) => {
    const [operators, queue] = await Promise.all([
      collectLineOperators(line.id, cookies, warnings),
      fetchLineQueue(line.id, line.counters, cookies),
    ]);
    const sortedOperators = [...operators].sort((a, b) => {
      const sa = STATUS_SORT_ORDER[a.statusKey] ?? 99;
      const sb = STATUS_SORT_ORDER[b.statusKey] ?? 99;
      return sa - sb || a.name.localeCompare(b.name, 'ru');
    });
    return {
      id: line.id,
      title: line.title,
      number: line.number,
      folder: line.folder,
      counts: summarizeOperators(sortedOperators),
      queue,
      operators: sortedOperators,
    };
  });

  // Стабильный порядок: основные линии корня, затем папка «Стажеры» и её линии.
  const orderedLines = [
    ...lines.filter((line) => !line.folder),
    ...lines.filter((line) => line.folder === 'Стажеры'),
    ...lines.filter((line) => line.folder && line.folder !== 'Стажеры'),
  ];

  const uniqueOperators = new Map();
  for (const line of orderedLines) {
    for (const op of line.operators) {
      if (!uniqueOperators.has(op.uuid)) uniqueOperators.set(op.uuid, op);
    }
  }
  const summaryCounts = summarizeOperators([...uniqueOperators.values()]);
  const queueLines = orderedLines.map((line) => line.queue).filter(Boolean);
  const waitValuesAvg = queueLines
    .map((q) => q.avgWaitSec)
    .filter((v) => v != null && Number.isFinite(Number(v)) && Number(v) > 0);
  const waitValuesMax = queueLines
    .map((q) => q.maxWaitSec)
    .filter((v) => v != null && Number.isFinite(Number(v)) && Number(v) > 0);

  return {
    ok: true,
    sourceUrl: TELEPHONY_SOURCE_URL,
    fetchedAt: new Date().toISOString(),
    root: { id: TELEPHONY_ROOT_CALL_CENTER_ID, title: 'ЭДО' },
    summary: {
      lines: orderedLines.length,
      ...summaryCounts,
      clientsWaiting: queueLines.reduce((sum, q) => sum + (Number(q.waiting) || 0), 0),
      avgWaitSec: waitValuesAvg.length
        ? Math.round(waitValuesAvg.reduce((sum, v) => sum + Number(v), 0) / waitValuesAvg.length)
        : null,
      maxWaitSec: waitValuesMax.length ? Math.max(...waitValuesMax.map(Number)) : null,
    },
    lines: orderedLines,
    warnings: [...new Set(warnings)].slice(0, 10),
  };
}
