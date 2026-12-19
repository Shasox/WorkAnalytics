/**
 * Выгрузка всех событий консультации из Saby (Consultation.EventsList)
 * в Excel (.xlsx) и CSV — для анализа работы сотрудников по чату.
 *
 * Запуск:
 *   node scripts/export-chat-events.mjs <uuid | ссылка на чат> [--out <папка>]
 * Например:
 *   node scripts/export-chat-events.mjs https://online.sbis.ru/consultations/01a27e34-efab-79c5-8b75-0c1796bc4f25
 *
 * Листы книги:
 *   - «Все события» — полная хронология: сообщения, взятия, передачи, закрытия,
 *     служебные события, автор, роль, подразделение/линия, текст, вложения, детали;
 *   - «Сообщения» — только сообщения участников и бота;
 *   - «Тайминги» — интервалы ответов операторов (итерации) по событиям;
 *   - «Сводка» — участники, типы событий, длительность, метрики консультации.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import XLSX from 'xlsx';
import { fetchChatRawEvents } from './chats-client.mjs';
import { classifyAutoReplyNotification } from './chat-arrivals.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');

const SERVICE_LABELS = {
  initial_queue: 'Постановка в очередь (бот)',
  chatbot_message: 'Сообщение чат-бота',
  reassign_to_channel_queue: 'Передача в линию / очередь',
  client_redirect_message: 'Системное перенаправление клиента',
  add_operator: 'Взятие чата в работу',
  reassign_operator: 'Передача оператору',
  back_to_queue: 'Возврат в очередь',
  return_to_queue: 'Возврат в очередь',
  reassign_to_queue: 'Возврат в очередь',
  reopen_consultation: 'Возобновление консультации',
  consultation_tail: 'Закрытие консультации',
  robot_close_consultation: 'Автозакрытие (робот)',
  auto_reply: 'Автоответ системы',
  chat_expired: 'Таймер ожидания (chat_expired)',
  msg_deleted: 'Удаление сообщения',
  link_doc_claim: 'Служебное: документ',
  rate_answer: 'Оценка ответа',
  rate_response: 'Оценка консультации',
  rate_request: 'Запрос оценки',
  rate_message: 'Оценка сообщения',
  uni_link_doc: 'Служебное: ссылка на документ',
};

const BLOCK_TAGS = new Set([
  'p', 'div', 'pre', 'blockquote', 'li', 'ul', 'ol',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr',
]);

export function parseUuid(input) {
  const raw = String(input || '').trim();
  const m = /consultations\/([0-9a-f-]{36})/i.exec(raw);
  if (m) return m[1].toLowerCase();
  const m2 = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(raw);
  return m2 ? m2[1].toLowerCase() : '';
}

function parseMs(value) {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function fmtDateMs(ms) {
  if (ms == null) return '';
  const d = new Date(Number(ms) + 3 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

function fmtTimeMs(ms, withMs = false) {
  if (ms == null) return '';
  const d = new Date(Number(ms) + 3 * 60 * 60 * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}${withMs ? `.${p(d.getUTCMilliseconds(), 3)}` : ''}`;
}

function fmtDateTimeMs(ms) {
  if (ms == null) return '';
  return `${fmtDateMs(ms)} ${fmtTimeMs(ms)}`;
}

function fmtDurationSec(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '';
  const s = Math.max(0, Math.round(Number(sec)));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem ? `${m} мин ${rem} с` : `${m} мин`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM ? `${h} ч ${remM} мин` : `${h} ч`;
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
  if (depth > 16) return value;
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

function isTagNode(arr) {
  if (!Array.isArray(arr) || !arr.length || typeof arr[0] !== 'string') return false;
  const tag = arr[0].toLowerCase();
  if (!/^[a-z][a-z0-9]*$/.test(tag)) return false;
  const second = arr[1];
  const hasAttrs = Boolean(second && typeof second === 'object' && !Array.isArray(second));
  return BLOCK_TAGS.has(tag) || tag === 'span' || tag === 'a' || tag === 'strong' || tag === 'em'
    || tag === 'b' || tag === 'i' || tag === 'u' || tag === 'br' || hasAttrs;
}

function richNodeToText(node) {
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (!Array.isArray(node)) {
    if (node && typeof node === 'object') {
      if (typeof node.text === 'string') return node.text;
      if (Array.isArray(node.children)) return node.children.map(richNodeToText).join('');
    }
    return '';
  }
  if (!isTagNode(node)) return node.map(richNodeToText).join('');
  const tag = node[0].toLowerCase();
  if (tag === 'br') return '\n';
  const second = node[1];
  const hasAttrs = Boolean(second && typeof second === 'object' && !Array.isArray(second));
  const children = hasAttrs ? node.slice(2) : node.slice(1);
  const attrs = hasAttrs ? second : {};
  let text = children.map(richNodeToText).join('');
  if (tag === 'a' && attrs.href && text && !text.includes(attrs.href)) {
    text = `${text} [${attrs.href}]`;
  }
  if (BLOCK_TAGS.has(tag)) return text ? `${text}\n` : '';
  return text;
}

function richContentToPlain(value) {
  if (value == null) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed) || typeof parsed === 'object') return richContentToPlain(parsed).trim();
      } catch { /* обычная строка */ }
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (isTagNode(value)) return richNodeToText(value).replace(/\n{3,}/g, '\n\n').trim();
    return value.map(richContentToPlain).join('').replace(/\n{3,}/g, '\n\n').trim();
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    return '';
  }
  return String(value);
}

function extractFiles(theme) {
  const out = [];
  const list = Array.isArray(theme?.files) ? theme.files : [];
  for (const raw of list) {
    if (raw == null) continue;
    if (typeof raw === 'string') {
      out.push(raw);
      continue;
    }
    if (typeof raw !== 'object') continue;
    const name = raw.name || raw.fileName || raw.filename || raw.title || raw.displayName || '';
    const url = raw.url || raw.href || raw.link || raw.downloadUrl || raw.signedUrl || raw.src || '';
    const size = raw.size ?? raw.fileSize ?? null;
    const parts = [name || 'файл'];
    if (size && Number.isFinite(Number(size))) {
      const bytes = Number(size);
      parts.push(bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} МБ` : `${Math.round(bytes / 1024)} КБ`);
    }
    if (url) parts.push(url);
    else {
      const extra = Object.entries(raw)
        .filter(([k, v]) => v != null && ['string', 'number', 'boolean'].includes(typeof v) && !['name', 'fileName', 'filename', 'title', 'size'].includes(k))
        .slice(0, 3)
        .map(([k, v]) => `${k}=${String(v).slice(0, 80)}`);
      if (extra.length) parts.push(`(${extra.join(', ')})`);
    }
    out.push(parts.join(' · '));
  }
  return out;
}

function findQueueInfoObject(root, depth = 0) {
  if (!root || typeof root !== 'object' || depth > 12) return null;
  if (Object.prototype.hasOwnProperty.call(root, 'AssignedToQueueDT')) return root;
  for (const value of Object.values(root)) {
    const found = findQueueInfoObject(value, depth + 1);
    if (found) return found;
  }
  return null;
}

function lastObjectLabel(last) {
  if (!last || typeof last !== 'object') return '';
  const text = richContentToPlain(last.serviceMessage);
  if (text) return text.replace(/\s+/g, ' ').trim();
  const byOther = String(last.serviceMessageByOtherParticipants || '').trim();
  if (byOther) return byOther;
  const keys = last.serviceMessageKeys || last.serviceMessageByOtherParticipantsKeys || {};
  if (keys.name) return `${keys.name} (${last.serviceType || 'служебное'})`;
  return String(last.serviceType || '');
}

function decodeRawResult(result) {
  const schemas = collectRecordSchemas(result);
  const schemaNames = (Array.isArray(result?.s) ? result.s : []).map((c) => c?.n);
  const rows = (Array.isArray(result?.d) ? result.d : [])
    .filter((row) => Array.isArray(row))
    .map((row, index) => {
      const obj = {};
      schemaNames.forEach((name, i) => { obj[name] = decodeValue(row[i], schemas); });
      return { ...obj, __rowIndex: index };
    });
  const headDetails = findQueueInfoObject(decodeValue(result?.r, schemas))
    || findQueueInfoObject(decodeValue(result?.m, schemas))
    || findQueueInfoObject(result)
    || findQueueInfoObject(decodeValue(result?.d, schemas));
  return { rows, headDetails };
}

export function buildExportData(result, uuid, sourceUrl = '') {
  const { rows, headDetails } = decodeRawResult(result);
  const themeRows = rows.filter((row) => row?.type === 'theme' && row.theme && typeof row.theme === 'object');

  // Первый проход — операторы из служебных событий (взятие/передача).
  const operatorUuids = new Set();
  const operatorNames = new Set();
  const addOperator = (personUuid, name) => {
    if (personUuid) operatorUuids.add(String(personUuid).toLowerCase());
    const nm = String(name || '').trim();
    if (nm) operatorNames.add(nm.toLowerCase());
  };
  for (const row of themeRows) {
    const theme = row.theme || {};
    const obj = theme.object && typeof theme.object === 'object' ? theme.object : {};
    const st = obj.serviceType ? String(obj.serviceType) : '';
    const keys = obj.serviceMessageKeys || obj.serviceMessageByOtherParticipantsKeys || {};
    if (st === 'add_operator' || st === 'reassign_operator') {
      addOperator(keys.receiver_uuid || keys.sender_uuid || theme.person, keys.name || keys.target || theme.personName);
      if (obj.last_msg_object && obj.last_msg_object.serviceType === 'add_operator') {
        const lk = obj.last_msg_object.serviceMessageKeys || obj.last_msg_object.serviceMessageByOtherParticipantsKeys || {};
        addOperator(lk.receiver_uuid || lk.sender_uuid, lk.name);
      }
    }
  }

  const events = [];
  for (const row of themeRows) {
    const theme = row.theme || {};
    const obj = theme.object && typeof theme.object === 'object' ? theme.object : {};
    const serviceType = obj.serviceType ? String(obj.serviceType) : '';
    const keys = obj.serviceMessageKeys || obj.serviceMessageByOtherParticipantsKeys || {};
    const dtRaw = String(theme.datetime || row.dt || '').trim();
    const atMs = parseMs(dtRaw) ?? parseMs(row.dt);
    const personUuid = theme.person ? String(theme.person) : null;
    const personName = String(
      theme.personName || theme.personFIO || keys.name || '',
    ).trim();
    const place = String(theme.personPlaceName || '').trim();
    const robot = Boolean(theme.personIsRobot);
    const text = richContentToPlain(theme.text);
    const autoReplyText = serviceType === 'auto_reply'
      ? richContentToPlain(
        obj.serviceMessage ?? obj.serviceMessageBySender ?? obj.serviceMessageByOtherParticipants ?? '',
      )
      : '';
    const autoReplyKind = serviceType === 'auto_reply'
      ? classifyAutoReplyNotification({ text: autoReplyText, keys })
      : '';
    const files = extractFiles(theme);
    const last = obj.last_msg_object && typeof obj.last_msg_object === 'object' ? obj.last_msg_object : null;
    const lastKeys = last?.serviceMessageKeys || last?.serviceMessageByOtherParticipantsKeys || {};
    const personKey = personUuid ? personUuid.toLowerCase() : '';
    const isOperatorPerson = (personKey && operatorUuids.has(personKey))
      || (personName && operatorNames.has(personName.toLowerCase()));
    const details = [];

    let typeLabel = '';
    let role = '';
    let author = personName;

    if (serviceType) {
      typeLabel = SERVICE_LABELS[serviceType] || `Служебное: ${serviceType}`;
      details.push(`serviceType: ${serviceType}`);
      if (serviceType === 'auto_reply') {
        details.push(autoReplyKind === 'load'
          ? 'Вид: уведомление о нагрузке (относится к ответу оператора)'
          : 'Вид: ожидание ответа клиента');
        if (autoReplyText) details.push(`Текст: ${autoReplyText}`);
      }
      if (serviceType === 'chatbot_message') {
        role = 'Бот';
        author = author || keys.name || 'Чат-бот';
      } else if (serviceType === 'add_operator' || serviceType === 'reassign_operator') {
        role = 'Оператор';
        author = keys.name || personName || author;
      } else if (serviceType === 'initial_queue' || serviceType === 'reassign_to_channel_queue'
        || serviceType === 'client_redirect_message' || serviceType === 'auto_reply'
        || serviceType === 'chat_expired' || serviceType === 'consultation_tail'
        || serviceType === 'robot_close_consultation') {
        role = robot ? 'Бот' : 'Система';
        author = author || (robot ? 'Бот' : 'Система');
      } else {
        role = robot ? 'Бот' : (isOperatorPerson ? 'Оператор' : 'Система');
        author = author || (isOperatorPerson ? keys.name : 'Система');
      }
      if (keys.queue_name) details.push(`Очередь/линия: ${String(keys.queue_name).replace(/^"|"$/g, '')}`);
      if (keys.channel_responsible != null) details.push(`channel_responsible: ${keys.channel_responsible}`);
      if (keys.reassign_comment) details.push(`Комментарий: ${keys.reassign_comment}`);
      if (keys.expire_value) details.push(`expire_value: ${keys.expire_value}`);
      if (keys.name) details.push(`name: ${keys.name}`);
      if (keys.target) details.push(`target: ${keys.target}`);
      if (keys.sender) details.push(`sender: ${keys.sender}`);
      if (keys.sender_uuid) details.push(`sender_uuid: ${keys.sender_uuid}`);
      if (keys.receiver_uuid) details.push(`receiver_uuid: ${keys.receiver_uuid}`);
      if (serviceType === 'chatbot_message' && keys.queue_name) details.push(`queue_name: ${keys.queue_name}`);
      if (last) {
        const lastText = lastObjectLabel(last);
        const lastName = lastKeys.name || '';
        details.push(`Сгруппировано: ${lastText}${lastName && !lastText.includes(lastName) ? ` (${lastName})` : ''}`.trim());
        if (lastKeys.receiver_uuid) details.push(`last.receiver_uuid: ${lastKeys.receiver_uuid}`);
      }
    } else if (text || files.length) {
      const operatorLike = isOperatorPerson || (!robot && place && !operatorUuids.size);
      role = robot ? 'Бот' : (operatorLike ? 'Оператор' : 'Клиент');
      typeLabel = role === 'Оператор' ? 'Сообщение оператора' : role === 'Бот' ? 'Сообщение бота' : 'Сообщение клиента';
      author = author || (role === 'Клиент' ? 'Клиент' : role === 'Бот' ? 'Бот' : 'Оператор');
      if (files.length) details.push(`Вложений: ${files.length}`);
      if (theme.isDeletedForMe || theme.is_deleted) details.push('Помечено как удалённое');
    } else {
      role = robot ? 'Бот' : 'Система';
      typeLabel = 'Служебное событие';
      author = author || (role === 'Бот' ? 'Бот' : 'Система');
      const objSummary = Object.keys(obj).length
        ? Object.entries(obj)
          .filter(([k, v]) => !['serviceMessage', 'last_msg_object'].includes(k) && v != null && typeof v !== 'object')
          .slice(0, 6)
          .map(([k, v]) => `${k}=${String(v).slice(0, 100)}`)
          .join('; ')
        : '';
      if (objSummary) details.push(objSummary);
    }

    const eventText = serviceType === 'chatbot_message'
      ? text
      : (serviceType === 'auto_reply' ? (autoReplyText || text || '') : (serviceType ? (text || '') : text));
    events.push({
      index: 0,
      atMs,
      date: fmtDateMs(atMs),
      time: fmtTimeMs(atMs, true),
      dateTime: fmtDateTimeMs(atMs),
      serviceType,
      ...(serviceType === 'auto_reply' ? { autoReplyKind, autoReplyText } : {}),
      typeLabel,
      author: author || '—',
      role,
      place,
      text: eventText || '',
      filesText: files.join('\n'),
      details: details.join('; '),
      personUuid,
      personName,
      robot,
      rawKeys: keys,
      chatId: row.chat || '',
    });
  }

  events.sort((a, b) => (
    (a.atMs ?? Number.MAX_SAFE_INTEGER) - (b.atMs ?? Number.MAX_SAFE_INTEGER)
  ));
  events.forEach((event, i) => { event.index = i + 1; });

  // Тайминги ответов операторов (итерации) по событиям.
  const timingRows = [];
  const operatorStats = new Map();
  const ensureOpStat = (name, uuid) => {
    const key = String(name || uuid || 'Оператор');
    if (!operatorStats.has(key)) {
      operatorStats.set(key, {
        name: key,
        uuid: uuid || '',
        takeAt: null,
        lineArrivalAt: null,
        firstReplyAt: null,
        lastReplyAt: null,
        replies: 0,
        iterations: [],
      });
    }
    const st = operatorStats.get(key);
    if (!st.uuid && uuid) st.uuid = uuid;
    return st;
  };
  let currentOperator = '';
  let currentOperatorUuid = '';
  let pendingSince = null;
  let pendingKind = 'line';
  let lastLineArrival = null;
  for (const ev of events) {
    if (ev.serviceType === 'reassign_to_channel_queue' || ev.serviceType === 'reopen_consultation'
      || ev.serviceType === 'back_to_queue' || ev.serviceType === 'return_to_queue') {
      // Поступление в линию/возобновление — начало ожидания первой итерации;
      // сообщения клиента и бота до передачи в линию в расчёт не тянем.
      pendingSince = ev.atMs;
      pendingKind = ev.serviceType === 'reopen_consultation' ? 'возобновление' : 'поступление в линию';
      if (lastLineArrival == null || ev.serviceType === 'reopen_consultation') lastLineArrival = ev.atMs;
      continue;
    }
    if (ev.serviceType === 'add_operator' || ev.serviceType === 'reassign_operator') {
      const keys = ev.rawKeys || {};
      currentOperator = keys.name || keys.target || ev.author || '';
      currentOperatorUuid = keys.receiver_uuid || keys.sender_uuid || '';
      const st = ensureOpStat(currentOperator, currentOperatorUuid);
      if (ev.atMs != null) {
        st.takeAt = st.takeAt == null ? ev.atMs : Math.min(st.takeAt, ev.atMs);
        if (st.lineArrivalAt == null) st.lineArrivalAt = lastLineArrival;
      }
      continue;
    }
    if (ev.role === 'Клиент' && (ev.text || ev.filesText) && ev.atMs != null) {
      if (pendingSince == null) {
        pendingSince = ev.atMs;
        pendingKind = 'сообщение клиента';
      }
      continue;
    }
    if (ev.role === 'Оператор' && (ev.text || ev.filesText) && ev.atMs != null) {
      const opName = ev.personName || ev.author || currentOperator;
      const opUuid = ev.personUuid || currentOperatorUuid;
      const st = ensureOpStat(opName, opUuid);
      if (pendingSince != null && ev.atMs >= pendingSince) {
        const waitSec = Math.round((ev.atMs - pendingSince) / 1000);
        st.iterations.push(waitSec);
        st.replies += 1;
        if (st.firstReplyAt == null) st.firstReplyAt = ev.atMs;
        st.lastReplyAt = ev.atMs;
        timingRows.push({
          operator: opName,
          replyAtMs: ev.atMs,
          replyAt: ev.dateTime,
          basis: pendingKind,
          waitStartedAt: fmtDateTimeMs(pendingSince),
          waitSec,
          index: st.iterations.length,
        });
        pendingSince = null;
        pendingKind = 'сообщение клиента';
      }
      continue;
    }
  }
  timingRows.sort((a, b) => (a.replyAtMs ?? 0) - (b.replyAtMs ?? 0));
  timingRows.forEach((row, i) => { row.index = i + 1; });

  const operatorSummary = [...operatorStats.values()].map((st) => {
    const it = st.iterations || [];
    const total = it.reduce((sum, v) => sum + v, 0);
    return {
      name: st.name,
      uuid: st.uuid,
      takeAt: st.takeAt,
      firstReplyAt: st.firstReplyAt,
      lastReplyAt: st.lastReplyAt,
      reactionSec: st.takeAt != null && st.lineArrivalAt != null && st.takeAt >= st.lineArrivalAt
        ? Math.round((st.takeAt - st.lineArrivalAt) / 1000)
        : null,
      iterationsCount: it.length,
      iterationsTotalSec: total,
      avgIterationSec: it.length ? Math.round(total / it.length) : null,
      minIterationSec: it.length ? Math.min(...it) : null,
      maxIterationSec: it.length ? Math.max(...it) : null,
    };
  });

  const isBotMessage = (ev) => ev.typeLabel === 'Сообщение бота' || ev.typeLabel === 'Сообщение чат-бота';
  const messageEvents = events.filter((ev) => ev.typeLabel === 'Сообщение клиента'
    || ev.typeLabel === 'Сообщение оператора' || isBotMessage(ev));
  const clientMessages = events.filter((ev) => ev.typeLabel === 'Сообщение клиента');
  const operatorMessages = events.filter((ev) => ev.typeLabel === 'Сообщение оператора');
  const botMessages = events.filter(isBotMessage);
  const serviceEvents = events.filter((ev) => !ev.typeLabel.startsWith('Сообщение'));

  const firstAt = events.find((e) => e.atMs != null)?.atMs ?? null;
  const lastAt = [...events].reverse().find((e) => e.atMs != null)?.atMs ?? null;
  const durationSec = firstAt != null && lastAt != null ? Math.round((lastAt - firstAt) / 1000) : null;

  const participantCounts = new Map();
  for (const ev of events) {
    if (!ev.typeLabel.startsWith('Сообщение')) continue;
    const key = `${ev.author}|||${ev.role}`;
    if (!participantCounts.has(key)) participantCounts.set(key, { author: ev.author, role: ev.role, messages: 0, files: 0, firstAt: ev.atMs, lastAt: ev.atMs });
    const p = participantCounts.get(key);
    p.messages += 1;
    if (ev.filesText) p.files += 1;
    p.lastAt = ev.atMs;
  }
  const participantRows = [...participantCounts.values()].sort((a, b) => b.messages - a.messages);

  const typeCounts = new Map();
  for (const ev of events) typeCounts.set(ev.typeLabel, (typeCounts.get(ev.typeLabel) || 0) + 1);

  const summaryRows = [
    ['UUID консультации', uuid],
    ['Ссылка', sourceUrl || `https://online.saby.ru/consultations/${uuid}`],
    ['Начало событий', fmtDateTimeMs(firstAt)],
    ['Конец событий', fmtDateTimeMs(lastAt)],
    ['Длительность', fmtDurationSec(durationSec)],
    ['Всего событий', events.length],
    ['Сообщений клиента', clientMessages.length],
    ['Сообщений оператора', operatorMessages.length],
    ['Сообщений бота', botMessages.length],
    ['Служебных/системных событий', serviceEvents.length],
    ['Участники (автор — роль — сообщений)', participantRows.map((p) => `${p.author} — ${p.role} — ${p.messages}`).join('; ')],
    ['Операторы', operatorSummary.map((o) => o.name).join(', ') || 'не определены'],
  ];
  if (headDetails) {
    const queueFields = Object.entries(headDetails)
      .filter(([k, v]) => v != null && typeof v !== 'object' && /queue|taken|real_operator|operator_take_dt/i.test(k))
      .map(([k, v]) => `${k}=${v}`);
    if (queueFields.length) summaryRows.push(['Служебные поля карточки', queueFields.join('; ')]);
  }
  for (const op of operatorSummary) {
    summaryRows.push([`Оператор ${op.name}: взятие`, fmtDateTimeMs(op.takeAt)]);
    summaryRows.push([`Оператор ${op.name}: первый ответ`, fmtDateTimeMs(op.firstReplyAt)]);
    summaryRows.push([`Оператор ${op.name}: последний ответ`, fmtDateTimeMs(op.lastReplyAt)]);
    summaryRows.push([`Оператор ${op.name}: реакция (от поступления в линию до взятия)`, op.reactionSec != null ? `${op.reactionSec} с (${fmtDurationSec(op.reactionSec)})` : '—']);
    summaryRows.push([`Оператор ${op.name}: итераций`, op.iterationsCount]);
    summaryRows.push([`Оператор ${op.name}: среднее время итерации`, op.avgIterationSec != null ? `${op.avgIterationSec} с (${fmtDurationSec(op.avgIterationSec)})` : '—']);
    summaryRows.push([`Оператор ${op.name}: мин / макс итерация`, op.iterationsCount ? `${op.minIterationSec} с / ${op.maxIterationSec} с` : '—']);
  }

  return {
    uuid,
    events,
    messageEvents,
    timingRows,
    operatorSummary,
    participantRows,
    typeCounts,
    summaryRows,
    domainStats: {
      all: events.length,
      clientMessages: clientMessages.length,
      operatorMessages: operatorMessages.length,
      botMessages: botMessages.length,
      serviceEvents: serviceEvents.length,
      durationSec,
    },
    headDetails,
  };
}

export function buildWorkbook(data) {
  const wb = XLSX.utils.book_new();

  const allHeaders = ['№', 'Дата', 'Время', 'Тип события', 'Автор', 'Роль', 'Подразделение / линия', 'Текст сообщения / служебного сообщения', 'Вложения', 'Детали'];
  const allRows = [allHeaders, ...data.events.map((ev) => [
    ev.index, ev.date, ev.time, ev.typeLabel, ev.author, ev.role, ev.place || '', ev.text || '', ev.filesText || '', ev.details || '',
  ])];
  const wsAll = XLSX.utils.aoa_to_sheet(allRows);
  wsAll['!cols'] = [
    { wch: 5 }, { wch: 11 }, { wch: 12 }, { wch: 27 }, { wch: 24 }, { wch: 11 },
    { wch: 24 }, { wch: 70 }, { wch: 30 }, { wch: 60 },
  ];
  XLSX.utils.book_append_sheet(wb, wsAll, 'Все события');

  const msgHeaders = ['№', 'Дата', 'Время', 'Тип', 'Автор', 'Роль', 'Текст сообщения', 'Вложения'];
  const msgRows = [msgHeaders, ...data.messageEvents.map((ev) => [
    ev.index, ev.date, ev.time, ev.typeLabel, ev.author, ev.role, ev.text || '', ev.filesText || '',
  ])];
  const wsMsg = XLSX.utils.aoa_to_sheet(msgRows);
  wsMsg['!cols'] = [{ wch: 5 }, { wch: 11 }, { wch: 12 }, { wch: 24 }, { wch: 22 }, { wch: 11 }, { wch: 90 }, { wch: 30 }];
  XLSX.utils.book_append_sheet(wb, wsMsg, 'Сообщения');

  const timHeaders = ['№', 'Оператор', 'Время ответа', 'Основание', 'Начало ожидания', 'Ожидание, сек', 'Ожидание (мм:сс)', 'Итерация №'];
  const timRows = [timHeaders, ...data.timingRows.map((row) => [
    row.index, row.operator, row.replyAt, row.basis, row.waitStartedAt, row.waitSec,
    fmtDurationSec(row.waitSec), row.index,
  ])];
  const wsTim = XLSX.utils.aoa_to_sheet(timRows);
  wsTim['!cols'] = [{ wch: 5 }, { wch: 22 }, { wch: 20 }, { wch: 24 }, { wch: 20 }, { wch: 12 }, { wch: 12 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, wsTim, 'Тайминги');

  const summaryRows = [['Показатель', 'Значение'], ...data.summaryRows, [], ['Участники', 'Роль', 'Сообщений', 'С вложениями', 'Первое сообщение', 'Последнее сообщение']];
  for (const p of data.participantRows) {
    summaryRows.push([p.author, p.role, p.messages, p.files, fmtDateTimeMs(p.firstAt), fmtDateTimeMs(p.lastAt)]);
  }
  summaryRows.push([], ['Тип события', 'Количество']);
  for (const [label, count] of [...data.typeCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'))) {
    summaryRows.push([label, count]);
  }
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryRows);
  wsSummary['!cols'] = [{ wch: 52 }, { wch: 80 }, { wch: 14 }, { wch: 16 }, { wch: 20 }, { wch: 20 }];
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Сводка');

  return wb;
}

export function buildCsv(data) {
  const escapeCell = (value) => {
    const s = String(value ?? '').replace(/\r?\n/g, ' ');
    return `"${s.replace(/"/g, '""')}"`;
  };
  const headers = ['№', 'Дата', 'Время', 'Тип события', 'Автор', 'Роль', 'Подразделение / линия', 'Текст сообщения / служебного сообщения', 'Вложения', 'Детали'];
  const lines = [headers.map(escapeCell).join(';')];
  for (const ev of data.events) {
    lines.push([
      ev.index, ev.date, ev.time, ev.typeLabel, ev.author, ev.role, ev.place || '', ev.text || '', ev.filesText || '', ev.details || '',
    ].map(escapeCell).join(';'));
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

/** Записывает XLSX и CSV в outDir и возвращает пути. */
export function writeExportFiles(data, { outDir, baseName = `chat_${data.uuid}_events` }) {
  fs.mkdirSync(outDir, { recursive: true });
  const wb = buildWorkbook(data);
  const xlsxPath = path.join(outDir, `${baseName}.xlsx`);
  const csvPath = path.join(outDir, `${baseName}.csv`);
  XLSX.writeFile(wb, xlsxPath);
  fs.writeFileSync(csvPath, buildCsv(data), 'utf8');
  return { xlsxPath, csvPath, baseName };
}

async function main() {
  const args = process.argv.slice(2);
  let input = '';
  let outDir = path.join(ROOT, 'data', 'exports');
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) {
      outDir = path.resolve(args[i + 1]);
      i += 1;
    } else if (!input) {
      input = args[i];
    }
  }
  const uuid = parseUuid(input);
  if (!uuid) {
    console.error('Укажите UUID консультации или ссылку вида https://online.sbis.ru/consultations/<uuid>');
    process.exit(1);
  }
  console.log(`[export] Запрос событий консультации ${uuid}…`);
  const result = await fetchChatRawEvents({ chatUuid: uuid, includeHidden: true });
  if (!result) throw new Error('Saby не вернул данные EventsList');
  const data = buildExportData(result, uuid, /^https?:\/\//i.test(input) ? input : '');
  const { xlsxPath, csvPath } = writeExportFiles(data, { outDir });
  console.log(`[export] Событий: ${data.events.length} (клиент ${data.domainStats.clientMessages}, оператор ${data.domainStats.operatorMessages}, бот ${data.domainStats.botMessages}, служебных ${data.domainStats.serviceEvents})`);
  for (const op of data.operatorSummary) {
    console.log(`[export] Оператор ${op.name}: взятие ${fmtTimeMs(op.takeAt)}, реакция ${op.reactionSec ?? '—'} с, итераций ${op.iterationsCount}, средняя ${op.avgIterationSec ?? '—'} с, мин/макс ${op.minIterationSec ?? '—'}/${op.maxIterationSec ?? '—'} с`);
  }
  console.log(`[export] XLSX: ${xlsxPath}`);
  console.log(`[export] CSV: ${csvPath}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error('[export] Ошибка:', String(err?.message || err));
    process.exit(1);
  });
}
