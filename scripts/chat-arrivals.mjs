/**
 * Кэш моментов поступления чатов в линию 2-й ступени и истории сессий консультации.
 *
 * Saby в карточке консультации хранит в session_details_info поле
 * `AssignedToQueueDT` — время последнего назначения чата в очередь (для чата,
 * переданного на 2-ю линию, это и есть момент передачи в линию). Поле и
 * полный таймлайн служебных событий (передачи, взятие в работу, возобновления,
 * закрытия, сообщения) доступны через Consultation.EventsList; кэшируем
 * UUID → время/таймлайн, чтобы не запрашивать события одного и того же чата
 * на каждом минутном сборе.
 */
import path from 'node:path';
import { DATA_DIR, readJsonFile, writeJsonFile } from './history.mjs';

export const CHAT_ARRIVALS_FILE = path.join(DATA_DIR, 'chat-line-arrivals.json');
// Версия/лимит выгрузки EventsList: при изменении парсера старые записи кэша
// перезапрашиваются один раз.
// v9: сервисные auto_reply различаются по тексту — «Жду вашу обратную связь» /
// «Жду вашего ответа» (ждём клиента) vs «Спасибо за ожидание…» / «Сейчас чат
// загружен…» (уведомление о нагрузке, относится к ответу оператора).
export const CHAT_TIMELINE_VERSION = 9;
export const CHAT_TIMELINE_LIMIT = 300;

/** Плоский текст из rich-дерева Saby (массивы/объекты/строки). */
export function richNodePlainText(node) {
  const parts = [];
  const walk = (value) => {
    if (value == null) return;
    if (typeof value === 'string') { parts.push(value); return; }
    if (typeof value === 'number' || typeof value === 'boolean') { parts.push(String(value)); return; }
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    if (typeof value === 'object') {
      // Узлы-атрибуты rich-текста содержат служебные поля (version/textstyle) —
      // берём только значения, похожие на текст, либо вложенные узлы.
      for (const [key, val] of Object.entries(value)) {
        if (key === 'version' || key === 'textstyle' || key === 'color' || key === 'href') continue;
        walk(val);
      }
    }
  };
  walk(node);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Оставляет только реальные уведомления «Ждали клиента»: тип wait_client
 * («Жду вашу обратную связь» / «Жду вашего ответа»), после которых в чате был
 * ответ клиента. Уведомления о нагрузке и «хвостовые» уведомления после
 * последнего сообщения оператора перед закрытием не учитываются.
 */
export function filterEffectiveAutoReplyEvents(events = []) {
  const list = Array.isArray(events) ? events : [];
  const hasRoleInfo = list.some((ev) => ev && typeof ev.role === 'string' && ev.role);
  const clientTimes = list
    .filter((ev) => (
      ev
      && /клиент/i.test(String(ev.role || ''))
      && String(ev.text || '').trim()
      && Number.isFinite(Number(ev.atMs))
    ))
    .map((ev) => Number(ev.atMs));
  return list.filter((ev) => {
    if (!ev) return false;
    const isAuto = ev.serviceType === 'auto_reply' || ev.type === 'auto_reply';
    if (!isAuto) return false;
    if (ev.autoReplyKind === 'load' || ev.type === 'auto_reply_load') return false;
    if (!ev.autoReplyKind) {
      const kind = classifyAutoReplyNotification({ text: String(ev.text || ev.autoReplyText || '') });
      if (kind === 'load') return false;
    }
    const atMs = Number(ev.atMs);
    if (Number.isFinite(atMs) && hasRoleInfo) {
      return clientTimes.some((t) => t > atMs);
    }
    return true;
  });
}

/**
 * Классификация сервисного auto_reply Saby:
 *   wait_client — «Жду вашу обратную связь.» / «Жду вашего ответа» — Saby
 *      напоминает клиенту ответить; это ожидание клиента (наш маркер «Ждали
 *      клиента»).
 *   load — «Спасибо за ожидание. Время ответа увеличено из-за высокой
 *      нагрузки!» / «Сейчас чат загружен, и время ответа может быть больше
 *      обычного. Спасибо за понимание!» — уведомление относится к ответу
 *      оператора (мы просим клиента подождать), не считается ожиданием клиента.
 */
export function classifyAutoReplyNotification({ text = '', keys = null } = {}) {
  const s = String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  if (/жду\s+ваш[а-я]*\s+(обратн[а-я]*\s+связ[а-я]*|ответ[а-я]*)/.test(s)
    || /ждем\s+ваш[а-я]*\s+(обратн[а-я]*\s+связ[а-я]*|ответ[а-я]*)/.test(s)) {
    return 'wait_client';
  }
  if (/спасибо\s+за\s+ожидание|время\s+ответа\s+(увеличено|может\s+быть)|высокой\s+нагрузк|чат\s+загружен|спасибо\s+за\s+понимание/.test(s)) {
    return 'load';
  }
  const k = keys && typeof keys === 'object' ? keys : {};
  // Уведомления клиенту адресные (есть receiver_uuid), уведомления о нагрузке —
  // только от отправителя-робота (sender_uuid).
  if (k.receiver_uuid) return 'wait_client';
  return 'load';
}

export function loadChatArrivals() {
  const data = readJsonFile(CHAT_ARRIVALS_FILE, null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  return data;
}

export function saveChatArrivals(data) {
  writeJsonFile(CHAT_ARRIVALS_FILE, data || {});
}

export function assignedToQueueAtOf(chat, arrivals = null) {
  const direct = chat?.assignedToQueueAt ? String(chat.assignedToQueueAt).trim() : '';
  if (direct) return direct;
  const uuid = chat?.uuid ? String(chat.uuid).trim() : '';
  const cached = uuid && arrivals ? arrivals[uuid]?.assignedToQueueAt : null;
  return cached ? String(cached).trim() : null;
}

function findAssignedToQueueDeep(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 10) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findAssignedToQueueDeep(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'AssignedToQueueDT')) {
    const v = value.AssignedToQueueDT;
    if (v != null && String(v).trim()) return String(v).trim();
  }
  for (const v of Object.values(value)) {
    const found = findAssignedToQueueDeep(v, depth + 1);
    if (found) return found;
  }
  return null;
}

function findQueueInfoObject(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 12) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findQueueInfoObject(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'AssignedToQueueDT')) return value;
  for (const v of Object.values(value)) {
    const found = findQueueInfoObject(v, depth + 1);
    if (found) return found;
  }
  return null;
}

function parseStampMs(value) {
  if (value == null) return null;
  let s = String(value).trim().replace(' ', 'T');
  if (!s) return null;
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function mskStampFromMs(ms) {
  const d = new Date(ms + 3 * 60 * 60 * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} `
    + `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}+03`;
}

function collectRecordSchemas(root) {
  const schemas = {};
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (value.f != null && Array.isArray(value.s) && value.s.length && !schemas[value.f]) {
      schemas[value.f] = value.s.map((c) => c?.n);
    }
    for (const key of Object.keys(value)) walk(value[key]);
  };
  walk(root);
  return schemas;
}

function decodeValue(value, schemas, depth = 0) {
  if (depth > 14) return value;
  if (Array.isArray(value)) return value.map((v) => decodeValue(v, schemas, depth + 1));
  if (!value || typeof value !== 'object') return value;
  if (value.f != null && Array.isArray(value.d)) {
    const names = (Array.isArray(value.s) && value.s.length
      ? value.s.map((c) => c?.n)
      : schemas[value.f]) || null;
    if (names && value.d.length <= names.length) {
      const out = {};
      names.forEach((name, i) => { out[name] = decodeValue(value.d[i], schemas, depth + 1); });
      return out;
    }
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) out[key] = decodeValue(val, schemas, depth + 1);
  return out;
}

/** Достаёт AssignedToQueueDT из ответа Consultation.EventsList для нужного чата. */
export function extractAssignedToQueueAt(result, chatUuid) {
  const rows = Array.isArray(result?.d) ? result.d : [];
  const names = Array.isArray(result?.s) ? result.s.map((c) => c?.n) : [];
  const target = String(chatUuid || '').trim().toLowerCase();
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const obj = {};
    names.forEach((name, i) => { obj[name] = row[i]; });
    const rowChat = obj.chat != null ? String(obj.chat).trim().toLowerCase() : '';
    if (target && rowChat && rowChat !== target) continue;
    const found = findAssignedToQueueDeep(obj.head) || findAssignedToQueueDeep(obj.session);
    if (found) return found;
  }
  for (const container of [result?.r, result?.m]) {
    const found = findAssignedToQueueDeep(container);
    if (found) return found;
  }
  return findAssignedToQueueDeep(result);
}

/**
 * Разбирает EventsList в компактный таймлайн служебных событий и сообщений
 * по конкретному чату (без чужих/старых чатов клиента).
 */
export function extractChatEventData(result, chatUuid, { includeText = false } = {}) {
  const target = String(chatUuid || '').trim().toLowerCase();
  const schemas = collectRecordSchemas(result);
  const names = Array.isArray(result?.s) ? result.s.map((c) => c?.n) : [];
  const decodedRows = (Array.isArray(result?.d) ? result.d : [])
    .filter((row) => Array.isArray(row))
    .map((row) => {
      const obj = {};
      names.forEach((name, i) => { obj[name] = decodeValue(row[i], schemas); });
      return obj;
    })
    .filter((row) => {
      const rowChat = row.chat != null ? String(row.chat).trim().toLowerCase() : '';
      return !target || !rowChat || rowChat === target;
    });

  let headDetails = null;
  for (const row of decodedRows) {
    if (row.type !== 'head') continue;
    const info = findQueueInfoObject(row.head) || findQueueInfoObject(row.session);
    if (info) { headDetails = info; break; }
  }
  if (!headDetails) {
    try {
      const decodedR = decodeValue(result?.r, schemas);
      const info = findQueueInfoObject(decodedR);
      if (info) headDetails = info;
    } catch { /* ignore */ }
  }
  if (!headDetails) headDetails = findQueueInfoObject(result);
  const assignedToQueueAt = headDetails?.AssignedToQueueDT != null
    ? String(headDetails.AssignedToQueueDT).trim()
    : null;

  const events = [];
  for (const row of decodedRows) {
    if (row.type !== 'theme') continue;
    const theme = row.theme;
    if (!theme || typeof theme !== 'object') continue;
    const at = theme.datetime || row.dt;
    const atMs = parseStampMs(at);
    if (atMs == null) continue;
    const obj = theme.object && typeof theme.object === 'object' ? theme.object : {};
    const st = obj.serviceType ? String(obj.serviceType) : '';
    const keys = obj.serviceMessageKeys || obj.serviceMessageByOtherParticipantsKeys || {};
    const base = { at: String(at), atMs };
    if (st === 'reassign_to_channel_queue') {
      events.push({
        ...base,
        type: 'line_transfer',
        channelResponsible: keys.channel_responsible != null ? String(keys.channel_responsible) : null,
      });
      const last = obj.last_msg_object;
      if (last && last.serviceType === 'add_operator') {
        const lk = last.serviceMessageKeys || {};
        events.push({
          ...base,
          type: 'take',
          grouped: true,
          uuid: lk.receiver_uuid || lk.sender_uuid || null,
          name: lk.name || '',
        });
      }
      continue;
    }
    if (st === 'add_operator') {
      const selfUuid = keys.receiver_uuid || keys.sender_uuid || theme.person || null;
      events.push({
        ...base,
        type: 'take',
        uuid: selfUuid,
        name: keys.name || theme.personName || '',
      });
      // Saby группирует несколько служебных сообщений в одну строку: в
      // last_msg_object может лежать более позднее «<другой оператор> взял чат
      // в работу», которое иначе теряется (оператор сегмента определяется неверно).
      const last = obj.last_msg_object;
      if (last && last.serviceType === 'add_operator') {
        const lk = last.serviceMessageKeys || last.serviceMessageByOtherParticipantsKeys || {};
        const lu = lk.receiver_uuid || lk.sender_uuid || null;
        if (lu && String(lu).toLowerCase() !== String(selfUuid || '').toLowerCase()) {
          events.push({
            ...base,
            type: 'take',
            grouped: true,
            uuid: lu,
            name: lk.name || '',
          });
        }
      }
      continue;
    }
    if (st === 'reassign_operator') {
      events.push({
        ...base,
        type: 'reassign',
        fromUuid: keys.sender_uuid || null,
        fromName: keys.sender || '',
        toUuid: keys.receiver_uuid || null,
        toName: keys.target || keys.name || theme.recipientNames?.[0] || '',
      });
      continue;
    }
    if (st === 'back_to_queue' || st === 'return_to_queue' || st === 'reassign_to_queue') {
      // Оператор вернул чат в очередь: закрываем его сегмент в момент возврата,
      // чтобы время реакции следующего оператора считалось от постановки в очередь,
      // а не от взятия (иначе получалось 0 сек).
      events.push({
        ...base,
        type: 'queue_return',
        uuid: keys.sender_uuid || keys.receiver_uuid || theme.person || null,
        name: keys.name || theme.personName || '',
      });
      continue;
    }
    if (st === 'reopen_consultation') {
      events.push({ ...base, type: 'reopen' });
      continue;
    }
    if (st === 'auto_reply') {
      // Сервисные auto_reply Saby бывают двух видов:
      //  - «Жду вашу обратную связь» / «Жду вашего ответа» — ждём клиента,
      //    это маркер «Ждали клиента»;
      //  - «Спасибо за ожидание. Время ответа увеличено из-за высокой нагрузки!»
      //    и «Сейчас чат загружен…» — уведомление о нашей загрузке, не ожидание
      //    клиента (в расчёт маркера не входит).
      const serviceText = richNodePlainText(
        obj.serviceMessage ?? obj.serviceMessageBySender ?? obj.serviceMessageByOtherParticipants ?? '',
      );
      const autoReplyKind = classifyAutoReplyNotification({ text: serviceText, keys });
      events.push({
        ...base,
        type: autoReplyKind === 'wait_client' ? 'auto_reply' : 'auto_reply_load',
        autoReplyKind,
        serviceText,
      });
      continue;
    }
    if (
      st === 'consultation_tail'
      || st === 'robot_close_consultation'
      || /^close/i.test(st)
      || /(^|_)close_/i.test(st)
    ) {
      events.push({ ...base, type: 'close', robot: st === 'robot_close_consultation' });
      continue;
    }
    if (!st) {
      const hasText = typeof theme.text === 'string' && theme.text.length > 0;
      const hasFiles = Array.isArray(theme.files) && theme.files.length > 0;
      if (hasText || hasFiles) {
        events.push({
          ...base,
          type: 'message',
          person: theme.person ? String(theme.person) : null,
          name: theme.personName ? String(theme.personName) : '',
          // Подразделение/линия автора сообщения (например, «2ая линия Госсистемы»
          // или «1ая линия Saby TMS»): нужно, чтобы не приписывать операторов
          // другой линии к нашей сессии после передачи чата в другую линию.
          place: theme.personPlaceName ? String(theme.personPlaceName) : '',
          robot: Boolean(theme.personIsRobot),
          ...(includeText ? { text: richNodePlainText(theme.text) } : {}),
        });
      }
    }
  }

  // Сгруппированное служебное «X взяла чат в работу» (last_msg_object) не имеет
  // собственной даты в теме — уточняем по историческим полям карточки сессии
  // (например, third_line_operator_chat_taken), если они есть рядом по времени.
  const boundaryTimes = events
    .filter((e) => e.type !== 'take' && e.type !== 'message')
    .map((e) => e.atMs);
  for (const ev of events) {
    if (!(ev.type === 'take' && ev.grouped) || !headDetails) continue;
    const candidates = [];
    for (const [key, value] of Object.entries(headDetails)) {
      if (!/(_operator_chat_taken|operator_take_dt)$/.test(key)) continue;
      const ms = parseStampMs(value);
      if (ms != null) candidates.push(ms);
    }
    const nextBoundary = boundaryTimes.filter((t) => t > ev.atMs).sort((a, b) => a - b)[0]
      ?? (ev.atMs + 15 * 60 * 1000);
    const limit = Math.min(nextBoundary, ev.atMs + 15 * 60 * 1000);
    // Saby группирует подряд идущие взятия: в строке add_operator первый оператор
    // (dt строки), а в last_msg_object — ПОСЛЕДНИЙ оператор группы. Берём самый
    // поздний подходящий *_operator_chat_taken до следующей границы, иначе при
    // трёх и более операторах подряд последний приписывался ко времени среднего.
    const adjusted = candidates
      .filter((ms) => ms > ev.atMs + 1000 && ms < limit)
      .sort((a, b) => b - a)[0];
    if (adjusted != null) {
      ev.atMs = adjusted;
      ev.at = mskStampFromMs(adjusted);
    }
    delete ev.grouped;
  }

  events.sort((a, b) => a.atMs - b.atMs || String(a.type).localeCompare(String(b.type)));
  return {
    assignedToQueueAt,
    headDetails: headDetails || null,
    lineSteps: buildLineSteps(headDetails),
    events,
  };
}

const ORDINAL_INDEX = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
};

/**
 * Восстанавливает последовательность работы чата по линиям из исторических
 * полей карточки (session_details_info / head.consultation.Data):
 *   first_reassign_to_queue → second_line_operator_chat_taken → second_reassign_to_queue → …
 * Saby группирует подряд идущие служебные сообщения «взял чат в работу» и
 * «переназначил в очередь», поэтому промежуточные операторы и передачи между
 * линиями не всегда попадают в EventsList отдельными событиями.
 * Возвращает шаги: линия m (2 = первый живой оператор) — постановка в очередь
 * queueAt (reassign_to_queue m-1), взятие takeAt (m-й оператор), передача
 * дальше endAt (reassign_to_queue m, если есть).
 */
function buildLineSteps(headDetails) {
  if (!headDetails || typeof headDetails !== 'object') return [];
  const reassigns = new Map();
  const takes = new Map();
  const put = (map, idx, raw) => {
    const ms = parseStampMs(raw);
    if (ms == null) return;
    const cur = map.get(idx);
    if (!cur || ms < cur.ms) map.set(idx, { ms, raw: String(raw).trim() });
  };
  for (const [key, value] of Object.entries(headDetails)) {
    let m = key.match(/^(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)_reassign_to_queue$/);
    if (m) {
      put(reassigns, ORDINAL_INDEX[m[1]], value);
      continue;
    }
    m = key.match(/^(second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)_line_operator_chat_taken$/);
    if (m) {
      put(takes, ORDINAL_INDEX[m[1]], value);
      continue;
    }
    if (key === 'first_real_operator_chat_taken') {
      put(takes, 2, value);
    }
  }
  const steps = [];
  for (const [lineIndex, take] of [...takes.entries()].sort((a, b) => a[0] - b[0])) {
    const prevReassign = reassigns.get(lineIndex - 1) || null;
    const nextReassignRaw = reassigns.get(lineIndex) || null;
    const nextReassign = nextReassignRaw && nextReassignRaw.ms > take.ms ? nextReassignRaw : null;
    steps.push({
      lineIndex,
      queueAt: prevReassign?.raw || null,
      queueAtMs: prevReassign?.ms ?? null,
      takeAt: take.raw,
      takeAtMs: take.ms,
      endAt: nextReassign?.raw || null,
      endAtMs: nextReassign?.ms ?? null,
    });
  }
  return steps;
}
