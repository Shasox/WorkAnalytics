/**
 * Общие помощники раздела «Задачи → Проработки»: подписи показателей МПСП,
 * загрузка файлов на dev-API /api/works/upload, нормализация ссылок.
 */

export const WORK_INDICATOR_TITLES = {
  solution: 'Решение',
  iteration: 'Итерации',
  reaction: 'Реакции',
  resumed: 'Возобновлённые',
  iterations: 'Сообщений',
  escalation: 'Эскалация 2л',
  fg: 'FG',
  csat: 'Оценка',
};

export const WORK_INDICATOR_FULL_TITLES = {
  solution: 'Время решения',
  iteration: 'Время итерации',
  reaction: 'Время реакции',
  resumed: 'Возобновлённые чаты',
  iterations: 'Количество сообщений',
  escalation: 'Эскалация на 2л',
  fg: 'Оценка качества FG',
  csat: 'Оценка клиента CSAT',
};

export const WORK_CHAT_INDICATOR_KEYS = [
  'solution', 'iteration', 'reaction', 'resumed', 'iterations', 'escalation',
];

export const WORK_INDICATOR_ORDER = [
  'solution', 'iteration', 'reaction', 'resumed', 'iterations', 'escalation', 'fg', 'csat',
];

export function workIndicatorShort(key, fallback = '') {
  return WORK_INDICATOR_TITLES[key] || fallback || key || '—';
}

export function workIndicatorTitle(key, fallback = '') {
  return WORK_INDICATOR_FULL_TITLES[key] || fallback || WORK_INDICATOR_TITLES[key] || key || '—';
}

export function fmtWorkFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${Math.round(n)} Б`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} КБ`;
  return `${(n / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
}

export function normalizeWorkLinkUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw;
  return `https://${raw}`;
}

export function isWorkHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Загружает файл в data/works/files через dev-API (JSON с base64). */
export async function uploadWorkFile(file, { maxBytes = 15 * 1024 * 1024 } = {}) {
  if (!file) throw new Error('Файл не выбран');
  if (Number(file.size) > maxBytes) {
    throw new Error(`Файл больше ${Math.round(maxBytes / (1024 * 1024))} МБ`);
  }
  const dataBase64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
    reader.readAsDataURL(file);
  });
  const res = await fetch('/api/works/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: file.name,
      type: file.type || 'application/octet-stream',
      size: file.size,
      dataBase64,
    }),
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  if (!res.ok || !json?.ok || !json?.file) {
    throw new Error(json?.error || `Не удалось загрузить файл (HTTP ${res.status})`);
  }
  return json.file;
}

/**
 * Сохранение проработки: если по чату/аудиту/CSAT она уже есть — обновляем
 * существующую запись (PUT), а не создаём дубликат (POST).
 */
export async function saveWorkDraft({ existingWork = null, payload = {}, draft }) {
  const existingId = existingWork?.id ? String(existingWork.id) : '';
  const body = existingId
    ? {
        reason: draft.reason,
        measure: draft.measure,
        links: draft.links,
        attachments: draft.attachments,
      }
    : {
        ...payload,
        reason: draft.reason,
        measure: draft.measure,
        links: draft.links,
        attachments: draft.attachments,
      };
  const res = await fetch(existingId ? `/api/works/${encodeURIComponent(existingId)}` : '/api/works', {
    method: existingId ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  if (!res.ok || !json?.ok || !json?.work) {
    throw new Error(json?.error || `Не удалось сохранить проработку (HTTP ${res.status})`);
  }
  return json.work;
}

const WORK_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function workUuid(value) {
  const m = WORK_UUID_RE.exec(String(value || ''));
  return m ? m[0].toLowerCase() : '';
}

function workUrlKey(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return `${url.origin.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return raw.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
  }
}

function workTargetUrls(work) {
  const urls = new Set();
  const add = (value) => {
    const key = workUrlKey(value);
    if (key) urls.add(key);
  };
  add(work?.chat?.chatUrl);
  for (const link of Array.isArray(work?.contextLinks) ? work.contextLinks : []) add(link?.url);
  return urls;
}

function workChatIdentity(work) {
  const chat = work?.chat || {};
  return {
    uuids: [workUuid(chat.chatUuid), workUuid(chat.chatUrl)].filter(Boolean),
    urls: [workUrlKey(chat.chatUrl)].filter(Boolean),
    chatId: chat.chatId != null ? String(chat.chatId) : '',
  };
}

/**
 * Есть ли уже проработка по этому чату (в любом показателе/реестре).
 * Если проработок несколько, сначала возвращается запись текущего показателя
 * (preferredIndicatorKey), иначе — самая свежая из найденных (works отсортирован
 * по updatedAt). Так чат, проработанный в «Решении», находится и в «Сообщениях».
 */
export function findExistingWorkForChat(works, chat, preferredIndicatorKey = '') {
  if (!Array.isArray(works) || !chat) return null;
  const targetUuids = [
    workUuid(chat.uuid),
    workUuid(chat.chatUuid),
    workUuid(chat.url),
    workUuid(chat.chatUrl),
  ].filter(Boolean);
  const targetUrls = [workUrlKey(chat.url), workUrlKey(chat.chatUrl)].filter(Boolean);
  const targetChatId = chat.chatId != null ? String(chat.chatId) : '';
  const matches = works.filter((work) => {
    const identity = workChatIdentity(work);
    if (targetUuids.length && identity.uuids.some((uuid) => targetUuids.includes(uuid))) return true;
    if (targetChatId && identity.chatId && targetChatId === identity.chatId) return true;
    if (targetUrls.length) {
      const urls = new Set([...identity.urls, ...workTargetUrls(work)]);
      if (targetUrls.some((url) => urls.has(url))) return true;
    }
    // UUID чата может быть только в contextLinks (например, оценка CSAT/аудит).
    if (targetUuids.length) {
      const linkedUuids = [...workTargetUrls(work)].map(workUuid).filter(Boolean);
      if (linkedUuids.some((uuid) => targetUuids.includes(uuid))) return true;
    }
    return false;
  });
  if (!matches.length) return null;
  const preferred = preferredIndicatorKey != null ? String(preferredIndicatorKey) : '';
  if (preferred) {
    const own = matches.find((work) => String(work?.indicatorKey || '') === preferred);
    if (own) return own;
  }
  return matches[0];
}

/** Есть ли уже проработка по этому аудиту FG. */
export function findExistingWorkForAudit(works, audit, meta = {}) {
  if (!Array.isArray(works) || !audit) return null;
  const targetUrls = new Set([
    workUrlKey(audit.auditUrl),
    workUrlKey(audit.chatUrl),
    workUrlKey(audit.recordingUrl),
    workUrlKey(audit.requestUrl),
  ].filter(Boolean));
  const sameEmployee = (work) => (
    meta.employeeId == null
    || String(work?.employeeId ?? '') === String(meta.employeeId)
  );
  const samePeriod = (work) => (
    !meta.periodLabel || !work?.periodLabel || work.periodLabel === meta.periodLabel
  );
  return works.find((work) => {
    if (targetUrls.size) {
      const urls = workTargetUrls(work);
      if ([...targetUrls].some((url) => urls.has(url))) return true;
    }
    if (work?.indicatorKey !== 'fg' || !sameEmployee(work) || !samePeriod(work)) return false;
    if (audit.docNumber && String(work.metricText || '').includes(`№ ${audit.docNumber}`)) return true;
    return false;
  }) || null;
}

/** Есть ли уже проработка по этой низкой оценке CSAT (включая чат оценки). */
export function findExistingWorkForCsatRating(works, item, meta = {}) {
  if (!Array.isArray(works) || !item) return null;
  const chats = Array.isArray(item.chats) ? item.chats : [];
  const targetUrls = new Set(chats.map((chat) => workUrlKey(chat?.url)).filter(Boolean));
  const sameEmployee = (work) => (
    meta.employeeId == null
    || String(work?.employeeId ?? '') === String(meta.employeeId)
  );
  const samePeriod = (work) => (
    !meta.periodLabel || !work?.periodLabel || work.periodLabel === meta.periodLabel
  );
  return works.find((work) => {
    if (targetUrls.size) {
      const urls = workTargetUrls(work);
      if ([...targetUrls].some((url) => urls.has(url))) return true;
    }
    if (work?.indicatorKey !== 'csat' || !sameEmployee(work) || !samePeriod(work)) return false;
    const metric = String(work.metricText || '');
    if (!metric.includes(`Оценка клиента «${item.rating}»`)) return false;
    if (item.date && work.chat?.day && work.chat.day !== item.date) return false;
    return true;
  }) || null;
}

/** Есть ли уже проработка по подтверждённому негативу CSAT. */
export function findExistingWorkForCsatNegative(works, meta = {}) {
  if (!Array.isArray(works)) return null;
  return works.find((work) => {
    if (work?.indicatorKey !== 'csat') return false;
    if (meta.employeeId != null && String(work?.employeeId ?? '') !== String(meta.employeeId)) return false;
    if (meta.periodLabel && work?.periodLabel && work.periodLabel !== meta.periodLabel) return false;
    return String(work.metricText || '').includes('Подтверждённый негатив');
  }) || null;
}
