#!/usr/bin/env node
/**
 * Один цикл фонового сбора чатов Saby по всем линиям из CHAT_LINES
 * (запускается каждую минуту из dev-сервера или вручную: `npm run chats:sync`).
 *
 * Для каждой линии собираются:
 *   - счётчики линии (Новые/Неотвеченные/Отвеченные/В работе/Завершённые);
 *   - операторы с чатами (WidgetOperatorsChats) и их личные счётчики;
 *   - ID активных чатов: очередь (expired=false) и чаты каждого оператора;
 *   - реестр завершённых за сегодня (ByChannelsList) для таймингов и детализации.
 *
 * Перед записью среза проверяются рабочие графики (WasabyTimetable):
 * сотрудники вне смены / в отпуске / на больничном / в выходной не попадают
 * в мониторинг, даже если виджет ещё показывает их closed_cnt за день.
 *
 * Каждый снимок дописывается в append-only историю data/history/chats/<day>.jsonl
 * с полями lineKey/lineName; после сбора по всем линиям датасет пересобирается один раз.
 * Cookies не логируются.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  ROOT, appendChatSnapshot, loadChatHistory, readChatsState, writeChatsState,
} from './history.mjs';
import {
  fallbackOperatorName, isUsableOperatorName, loadOperatorDirectory, saveOperatorDirectory,
  seedOperatorDirectoryFromChatArrivals, seedOperatorDirectoryFromHistory,
  seedOperatorDirectoryFromNamesFile, seedOperatorDirectoryFromShiftCache,
} from './operator-directory.mjs';
import {
  fetchChatEvents, fetchClosedChats, fetchCounters, fetchOperatorChats, fetchOperators,
  fetchQueueChats, mapLimit, mskNow, previousDay,
} from './chats-client.mjs';
import { CHAT_LINES, CHAT_LINE, lineKeyOfSnapshot } from './chats-line.mjs';
import {
  CHAT_TIMELINE_LIMIT, CHAT_TIMELINE_VERSION, loadChatArrivals, saveChatArrivals,
} from './chat-arrivals.mjs';
import { loadSabyCookies } from './saby-client.mjs';
import { appendChatLog, classifyChatError } from './chat-logs.mjs';
import { recheckStaleChatStatuses } from './chat-status-recheck.mjs';
import { syncKpiIfStale } from './kpi-sync.mjs';
import {
  ensureShifts, findShiftInfo, isShiftActive, loadShiftCache,
} from './shifts.mjs';

const ALERT_THRESHOLD = 1;
const CONCURRENCY = 5;
// Старый справочник UUID → ФИО из «Чатовые скрипты»: запасной источник имён,
// если WidgetOperatorsChats не отдал operator_info, а в графиках сотрудника нет.
const LEGACY_OPERATOR_NAMES_FILE = path.join(ROOT, '..', 'Чатовые скрипты', 'operator_names.json');

function progress(patch) {
  console.log(`PROGRESS ${JSON.stringify(patch)}`);
}

function log(message) {
  console.log(`[chats] ${message}`);
}

function errorText(err) {
  return String(err?.message || err || 'неизвестная ошибка').replace(/\s+/g, ' ').slice(0, 240);
}

function applyOperatorNames(operators, directory) {
  let changed = false;
  for (const op of operators) {
    const prev = directory[op.uuid] || { name: '', dept: '', position: '' };
    if (op.hasInfo && isUsableOperatorName(op.name, op.uuid)) {
      const next = {
        name: String(op.name).trim(),
        dept: op.dept || prev.dept || '',
        position: op.position || prev.position || '',
      };
      if (prev.name !== next.name || prev.dept !== next.dept || prev.position !== next.position) {
        directory[op.uuid] = next;
        changed = true;
      }
    }
    const saved = directory[op.uuid];
    if (saved && isUsableOperatorName(saved.name, op.uuid)) {
      op.name = saved.name;
      if (!op.dept && saved.dept) op.dept = saved.dept;
      if (!op.position && saved.position) op.position = saved.position;
    } else if (!isUsableOperatorName(op.name, op.uuid)) {
      op.name = fallbackOperatorName(op.uuid);
    }
  }
  return changed;
}

async function syncOneLine({
  lineCfg, day, yesterday, now, cookies, shiftCache, directory, prevSnapshot, prevLineState, arrivals,
  historySnaps,
}) {
  const startedAt = new Date().toISOString();
  const errors = [];
  const warnings = [];
  const { ts } = now;
  const channels = lineCfg.channels;
  const lineName = lineCfg.name;

  const failedState = (message) => ({
    key: lineCfg.folder,
    name: lineName,
    line: lineName,
    lineChannels: channels,
    ok: false,
    partial: false,
    lastSuccessAt: prevLineState?.lastSuccessAt || null,
    snapshotTs: prevLineState?.snapshotTs || null,
    day: prevLineState?.day || null,
    errors: [message],
    warnings,
    complete: false,
    datasetRebuilt: false,
  });

  progress({ step: `Чаты (${lineName}): счётчики линии…`, done: 0, total: 5 });

  let lineCounters;
  let operators;
  try {
    lineCounters = await fetchCounters(null, cookies, channels);
    progress({ step: `Чаты (${lineName}): список операторов…`, done: 1, total: 5 });
    operators = await fetchOperators({ day, yesterday, cookies, channels });
  } catch (err) {
    const message = errorText(err);
    errors.push(message);
    log(`[${lineName}] Не удалось получить данные контакт-центра: ${message}`);
    return {
      snapshot: null,
      state: failedState(message),
      directoryChanged: false,
      arrivalsChanged: false,
      logMessage: `[${lineName}] ошибка: ${message}`,
    };
  }

  const directoryChanged = applyOperatorNames(operators, directory);

  const lineNew = lineCounters['Новые']?.cnt || 0;
  const lineInfo = {
    new: lineNew,
    unanswered: lineCounters['Неотвеченные']?.cnt || 0,
    answered: lineCounters['Отвеченные']?.cnt || 0,
    inProgress: lineCounters['В работе']?.cnt || 0,
    completed: lineCounters['Завершенные']?.cnt || 0,
  };

  // Кандидаты — те, у кого есть личные показатели за окно «вчера..сегодня»:
  // in_work_cnt > 0 или closed_cnt > 0 (сотрудник мог уже закончить смену).
  const candidates = operators.filter((o) => o.inWork > 0 || o.closed > 0);
  const activeCandidates = [];
  const offShift = [];
  for (const op of candidates) {
    const info = findShiftInfo(shiftCache, op.uuid);
    if (isShiftActive(info, new Date())) activeCandidates.push(op);
    else offShift.push({ uuid: op.uuid, name: op.name, dept: op.dept || '' });
  }

  const workOperators = activeCandidates.filter((o) => o.inWork > 0);
  const personalTargets = workOperators;

  progress({ step: `Чаты (${lineName}): счётчики операторов (${personalTargets.length})…`, done: 2, total: 5 });
  const countersByUuid = new Map();
  await mapLimit(personalTargets, CONCURRENCY, async (op) => {
    try {
      countersByUuid.set(op.uuid, await fetchCounters(op.uuid, cookies, channels));
    } catch (err) {
      errors.push(`счётчики ${op.name}: ${errorText(err)}`);
      countersByUuid.set(op.uuid, null);
    }
  });

  progress({ step: `Чаты (${lineName}): ID чатов и реестр завершённых за сегодня…`, done: 3, total: 5 });

  let queueIds = [];
  let queueChatRows = [];
  let queueOk = true;
  try {
    queueChatRows = await fetchQueueChats({ day, cookies, channels });
    queueIds = queueChatRows.map((c) => c.id);
  } catch (err) {
    queueOk = false;
    errors.push(`очередь: ${errorText(err)}`);
  }
  // Для живых срезов «Новые» = фактический размер активной очереди этой линии
  // (ID чатов из WidgetListChats с фильтром линии и expired=false). Если очередь
  // не загрузилась — откатываемся на счётчик линии in_queue.
  const lineNewEffective = queueOk ? queueIds.length : lineNew;

  const chatsByUuid = new Map();
  await mapLimit(workOperators, CONCURRENCY, async (op) => {
    try {
      const chats = await fetchOperatorChats({ operatorUuid: op.uuid, day, cookies, channels });
      chatsByUuid.set(op.uuid, chats);
    } catch (err) {
      errors.push(`чаты ${op.name}: ${errorText(err)}`);
      chatsByUuid.set(op.uuid, null);
    }
  });

  // Реестр завершённых чатов за сегодня (по дате закрытия) для сотрудников на смене
  const closedByUuid = new Map();
  await mapLimit(activeCandidates, CONCURRENCY, async (op) => {
    try {
      const { chats, truncated } = await fetchClosedChats({ operatorUuid: op.uuid, day, cookies, channels });
      closedByUuid.set(op.uuid, chats);
      if (truncated) warnings.push(`завершённые ${op.name}: за день больше 100 чатов, показаны последние 100`);
    } catch (err) {
      errors.push(`завершённые ${op.name}: ${errorText(err)}`);
      closedByUuid.set(op.uuid, null);
    }
  });

  const prevRows = new Map();
  if (prevSnapshot && prevSnapshot.day === day && Array.isArray(prevSnapshot.operators)) {
    for (const row of prevSnapshot.operators) {
      if (row?.uuid) prevRows.set(row.uuid, row);
    }
  }

  const rows = [];
  const isClosedBeforeChat = (chat, closed) => {
    const closedAt = String(closed?.closedAt || '').trim();
    if (!closedAt) return false;
    const activeStamp = [chat?.lastMessageAt, chat?.takenAt]
      .map((v) => String(v || '').trim())
      .filter(Boolean)
      .sort()
      .at(-1) || '';
    // Если активность чата позже закрытия — это возобновлённый чат, он снова в работе.
    return !activeStamp || activeStamp <= closedAt;
  };
  for (const op of activeCandidates) {
    let w = op.inWork;
    const c = op.closed;
    const personal = countersByUuid.get(op.uuid);
    const personalFailed = countersByUuid.has(op.uuid) && personal === null;
    const chatObjects = chatsByUuid.has(op.uuid) && Array.isArray(chatsByUuid.get(op.uuid))
      ? chatsByUuid.get(op.uuid)
      : [];
    const chatsFailed = chatsByUuid.has(op.uuid) && chatsByUuid.get(op.uuid) === null;
    const closedChats = closedByUuid.has(op.uuid) ? closedByUuid.get(op.uuid) : [];
    const closedFailed = closedByUuid.has(op.uuid) && closedByUuid.get(op.uuid) === null;

    // Защита от задержки виджета Saby: чат, уже закрытый сотрудником или
    // переданный дальше (есть в closedChats без более поздней активности),
    // не должен оставаться в «Чатах в работе» оператора.
    const closedRegistryByUuid = new Map(
      (Array.isArray(closedChats) ? closedChats : [])
        .filter((item) => item?.uuid)
        .map((item) => [String(item.uuid).toLowerCase(), item]),
    );
    const activeChatObjects = chatObjects.filter((chat) => {
      const closed = closedRegistryByUuid.get(String(chat?.uuid || '').toLowerCase());
      return !closed || !isClosedBeforeChat(chat, closed);
    });
    const droppedActive = chatObjects.length - activeChatObjects.length;
    if (droppedActive > 0) w = Math.max(0, w - droppedActive);

    const u = personal?.['Неотвеченные']?.cnt || 0;
    const overdue = personal?.['Неотвеченные']?.expired || 0;
    const a = personal?.['Отвеченные']?.cnt || 0;

    const hasPersonal = u > 0 || a > 0 || w > 0 || c > 0;
    if (!hasPersonal && !personalFailed && !chatsFailed && !closedFailed) continue;

    const prev = prevRows.get(op.uuid);
    const alert = prev && (Number(prev.u) || 0) <= ALERT_THRESHOLD && u <= ALERT_THRESHOLD ? 'RED' : null;

    rows.push({
      uuid: op.uuid,
      op: op.name,
      n: lineNewEffective,
      u,
      a,
      w,
      c,
      overdue,
      alert,
      flag: Boolean(alert),
      dept: op.dept,
      deptId: op.deptId,
      position: op.position,
      chats: activeChatObjects.map((c) => c.id),
      chatDetails: activeChatObjects,
      closedChats: Array.isArray(closedChats) ? closedChats : [],
    });
  }

  rows.sort((x, y) => y.w - x.w || y.c - x.c || y.a - x.a || x.op.localeCompare(y.op, 'ru'));

  const totals = {
    new: lineNewEffective,
    unanswered: 0,
    answered: 0,
    inProgress: 0,
    completed: 0,
    alerts: 0,
    overdue: 0,
    flags: 0,
  };
  for (const row of rows) {
    totals.unanswered += row.u;
    totals.answered += row.a;
    totals.inProgress += row.w;
    totals.completed += row.c;
    totals.overdue += row.overdue;
    if (row.alert) totals.alerts += 1;
    if (row.flag) totals.flags += 1;
  }

  // Для всех линий собираем/обновляем таймлайн Consultation.EventsList:
  // он нужен для разбиения чата на сессии и передачи, точного момента поступления
  // в линию (AssignedToQueueDT, line_transfer) и восстановления скрытых группировкой
  // Saby шагов (head.lineSteps). Кэшируем по UUID: запрос — один раз на чат,
  // повторно при смене closedAt / возобновлении / появлении новых снимков.
  let arrivalsChanged = false;
  const isSecondaryLine = lineCfg.key !== CHAT_LINE.key;
  {
    const pendingArrivals = new Map();
    const sameTimelineVersion = (cached) => (
      Array.isArray(cached?.timeline?.events)
      && cached.timeline?.version === CHAT_TIMELINE_VERSION
      && cached.timeline?.limit === CHAT_TIMELINE_LIMIT
    );
    // Состояние кэша (final/closedAt/lastSeenTs) своё для каждой линии: один и
    // тот же чат может пройти 1-ю линию и 2-ю ступень, а таймлайн EventsList у
    // него общий. Старые записи без lineState считаем состоянием их lineKey.
    const lineStateOf = (cached, folder) => {
      if (!cached) return null;
      if (cached.lineState && typeof cached.lineState === 'object') {
        return cached.lineState[folder] || null;
      }
      if (cached.lineKey === folder) {
        return {
          final: cached.final,
          closedAt: cached.closedAt ?? null,
          lastSeenTs: cached.lastSeenTs ?? null,
          fetchedAt: cached.fetchedAt ?? null,
        };
      }
      return null;
    };
    const toMs = (raw) => {
      if (!raw) return null;
      let s = String(raw).trim().replace(' ', 'T');
      if (!s) return null;
      s = s.replace(/([+-]\d{2})$/, '$1:00');
      if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
      const ms = Date.parse(s);
      return Number.isFinite(ms) ? ms : null;
    };
    const addPending = (item) => {
      const cur = pendingArrivals.get(item.uuid);
      if (!cur) {
        pendingArrivals.set(item.uuid, { ...item });
        return;
      }
      if (item.id && !cur.id) cur.id = item.id;
      if (item.final) {
        cur.final = true;
        cur.closedAt = item.closedAt || cur.closedAt || null;
        if (item.lastSeenTs) cur.lastSeenTs = item.lastSeenTs;
      }
    };

    // Текущий срез: открытые чаты (очередь/в работе) и закрытые (closedChats).
    // closedChats у операторов — накопительный список за день, поэтому чат,
    // который возобновили и он сейчас в работе, считаем открытым.
    const currentOpen = new Map();
    const currentClosed = new Map();
    const noteCurrentOpen = (chat) => {
      const uuid = chat?.uuid ? String(chat.uuid).trim() : '';
      if (!uuid) return;
      if (!currentOpen.has(uuid)) currentOpen.set(uuid, { id: chat.id || null });
    };
    const noteCurrentClosed = (chat) => {
      const uuid = chat?.uuid ? String(chat.uuid).trim() : '';
      if (!uuid) return;
      const closedAtRaw = chat?.closedAt ? String(chat.closedAt).trim() : '';
      const cur = currentClosed.get(uuid);
      if (!cur) {
        currentClosed.set(uuid, { id: chat.id || null, closedAt: closedAtRaw });
        return;
      }
      if (chat.id && !cur.id) cur.id = chat.id;
      if (closedAtRaw) {
        const a = toMs(closedAtRaw);
        const b = toMs(cur.closedAt);
        if (a != null && (b == null || a > b)) cur.closedAt = closedAtRaw;
        else if (!cur.closedAt) cur.closedAt = closedAtRaw;
      }
    };
    for (const c of queueChatRows) noteCurrentOpen(c);
    for (const row of rows) {
      for (const c of row.chatDetails || []) noteCurrentOpen(c);
      for (const c of row.closedChats || []) noteCurrentClosed(c);
    }

    for (const [uuid, info] of currentClosed) {
      if (currentOpen.has(uuid)) continue;
      const closedAtRaw = info.closedAt || null;
      const cached = arrivals[uuid];
      const state = lineStateOf(cached, lineCfg.folder);
      let needsFetch = false;
      if (!cached || !sameTimelineVersion(cached)) needsFetch = true;
      else if (closedAtRaw) needsFetch = state?.closedAt !== closedAtRaw || state?.final !== true;
      else needsFetch = state?.closedAt != null || state?.final !== true;
      if (!needsFetch) continue;
      addPending({ uuid, id: info.id, closedAt: closedAtRaw, final: true, lastSeenTs: ts });
    }
    for (const [uuid, info] of currentOpen) {
      const cached = arrivals[uuid];
      const state = lineStateOf(cached, lineCfg.folder);
      let needsFetch = false;
      if (!cached || !sameTimelineVersion(cached)) needsFetch = true;
      else if (state && state.closedAt == null && state.final === false) needsFetch = false;
      else needsFetch = true;
      if (!needsFetch) continue;
      addPending({ uuid, id: info.id, closedAt: null, final: false, lastSeenTs: ts });
    }
    const observed = new Set([...currentOpen.keys(), ...currentClosed.keys()]);

    // Чаты из сегодняшних снимков линии, отсутствующие в текущем срезе:
    // состояние определяем по времени последнего открытого наблюдения и
    // максимальному closedAt (накопительные списки closedChats могут содержать
    // старую запись о закрытии даже после возобновления).
    const historyChats = new Map();
    const ensureHistoryChat = (chat) => {
      const uuid = chat?.uuid ? String(chat.uuid).trim() : '';
      if (!uuid) return null;
      let h = historyChats.get(uuid);
      if (!h) {
        h = {
          id: chat.id || null, lastSeenTs: '', lastOpenTs: '', lastOpenMs: null,
          latestClosedAt: '', latestClosedMs: null,
        };
        historyChats.set(uuid, h);
      }
      if (chat.id && !h.id) h.id = chat.id;
      return h;
    };
    const noteHistoryOpen = (chat, snapTs) => {
      const h = ensureHistoryChat(chat);
      if (!h || !snapTs) return;
      const s = String(snapTs);
      if (s > h.lastSeenTs) h.lastSeenTs = s;
      if (s > h.lastOpenTs) { h.lastOpenTs = s; h.lastOpenMs = toMs(s); }
    };
    const noteHistoryClosed = (chat, snapTs) => {
      const h = ensureHistoryChat(chat);
      if (!h) return;
      if (snapTs && String(snapTs) > h.lastSeenTs) h.lastSeenTs = String(snapTs);
      const closedAtRaw = chat?.closedAt ? String(chat.closedAt).trim() : '';
      const ms = toMs(closedAtRaw);
      if (closedAtRaw && ms != null && (h.latestClosedMs == null || ms > h.latestClosedMs)) {
        h.latestClosedAt = closedAtRaw;
        h.latestClosedMs = ms;
      }
    };
    for (const snap of historySnaps || []) {
      const snapTs = snap?.ts || '';
      for (const c of snap.queueChats || []) noteHistoryOpen(c, snapTs);
      for (const r of [...(snap.rows || []), ...(snap.operators || [])]) {
        for (const c of r.chatDetails || []) noteHistoryOpen(c, snapTs);
        for (const c of r.closedChats || []) noteHistoryClosed(c, snapTs);
      }
    }
    for (const [uuid, h] of historyChats) {
      if (observed.has(uuid)) continue;
      const cached = arrivals[uuid];
      const state = lineStateOf(cached, lineCfg.folder);
      const hasClosed = Boolean(h.latestClosedAt) && h.latestClosedMs != null;
      const isClosed = hasClosed && (h.lastOpenMs == null || h.latestClosedMs > h.lastOpenMs);
      const closedAtRaw = isClosed ? h.latestClosedAt : null;
      let needsFetch = false;
      if (!cached || !sameTimelineVersion(cached)) needsFetch = true;
      else if (isClosed) needsFetch = state?.closedAt !== closedAtRaw || state?.final !== true;
      else if (state?.closedAt != null || state?.final !== true) needsFetch = true;
      else if (!state || state.lastSeenTs !== h.lastSeenTs) needsFetch = true;
      if (!needsFetch) continue;
      addPending({
        uuid,
        id: h.id || cached?.chatId || null,
        closedAt: closedAtRaw,
        final: true,
        lastSeenTs: h.lastSeenTs || null,
      });
    }

    // Были открыты в этой линии в прошлом сборе, но исчезли из всех списков
    // (переданы в другую линию / закрыты вне линии): фиксируем финальный таймлайн.
    for (const [uuid, cached] of Object.entries(arrivals)) {
      const state = lineStateOf(cached, lineCfg.folder);
      if (!state || state.final !== false) continue;
      if (observed.has(uuid) || historyChats.has(uuid)) continue;
      addPending({
        uuid,
        id: cached.chatId || null,
        closedAt: state.closedAt || null,
        final: true,
        lastSeenTs: ts,
      });
    }

    if (pendingArrivals.size) {
      progress({
        step: `Чаты (${lineName}): история сессий (${pendingArrivals.size})…`,
        done: 3,
        total: 5,
      });
      await mapLimit([...pendingArrivals.values()], 4, async (item) => {
        try {
          const data = await fetchChatEvents({ chatUuid: item.uuid, cookies });
          const fetchedAt = new Date().toISOString();
          const prev = arrivals[item.uuid] || {};
          const prevStates = { ...(prev.lineState || {}) };
          if (!prev.lineState && prev.lineKey && prev.lineKey !== lineCfg.folder) {
            prevStates[prev.lineKey] = {
              final: prev.final,
              closedAt: prev.closedAt ?? null,
              lastSeenTs: prev.lastSeenTs ?? null,
              fetchedAt: prev.fetchedAt ?? null,
            };
          }
          const state = {
            final: Boolean(item.final),
            closedAt: item.final ? (item.closedAt || null) : null,
            lastSeenTs: item.lastSeenTs || null,
            fetchedAt,
          };
          prevStates[lineCfg.folder] = state;
          arrivals[item.uuid] = {
            ...prev,
            assignedToQueueAt: data?.assignedToQueueAt || prev.assignedToQueueAt || null,
            fetchedAt,
            lineKey: lineCfg.folder,
            chatId: item.id || prev.chatId || null,
            closedAt: state.closedAt,
            final: state.final,
            lastSeenTs: state.lastSeenTs,
            lineState: prevStates,
            timeline: {
              events: Array.isArray(data?.events) ? data.events : [],
              lineSteps: Array.isArray(data?.lineSteps) ? data.lineSteps : [],
              fetchedAt,
              limit: CHAT_TIMELINE_LIMIT,
              version: CHAT_TIMELINE_VERSION,
            },
          };
          arrivalsChanged = true;
        } catch (err) {
          const message = errorText(err);
          const kind = classifyChatError(message);
          const chatId = item.id || null;
          try {
            appendChatLog({
              source: 'chats-sync',
              kind,
              chatId,
              uuid: item.uuid,
              lineKey: lineCfg.folder,
              lineName,
              url: `https://online.saby.ru/consultations/${item.uuid}`,
              message,
            });
          } catch { /* лог не должен ломать синхронизацию */ }
          if (kind === 'deleted') {
            // Удалённый/недоступный чат больше не опрашиваем каждую минуту:
            // помечаем его финальным в кэше, чтобы не повторять запрос и не
            // засорять предупреждения фонового сбора.
            const cached = arrivals[item.uuid] || {};
            const prevStates = { ...(cached.lineState || {}) };
            const prevState = prevStates[lineCfg.folder] || {};
            prevStates[lineCfg.folder] = {
              ...prevState,
              final: true,
              closedAt: prevState.closedAt ?? item.closedAt ?? null,
              lastSeenTs: item.lastSeenTs || prevState.lastSeenTs || null,
              fetchedAt: prevState.fetchedAt || null,
              unavailable: message,
              unavailableAt: new Date().toISOString(),
            };
            arrivals[item.uuid] = {
              ...cached,
              lineKey: cached.lineKey || lineCfg.folder,
              chatId: item.id || cached.chatId || null,
              closedAt: prevStates[lineCfg.folder].closedAt,
              final: true,
              lastSeenTs: item.lastSeenTs || cached.lastSeenTs || null,
              lineState: prevStates,
            };
            arrivalsChanged = true;
          } else {
            warnings.push(`история чата #${item.id || item.uuid.slice(0, 8)}: ${message}`);
          }
        }
      });
    }
  }
  if (isSecondaryLine) {
    const attachArrival = (chat) => {
      const uuid = chat?.uuid ? String(chat.uuid).trim() : '';
      if (!uuid) return;
      const assigned = arrivals[uuid]?.assignedToQueueAt;
      if (assigned) chat.assignedToQueueAt = assigned;
    };
    for (const c of queueChatRows) attachArrival(c);
    for (const row of rows) {
      for (const c of row.chatDetails || []) attachArrival(c);
      for (const c of row.closedChats || []) attachArrival(c);
    }
  }

  const complete = errors.length === 0;
  const snapshot = {
    ts,
    iso: now.iso,
    day,
    source: 'live',
    complete,
    lineKey: lineCfg.folder,
    lineFolder: lineCfg.folder,
    lineName,
    lineChannels: channels,
    totals,
    line: lineInfo,
    queue: queueIds,
    queueChats: queueChatRows,
    operators: rows,
    offShift: offShift.map((o) => ({ uuid: o.uuid, name: o.name, dept: o.dept })),
    shiftWarnings: warnings,
  };

  progress({ step: `Чаты (${lineName}): сохранение снимка…`, done: 4, total: 5 });
  try {
    appendChatSnapshot(snapshot);
  } catch (err) {
    const message = errorText(err);
    errors.push(`сохранение снимка: ${message}`);
    log(`[${lineName}] Не удалось сохранить снимок: ${message}`);
    return {
      snapshot: null,
      state: {
        ...failedState(message),
        ok: false,
        complete: false,
        errors,
        warnings,
      },
      directoryChanged,
      arrivalsChanged: false,
      logMessage: `[${lineName}] ошибка сохранения: ${message}`,
    };
  }

  const finishedAt = new Date().toISOString();
  const lineState = {
    key: lineCfg.folder,
    name: lineName,
    line: lineName,
    lineChannels: channels,
    ok: complete,
    partial: !complete && rows.length > 0,
    lastSuccessAt: finishedAt,
    snapshotTs: ts,
    day,
    operators: operators.length,
    activeOperators: workOperators.length,
    rows: rows.length,
    offShift: offShift.length,
    offShiftNames: offShift.slice(0, 20).map((o) => o.name),
    queue: queueIds.length,
    chatsTracked: rows.reduce((sum, row) => sum + (row.chats?.length || 0), 0),
    closedTracked: rows.reduce((sum, row) => sum + (row.closedChats?.length || 0), 0),
    complete,
    errors,
    warnings,
    datasetRebuilt: false,
    durationMs: Date.now() - Date.parse(startedAt),
  };
  const logMessage =
    `Срез ${ts} [${lineName}]: операторов ${rows.length}, в работе ${workOperators.length}, ` +
    `вне смены скрыто ${offShift.length}, очередь ${queueIds.length}` +
    `${queueOk ? '' : ' (ошибка)'}, чатов у операторов ${lineState.chatsTracked}, ` +
    `в реестре завершённых ${lineState.closedTracked}, завершено ${totals.completed}, ` +
    `новые по линии ${lineNew}${complete ? '' : ` · ошибок ${errors.length}`}`;

  return { snapshot, state: lineState, directoryChanged, arrivalsChanged, logMessage, errors, warnings };
}

async function main() {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const prevState = readChatsState();
  const historyBefore = loadChatHistory();

  const now = mskNow();
  const { day } = now;
  const yesterday = previousDay(day);

  progress({ step: 'Чаты: счётчики линий…', done: 0, total: 5 });

  let cookies;
  try {
    cookies = loadSabyCookies();
  } catch (err) {
    const message = errorText(err);
    log(`Не удалось загрузить сессию Saby: ${message}`);
    writeChatsState({
      startedAt,
      finishedAt: new Date().toISOString(),
      ok: false,
      partial: false,
      lastSuccessAt: prevState?.lastSuccessAt || null,
      snapshotTs: prevState?.snapshotTs || null,
      day: prevState?.day || null,
      errors: [message],
      lines: {},
    });
    process.exitCode = 1;
    return;
  }

  // Графики всех сотрудников (кэш на день; один запрос WasabyTimetable по корню).
  const shiftWarnings = [];
  progress({ step: 'Чаты: проверка рабочих графиков…', done: 1, total: 5 });
  const shiftCache = await ensureShifts({
    day,
    cookies,
    cache: loadShiftCache(day),
    onWarning: (msg) => shiftWarnings.push(msg),
  });

  // Справочник операторов UUID → ФИО/отдел: API иногда не отдаёт operator_info,
  // поэтому подставляем имена из графиков, истории и старого operator_names.json
  // и обновляем справочник удачными данными API.
  const directory = loadOperatorDirectory();
  const arrivalCache = loadChatArrivals();
  // Раз в час актуализируем статусы чатов, которые в последних срезах дней
  // остались «Отвеченными»/«Неотвеченными»/«Новыми», хотя уже закрыты.
  try {
    const statusRecheck = await recheckStaleChatStatuses({ cookies, log: (msg) => log(msg) });
    if (!statusRecheck.skipped && statusRecheck.updated > 0) {
      log(`Статусы чатов: актуализировано ${statusRecheck.updated} из ${statusRecheck.checked}`);
    }
  } catch (err) {
    log(`Проверка статусов чатов: ${errorText(err)}`);
  }
  let directoryChanged = false;
  let arrivalsChanged = false;
  try {
    if (seedOperatorDirectoryFromHistory(directory, historyBefore)) directoryChanged = true;
  } catch {
    // история может быть недоступна — не критично
  }
  try {
    if (seedOperatorDirectoryFromNamesFile(directory, LEGACY_OPERATOR_NAMES_FILE)) directoryChanged = true;
  } catch {
    // старый справочник может отсутствовать — не критично
  }
  try {
    // Живые ФИО/отдел/должность из WasabyTimetable считаем приоритетнее старых имён.
    if (seedOperatorDirectoryFromShiftCache(directory, shiftCache, { overwriteNames: true })) {
      directoryChanged = true;
    }
  } catch {
    // кэш графиков может быть недоступен — не критично
  }
  try {
    // Имена операторов из служебных событий чатов (EventsList): помогает, когда
    // Saby вернул пустой operator_info и в снимке появился «Оператор <uuid8>».
    if (seedOperatorDirectoryFromChatArrivals(directory, arrivalCache)) {
      directoryChanged = true;
    }
  } catch {
    // кэш таймлайнов может быть недоступен — не критично
  }

  const prevSnapshotForLine = (lineKey) => {
    for (let i = historyBefore.length - 1; i >= 0; i -= 1) {
      if (lineKeyOfSnapshot(historyBefore[i]) === lineKey) return historyBefore[i];
    }
    return null;
  };
  const historyTodayByLine = new Map();
  for (const snap of historyBefore) {
    if (snap?.day !== day) continue;
    const lk = lineKeyOfSnapshot(snap);
    if (!historyTodayByLine.has(lk)) historyTodayByLine.set(lk, []);
    historyTodayByLine.get(lk).push(snap);
  }
  const prevLineStateFor = (lineKey) => {
    const fromMap = prevState?.lines?.[lineKey] || null;
    if (fromMap) return fromMap;
    // Совместимость со старым одиночным файлом состояния (только 1-я линия).
    if (!prevState?.lines && lineKey === CHAT_LINE.key) return prevState;
    return null;
  };

  const lineStates = {};
  const logMessages = [];
  const allErrors = [];

  for (const lineCfg of CHAT_LINES) {
    let result;
    try {
      result = await syncOneLine({
        lineCfg,
        day,
        yesterday,
        now,
        cookies,
        shiftCache,
        directory,
        prevSnapshot: prevSnapshotForLine(lineCfg.folder),
        prevLineState: prevLineStateFor(lineCfg.folder),
        arrivals: arrivalCache,
        historySnaps: historyTodayByLine.get(lineCfg.key) || [],
      });
    } catch (err) {
      const message = errorText(err);
      result = {
        snapshot: null,
        state: {
          key: lineCfg.folder,
          name: lineCfg.name,
          line: lineCfg.name,
          lineChannels: lineCfg.channels,
          ok: false,
          partial: false,
          lastSuccessAt: prevLineStateFor(lineCfg.folder)?.lastSuccessAt || null,
          snapshotTs: prevLineStateFor(lineCfg.folder)?.snapshotTs || null,
          day: prevLineStateFor(lineCfg.folder)?.day || null,
          errors: [message],
          warnings: [],
          complete: false,
          datasetRebuilt: false,
        },
        directoryChanged: false,
        logMessage: `[${lineCfg.name}] критическая ошибка: ${message}`,
        errors: [message],
        warnings: [],
      };
    }
    if (result.directoryChanged) directoryChanged = true;
    if (result.arrivalsChanged) arrivalsChanged = true;
    if (result.errors) for (const e of result.errors) allErrors.push(`[${lineCfg.name}] ${e}`);
    if (result.warnings) {
      for (const w of shiftWarnings) {
        if (!result.state.warnings?.includes(w)) result.state.warnings = [...(result.state.warnings || []), w];
      }
    }
    lineStates[lineCfg.folder] = result.state;
    logMessages.push(result.logMessage);
  }

  if (directoryChanged) {
    try { saveOperatorDirectory(directory); } catch { /* ignore */ }
  }
  if (arrivalsChanged) {
    try { saveChatArrivals(arrivalCache); } catch { /* ignore */ }
  }

  // KPI FG/CSAT из Saby обновляем не чаще раза в час (и сразу после смены дня,
  // когда снимок устарел) — чтобы МПСП фиксировал закрытый день с актуальными
  // оценками, но не ходил на KPI-страницу каждую минуту.
  progress({ step: 'KPI: проверка FG и CSAT…', done: 3, total: 5 });
  try {
    const kpiResult = await syncKpiIfStale({ cookies, maxAgeMs: 60 * 60 * 1000 });
    if (kpiResult.refreshed) {
      log(`KPI FG/CSAT обновлены: снимок от ${kpiResult.snapshot?.fetchedAt || '—'}`);
    } else if (kpiResult.error) {
      log(`KPI FG/CSAT не обновлены: ${kpiResult.error} (используется предыдущий снимок)`);
    }
  } catch (err) {
    log(`KPI FG/CSAT: ${errorText(err)} (используется предыдущий снимок)`);
  }

  progress({ step: 'Чаты: пересборка датасета…', done: 4, total: 5 });
  const build = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-data.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (build.stdout) {
    for (const line of build.stdout.split(/\r?\n/).filter(Boolean)) log(line.replace(/^\[sync\]\s?/, ''));
  }
  let datasetError = null;
  if (build.status !== 0) {
    datasetError = (build.stderr || build.stdout || 'неизвестная ошибка').trim().slice(0, 300);
    allErrors.push(`пересборка датасета: ${datasetError}`);
    log(`Ошибка пересборки датасета: ${datasetError}`);
  }
  for (const state of Object.values(lineStates)) {
    state.datasetRebuilt = build.status === 0;
  }

  const finishedAt = new Date().toISOString();
  const primaryKey = CHAT_LINE.folder;
  const primaryState = lineStates[primaryKey] || Object.values(lineStates)[0] || {};
  const statesList = Object.values(lineStates);
  const allOk = statesList.length === CHAT_LINES.length
    && statesList.every((s) => s.ok && s.complete !== false)
    && build.status === 0;
  const anyOk = statesList.some((s) => s.ok || s.rows > 0) && build.status === 0;
  const combinedErrors = allErrors.slice();
  if (shiftWarnings.length) {
    // предупреждения по графикам уже добавлены в каждую линию
  }

  const state = {
    startedAt,
    finishedAt,
    ok: allOk,
    partial: !allOk && anyOk,
    lastSuccessAt: primaryState.lastSuccessAt || finishedAt,
    durationMs: Date.now() - startedMs,
    snapshotTs: primaryState.snapshotTs || null,
    day: primaryState.day || day,
    line: primaryState.line || CHAT_LINE.name,
    lineChannels: primaryState.lineChannels || CHAT_LINE.channels,
    operators: primaryState.operators || 0,
    activeOperators: primaryState.activeOperators || 0,
    rows: primaryState.rows || 0,
    offShift: primaryState.offShift || 0,
    offShiftNames: primaryState.offShiftNames || [],
    queue: primaryState.queue || 0,
    chatsTracked: primaryState.chatsTracked || 0,
    closedTracked: primaryState.closedTracked || 0,
    complete: primaryState.complete !== false,
    errors: combinedErrors,
    warnings: primaryState.warnings || [],
    datasetRebuilt: build.status === 0,
    linesCount: CHAT_LINES.length,
    lines: lineStates,
  };
  writeChatsState(state);

  for (const msg of logMessages) log(msg);
  if (combinedErrors.length) {
    for (const e of combinedErrors.slice(0, 6)) log(`⚠ ${e}`);
  }
  const allWarnings = statesList.flatMap((s) => s.warnings || []);
  for (const w of [...new Set(allWarnings)].slice(0, 3)) log(`⚠ ${w}`);
  progress({ step: 'Чаты: готово', done: 5, total: 5 });
  if (build.status !== 0) process.exitCode = 1;
}

main().catch((err) => {
  try {
    const prev = readChatsState();
    writeChatsState({
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      ok: false,
      partial: false,
      lastSuccessAt: prev?.lastSuccessAt || null,
      snapshotTs: prev?.snapshotTs || null,
      day: prev?.day || null,
      errors: [errorText(err)],
      lines: prev?.lines || {},
    });
  } catch {
    // ignore
  }
  console.error(`[chats] Критическая ошибка: ${errorText(err)}`);
  process.exitCode = 1;
});
