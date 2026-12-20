/**
 * API раздела «Телефония» (подключается в vite.config.js):
 *   GET /api/telephony          — живые линии/операторы/очереди из Saby
 *   GET /api/telephony?force=1  — принудительно обновить (минуя кэш)
 */
import { loadTelephonyData } from './telephony-service.mjs';

const CACHE_TTL_MS = 30000;
const CACHE = globalThis.__workpulseTelephonyCache || (globalThis.__workpulseTelephonyCache = {
  data: null,
  at: 0,
  pending: null,
});

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

export function registerTelephonyApi(server) {
  server.middlewares.use('/api/telephony', (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
      return;
    }
    const force = url.searchParams.get('force') === '1';
    const now = Date.now();
    if (!force && CACHE.data && now - CACHE.at < CACHE_TTL_MS) {
      sendJson(res, 200, { ...CACHE.data, cacheAgeMs: now - CACHE.at });
      return;
    }
    if (!CACHE.pending) {
      CACHE.pending = loadTelephonyData()
        .then((data) => {
          CACHE.data = data;
          CACHE.at = Date.now();
          return data;
        })
        .finally(() => {
          CACHE.pending = null;
        });
    }
    CACHE.pending
      .then((data) => {
        sendJson(res, 200, { ...data, cacheAgeMs: Math.max(0, Date.now() - CACHE.at) });
      })
      .catch((err) => {
        const message = String(err?.message || err || 'Не удалось получить данные телефонии из Saby');
        sendJson(res, 502, { ok: false, error: message });
      });
  });
}
