/**
 * Расчёт времени обработки чатов по истории живых срезов и полям консультации.
 *
 * Время реакции  — от поступления чата в «Новые» (createdAt / первый срез в очереди)
 *                  до взятия в работу сотрудником (cons.ВзятаВРаботу → takenAt).
 * Время итерации — от попадания в «Неотвеченные» (взятие в работу) до перехода
 *                  в «Отвеченные»: используется cons.ВремяОтвета (секунды), а если
 *                  его нет — переход статуса между срезами.
 * Время решения  — от взятия в работу (takenAt) до фактического завершения.
 *
 * Чаты обрабатываются по сегментам владения:
 *  - если чат был в работе у сотрудника A, вернулся в очередь и взят сотрудником B
 *    (или передан напрямую) — фиксируются два события: для A (до передачи) и для B;
 *  - если чат был закрыт, а затем снова попал в реестр завершённых (возобновлён) —
 *    создаётся новая запись с собственным расчётом времени и флагом resumed.
 *
 * На вход подаются полные live-снимки (с chatDetails/queueChats/closedChats),
 * до обрезки деталей в dataset.json. Результат — массив событий по чатам/сегментам
 * для фильтрации на фронте по периоду, группе и сотруднику.
 */

export function parseChatTs(value, assumeTz = '+03:00') {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  if (!s) return null;
  // "+03" -> "+03:00"
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += assumeTz;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

const toSec = (endMs, startMs) => (
  endMs != null && startMs != null && endMs >= startMs
    ? Math.round((endMs - startMs) / 1000)
    : null
);

const toIso = (ms) => (ms != null && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

function pickNewerTs(cur, next) {
  if (!next) return cur;
  if (!cur) return next;
  const a = parseChatTs(cur);
  const b = parseChatTs(next);
  if (a == null) return next;
  if (b == null) return cur;
  return b >= a ? next : cur;
}

function closureSignatureOf(chat) {
  const closedAt = String(chat?.closedAt || '').trim();
  if (closedAt) return `c:${closedAt}`;
  const takenAt = String(chat?.takenAt || '').trim();
  const lastMessageAt = String(chat?.lastMessageAt || '').trim();
  if (takenAt || lastMessageAt) return `t:${takenAt}|${lastMessageAt}`;
  return '';
}

function detailStatusOf(chat) {
  if (chat.parent === 'queue') return 'new';
  if (chat.parent === 'unanswered') return 'unanswered';
  if (chat.parent === 'answered') return 'answered';
  if (chat.parent === 'closed') return 'closed';
  return chat.answer ? 'answered' : 'unanswered';
}

/**
 * Собирает события таймингов по полному таймлайну Consultation.EventsList
 * для линии 2-й ступени: несколько возобновлений = несколько сессий,
 * передачи внутри сессии = отдельные сегменты операторов; если оператор
 * взял чат, но ни разу не ответил клиенту — время решения 0.
 */
function buildTimelineSessionEvents({
  c, events, lineFolderNumeric, lineIds = null, operatorMetaLower, chatsMeta,
  solutionFromLineArrival = false, averageIterations = false, lineSteps = null,
}) {
  let list = (events || [])
    .filter((e) => e && e.type && Number.isFinite(Number(e.atMs)))
    .map((e) => ({ ...e, atMs: Number(e.atMs) }))
    .sort((a, b) => a.atMs - b.atMs || String(a.type).localeCompare(String(b.type)));
  const ourLine = String(lineFolderNumeric || '');
  const ownLineIds = lineIds && lineIds.size ? lineIds : new Set(ourLine ? [ourLine] : []);
  const sessions = [];
  let started = false;
  let currentSession = null;
  let currentSeg = null;

  // Определяем операторов других линий: Saby может не присылать отдельное
  // событие передачи в другую линию, а сразу показать взятие чата сотрудником
  // другой линии (например, «2ая линия Госсистемы» или «1ая линия Saby TMS»).
  // Подразделение автора сообщения (personPlaceName) есть в событиях сообщений;
  // если оно не относится к известным подразделениям нашей линии — оператор внешний.
  const knownDepts = new Set();
  const knownOperatorNames = new Set();
  for (const meta of operatorMetaLower.values()) {
    if (meta?.dept) knownDepts.add(String(meta.dept).trim().toLowerCase());
    if (meta?.name) knownOperatorNames.add(String(meta.name).trim().toLowerCase());
  }
  const operatorPlaces = new Map();
  for (const ev of list) {
    if (ev.type !== 'message' || !ev.person || !ev.place) continue;
    const key = String(ev.person).toLowerCase();
    if (!operatorPlaces.has(key)) operatorPlaces.set(key, new Set());
    operatorPlaces.get(key).add(String(ev.place).trim().toLowerCase());
  }
  const isExternalOperator = (uuid, name) => {
    if (!operatorMetaLower || operatorMetaLower.size === 0) return false;
    const key = uuid ? String(uuid).toLowerCase() : '';
    const nameLower = name ? String(name).trim().toLowerCase() : '';
    if (key && operatorMetaLower.has(key)) return false;
    if (nameLower && knownOperatorNames.has(nameLower)) return false;
    const places = key ? operatorPlaces.get(key) : null;
    if (places && places.size) {
      const known = [...places].some((p) => knownDepts.has(p));
      return !known;
    }
    // Если справочник операторов линии уже известен, а UUID/ФИО не найдены —
    // это сотрудник другой линии/очереди, а не оператор нашей линии.
    if (!key && !nameLower) return false;
    return true;
  };
  const lineStepEndFor = (seg, fallbackMs) => {
    if (!seg || seg.takeAtMs == null || !Array.isArray(lineSteps)) return null;
    for (const step of lineSteps) {
      const stepTake = Number(step?.takeAtMs ?? NaN);
      const stepEnd = Number(step?.endAtMs ?? NaN);
      if (!Number.isFinite(stepTake) || !Number.isFinite(stepEnd)) continue;
      if (Math.abs(stepTake - Number(seg.takeAtMs)) > 5000) continue;
      if (stepEnd < Number(seg.takeAtMs) - 1000 || stepEnd > fallbackMs + 5000) continue;
      return {
        ms: stepEnd,
        raw: toMskStamp(stepEnd),
      };
    }
    return null;
  };
  const closeSessionByExternalOperator = (fallbackMs, fallbackRaw) => {
    if (!started || !currentSession) {
      started = false;
      return;
    }
    const stepEnd = lineStepEndFor(currentSeg, fallbackMs);
    const atMs = stepEnd?.ms ?? fallbackMs;
    const atRaw = stepEnd?.raw || fallbackRaw;
    closeSession(atMs, atRaw, false, 'transfer_out');
    started = false;
  };

  const pushSeg = () => {
    if (!currentSeg || !currentSession) return;
    currentSession.segments.push(currentSeg);
    currentSeg = null;
  };
  const closeSeg = (atMs, atRaw, reason, extra = {}) => {
    if (!currentSeg) return;
    currentSeg.endAtMs = atMs;
    currentSeg.endRaw = atRaw;
    currentSeg.endReason = reason;
    Object.assign(currentSeg, extra);
    pushSeg();
  };
  const closeSession = (atMs, atRaw, robot = false, reason = 'closed') => {
    if (!currentSession) return;
    if (currentSeg) closeSeg(atMs, atRaw, reason, { closedByRobot: Boolean(robot) });
    currentSession.endAtMs = atMs;
    currentSession.endRaw = atRaw;
    currentSession.closed = true;
    currentSession.closedByRobot = Boolean(robot);
    currentSession.endReason = reason;
    sessions.push(currentSession);
    currentSession = null;
  };
  const startSession = (atMs, atRaw, reason) => {
    currentSession = {
      startAtMs: atMs,
      startRaw: atRaw,
      startReason: reason,
      segments: [],
      closed: false,
      // Первая итерация сессии стартует с взятия чата оператором
      // (startSeg); ожидание в очереди идёт в реакцию, а не в итерацию.
      pendingSinceMs: null,
      awaitingSinceMs: null,
    };
    currentSeg = null;
  };
  const startSeg = (uuid, name, atMs, atRaw, reactionStartMs = null) => {
    const key = uuid ? String(uuid).toLowerCase() : '';
    const meta = key ? operatorMetaLower.get(key) : null;
    // Первая итерация нового операторского сегмента — от взятия (или
    // назначения после возврата/передачи) до первого ответа оператора.
    if (currentSession) currentSession.pendingSinceMs = atMs;
    currentSeg = {
      operatorUuid: uuid || null,
      operatorName: (meta?.name || name || '').trim(),
      takeAtMs: atMs,
      takeRaw: atRaw,
      // Для сегмента после возврата чата в очередь реакция считается от момента
      // возврата в очередь (а не от взятия, иначе получалось 0 сек).
      reactionStartMs: reactionStartMs ?? null,
      lastReplyMs: null,
      lastReplyRaw: null,
      lastOperatorMsgMs: null,
      clientResponseDurationsSec: [],
      firstReplyMs: null,
      replies: 0,
      // Длительности отдельных итераций (сек): первая — от взятия в работу,
      // последующие — от первого неотвеченного сообщения клиента до ответа.
      iterationDurationsSec: [],
      autoReplyCount: 0,
      firstAutoReplyMs: null,
      lastAutoReplyMs: null,
      // Сервисные «Жду вашу обратную связь» копим до ответа клиента: если
      // уведомление пришло после последнего сообщения оператора и чат закрылся
      // без ответа клиента, оно не влияло на время чата и не считается.
      pendingAutoReplies: [],
      endAtMs: null,
      endRaw: null,
      endReason: null,
    };
  };

  // Saby иногда группирует служебные сообщения и не отдаёт отдельный `take`
  // следующего оператора (например, возврат в очередь и взятие другим
  // сотрудником в одну минуту). Тогда сессия из EventsList теряет сегмент
  // оператора, хотя фоновые срезы его зафиксировали (c.segments: takenAtMs /
  // startedSeenMs). Подмешиваем недостающие взятия из сегментов снимков,
  // чтобы после queue_return открывался сегмент следующего оператора.
  const existingTakeEvents = list.filter((e) => e?.type === 'take' && Number.isFinite(Number(e.atMs)));
  const hasTakeForSegment = (uid, name, atMs) => {
    const uidL = uid ? String(uid).toLowerCase() : '';
    const nameL = name ? String(name).trim().toLowerCase() : '';
    return existingTakeEvents.some((ev) => {
      const evUid = ev.uuid ? String(ev.uuid).toLowerCase() : '';
      const evName = ev.name ? String(ev.name).trim().toLowerCase() : '';
      const sameOp = uidL && evUid ? uidL === evUid : Boolean(nameL && evName && nameL === evName);
      if (!sameOp) return false;
      return Math.abs(Number(ev.atMs) - atMs) <= 15000;
    });
  };
  const injectedTakes = [];
  for (const seg of c.segments || []) {
    if (!seg || (!seg.operatorUuid && !seg.operatorName)) continue;
    const takenMs = seg.takenAtMs ?? seg.startedSeenMs;
    if (takenMs == null || !Number.isFinite(Number(takenMs))) continue;
    let uid = seg.operatorUuid ? String(seg.operatorUuid) : '';
    let nm = String(seg.operatorName || '').trim();
    let meta = uid ? operatorMetaLower.get(uid.toLowerCase()) : null;
    if (!nm && meta?.name) nm = meta.name;
    if (!uid && nm) {
      const lower = nm.toLowerCase();
      for (const [key, m] of operatorMetaLower.entries()) {
        if (String(m?.name || '').trim().toLowerCase() === lower) {
          uid = key;
          meta = m;
          break;
        }
      }
    }
    if (!uid && !nm) continue;
    // Внешние сотрудники (другая линия) не должны попадать в сегменты нашей линии.
    if (isExternalOperator(uid || null, nm)) continue;
    if (hasTakeForSegment(uid || null, nm, Number(takenMs))) continue;
    if (injectedTakes.some((ev) => Math.abs(ev.atMs - Number(takenMs)) <= 2000
      && ((uid && ev.uuid && ev.uuid.toLowerCase() === uid.toLowerCase())
        || (!uid && ev.name && ev.name.toLowerCase() === nm.toLowerCase())))) continue;
    injectedTakes.push({
      type: 'take',
      uuid: uid || null,
      name: meta?.name || nm,
      atMs: Number(takenMs),
      at: toMskStamp(Number(takenMs)),
      __fromSnapshot: true,
    });
  }
  if (injectedTakes.length) {
    list = [...list, ...injectedTakes].sort((a, b) => (
      a.atMs - b.atMs || String(a.type).localeCompare(String(b.type))
    ));
  }

  for (const ev of list) {
    if (ev.type === 'line_transfer') {
      const matchesOurLine = ev.channelResponsible != null
        && ownLineIds.has(String(ev.channelResponsible));
      if (matchesOurLine) {
        if (!started) {
          started = true;
          startSession(ev.atMs, ev.at, 'transfer');
        } else if (!currentSession) {
          startSession(ev.atMs, ev.at, 'transfer');
        } else if (currentSeg) {
          // Повторный перевод в очередь той же линии (reassign_to_channel_queue
          // с channelResponsible нашей линии) — оператор вернул чат в очередь:
          // закрываем его сегмент временем возврата, чтобы реакция следующего
          // оператора считалась от очереди, а не от взятия (0 сек).
          closeSeg(ev.atMs, ev.at, 'return');
          currentSession.awaitingSinceMs = ev.atMs;
        }
      } else if (started && currentSession) {
        // Передача из нашей линии в другую очередь/линию — завершаем сессию.
        // Дальнейшие взятия/закрытия/возобновления относятся уже к другой линии
        // и игнорируются, пока чат снова не поступит в нашу линию.
        closeSession(ev.atMs, ev.at, false, 'transfer_out');
        started = false;
      }
      continue;
    }
    if (ev.type === 'reopen') {
      if (!started) continue;
      if (!currentSession) startSession(ev.atMs, ev.at, 'reopen');
      continue;
    }
    if (ev.type === 'queue_return') {
      if (!started || !currentSession) continue;
      if (currentSeg) closeSeg(ev.atMs, ev.at, 'return');
      currentSession.awaitingSinceMs = ev.atMs;
      continue;
    }
    if (ev.type === 'auto_reply') {
      if (!started || !currentSession) continue;
      if (currentSeg) {
        // Считаем уведомление только если после него в этой же сессии/сегменте
        // клиент действительно ответил (см. обработку сообщения клиента ниже).
        if (!Array.isArray(currentSeg.pendingAutoReplies)) currentSeg.pendingAutoReplies = [];
        currentSeg.pendingAutoReplies.push(ev.atMs);
      }
      continue;
    }
    if (ev.type === 'take') {
      if (!started) continue;
      if (isExternalOperator(ev.uuid, ev.name)) {
        // Взятие сотрудником другой линии = чат ушёл из нашей линии.
        closeSessionByExternalOperator(ev.atMs, ev.at);
        continue;
      }
      if (!currentSession) startSession(ev.atMs, ev.at, 'implicit');
      if (currentSeg && !currentSeg.endAtMs) {
        const same = currentSeg.operatorUuid && ev.uuid
          && String(currentSeg.operatorUuid).toLowerCase() === String(ev.uuid).toLowerCase();
        if (same) continue;
        closeSeg(ev.atMs, ev.at, 'reassign');
      }
      const awaiting = currentSession.awaitingSinceMs != null && currentSession.awaitingSinceMs <= ev.atMs
        ? currentSession.awaitingSinceMs
        : null;
      currentSession.awaitingSinceMs = null;
      startSeg(ev.uuid, ev.name, ev.atMs, ev.at, awaiting);
      continue;
    }
    if (ev.type === 'reassign') {
      if (!started || !currentSession) continue;
      if (isExternalOperator(ev.toUuid, ev.toName)) {
        closeSessionByExternalOperator(ev.atMs, ev.at);
        continue;
      }
      if (currentSeg) closeSeg(ev.atMs, ev.at, 'transfer');
      const awaiting = currentSession.awaitingSinceMs != null && currentSession.awaitingSinceMs <= ev.atMs
        ? currentSession.awaitingSinceMs
        : null;
      currentSession.awaitingSinceMs = null;
      startSeg(ev.toUuid, ev.toName, ev.atMs, ev.at, awaiting);
      continue;
    }
    if (ev.type === 'close') {
      if (!started || !currentSession || currentSession.closed) continue;
      closeSession(ev.atMs, ev.at, Boolean(ev.robot), 'closed');
      continue;
    }
    if (ev.type === 'message') {
      if (!started || !currentSession || !ev.person || ev.robot) continue;
      const personLower = String(ev.person).toLowerCase();
      let opLower = currentSeg?.operatorUuid ? String(currentSeg.operatorUuid).toLowerCase() : '';
      let isCurrentOperator = Boolean(opLower && personLower === opLower);
      let isOtherOperator = !isCurrentOperator && operatorMetaLower.has(personLower);
      // Фолбэк, если в EventsList нет не только `take`, но и сегмента в снимках:
      // после возврата в очередь сессия открыта без активного оператора, а
      // сообщение пишет известный сотрудник нашей линии — открываем его сегмент
      // по времени первого сообщения (или ожидания в очереди).
      if (!currentSeg && operatorMetaLower.has(personLower)) {
        const meta = operatorMetaLower.get(personLower);
        const awaiting = currentSession.awaitingSinceMs != null && currentSession.awaitingSinceMs <= ev.atMs
          ? currentSession.awaitingSinceMs
          : null;
        currentSession.awaitingSinceMs = null;
        startSeg(ev.person, meta?.name || ev.name || '', ev.atMs, ev.at, awaiting);
        opLower = personLower;
        isCurrentOperator = true;
        isOtherOperator = false;
      }
      if (!isCurrentOperator && !isOtherOperator) {
        // Сообщение клиента. Время ответа клиента — от последнего сообщения
        // оператора в текущем сегменте до первого ответа клиента после него.
        // Несколько сообщений оператора подряд или несколько сообщений клиента
        // подряд формируют один замер ожидания ответа клиента.
        if (currentSeg && Array.isArray(currentSeg.pendingAutoReplies) && currentSeg.pendingAutoReplies.length) {
          // Клиент ответил после сервисных «Жду вашу обратную связь» — только
          // теперь эти уведомления реально ждали клиента и идут в счётчик.
          for (const atMs of currentSeg.pendingAutoReplies) {
            currentSeg.autoReplyCount = (currentSeg.autoReplyCount || 0) + 1;
            if (currentSeg.firstAutoReplyMs == null) currentSeg.firstAutoReplyMs = atMs;
            if (currentSeg.lastAutoReplyMs == null || atMs >= currentSeg.lastAutoReplyMs) currentSeg.lastAutoReplyMs = atMs;
          }
          currentSeg.pendingAutoReplies = [];
        }
        if (currentSeg && currentSeg.lastOperatorMsgMs != null && ev.atMs >= currentSeg.lastOperatorMsgMs) {
          currentSeg.clientResponseDurationsSec.push(
            Math.max(0, Math.round((ev.atMs - currentSeg.lastOperatorMsgMs) / 1000)),
          );
          currentSeg.lastOperatorMsgMs = null;
        }
        if (averageIterations) {
          // Сообщение клиента: если ожидание ответа уже идёт, начало итерации
          // не сдвигаем (несколько сообщений клиента подряд — одна итерация).
          if (currentSession.pendingSinceMs == null) currentSession.pendingSinceMs = ev.atMs;
        }
        continue;
      }
      if (!currentSeg || !isCurrentOperator) continue;
      if (ev.atMs < currentSeg.takeAtMs) continue;
      if (averageIterations && currentSession.pendingSinceMs != null && ev.atMs >= currentSession.pendingSinceMs) {
        currentSeg.iterationDurationsSec.push(Math.round((ev.atMs - currentSession.pendingSinceMs) / 1000));
        currentSession.pendingSinceMs = null;
      }
      currentSeg.replies += 1;
      currentSeg.lastOperatorMsgMs = ev.atMs;
      if (currentSeg.firstReplyMs == null) {
        currentSeg.firstReplyMs = ev.atMs;
        currentSeg.firstReplyRaw = ev.at;
      }
      if (currentSeg.lastReplyMs == null || ev.atMs >= currentSeg.lastReplyMs) {
        currentSeg.lastReplyMs = ev.atMs;
        currentSeg.lastReplyRaw = ev.at;
      }
      continue;
    }
  }

  // Если последняя сессия ещё не закрыта — не подменяем живой снимок таймлайном.
  // Пустые сессии (reopen → передача в другую линию до взятия оператором)
  // не считаем отдельными сессиями и не создаём для них событий таймингов.
  const finishedSessions = sessions.filter((s) => s.segments.length > 0);
  if (!finishedSessions.length || currentSession) {
    return { events: [], open: Boolean(currentSession), sessionsCount: finishedSessions.length };
  }

  const out = [];
  const chatMeta = chatsMeta || {};
  finishedSessions.forEach((session, sIdx) => {
    const sessionResumed = session.startReason === 'reopen' || sIdx > 0;
    const sessionClosedByRobot = Boolean(session.closedByRobot);
    session.segments.forEach((seg, segIdx) => {
      const key = seg.operatorUuid ? String(seg.operatorUuid).toLowerCase() : '';
      const meta = key ? operatorMetaLower.get(key) : null;
      const operatorName = (seg.operatorName || meta?.name || chatMeta.operatorName || '').trim();
      const operatorDept = meta?.dept || '';
      const takeMs = seg.takeAtMs;
      const takeRaw = seg.takeRaw || null;
      const lastReplyMs = seg.lastReplyMs;
      const lastReplyRaw = seg.lastReplyRaw || null;
      const segIdxInSession = segIdx;
      const sessionStartMs = session.startAtMs;
      const sessionStartRaw = session.startRaw || null;
      const reactionStartMs = segIdxInSession === 0
        ? sessionStartMs
        : (seg.reactionStartMs ?? takeMs);
      const reactionSec = toSec(takeMs, reactionStartMs);
      const iterationDurations = Array.isArray(seg.iterationDurationsSec) ? seg.iterationDurationsSec : [];
      let iterationSec = null;
      let iterationsCount = null;
      let iterationTotalSec = null;
      let maxIterationSec = null;
      if (averageIterations) {
        iterationsCount = iterationDurations.length;
        if (iterationsCount > 0) {
          iterationTotalSec = iterationDurations.reduce((sum, v) => sum + v, 0);
          iterationSec = Math.round(iterationTotalSec / iterationsCount);
          maxIterationSec = Math.max(...iterationDurations);
        }
      } else {
        iterationSec = (seg.replies > 0 && lastReplyMs != null && takeMs != null && lastReplyMs >= takeMs)
          ? Math.round((lastReplyMs - takeMs) / 1000)
          : null;
      }
      const clientResponseDurations = Array.isArray(seg.clientResponseDurationsSec)
        ? seg.clientResponseDurationsSec
        : [];
      const clientResponseCount = clientResponseDurations.length;
      const clientResponseTotalSec = clientResponseCount
        ? clientResponseDurations.reduce((sum, v) => sum + v, 0)
        : 0;
      const clientResponseSec = clientResponseCount
        ? Math.round(clientResponseTotalSec / clientResponseCount)
        : null;
      const maxClientResponseSec = clientResponseCount
        ? Math.max(...clientResponseDurations)
        : null;
      // Для 2-й ступени решение считается от поступления в линию (первый сегмент
      // сессии), для 1-й линии — от взятия в работу; реакция для первого сегмента
      // всегда от поступления в линию (передачи/возобновления).
      const solutionStartMs = (solutionFromLineArrival && segIdxInSession === 0)
        ? sessionStartMs
        : takeMs;
      let solutionEndMs = null;
      let solutionBasis = null;
      const isReturned = seg.endReason === 'return';
      const isTransferred = seg.endReason === 'transfer' || seg.endReason === 'transfer_out' || isReturned;
      if (seg.replies > 0 && lastReplyMs != null) {
        if (seg.endReason === 'closed' && seg.endAtMs != null && seg.endAtMs >= lastReplyMs
          && seg.endAtMs - lastReplyMs <= 300 * 1000) {
          solutionEndMs = seg.endAtMs;
          solutionBasis = 'closed';
        } else if (isReturned) {
          solutionEndMs = (seg.endAtMs != null && seg.endAtMs >= lastReplyMs) ? seg.endAtMs : lastReplyMs;
          solutionBasis = 'return';
        } else if (isTransferred) {
          solutionEndMs = lastReplyMs;
          solutionBasis = 'transfer';
        } else {
          solutionEndMs = lastReplyMs;
          solutionBasis = 'last_message';
        }
      } else {
        // Оператор взял чат, но клиенту не ответил — фактическое решение 0.
        solutionEndMs = takeMs ?? solutionStartMs;
        solutionBasis = 'no_reply';
      }
      if (solutionEndMs != null && solutionStartMs != null && solutionEndMs < solutionStartMs) {
        solutionEndMs = solutionStartMs;
      }
      let solutionSec = (solutionEndMs != null && solutionStartMs != null)
        ? Math.max(0, Math.round((solutionEndMs - solutionStartMs) / 1000))
        : null;
      if (solutionBasis === 'no_reply') solutionSec = 0;
      const status = isTransferred ? 'transferred' : 'closed';
      const endRaw = seg.endRaw || null;
      const heldSec = (takeMs != null && seg.endAtMs != null && seg.endAtMs >= takeMs)
        ? Math.round((seg.endAtMs - takeMs) / 1000)
        : null;
      // Оператор взял чат, не ответил клиенту и передал дальше (в другую линию /
      // очередь): время итерации — время между взятием в работу и передачей.
      if (averageIterations && seg.replies === 0 && isTransferred && heldSec != null) {
        iterationSec = heldSec;
        iterationTotalSec = heldSec;
        iterationsCount = 1;
        maxIterationSec = heldSec;
      }
      const daySource = endRaw || takeRaw || sessionStartRaw || c.createdAt || '';
      const eventDay = String(daySource).slice(0, 10);
      out.push({
        key: `${c.id}:s${sIdx + 1}:${segIdx + 1}`,
        id: c.id,
        uuid: c.uuid || '',
        day: eventDay,
        status,
        operatorUuid: seg.operatorUuid || null,
        operatorName,
        operatorDept,
        operatorUnknown: !operatorName,
        client: c.client || '',
        counterparty: c.counterparty || '',
        channel: c.channel || '',
        createdAt: c.createdAt || null,
        takenAt: takeRaw,
        answeredAt: seg.firstReplyMs != null ? toIso(seg.firstReplyMs) : null,
        closedAt: seg.endReason === 'closed' ? endRaw : null,
        lastMessageAt: lastReplyRaw || c.lastMessageAt || null,
        solutionAt: solutionEndMs != null ? toIso(solutionEndMs) : null,
        solutionBasis,
        reactionStartAt: toIso(reactionStartMs),
        lineArrivalAt: sIdx === 0 ? toIso(sessionStartMs) : toIso(sessionStartMs),
        reactionSec,
        iterationSec,
        iterationsCount,
        iterationTotalSec,
        maxIterationSec,
        clientResponseSec,
        clientResponseCount,
        clientResponseTotalSec,
        maxClientResponseSec,
        solutionSec,
        resumed: sessionResumed,
        segment: sIdx + 1,
        segmentsTotal: finishedSessions.length,
        operatorSegment: segIdxInSession + 1,
        operatorSegmentsTotal: session.segments.length,
        segmentEndAt: seg.endAtMs != null ? toIso(seg.endAtMs) : null,
        segmentEndRaw: seg.endRaw || null,
        session: sIdx + 1,
        sessionsTotal: finishedSessions.length,
        sessionStartAt: toIso(sessionStartMs),
        sessionStartRaw,
        sessionStartReason: session.startReason,
        sessionEndAt: session.endAtMs != null ? toIso(session.endAtMs) : null,
        sessionEndRaw: session.endRaw || null,
        sessionClosedByRobot,
        replies: seg.replies,
        noReply: seg.replies === 0,
        noReplyAction: seg.replies === 0 ? (isTransferred ? 'transferred' : 'closed') : null,
        heldSec,
        autoReplyCount: seg.autoReplyCount || 0,
        autoReplyAt: seg.firstAutoReplyMs != null ? toIso(seg.firstAutoReplyMs) : null,
        autoReplyLastAt: seg.lastAutoReplyMs != null ? toIso(seg.lastAutoReplyMs) : null,
      });
    });
  });
  return { events: out, open: false, sessionsCount: finishedSessions.length };
}

function toMskStamp(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return null;
  const d = new Date(Number(ms) + 3 * 60 * 60 * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} `
    + `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}+03`;
}

function overrideEntryFor(uuid, chatId, step, overrides) {
  if (!overrides) return null;
  const entry = (uuid && overrides[uuid]) || (chatId != null ? overrides[String(chatId)] : null);
  if (!entry) return null;
  const list = Array.isArray(entry) ? entry : [entry];
  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    if (o.takeAt) {
      const ms = parseChatTs(o.takeAt);
      if (ms != null && Math.abs(ms - step.takeAtMs) <= 180000) return o;
    } else if (o.lineIndex != null) {
      if (Number(o.lineIndex) === Number(step.lineIndex)) return o;
    } else if (o.from || o.to) {
      const from = o.from ? parseChatTs(o.from) : null;
      const to = o.to ? parseChatTs(o.to) : null;
      if ((from == null || step.takeAtMs >= from) && (to == null || step.takeAtMs <= to)) return o;
    } else {
      return o;
    }
  }
  return null;
}

function findCloseEventAfter(events, afterMs) {
  let best = null;
  for (const ev of events || []) {
    if (ev?.type !== 'close') continue;
    const ms = Number(ev.atMs);
    if (!Number.isFinite(ms) || ms < afterMs) continue;
    if (!best || ms < Number(best.atMs)) best = ev;
  }
  return best;
}

function findLastCloseEventAfter(events, afterMs) {
  let best = null;
  for (const ev of events || []) {
    if (ev?.type !== 'close') continue;
    const ms = Number(ev.atMs);
    if (!Number.isFinite(ms) || ms < afterMs) continue;
    if (!best || ms >= Number(best.atMs)) best = ev;
  }
  return best;
}

function resolveStepOperatorForSynthetic({
  c, step, events, operatorMetaLower, operatorOverrides, stepEndMs,
}) {
  const metaOf = (uuid) => {
    const key = uuid ? String(uuid).toLowerCase() : '';
    return key ? operatorMetaLower.get(key) || null : null;
  };
  const mk = (uuid, name, dept) => {
    let finalUuid = uuid || null;
    let meta = metaOf(finalUuid);
    const finalName = (name || meta?.name || '').trim();
    // Если известен только ФИО (например, оператор из снимка без UUID),
    // ищем UUID по справочнику операторов линии.
    if (!finalUuid && finalName) {
      const lowerName = finalName.toLowerCase();
      for (const [key, m] of operatorMetaLower.entries()) {
        if (String(m?.name || '').trim().toLowerCase() === lowerName) {
          finalUuid = key;
          meta = m;
          break;
        }
      }
    }
    const finalDept = (dept || meta?.dept || '').trim();
    if (!finalUuid && !finalName) return null;
    return { uuid: finalUuid, name: finalName, dept: finalDept };
  };
  // 1) Ручное соответствие из data/chat-operator-overrides.json
  const ov = overrideEntryFor(c.uuid, c.id, step, operatorOverrides);
  if (ov) {
    const res = mk(ov.operatorUuid || null, ov.operatorName || '', ov.operatorDept || '');
    if (res) return res;
  }
  // 2) Явное событие взятия в таймлайне рядом с временем шага
  const nearTake = (events || []).find((e) => e?.type === 'take'
    && Math.abs(Number(e.atMs) - step.takeAtMs) <= 5000
    && (e.uuid || e.name));
  if (nearTake) {
    const res = mk(nearTake.uuid, nearTake.name, '');
    if (res) return res;
  }
  // 3) Сегмент из снимков линии (оператор известен по строке сотрудника)
  for (const seg of c.segments || []) {
    if (!seg.operatorUuid && !seg.operatorName) continue;
    const tMs = seg.takenAtMs ?? seg.startedSeenMs ?? null;
    const sEnd = seg.closedAtMs ?? seg.endAtMs ?? seg.closedSeenMs ?? null;
    const overlaps = (tMs != null && tMs >= step.takeAtMs - 120000 && tMs <= stepEndMs + 120000)
      || (tMs != null && sEnd != null && sEnd >= step.takeAtMs && tMs <= stepEndMs);
    if (!overlaps) continue;
    const res = mk(seg.operatorUuid, seg.operatorName, seg.operatorDept);
    if (res) return res;
  }
  // 4) Автор сообщения в окне сессии, известный как оператор нашей линии
  const byAuthor = new Map();
  for (const ev of events || []) {
    if (ev?.type !== 'message' || ev.robot || ev.atMs == null) continue;
    const ms = Number(ev.atMs);
    if (ms < step.takeAtMs || ms > stepEndMs) continue;
    const person = ev.person ? String(ev.person).toLowerCase() : '';
    const meta = metaOf(person);
    if (!meta) continue;
    const cur = byAuthor.get(person) || { uuid: ev.person, name: meta.name, dept: meta.dept || '', count: 0 };
    cur.count += 1;
    byAuthor.set(person, cur);
  }
  if (byAuthor.size) {
    const best = [...byAuthor.values()].sort((a, b) => b.count - a.count)[0];
    const res = mk(best.uuid, best.name, best.dept);
    if (res) return res;
  }
  return null;
}

/**
 * Если Saby сгруппировал служебные сообщения и в EventsList не осталось явной
 * передачи в нашу линию/взятия (например, чат прошёл 1л ЭО → 1л ЭДО → 1л Прочие
 * продукты за минуты), восстанавливаем сессию нашей линии по head.lineSteps.
 */
function buildSyntheticLineEvents({
  c, timeline, lineFolderNumeric, lineIds, operatorMetaLower, operatorOverrides, assignedQueueAtMs,
}) {
  const steps = Array.isArray(timeline?.lineSteps) ? timeline.lineSteps : [];
  const events = Array.isArray(timeline?.events) ? timeline.events : [];
  if (!steps.length) return null;
  const ourId = String(lineFolderNumeric || '');
  const ownLineIds = lineIds && lineIds.size ? lineIds : new Set(ourId ? [ourId] : []);
  const observations = [];
  if (c.firstNewSeenMs != null) observations.push(Number(c.firstNewSeenMs));
  if (c.queueSinceMs != null) observations.push(Number(c.queueSinceMs));
  for (const seg of c.segments || []) {
    for (const ms of [seg.takenAtMs, seg.startedSeenMs, seg.closedAtMs, seg.closedSeenMs, seg.endAtMs]) {
      if (ms != null && Number.isFinite(Number(ms))) observations.push(Number(ms));
    }
  }
  const TOL = 2500;
  const candidates = [];
  for (const step of steps) {
    if (step.takeAtMs == null || !Number.isFinite(Number(step.takeAtMs))) continue;
    const startMs = step.queueAtMs ?? step.takeAtMs;
    const firstCloseEv = findCloseEventAfter(events, step.takeAtMs);
    const lastCloseEv = findLastCloseEventAfter(events, step.takeAtMs);
    // Если шаг последний (нет передачи дальше), наша линия владеет чатом до
    // последнего закрытия — включая возобновления после первого закрытия.
    const endForMatch = step.endAtMs != null
      ? step.endAtMs
      : (lastCloseEv ? Number(lastCloseEv.atMs) : null);
    let score = 0;
    if (observations.some((t) => (
      (t >= startMs - TOL && (endForMatch == null || t <= endForMatch + TOL))
      || (t >= step.takeAtMs - TOL && (endForMatch == null || t <= endForMatch + TOL))
    ))) score += 2;
    if (assignedQueueAtMs != null && step.queueAtMs != null
      && Math.abs(assignedQueueAtMs - step.queueAtMs) <= 5000) score += 2;
    if (score > 0) candidates.push({ step, score, firstCloseEv, endForMatch });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || (b.step.takeAtMs - a.step.takeAtMs));
  const { step, firstCloseEv, endForMatch } = candidates[0];
  const startMs = step.queueAtMs ?? step.takeAtMs;
  const firstEndMs = step.endAtMs != null
    ? step.endAtMs
    : (firstCloseEv ? Number(firstCloseEv.atMs) : endForMatch);
  if (firstEndMs == null || firstEndMs <= step.takeAtMs) return null;
  const op = resolveStepOperatorForSynthetic({
    c, step, events, operatorMetaLower, operatorOverrides, stepEndMs: firstEndMs,
  });
  const ownEndMs = step.endAtMs != null ? step.endAtMs : null;
  const ownershipLimitMs = ownEndMs ?? endForMatch ?? firstEndMs;
  // head.takeAt может относиться к более позднему возобновлению (Saby хранит
  // одно поле взятия на линию), а первый оператор линии мог взяться раньше и
  // быть скрыт группировкой. Восстанавливаем такие взятия по сегментам снимков.
  const existingTakeTimes = (events || [])
    .filter((e) => e?.type === 'take' && e.atMs != null)
    .map((e) => Number(e.atMs));
  if (op) existingTakeTimes.push(step.takeAtMs);
  const extraTakes = [];
  for (const seg of c.segments || []) {
    if (!seg || (!seg.operatorUuid && !seg.operatorName)) continue;
    const takenMs = seg.takenAtMs ?? seg.startedSeenMs ?? null;
    if (takenMs == null || !Number.isFinite(Number(takenMs))) continue;
    const ms = Number(takenMs);
    if (ms < startMs - 5000) continue;
    if (ownershipLimitMs != null && ms > ownershipLimitMs + 5000) continue;
    if (existingTakeTimes.some((t) => Number.isFinite(t) && Math.abs(t - ms) <= 5000)) continue;
    if (extraTakes.some((t) => Math.abs(t.atMs - ms) <= 2000)) continue;
    const key = seg.operatorUuid ? String(seg.operatorUuid).toLowerCase() : '';
    let meta = key ? operatorMetaLower.get(key) : null;
    let uid = seg.operatorUuid || null;
    const nm = (seg.operatorName || meta?.name || '').trim();
    if (!uid && nm) {
      const lower = nm.toLowerCase();
      for (const [k, m] of operatorMetaLower.entries()) {
        if (String(m?.name || '').trim().toLowerCase() === lower) { uid = k; meta = m; break; }
      }
    }
    if (!uid && !nm) continue;
    extraTakes.push({ type: 'take', uuid: uid, name: nm, atMs: ms, at: toMskStamp(ms) });
  }
  const actualStartMs = Math.min(startMs, ...extraTakes.map((t) => t.atMs));
  const synthetic = [
    {
      type: 'line_transfer',
      channelResponsible: ourId || [...ownLineIds][0] || null,
      atMs: actualStartMs,
      at: toMskStamp(actualStartMs),
    },
    ...extraTakes,
    {
      type: 'take',
      uuid: op?.uuid || null,
      name: op?.name || '',
      atMs: step.takeAtMs,
      at: toMskStamp(step.takeAtMs),
    },
  ];
  // События таймлайна в пределах владения нашей линией добавляем как есть
  // (закрытия, reopen_consultation, взятия, передачи операторов, сообщения) —
  // так восстанавливаются все сессии, ответы и итерации.
  for (const ev of events) {
    if (!ev || ev.atMs == null) continue;
    const ms = Number(ev.atMs);
    if (!Number.isFinite(ms) || ms <= actualStartMs) continue;
    if (ownEndMs != null && ms >= ownEndMs) continue;
    synthetic.push({ ...ev, atMs: ms });
  }
  if (ownEndMs != null) {
    // Наша линия передала чат дальше — завершаем владение сессией-передачей.
    synthetic.push({
      type: 'line_transfer',
      channelResponsible: 'next_line',
      atMs: ownEndMs,
      at: toMskStamp(ownEndMs),
    });
  }
  synthetic.sort((a, b) => a.atMs - b.atMs);
  return synthetic;
}

export function buildChatTimings(snapshots, options = {}) {
  // secondaryLine = линия 2-й ступени (2л ЭДО и БП / 2л ЭДО Ир): чат приходит
  // туда после передачи с 1-й линии, поэтому отсчёт реакции и решения идёт
  // от момента поступления в линию, а не от создания чата на 1-й линии.
  const secondaryLine = Boolean(options.secondaryLine);
  const arrivalsCache = options.arrivals || null;
  const operatorOverrides = options.operatorOverrides || null;
  const lineFolderNumeric = String(options.lineFolder || '').replace(/^channel,/, '');
  const lineIds = new Set();
  if (lineFolderNumeric) lineIds.add(lineFolderNumeric);
  for (const ch of options.lineChannels || []) {
    const num = String(ch || '').replace(/^channel,/, '').trim();
    if (num) lineIds.add(num);
  }
  const chats = new Map();
  let prevCompleteSnapTsMs = null;
  const operatorMetaLower = new Map();
  for (const snap of snapshots || []) {
    for (const row of snap.operators || snap.rows || []) {
      if (!row?.uuid) continue;
      operatorMetaLower.set(String(row.uuid).toLowerCase(), {
        name: row.op || row.name || '',
        dept: row.dept || '',
      });
    }
  }

  const ensureChat = (id) => {
    let c = chats.get(id);
    if (!c) {
      c = {
        id,
        uuid: '',
        createdAt: null,
        client: '',
        counterparty: '',
        channel: '',
        lastMessageAt: null,
        answerTimeSec: null,
        firstNewSeenTs: null,
        firstNewSeenMs: null,
        queueSinceMs: null,
        lineArrivalMs: null,
        assignedQueueAtMs: null,
        arrivalUnknown: false,
        sessionTimeline: null,
        lastOpenSnapTsMs: null,
        segments: [],
        activeSegment: null,
        closedSignatures: new Set(),
        closureCount: 0,
        everClosed: false,
      };
      chats.set(id, c);
    }
    return c;
  };

  // Момент поступления чата в линию 2-й ступени: между предыдущим и текущим
  // срезом (если срезов ещё не было — берём переданную оценку/время среза).
  const ensureLineArrival = (c, tsMs, fallbackMs = null) => {
    if (!secondaryLine) return null;
    if (c.lineArrivalMs == null) {
      // Точный момент назначения чата в очередь линии (AssignedToQueueDT из
      // Consultation.EventsList): для чата после передачи с 1-й линии это и есть
      // время поступления на 2-ю линию.
      if (c.assignedQueueAtMs != null) {
        c.lineArrivalMs = c.assignedQueueAtMs;
        c.arrivalUnknown = false;
        return c.lineArrivalMs;
      }
      if (!c.arrivalUnknown) {
        if (prevCompleteSnapTsMs != null && tsMs != null && tsMs >= prevCompleteSnapTsMs) {
          c.lineArrivalMs = Math.round((prevCompleteSnapTsMs + tsMs) / 2);
        } else if (fallbackMs != null) {
          c.lineArrivalMs = fallbackMs;
        } else {
          // Чат уже был в работе/закрыт на первом срезе линии: момент
          // поступления в линию неизвестен — не подменяем его временем среза.
          c.arrivalUnknown = true;
        }
      }
    }
    return c.lineArrivalMs;
  };

  const reactionStartFor = (c, { prevEnd = null } = {}) => {
    if (secondaryLine) {
      if (c.segments.length === 0) {
        return c.lineArrivalMs ?? c.queueSinceMs ?? null;
      }
      return c.queueSinceMs ?? prevEnd ?? c.lineArrivalMs ?? null;
    }
    if (c.queueSinceMs != null) return c.queueSinceMs;
    if (c.segments.length === 0) {
      const created = parseChatTs(c.createdAt);
      return created ?? c.firstNewSeenMs ?? null;
    }
    return prevEnd ?? null;
  };

  const mergeChatFields = (c, src) => {
    if (!src) return;
    if (src.uuid && !c.uuid) c.uuid = String(src.uuid);
    if (src.createdAt && !c.createdAt) c.createdAt = src.createdAt;
    if (src.client && !c.client) c.client = String(src.client);
    if (src.counterparty && !c.counterparty) c.counterparty = String(src.counterparty);
    if (src.channel && !c.channel) c.channel = String(src.channel);
    c.lastMessageAt = pickNewerTs(c.lastMessageAt, src.lastMessageAt);
    if (src.answerTimeSec != null && src.answerTimeSec !== '' && Number.isFinite(Number(src.answerTimeSec))) {
      c.answerTimeSec = Number(src.answerTimeSec);
    }
    if (secondaryLine && c.assignedQueueAtMs == null && src.assignedToQueueAt) {
      const arrivalMs = parseChatTs(src.assignedToQueueAt);
      if (arrivalMs != null) c.assignedQueueAtMs = arrivalMs;
    }
    if (!c.sessionTimeline && arrivalsCache) {
      const uuid = (src.uuid && String(src.uuid)) || c.uuid;
      const tl = uuid ? arrivalsCache[uuid]?.timeline : null;
      if (tl && Array.isArray(tl.events)) c.sessionTimeline = tl;
    }
  };

  const newSegment = (op, { takenAt, startedTs, resumed, reactionStartMs }) => ({
    operatorUuid: op?.uuid || null,
    operatorName: op?.name || '',
    operatorDept: op?.dept || '',
    takenAtRaw: takenAt || null,
    takenAtMs: parseChatTs(takenAt),
    startedSeenTs: startedTs || null,
    startedSeenMs: parseChatTs(startedTs),
    lastMessageAt: null,
    answerTimeSec: null,
    unansweredSeenMs: null,
    answeredSeenMs: null,
    status: 'new',
    closedAtRaw: null,
    closedAtMs: null,
    closedSeenMs: null,
    closureSignature: null,
    endAtMs: null,
    endTsRaw: null,
    endReason: null,
    resumed: Boolean(resumed),
    reactionStartMs: reactionStartMs ?? null,
  });

  const effectiveTakenMs = (seg) => (
    seg?.takenAtMs ?? seg?.startedSeenMs ?? null
  );

  const flushSegment = (c, seg, endMs, endTsRaw, reason) => {
    if (!seg || seg.closedAtMs != null || seg.closureSignature) return;
    if (seg.endReason && seg.endAtMs != null) return;
    const takenMs = effectiveTakenMs(seg);
    let at = endMs;
    if (at == null) at = takenMs;
    if (takenMs != null && at != null && at < takenMs) at = takenMs;
    seg.endAtMs = at;
    seg.endTsRaw = endTsRaw || null;
    seg.endReason = reason;
    if (c.activeSegment === seg) c.activeSegment = null;
  };

  const applyDetail = (seg, chat, tsMs) => {
    if (!chat) return;
    seg.lastMessageAt = pickNewerTs(seg.lastMessageAt, chat.lastMessageAt);
    if (chat.answerTimeSec != null && chat.answerTimeSec !== '' && Number.isFinite(Number(chat.answerTimeSec))) {
      seg.answerTimeSec = Number(chat.answerTimeSec);
    }
    if (!seg.takenAtMs) {
      const tm = parseChatTs(chat.takenAt);
      if (tm != null) {
        seg.takenAtRaw = chat.takenAt;
        seg.takenAtMs = tm;
      }
    }
    const st = detailStatusOf(chat);
    if (st === 'unanswered') {
      if (seg.unansweredSeenMs == null) seg.unansweredSeenMs = tsMs;
      if (seg.status !== 'answered' && seg.status !== 'closed') seg.status = 'unanswered';
    } else if (st === 'answered') {
      if (seg.answeredSeenMs == null) seg.answeredSeenMs = tsMs;
      if (seg.unansweredSeenMs == null) seg.unansweredSeenMs = effectiveTakenMs(seg) ?? tsMs;
      if (seg.status !== 'closed') seg.status = 'answered';
    } else if (st === 'new' && seg.status === 'new') {
      // остаётся new
    }
  };

  const snapList = [...(snapshots || [])].sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));

  for (const snap of snapList) {
    if (!snap) continue;
    if (snap.complete === false) continue;
    const tsRaw = snap.ts || snap.iso;
    const tsMs = parseChatTs(snap.iso || snap.ts);
    const firstTsRaw = tsRaw;

    /* ---------- 1) Реестр завершённых: закрытия и возобновления ---------- */
    for (const row of snap.operators || snap.rows || []) {
      const op = {
        uuid: row.uuid || null,
        name: row.op || row.name || '',
        dept: row.dept || '',
      };
      for (const chat of row.closedChats || []) {
        if (!chat?.id) continue;
        const id = String(chat.id);
        const c = ensureChat(id);
        mergeChatFields(c, chat);
        ensureLineArrival(c, tsMs);
        const opResolved = {
          uuid: op.uuid || chat.operatorUuid || null,
          name: op.name || '',
          dept: op.dept || '',
        };
        const sig = closureSignatureOf(chat) || `c:${tsRaw}`;
        if (c.closedSignatures.has(sig)) {
          // Та же запись реестра повторяется в каждом срезе — обновляем поля сегмента.
          const existing = c.segments.find((s) => s.closureSignature === sig);
          if (existing) {
            existing.lastMessageAt = pickNewerTs(existing.lastMessageAt, chat.lastMessageAt);
            if (chat.answerTimeSec != null && chat.answerTimeSec !== '' && Number.isFinite(Number(chat.answerTimeSec))) {
              existing.answerTimeSec = Number(chat.answerTimeSec);
            }
          }
          continue;
        }

        const wasEverClosed = c.closureCount > 0 || c.everClosed;
        c.closedSignatures.add(sig);
        c.closureCount += 1;
        c.everClosed = true;

        const entryTakenMs = parseChatTs(chat.takenAt);
        const entryClosedMs = parseChatTs(chat.closedAt) ?? tsMs;
        let seg = c.activeSegment;

        if (seg && (seg.operatorUuid || '') !== (opResolved.uuid || '')) {
          // Чат успел перейти к другому сотруднику между срезами — закрываем старый сегмент.
          let endAt = tsMs;
          let endTsRaw = tsRaw;
          let reason = 'reassign';
          if (entryTakenMs != null && effectiveTakenMs(seg) != null
            && entryTakenMs >= effectiveTakenMs(seg) && (tsMs == null || entryTakenMs <= tsMs)) {
            endAt = entryTakenMs;
            endTsRaw = chat.takenAt;
            reason = 'transfer';
          }
          flushSegment(c, seg, endAt, endTsRaw, reason);
          seg = null;
        }
        if (seg && seg.closedAtMs != null) seg = null;

        if (!seg) {
          const last = c.segments[c.segments.length - 1];
          if (last && last.closureSignature == null && (last.operatorUuid || '') === (opResolved.uuid || '')) {
            // Тот же сотрудник вернул/забрал чат и закрыл — продолжаем его сегмент.
            last.endAtMs = null;
            last.endTsRaw = null;
            last.endReason = null;
            seg = last;
            c.activeSegment = last;
          } else {
            if (last && last.closureSignature == null && last.closedAtMs == null) {
              // Предыдущий сегмент остался незакрытым (например, после возврата в очередь).
              const prevTaken = effectiveTakenMs(last);
              const endAt = entryTakenMs != null && prevTaken != null && entryTakenMs >= prevTaken
                ? entryTakenMs
                : tsMs;
              const endTs = entryTakenMs != null && endAt === entryTakenMs ? chat.takenAt : tsRaw;
              flushSegment(c, last, endAt, endTs, 'transfer');
            }
            const reactionStart = reactionStartFor(c, { fallback: entryTakenMs ?? tsMs });
            seg = newSegment(opResolved, {
              takenAt: chat.takenAt || null,
              startedTs: tsRaw,
              resumed: wasEverClosed,
              reactionStartMs: reactionStart,
            });
            c.segments.push(seg);
            c.activeSegment = seg;
          }
        }

        if (!seg.takenAtMs && entryTakenMs != null) {
          seg.takenAtRaw = chat.takenAt;
          seg.takenAtMs = entryTakenMs;
        }
        if (seg.reactionStartMs == null) {
          if (secondaryLine) {
            seg.reactionStartMs = c.lineArrivalMs ?? c.queueSinceMs ?? null;
          } else if (c.queueSinceMs != null) {
            seg.reactionStartMs = c.queueSinceMs;
          } else if (c.segments.length === 1) {
            seg.reactionStartMs = parseChatTs(c.createdAt) ?? c.firstNewSeenMs;
          }
        }
        seg.lastMessageAt = pickNewerTs(seg.lastMessageAt, chat.lastMessageAt);
        if (chat.answerTimeSec != null && chat.answerTimeSec !== '' && Number.isFinite(Number(chat.answerTimeSec))) {
          seg.answerTimeSec = Number(chat.answerTimeSec);
        }
        seg.closedAtRaw = chat.closedAt || null;
        seg.closedAtMs = entryClosedMs;
        seg.closedSeenMs = tsMs;
        seg.closureSignature = sig;
        seg.endAtMs = entryClosedMs;
        seg.endTsRaw = chat.closedAt || tsRaw;
        seg.endReason = 'closed';
        seg.status = 'closed';
        if (wasEverClosed) seg.resumed = true;
        c.activeSegment = null;
        c.queueSinceMs = null;
      }
    }

    /* ---------- 2) Активные чаты у операторов ---------- */
    // Для таймингов используем только чаты с деталями (chatDetails): ID в row.chats
    // без деталей не дают времени взятия/статуса и раньше не учитывались.
    const assigned = new Map();
    for (const row of snap.operators || snap.rows || []) {
      for (const d of row.chatDetails || []) {
        if (!d?.id) continue;
        const id = String(d.id);
        if (!assigned.has(id)) {
          assigned.set(id, { row, detail: d });
        }
      }
    }

    for (const [id, { row, detail }] of assigned) {
      const c = ensureChat(id);
      c.lastOpenSnapTsMs = tsMs;
      if (detail) mergeChatFields(c, detail);
      const op = {
        uuid: row.uuid || null,
        name: row.op || row.name || '',
        dept: row.dept || '',
      };
      const detailTakenMs = parseChatTs(detail?.takenAt);
      ensureLineArrival(c, tsMs);
      let seg = c.activeSegment;

      if (seg && (seg.operatorUuid || '') !== (op.uuid || '')) {
        // Передача другому сотруднику: закрываем сегмент предыдущего.
        let endAt = tsMs;
        let endTsRaw = tsRaw;
        let reason = 'reassign';
        if (detailTakenMs != null && effectiveTakenMs(seg) != null
          && detailTakenMs >= effectiveTakenMs(seg) && (tsMs == null || detailTakenMs <= tsMs)) {
          endAt = detailTakenMs;
          endTsRaw = detail.takenAt;
          reason = 'transfer';
        }
        const prevSeg = seg;
        flushSegment(c, seg, endAt, endTsRaw, reason);
        seg = null;
        const reactionStart = reactionStartFor(c, { prevEnd: prevSeg.endAtMs ?? tsMs, fallback: tsMs });
        seg = newSegment(op, {
          takenAt: detail?.takenAt || null,
          startedTs: tsRaw,
          resumed: c.everClosed,
          reactionStartMs: reactionStart,
        });
        c.segments.push(seg);
        c.activeSegment = seg;
        c.queueSinceMs = null;
      } else if (!seg) {
        const last = c.segments[c.segments.length - 1];
        if (last && last.closureSignature == null && (last.operatorUuid || '') === (op.uuid || '')
          && (last.endReason === 'return' || last.endReason === 'reassign')) {
          // Тот же сотрудник забрал чат обратно из очереди — продолжаем его сегмент
          // (одно событие на сотрудника, без дробления на микро-сегменты).
          last.endAtMs = null;
          last.endTsRaw = null;
          last.endReason = null;
          seg = last;
          c.activeSegment = last;
        } else {
          const prevEnd = last?.endAtMs ?? null;
          const reactionStart = reactionStartFor(c, { prevEnd: prevEnd ?? tsMs, fallback: tsMs });
          seg = newSegment(op, {
            takenAt: detail?.takenAt || null,
            startedTs: tsRaw,
            resumed: c.everClosed,
            reactionStartMs: reactionStart,
          });
          c.segments.push(seg);
          c.activeSegment = seg;
        }
        c.queueSinceMs = null;
      }

      if (detail) applyDetail(seg, detail, tsMs);
    }

    /* ---------- 3) Очередь «Новые» ---------- */
    const queueDetails = new Map();
    for (const d of snap.queueChats || []) {
      if (d?.id) queueDetails.set(String(d.id), d);
    }
    const queueIds = new Set([...queueDetails.keys(), ...(snap.queue || []).map(String)]);
    for (const id of queueIds) {
      if (assigned.has(id)) continue;
      const c = ensureChat(id);
      const detail = queueDetails.get(id) || null;
      c.lastOpenSnapTsMs = tsMs;
      if (detail) mergeChatFields(c, detail);
      ensureLineArrival(c, tsMs, tsMs);
      if (c.firstNewSeenMs == null) {
        c.firstNewSeenTs = firstTsRaw;
        c.firstNewSeenMs = tsMs;
      }
      if (c.activeSegment) {
        // Чат вернулся в очередь от сотрудника — закрываем его сегмент на моменте возврата.
        flushSegment(c, c.activeSegment, tsMs, tsRaw, 'return');
        c.activeSegment = null;
      }
      if (c.queueSinceMs == null) c.queueSinceMs = tsMs;
    }
    if (tsMs != null) prevCompleteSnapTsMs = tsMs;
  }

  /* ---------- 4) Сборка событий ---------- */
  const out = [];
  for (const c of chats.values()) {
    const segments = c.segments.length ? c.segments : [null];
    const segmentsTotal = segments.length;
    segments.forEach((seg, idx) => {
      if (!seg) {
        const eventDay = String(c.createdAt || c.firstNewSeenTs || '').slice(0, 10);
        out.push({
          key: `${c.id}:1`,
          id: c.id,
          uuid: c.uuid || '',
          day: eventDay,
          status: 'new',
          operatorUuid: null,
          operatorName: '',
          operatorDept: '',
          client: c.client || '',
          counterparty: c.counterparty || '',
          channel: c.channel || '',
          createdAt: c.createdAt || null,
          takenAt: null,
          answeredAt: null,
          closedAt: null,
          lastMessageAt: c.lastMessageAt || null,
          solutionAt: null,
          solutionBasis: null,
          reactionSec: null,
          iterationSec: null,
          iterationsCount: null,
          clientResponseSec: null,
          clientResponseCount: 0,
          clientResponseTotalSec: 0,
          maxClientResponseSec: null,
          solutionSec: null,
          resumed: false,
          segment: 1,
          segmentsTotal: 1,
        });
        return;
      }

      const takenMs = effectiveTakenMs(seg);
      const closedMs = seg.closedAtMs;
      const isClosed = closedMs != null;
      const endedByHandoff = !isClosed
        && seg.endAtMs != null
        && (seg.endReason === 'transfer' || seg.endReason === 'return' || seg.endReason === 'reassign');

      // Время реакции: от поступления в очередь (1-я линия) или от поступления
      // в линию после передачи с 1-й линии (2-я ступень) до взятия в работу.
      let reactionStartMs = seg.reactionStartMs;
      if (reactionStartMs == null) {
        if (secondaryLine) {
          reactionStartMs = c.lineArrivalMs ?? (idx === 0 ? c.firstNewSeenMs : seg.endAtMs ?? null);
        } else if (idx === 0) {
          reactionStartMs = parseChatTs(c.createdAt) ?? c.firstNewSeenMs;
        }
      }
      const reactionSec = toSec(takenMs, reactionStartMs);

      // Время итерации: «Неотвеченные» → «Отвеченные».
      let iterationSec = null;
      const reachedAnswered = seg.status === 'answered' || seg.status === 'closed'
        || seg.answeredSeenMs != null || seg.answerTimeSec != null;
      if (reachedAnswered) {
        const api = seg.answerTimeSec;
        const startUnansweredMs = takenMs ?? seg.unansweredSeenMs;
        if (secondaryLine) {
          // На 2-й ступени поле ВремяОтвета Saby может относиться к другому
          // участку обработки; итерацию считаем от взятия до последнего ответа.
          const lastMsgMs = parseChatTs(seg.lastMessageAt || c.lastMessageAt);
          if (lastMsgMs != null && startUnansweredMs != null && lastMsgMs >= startUnansweredMs) {
            iterationSec = Math.round((lastMsgMs - startUnansweredMs) / 1000);
          } else if (api != null && Number.isFinite(api) && api >= 0 && api < 86400) {
            iterationSec = Math.round(api);
          } else if (startUnansweredMs != null && seg.answeredSeenMs != null && seg.answeredSeenMs >= startUnansweredMs) {
            iterationSec = Math.round((seg.answeredSeenMs - startUnansweredMs) / 1000);
          }
        } else if (api != null && Number.isFinite(api) && api >= 0 && api < 86400) {
          iterationSec = Math.round(api);
        } else if (startUnansweredMs != null && seg.answeredSeenMs != null && seg.answeredSeenMs >= startUnansweredMs) {
          iterationSec = Math.round((seg.answeredSeenMs - startUnansweredMs) / 1000);
        }
      }

      // Время решения: для 1-й линии — от взятия в работу до завершения;
      // для 2-й ступени — от поступления в линию (после передачи с 1-й линии)
      // до последнего ответа/закрытия.
      let solutionEndMs = null;
      let solutionBasis = null;
      if (closedMs != null) {
        const lastMsgMs = parseChatTs(seg.lastMessageAt || c.lastMessageAt);
        if (lastMsgMs != null) {
          const gap = closedMs - lastMsgMs;
          if (gap >= 0 && gap <= 300 * 1000) {
            solutionEndMs = closedMs;
            solutionBasis = 'closed';
          } else {
            solutionEndMs = lastMsgMs;
            solutionBasis = 'last_message';
          }
        } else {
          solutionEndMs = closedMs;
          solutionBasis = 'closed';
        }
      } else if (endedByHandoff) {
        solutionEndMs = seg.endAtMs;
        solutionBasis = seg.endReason === 'return' ? 'return' : 'transfer';
      }
      const solutionStartMs = secondaryLine ? reactionStartMs : takenMs;
      if (solutionEndMs != null && solutionStartMs != null && solutionEndMs < solutionStartMs) {
        if (closedMs != null && closedMs >= solutionStartMs) {
          solutionEndMs = closedMs;
          solutionBasis = 'closed';
        } else {
          solutionEndMs = null;
          solutionBasis = null;
        }
      }
      const solutionSec = (isClosed || endedByHandoff)
        ? toSec(solutionEndMs, solutionStartMs)
        : null;
      const solutionAt = solutionEndMs != null ? toIso(solutionEndMs) : null;

      let status = seg.status || '';
      if (isClosed) status = 'closed';
      else if (endedByHandoff) status = 'transferred';

      const daySource = seg.closedAtRaw
        || (seg.endReason && seg.endReason !== 'closed' ? seg.endTsRaw : '')
        || seg.takenAtRaw
        || seg.startedSeenTs
        || c.createdAt
        || c.firstNewSeenTs
        || '';
      const eventDay = String(daySource).slice(0, 10);

      out.push({
        key: `${c.id}:${idx + 1}`,
        id: c.id,
        uuid: c.uuid || '',
        day: eventDay,
        status,
        operatorUuid: seg.operatorUuid || null,
        operatorName: seg.operatorName || '',
        operatorDept: seg.operatorDept || '',
        client: c.client || '',
        counterparty: c.counterparty || '',
        channel: c.channel || '',
        createdAt: c.createdAt || null,
        takenAt: seg.takenAtRaw || seg.startedSeenTs || null,
        answeredAt: toIso(seg.answeredSeenMs),
        closedAt: seg.closedAtRaw || null,
        lastMessageAt: seg.lastMessageAt || c.lastMessageAt || null,
        solutionAt,
        solutionBasis,
        reactionStartAt: toIso(reactionStartMs),
        lineArrivalAt: secondaryLine ? toIso(c.lineArrivalMs) : null,
        reactionSec,
        iterationSec,
        clientResponseSec: null,
        clientResponseCount: 0,
        clientResponseTotalSec: 0,
        maxClientResponseSec: null,
        solutionSec,
        resumed: Boolean(seg.resumed),
        segment: idx + 1,
        segmentsTotal,
      });
    });
  }

  // При наличии полного таймлайна событий (EventsList) пересобираем сессии и
  // сегменты операторов по фактическим служебным событиям: несколько
  // возобновлений = несколько сессий, передача внутри сессии = отдельный сегмент
  // нового оператора, передача в другую линию завершает сессию, отсутствие
  // ответа оператора = решение 0. Если Saby сгруппировал передачу/взятие и явной
  // сессии нашей линии в таймлайне нет — восстанавливаем её по head.lineSteps.
  {
    const overrideIds = new Set();
    const timelineOut = [];
    for (const c of chats.values()) {
      if (!c.sessionTimeline || !Array.isArray(c.sessionTimeline.events) || !c.sessionTimeline.events.length) continue;
      // Чат ещё открыт в последнем срезе (возобновлён/в работе/в очереди) —
      // таймлайн мог устареть, оставляем живые сегменты из снимков.
      if (c.lastOpenSnapTsMs != null && c.lastOpenSnapTsMs === prevCompleteSnapTsMs) continue;
      const buildOpts = {
        c,
        lineFolderNumeric,
        lineIds,
        operatorMetaLower,
        chatsMeta: {},
        solutionFromLineArrival: secondaryLine,
        // Среднее время итерации по сообщениям таймлайна считаем для всех линий
        // (1-я и 2-я ступени), а не только для 2-й: иначе для 1-й линии
        // показывалось время «взятие → последний ответ» (например, 17 мин
        // вместо среднего 3 мин по трём итерациям).
        averageIterations: true,
        lineSteps: c.sessionTimeline?.lineSteps || [],
      };
      let built = buildTimelineSessionEvents({
        ...buildOpts,
        events: c.sessionTimeline.events,
      });
      if (!built.events.length && !built.open) {
        const synthetic = buildSyntheticLineEvents({
          c,
          timeline: c.sessionTimeline,
          lineFolderNumeric,
          lineIds,
          operatorMetaLower,
          operatorOverrides,
          assignedQueueAtMs: secondaryLine ? c.assignedQueueAtMs : null,
        });
        if (synthetic && synthetic.length) {
          built = buildTimelineSessionEvents({ ...buildOpts, events: synthetic });
        }
      }
      if (!built.open && built.events.length) {
        overrideIds.add(String(c.id));
        timelineOut.push(...built.events);
      }
    }
    if (overrideIds.size) {
      const kept = out.filter((e) => !overrideIds.has(String(e.id)));
      out.length = 0;
      out.push(...kept, ...timelineOut);
    }
  }

  // Финальная страховка: в таймингах линии не должно быть сотрудников других
  // линий/подразделений (например, «Ночники», «2ая линия Госсистемы»,
  // «1ая линия Saby TMS»), даже если Saby сгруппировал служебные сообщения так,
  // что передача в другую линию не попала в события явно.
  const hasLineOperators = operatorMetaLower.size > 0;
  const knownLineNamesLower = new Set();
  for (const meta of operatorMetaLower.values()) {
    const nm = String(meta?.name || '').trim().toLowerCase();
    if (nm) knownLineNamesLower.add(nm);
  }
  const isLineOperatorEvent = (e) => {
    if (!hasLineOperators) return true;
    if (e.operatorUnknown) return true;
    const key = e.operatorUuid ? String(e.operatorUuid).toLowerCase() : '';
    if (key && operatorMetaLower.has(key)) return true;
    const nm = String(e.operatorName || '').trim().toLowerCase();
    if (!nm) return false;
    return knownLineNamesLower.has(nm);
  };
  const filtered = out.filter(isLineOperatorEvent);
  filtered.sort((a, b) => (
    String(b.day).localeCompare(String(a.day))
    || String(b.closedAt || b.sessionEndRaw || b.takenAt || b.createdAt || '').localeCompare(String(a.closedAt || a.sessionEndRaw || a.takenAt || a.createdAt || ''))
    || String(a.session || a.segment || 0).localeCompare(String(b.session || b.segment || 0))
    || String(a.operatorSegment || 0).localeCompare(String(b.operatorSegment || 0))
  ));
  return filtered;
}
