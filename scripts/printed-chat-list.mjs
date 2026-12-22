/**
 * Импорт печатной формы Saby «Список чатов» (Excel-выгрузка отчёта по
 * консультациям) в исторические данные WorkAnalytics.
 *
 * Форма содержит 19 колонок: Дата, Источник, Канал, Проблема, Обращение,
 * Время в очереди, Время решения, Оператор, Структура оператора, Должность
 * оператора, Автор, Структура автора, Должность автора, Время переназначения
 * в канал, Взята в работу, Завершена, Ответ оператора, Чат, Оценка.
 *
 * Что берём из формы как есть (совпадает с нашим бордом):
 *   - дата/время создания, взятия, ответа оператора, завершения и
 *     переназначения в канал;
 *   - оператор, его структура и должность, автор/контрагент, канал, источник;
 *   - ссылка на чат (UUID) и номер обращения;
 *   - текст проблемы и оценка клиента (если заполнена);
 *   - «Время в очереди» / «Время решения» сохраняются как печатные значения
 *     (printedQueueSec/printedSolutionSec) и используются как запасные, если
 *     анализ чата недоступен.
 *
 * Чего в форме нет и что добираем анализом чата по ссылке
 * (Consultation.EventsList): время итерации и количество итераций,
 * сессии/возобновления (реопены), ожидание клиента (сервисные уведомления
 * «Жду вашу обратную связь»), UUID оператора, точные границы сессии и
 * тайминги в той же логике, что и живые чаты (взятие → ответы/закрытие).
 * Если чат проанализировать не удалось (нет сессии Saby, нет доступа к чату
 * или в событиях нет оператора из формы) — импортируем строку по данным
 * печатной формы: очередь → reactionSec, решение → solutionSec, остальные
 * метрики пустые.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR, pad2, readJsonFile,
} from './history.mjs';
import { CHAT_LINES, getChatLine } from './chats-line.mjs';
import { fetchChatRawEvents, fetchClosedChats, mapLimit } from './chats-client.mjs';
import { extractChatEventData } from './chat-arrivals.mjs';

// Группы сотрудников 1-й линии ЭДО (как в МПСП) и подразделения 2-й ступени.
const FIRST_LINE_EDO_DEPTS = new Set([
  'группа бачурина', 'группа старухина', 'группа короткевич', 'группа ситниковой', 'группа колесова',
]);
const SECOND_LINE_OP_DEPTS = new Set([
  '2ая линия эдо', 'эдо и бп', 'интеграционные решения юздо',
]);
const SECOND_LINE_FOLDERS = ['channel,2834849', 'channel,2834853'];
const SECOND_LINE_FOLDER_BY_CHANNEL = {
  2834849: 'channel,2834849',
  2834853: 'channel,2834853',
};

function normDept(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

const normHeader = (h) => String(h ?? '')
  .toLowerCase()
  .replace(/ё/g, 'е')
  .replace(/[^a-zа-я0-9]+/g, '');

export const PRINTED_CHAT_LIST_ALIASES = {
  date: ['Дата'],
  sourceSite: ['Источник'],
  channel: ['Канал'],
  problem: ['Проблема'],
  appealId: ['Обращение'],
  queueSec: ['Время в очереди'],
  solutionSec: ['Время решения'],
  operator: ['Оператор'],
  operatorDept: ['Структура оператора'],
  operatorPosition: ['Должность оператора'],
  client: ['Автор'],
  counterparty: ['Структура автора'],
  clientPosition: ['Должность автора'],
  lineArrivalAt: ['Время переназначения в канал'],
  takenAt: ['Взята в работу'],
  closedAt: ['Завершена'],
  operatorAnsweredAt: ['Ответ оператора'],
  chatUrl: ['Чат'],
  rating: ['Оценка'],
};

export const PRINTED_CHAT_LIST_MISSING_FIELDS = [
  'Время итерации',
  'Количество итераций',
  'Сессии/возобновления (реопены)',
  'Ожидание клиента (сервисные уведомления «Жду вашу обратную связь»)',
  'UUID оператора',
  'ID чата Saby (в форме указан номер обращения)',
  'Счётчики среза (Новые/Неотвеченные/Отвеченные/В работе)',
];

export function resolvePrintedChatRoles(headers) {
  const byNorm = new Map();
  for (const header of headers || []) {
    const nh = normHeader(header);
    if (nh && !byNorm.has(nh)) byNorm.set(nh, header);
  }
  const roles = {};
  for (const [role, labels] of Object.entries(PRINTED_CHAT_LIST_ALIASES)) {
    for (const label of labels) {
      const found = byNorm.get(normHeader(label));
      if (found) { roles[role] = found; break; }
    }
  }
  return roles;
}

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

function normalizePersonName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .trim();
}

function personShortKey(value) {
  const parts = normalizePersonName(value).split(/\s+/).filter(Boolean);
  return parts.length >= 2 ? `${parts[0]} ${parts[1]}` : (parts[0] || '');
}

export function samePersonName(a, b) {
  if (!a || !b) return false;
  const na = normalizePersonName(a);
  const nb = normalizePersonName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ka = personShortKey(a);
  return Boolean(ka) && ka === personShortKey(b);
}

/**
 * Среднее время ответа клиента: от сообщения оператора до следующего
 * сообщения клиента (как в scripts/chat-timings.mjs). Несколько сообщений
 * оператора подряд берут последнее; после первого ответа клиента ожидание
 * закрывается. Возвращает длительности в секундах по сессии/сегменту.
 */
export function collectClientResponseDurations(events, {
  startMs = null,
  endMs = null,
  isOperatorMessage,
} = {}) {
  if (typeof isOperatorMessage !== 'function') return [];
  const sorted = (events || [])
    .filter((ev) => ev && ev.type === 'message' && !ev.robot && Number.isFinite(Number(ev.atMs)))
    .map((ev) => ({ ...ev, atMs: Number(ev.atMs) }))
    .sort((a, b) => a.atMs - b.atMs);
  const durations = [];
  let lastOperatorMsgMs = null;
  for (const ev of sorted) {
    if (endMs != null && ev.atMs > endMs + 1500) break;
    if (startMs != null && ev.atMs < startMs - 1500) continue;
    if (isOperatorMessage(ev)) {
      lastOperatorMsgMs = ev.atMs;
      continue;
    }
    if (lastOperatorMsgMs != null && ev.atMs >= lastOperatorMsgMs) {
      durations.push(Math.max(0, Math.round((ev.atMs - lastOperatorMsgMs) / 1000)));
      lastOperatorMsgMs = null;
    }
  }
  return durations;
}

export function summarizeClientResponseDurations(durations) {
  const list = Array.isArray(durations) ? durations.filter((v) => Number.isFinite(Number(v))) : [];
  const clientResponseCount = list.length;
  const clientResponseTotalSec = clientResponseCount
    ? list.reduce((sum, value) => sum + Number(value), 0)
    : 0;
  return {
    clientResponseSec: clientResponseCount
      ? Math.round(clientResponseTotalSec / clientResponseCount)
      : null,
    clientResponseCount,
    clientResponseTotalSec,
    maxClientResponseSec: clientResponseCount
      ? Math.max(...list.map(Number))
      : null,
  };
}

/** Дата/время печатной формы: число Excel (локальные дата/время) или строка. */
export function parsePrintedDateInfo(value) {
  if (value == null || value === '') return null;
  let day = null;
  let time = null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 20000 && value < 90000) {
    const ms = Math.round((value - 25569) * 86400 * 1000);
    const d = new Date(ms);
    day = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  } else {
    const s = String(value).trim().replace(/\u00A0/g, ' ');
    if (!s) return null;
    let m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?/.exec(s);
    if (m) {
      day = `${m[1]}-${m[2]}-${m[3]}`;
      time = `${m[4]}:${m[5]}:${m[6] || '00'}`;
    } else {
      m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
      if (m) { day = `${m[1]}-${m[2]}-${m[3]}`; time = '00:00:00'; }
      else {
        m = /^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
        if (m) {
          day = `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
          time = `${pad(m[4] || 0)}:${pad(m[5] || 0)}:${pad(m[6] || 0)}`;
        } else {
          m = /^(\d{1,2})[./](\d{1,2})[./](\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
          if (m) {
            const yy = Number(m[3]);
            const yyyy = yy < 70 ? 2000 + yy : 1900 + yy;
            day = `${yyyy}-${pad(m[2])}-${pad(m[1])}`;
            time = `${pad(m[4] || 0)}:${pad(m[5] || 0)}:${pad(m[6] || 0)}`;
          }
        }
      }
    }
  }
  if (!day || !time) return null;
  const ms = Date.parse(`${day}T${time}+03:00`);
  if (!Number.isFinite(ms)) return null;
  return { ms, day, time, raw: `${day} ${time}+03` };
}

function parseMskMs(value) {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  if (!s) return null;
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function mskFields(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return null;
  const d = new Date(Number(ms) + MSK_OFFSET_MS);
  return {
    day: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
  };
}

function msToMskDay(ms) {
  return mskFields(ms)?.day || null;
}

function msToMskRaw(ms) {
  const f = mskFields(ms);
  return f ? `${f.day} ${f.time}+03` : null;
}

function msToIso(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return null;
  return new Date(Number(ms)).toISOString();
}

export function parsePrintedDurationSec(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
  const s = String(value).trim().toLowerCase().replace(/\u00A0/g, ' ');
  if (!s) return null;
  if (/^\d+(?:[.,]\d+)?$/.test(s)) {
    const n = Number(s.replace(',', '.'));
    return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
  }
  let total = 0;
  let matched = false;
  const hm = /(\d+)\s*час/.exec(s);
  if (hm) { total += Number(hm[1]) * 3600; matched = true; }
  const mm = /(\d+)\s*мин/.exec(s);
  if (mm) { total += Number(mm[1]) * 60; matched = true; }
  const sm = /(\d+)\s*сек/.exec(s);
  if (sm) { total += Number(sm[1]); matched = true; }
  return matched ? total : null;
}

function parseChatUuid(value) {
  const m = /consultations\/([0-9a-f-]{36})/i.exec(String(value || ''));
  if (m) return m[1].toLowerCase();
  const m2 = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(String(value || ''));
  return m2 ? m2[1].toLowerCase() : '';
}

function loadOperatorDirectoryInfo() {
  const byUuid = new Map();
  const byName = new Map();
  try {
    const dir = readJsonFile(path.join(DATA_DIR, 'operator-directory.json'), {}) || {};
    for (const [uuid, value] of Object.entries(dir)) {
      const name = typeof value === 'string' ? value : value?.name;
      const rec = {
        uuid: String(uuid),
        name: String(name || '').trim(),
        dept: typeof value === 'object' && value ? String(value.dept || '').trim() : '',
        position: typeof value === 'object' && value ? String(value.position || '').trim() : '',
      };
      byUuid.set(rec.uuid, rec);
      const norm = normalizePersonName(rec.name);
      if (norm && !byName.has(norm)) byName.set(norm, rec);
      const short = personShortKey(rec.name);
      if (short && !byName.has(short)) byName.set(short, rec);
    }
  } catch { /* справочник не обязателен */ }
  return { byUuid, byName };
}

function operatorInfoFor(directory, { uuid = null, name = '' } = {}) {
  if (uuid && directory.byUuid.has(String(uuid))) return directory.byUuid.get(String(uuid));
  const norm = normalizePersonName(name);
  if (norm && directory.byName.has(norm)) return directory.byName.get(norm);
  const short = personShortKey(name);
  if (short && directory.byName.has(short)) return directory.byName.get(short);
  return null;
}

function resolvePrintedLineFolder(dept, fallbackFolder) {
  const s = String(dept || '').toLowerCase();
  if (/эдо\s*и\s*бп|бп\s*и\s*эдо/.test(s) && !/премиум/.test(s)) return 'channel,2834849';
  if (/интеграц/.test(s) && /ир\b|2л|втор/.test(s)) return 'channel,2834853';
  return fallbackFolder || CHAT_LINES[0].folder;
}

function lineNameOf(folder) {
  return getChatLine(folder).name;
}

function parsePrintedRow(row, roles, idx, fallbackFolder, operatorDirectory) {
  const created = parsePrintedDateInfo(row[roles.date]);
  const taken = roles.takenAt ? parsePrintedDateInfo(row[roles.takenAt]) : null;
  const closed = roles.closedAt ? parsePrintedDateInfo(row[roles.closedAt]) : null;
  const answered = roles.operatorAnsweredAt ? parsePrintedDateInfo(row[roles.operatorAnsweredAt]) : null;
  const lineArrival = roles.lineArrivalAt ? parsePrintedDateInfo(row[roles.lineArrivalAt]) : null;
  const chatUrlRaw = String(row[roles.chatUrl] ?? '').trim();
  const uuid = parseChatUuid(chatUrlRaw);
  const appealRaw = row[roles.appealId];
  let appealId = '';
  if (typeof appealRaw === 'number' && Number.isFinite(appealRaw)) appealId = String(Math.trunc(appealRaw));
  else appealId = String(appealRaw ?? '').trim();
  const chatId = appealId || uuid || `printed-${idx + 1}`;
  const operatorName = String(row[roles.operator] ?? '').trim();
  const operatorDept = String(row[roles.operatorDept] ?? '').trim();
  const operatorPosition = String(row[roles.operatorPosition] ?? '').trim();
  const sourceSite = String(row[roles.sourceSite] ?? '').trim();
  const channel = String(row[roles.channel] ?? '').trim();
  const problem = String(row[roles.problem] ?? '').trim();
  const client = String(row[roles.client] ?? '').trim();
  const counterparty = String(row[roles.counterparty] ?? '').trim();
  const clientPosition = String(row[roles.clientPosition] ?? '').trim();
  const ratingNum = row[roles.rating] === '' || row[roles.rating] == null ? null : Number(row[roles.rating]);
  const rating = ratingNum != null && Number.isFinite(ratingNum) ? ratingNum : null;
  const lineFolder = resolvePrintedLineFolder(operatorDept, fallbackFolder);
  const operatorInfo = operatorName ? operatorInfoFor(operatorDirectory, { name: operatorName }) : null;
  const operatorUuid = operatorInfo?.uuid || null;
  const standardUrl = uuid ? `https://online.saby.ru/consultations/${uuid}` : null;
  return {
    idx,
    appealId,
    chatId,
    uuid,
    chatUrl: standardUrl || chatUrlRaw || null,
    printedChatUrl: chatUrlRaw || null,
    sourceUrl: chatUrlRaw || standardUrl,
    sourceSite,
    channel,
    problem,
    rating,
    operatorName,
    operatorDept,
    operatorPosition,
    operatorUuid,
    client,
    counterparty,
    clientPosition,
    lineFolder,
    lineName: lineNameOf(lineFolder),
    queueSec: roles.queueSec ? parsePrintedDurationSec(row[roles.queueSec]) : null,
    solutionSec: roles.solutionSec ? parsePrintedDurationSec(row[roles.solutionSec]) : null,
    created,
    taken,
    closed,
    answered,
    lineArrival,
  };
}

function findOperatorUuidInEvents(events, operatorName) {
  for (const ev of events) {
    if (ev.type === 'take' && ev.uuid && samePersonName(ev.name, operatorName)) return String(ev.uuid);
  }
  for (const ev of events) {
    if (ev.type === 'message' && !ev.robot && ev.person && samePersonName(ev.name, operatorName)) return String(ev.person);
  }
  return null;
}

function buildFallbackPrintedTiming(p, operatorUuid) {
  const createdMs = p.created?.ms ?? p.taken?.ms ?? p.closed?.ms ?? null;
  const takenMs = p.taken?.ms ?? null;
  const closedMs = p.closed?.ms ?? null;
  const day = msToMskDay(closedMs ?? takenMs ?? createdMs) || null;
  const solutionAtMs = p.answered?.ms
    ?? (createdMs != null && p.solutionSec != null ? createdMs + p.solutionSec * 1000 : closedMs);
  return {
    key: `${p.chatId}:s1:1`,
    id: p.chatId,
    uuid: p.uuid || null,
    day,
    lineKey: p.lineFolder,
    source: 'printed',
    analysisStatus: 'printed-fallback',
    enriched: false,
    operatorUuid: operatorUuid || p.operatorUuid || null,
    operatorName: p.operatorName,
    operatorDept: p.operatorDept || '',
    operatorUnknown: !p.operatorName,
    operatorPosition: p.operatorPosition || '',
    client: p.client || '',
    counterparty: p.counterparty || '',
    channel: p.channel || '',
    createdAt: p.created?.raw || null,
    takenAt: p.taken?.raw || null,
    answeredAt: p.answered?.ms != null ? msToIso(p.answered.ms) : null,
    closedAt: p.closed?.raw || null,
    lastMessageAt: p.closed?.raw || p.answered?.raw || p.created?.raw || null,
    solutionAt: msToIso(solutionAtMs),
    solutionBasis: p.solutionSec == null ? null : 'printed',
    reactionStartAt: p.lineArrival?.ms != null ? msToIso(p.lineArrival.ms) : null,
    lineArrivalAt: p.lineArrival?.ms != null ? msToIso(p.lineArrival.ms) : null,
    reactionSec: p.queueSec,
    iterationSec: null,
    iterationsCount: null,
    solutionSec: p.solutionSec,
    clientResponseSec: null,
    clientResponseCount: 0,
    clientResponseTotalSec: 0,
    maxClientResponseSec: null,
    resumed: false,
    segment: 1,
    segmentsTotal: 1,
    operatorSegment: 1,
    operatorSegmentsTotal: 1,
    session: 1,
    sessionsTotal: 1,
    noReply: false,
    status: closedMs != null ? 'closed' : (takenMs != null ? 'answered' : 'new'),
    autoReplyCount: 0,
    autoReplyAt: null,
    autoReplyLastAt: null,
    sessionStartAt: p.lineArrival?.ms != null ? msToIso(p.lineArrival.ms) : (p.taken?.ms != null ? msToIso(p.taken.ms) : null),
    sessionStartRaw: p.lineArrival?.raw || p.taken?.raw || null,
    sessionEndAt: p.closed?.ms != null ? msToIso(p.closed.ms) : null,
    sessionEndRaw: p.closed?.raw || null,
    rating: p.rating ?? null,
    appealId: p.appealId || null,
    sourceSite: p.sourceSite || '',
    problem: p.problem || '',
    chatUrl: p.chatUrl || null,
    printedQueueSec: p.queueSec ?? null,
    printedSolutionSec: p.solutionSec ?? null,
  };
}

function buildEnrichedPrintedTiming(p, enrich, operatorUuid) {
  if (!enrich?.ok) {
    return {
      ...buildFallbackPrintedTiming(p, operatorUuid),
      analysisStatus: 'printed-fallback',
      enrichmentError: enrich?.error || 'анализ чата недоступен',
    };
  }
  const events = (enrich.events || [])
    .filter((ev) => ev && Number.isFinite(Number(ev.atMs)))
    .map((ev) => ({ ...ev, atMs: Number(ev.atMs) }))
    .sort((a, b) => a.atMs - b.atMs);
  const createdMs = p.created?.ms ?? p.taken?.ms ?? p.closed?.ms ?? null;
  const takenMs = p.taken?.ms ?? null;
  const closedMs = p.closed?.ms ?? null;
  const endMs = closedMs ?? takenMs ?? createdMs ?? null;
  const isOperatorMessage = (ev) => (
    ev.type === 'message'
    && !ev.robot
    && (
      (operatorUuid && ev.person && String(ev.person).toLowerCase() === String(operatorUuid).toLowerCase())
      || samePersonName(ev.name, p.operatorName)
    )
  );
  const hasEvidence = events.some((ev) => (
    (ev.type === 'take' && samePersonName(ev.name, p.operatorName)
      && takenMs != null && Math.abs(ev.atMs - takenMs) <= 180000)
    || (isOperatorMessage(ev)
      && Number.isFinite(Number(ev.atMs))
      && (takenMs == null || ev.atMs >= takenMs - 5000)
      && (endMs == null || ev.atMs <= endMs + 5000))
  ));
  if (!hasEvidence) {
    return {
      ...buildFallbackPrintedTiming(p, operatorUuid),
      analysisStatus: 'printed-fallback',
      enrichmentError: 'в событиях чата не найдена активность оператора из печатной формы',
    };
  }
  const takenForCalc = takenMs ?? (events.find((ev) => ev.type === 'take' && samePersonName(ev.name, p.operatorName))?.atMs ?? null);
  const safeTakenMs = takenForCalc;
  const steps = Array.isArray(enrich.lineSteps) ? enrich.lineSteps : [];
  let reactionStartMs = null;
  if (safeTakenMs != null) {
    let matchedStep = null;
    for (const step of steps) {
      if (step?.takeAtMs == null) continue;
      const take = Number(step.takeAtMs);
      if (!Number.isFinite(take)) continue;
      const diff = Math.abs(take - safeTakenMs);
      if (diff <= 120000 && (!matchedStep || diff < matchedStep.diff)) matchedStep = { step, diff };
    }
    if (matchedStep && matchedStep.step.queueAtMs != null) {
      const queueAtMs = Number(matchedStep.step.queueAtMs);
      // null/NaN нельзя приводить к 0 (Number(null) === 0): иначе реакция
      // считается от 1970-01-01 и превращается в десятки тысяч дней.
      if (Number.isFinite(queueAtMs) && queueAtMs > 0 && queueAtMs <= safeTakenMs + 2000) {
        reactionStartMs = Math.min(queueAtMs, safeTakenMs);
      }
    }
  }
  if (reactionStartMs == null && safeTakenMs != null) {
    const candidates = [];
    const pushCandidate = (ms, weight = 1) => {
      if (ms != null && Number.isFinite(Number(ms)) && Number(ms) <= safeTakenMs + 2000) {
        candidates.push({ ms: Number(ms), weight });
      }
    };
    pushCandidate(parseMskMs(enrich.assignedToQueueAt), 2);
    for (const ev of events) {
      if (ev.type === 'queue_return' || ev.type === 'reopen') pushCandidate(ev.atMs, 3);
      else if (ev.type === 'line_transfer') pushCandidate(ev.atMs, 1);
    }
    pushCandidate(p.lineArrival?.ms, 1);
    pushCandidate(p.created?.ms, 0);
    if (candidates.length) {
      candidates.sort((a, b) => (b.ms - a.ms) || (b.weight - a.weight));
      reactionStartMs = Math.min(candidates[0].ms, safeTakenMs);
    } else {
      reactionStartMs = safeTakenMs;
    }
  }
  if (reactionStartMs == null) reactionStartMs = safeTakenMs;
  const reactionSec = safeTakenMs != null && reactionStartMs != null
    ? Math.max(0, Math.round((safeTakenMs - reactionStartMs) / 1000))
    : null;

  const durations = [];
  // Первая итерация — время от взятия чата в работу до первого ответа
  // оператора (ожидание в очереди уже учтено в реакции). Последующие
  // итерации — от первого неотвеченного сообщения клиента до ответа.
  let pendingSinceMs = safeTakenMs;
  let firstReplyMs = null;
  let lastReplyMs = null;
  let lastMessageEventMs = null;
  for (const ev of events) {
    if (ev.type !== 'message' || ev.robot) continue;
    const atMs = Number(ev.atMs);
    if (!Number.isFinite(atMs)) continue;
    if (endMs != null && atMs > endMs + 1500) break;
    if (lastMessageEventMs == null || atMs > lastMessageEventMs) lastMessageEventMs = atMs;
    if (reactionStartMs != null && atMs < reactionStartMs - 1000) continue;
    if (isOperatorMessage(ev)) {
      if (safeTakenMs != null && atMs < safeTakenMs - 1500) continue;
      if (firstReplyMs == null) firstReplyMs = atMs;
      if (lastReplyMs == null || atMs > lastReplyMs) lastReplyMs = atMs;
      if (pendingSinceMs != null && atMs >= pendingSinceMs) {
        durations.push(Math.round((atMs - pendingSinceMs) / 1000));
        pendingSinceMs = null;
      }
    } else if (pendingSinceMs == null && (safeTakenMs == null || atMs >= safeTakenMs - 1500)) {
      pendingSinceMs = atMs;
    }
  }
  const iterationsCount = durations.length;
  const iterationSec = durations.length
    ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length)
    : null;
  let noReply = lastReplyMs == null;
  let solutionEndMs = safeTakenMs;
  let solutionBasis = 'no_reply';
  if (!noReply && safeTakenMs != null) {
    const closedForSolution = closedMs ?? endMs;
    if (closedForSolution != null && closedForSolution >= lastReplyMs && closedForSolution - lastReplyMs <= 300 * 1000) {
      solutionEndMs = closedForSolution;
      solutionBasis = 'closed';
    } else {
      solutionEndMs = lastReplyMs;
      solutionBasis = 'last_message';
    }
  }
  let solutionSec = safeTakenMs != null && solutionEndMs != null
    ? Math.max(0, Math.round((solutionEndMs - safeTakenMs) / 1000))
    : null;
  if (noReply) {
    solutionEndMs = safeTakenMs;
    solutionSec = safeTakenMs != null ? 0 : null;
  }
  const clientResponseDurationsSec = collectClientResponseDurations(events, {
    startMs: safeTakenMs,
    endMs,
    isOperatorMessage,
  });
  const clientMessageTimes = events
    .filter((ev) => (
      ev.type === 'message'
      && !ev.robot
      && !isOperatorMessage(ev)
      && Number.isFinite(Number(ev.atMs))
      && (safeTakenMs == null || ev.atMs >= safeTakenMs - 1000)
      && (endMs == null || ev.atMs <= endMs + 1500)
    ))
    .map((ev) => Number(ev.atMs));
  const autoReplyEvents = events.filter((ev) => (
    ev.type === 'auto_reply'
    && Number.isFinite(Number(ev.atMs))
    && (safeTakenMs == null || ev.atMs >= safeTakenMs - 1000)
    && (endMs == null || ev.atMs <= endMs + 1500)
    && clientMessageTimes.some((t) => t > Number(ev.atMs))
  ));
  const autoReplyCount = autoReplyEvents.length;
  const allReopens = events.filter((ev) => ev.type === 'reopen');
  const reopensBefore = allReopens.filter((ev) => safeTakenMs == null || ev.atMs <= safeTakenMs + 1500);
  const resumed = reopensBefore.length > 0;
  const sessionNo = reopensBefore.length + 1;
  const sessionsTotal = Math.max(sessionNo, allReopens.length + 1);
  const lastSessionReopen = reopensBefore.length ? reopensBefore[reopensBefore.length - 1] : null;
  const sessionStartMs = lastSessionReopen?.atMs ?? reactionStartMs ?? safeTakenMs;
  const day = msToMskDay(closedMs ?? safeTakenMs ?? createdMs) || null;
  return {
    key: `${p.chatId}:s${sessionNo}:1`,
    id: p.chatId,
    uuid: p.uuid || null,
    day,
    lineKey: p.lineFolder,
    source: 'printed+analysis',
    analysisStatus: 'enriched',
    enriched: true,
    operatorUuid: operatorUuid || p.operatorUuid || null,
    operatorName: p.operatorName,
    operatorDept: p.operatorDept || '',
    operatorUnknown: !p.operatorName,
    operatorPosition: p.operatorPosition || '',
    client: p.client || '',
    counterparty: p.counterparty || '',
    channel: p.channel || '',
    createdAt: p.created?.raw || null,
    takenAt: safeTakenMs != null ? msToMskRaw(safeTakenMs) : (p.taken?.raw || null),
    answeredAt: firstReplyMs != null ? msToIso(firstReplyMs) : null,
    closedAt: closedMs != null ? msToMskRaw(closedMs) : (p.closed?.raw || null),
    lastMessageAt: msToMskRaw(lastMessageEventMs) || p.closed?.raw || p.answered?.raw || null,
    solutionAt: msToIso(solutionEndMs),
    solutionBasis,
    reactionStartAt: msToIso(reactionStartMs),
    lineArrivalAt: msToIso(reactionStartMs),
    reactionSec,
    iterationSec,
    iterationsCount,
    solutionSec,
    ...summarizeClientResponseDurations(clientResponseDurationsSec),
    resumed,
    segment: sessionNo,
    segmentsTotal: sessionsTotal,
    operatorSegment: 1,
    operatorSegmentsTotal: 1,
    session: sessionNo,
    sessionsTotal,
    noReply,
    status: closedMs != null ? 'closed' : (safeTakenMs != null ? 'answered' : 'new'),
    autoReplyCount,
    autoReplyAt: autoReplyCount ? msToIso(autoReplyEvents[0].atMs) : null,
    autoReplyLastAt: autoReplyCount ? msToIso(autoReplyEvents[autoReplyEvents.length - 1].atMs) : null,
    sessionStartAt: msToIso(sessionStartMs),
    sessionStartRaw: msToMskRaw(sessionStartMs),
    sessionEndAt: closedMs != null ? msToIso(closedMs) : null,
    sessionEndRaw: closedMs != null ? msToMskRaw(closedMs) : null,
    rating: p.rating ?? null,
    appealId: p.appealId || null,
    sourceSite: p.sourceSite || '',
    problem: p.problem || '',
    chatUrl: p.chatUrl || null,
    printedQueueSec: p.queueSec ?? null,
    printedSolutionSec: p.solutionSec ?? null,
  };
}

async function fetchEnrichmentForRow(p) {
  if (!p.uuid) return { ok: false, error: 'в строке нет ссылки/UUID чата' };
  try {
    const raw = await fetchChatRawEvents({ chatUuid: p.uuid, includeHidden: true });
    if (!raw) return { ok: false, error: 'Saby не вернул EventsList' };
    const data = extractChatEventData(raw, p.uuid);
    if (!data || (!data.events?.length && !data.assignedToQueueAt)) {
      return { ok: false, error: 'в консультации нет событий (или нет доступа)' };
    }
    return {
      ok: true,
      events: data.events || [],
      lineSteps: data.lineSteps || [],
      assignedToQueueAt: data.assignedToQueueAt || null,
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err).slice(0, 200) };
  }
}

function buildSnapshotsFromPrintedTimings(timings, printedById) {
  const groups = new Map();
  for (const timing of timings) {
    if (!timing?.day) continue;
    const lineKey = timing.lineKey || CHAT_LINES[0].folder;
    const gKey = `${lineKey}|${timing.day}`;
    if (!groups.has(gKey)) groups.set(gKey, []);
    groups.get(gKey).push(timing);
  }
  const snapshots = [];
  for (const [, list] of groups) {
    const lineKey = list[0].lineKey || CHAT_LINES[0].folder;
    const day = list[0].day;
    const byOperator = new Map();
    for (const timing of list) {
      const printed = printedById.get(String(timing.id)) || null;
      const opName = timing.operatorName || 'Неизвестный оператор';
      if (!byOperator.has(opName)) {
        byOperator.set(opName, {
          uuid: timing.operatorUuid || null,
          op: opName,
          dept: timing.operatorDept || '',
          position: printed?.operatorPosition || timing.operatorPosition || '',
          n: 0,
          u: 0,
          a: 0,
          w: 0,
          c: 0,
          alert: null,
          overdue: 0,
          flag: false,
          chats: [],
          chatDetails: [],
          closedChats: [],
        });
      }
      const row = byOperator.get(opName);
      row.c += 1;
      row.closedChats.push({
        id: String(timing.id),
        uuid: timing.uuid || '',
        parent: 'closed',
        client: timing.client || '',
        counterparty: timing.counterparty || '',
        channel: timing.channel || '',
        createdAt: timing.createdAt || null,
        takenAt: timing.takenAt || null,
        closedAt: timing.closedAt || null,
        lastMessageAt: timing.lastMessageAt || null,
        answerTimeSec: null,
        assignedToQueueAt: timing.lineArrivalAt || null,
      });
    }
    const operators = [...byOperator.values()];
    const totalCompleted = operators.reduce((sum, row) => sum + row.c, 0);
    snapshots.push({
      ts: `${day} 23:59:00`,
      iso: new Date(`${day}T23:59:00+03:00`).toISOString(),
      day,
      source: 'upload',
      complete: true,
      lineKey,
      lineName: lineNameOf(lineKey),
      lineChannels: getChatLine(lineKey).channels,
      operators,
      queue: [],
      queueChats: [],
      totals: {
        new: 0,
        unanswered: 0,
        answered: 0,
        inProgress: 0,
        completed: totalCompleted,
        alerts: 0,
        overdue: 0,
        flags: 0,
      },
    });
  }
  snapshots.sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || String(a.lineKey).localeCompare(String(b.lineKey)));
  return snapshots;
}

async function fetchSecondLineClosedChatsForDay(day, operatorDirectory) {
  const ops = [...operatorDirectory.byUuid.values()]
    .filter((op) => op?.uuid && SECOND_LINE_OP_DEPTS.has(normDept(op.dept)));
  const results = await mapLimit(ops, 6, async (op) => {
    try {
      const r = await fetchClosedChats({
        operatorUuid: op.uuid,
        day,
        channels: SECOND_LINE_FOLDERS,
      });
      return { op, chats: r?.chats || [], error: null };
    } catch (err) {
      return { op, chats: [], error: String(err?.message || err).slice(0, 180) };
    }
  });
  const chats = new Map();
  const errors = [];
  for (const res of results) {
    if (res.error && errors.length < 10) errors.push(`${res.op.name || res.op.uuid}: ${res.error}`);
    for (const chat of res.chats) {
      if (!chat?.uuid) continue;
      if (!chats.has(chat.uuid)) chats.set(chat.uuid, { ...chat, line2Operator: res.op });
    }
  }
  return { chats: [...chats.values()], errors };
}

/**
 * Если чат из 2-й линии в этот день был эскалирован с 1-й линии ЭДО,
 * возвращает пару таймингов:
 *  - primary — сессия 1-й линии ЭДО до передачи на 2л (оператор/группа для
 *    атрибуции эскалации и метрик МПСП, плюс вклад в уникальные чаты дня);
 *  - secondLine — сессия 2-й ступени с sessionStartReason='transfer' на момент
 *    передачи (для escalatedChatIdsForDay и данных линии 2л).
 */
function buildEscalationTimingsForChat({
  chat, day, extraction, operatorDirectory, fallbackLineFolder,
}) {
  const events = (extraction?.events || [])
    .filter((ev) => ev && Number.isFinite(Number(ev.atMs)))
    .map((ev) => ({ ...ev, atMs: Number(ev.atMs) }))
    .sort((a, b) => a.atMs - b.atMs);
  const lineSteps = Array.isArray(extraction?.lineSteps) ? extraction.lineSteps : [];
  const transferEvent = events.find((ev) => (
    ev.type === 'line_transfer'
    && SECOND_LINE_FOLDER_BY_CHANNEL[String(ev.channelResponsible ?? '')]
    && msToMskDay(ev.atMs)
  ));
  if (!transferEvent) return null;
  // Эскалацией дня считаем первую передачу на 2-ю ступень именно в этот день.
  const transferMs = transferEvent.atMs;
  const transferDay = msToMskDay(transferMs);
  if (day && transferDay !== day) return null;
  const targetLineKey = SECOND_LINE_FOLDER_BY_CHANNEL[String(transferEvent.channelResponsible)];

  const resolveFirstLineDept = (ev) => {
    const rec = operatorInfoFor(operatorDirectory, {
      uuid: ev.uuid || ev.person || null,
      name: ev.name || '',
    });
    for (const candidate of [ev.place, rec?.dept]) {
      if (FIRST_LINE_EDO_DEPTS.has(normDept(candidate))) return String(candidate).trim();
    }
    return '';
  };
  const activities = [];
  for (const ev of events) {
    if (ev.atMs >= transferMs) break;
    if (ev.type === 'message' && !ev.robot && ev.name) {
      const dept = resolveFirstLineDept(ev);
      if (!dept) continue;
      const rec = operatorInfoFor(operatorDirectory, { uuid: ev.person || null, name: ev.name });
      activities.push({
        ms: ev.atMs, name: ev.name || rec?.name || '', uuid: ev.person || rec?.uuid || null, dept,
      });
    } else if (ev.type === 'take' && ev.name) {
      const dept = resolveFirstLineDept(ev);
      if (!dept) continue;
      const rec = operatorInfoFor(operatorDirectory, { uuid: ev.uuid || null, name: ev.name });
      activities.push({
        ms: ev.atMs, name: ev.name || rec?.name || '', uuid: ev.uuid || rec?.uuid || null, dept,
      });
    } else if (ev.type === 'line_transfer'
      && CHAT_LINES[0].channels.some((ch) => ch === `channel,${ev.channelResponsible}`)
      && ev.channelResponsible != null) {
      // Явная передача в 1-ю линию без оператора — отметка времени не нужна
      // для выбора оператора, но сама по себе тоже подтверждает 1л ЭДО.
    }
  }
  if (!activities.length) return null;
  const lastActivity = activities.reduce((best, item) => (item.ms >= best.ms ? item : best), activities[0]);
  const lastOpName = String(lastActivity.name || '').trim();
  const lastOpUuid = lastActivity.uuid
    || operatorInfoFor(operatorDirectory, { name: lastOpName })?.uuid
    || null;
  const lastOpInfo = operatorInfoFor(operatorDirectory, { uuid: lastOpUuid, name: lastOpName });
  const firstLineDept = lastOpInfo?.dept && FIRST_LINE_EDO_DEPTS.has(normDept(lastOpInfo.dept))
    ? lastOpInfo.dept
    : lastActivity.dept;
  if (!lastOpName || !FIRST_LINE_EDO_DEPTS.has(normDept(firstLineDept))) return null;

  const isOpMessage = (ev) => (
    ev.type === 'message'
    && !ev.robot
    && (
      (lastOpUuid && ev.person && String(ev.person).toLowerCase() === String(lastOpUuid).toLowerCase())
      || samePersonName(ev.name, lastOpName)
    )
  );
  const closedTransferMs = transferMs;
  const opTakes = events.filter((ev) => (
    ev.type === 'take'
    && ev.atMs < closedTransferMs
    && (
      (lastOpUuid && ev.uuid && String(ev.uuid).toLowerCase() === String(lastOpUuid).toLowerCase())
      || samePersonName(ev.name, lastOpName)
    )
  ));
  const opMessagesBefore = events.filter((ev) => isOpMessage(ev) && ev.atMs < closedTransferMs);
  const firstMsgMs = opMessagesBefore.length ? opMessagesBefore[0].atMs : lastActivity.ms;
  const takenMs = opTakes.length
    ? opTakes[opTakes.length - 1].atMs
    : Math.min(firstMsgMs, closedTransferMs);
  let reactionStartMs = null;
  let matchedStep = null;
  for (const step of lineSteps) {
    if (step?.takeAtMs == null) continue;
    const take = Number(step.takeAtMs);
    if (!Number.isFinite(take)) continue;
    const diff = Math.abs(take - takenMs);
    if (diff <= 120000 && (!matchedStep || diff < matchedStep.diff)) matchedStep = { step, diff };
  }
  if (matchedStep && matchedStep.step.queueAtMs != null) {
    const queueAtMs = Number(matchedStep.step.queueAtMs);
    if (Number.isFinite(queueAtMs) && queueAtMs > 0 && queueAtMs <= takenMs + 2000) {
      reactionStartMs = Math.min(queueAtMs, takenMs);
    }
  }
  if (reactionStartMs == null) {
    const candidates = [];
    const push = (ms) => {
      if (ms != null && Number.isFinite(Number(ms)) && Number(ms) <= takenMs + 2000) {
        candidates.push(Number(ms));
      }
    };
    push(parseMskMs(extraction?.assignedToQueueAt));
    for (const ev of events) {
      if (ev.atMs >= takenMs) break;
      if (ev.type === 'queue_return' || ev.type === 'reopen' || ev.type === 'line_transfer') push(ev.atMs);
    }
    if (events.length) push(events[0].atMs);
    reactionStartMs = candidates.length ? Math.max(...candidates) : takenMs;
  }
  if (reactionStartMs > takenMs) reactionStartMs = takenMs;
  const reactionSec = Math.max(0, Math.round((takenMs - reactionStartMs) / 1000));

  const durations = [];
  // Первая итерация — от взятия чата в работу, а не от постановки в очередь.
  let pendingSinceMs = takenMs;
  let firstReplyMs = null;
  let lastReplyMs = null;
  let lastMessageEventMs = null;
  for (const ev of events) {
    if (ev.atMs > closedTransferMs + 1500) break;
    if (ev.type !== 'message' || ev.robot) continue;
    const atMs = ev.atMs;
    if (lastMessageEventMs == null || atMs > lastMessageEventMs) lastMessageEventMs = atMs;
    if (atMs < reactionStartMs - 1000) continue;
    if (isOpMessage(ev)) {
      if (atMs < takenMs - 1500) continue;
      if (firstReplyMs == null) firstReplyMs = atMs;
      if (lastReplyMs == null || atMs > lastReplyMs) lastReplyMs = atMs;
      if (pendingSinceMs != null && atMs >= pendingSinceMs) {
        durations.push(Math.round((atMs - pendingSinceMs) / 1000));
        pendingSinceMs = null;
      }
    } else if (pendingSinceMs == null && atMs >= takenMs - 1500) {
      pendingSinceMs = atMs;
    }
  }
  const iterationsCount = durations.length;
  const iterationSec = durations.length
    ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length)
    : null;
  const noReply = lastReplyMs == null;
  const solutionEndMs = noReply ? takenMs : lastReplyMs;
  const solutionSec = Math.max(0, Math.round((solutionEndMs - takenMs) / 1000));
  const clientResponseDurationsSec = collectClientResponseDurations(events, {
    startMs: takenMs,
    endMs: closedTransferMs,
    isOperatorMessage: isOpMessage,
  });
  const clientMessageTimes = events
    .filter((ev) => (
      ev.type === 'message'
      && !ev.robot
      && !isOpMessage(ev)
      && ev.atMs >= takenMs - 1000
      && ev.atMs <= closedTransferMs + 1500
    ))
    .map((ev) => ev.atMs);
  const autoReplyEvents = events.filter((ev) => (
    ev.type === 'auto_reply'
    && ev.atMs >= takenMs - 1000
    && ev.atMs <= closedTransferMs + 1500
    && clientMessageTimes.some((t) => t > ev.atMs)
  ));
  const allReopens = events.filter((ev) => ev.type === 'reopen');
  const reopensBefore = allReopens.filter((ev) => ev.atMs <= takenMs + 1500);
  const sessionNo = reopensBefore.length + 1;
  const sessionsTotal = Math.max(sessionNo, allReopens.length + 1);
  const lastReopenBefore = reopensBefore.length ? reopensBefore[reopensBefore.length - 1] : null;
  const sessionStartMs = lastReopenBefore?.atMs ?? reactionStartMs;
  const firstEventMs = events.length ? events[0].atMs : takenMs;
  const createdCandidateMs = parseMskMs(chat?.createdAt);
  const createdMs = createdCandidateMs != null ? Math.min(createdCandidateMs, firstEventMs) : firstEventMs;
  const chatId = String(chat?.id || chat?.uuid || extraction?.uuid || '');
  const uuid = String(chat?.uuid || '').toLowerCase() || null;
  const lineKey = fallbackLineFolder || CHAT_LINES[0].folder;
  const dayOfPrimary = day || transferDay || msToMskDay(transferMs) || null;
  const primaryKey = `${chatId}:s${sessionNo}:1`;
  const primaryTiming = {
    key: primaryKey,
    id: chatId,
    uuid,
    day: dayOfPrimary,
    lineKey,
    source: 'escalation+analysis',
    analysisStatus: 'escalation-analysis',
    enriched: true,
    operatorUuid: lastOpUuid,
    operatorName: lastOpName,
    operatorDept: firstLineDept,
    operatorUnknown: false,
    operatorPosition: lastOpInfo?.position || '',
    client: chat?.client || '',
    counterparty: chat?.counterparty || '',
    channel: chat?.channel || '',
    createdAt: msToMskRaw(createdMs),
    takenAt: msToMskRaw(takenMs),
    answeredAt: firstReplyMs != null ? msToIso(firstReplyMs) : null,
    closedAt: null,
    lastMessageAt: msToMskRaw(lastMessageEventMs) || msToMskRaw(takenMs),
    solutionAt: msToIso(solutionEndMs),
    solutionBasis: noReply ? 'no_reply' : 'transfer',
    reactionStartAt: msToIso(reactionStartMs),
    lineArrivalAt: msToIso(reactionStartMs),
    reactionSec,
    iterationSec,
    iterationsCount,
    solutionSec,
    ...summarizeClientResponseDurations(clientResponseDurationsSec),
    resumed: reopensBefore.length > 0,
    segment: sessionNo,
    segmentsTotal: sessionsTotal,
    operatorSegment: 1,
    operatorSegmentsTotal: 1,
    session: sessionNo,
    sessionsTotal,
    noReply,
    status: 'transferred',
    autoReplyCount: autoReplyEvents.length,
    autoReplyAt: autoReplyEvents.length ? msToIso(autoReplyEvents[0].atMs) : null,
    autoReplyLastAt: autoReplyEvents.length ? msToIso(autoReplyEvents[autoReplyEvents.length - 1].atMs) : null,
    sessionStartAt: msToIso(sessionStartMs),
    sessionStartRaw: msToMskRaw(sessionStartMs),
    sessionEndAt: msToIso(transferMs),
    sessionEndRaw: msToMskRaw(transferMs),
    escalated: true,
    escalatedAt: msToIso(transferMs),
    escalatedFromLineKey: lineKey,
    escalatedToLineKey: targetLineKey,
  };

  const line2Op = chat?.line2Operator || null;
  const line2Info = operatorInfoFor(operatorDirectory, {
    uuid: line2Op?.uuid || chat?.operatorUuid || null,
    name: line2Op?.name || '',
  });
  const line2Name = String(line2Op?.name || line2Info?.name || '').trim();
  const line2Dept = String(line2Op?.dept || line2Info?.dept || '').trim();
  const line2Uuid = line2Op?.uuid || line2Info?.uuid || null;
  const is2LOp = (ev) => (
    ev.type === 'take'
    && ev.atMs >= transferMs - 1000
    && (
      (line2Uuid && ev.uuid && String(ev.uuid).toLowerCase() === String(line2Uuid).toLowerCase())
      || samePersonName(ev.name, line2Name)
    )
  );
  const take2L = events.find(is2LOp) || events.find((ev) => ev.type === 'take' && ev.atMs >= transferMs - 1000) || null;
  const line2TakeMs = take2L?.atMs ?? null;
  const closedMs = parseMskMs(chat?.closedAt);
  const line2Day = msToMskDay(closedMs ?? transferMs) || dayOfPrimary;
  const line2EndMs = closedMs ?? events[events.length - 1]?.atMs ?? transferMs;
  const is2LOperatorMessage = (ev) => {
    if (ev.type !== 'message' || ev.robot) return false;
    const rec = operatorInfoFor(operatorDirectory, { uuid: ev.person || null, name: ev.name || '' });
    const dept = rec?.dept || ev.place || '';
    if (SECOND_LINE_OP_DEPTS.has(normDept(dept))) return true;
    if (line2Uuid && ev.person && String(ev.person).toLowerCase() === String(line2Uuid).toLowerCase()) return true;
    return false;
  };
  const l2Durations = [];
  // Первая итерация на 2л — от взятия чата оператором 2л, а не от передачи.
  let l2PendingSince = line2TakeMs;
  let l2FirstReplyMs = null;
  let l2LastReplyMs = null;
  let l2LastMessageMs = null;
  for (const ev of events) {
    if (ev.atMs < transferMs - 1000) continue;
    if (ev.atMs > line2EndMs + 1500) break;
    if (ev.type !== 'message' || ev.robot) continue;
    if (l2LastMessageMs == null || ev.atMs > l2LastMessageMs) l2LastMessageMs = ev.atMs;
    if (is2LOperatorMessage(ev)) {
      if (line2TakeMs != null && ev.atMs < line2TakeMs - 1500) continue;
      if (l2FirstReplyMs == null) l2FirstReplyMs = ev.atMs;
      if (l2LastReplyMs == null || ev.atMs > l2LastReplyMs) l2LastReplyMs = ev.atMs;
      if (l2PendingSince != null && ev.atMs >= l2PendingSince) {
        l2Durations.push(Math.round((ev.atMs - l2PendingSince) / 1000));
        l2PendingSince = null;
      }
    } else if (l2PendingSince == null && (line2TakeMs == null || ev.atMs >= line2TakeMs - 1500)) {
      l2PendingSince = ev.atMs;
    }
  }
  let l2SolutionEndMs = null;
  let l2SolutionBasis = 'closed';
  if (l2LastReplyMs != null) {
    if (closedMs != null && closedMs >= l2LastReplyMs && closedMs - l2LastReplyMs <= 300 * 1000) {
      l2SolutionEndMs = closedMs;
      l2SolutionBasis = 'closed';
    } else {
      l2SolutionEndMs = l2LastReplyMs;
      l2SolutionBasis = 'last_message';
    }
  } else if (closedMs != null) {
    l2SolutionEndMs = closedMs;
  }
  const l2ClientResponseDurationsSec = collectClientResponseDurations(events, {
    startMs: line2TakeMs ?? transferMs,
    endMs: line2EndMs,
    isOperatorMessage: is2LOperatorMessage,
  });
  const line2Timing = {
    key: `${chatId}:s1:1`,
    id: chatId,
    uuid,
    day: line2Day,
    lineKey: targetLineKey,
    source: 'escalation+analysis',
    analysisStatus: 'escalation-line2',
    enriched: true,
    operatorUuid: line2Uuid,
    operatorName: line2Name || 'Не определён',
    operatorDept: line2Dept,
    operatorUnknown: !line2Name,
    operatorPosition: line2Info?.position || '',
    client: chat?.client || '',
    counterparty: chat?.counterparty || '',
    channel: chat?.channel || '',
    createdAt: msToMskRaw(createdMs),
    takenAt: msToMskRaw(line2TakeMs),
    answeredAt: l2FirstReplyMs != null ? msToIso(l2FirstReplyMs) : null,
    closedAt: closedMs != null ? msToMskRaw(closedMs) : (chat?.closedAt || null),
    lastMessageAt: msToMskRaw(l2LastMessageMs) || chat?.lastMessageAt || null,
    solutionAt: msToIso(l2SolutionEndMs),
    solutionBasis: l2SolutionBasis,
    reactionStartAt: msToIso(transferMs),
    lineArrivalAt: msToIso(transferMs),
    reactionSec: line2TakeMs != null ? Math.max(0, Math.round((line2TakeMs - transferMs) / 1000)) : null,
    iterationSec: l2Durations.length
      ? Math.round(l2Durations.reduce((sum, value) => sum + value, 0) / l2Durations.length)
      : null,
    iterationsCount: l2Durations.length,
    solutionSec: l2SolutionEndMs != null && line2TakeMs != null
      ? Math.max(0, Math.round((l2SolutionEndMs - line2TakeMs) / 1000))
      : null,
    ...summarizeClientResponseDurations(l2ClientResponseDurationsSec),
    resumed: allReopens.some((ev) => ev.atMs > transferMs + 1000),
    segment: 1,
    segmentsTotal: 1,
    operatorSegment: 1,
    operatorSegmentsTotal: 1,
    session: 1,
    sessionsTotal: 1,
    noReply: false,
    status: 'closed',
    autoReplyCount: null,
    autoReplyAt: null,
    autoReplyLastAt: null,
    sessionStartAt: msToIso(transferMs),
    sessionStartRaw: msToMskRaw(transferMs),
    sessionStartReason: 'transfer',
    sessionEndAt: closedMs != null ? msToIso(closedMs) : null,
    sessionEndRaw: closedMs != null ? msToMskRaw(closedMs) : null,
    escalated: true,
    escalatedAt: msToIso(transferMs),
    escalatedFromLineKey: lineKey,
    escalatedToLineKey: targetLineKey,
  };
  return {
    primaryTiming,
    line2Timing,
    summary: {
      day: dayOfPrimary,
      id: chatId,
      uuid,
      client: chat?.client || '',
      channel: chat?.channel || '',
      closedAt: chat?.closedAt || null,
      escalatedAt: msToIso(transferMs),
      fromLineKey: lineKey,
      toLineKey: targetLineKey,
      firstLineOperator: lastOpName,
      firstLineDept,
      secondLineOperator: line2Name,
      secondLineDept: line2Dept,
      primaryTimingKey: primaryKey,
      secondLineTimingKey: line2Timing.key,
    },
  };
}

async function analyzeEscalationsForDays({
  days, operatorDirectory, fallbackLineFolder, existingUuids = new Set(), concurrency = 4,
}) {
  const primaryTimings = [];
  const secondLineTimings = [];
  const chats = [];
  const errors = [];
  const seenUuids = new Set();
  for (const day of days) {
    let closed = { chats: [], errors: [] };
    try {
      closed = await fetchSecondLineClosedChatsForDay(day, operatorDirectory);
      if (closed.errors?.length) errors.push(...closed.errors.slice(0, 5));
    } catch (err) {
      errors.push(`2л ${day}: ${String(err?.message || err).slice(0, 180)}`);
      continue;
    }
    const candidates = closed.chats.filter((chat) => (
      chat?.uuid && !existingUuids.has(String(chat.uuid).toLowerCase()) && !seenUuids.has(String(chat.uuid).toLowerCase())
    ));
    if (!candidates.length) continue;
    const results = await mapLimit(candidates, Math.max(1, Math.min(6, Number(concurrency) || 4)), async (chat) => {
      try {
        const raw = await fetchChatRawEvents({ chatUuid: chat.uuid, includeHidden: true });
        if (!raw) return { chat, error: 'Saby не вернул EventsList' };
        const extraction = extractChatEventData(raw, chat.uuid);
        return { chat, extraction, error: null };
      } catch (err) {
        return { chat, error: String(err?.message || err).slice(0, 180) };
      }
    });
    for (const res of results) {
      if (res.error) {
        if (errors.length < 20) errors.push(`2л #${res.chat.id || res.chat.uuid}: ${res.error}`);
        continue;
      }
      const built = buildEscalationTimingsForChat({
        chat: res.chat,
        day,
        extraction: res.extraction,
        operatorDirectory,
        fallbackLineFolder,
      });
      if (!built) continue;
      seenUuids.add(String(res.chat.uuid).toLowerCase());
      primaryTimings.push(built.primaryTiming);
      secondLineTimings.push(built.line2Timing);
      chats.push(built.summary);
    }
  }
  return { primaryTimings, secondLineTimings, chats, errors };
}

const OUTLIER_CLUSTER_GAP_DAYS = 10;
const OUTLIER_CLUSTER_GAP_MS = OUTLIER_CLUSTER_GAP_DAYS * 86400000;

function printedRowDay(row) {
  return row?.closed?.day || row?.taken?.day || row?.created?.day || null;
}

/**
 * Отделяет строки-аномалии другого периода от основной массы загрузки.
 * Например, в экспорте за сентябрь 2026 могут встретиться единичные строки
 * 2021–2023 годов: дни группируются в кластеры по непрерывности (пауза
 * ≤ 10 дней), основным считается кластер с наибольшим числом строк, а
 * маленькие изолированные кластеры (≤ 1% основной массы, но не более 3 строк
 * для малых файлов) помечаются как аномалии и не загружаются.
 */
export function splitOutlierPrintedRows(printedRows) {
  const list = Array.isArray(printedRows) ? printedRows : [];
  const dayCounts = new Map();
  for (const row of list) {
    const day = printedRowDay(row);
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
  }
  if (dayCounts.size < 2) {
    return {
      kept: list,
      outliers: [],
      anomalyDays: [],
      dominantRange: dayCounts.size
        ? { from: [...dayCounts.keys()][0], to: [...dayCounts.keys()][0] }
        : null,
    };
  }
  const sortedDays = [...dayCounts.keys()].sort();
  const clusters = [];
  for (const day of sortedDays) {
    const ms = Date.parse(`${day}T00:00:00Z`);
    const last = clusters[clusters.length - 1];
    if (last && Number.isFinite(ms) && ms - last.lastMs <= OUTLIER_CLUSTER_GAP_MS) {
      last.days.push(day);
      last.lastMs = ms;
      last.count += dayCounts.get(day) || 0;
    } else {
      clusters.push({
        days: [day],
        firstMs: ms,
        lastMs: ms,
        count: dayCounts.get(day) || 0,
      });
    }
  }
  const dominant = clusters.reduce((best, cluster) => (
    !best || cluster.count > best.count ? cluster : best
  ), null);
  const limit = Math.max(3, Math.floor((dominant?.count || 0) * 0.01));
  const outlierDays = new Set();
  for (const cluster of clusters) {
    if (cluster === dominant) continue;
    if (cluster.count <= limit) {
      for (const day of cluster.days) outlierDays.add(day);
    }
  }
  if (!outlierDays.size) {
    const dominantDays = dominant?.days || sortedDays;
    return {
      kept: list,
      outliers: [],
      anomalyDays: [],
      dominantRange: { from: dominantDays[0], to: dominantDays[dominantDays.length - 1] },
    };
  }
  const kept = [];
  const outliers = [];
  for (const row of list) {
    const day = printedRowDay(row);
    if (day && outlierDays.has(day)) outliers.push(row);
    else kept.push(row);
  }
  const anomalyDays = [...dayCounts.entries()]
    .filter(([day]) => outlierDays.has(day))
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, count]) => ({ day, count }));
  const dominantDays = dominant?.days || sortedDays;
  return {
    kept,
    outliers,
    anomalyDays,
    dominantRange: { from: dominantDays[0], to: dominantDays[dominantDays.length - 1] },
  };
}

export async function buildPrintedChatListImport({
  table,
  roles,
  fallbackLineFolder = CHAT_LINES[0].folder,
  enrichChatAnalysis = true,
  concurrency = 4,
} = {}) {
  const operatorDirectory = loadOperatorDirectoryInfo();
  const rows = table?.rows || [];
  const allPrintedRows = rows.map((row, idx) => parsePrintedRow(row, roles, idx, fallbackLineFolder, operatorDirectory));
  const rowSplit = splitOutlierPrintedRows(allPrintedRows);
  const printedRows = rowSplit.kept;
  const outlierRows = rowSplit.outliers;
  const hasSession = fs.existsSync(path.join(DATA_DIR, 'saby-session.json'));
  const canEnrich = Boolean(enrichChatAnalysis && hasSession);
  const enrichmentResults = canEnrich
    ? await mapLimit(printedRows, Math.max(1, Math.min(8, Number(concurrency) || 4)), fetchEnrichmentForRow)
    : printedRows.map(() => ({
      ok: false,
      error: enrichChatAnalysis ? 'нет файла сессии Saby (data/saby-session.json)' : 'анализ чата отключён',
    }));
  const timings = [];
  const printedById = new Map();
  const items = [];
  let enrichedChats = 0;
  let fallbackChats = 0;
  const enrichmentErrors = [];
  for (let i = 0; i < printedRows.length; i += 1) {
    const p = printedRows[i];
    printedById.set(String(p.chatId), p);
    const enrich = enrichmentResults[i] || { ok: false, error: 'нет результата анализа' };
    const events = enrich.ok ? (enrich.events || []) : [];
    const operatorUuid = p.operatorUuid || (events.length ? findOperatorUuidInEvents(events, p.operatorName) : null);
    const timing = buildEnrichedPrintedTiming(p, enrich.ok ? enrich : null, operatorUuid);
    if (timing.enriched) {
      enrichedChats += 1;
      items.push({
        appealId: p.appealId,
        uuid: p.uuid,
        operatorName: p.operatorName,
        day: timing.day,
        lineKey: p.lineFolder,
        enriched: true,
        error: null,
      });
    } else {
      fallbackChats += 1;
      const error = timing.enrichmentError || enrich.error || 'анализ чата недоступен';
      enrichmentErrors.push({ appealId: p.appealId || p.chatId, error });
      items.push({
        appealId: p.appealId,
        uuid: p.uuid,
        operatorName: p.operatorName,
        day: timing.day,
        lineKey: p.lineFolder,
        enriched: false,
        error,
      });
    }
    timings.push(timing);
  }
  const days = [...new Set(timings.map((t) => t.day).filter(Boolean))].sort();
  // Эскалированные на 2л чаты не попадают в печатную форму 1-й линии (их
  // закрывает оператор 2-й ступени), но участвуют в знаменателе/числителе
  // «Эскалации на 2л» и в уникальных чатах дня. Для каждого импортируемого дня
  // запрашиваем закрытые чаты операторов 2л в Saby, по EventsList проверяем, что
  // чат до передачи на 2л вёл сотрудник 1л ЭДО, и добавляем:
  //  - первичный тайминг 1л ЭДО (для МПСП и атрибуции эскалации);
  //  - тайминг 2л с sessionStartReason='transfer' (для escalatedChatIdsForDay).
  let escalationInfo = { primaryTimings: [], secondLineTimings: [], chats: [], errors: [] };
  if (canEnrich && days.length) {
    try {
      const existingUuids = new Set(
        printedRows.map((p) => String(p.uuid || '').toLowerCase()).filter(Boolean),
      );
      escalationInfo = await analyzeEscalationsForDays({
        days,
        operatorDirectory,
        fallbackLineFolder,
        existingUuids,
        concurrency,
      });
    } catch (err) {
      escalationInfo.errors = [`эскалации на 2л: ${String(err?.message || err).slice(0, 200)}`];
    }
  }
  const snapshotTimings = [...timings, ...escalationInfo.secondLineTimings];
  const snapshots = buildSnapshotsFromPrintedTimings(snapshotTimings, printedById);
  const chatTimingsByLine = {};
  const pushTimingByLine = (timing) => {
    const lineKey = timing.lineKey || fallbackLineFolder;
    if (!chatTimingsByLine[lineKey]) chatTimingsByLine[lineKey] = [];
    chatTimingsByLine[lineKey].push(timing);
  };
  for (const timing of timings) pushTimingByLine(timing);
  for (const timing of escalationInfo.primaryTimings) pushTimingByLine(timing);
  for (const timing of escalationInfo.secondLineTimings) pushTimingByLine(timing);
  const operators = new Set(timings.map((t) => t.operatorName).filter(Boolean));
  const lines = new Set(timings.map((t) => t.lineKey).filter(Boolean));
  const createdDays = printedRows.map((p) => p.created?.day).filter(Boolean).sort();
  const anomalies = {
    count: outlierRows.length,
    days: rowSplit.anomalyDays,
    dominantRange: rowSplit.dominantRange,
    rows: outlierRows.slice(0, 100).map((p) => ({
      appealId: p.appealId,
      chatId: p.chatId,
      uuid: p.uuid,
      operatorName: p.operatorName,
      createdAt: p.created?.raw || null,
      takenAt: p.taken?.raw || null,
      closedAt: p.closed?.raw || null,
      day: printedRowDay(p),
      sourceUrl: p.sourceUrl,
    })),
  };
  return {
    snapshots,
    chatTimingsByLine,
    timings,
    days,
    rowsCount: allPrintedRows.length,
    parsedCount: allPrintedRows.length,
    acceptedRowsCount: printedRows.length,
    timingsCount: timings.length,
    anomalies,
    escalationChats: escalationInfo.chats,
    escalationErrors: escalationInfo.errors,
    operatorsCount: operators.size,
    linesCount: lines.size,
    dateRange: createdDays.length ? { from: createdDays[0], to: createdDays[createdDays.length - 1] } : null,
    enrichedChats,
    fallbackChats,
    canEnrich,
    enrichmentErrors,
    items,
    missingFields: [...PRINTED_CHAT_LIST_MISSING_FIELDS],
    printedRows: printedRows.map((p, i) => ({
      appealId: p.appealId,
      chatId: p.chatId,
      uuid: p.uuid,
      operatorName: p.operatorName,
      operatorDept: p.operatorDept,
      operatorPosition: p.operatorPosition,
      client: p.client,
      counterparty: p.counterparty,
      channel: p.channel,
      sourceSite: p.sourceSite,
      problem: p.problem,
      rating: p.rating,
      createdAt: p.created?.raw || null,
      lineArrivalAt: p.lineArrival?.raw || null,
      takenAt: p.taken?.raw || null,
      operatorAnsweredAt: p.answered?.raw || null,
      closedAt: p.closed?.raw || null,
      printedQueueSec: p.queueSec,
      printedSolutionSec: p.solutionSec,
      lineKey: p.lineFolder,
      sourceUrl: p.sourceUrl,
      enriched: Boolean(items[i]?.enriched),
      enrichmentError: items[i]?.error || null,
    })),
  };
}
