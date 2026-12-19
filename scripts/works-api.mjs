/**
 * API раздела «Задачи → Проработки» (dev-middleware в vite.config.js).
 *
 *   GET  /api/works                    — список проработок (новые сверху)
 *   POST /api/works                    — создать проработку проблемного чата
 *   GET  /api/works/<id>               — одна проработка
 *   PUT  /api/works/<id>               — обновить причину/меру/ссылки/файлы
 *   POST /api/works/upload             — загрузить файл (JSON: name, type, size, dataBase64)
 *   GET  /api/works/files/<storedName> — открыть/скачать прикреплённый файл
 *
 * Хранение: data/works/works.json и файлы в data/works/files/ (папка data/ в .gitignore).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './history.mjs';

export const WORKS_DIR = path.join(DATA_DIR, 'works');
export const WORKS_FILES_DIR = path.join(WORKS_DIR, 'files');
export const WORKS_FILE = path.join(WORKS_DIR, 'works.json');
export const MAX_WORK_FILE_BYTES = 15 * 1024 * 1024;

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function cleanText(value, maxLength = 20000) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, maxLength);
}

function normalizeUrl(value) {
  const raw = cleanText(value, 3000);
  if (!raw) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw;
  return `https://${raw}`;
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function newWorkId() {
  return `work-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function cleanLinks(list) {
  const result = [];
  for (const item of Array.isArray(list) ? list : []) {
    const title = cleanText(item?.title, 200);
    const url = normalizeUrl(item?.url);
    if (!title && !url) continue;
    if (!title) throw httpError(400, 'Укажите название ссылки (например, «Звонок»)');
    if (!url) throw httpError(400, `Укажите ссылку для «${title}»`);
    if (!isHttpUrl(url)) throw httpError(400, `Ссылка для «${title}» должна начинаться с http:// или https://`);
    result.push({ id: `link-${result.length + 1}-${crypto.randomBytes(3).toString('hex')}`, title, url });
  }
  return result;
}

function cleanAttachments(list) {
  const result = [];
  for (const item of Array.isArray(list) ? list : []) {
    const url = cleanText(item?.url, 400);
    const m = /^\/api\/works\/files\/([A-Za-z0-9._-]+)$/.exec(url);
    if (!m) continue;
    const storedName = m[1];
    const filePath = path.join(WORKS_FILES_DIR, storedName);
    if (!fs.existsSync(filePath)) continue;
    result.push({
      id: storedName,
      name: cleanText(item?.name, 300) || storedName,
      size: Number(item?.size) || fs.statSync(filePath).size,
      type: cleanText(item?.type, 120) || 'application/octet-stream',
      url,
    });
  }
  return result;
}

function cleanContextLinks(list) {
  const result = [];
  for (const item of Array.isArray(list) ? list : []) {
    const title = cleanText(item?.title, 200) || 'Открыть';
    const url = normalizeUrl(item?.url);
    if (!url || !isHttpUrl(url)) continue;
    if (result.some((link) => link.url === url)) continue;
    result.push({
      id: `ctx-${result.length + 1}-${crypto.randomBytes(2).toString('hex')}`,
      title,
      url,
    });
  }
  return result;
}

function cleanChatInfo(chat) {
  const source = chat && typeof chat === 'object' ? chat : {};
  const chatUrl = normalizeUrl(source.chatUrl);
  return {
    chatId: cleanText(source.chatId, 80) || null,
    chatUuid: cleanText(source.chatUuid || source.uuid, 100) || null,
    chatUrl: chatUrl && isHttpUrl(chatUrl) ? chatUrl : null,
    day: cleanText(source.day, 10) || null,
    client: cleanText(source.client, 300) || null,
    channel: cleanText(source.channel, 200) || null,
    createdAt: cleanText(source.createdAt, 60) || null,
    timingKey: cleanText(source.timingKey, 100) || null,
    segment: source.segment != null && Number.isFinite(Number(source.segment)) ? Number(source.segment) : null,
  };
}

function cleanWorkFields(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.reason !== undefined) {
    const reason = cleanText(body.reason, 20000);
    if (!reason) throw httpError(400, 'Укажите причину');
    out.reason = reason;
  }
  if (!partial || body.measure !== undefined) {
    const measure = cleanText(body.measure, 20000);
    if (!measure) throw httpError(400, 'Укажите меру');
    out.measure = measure;
  }
  if (!partial || body.links !== undefined) out.links = cleanLinks(body.links);
  if (!partial || body.attachments !== undefined) out.attachments = cleanAttachments(body.attachments);
  return out;
}

export function readWorks() {
  try {
    if (!fs.existsSync(WORKS_FILE)) return { schemaVersion: 1, items: [] };
    const data = JSON.parse(fs.readFileSync(WORKS_FILE, 'utf8'));
    if (Array.isArray(data)) return { schemaVersion: 1, items: data };
    if (Array.isArray(data?.items)) return { schemaVersion: Number(data.schemaVersion) || 1, items: data.items };
  } catch { /* повреждённый файл — начинаем с пустого списка */ }
  return { schemaVersion: 1, items: [] };
}

function writeWorks(store) {
  fs.mkdirSync(WORKS_DIR, { recursive: true });
  const tmp = `${WORKS_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, WORKS_FILE);
}

export function listWorks() {
  const items = readWorks().items.slice();
  items.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return items;
}

export function getWork(id) {
  const key = String(id || '').trim();
  if (!key) return null;
  return readWorks().items.find((item) => String(item.id) === key) || null;
}

export function createWork(body) {
  const source = body && typeof body === 'object' ? body : {};
  const indicatorKey = cleanText(source.indicatorKey, 60);
  if (!indicatorKey) throw httpError(400, 'Не указан показатель, по которому создаётся проработка');
  const now = new Date().toISOString();
  const work = {
    id: newWorkId(),
    createdAt: now,
    updatedAt: now,
    indicatorKey,
    indicatorTitle: cleanText(source.indicatorTitle, 200) || indicatorKey,
    indicatorShort: cleanText(source.indicatorShort, 100) || cleanText(source.indicatorTitle, 200) || indicatorKey,
    targetLabel: cleanText(source.targetLabel, 100),
    indicatorValue: cleanText(source.indicatorValue, 100),
    indicatorDetail: cleanText(source.indicatorDetail, 400),
    metricText: cleanText(source.metricText, 500),
    periodLabel: cleanText(source.periodLabel, 200),
    employeeId: source.employeeId != null && String(source.employeeId) !== '' ? cleanText(source.employeeId, 80) : null,
    employeeName: cleanText(source.employeeName, 200),
    groupName: cleanText(source.groupName, 200) || null,
    chat: cleanChatInfo(source.chat),
    contextLinks: cleanContextLinks(source.contextLinks),
    ...cleanWorkFields(source, { partial: false }),
  };
  const store = readWorks();
  store.items.push(work);
  writeWorks(store);
  return work;
}

export function updateWork(id, body) {
  const key = String(id || '').trim();
  const store = readWorks();
  const index = store.items.findIndex((item) => String(item.id) === key);
  if (index < 0) throw httpError(404, 'Проработка не найдена');
  const source = body && typeof body === 'object' ? body : {};
  const patch = cleanWorkFields(source, { partial: true });
  const prev = store.items[index];
  // Если клиент прислал только часть полей (например, только причину/меру) —
  // ссылки и файлы сохраняем прежними; если поле есть в теле — валидируем и
  // заменяем целиком (пустой массив очищает список).
  const next = {
    ...prev,
    ...('reason' in patch ? { reason: patch.reason } : {}),
    ...('measure' in patch ? { measure: patch.measure } : {}),
    links: 'links' in patch ? patch.links : (Array.isArray(prev.links) ? prev.links : []),
    attachments: 'attachments' in patch ? patch.attachments : (Array.isArray(prev.attachments) ? prev.attachments : []),
    updatedAt: new Date().toISOString(),
  };
  store.items[index] = next;
  writeWorks(store);
  return next;
}

export function saveWorkFile({ name, type, size, dataBase64 } = {}) {
  fs.mkdirSync(WORKS_FILES_DIR, { recursive: true });
  const rawName = cleanText(name, 300) || 'file';
  const displayName = rawName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 250) || 'file';
  let base64 = String(dataBase64 || '').trim();
  const comma = base64.indexOf(',');
  if (/^data:/i.test(base64) && comma >= 0) base64 = base64.slice(comma + 1);
  base64 = base64.replace(/\s+/g, '');
  if (!base64) throw httpError(400, 'Пустой файл');
  let buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    throw httpError(400, 'Не удалось декодировать файл');
  }
  if (!buffer.length) throw httpError(400, 'Пустой файл');
  if (buffer.length > MAX_WORK_FILE_BYTES) {
    throw httpError(413, `Файл больше ${Math.round(MAX_WORK_FILE_BYTES / (1024 * 1024))} МБ`);
  }
  const ext = path.extname(displayName).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 12);
  const storedName = `f-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}${ext}`;
  fs.writeFileSync(path.join(WORKS_FILES_DIR, storedName), buffer);
  fs.writeFileSync(
    path.join(WORKS_FILES_DIR, `${storedName}.meta.json`),
    JSON.stringify({ name: displayName, type: cleanText(type, 120) || 'application/octet-stream', size: buffer.length }),
    'utf8',
  );
  return {
    id: storedName,
    name: displayName,
    size: buffer.length,
    type: cleanText(type, 120) || 'application/octet-stream',
    url: `/api/works/files/${storedName}`,
  };
}

function readWorkFile(storedName) {
  const name = String(storedName || '');
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) return null;
  const filePath = path.join(WORKS_FILES_DIR, name);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(WORKS_FILES_DIR, `${name}.meta.json`), 'utf8'));
  } catch { /* без метаданных отдаём как есть */ }
  return {
    buffer: fs.readFileSync(filePath),
    name: cleanText(meta?.name, 300) || name,
    type: cleanText(meta?.type, 120) || 'application/octet-stream',
  };
}

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(httpError(413, 'Слишком большой запрос'));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const raw = await readBody(req, maxBytes);
  try {
    return JSON.parse(raw || '{}');
  } catch {
    throw httpError(400, 'Некорректный JSON в теле запроса');
  }
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

export function registerWorksApi(server) {
  server.middlewares.use('/api/works', (req, res) => {
    (async () => {
      const url = new URL(req.url || '/', 'http://localhost');
      let action = url.pathname.replace(/^\/+/, '');
      try { action = decodeURIComponent(action); } catch { /* оставляем как есть */ }

      if (action === '' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, works: listWorks(), file: 'data/works/works.json' });
        return;
      }

      if (action === '' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const work = createWork(body);
        sendJson(res, 200, { ok: true, work });
        return;
      }

      if (action === 'upload' && req.method === 'POST') {
        // base64 крупного файла больше обычного JSON-лимита
        const body = await readJsonBody(req, Math.ceil(MAX_WORK_FILE_BYTES * 1.4) + 1024 * 1024);
        const file = saveWorkFile(body);
        sendJson(res, 200, { ok: true, file });
        return;
      }

      if (action.startsWith('files/') && (req.method === 'GET' || req.method === 'HEAD')) {
        const storedName = action.slice('files/'.length);
        const file = readWorkFile(storedName);
        if (!file) {
          sendJson(res, 404, { ok: false, error: 'Файл не найден' });
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', file.type || 'application/octet-stream');
        res.setHeader('Content-Length', file.buffer.length);
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (req.method === 'HEAD') res.end();
        else res.end(file.buffer);
        return;
      }

      if (action && (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'POST')) {
        const body = await readJsonBody(req);
        const work = updateWork(action, body);
        sendJson(res, 200, { ok: true, work });
        return;
      }

      if (action && req.method === 'GET') {
        const work = getWork(action);
        if (!work) {
          sendJson(res, 404, { ok: false, error: 'Проработка не найдена' });
          return;
        }
        sendJson(res, 200, { ok: true, work });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Неизвестный метод API проработок' });
    })().catch((err) => {
      sendJson(res, err?.statusCode || 500, { ok: false, error: String(err?.message || err).slice(0, 500) });
    });
  });
}
