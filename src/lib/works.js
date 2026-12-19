/**
 * Общие помощники раздела «Задачи → Проработки»: подписи показателей МПСП,
 * загрузка файлов на dev-API /api/works/upload, нормализация ссылок.
 */

export const WORK_INDICATOR_TITLES = {
  solution: 'Решение',
  iteration: 'Итерации',
  reaction: 'Реакции',
  resumed: 'Возобновлённые',
  iterations: 'Количество итераций',
  escalation: 'Эскалация 2л',
  fg: 'FG',
  csat: 'Оценка',
};

export const WORK_INDICATOR_FULL_TITLES = {
  solution: 'Время решения',
  iteration: 'Время итерации',
  reaction: 'Время реакции',
  resumed: 'Возобновлённые чаты',
  iterations: 'Количество итераций',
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
