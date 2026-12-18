/**
 * Клиент виджетов контакт-центра Saby для WorkAnalytics.
 *
 * Использует те же cookies, что и синк расписаний (data/saby-session.json);
 * cookies никогда не выводятся в логи и не попадают в сообщения об ошибках.
 *
 * Методы:
 *   Consultation.OperatorsCounters    — счётчики линии и конкретного оператора
 *   Consultation.WidgetOperatorsChats — операторы, in_work_cnt/closed_cnt, ФИО/отдел
 *   Consultation.WidgetListChats      — ID активных чатов: очередь (expired=false)
 *                                       и чаты конкретного оператора (operators=[uuid])
 */
import { loadSabyCookies } from './saby-client.mjs';
import { pad2 } from './history.mjs';
import { CHAT_LINE } from './chats-line.mjs';
import { extractChatEventData } from './chat-arrivals.mjs';

export const CC_URL = 'https://online.saby.ru/contact-center/service/?x_version=26.4234-220';
export const PRODUCT_GROUP_TYPE = 'РекламацияВх';
export const CHANNELS = CHAT_LINE.channels;

const REQUEST_TIMEOUT_MS = 30000;
const RETRY_DELAYS_MS = [400, 1200];

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Текущее время МСК (UTC+3, без перехода на летнее время). */
export function mskNow(date = new Date()) {
  const ms = date.getTime() + 3 * 60 * 60 * 1000;
  const d = new Date(ms);
  const day = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  const ts = `${day} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
  return { day, ts, iso: date.toISOString() };
}

export function previousDay(day) {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function cookieHeader(cookies) {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

function buildHeaders(cookies, method) {
  return {
    accept: 'application/json, text/javascript, */*; q=0.01',
    'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
    'content-type': 'application/json; charset=UTF-8',
    origin: 'https://online.saby.ru',
    referer: 'https://online.saby.ru/page/contact-center',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
    cookie: cookieHeader(cookies),
    'x-adaptive': 'false',
    'x-osversion': 'OSType=Windows;OSVersion=10.0;IsWin11=true',
    'x-requested-with': 'XMLHttpRequest',
    'x-saby-appid': 'd7b1d6a5-e59d-4b03-b823-726fbdc35d09',
    'x-saby-appversion': '26.4234',
    'x-saby-cfgid': '2725babf-70e1-4f04-8e78-1b4272de7b21',
    'x-calledmethod': method,
  };
}

function schemaField(name, type = 'Строка') {
  if (name === 'call_center' || name === 'executor_parent' || name === 'operators' || name === 'Parent' || name === 'period') {
    return { n: name, t: { n: 'Массив', t: 'Строка' } };
  }
  if (name === 'date' || name === 'dateTo') return { n: name, t: 'Дата' };
  if (name === 'expired' || name === 'unread') return { n: name, t: 'Логическое' };
  return { n: name, t: type };
}

const NAV_SCHEMA = [
  { n: 'ЕстьЕще', t: 'Логическое' },
  { n: 'РазмерСтраницы', t: 'Число целое' },
  { n: 'Страница', t: 'Число целое' },
];

async function postJson(method, params, cookies = null) {
  const session = cookies || loadSabyCookies();
  const body = JSON.stringify({ jsonrpc: '2.0', protocol: 7, method, params, id: 1 });
  let lastError = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const res = await fetch(CC_URL, {
        method: 'POST',
        headers: buildHeaders(session, method),
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`${method}: ответ не JSON (HTTP ${res.status})`);
      }
      if (!res.ok || data?.error) {
        const details = data?.error?.details || data?.error?.message || `HTTP ${res.status}`;
        const err = new Error(`${method}: ${String(details).replace(/\s+/g, ' ').slice(0, 220)}`);
        // Ошибки 4xx/валидации повторять бессмысленно
        if (res.status >= 400 && res.status < 500) throw Object.assign(err, { fatal: true });
        throw err;
      }
      return data?.result || {};
    } catch (err) {
      lastError = err;
      if (err?.fatal || attempt === RETRY_DELAYS_MS.length) break;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError || new Error(`${method}: не удалось выполнить запрос`);
}

/* ------------------------------------------------------------------ */
/*  Consultation.OperatorsCounters                                     */
/* ------------------------------------------------------------------ */

function countersFilter(operatorUuid, channels = CHANNELS) {
  return {
    Фильтр: {
      d: [
        operatorUuid,
        null, null, null, null,
        'all',
        null,
        channels,
        null, null,
        [null, null],
        null,
        'in_progress',
        null,
        false,
      ],
      s: [
        { n: 'Operator', t: 'Строка' },
        { n: 'ProductGroupType', t: 'Строка' },
        { n: 'author', t: 'Строка' },
        { n: 'channel_id', t: 'Строка' },
        { n: 'channel_responsible', t: 'Строка' },
        { n: 'chat_category', t: 'Строка' },
        { n: 'client_id', t: 'Строка' },
        schemaField('executor_parent'),
        { n: 'expired', t: 'Строка' },
        { n: 'operators', t: { n: 'Массив', t: 'Строка' } },
        schemaField('period'),
        { n: 'regulation', t: 'Строка' },
        { n: 'status', t: 'Строка' },
        { n: 'status_parent', t: 'Строка' },
        { n: 'unread', t: 'Логическое' },
      ],
      _type: 'record',
      f: 0,
    },
    Сортировка: null,
    Навигация: null,
    ДопПоля: [],
  };
}

function parseCounters(result) {
  const counters = {};
  for (const row of result?.d || []) {
    if (!Array.isArray(row)) continue;
    const name = row[4];
    if (name == null) continue;
    counters[String(name)] = {
      cnt: row[5] == null ? 0 : Number(row[5]) || 0,
      expired: row[6] == null ? 0 : Number(row[6]) || 0,
    };
  }
  return counters;
}

/** Счётчики линии (operatorUuid = null) или личные счётчики оператора. */
export async function fetchCounters(operatorUuid = null, cookies = null, channels = CHANNELS) {
  const result = await postJson('Consultation.OperatorsCounters', countersFilter(operatorUuid, channels), cookies);
  return parseCounters(result);
}

/* ------------------------------------------------------------------ */
/*  Consultation.WidgetOperatorsChats                                  */
/* ------------------------------------------------------------------ */

export async function fetchOperators({ day, yesterday, cookies = null, channels = CHANNELS } = {}) {
  const params = {
    Фильтр: {
      d: [PRODUCT_GROUP_TYPE, [], yesterday || previousDay(day), day, channels],
      s: [
        schemaField('ProductGroupType'),
        schemaField('call_center'),
        schemaField('date'),
        schemaField('dateTo'),
        schemaField('executor_parent'),
      ],
      _type: 'record',
      f: 0,
    },
    Сортировка: {
      d: [[false, 'InWorkCount', true]],
      s: [
        { n: 'l', t: 'Логическое' },
        { n: 'n', t: 'Строка' },
        { n: 'o', t: 'Логическое' },
      ],
      _type: 'recordset',
      f: 0,
    },
    Навигация: { d: [true, 200, 0], s: NAV_SCHEMA, _type: 'record', f: 0 },
    ДопПоля: [],
  };
  const result = await postJson('Consultation.WidgetOperatorsChats', params, cookies);
  const schema = (result.s || []).map((c) => c.n);
  const idx = (name) => schema.indexOf(name);
  const operators = [];
  for (const row of result.d || []) {
    if (!Array.isArray(row)) continue;
    const uuid = row[idx('Оператор')];
    if (!uuid) continue;
    const info = {};
    const rawInfo = row[idx('operator_info')];
    if (rawInfo && Array.isArray(rawInfo.s)) {
      rawInfo.s.forEach((c, i) => { info[c.n] = rawInfo.d?.[i]; });
    }
    operators.push({
      uuid: String(uuid),
      name: info.Fullname ? String(info.Fullname).trim() : String(uuid),
      dept: info.Department ? String(info.Department) : '',
      deptId: info.DepartmentID != null ? String(info.DepartmentID) : '',
      position: info.Position ? String(info.Position) : '',
      personId: info.PrivatePersonID != null ? info.PrivatePersonID : null,
      hasInfo: Boolean(info.Fullname),
      inWork: Number(row[idx('in_work_cnt')]) || 0,
      closed: Number(row[idx('closed_cnt')]) || 0,
    });
  }
  return operators;
}

/* ------------------------------------------------------------------ */
/*  Consultation.WidgetListChats                                       */
/* ------------------------------------------------------------------ */

/**
 * Собирает схемы записей по индексу f по всему ответу: Sbis присылает схему
 * только у первого вхождения записи, у последующих остаётся только f и d.
 */
function collectRecordSchemas(root) {
  const schemas = {};
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (value.f != null && Array.isArray(value.s) && value.s.length && !schemas[value.f]) {
      schemas[value.f] = value.s.map((c) => c.n);
    }
    for (const key of Object.keys(value)) walk(value[key]);
  };
  walk(root);
  return schemas;
}

function recordToObject(record, schemas) {
  if (!record || typeof record !== 'object' || record.d == null) return null;
  const names = Array.isArray(record.s) && record.s.length
    ? record.s.map((c) => c.n)
    : schemas?.[record.f];
  if (!names) return null;
  const out = {};
  names.forEach((name, i) => { out[name] = record.d[i]; });
  return out;
}

/**
 * Закрытые (завершённые) чаты оператора за день по дате закрытия.
 * ByChannelsList с by_close=true и period=[day,day] отдаёт именно «Завершено
 * за сегодня» (до 100 строк за запрос, без обрезки до 20 как у WidgetListChats).
 * Возвращает объекты с ID чата, клиентом, временем закрытия и каналом.
 */
export async function fetchClosedChats({
  operatorUuid, day, cookies = null, limit = 100, channels = CHANNELS,
}) {
  const fields = [
    schemaField('Parent'),
    schemaField('ProductGroupType'),
    schemaField('call_center'),
    schemaField('chat_category'),
    schemaField('date'),
    schemaField('dateTo'),
    schemaField('operators'),
    schemaField('executor_parent'),
    { n: 'by_close', t: 'Логическое' },
    { n: 'period', t: { n: 'Массив', t: 'Дата' } },
  ];
  const values = [
    ['closed'],
    PRODUCT_GROUP_TYPE,
    [],
    'all',
    day,
    day,
    [operatorUuid],
    channels,
    true,
    [day, day],
  ];
  const params = {
    Фильтр: { d: values, s: fields, _type: 'record', f: 0 },
    Сортировка: null,
    Навигация: { d: [true, limit, 0], s: NAV_SCHEMA, _type: 'record', f: 0 },
    ДопПоля: [],
  };
  const result = await postJson('Consultation.ByChannelsList', params, cookies);
  const schema = (result.s || []).map((c) => c.n);
  const idx = (name) => schema.indexOf(name);
  const idIdx = idx('id');
  const uuidIdx = idx('chat_uuid');
  const consIdx = idx('cons');
  const authorIdx = idx('author');
  const schemas = collectRecordSchemas(result);
  const chats = [];
  for (const row of result.d || []) {
    if (!Array.isArray(row)) continue;
    const id = row[idIdx] == null ? '' : String(row[idIdx]);
    if (!/^\d+$/.test(id)) continue;
    const cons = recordToObject(row[consIdx], schemas) || {};
    const author = recordToObject(row[authorIdx], schemas) || {};
    const details = recordToObject(cons.details_info, schemas) || {};
    const session = recordToObject(cons.session_details_info, schemas) || {};
    const channelInfo = recordToObject(cons.channel_info, schemas) || {};
    const client = details.AuthorFIO || session.AuthorFIO || author.Fullname
      || details.ContragentName || session.ContragentName || '';
    const rawAnswerTime = cons.ВремяОтвета;
    const answerTimeSec = rawAnswerTime != null && rawAnswerTime !== '' && Number.isFinite(Number(rawAnswerTime))
      ? Number(rawAnswerTime)
      : null;
    chats.push({
      id,
      uuid: uuidIdx >= 0 && row[uuidIdx] != null ? String(row[uuidIdx]) : '',
      client: String(client || ''),
      counterparty: String(details.ContragentName || session.ContragentName || ''),
      channel: String(channelInfo.ChannelName || ''),
      createdAt: cons.CreateDateTime || cons.ChatCreation || null,
      takenAt: cons.ВзятаВРаботу || null,
      closedAt: cons.Закрыта || null,
      lastMessageAt: cons.ДатаПоследнегоСообщения || cons.LastClientMsgDT || null,
      answerTimeSec,
      operatorUuid: cons.Оператор || operatorUuid,
    });
  }
  chats.sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')));
  return { chats, truncated: Boolean(result.n) };
}

function listChatsParams({
  parents, category = 'all', date, dateTo, operatorUuid = null, expired = null, limit = 100,
  channels = CHANNELS,
}) {
  const fields = [
    'Parent', 'ProductGroupType', 'call_center', 'chat_category', 'date', 'dateTo', 'executor_parent',
  ];
  // executor_parent = линия (папка/каналы) контакт-центра: ограничиваем выборку
  // только выбранной линией, иначе очередь/«Новые» считаются по всем линиям.
  const values = [
    parents, PRODUCT_GROUP_TYPE, [], category, date, dateTo, channels,
  ];
  if (operatorUuid) {
    fields.push('operators');
    values.push([operatorUuid]);
  }
  if (expired !== null) {
    fields.push('expired');
    values.push(Boolean(expired));
  }
  return {
    Фильтр: {
      d: values,
      s: fields.map((n) => schemaField(n)),
      _type: 'record',
      f: 0,
    },
    Сортировка: null,
    Навигация: { d: [true, limit, 0], s: NAV_SCHEMA, _type: 'record', f: 0 },
    ДопПоля: [],
  };
}

function chatDetailsFromRecord(row, idx, schemas, fallback = {}) {
  const cons = recordToObject(row[idx('cons')], schemas) || {};
  const author = recordToObject(row[idx('author')], schemas) || {};
  const details = recordToObject(cons.details_info, schemas) || {};
  const session = recordToObject(cons.session_details_info, schemas) || {};
  const channelInfo = recordToObject(cons.channel_info, schemas) || {};
  const client = details.AuthorFIO || session.AuthorFIO || author.Fullname
    || details.ContragentName || session.ContragentName || '';
  const rawAnswerTime = cons.ВремяОтвета;
  const answerTimeSec = rawAnswerTime != null && rawAnswerTime !== '' && Number.isFinite(Number(rawAnswerTime))
    ? Number(rawAnswerTime)
    : null;
  return {
    client: String(client || ''),
    counterparty: String(details.ContragentName || session.ContragentName || ''),
    channel: String(channelInfo.ChannelName || ''),
    createdAt: cons.CreateDateTime || cons.ChatCreation || null,
    takenAt: cons.ВзятаВРаботу || null,
    closedAt: cons.Закрыта || null,
    lastMessageAt: cons.ДатаПоследнегоСообщения || cons.LastClientMsgDT || null,
    answerTimeSec,
    operatorUuid: cons.Оператор || fallback.operatorUuid || null,
  };
}

function mapChatRows(result) {
  const schema = (result.s || []).map((c) => c.n);
  const idx = (name) => schema.indexOf(name);
  const idIdx = idx('id');
  const parentIdx = idx('Parent');
  const uuidIdx = idx('chat_uuid');
  const answerIdx = idx('answer');
  const schemas = collectRecordSchemas(result);
  return (result.d || [])
    .filter((row) => Array.isArray(row))
    .map((row) => {
      const id = row[idIdx] == null ? '' : String(row[idIdx]);
      const parent = parentIdx >= 0 && row[parentIdx] != null ? String(row[parentIdx]) : '';
      const base = {
        id,
        uuid: uuidIdx >= 0 && row[uuidIdx] != null ? String(row[uuidIdx]) : '',
        parent,
        answer: answerIdx >= 0 ? Boolean(row[answerIdx]) : false,
      };
      const detail = chatDetailsFromRecord(row, idx, schemas, {});
      return {
        ...base,
        client: detail.client,
        counterparty: detail.counterparty,
        channel: detail.channel,
        createdAt: detail.createdAt,
        takenAt: detail.takenAt,
        closedAt: detail.closedAt,
        lastMessageAt: detail.lastMessageAt,
        answerTimeSec: detail.answerTimeSec,
      };
    })
    .filter((c) => /^\d+$/.test(c.id) && ['queue', 'unanswered', 'answered', 'closed'].includes(c.parent));
}

/**
 * Текущая непустая очередь: фильтр expired=false даёт именно активные
 * (не просроченные) чаты очереди; при лимите 100 список приходит целиком.
 */
export async function fetchQueueChats({
  day, cookies = null, limit = 100, channels = CHANNELS,
} = {}) {
  const params = listChatsParams({
    parents: ['queue'],
    category: 'all',
    date: day,
    dateTo: day,
    expired: false,
    limit,
    channels,
  });
  const result = await postJson('Consultation.WidgetListChats', params, cookies);
  return mapChatRows(result);
}

/** Активные чаты конкретного оператора (queue/unanswered/answered). */
export async function fetchOperatorChats({
  operatorUuid, day, cookies = null, limit = 100, channels = CHANNELS,
}) {
  const params = listChatsParams({
    parents: ['queue', 'unanswered', 'answered'],
    category: 'all',
    date: day,
    dateTo: day,
    operatorUuid,
    limit,
    channels,
  });
  const result = await postJson('Consultation.WidgetListChats', params, cookies);
  return mapChatRows(result);
}

/* ------------------------------------------------------------------ */
/*  Consultation.EventsList — момент передачи/поступления в линию      */
/* ------------------------------------------------------------------ */

/**
 * Сырой ответ Consultation.EventsList (схемы/записи Saby) для чата.
 * includeHidden=true возвращает и скрытые служебные типы (оценки, ссылки и т.п.).
 */
export async function fetchChatRawEvents({ chatUuid, cookies = null, includeHidden = false } = {}) {
  const uuid = String(chatUuid || '').trim();
  if (!uuid) return null;
  const params = {
    Фильтр: {
      d: [
        true, false, uuid, true, uuid, false,
        includeHidden
          ? []
          : ['link_doc_claim', 'rate_answer', 'rate_response', 'rate_request', 'uni_link_doc', 'rate_message'],
        true,
      ],
      s: [
        { t: 'Логическое', n: 'appendLikes' },
        { t: 'Логическое', n: 'attach_previous' },
        { t: 'Строка', n: 'chat' },
        { t: 'Логическое', n: 'closed_from_begin' },
        { t: 'Строка', n: 'fromTheme' },
        { t: 'Логическое', n: 'from_begin' },
        { t: { n: 'Массив', t: 'Строка' }, n: 'hiddenServiceMessageTypes' },
        { t: 'Логическое', n: 'separate' },
      ],
      _type: 'record',
      f: 0,
    },
    Сортировка: null,
    Навигация: {
      d: ['backward', true, 300, null],
      s: [
        { t: 'Строка', n: 'Direction' },
        { t: 'Логическое', n: 'HasMore' },
        { t: 'Число целое', n: 'Limit' },
        { t: 'Запись', n: 'Position' },
      ],
      _type: 'record',
      f: 0,
    },
    ДопПоля: [],
  };
  return postJson('Consultation.EventsList', params, cookies);
}

/**
 * Возвращает AssignedToQueueDT для чата (момент назначения в очередь;
 * для чата, переданного на 2-ю линию, — время поступления в линию 2-й ступени).
 */
export async function fetchChatEvents({ chatUuid, cookies = null } = {}) {
  const uuid = String(chatUuid || '').trim();
  if (!uuid) return null;
  const result = await fetchChatRawEvents({ chatUuid: uuid, cookies, includeHidden: false });
  return extractChatEventData(result, uuid);
}

/** Возвращает только AssignedToQueueDT (для совместимости/разовых проверок). */
export async function fetchChatArrival({ chatUuid, cookies = null } = {}) {
  const data = await fetchChatEvents({ chatUuid, cookies });
  return data?.assignedToQueueAt || null;
}

/** Параллельный запуск промисов с ограничением concurrency. */
export async function mapLimit(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}
