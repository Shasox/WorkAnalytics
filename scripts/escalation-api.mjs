/**
 * Dev-API раздела «Задачи → Проработки → вкладка Эскалация».
 *
 *   POST /api/escalation/analyze
 *     { docUrl: "https://online.saby.ru/doc/<uuid>", recommendations?: "..." }
 *     → разбор обращения Saby, скрипта, чата до 2л и вывод о корректности эскалации.
 */
import { analyzeEscalation } from './escalation-analysis.mjs';

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Слишком большой запрос'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Некорректный JSON в запросе'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function statusForError(err) {
  const message = String(err?.message || err || '');
  if (err?.statusCode) return err.statusCode;
  if (/Укажите ссылку|Некорректная ссылка|Ожидается ссылка/.test(message)) return 400;
  if (/Saby|сесси|HTTP \d+|не вернул историю|Не удалось прочитать обращение/.test(message)) return 502;
  return 500;
}

export function registerEscalationApi(server) {
  server.middlewares.use('/api/escalation', (req, res) => {
    (async () => {
      const url = new URL(req.url || '/', 'http://localhost');
      const action = url.pathname.replace(/^\/+/, '');
      if (action === 'analyze' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await analyzeEscalation({
          docUrl: body?.docUrl,
          recommendations: body?.recommendations,
        });
        sendJson(res, 200, result);
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Неизвестный метод API анализа эскалаций' });
    })().catch((err) => {
      const status = statusForError(err);
      sendJson(res, status, {
        ok: false,
        error: String(err?.message || err || 'Не удалось выполнить анализ эскалации').slice(0, 500),
      });
    });
  });
}
