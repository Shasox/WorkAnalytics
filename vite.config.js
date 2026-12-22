import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { registerTasksApi } from './scripts/tasks-api.mjs';
import { registerWorksApi } from './scripts/works-api.mjs';
import { registerEscalationApi } from './scripts/escalation-api.mjs';
import { registerTelephonyApi } from './scripts/telephony-api.mjs';
import { loadChatLiveSlice } from './scripts/chats-live.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.join(ROOT, 'data', 'saby-sync-state.json');
const CHATS_STATE_FILE = path.join(ROOT, 'data', 'chats-sync-state.json');
const SESSION_FILE = path.join(ROOT, 'data', 'saby-session.json');
const API_LOG_FILE = path.join(ROOT, 'data', 'api-logs.jsonl');
const REPORTS_DIR = path.join(ROOT, 'data', 'reports');
// Опрос чатов раз в 15 секунд, чтобы цифры в борде совпадали с Saby в моменте.
// Полная пересборка датасета в фоне не выполняется — только дозапись среза в историю.
const CHATS_INTERVAL_MS = 15 * 1000;
const CHATS_INITIAL_DELAY_MS = 4000;
// Фоновый сбор чатов включён: первый срез через 4 секунды после старта dev-сервера,
// далее с интервалом CHATS_INTERVAL_MS. Чтобы остановить, поставить false и перезапустить dev-сервер.
const CHATS_BACKGROUND_ENABLED = true;
// Автоматическая выгрузка отсутствий/реестра/графика из Saby включена: при старте
// dev-сервера проверяем последний успешный запуск и запускаем синхронизацию, если прошло
// больше SABY_AUTO_INTERVAL_MS; далее каждые 6 часов.
const SABY_AUTO_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SABY_AUTO_INITIAL_DELAY_MS = 5000;
const SABY_BACKGROUND_ENABLED = true;

const SABY_JOB = globalThis.__workpulseSabyJob || (globalThis.__workpulseSabyJob = {
  running: false,
  startedAt: null,
  finishedAt: null,
  progress: null,
  log: [],
  exitCode: null,
  error: null,
  nextRunAt: null,
  lastTrigger: null,
  timer: null,
  scheduleGeneration: 0,
});

// Состояние фонового сбора чатов держим на globalThis, чтобы таймер не
// дублировался при перезапуске dev-сервера из-за правки vite.config.js.
const CHATS_JOB = globalThis.__workpulseChatsJob || (globalThis.__workpulseChatsJob = {
  running: false,
  startedAt: null,
  finishedAt: null,
  progress: null,
  log: [],
  exitCode: null,
  error: null,
  nextRunAt: null,
  lastTrigger: null,
  timer: null,
});

function readChatsPersistedState() {
  try {
    return JSON.parse(fs.readFileSync(CHATS_STATE_FILE, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function buildChatsStatus() {
  return {
    running: CHATS_JOB.running,
    startedAt: CHATS_JOB.startedAt,
    finishedAt: CHATS_JOB.finishedAt,
    progress: CHATS_JOB.progress,
    exitCode: CHATS_JOB.exitCode,
    error: CHATS_JOB.error,
    log: CHATS_JOB.log,
    nextRunAt: CHATS_BACKGROUND_ENABLED ? CHATS_JOB.nextRunAt : null,
    lastTrigger: CHATS_JOB.lastTrigger,
    intervalMs: CHATS_INTERVAL_MS,
    backgroundEnabled: CHATS_BACKGROUND_ENABLED,
    state: readChatsPersistedState(),
    hasSession: fs.existsSync(SESSION_FILE) || Boolean(process.env.SABY_COOKIES),
  };
}

function startChatsSync(trigger = 'manual') {
  if (!CHATS_BACKGROUND_ENABLED) return false;
  if (CHATS_JOB.running) return false;
  CHATS_JOB.running = true;
  CHATS_JOB.startedAt = new Date().toISOString();
  CHATS_JOB.finishedAt = null;
  CHATS_JOB.exitCode = null;
  CHATS_JOB.error = null;
  CHATS_JOB.lastTrigger = trigger;
  CHATS_JOB.log = [];
  CHATS_JOB.progress = { step: 'Запуск сбора чатов…', done: 0, total: 5 };

  let child;
  try {
    child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'chats-sync.mjs')], {
      cwd: ROOT,
      env: { ...process.env, NO_COLOR: '1' },
      windowsHide: true,
    });
  } catch (err) {
    CHATS_JOB.running = false;
    CHATS_JOB.error = err.message;
    CHATS_JOB.log.push(String(err.message).slice(0, 400));
    return false;
  }

  let buffer = '';
  const handleLine = (rawLine) => {
    const line = String(rawLine || '').replace(/\r$/, '');
    if (!line.trim()) return;
    if (line.startsWith('PROGRESS ')) {
      try {
        CHATS_JOB.progress = JSON.parse(line.slice('PROGRESS '.length));
      } catch {
        // некорректная строка прогресса — игнорируем
      }
      return;
    }
    CHATS_JOB.log.push(line.replace(/^\[chats\]\s?/, '').slice(0, 400));
    if (CHATS_JOB.log.length > 40) CHATS_JOB.log.shift();
  };

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      handleLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf('\n');
    }
  });
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) handleLine(line);
  });
  child.on('error', (err) => {
    CHATS_JOB.running = false;
    CHATS_JOB.error = err.message;
    CHATS_JOB.log.push(String(err.message).slice(0, 400));
  });
  child.on('close', (code) => {
    if (buffer.trim()) handleLine(buffer);
    CHATS_JOB.running = false;
    CHATS_JOB.exitCode = code;
    CHATS_JOB.finishedAt = new Date().toISOString();
    if (!CHATS_JOB.error && code !== 0 && code !== null) {
      const state = readChatsPersistedState();
      CHATS_JOB.error = state?.errors?.[0] || 'Сбор чатов завершился с ошибкой';
    }
    logChatsJobOutcome();
  });
  return true;
}

function scheduleChatsSync(server) {
  if (CHATS_JOB.timer) {
    clearTimeout(CHATS_JOB.timer);
    CHATS_JOB.timer = null;
  }
  // Поколение планировщика: при перезапуске dev-сервера (правка vite.config.js)
  // обработчик close старого сервера не должен сбрасывать таймер нового.
  const generation = (CHATS_JOB.scheduleGeneration || 0) + 1;
  CHATS_JOB.scheduleGeneration = generation;
  if (!CHATS_BACKGROUND_ENABLED) {
    CHATS_JOB.nextRunAt = null;
    return;
  }
  const tick = (delay, isFirst) => {
    if (CHATS_JOB.scheduleGeneration !== generation) return;
    CHATS_JOB.nextRunAt = new Date(Date.now() + delay).toISOString();
    CHATS_JOB.timer = setTimeout(() => {
      if (CHATS_JOB.scheduleGeneration !== generation) return;
      CHATS_JOB.timer = null;
      if (!CHATS_JOB.running) startChatsSync(isFirst ? 'startup' : 'schedule');
      tick(CHATS_INTERVAL_MS, false);
    }, delay);
    if (typeof CHATS_JOB.timer.unref === 'function') CHATS_JOB.timer.unref();
  };
  tick(CHATS_INITIAL_DELAY_MS, true);
  const stop = () => {
    if (CHATS_JOB.scheduleGeneration !== generation) return;
    CHATS_JOB.scheduleGeneration += 1;
    CHATS_JOB.nextRunAt = null;
    if (CHATS_JOB.timer) {
      clearTimeout(CHATS_JOB.timer);
      CHATS_JOB.timer = null;
    }
  };
  if (server?.httpServer?.once) server.httpServer.once('close', stop);
}

function readPersistedState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function pushLog(line) {
  const text = String(line || '').trim();
  if (!text) return;
  SABY_JOB.log.push(text.slice(0, 400));
  if (SABY_JOB.log.length > 40) SABY_JOB.log.shift();
}

function buildSabyStatus() {
  return {
    running: SABY_JOB.running,
    startedAt: SABY_JOB.startedAt,
    finishedAt: SABY_JOB.finishedAt,
    progress: SABY_JOB.progress,
    exitCode: SABY_JOB.exitCode,
    error: SABY_JOB.error,
    log: SABY_JOB.log,
    nextRunAt: SABY_BACKGROUND_ENABLED ? SABY_JOB.nextRunAt : null,
    lastTrigger: SABY_JOB.lastTrigger,
    intervalMs: SABY_AUTO_INTERVAL_MS,
    backgroundEnabled: SABY_BACKGROUND_ENABLED,
    hasSession: fs.existsSync(SESSION_FILE) || Boolean(process.env.SABY_COOKIES),
    state: readPersistedState(),
  };
}

function scheduleSabySync(server) {
  if (SABY_JOB.timer) {
    clearTimeout(SABY_JOB.timer);
    SABY_JOB.timer = null;
  }
  const generation = SABY_JOB.scheduleGeneration + 1;
  SABY_JOB.scheduleGeneration = generation;
  if (!SABY_BACKGROUND_ENABLED) {
    SABY_JOB.nextRunAt = null;
    return;
  }
  const persisted = readPersistedState();
  const lastFinishedMs = Date.parse(persisted?.finishedAt || '') || 0;
  const initialDelay = lastFinishedMs && Date.now() - lastFinishedMs < SABY_AUTO_INTERVAL_MS
    ? Math.max(1000, SABY_AUTO_INTERVAL_MS - (Date.now() - lastFinishedMs))
    : SABY_AUTO_INITIAL_DELAY_MS;
  const tick = (delay) => {
    if (SABY_JOB.scheduleGeneration !== generation) return;
    SABY_JOB.nextRunAt = new Date(Date.now() + delay).toISOString();
    SABY_JOB.timer = setTimeout(() => {
      if (SABY_JOB.scheduleGeneration !== generation) return;
      SABY_JOB.timer = null;
      if (!SABY_JOB.running) {
        const latest = readPersistedState();
        const latestFinishedMs = Date.parse(latest?.finishedAt || '') || 0;
        if (!latestFinishedMs || Date.now() - latestFinishedMs >= SABY_AUTO_INTERVAL_MS - 5 * 60 * 1000) {
          startSabySync('schedule');
        }
      }
      tick(SABY_AUTO_INTERVAL_MS);
    }, delay);
    if (typeof SABY_JOB.timer.unref === 'function') SABY_JOB.timer.unref();
  };
  tick(initialDelay);
  const stop = () => {
    if (SABY_JOB.scheduleGeneration !== generation) return;
    SABY_JOB.scheduleGeneration += 1;
    SABY_JOB.nextRunAt = null;
    if (SABY_JOB.timer) {
      clearTimeout(SABY_JOB.timer);
      SABY_JOB.timer = null;
    }
  };
  if (server?.httpServer?.once) server.httpServer.once('close', stop);
}

function startSabySync(trigger = 'manual') {
  if (SABY_JOB.running) return false;
  SABY_JOB.running = true;
  SABY_JOB.startedAt = new Date().toISOString();
  SABY_JOB.finishedAt = null;
  SABY_JOB.exitCode = null;
  SABY_JOB.error = null;
  SABY_JOB.lastTrigger = trigger;
  SABY_JOB.log = [];
  SABY_JOB.progress = { step: 'Запуск синхронизации с Saby…', done: 0, total: 0 };

  let child;
  try {
    child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'saby-sync.mjs')], {
      cwd: ROOT,
      env: { ...process.env, NO_COLOR: '1' },
    });
  } catch (err) {
    SABY_JOB.running = false;
    SABY_JOB.error = err.message;
    pushLog(err.message);
    return false;
  }

  let buffer = '';
  const handleLine = (rawLine) => {
    const line = String(rawLine || '').replace(/\r$/, '');
    if (!line.trim()) return;
    if (line.startsWith('PROGRESS ')) {
      try {
        SABY_JOB.progress = JSON.parse(line.slice('PROGRESS '.length));
      } catch {
        // некорректная строка прогресса — игнорируем
      }
      return;
    }
    pushLog(line.replace(/^\[saby\]\s?/, ''));
  };

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      handleLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf('\n');
    }
  });
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) handleLine(line);
  });
  child.on('error', (err) => {
    SABY_JOB.running = false;
    SABY_JOB.error = err.message;
    pushLog(`Не удалось запустить синхронизацию: ${err.message}`);
  });
  child.on('close', (code) => {
    if (buffer.trim()) handleLine(buffer);
    SABY_JOB.running = false;
    SABY_JOB.exitCode = code;
    SABY_JOB.finishedAt = new Date().toISOString();
    if (!SABY_JOB.error && code !== 0) {
      SABY_JOB.error = 'Синхронизация завершилась с ошибкой';
    }
    logSabyJobOutcome();
  });
  return true;
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function lanIpv4() {
  try {
    const nets = os.networkInterfaces();
    for (const list of Object.values(nets)) {
      for (const n of list || []) {
        if (n && n.family === 'IPv4' && !n.internal) return n.address;
      }
    }
  } catch { /* ignore */ }
  return null;
}

/** Базовый URL для ссылки на отчёт, доступной другим устройствам в сети. */
function shareBaseUrl(req) {
  const hostHeader = String(req?.headers?.host || 'localhost:5173').trim() || 'localhost:5173';
  const port = (hostHeader.match(/:(\d+)$/) || [])[1] || '5173';
  const isLocalHost = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(hostHeader);
  if (!isLocalHost) return `http://${hostHeader}`;
  const ip = lanIpv4();
  if (ip) return `http://${ip}:${port}`;
  return `http://${hostHeader}`;
}

function readRequestBody(req, maxBytes = 40 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Файл слишком большой (максимум 25 МБ)'));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function runSyncDataOnce() {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'sync-data.mjs')], { cwd: ROOT });
    } catch (e) {
      resolve({ code: 500, log: String(e?.message || e) });
      return;
    }
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk) => { err += chunk.toString(); });
    child.on('error', (e) => resolve({ code: 500, log: String(e?.message || e) }));
    child.on('close', (code) => resolve({ code: code ?? 500, log: `${out}${err}`.trim() }));
  });
}

async function loadScriptModule(name) {
  return import(pathToFileURL(path.join(ROOT, 'scripts', name)).href);
}

/* ---------------- Логи API-запросов по обновлению данных ---------------- */

const API_LOG_LIMIT = 2000;

function appendApiLog(entry) {
  try {
    fs.mkdirSync(path.dirname(API_LOG_FILE), { recursive: true });
    fs.appendFileSync(API_LOG_FILE, `${JSON.stringify(entry)}\n`, 'utf8');
    // Не даём файлу расти бесконечно: при превышении лимита оставляем последние записи.
    const lines = fs.readFileSync(API_LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
    if (lines.length > API_LOG_LIMIT + 200) {
      fs.writeFileSync(API_LOG_FILE, `${lines.slice(-API_LOG_LIMIT).join('\n')}\n`, 'utf8');
    }
  } catch {
    // ошибки записи лога не должны ломать API
  }
}

function readApiLogs(limit = 500) {
  try {
    const lines = fs.readFileSync(API_LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-limit).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean).reverse();
  } catch {
    return [];
  }
}

function logJobResult({ source, path: apiPath, status, message }) {
  appendApiLog({
    ts: new Date().toISOString(),
    source,
    method: 'JOB',
    path: apiPath,
    status,
    ok: status < 400,
    durationMs: null,
    message: message || '',
  });
}

/**
 * Пишем в лог все POST-запросы к /api (обновление данных) и любые
 * неуспешные (>= 400) запросы. Успешные GET статусов не засоряют лог.
 */
function apiLogMiddleware() {
  return (req, res, next) => {
    const started = Date.now();
    let body = '';
    const originalEnd = res.end.bind(res);
    res.end = (...args) => {
      try {
        const chunk = args[0];
        if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      } catch {
        // ignore
      }
      return originalEnd(...args);
    };
    const finish = () => {
      try {
        const status = res.statusCode || 0;
        const method = String(req.method || 'GET').toUpperCase();
        const url = new URL(req.url || '/', 'http://localhost');
        const fullPath = `${req.originalUrl || `/api${url.pathname}`}`.split('?')[0];
        if (fullPath === '/api/logs') return;
        const isWrite = method !== 'GET' && method !== 'HEAD';
        if (!isWrite && status < 400) return;
        let message = '';
        try {
          const parsed = JSON.parse(body || '{}');
          if (parsed.error) message = String(parsed.error);
          else if (parsed.log) message = String(parsed.log).replace(/\s+/g, ' ').trim().slice(0, 240);
          else if (parsed.ok) message = parsed.started ? 'Запущено' : 'Успешно';
        } catch {
          message = body.replace(/\s+/g, ' ').trim().slice(0, 240);
        }
        appendApiLog({
          ts: new Date().toISOString(),
          source: 'api',
          method,
          path: fullPath,
          status,
          ok: status < 400,
          durationMs: Date.now() - started,
          message,
        });
      } catch {
        // ignore
      }
    };
    res.on('finish', finish);
    next();
  };
}

/** Регистрирует фоновые задания в общем логе с реальным итогом выполнения. */
function logSabyJobOutcome() {
  const state = readPersistedState();
  const ok = Boolean(state?.ok);
  const partial = Boolean(state?.partial);
  const status = ok ? 200 : partial ? 206 : 500;
  let message = '';
  if (ok) message = `Синхронизация Saby завершена: периодов ${state?.successes || 0}`;
  else if (partial) message = `Синхронизация Saby завершена частично: ${state?.errors?.[0] || 'часть периодов недоступна'}`;
  else message = `Синхронизация Saby: ${state?.errors?.[0] || SABY_JOB.error || SABY_JOB.log.at(-1) || 'ошибка'}`;
  logJobResult({ source: 'job', path: '/api/saby/refresh', status, message });
}

function logChatsJobOutcome() {
  const state = readChatsPersistedState();
  const ok = Boolean(state?.ok);
  const partial = Boolean(state?.partial);
  const status = ok ? 200 : partial ? 206 : 500;
  let message = '';
  if (ok) message = `Сбор чатов завершён: операторов ${state?.rows || 0}, очередь ${state?.queue || 0}`;
  else if (partial) message = `Сбор чатов завершён частично: ${state?.errors?.[0] || 'часть данных недоступна'}`;
  else message = `Сбор чатов: ${state?.errors?.[0] || CHATS_JOB.error || CHATS_JOB.log.at(-1) || 'ошибка'}`;
  logJobResult({ source: 'job', path: '/api/chats/refresh', status, message });
}

/**
 * Мини-API для синхронизации данных в dev-режиме:
 *   POST /api/sync           — пересборка датасета из локальных источников и истории
 *   POST /api/saby/refresh   — фоновая синхронизация с Saby (живые запросы WasabyTimetable)
 *   GET  /api/saby/status    — статус/прогресс фоновой синхронизации
 *   POST /api/chats/refresh  — внеочередной сбор среза чатов и операторов
 *   GET  /api/chats/status   — статус фонового сбора чатов (интервал CHATS_INTERVAL_MS, сейчас 1 минута)
 */
function dataApiPlugin() {
  return {
    name: 'work-analytics-data-api',
    configureServer(server) {
      // Публичные ссылки на сформированные отчёты (/reports/<token>)
      server.middlewares.use('/reports', (req, res) => {
        try {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.statusCode = 405;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Метод не поддерживается');
            return;
          }
          const url = new URL(req.url || '/', 'http://localhost');
          const m = /^\/([a-f0-9]{16,64})(\.sabydoc|\/download)?$/i.exec(url.pathname);
          if (!m) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end('<!doctype html><meta charset="utf-8"><h2>Ссылка на отчёт не найдена</h2>');
            return;
          }
          const token = m[1];
          const suffix = m[2] || '';
          const isSabydoc = suffix === '.sabydoc';
          const isDownload = suffix === '/download';
          const file = path.join(REPORTS_DIR, `${token}.${isSabydoc ? 'sabydoc' : 'html'}`);
          if (!fs.existsSync(file)) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end('<!doctype html><meta charset="utf-8"><h2>Отчёт не найден (возможно, был удалён)</h2>');
            return;
          }
          let downloadName = `report_${token}.${isSabydoc ? 'sabydoc' : 'html'}`;
          try {
            const meta = JSON.parse(fs.readFileSync(path.join(REPORTS_DIR, `${token}.json`), 'utf8'));
            if (meta?.filename) {
              downloadName = isSabydoc ? meta.filename : (meta.htmlFilename || meta.filename.replace(/\.sabydoc$/i, '.html'));
            }
          } catch { /* ignore */ }
          const data = fs.readFileSync(file);
          res.statusCode = 200;
          res.setHeader('Content-Type', isSabydoc ? 'application/octet-stream' : 'text/html; charset=utf-8');
          res.setHeader('Content-Length', data.length);
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Robots-Tag', 'noindex, nofollow');
          if (isDownload || isSabydoc) {
            res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
          }
          if (req.method === 'HEAD') res.end();
          else res.end(data);
        } catch (e) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end(`Ошибка выдачи отчёта: ${String(e?.message || e)}`);
        }
      });

      // Логи запросов по обновлению данных (POST) и любых ошибок API
      server.middlewares.use('/api', apiLogMiddleware());

      server.middlewares.use('/api/logs', (req, res) => {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
          return;
        }
        const url = new URL(req.url || '/', 'http://localhost');
        const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit')) || 500));
        sendJson(res, 200, { ok: true, entries: readApiLogs(limit), file: 'data/api-logs.jsonl' });
      });

      server.middlewares.use('/api/upload-logs', (req, res) => {
        (async () => {
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
            return;
          }
          const url = new URL(req.url || '/', 'http://localhost');
          const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit')) || 500));
          const mod = await loadScriptModule('upload-history.mjs');
          sendJson(res, 200, { ok: true, entries: mod.readUploadLogs(limit), file: 'data/upload-logs.jsonl' });
        })().catch((e) => sendJson(res, 500, { ok: false, error: String(e?.message || e) }));
      });

      server.middlewares.use('/api/chat-logs', (req, res) => {
        (async () => {
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
            return;
          }
          const url = new URL(req.url || '/', 'http://localhost');
          const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit')) || 500));
          const mod = await loadScriptModule('chat-logs.mjs');
          sendJson(res, 200, { ok: true, entries: mod.readChatLogs(limit), file: 'data/chat-logs.jsonl' });
        })().catch((e) => sendJson(res, 500, { ok: false, error: String(e?.message || e) }));
      });

      // «Сбор срезов»: загрузка исторических данных (XML/XLS/XLSX) и выгрузка отчётов
      server.middlewares.use('/api/collect', (req, res) => {
        (async () => {
          const url = new URL(req.url || '/', 'http://localhost');
          const action = url.pathname.replace(/^\/+/, '');
          if (action === 'upload' && req.method === 'POST') {
            let uploadMod = null;
            try {
              uploadMod = await loadScriptModule('upload-history.mjs');
              const rawBody = await readRequestBody(req, 40 * 1024 * 1024);
              const json = JSON.parse(rawBody || '{}');
              const filename = String(json.filename || '').trim();
              const dataBase64 = String(json.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
              if (!filename || !dataBase64) {
                sendJson(res, 400, { ok: false, error: 'Не передан файл для загрузки' });
                return;
              }
              const buffer = Buffer.from(dataBase64, 'base64');
              if (buffer.length > 25 * 1024 * 1024) {
                sendJson(res, 413, { ok: false, error: 'Файл слишком большой (максимум 25 МБ)' });
                return;
              }
              const result = await uploadMod.processUploadedFile({
                filename,
                buffer,
                lineKey: json.lineKey || null,
                lineName: json.lineName || null,
                enrichChatAnalysis: json.enrichChatAnalysis !== false,
              });
              if (!result.ok) {
                sendJson(res, result.status || 400, result);
                return;
              }
              if (result.importedSnapshots > 0) {
                // Исторический месяц может ещё не иметь месячного KPI-снимка Saby.
                // Без него закрытые дни загрузки не фиксируются в МПСП с предупреждением
                // «закрытые дни без KPI-снимка Saby». Догружаем такой месяц перед сборкой.
                try {
                  const kpiMod = await loadScriptModule('kpi-sync.mjs');
                  const months = [...new Set(
                    (result.importedDays || [])
                      .map((day) => String(day || '').slice(0, 7))
                      .filter((month) => /^\d{4}-\d{2}$/.test(month)),
                  )].sort();
                  const syncedMonths = [];
                  for (const month of months) {
                    const monthFile = path.join(kpiMod.KPI_MONTH_HISTORY_DIR, `${month}.json`);
                    if (fs.existsSync(monthFile)) continue;
                    await kpiMod.syncKpiMonthFromSaby({ month, logSuccess: false });
                    syncedMonths.push(month);
                  }
                  if (syncedMonths.length) result.kpiMonthsSynced = syncedMonths;
                } catch (kpiErr) {
                  // Ошибка KPI не должна отменять импорт: sync-data покажет предупреждение
                  // в warnings, а месяц можно догрузить через `npm run kpi:sync -- --months=ГГГГ-ММ`.
                  result.kpiMonthSyncError = String(kpiErr?.message || kpiErr).slice(0, 300);
                }
                const rebuild = await runSyncDataOnce();
                result.datasetRebuilt = rebuild.code === 0;
                result.rebuildLog = String(rebuild.log || '').slice(-2000);
              }
              sendJson(res, 200, result);
            } catch (err) {
              const message = String(err?.message || err).slice(0, 400);
              try {
                if (uploadMod?.appendUploadLog) {
                  uploadMod.appendUploadLog({
                    ts: new Date().toISOString(),
                    kind: 'upload',
                    action: 'Загрузка данных',
                    filename: '—',
                    status: 500,
                    ok: false,
                    message,
                  });
                }
              } catch { /* ignore */ }
              sendJson(res, 500, { ok: false, error: message });
            }
            return;
          }
          if (action === 'report' && req.method === 'POST') {
            try {
              const rawBody = await readRequestBody(req, 2 * 1024 * 1024);
              const json = JSON.parse(rawBody || '{}');
              const datasetFile = path.join(ROOT, 'public', 'data', 'dataset.json');
              const dataset = JSON.parse(fs.readFileSync(datasetFile, 'utf8'));
              const reportMod = await loadScriptModule('chats-report.mjs');
              const result = await reportMod.buildReport(dataset, {
                reportType: json.reportType || 'main',
                lineKey: json.lineKey || null,
                period: json.period || 'day',
                anchor: json.anchor || null,
                rangeStart: json.rangeStart || '',
                rangeEnd: json.rangeEnd || json.rangeStart || '',
                rangeLabel: json.rangeLabel || '',
                group: json.group || '',
                selectedEmployees: Array.isArray(json.selectedEmployees) ? json.selectedEmployees : [],
              });
              try {
                const logMod = await loadScriptModule('upload-history.mjs');
                logMod.logReportGeneration({
                  filename: result.filename,
                  reportType: result.reportType,
                  rangeStart: json.rangeStart || '',
                  rangeEnd: json.rangeEnd || json.rangeStart || '',
                  rangeLabel: json.rangeLabel || '',
                  summary: result.summary,
                  status: 200,
                });
              } catch { /* лог не должен ломать выгрузку */ }
              // Сохраняем отчёт на сервере и выдаём ссылку, доступную в сети
              const token = crypto.randomBytes(16).toString('hex');
              try {
                fs.mkdirSync(REPORTS_DIR, { recursive: true });
                fs.writeFileSync(path.join(REPORTS_DIR, `${token}.html`), result.html || '', 'utf8');
                if (result.sabydocBase64) {
                  fs.writeFileSync(path.join(REPORTS_DIR, `${token}.sabydoc`), Buffer.from(result.sabydocBase64, 'base64'));
                }
                fs.writeFileSync(path.join(REPORTS_DIR, `${token}.json`), JSON.stringify({
                  token,
                  createdAt: new Date().toISOString(),
                  title: result.title,
                  filename: result.filename,
                  htmlFilename: result.htmlFilename,
                  reportType: result.reportType,
                  rangeStart: json.rangeStart || '',
                  rangeEnd: json.rangeEnd || json.rangeStart || '',
                  summary: result.summary || null,
                }, null, 2), 'utf8');
                const sharePath = `/reports/${token}`;
                sendJson(res, 200, {
                  ok: true,
                  ...result,
                  shareToken: token,
                  sharePath,
                  shareUrl: `${shareBaseUrl(req)}${sharePath}`,
                  shareSabydocUrl: `${shareBaseUrl(req)}/reports/${token}.sabydoc`,
                });
              } catch (saveErr) {
                sendJson(res, 200, { ok: true, ...result, shareError: String(saveErr?.message || saveErr) });
              }
            } catch (err) {
              const message = String(err?.message || err).slice(0, 400);
              try {
                const logMod = await loadScriptModule('upload-history.mjs');
                logMod.logReportGeneration({
                  filename: '—',
                  reportType: 'main',
                  rangeStart: '',
                  rangeEnd: '',
                  summary: null,
                  status: 500,
                  error: message,
                });
              } catch { /* ignore */ }
              sendJson(res, 500, { ok: false, error: message });
            }
            return;
          }
          sendJson(res, 404, { ok: false, error: 'Неизвестный метод API' });
        })().catch((e) => sendJson(res, 500, { ok: false, error: String(e?.message || e) }));
      });

      server.middlewares.use('/api/sync', (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, log: 'Метод не поддерживается' });
          return;
        }

        const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'sync-data.mjs')], {
          cwd: ROOT,
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (chunk) => { out += chunk.toString(); });
        child.stderr.on('data', (chunk) => { err += chunk.toString(); });
        child.on('error', (e) => {
          if (!res.writableEnded) sendJson(res, 500, { ok: false, log: e.message });
        });
        child.on('close', (code) => {
          if (res.writableEnded) return;
          sendJson(res, code === 0 ? 200 : 500, { ok: code === 0, log: `${out}${err}`.trim() });
        });
      });

      server.middlewares.use('/api/saby', (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const action = url.pathname.replace(/^\/+/, '');

        if (action === 'status' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, ...buildSabyStatus() });
          return;
        }

        if (action === 'refresh' && req.method === 'POST') {
          const started = startSabySync();
          sendJson(res, 200, { ok: true, started, ...buildSabyStatus() });
          return;
        }

        sendJson(res, 404, { ok: false, error: 'Неизвестный метод API' });
      });

      server.middlewares.use('/api/chats', (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const action = url.pathname.replace(/^\/+/, '');

        if (action === 'live' && req.method === 'GET') {
          loadChatLiveSlice({
            lineKey: url.searchParams.get('lineKey') || '',
            day: url.searchParams.get('day') || '',
          })
            .then((result) => sendJson(res, 200, result))
            .catch((err) => sendJson(res, 500, {
              ok: false,
              error: String(err?.message || err || 'Не удалось собрать срез чатов'),
            }));
          return;
        }

        if (action === 'status' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, ...buildChatsStatus() });
          return;
        }

        if (action === 'refresh' && req.method === 'POST') {
          if (!CHATS_BACKGROUND_ENABLED) {
            sendJson(res, 409, {
              ...buildChatsStatus(),
              ok: false,
              started: false,
              error: 'Фоновый сбор чатов приостановлен',
            });
            return;
          }
          const started = startChatsSync('manual');
          sendJson(res, 200, { ok: true, started, ...buildChatsStatus() });
          return;
        }

        sendJson(res, 404, { ok: false, error: 'Неизвестный метод API' });
      });

      // Фоновый опрос виджетов чатов с интервалом CHATS_INTERVAL_MS (сейчас 1 минута)
      // API раздела «Телефония → Задачи»: анализ длительных чатов и негатива
      registerTasksApi(server);
      // Задачи → Проработки: хранение в data/works/works.json, файлы в data/works/files/
      registerWorksApi(server);
      // Проработки → Эскалация: разбор обращения Saby, скрипта и чата до 2л
      registerEscalationApi(server);
      // Телефония: живые линии, операторы, статусы и очереди из Saby
      registerTelephonyApi(server);

      scheduleChatsSync(server);
      scheduleSabySync(server);
    },
  };
}

export default defineConfig({
  plugins: [react(), dataApiPlugin()],
  server: {
    host: true,
    port: 5173,
    strictPort: false,
  },
});
