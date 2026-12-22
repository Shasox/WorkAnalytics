/**
 * Бэкфилл среднего времени ответа клиента для исторических импортированных
 * таймингов из печатных форм «Список чатов».
 *
 * В исходных импортах (до появления расчёта clientResponse* в
 * scripts/printed-chat-list.mjs) поля clientResponseSec / clientResponseCount /
 * clientResponseTotalSec / maxClientResponseSec не сохранялись. Скрипт
 * перечитывает Consultation.EventsList по UUID чатов и досчитывает их по той же
 * логике, что и живые чаты: от сообщения оператора до следующего сообщения
 * клиента в пределах сессии/сегмента оператора.
 *
 * Запуск:
 *   node scripts/chats-client-response.mjs --days=2026-12-08
 *   node scripts/chats-client-response.mjs --days=2026-12-08,2026-12-09 --concurrency=4
 *   node scripts/chats-client-response.mjs --all
 *   node scripts/chats-client-response.mjs --days=2026-12-08 --dry-run
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './history.mjs';
import { fetchChatRawEvents, mapLimit } from './chats-client.mjs';
import { extractChatEventData } from './chat-arrivals.mjs';
import {
  collectClientResponseDurations,
  samePersonName,
  summarizeClientResponseDurations,
} from './printed-chat-list.mjs';

const args = process.argv.slice(2);
const daysArg = args.find((a) => a.startsWith('--days='))?.slice('--days='.length) || '';
const days = new Set(daysArg.split(',').map((s) => s.trim()).filter(Boolean));
const allDays = args.includes('--all');
const dryRun = args.includes('--dry-run');
const concurrencyArg = args.find((a) => a.startsWith('--concurrency='))?.split('=')[1];
const concurrency = Math.max(1, Math.min(8, Number(concurrencyArg) || 4));

if (!days.size && !allDays) {
  console.error('Укажите --days=YYYY-MM-DD[,YYYY-MM-DD] или --all');
  process.exit(1);
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

function parseTsMs(value) {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  if (!s) return null;
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

const importedDir = path.join(DATA_DIR, 'uploads', 'imported');
const files = fs.existsSync(importedDir)
  ? fs.readdirSync(importedDir).filter((n) => n.endsWith('.json')).sort()
  : [];

const fileStates = new Map();
const targets = [];
let scannedTimings = 0;
let skippedNoUuid = 0;

for (const name of files) {
  const full = path.join(importedDir, name);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch {
    continue;
  }
  if (!data?.chatTimingsByLine || typeof data.chatTimingsByLine !== 'object') continue;
  for (const [lineKey, list] of Object.entries(data.chatTimingsByLine)) {
    if (!Array.isArray(list)) continue;
    for (const timing of list) {
      scannedTimings += 1;
      if (!timing || !timing.day) continue;
      const day = String(timing.day).slice(0, 10);
      if (!allDays && !days.has(day)) continue;
      if (Object.prototype.hasOwnProperty.call(timing, 'clientResponseSec')
        || Object.prototype.hasOwnProperty.call(timing, 'clientResponseCount')) continue;
      if (timing.source === 'printed' || timing.analysisStatus === 'printed-fallback') continue;
      const uuid = String(timing.uuid || '').trim();
      if (!uuid) { skippedNoUuid += 1; continue; }
      if (!fileStates.has(name)) fileStates.set(name, { full, data, changed: false });
      targets.push({ fileName: name, lineKey, timing, uuid });
    }
  }
}

const byUuid = new Map();
for (const target of targets) {
  if (!byUuid.has(target.uuid)) byUuid.set(target.uuid, []);
  byUuid.get(target.uuid).push(target);
}

console.log(`[client-response] файлов импорта: ${files.length}, таймингов просмотрено: ${scannedTimings}, к дозаполнению: ${targets.length} (уникальных чатов: ${byUuid.size})${dryRun ? ' [dry-run]' : ''}`);

const uuids = [...byUuid.keys()];
let processed = 0;
let failedUuids = 0;
let updatedTimings = 0;
let withMeasurements = 0;
const errors = [];

await mapLimit(uuids, concurrency, async (uuid) => {
  let events = null;
  let error = null;
  try {
    const raw = await fetchChatRawEvents({ chatUuid: uuid, includeHidden: false });
    if (!raw) throw new Error('Saby не вернул EventsList');
    const extracted = extractChatEventData(raw, uuid);
    if (!extracted || !Array.isArray(extracted.events)) throw new Error('нет событий в ответе');
    events = extracted.events;
  } catch (err) {
    error = String(err?.message || err).slice(0, 200);
  }
  if (error) {
    failedUuids += 1;
    if (errors.length < 20) errors.push({ uuid: uuid.slice(0, 8), error });
  } else {
    for (const target of byUuid.get(uuid) || []) {
      const t = target.timing;
      const takenMs = parseTsMs(t.takenAt) ?? parseTsMs(t.sessionStartAt);
      let endMs = parseTsMs(t.closedAt);
      if (endMs == null && t.source === 'escalation+analysis') {
        endMs = parseTsMs(t.sessionEndAt) ?? parseTsMs(t.escalatedAt) ?? parseTsMs(t.solutionAt);
      }
      if (endMs == null) endMs = takenMs;
      const opUuid = t.operatorUuid ? String(t.operatorUuid).toLowerCase() : '';
      const opName = String(t.operatorName || '');
      const isOperatorMessage = (ev) => (
        ev.type === 'message'
        && !ev.robot
        && (
          (opUuid && ev.person && String(ev.person).toLowerCase() === opUuid)
          || samePersonName(ev.name, opName)
        )
      );
      const durations = collectClientResponseDurations(events, {
        startMs: takenMs,
        endMs,
        isOperatorMessage,
      });
      const summary = summarizeClientResponseDurations(durations);
      if (!dryRun) {
        Object.assign(t, summary);
        fileStates.get(target.fileName).changed = true;
      }
      updatedTimings += 1;
      if (summary.clientResponseCount > 0) withMeasurements += 1;
    }
  }
  processed += 1;
  if (processed % 50 === 0 || processed === uuids.length) {
    console.log(`[client-response] ${processed}/${uuids.length} чатов, таймингов обновлено ${updatedTimings}, с замерами ${withMeasurements}, ошибок ${failedUuids}`);
  }
});

if (!dryRun) {
  for (const [name, state] of fileStates) {
    if (!state.changed) continue;
    fs.writeFileSync(state.full, JSON.stringify(state.data, null, 2), 'utf8');
    console.log(`[client-response] записан ${name}`);
  }
}

console.log(`[client-response] готово: обновлено таймингов ${updatedTimings}, из них с замерами ${withMeasurements}, ошибок запросов ${failedUuids}${skippedNoUuid ? `, без UUID ${skippedNoUuid}` : ''}`);
if (errors.length) console.log('[client-response] примеры ошибок:', JSON.stringify(errors));
if (!dryRun && updatedTimings > 0 && failedUuids > 0) {
  console.log('[client-response] часть чатов не удалось обработать — запустите команду ещё раз, уже обработанные записи будут пропущены.');
}
