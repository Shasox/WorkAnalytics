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
import { fetchChatRawEvents, mapLimit } from './chats-client.mjs';
import { extractChatEventData } from './chat-arrivals.mjs';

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

function samePersonName(a, b) {
  if (!a || !b) return false;
  const na = normalizePersonName(a);
  const nb = normalizePersonName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ka = personShortKey(a);
  return Boolean(ka) && ka === personShortKey(b);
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

function loadOperatorNameMap() {
  const map = new Map();
  try {
    const dir = readJsonFile(path.join(DATA_DIR, 'operator-directory.json'), {}) || {};
    for (const [uuid, value] of Object.entries(dir)) {
      const name = typeof value === 'string' ? value : value?.name;
      const norm = normalizePersonName(name);
      if (norm && !map.has(norm)) map.set(norm, String(uuid));
    }
  } catch { /* справочник не обязателен */ }
  return map;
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

function parsePrintedRow(row, roles, idx, fallbackFolder, operatorNameMap) {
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
  const opNorm = normalizePersonName(operatorName);
  const operatorUuid = opNorm ? (operatorNameMap.get(opNorm) || null) : null;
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
      const take = Number(step?.takeAtMs);
      if (!Number.isFinite(take)) continue;
      const diff = Math.abs(take - safeTakenMs);
      if (diff <= 120000 && (!matchedStep || diff < matchedStep.diff)) matchedStep = { step, diff };
    }
    if (matchedStep && Number.isFinite(Number(matchedStep.step.queueAtMs))) {
      reactionStartMs = Number(matchedStep.step.queueAtMs);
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
  let pendingSinceMs = reactionStartMs;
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
  const solutionSec = safeTakenMs != null && solutionEndMs != null
    ? Math.max(0, Math.round((solutionEndMs - safeTakenMs) / 1000))
    : null;
  if (noReply) {
    solutionEndMs = safeTakenMs;
    solutionSec = safeTakenMs != null ? 0 : null;
  }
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

export async function buildPrintedChatListImport({
  table,
  roles,
  fallbackLineFolder = CHAT_LINES[0].folder,
  enrichChatAnalysis = true,
  concurrency = 4,
} = {}) {
  const operatorNameMap = loadOperatorNameMap();
  const rows = table?.rows || [];
  const printedRows = rows.map((row, idx) => parsePrintedRow(row, roles, idx, fallbackLineFolder, operatorNameMap));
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
  const snapshots = buildSnapshotsFromPrintedTimings(timings, printedById);
  const chatTimingsByLine = {};
  for (const timing of timings) {
    const lineKey = timing.lineKey || fallbackLineFolder;
    if (!chatTimingsByLine[lineKey]) chatTimingsByLine[lineKey] = [];
    chatTimingsByLine[lineKey].push(timing);
  }
  const days = [...new Set(timings.map((t) => t.day).filter(Boolean))].sort();
  const operators = new Set(timings.map((t) => t.operatorName).filter(Boolean));
  const lines = new Set(timings.map((t) => t.lineKey).filter(Boolean));
  const createdDays = printedRows.map((p) => p.created?.day).filter(Boolean).sort();
  return {
    snapshots,
    chatTimingsByLine,
    timings,
    days,
    rowsCount: printedRows.length,
    parsedCount: printedRows.length,
    timingsCount: timings.length,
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
