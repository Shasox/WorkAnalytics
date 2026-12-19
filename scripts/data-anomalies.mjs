/**
 * Поиск аномалий «0% выполнения / 0% факта» в данных дашборда («Чаты» и
 * «Сводка → МПСП») и запись их в «Логи → Лог загрузок» (data/upload-logs.jsonl)
 * с подсветкой в интерфейсе. Повторно одна и та же активная аномалия не
 * пишется; при исчезновении фиксируется запись «аномалия устранена».
 *
 * Активное состояние хранится в data/anomaly-state.json (data/ в .gitignore).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './history.mjs';

const UPLOAD_LOG_FILE = path.join(DATA_DIR, 'upload-logs.jsonl');
const ANOMALY_STATE_FILE = path.join(DATA_DIR, 'anomaly-state.json');
const LOG_LIMIT = 1000;

const CHAT_TIME_METRICS = [
  { key: 'reactionSec', title: 'Время реакции', target: 60, targetLabel: '≤ 1 мин', unit: 'сессий' },
  { key: 'iterationSec', title: 'Время итерации', target: 5 * 60, targetLabel: '≤ 5 мин', unit: 'сессий' },
  { key: 'solutionSec', title: 'Время решения', target: 20 * 60, targetLabel: '≤ 20 мин', unit: 'сессий' },
];

function fmtNumRu(value) {
  return String(value).replace('.', ',');
}

function appendUploadLog(entry) {
  try {
    fs.mkdirSync(path.dirname(UPLOAD_LOG_FILE), { recursive: true });
    fs.appendFileSync(UPLOAD_LOG_FILE, `${JSON.stringify(entry)}\n`, 'utf8');
    const lines = fs.readFileSync(UPLOAD_LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
    if (lines.length > LOG_LIMIT + 200) {
      fs.writeFileSync(UPLOAD_LOG_FILE, `${lines.slice(-LOG_LIMIT).join('\n')}\n`, 'utf8');
    }
  } catch { /* лог не должен ломать сборку датасета */ }
}

function readAnomalyState() {
  try {
    if (!fs.existsSync(ANOMALY_STATE_FILE)) return { active: {} };
    const data = JSON.parse(fs.readFileSync(ANOMALY_STATE_FILE, 'utf8'));
    if (data && typeof data.active === 'object' && data.active) return { active: data.active };
  } catch { /* повреждённое состояние — начинаем заново */ }
  return { active: {} };
}

function writeAnomalyState(state) {
  try {
    fs.mkdirSync(path.dirname(ANOMALY_STATE_FILE), { recursive: true });
    const tmp = `${ANOMALY_STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, ANOMALY_STATE_FILE);
  } catch { /* ignore */ }
}

function lineTimingsOf(dataset, line) {
  const folder = line?.folder || line?.key || '';
  const primaryFolder = dataset?.chats?.line?.folder || dataset?.chats?.line?.key || '';
  if (folder && folder === primaryFolder) return dataset?.chats?.chatTimings || [];
  const byLine = dataset?.chats?.byLine?.[folder];
  return byLine?.chatTimings || [];
}

export function detectDatasetAnomalies(dataset) {
  const anomalies = [];
  // 1) Виджеты МПСП: показатель с нулевым фактом или нулевым выполнением.
  for (const [day, snap] of Object.entries(dataset?.mpsp?.days || {})) {
    for (const ind of snap?.indicators || []) {
      if (!ind || ind.factLabel === '—' || ind.actualPct == null) continue;
      const actual = Number(ind.actualPct);
      const achievement = Number(ind.achievementPct);
      if (!(actual === 0 || achievement === 0)) continue;
      const title = ind.title || ind.key || 'Показатель';
      const factText = ind.factLabel || '0,0%';
      const detail = ind.detailLabel || '';
      const kindText = actual === 0 ? 'факт 0%' : 'выполнение 0%';
      const parts = [`${factText} (${kindText})`];
      if (detail) parts.push(detail);
      if (ind.earned != null && ind.weight != null) {
        parts.push(`вклад ${fmtNumRu(ind.earned)} из ${ind.weight}`);
      }
      anomalies.push({
        key: `mpsp:${day}:${ind.key}:zero`,
        scope: 'mpsp',
        scopeLabel: 'МПСП',
        day,
        lineKey: null,
        indicatorKey: ind.key || null,
        title,
        dateRange: { from: day, to: day },
        message: `Аномалия 0% выполнения · МПСП · ${day} · ${title}: ${parts.join(' · ')}`,
      });
    }
  }
  // 2) Раздел «Чаты»: виджеты времени обработки — 0% сессий в цели при наличии данных.
  for (const line of dataset?.chats?.lines || []) {
    const lineName = line?.name || line?.folder || 'линия';
    const timings = lineTimingsOf(dataset, line);
    if (!timings.length) continue;
    const byDay = new Map();
    for (const t of timings) {
      const day = String(t?.day || String(t?.closedAt || t?.takenAt || t?.createdAt || '').slice(0, 10) || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(t);
    }
    for (const [day, list] of byDay) {
      for (const metric of CHAT_TIME_METRICS) {
        const values = list
          .map((t) => t?.[metric.key])
          .filter((v) => v != null && Number.isFinite(Number(v)) && Number(v) >= 0)
          .map(Number);
        if (!values.length) continue;
        const met = values.filter((v) => v <= metric.target).length;
        if (met > 0) continue;
        anomalies.push({
          key: `chats:${line.folder || line.key || lineName}:${day}:${metric.key}:zero`,
          scope: 'chats',
          scopeLabel: `Чаты · ${lineName}`,
          day,
          lineKey: line.folder || line.key || null,
          indicatorKey: metric.key,
          title: metric.title,
          dateRange: { from: day, to: day },
          message: `Аномалия 0% выполнения · Чаты · ${lineName} · ${day} · ${metric.title}: 0% в цели (0 из ${values.length} ${metric.unit} ${metric.targetLabel}) — возможна неполнота данных`,
        });
      }
    }
  }
  return anomalies;
}

export function syncDatasetAnomalyLogs(dataset, { now = new Date() } = {}) {
  const ts = now.toISOString();
  const anomalies = detectDatasetAnomalies(dataset);
  const state = readAnomalyState();
  const prev = state.active || {};
  const nextActive = {};
  const activeKeys = new Set();
  let logged = 0;
  for (const anomaly of anomalies) {
    activeKeys.add(anomaly.key);
    const old = prev[anomaly.key];
    const changed = !old || old.message !== anomaly.message;
    nextActive[anomaly.key] = {
      key: anomaly.key,
      message: anomaly.message,
      firstSeenAt: old?.firstSeenAt || ts,
      lastSeenAt: ts,
      loggedAt: changed ? ts : (old?.loggedAt || ts),
    };
    if (changed) {
      appendUploadLog({
        ts,
        kind: 'anomaly',
        action: 'Аномалия 0% выполнения',
        anomaly: true,
        scope: anomaly.scope,
        scopeLabel: anomaly.scopeLabel,
        indicatorKey: anomaly.indicatorKey,
        day: anomaly.day,
        lineKey: anomaly.lineKey,
        filename: 'dataset.json',
        ext: '.json',
        status: 422,
        ok: false,
        dateRange: anomaly.dateRange,
        rows: null,
        message: anomaly.message,
      });
      logged += 1;
    }
  }
  // Исчезнувшие аномалии помечаем как устранённые (новой записью в логе).
  let resolved = 0;
  for (const [key, old] of Object.entries(prev)) {
    if (activeKeys.has(key)) continue;
    appendUploadLog({
      ts,
      kind: 'anomaly',
      action: 'Аномалия устранена',
      anomaly: true,
      resolved: true,
      scope: old.scope || null,
      scopeLabel: old.scopeLabel || null,
      filename: 'dataset.json',
      ext: '.json',
      status: 200,
      ok: true,
      dateRange: old.dateRange || null,
      rows: null,
      message: `Аномалия устранена: ${String(old.message || '').replace(/^Аномалия 0% выполнения ·\s*/, '')}`,
    });
    resolved += 1;
  }
  writeAnomalyState({ active: nextActive, updatedAt: ts });
  return { anomalies, logged, resolved };
}
