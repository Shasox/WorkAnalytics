/**
 * Сервис раздела «Телефония → Задачи»:
 *  - хранение задач в data/tasks/<id>/task.json;
 *  - выбор длительных чатов (> 20 минут) из dataset.json;
 *  - анализ чата по ссылке: события → XLSX/CSV в отдельную папку → оценка негатива;
 *  - общие хелперы для фонового раннера и API.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fetchChatRawEvents } from './chats-client.mjs';
import { appendChatLog, classifyChatError } from './chat-logs.mjs';
import {
  parseUuid,
  buildExportData,
  writeExportFiles,
} from './export-chat-events.mjs';
import { analyzeChatNegativity } from './negativity-analysis.mjs';
import { filterEffectiveAutoReplyEvents } from './chat-arrivals.mjs';

const __filename = fileURLToPath(import.meta.url);
export const ROOT = path.resolve(path.dirname(__filename), '..');
export const TASKS_DIR = path.join(ROOT, 'data', 'tasks');
export const EXPORTS_DIR = path.join(ROOT, 'data', 'exports');
export const DATASET_FILE = path.join(ROOT, 'public', 'data', 'dataset.json');
export const DEFAULT_THRESHOLD_SEC = 20 * 60;
export const MIN_THRESHOLD_SEC = 60;
export const MAX_THRESHOLD_SEC = 24 * 60 * 60;

export function ensureTaskDirs() {
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  fs.mkdirSync(EXPORTS_DIR, { recursive: true });
}

export function loadDataset() {
  try {
    return JSON.parse(fs.readFileSync(DATASET_FILE, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function newTaskId(prefix = 'long') {
  const d = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const stamp = `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`
    + `-${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`;
  const rand = crypto.randomBytes(2).toString('hex');
  return `${prefix}-${stamp}-${rand}`;
}

export function isValidTaskId(id) {
  return /^(long|link)-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/i.test(String(id || ''));
}

export function saveTask(task) {
  if (!task?.id || !isValidTaskId(task.id)) throw new Error('Некорректный ID задачи');
  ensureTaskDirs();
  const dir = path.join(TASKS_DIR, task.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'task.json');
  fs.writeFileSync(file, JSON.stringify(task, null, 1), 'utf8');
  return file;
}

export function readTask(id) {
  if (!isValidTaskId(id)) return null;
  try {
    const file = path.join(TASKS_DIR, String(id), 'task.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export function taskSummary(task) {
  if (!task) return null;
  return {
    id: task.id,
    type: task.type,
    title: task.title,
    createdAt: task.createdAt,
    finishedAt: task.finishedAt || null,
    status: task.status,
    params: task.params || {},
    progress: task.progress || null,
    totals: task.totals || null,
    error: task.error || null,
    itemsCount: Array.isArray(task.items) ? task.items.length : 0,
  };
}

export function listTasks(limit = 50) {
  ensureTaskDirs();
  let dirs = [];
  try {
    dirs = fs.readdirSync(TASKS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && isValidTaskId(d.name))
      .map((d) => d.name);
  } catch {
    return [];
  }
  const tasks = [];
  for (const id of dirs) {
    const task = readTask(id);
    if (task) tasks.push(taskSummary(task));
  }
  tasks.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return tasks.slice(0, Math.max(1, limit));
}

export function getChatLines(dataset) {
  const out = [];
  const chats = dataset?.chats || {};
  if (Array.isArray(chats.chatTimings) || chats.line) {
    out.push({
      key: chats.line?.key || chats.line?.folder || 'channel,334073',
      name: chats.line?.name || '1-я линия ЭДО',
      timings: Array.isArray(chats.chatTimings) ? chats.chatTimings : [],
    });
  }
  for (const [key, value] of Object.entries(chats.byLine || {})) {
    out.push({
      key,
      name: value?.line?.name || key,
      timings: Array.isArray(value?.chatTimings) ? value.chatTimings : [],
    });
  }
  return out;
}

export function getAvailableDays(dataset) {
  const set = new Set();
  for (const line of getChatLines(dataset)) {
    for (const t of line.timings) {
      if (t?.day) set.add(String(t.day));
    }
  }
  return [...set].sort((a, b) => b.localeCompare(a));
}

function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Длительные чаты выбранного дня/линии: solutionSec > thresholdSec (по умолчанию > 20 мин).
 * Дубликаты uuid (возобновления/передачи между линиями) схлопываются в самый длинный сегмент.
 */
export function selectLongChats(dataset, { day = '', lineKey = 'all', thresholdSec = DEFAULT_THRESHOLD_SEC } = {}) {
  const threshold = Math.min(MAX_THRESHOLD_SEC, Math.max(MIN_THRESHOLD_SEC, Number(thresholdSec) || DEFAULT_THRESHOLD_SEC));
  const lines = getChatLines(dataset).filter((line) => !lineKey || lineKey === 'all' || line.key === lineKey);
  const bestByUuid = new Map();
  for (const line of lines) {
    for (const timing of line.timings) {
      if (!timing?.uuid) continue;
      if (day && String(timing.day || '') !== String(day)) continue;
      const solutionSec = numOrNull(timing.solutionSec);
      if (solutionSec == null || solutionSec <= threshold) continue;
      const candidate = { timing, lineKey: line.key, lineName: line.name, solutionSec };
      const prev = bestByUuid.get(String(timing.uuid));
      if (!prev) {
        bestByUuid.set(String(timing.uuid), candidate);
        continue;
      }
      if (candidate.solutionSec > prev.solutionSec) {
        bestByUuid.set(String(timing.uuid), candidate);
      } else if (candidate.solutionSec === prev.solutionSec
        && timing.status === 'closed' && prev.timing.status !== 'closed') {
        bestByUuid.set(String(timing.uuid), candidate);
      }
    }
  }
  return [...bestByUuid.values()].sort((a, b) => (
    b.solutionSec - a.solutionSec
    || String(a.timing.operatorName || '').localeCompare(String(b.timing.operatorName || ''), 'ru')
    || String(a.timing.id || '').localeCompare(String(b.timing.id || ''))
  ));
}

export function findTimingForUuid(dataset, uuid) {
  const target = String(uuid || '').toLowerCase();
  if (!target) return null;
  let best = null;
  for (const line of getChatLines(dataset)) {
    for (const timing of line.timings) {
      if (String(timing?.uuid || '').toLowerCase() !== target) continue;
      const candidate = { timing, lineKey: line.key, lineName: line.name, solutionSec: numOrNull(timing.solutionSec) ?? -1 };
      if (!best) { best = candidate; continue; }
      if (candidate.solutionSec > best.solutionSec) best = candidate;
      else if (candidate.solutionSec === best.solutionSec) {
        if (timing.status === 'closed' && best.timing.status !== 'closed') best = candidate;
        else if (timing.status === best.timing.status && String(timing.day || '') > String(best.timing.day || '')) best = candidate;
      }
    }
  }
  return best;
}

export function toExportRel(absPath) {
  return path.relative(EXPORTS_DIR, absPath).split(path.sep).join('/');
}

export function resolveExportFile(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').trim();
  if (!rel || rel.startsWith('/') || rel.includes('..') || rel.includes('\0') || /^[a-z]:/i.test(rel)) return null;
  const abs = path.resolve(EXPORTS_DIR, rel.split('/').join(path.sep));
  const rootWithSep = path.resolve(EXPORTS_DIR) + path.sep;
  if (!abs.startsWith(rootWithSep)) return null;
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  return abs;
}

export function stripEventForUi(ev) {
  return {
    index: ev.index,
    date: ev.date,
    time: ev.time,
    dateTime: ev.dateTime,
    serviceType: ev.serviceType || '',
    typeLabel: ev.typeLabel || '',
    author: ev.author || '',
    role: ev.role || '',
    place: ev.place || '',
    text: ev.text || '',
    filesText: ev.filesText || '',
    details: ev.details || '',
  };
}

export function summarizeTotals(items = []) {
  const totals = {
    total: items.length,
    analyzed: 0,
    failed: 0,
    negative: 0,
    requiresTask: 0,
    high: 0,
    medium: 0,
    low: 0,
    none: 0,
    autoReply: 0,
    clientWait: 0,
    forbiddenChats: 0,
  };
  for (const item of items) {
    if (!item) continue;
    if (item.error) { totals.failed += 1; continue; }
    const n = item.negativity;
    if (!n) { totals.failed += 1; continue; }
    totals.analyzed += 1;
    if (n.negative) totals.negative += 1;
    if (n.requiresTask) totals.requiresTask += 1;
    if (n.severity === 'high') totals.high += 1;
    else if (n.severity === 'medium') totals.medium += 1;
    else if (n.severity === 'low') totals.low += 1;
    else totals.none += 1;
    if (Number(n.autoReplyCount) > 0) totals.autoReply += 1;
    if (Array.isArray(n.riskFactors) && n.riskFactors.some((r) => r.id === 'auto_reply')) totals.clientWait += 1;
    if (Number(n.operatorChecks?.forbidden?.total) > 0) totals.forbiddenChats += 1;
  }
  return totals;
}

/**
 * Общий конструктор элемента задачи по разобранным событиям чата.
 * Используется и для одиночной ссылки, и для пакетного анализа длительных чатов.
 */
export function buildChatTaskItem({
  data,
  uuid,
  timing = null,
  lineName = '',
  sourceUrl = '',
  files = null,
  includeEvents = false,
  thresholdSec = DEFAULT_THRESHOLD_SEC,
  extra = {},
}) {
  const queueNames = (data?.events || [])
    .map((ev) => String(ev.rawKeys?.queue_name || '').replace(/^"|"$/g, '').trim())
    .filter(Boolean);
  // Для чата после чат-бота берём именно линию («1-я линия ЭДО»), а не меню бота
  const queueHint = queueNames.find((name) => /линия/i.test(name)) || queueNames[0] || '';
  const finalLineName = String(lineName || timing?.lineName || queueHint || '').replace(/^"|"$/g, '').trim();
  const negativity = analyzeChatNegativity({
    data,
    timing,
    lineName: finalLineName,
    sourceUrl,
    thresholdSec,
  });
  const opSummary0 = data?.operatorSummary?.[0] || {};
  const firstEvent = data?.events?.[0] || null;
  const clientFromMessages = (data?.participantRows || []).find((p) => p.role === 'Клиент')?.author || '';
  const operatorNames = (data?.operatorSummary || []).map((o) => o.name).filter(Boolean);
  const autoReplyEvents = filterEffectiveAutoReplyEvents(data?.events || []);
  const solutionSec = numOrNull(timing?.solutionSec)
    ?? numOrNull(extra?.solutionSec)
    ?? (includeEvents ? numOrNull(data?.domainStats?.durationSec) : null);
  const item = {
    key: timing?.key || `${uuid}:link`,
    id: timing?.id || String(firstEvent?.chatId || ''),
    uuid,
    day: timing?.day || String(firstEvent?.date || ''),
    lineKey: extra?.lineKey || timing?.lineKey || '',
    lineName: finalLineName,
    operatorName: timing?.operatorName || operatorNames.join(', ') || '',
    operatorDept: timing?.operatorDept || '',
    operatorUuid: timing?.operatorUuid || '',
    client: timing?.client || clientFromMessages || '',
    counterparty: timing?.counterparty || '',
    channel: timing?.channel || '',
    status: timing?.status || 'link',
    solutionSec,
    reactionSec: numOrNull(timing?.reactionSec) ?? numOrNull(opSummary0.reactionSec),
    iterationSec: numOrNull(timing?.iterationSec) ?? numOrNull(opSummary0.avgIterationSec),
    iterationsCount: numOrNull(timing?.iterationsCount) ?? numOrNull(opSummary0.iterationsCount) ?? (data?.timingRows?.length || 0),
    maxIterationSec: numOrNull(timing?.maxIterationSec) ?? numOrNull(opSummary0.maxIterationSec),
    autoReplyCount: Math.max(Number(timing?.autoReplyCount) || 0, autoReplyEvents.length),
    autoReplyAt: timing?.autoReplyAt || (autoReplyEvents[0] ? `${autoReplyEvents[0].date} ${autoReplyEvents[0].time}` : null),
    noReply: timing ? Boolean(timing.noReply) : false,
    resumed: Boolean(timing?.resumed),
    sessionsTotal: timing?.sessionsTotal ?? null,
    segment: timing?.segment ?? null,
    segmentsTotal: timing?.segmentsTotal ?? null,
    takenAt: timing?.takenAt || null,
    closedAt: timing?.closedAt || null,
    solutionBasis: timing?.solutionBasis || null,
    sourceUrl: sourceUrl || `https://online.saby.ru/consultations/${uuid}`,
    domainStats: data?.domainStats || null,
    files: files || null,
    negativity,
    error: null,
    ...extra,
  };
  if (includeEvents) {
    item.events = (data.events || []).map(stripEventForUi);
    item.operatorSummary = data.operatorSummary || [];
    item.timingRows = data.timingRows || [];
    item.participantRows = data.participantRows || [];
    item.typeCounts = data.typeCounts ? [...data.typeCounts.entries()] : [];
    item.summaryRows = data.summaryRows || [];
  }
  return item;
}

/** Анализ одного чата по ссылке/UUID: события, XLSX+CSV в отдельной папке, оценка негатива, задача. */
export async function analyzeChatLink({ input, dataset = null } = {}) {
  const rawInput = String(input || '').trim();
  const uuid = parseUuid(rawInput);
  if (!uuid) {
    throw Object.assign(new Error('Не удалось распознать ссылку на чат. Пример: https://online.saby.ru/consultations/<uuid>'), { statusCode: 400 });
  }
  const sourceUrl = /^https?:\/\//i.test(rawInput) ? rawInput : `https://online.saby.ru/consultations/${uuid}`;
  let result;
  try {
    result = await fetchChatRawEvents({ chatUuid: uuid, includeHidden: true });
  } catch (err) {
    const message = String(err?.message || err).slice(0, 300);
    try {
      appendChatLog({
        source: 'chat-link-analysis',
        kind: classifyChatError(message),
        chatId: null,
        uuid,
        lineKey: '',
        lineName: '',
        url: sourceUrl,
        message,
      });
    } catch { /* ignore */ }
    throw new Error(`Saby не отдал события консультации: ${message}`);
  }
  if (!result) {
    const message = 'Saby не вернул данные EventsList для этой консультации';
    try {
      appendChatLog({
        source: 'chat-link-analysis',
        kind: 'error',
        chatId: null,
        uuid,
        lineKey: '',
        lineName: '',
        url: sourceUrl,
        message,
      });
    } catch { /* ignore */ }
    throw new Error(message);
  }
  const data = buildExportData(result, uuid, sourceUrl);
  if (!data.events?.length) {
    const message = 'В консультации нет событий (или нет доступа к чату)';
    try {
      appendChatLog({
        source: 'chat-link-analysis',
        kind: 'error',
        chatId: null,
        uuid,
        lineKey: '',
        lineName: '',
        url: sourceUrl,
        message,
      });
    } catch { /* ignore */ }
    throw new Error(message);
  }

  const ds = dataset || loadDataset();
  const found = ds ? findTimingForUuid(ds, uuid) : null;
  const taskId = newTaskId('link');
  const outDir = path.join(EXPORTS_DIR, 'links', uuid);
  const baseName = `chat_${uuid}_events`;
  const { xlsxPath, csvPath } = writeExportFiles(data, { outDir, baseName });
  const files = {
    dir: outDir,
    xlsx: xlsxPath,
    csv: csvPath,
    xlsxRel: toExportRel(xlsxPath),
    csvRel: toExportRel(csvPath),
  };

  const item = buildChatTaskItem({
    data,
    uuid,
    timing: found?.timing ? { ...found.timing, lineKey: found.lineKey } : null,
    lineName: found?.lineName || '',
    sourceUrl,
    files,
    includeEvents: true,
    thresholdSec: DEFAULT_THRESHOLD_SEC,
    extra: { lineKey: found?.lineKey || '' },
  });
  if (!item.client) {
    item.client = (data.participantRows || []).find((p) => p.role === 'Клиент')?.author || '';
  }
  // Для одиночного чата solutionSec без записи в таймингах берём из длительности событий
  if (item.solutionSec == null) item.solutionSec = numOrNull(data.domainStats?.durationSec);

  const now = new Date().toISOString();
  const label = /^\d+$/.test(String(item.id || '')) ? `#${item.id}` : uuid;
  const task = {
    id: taskId,
    type: 'chat-link',
    title: `Чат ${label}${item.operatorName ? ` · ${item.operatorName}` : ''}`,
    createdAt: now,
    finishedAt: now,
    status: 'done',
    exportDir: outDir,
    params: {
      input: rawInput,
      uuid,
      sourceUrl,
      thresholdSec: DEFAULT_THRESHOLD_SEC,
    },
    progress: { step: 'Готово', done: 1, total: 1 },
    totals: summarizeTotals([item]),
    items: [item],
    error: null,
    log: [
      `Событий: ${data.events.length} (клиент ${data.domainStats.clientMessages}, оператор ${data.domainStats.operatorMessages}, бот ${data.domainStats.botMessages}, служебных ${data.domainStats.serviceEvents})`,
      item.operatorName ? `Оператор: ${item.operatorName}${item.operatorDept ? ` (${item.operatorDept})` : ''}` : 'Оператор не определён',
      `Негатив: ${item.negativity?.headline || '—'}`,
      `Файлы: ${xlsxPath}`,
    ],
  };
  saveTask(task);
  return task;
}

export { parseUuid, numOrNull };
