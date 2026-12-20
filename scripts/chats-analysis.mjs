/**
 * Анализ истории чатов: возвраты в очередь, передачи между операторами
 * и возобновления ранее закрытых чатов.
 *
 * На вход подаются живые снимки (JSONL data/history/chats/*.jsonl) в
 * хронологическом порядке. Каждый снимок содержит:
 *   queue       — ID чатов, которые сейчас в очереди (не просроченные);
 *   operators   — строки операторов с массивом chats (ID активных чатов)
 *                 и closedChats (реестр завершённых за день);
 *
 * События:
 *   return   — чат был у оператора A и вернулся в очередь (A снят);
 *   retake   — чат из очереди взял оператор B (возможно, тот же A);
 *   transfer — чат перешёл от A к B без видимого шага очереди;
 *   resume   — ранее закрытый чат снова появился в работе/очереди или в
 *              реестре завершённых с новой датой закрытия (возобновление).
 *
 * Неполные снимки (complete=false) пропускаются как точки перехода, чтобы
 * ошибка сети не выглядела как массовое закрытие/возврат чатов.
 */

function tsToMs(ts) {
  const s = String(ts || '').trim();
  if (!s) return NaN;
  let iso = s.includes('T') ? s : s.replace(' ', 'T');
  // Saby отдаёт смещение как "+03" — приводим к "+03:00" для Date.parse.
  iso = iso.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(iso)) iso += '+03:00';
  return Date.parse(iso);
}

// Настоящее возобновление происходит уже после закрытия чата; если отметка
// времени взятия/очереди не позже previousClosedAt — это устаревшее наблюдение
// из того же среза (снимок успел захватить чат до закрытия и реестр после).
function resumeAfterClose(prevClosedAt, at) {
  const closedMs = tsToMs(prevClosedAt);
  const atMs = tsToMs(at);
  if (!Number.isFinite(closedMs) || !Number.isFinite(atMs)) return true;
  return atMs > closedMs;
}

function closedSignature(entry) {
  const closedAt = String(entry?.closedAt || '').trim();
  if (closedAt) return `c:${closedAt}`;
  const takenAt = String(entry?.takenAt || '').trim();
  const lastMessageAt = String(entry?.lastMessageAt || '').trim();
  if (takenAt || lastMessageAt) return `t:${takenAt}|${lastMessageAt}`;
  return '';
}

export function analyzeChatHandoffs(snapshots) {
  const handoffs = [];
  const chats = new Map(); // chatId -> state

  const pushResume = (st, id, data) => {
    handoffs.push({
      kind: 'resume',
      chatId: id,
      from: data.fromUuid || null,
      fromName: data.fromName || null,
      fromDept: data.fromDept || '',
      to: data.toUuid || null,
      toName: data.toName || null,
      toDept: data.toDept || '',
      at: data.at,
      atIso: data.atIso || null,
      day: data.day,
      previousClosedAt: data.previousClosedAt || null,
      closedAt: data.closedAt || null,
    });
  };

  for (const snap of snapshots || []) {
    if (!snap || snap.complete === false) continue;
    const ops = Array.isArray(snap.operators) ? snap.operators : snap.rows;
    if (!Array.isArray(ops) || !Array.isArray(snap.queue)) continue;

    const ts = snap.ts || snap.iso;
    const day = snap.day || String(ts || '').slice(0, 10);

    /* ---------- 0) Реестр завершённых: новые закрытия и возобновления ---------- */
    const closedNow = new Map();
    for (const row of ops) {
      const info = {
        uuid: row.uuid || null,
        name: row.op || row.name || row.uuid || null,
        dept: row.dept || '',
      };
      for (const entry of row.closedChats || []) {
        if (!entry?.id) continue;
        const id = String(entry.id);
        const sig = closedSignature(entry);
        if (!sig) continue;
        const prev = closedNow.get(id);
        const prevSig = prev ? closedSignature(prev.entry) : '';
        // Если один и тот же чат вернулся в реестр нескольких операторов,
        // оставляем запись с более свежей датой закрытия.
        if (!prev || (String(entry.closedAt || '') > String(prev.entry.closedAt || '') && sig !== prevSig)) {
          closedNow.set(id, { entry, info, sig });
        }
      }
    }

    for (const [id, { entry, info, sig }] of closedNow) {
      let st = chats.get(id);
      const closedAt = entry.closedAt || ts;
      if (!st) {
        chats.set(id, {
          state: 'closed',
          owner: null, ownerName: null, ownerDept: null,
          lastOwner: null, lastOwnerName: null, lastOwnerDept: null,
          inQueueSince: null, seenTs: ts,
          closedSig: sig,
          closedAt,
          closerUuid: info.uuid,
          closerName: info.name,
          closerDept: info.dept,
          resumePending: false,
        });
        continue;
      }

      if (st.closedSig === sig) {
        // Та же запись реестра повторяется в следующих срезах.
        st.seenTs = ts;
        continue;
      }

      const hadClosed = Boolean(st.closedSig);
      if (hadClosed && !st.resumePending) {
        // Чат уже был закрыт ранее, а теперь снова пришёл в реестр с новой
        // датой закрытия — возобновление, которое не удалось застать в работе.
        pushResume(st, id, {
          at: closedAt,
          atIso: snap.iso || null,
          day: String(closedAt).slice(0, 10) || day,
          fromUuid: st.closerUuid,
          fromName: st.closerName,
          fromDept: st.closerDept,
          toUuid: info.uuid,
          toName: info.name,
          toDept: info.dept,
          previousClosedAt: st.closedAt || null,
          closedAt,
        });
      }

      st.closedSig = sig;
      st.closedAt = closedAt;
      st.closerUuid = info.uuid || st.closerUuid || null;
      st.closerName = info.name || st.closerName || null;
      st.closerDept = info.dept || st.closerDept || '';
      st.resumePending = false;
      st.state = 'closed';
      st.owner = null;
      st.ownerName = null;
      st.ownerDept = null;
      st.lastOwner = null;
      st.lastOwnerName = null;
      st.lastOwnerDept = null;
      st.inQueueSince = null;
      st.seenTs = ts;
    }

    /* ---------- 1) Очередь ---------- */
    // Если в этом же срезе чат уже есть в реестре завершённых с закрытием не
    // раньше наблюдаемого взятия/очереди — открытое наблюдение устарело
    // (снимок собран в момент закрытия), не считаем это возобновлением.
    const staleOpenInClosedSnapshot = (id, observationAt) => {
      const closed = closedNow.get(id);
      if (!closed) return false;
      const closedMs = tsToMs(closed.entry.closedAt || ts);
      const obsMs = tsToMs(observationAt || ts);
      if (!Number.isFinite(closedMs) || !Number.isFinite(obsMs)) return false;
      return closedMs >= obsMs;
    };
    const queueIds = new Set(snap.queue.map((id) => String(id)));
    const assigned = new Map();
    for (const row of ops) {
      const info = { uuid: row.uuid, name: row.op || row.name || row.uuid, dept: row.dept || '' };
      const detailsById = new Map();
      for (const detail of row.chatDetails || []) {
        if (detail?.id) detailsById.set(String(detail.id), detail);
      }
      const ids = new Set((row.chats || []).map(String));
      for (const id of detailsById.keys()) ids.add(id);
      for (const id of ids) {
        if (assigned.has(id)) continue;
        const detail = detailsById.get(id) || null;
        if (staleOpenInClosedSnapshot(id, detail?.takenAt || ts)) continue;
        assigned.set(id, {
          ...info,
          takenAt: detail?.takenAt || null,
        });
      }
    }
    for (const id of queueIds) {
      if (staleOpenInClosedSnapshot(id, ts)) continue;
      let st = chats.get(id);
      if (!st) {
        chats.set(id, {
          state: 'queue', owner: null, ownerName: null, ownerDept: null,
          lastOwner: null, lastOwnerName: null, lastOwnerDept: null,
          inQueueSince: ts, seenTs: ts,
          closedSig: null, closedAt: null,
          closerUuid: null, closerName: null, closerDept: '',
          resumePending: false,
        });
        continue;
      }
      if (st.state === 'active' && st.owner) {
        handoffs.push({
          kind: 'return',
          chatId: id,
          from: st.owner,
          fromName: st.ownerName || st.owner,
          fromDept: st.ownerDept || '',
          to: null,
          toName: null,
          toDept: '',
          at: ts,
          atIso: snap.iso || null,
          day,
        });
        st.lastOwner = st.owner;
        st.lastOwnerName = st.ownerName;
        st.lastOwnerDept = st.ownerDept;
        st.owner = null;
        st.ownerName = null;
        st.ownerDept = null;
        st.state = 'queue';
        st.inQueueSince = ts;
      } else if (st.state !== 'queue') {
        const hadClosed = Boolean(st.closedSig);
        if (hadClosed && !st.resumePending && resumeAfterClose(st.closedAt, ts)) {
          // Ранее закрытый чат снова вернулся в очередь.
          pushResume(st, id, {
            at: ts,
            atIso: snap.iso || null,
            day,
            fromUuid: st.closerUuid,
            fromName: st.closerName,
            fromDept: st.closerDept,
            toUuid: null,
            toName: null,
            toDept: '',
            previousClosedAt: st.closedAt || null,
            closedAt: null,
          });
          st.resumePending = true;
        }
        // закрытый/неизвестный чат снова в очереди — считаем новым входом
        st.state = 'queue';
        st.owner = null;
        st.ownerName = null;
        st.ownerDept = null;
        st.lastOwner = null;
        st.lastOwnerName = null;
        st.lastOwnerDept = null;
        st.inQueueSince = ts;
      }
      st.seenTs = ts;
      st.queueMisses = 0;
    }

    /* ---------- 2) Назначения операторам ---------- */
    for (const [id, info] of assigned) {
      let st = chats.get(id);
      if (!st) {
        chats.set(id, {
          state: 'active',
          owner: info.uuid, ownerName: info.name, ownerDept: info.dept,
          lastOwner: info.uuid, lastOwnerName: info.name, lastOwnerDept: info.dept,
          inQueueSince: null, seenTs: ts,
          closedSig: null, closedAt: null,
          closerUuid: null, closerName: null, closerDept: '',
          resumePending: false,
        });
        continue;
      }

      if (st.state === 'queue') {
        if (st.lastOwner) {
          const fromMs = tsToMs(st.inQueueSince);
          const actualTakenRaw = info.takenAt ? String(info.takenAt) : '';
          const actualTakenMs = tsToMs(actualTakenRaw);
          const retakeTs = Number.isFinite(actualTakenMs) && Number.isFinite(fromMs) && actualTakenMs >= fromMs
            ? actualTakenRaw
            : ts;
          const retakeMs = tsToMs(retakeTs);
          const waitSecs = Number.isFinite(fromMs) && Number.isFinite(retakeMs)
            ? Math.max(0, Math.round((retakeMs - fromMs) / 1000))
            : null;
          handoffs.push({
            kind: 'retake',
            chatId: id,
            from: st.lastOwner,
            fromName: st.lastOwnerName || st.lastOwner,
            fromDept: st.lastOwnerDept || '',
            to: info.uuid,
            toName: info.name,
            toDept: info.dept,
            at: retakeTs,
            atIso: Number.isFinite(retakeMs) ? new Date(retakeMs).toISOString() : snap.iso || null,
            day: String(retakeTs || '').slice(0, 10) || day,
            waitSecs,
            sameOperator: st.lastOwner === info.uuid,
          });
        }
        if (st.closedSig && !st.resumePending && resumeAfterClose(st.closedAt, info.takenAt || ts)) {
          // Закрытый чат вернулся в работу (возможно, без фиксации шага очереди).
          const resumeAt = info.takenAt || ts;
          pushResume(st, id, {
            at: resumeAt,
            atIso: snap.iso || null,
            day: String(resumeAt).slice(0, 10) || day,
            fromUuid: st.closerUuid,
            fromName: st.closerName,
            fromDept: st.closerDept,
            toUuid: info.uuid,
            toName: info.name,
            toDept: info.dept,
            previousClosedAt: st.closedAt || null,
            closedAt: null,
          });
          st.resumePending = true;
        }
        st.state = 'active';
        st.owner = info.uuid;
        st.ownerName = info.name;
        st.ownerDept = info.dept;
        st.lastOwner = info.uuid;
        st.lastOwnerName = info.name;
        st.lastOwnerDept = info.dept;
        st.inQueueSince = null;
        st.queueMisses = 0;
      } else if (st.state === 'active') {
        if (st.owner && st.owner !== info.uuid) {
          handoffs.push({
            kind: 'transfer',
            chatId: id,
            from: st.owner,
            fromName: st.ownerName || st.owner,
            fromDept: st.ownerDept || '',
            to: info.uuid,
            toName: info.name,
            toDept: info.dept,
            at: ts,
            atIso: snap.iso || null,
            day,
          });
        }
        st.state = 'active';
        st.owner = info.uuid;
        st.ownerName = info.name;
        st.ownerDept = info.dept;
        st.lastOwner = info.uuid;
        st.lastOwnerName = info.name;
        st.lastOwnerDept = info.dept;
        st.inQueueSince = null;
      } else {
        // был закрыт/потерян, но снова у оператора
        if (st.closedSig && !st.resumePending && resumeAfterClose(st.closedAt, info.takenAt || ts)) {
          const resumeAt = info.takenAt || ts;
          pushResume(st, id, {
            at: resumeAt,
            atIso: snap.iso || null,
            day: String(resumeAt).slice(0, 10) || day,
            fromUuid: st.closerUuid,
            fromName: st.closerName,
            fromDept: st.closerDept,
            toUuid: info.uuid,
            toName: info.name,
            toDept: info.dept,
            previousClosedAt: st.closedAt || null,
            closedAt: null,
          });
          st.resumePending = true;
        }
        st.state = 'active';
        st.owner = info.uuid;
        st.ownerName = info.name;
        st.ownerDept = info.dept;
        st.lastOwner = info.uuid;
        st.lastOwnerName = info.name;
        st.lastOwnerDept = info.dept;
        st.inQueueSince = null;
      }
      st.seenTs = ts;
      st.queueMisses = 0;
    }

    /* ---------- 3) Пропавшие из активных списков и очереди ---------- */
    for (const st of chats.values()) {
      if (st.seenTs === ts) continue;
      if (st.state === 'active') {
        st.state = 'closed';
        st.owner = null;
        st.ownerName = null;
        st.ownerDept = null;
        st.lastOwner = null;
        st.lastOwnerName = null;
        st.lastOwnerDept = null;
        st.inQueueSince = null;
      } else if (st.state === 'queue') {
        // Один пропущенный срез (например, чат не попал в очередь из-за
        // неполного ответа API, а уже на следующем срезе он у другого
        // оператора) не сбрасываем состояние очереди — иначе теряется
        // событие retake. Закрываем только после двух пропусков подряд.
        st.queueMisses = (st.queueMisses || 0) + 1;
        if (st.queueMisses >= 2) {
          st.state = 'closed';
          st.lastOwner = null;
          st.lastOwnerName = null;
          st.lastOwnerDept = null;
          st.inQueueSince = null;
          st.queueMisses = 0;
        }
      }
    }
  }

  for (let i = 0; i < handoffs.length; i += 1) {
    handoffs[i].id = `h${i + 1}`;
  }
  return handoffs;
}

/** Свод по операторам за день по событиям handoffs. */
export function summarizeHandoffsByOperator(handoffs, day = null) {
  const map = new Map();
  const ensure = (uuid, name) => {
    const key = uuid || name || '';
    if (!map.has(key)) {
      map.set(key, {
        uuid: uuid || null, name: name || '', returns: 0, transfersOut: 0, transfersIn: 0, retakes: 0, resumes: 0,
      });
    }
    const entry = map.get(key);
    if (!entry.name && name) entry.name = name;
    return entry;
  };
  for (const h of handoffs || []) {
    if (day && h.day !== day) continue;
    if (h.kind === 'return' && h.from) {
      ensure(h.from, h.fromName).returns += 1;
    } else if (h.kind === 'transfer') {
      if (h.from) ensure(h.from, h.fromName).transfersOut += 1;
      if (h.to) ensure(h.to, h.toName).transfersIn += 1;
    } else if (h.kind === 'retake' && h.to) {
      ensure(h.to, h.toName).retakes += 1;
    } else if (h.kind === 'resume') {
      if (h.to) ensure(h.to, h.toName).resumes += 1;
      else if (h.from) ensure(h.from, h.fromName).resumes += 1;
    }
  }
  return map;
}

export { tsToMs };
