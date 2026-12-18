/**
 * API раздела «Телефония → Задачи» (подключается в vite.config.js).
 *
 *   GET  /api/tasks                     — список задач (сводки) + статус фоновой задачи
 *   GET  /api/tasks/status              — статус фонового анализа длительных чатов
 *   GET  /api/tasks/task?id=<id>        — полная задача (события, негатив, файлы)
 *   POST /api/tasks/long-chats          — запустить анализ длительных чатов (> 20 мин)
 *   POST /api/tasks/chat-link           — разобрать чат по ссылке/UUID (синхронно)
 *   GET  /api/tasks/download?file=<rel> — скачать сохранённый XLSX/CSV из data/exports
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ROOT,
  newTaskId,
  listTasks,
  readTask,
  resolveExportFile,
  analyzeChatLink,
  loadDataset,
  getAvailableDays,
  getChatLines,
  DEFAULT_THRESHOLD_SEC,
  MIN_THRESHOLD_SEC,
  MAX_THRESHOLD_SEC,
} from './tasks-service.mjs';

const JOB = globalThis.__workpulseTasksJob || (globalThis.__workpulseTasksJob = {
  running: false,
  taskId: null,
  startedAt: null,
  finishedAt: null,
  progress: null,
  log: [],
  exitCode: null,
  error: null,
});

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function buildStatus() {
  return {
    running: JOB.running,
    taskId: JOB.taskId,
    startedAt: JOB.startedAt,
    finishedAt: JOB.finishedAt,
    progress: JOB.progress,
    log: JOB.log,
    exitCode: JOB.exitCode,
    error: JOB.error,
  };
}

function pushJobLog(line) {
  const text = String(line || '').trim();
  if (!text) return;
  JOB.log.push(text.slice(0, 500));
  if (JOB.log.length > 80) JOB.log.shift();
}

function startLongChatsJob({ day, lineKey, thresholdSec }) {
  if (JOB.running) return null;
  const taskId = newTaskId('long');
  const threshold = Math.min(
    MAX_THRESHOLD_SEC,
    Math.max(MIN_THRESHOLD_SEC, Number(thresholdSec) || DEFAULT_THRESHOLD_SEC),
  );
  JOB.running = true;
  JOB.taskId = taskId;
  JOB.startedAt = new Date().toISOString();
  JOB.finishedAt = null;
  JOB.exitCode = null;
  JOB.error = null;
  JOB.log = [];
  JOB.progress = { step: 'Запуск анализа длительных чатов…', done: 0, total: 0 };

  const args = [
    path.join(ROOT, 'scripts', 'chat-task-runner.mjs'),
    '--task-id', taskId,
    '--day', String(day || ''),
    '--line-key', String(lineKey || 'all'),
    '--threshold', String(threshold),
  ];
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, NO_COLOR: '1' },
      windowsHide: true,
    });
  } catch (err) {
    JOB.running = false;
    JOB.error = String(err?.message || err);
    pushJobLog(`Ошибка запуска: ${JOB.error}`);
    return null;
  }

  let buffer = '';
  const handleLine = (rawLine) => {
    const line = String(rawLine || '').replace(/\r$/, '');
    if (!line.trim()) return;
    if (line.startsWith('PROGRESS ')) {
      try {
        const p = JSON.parse(line.slice('PROGRESS '.length));
        JOB.progress = { ...p, taskId };
      } catch { /* ignore */ }
      return;
    }
    if (line.startsWith('LOG ')) {
      pushJobLog(line.slice(4));
      return;
    }
    if (line.startsWith('RESULT ')) {
      try {
        const r = JSON.parse(line.slice('RESULT '.length));
        if (r?.error) JOB.error = String(r.error);
      } catch { /* ignore */ }
      return;
    }
    pushJobLog(line);
  };

  let outBuf = '';
  child.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let idx = outBuf.indexOf('\n');
    while (idx >= 0) {
      handleLine(outBuf.slice(0, idx));
      outBuf = outBuf.slice(idx + 1);
      idx = outBuf.indexOf('\n');
    }
  });
  let errBuf = '';
  child.stderr.on('data', (chunk) => {
    errBuf += chunk.toString('utf8');
    let idx = errBuf.indexOf('\n');
    while (idx >= 0) {
      handleLine(errBuf.slice(0, idx));
      errBuf = errBuf.slice(idx + 1);
      idx = errBuf.indexOf('\n');
    }
  });
  child.on('error', (err) => {
    JOB.running = false;
    JOB.error = String(err?.message || err);
    pushJobLog(`Ошибка процесса: ${JOB.error}`);
  });
  child.on('close', (code) => {
    if (outBuf.trim()) handleLine(outBuf);
    if (errBuf.trim()) handleLine(errBuf);
    JOB.running = false;
    JOB.exitCode = code;
    JOB.finishedAt = new Date().toISOString();
    const task = readTask(taskId);
    if (task) {
      JOB.progress = task.progress || JOB.progress;
      if (!JOB.error && task.status === 'error') {
        JOB.error = task.error || 'Не удалось обработать чаты';
      }
      if (task.status === 'partial' && task.error) {
        JOB.error = task.error;
      }
    } else if (!JOB.error && code !== 0 && code !== null) {
      JOB.error = JOB.log.at(-1) || 'Задача завершилась с ошибкой';
    }
  });

  return taskId;
}

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Слишком большой запрос'));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function registerTasksApi(server) {
  server.middlewares.use('/api/tasks', (req, res) => {
    (async () => {
      const url = new URL(req.url || '/', 'http://localhost');
      const action = url.pathname.replace(/^\/+/, '');

      if (action === 'status' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, ...buildStatus() });
        return;
      }

      if ((action === '' || action === '/') && req.method === 'GET') {
        const dataset = loadDataset();
        sendJson(res, 200, {
          ok: true,
          tasks: listTasks(50),
          status: buildStatus(),
          available: dataset ? {
            days: getAvailableDays(dataset),
            lines: getChatLines(dataset).map((l) => ({ key: l.key, name: l.name })),
            thresholdSec: DEFAULT_THRESHOLD_SEC,
          } : null,
        });
        return;
      }

      if (action === 'task' && req.method === 'GET') {
        const id = url.searchParams.get('id') || '';
        const task = readTask(id);
        if (!task) {
          sendJson(res, 404, { ok: false, error: 'Задача не найдена' });
          return;
        }
        sendJson(res, 200, { ok: true, task });
        return;
      }

      if (action === 'download' && (req.method === 'GET' || req.method === 'HEAD')) {
        const rel = url.searchParams.get('file') || '';
        const abs = resolveExportFile(rel);
        if (!abs) {
          sendJson(res, 404, { ok: false, error: 'Файл не найден' });
          return;
        }
        const ext = path.extname(abs).toLowerCase();
        const mime = ext === '.xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : ext === '.csv'
            ? 'text/csv; charset=utf-8'
            : 'application/octet-stream';
        const stat = fs.statSync(abs);
        res.statusCode = 200;
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Length', stat.size);
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}`);
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'HEAD') res.end();
        else res.end(fs.readFileSync(abs));
        return;
      }

      if (action === 'long-chats' && req.method === 'POST') {
        const raw = await readBody(req);
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { throw Object.assign(new Error('Некорректный JSON запроса'), { statusCode: 400 }); }
        if (JOB.running) {
          sendJson(res, 409, { ok: false, error: 'Анализ длительных чатов уже выполняется', ...buildStatus() });
          return;
        }
        const day = String(body.day || '').trim();
        const lineKey = String(body.lineKey || 'all').trim() || 'all';
        const thresholdSec = Number(body.thresholdSec) || DEFAULT_THRESHOLD_SEC;
        const taskId = startLongChatsJob({ day, lineKey, thresholdSec });
        if (!taskId) {
          sendJson(res, 500, { ok: false, error: JOB.error || 'Не удалось запустить задачу', ...buildStatus() });
          return;
        }
        sendJson(res, 200, { ok: true, started: true, taskId, status: buildStatus() });
        return;
      }

      if (action === 'chat-link' && req.method === 'POST') {
        const raw = await readBody(req);
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { throw Object.assign(new Error('Некорректный JSON запроса'), { statusCode: 400 }); }
        const input = String(body.input || body.url || body.link || '').trim();
        if (!input) {
          sendJson(res, 400, { ok: false, error: 'Вставьте ссылку на чат или UUID консультации' });
          return;
        }
        try {
          const task = await analyzeChatLink({ input });
          sendJson(res, 200, { ok: true, task });
        } catch (err) {
          sendJson(res, err?.statusCode || 500, { ok: false, error: String(err?.message || err).slice(0, 500) });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Неизвестный метод API задач' });
    })().catch((err) => {
      sendJson(res, err?.statusCode || 500, { ok: false, error: String(err?.message || err).slice(0, 500) });
    });
  });
}
