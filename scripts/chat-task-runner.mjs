/**
 * Фоновый раннер задачи «Проанализировать длительные чаты» (> 20 минут).
 * Запускается из API как отдельный процесс:
 *   node scripts/chat-task-runner.mjs --task-id <id> --day YYYY-MM-DD --line-key all|channel,... --threshold 1200
 *
 * Для каждого чата: Consultation.EventsList → XLSX/CSV в data/exports/long-chats/<taskId>/
 * → оценка негатива по регламентам → task.json в data/tasks/<taskId>/.
 * Прогресс пишется в stdout строками PROGRESS {json} и LOG <line>.
 */
import path from 'node:path';
import { fetchChatRawEvents } from './chats-client.mjs';
import { appendChatLog, classifyChatError } from './chat-logs.mjs';
import { buildExportData, writeExportFiles } from './export-chat-events.mjs';
import {
  EXPORTS_DIR,
  loadDataset,
  selectLongChats,
  getAvailableDays,
  getChatLines,
  saveTask,
  readTask,
  summarizeTotals,
  buildChatTaskItem,
  DEFAULT_THRESHOLD_SEC,
  MIN_THRESHOLD_SEC,
  MAX_THRESHOLD_SEC,
  numOrNull,
} from './tasks-service.mjs';

const CONCURRENCY = 4;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--task-id') out.taskId = argv[++i] || '';
    else if (a === '--day') out.day = argv[++i] || '';
    else if (a === '--line-key') out.lineKey = argv[++i] || 'all';
    else if (a === '--threshold') out.threshold = argv[++i] || '';
  }
  return out;
}

function emitProgress(progress) {
  process.stdout.write(`PROGRESS ${JSON.stringify(progress)}\n`);
}

function emitLog(line) {
  process.stdout.write(`LOG ${String(line).replace(/\s+/g, ' ').trim()}\n`);
}

function fmtDur(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '—';
  const s = Math.max(0, Math.round(Number(sec)));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem ? `${m} мин ${rem} с` : `${m} мин`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h} ч ${rm} мин` : `${h} ч`;
}

function safeId(value) {
  return String(value || '').replace(/[^0-9a-zA-Z_-]+/g, '').slice(0, 40);
}

async function runTask(args) {
  const taskId = String(args.taskId || '').trim();
  if (!taskId) throw new Error('Не передан --task-id');
  const dataset = loadDataset();
  if (!dataset) throw new Error('Не найден public/data/dataset.json');

  const thresholdSec = Math.min(
    MAX_THRESHOLD_SEC,
    Math.max(MIN_THRESHOLD_SEC, Number(args.threshold) || DEFAULT_THRESHOLD_SEC),
  );
  const days = getAvailableDays(dataset);
  const day = args.day || days[0] || '';
  const lineKey = args.lineKey || 'all';
  const lines = getChatLines(dataset);
  const selectedLine = lineKey !== 'all' ? lines.find((l) => l.key === lineKey) : null;
  const lineName = lineKey === 'all' ? 'Все чатовые линии' : (selectedLine?.name || lineKey);

  const outDir = path.join(EXPORTS_DIR, 'long-chats', taskId);
  const existing = readTask(taskId);
  const now = new Date().toISOString();
  const task = existing || {
    id: taskId,
    type: 'long-chats',
    title: `Длительные чаты · ${day || 'все даты'} · ${lineName} (> ${Math.round(thresholdSec / 60)} мин)`,
    createdAt: now,
    finishedAt: null,
    status: 'running',
    exportDir: outDir,
    params: { day, lineKey, lineName, thresholdSec, targetCount: 0 },
    progress: { step: 'Подготовка списка чатов…', done: 0, total: 0 },
    totals: summarizeTotals([]),
    items: [],
    error: null,
    log: [],
  };

  const targets = selectLongChats(dataset, { day, lineKey, thresholdSec });
  task.params = { day, lineKey, lineName, thresholdSec, targetCount: targets.length };
  task.progress = { step: 'Анализ чатов…', done: 0, total: targets.length };
  task.status = 'running';
  task.log = [`Длительных чатов (> ${Math.round(thresholdSec / 60)} мин) за ${day || 'все даты'}: ${targets.length}`];
  saveTask(task);
  emitProgress(task.progress);
  emitLog(task.log[0]);

  if (!targets.length) {
    task.status = 'done';
    task.finishedAt = new Date().toISOString();
    task.progress = { step: 'Длительных чатов не найдено', done: 0, total: 0 };
    task.totals = summarizeTotals([]);
    saveTask(task);
    process.stdout.write(`RESULT ${JSON.stringify({ ok: true, taskId, total: 0, analyzed: 0, failed: 0 })}\n`);
    return;
  }

  task.exportDir = outDir;
  const results = new Array(targets.length);
  let done = 0;
  let failed = 0;
  let lastFlush = 0;
  const log = [...task.log];

  const flush = (force = false) => {
    if (!force && Date.now() - lastFlush < 1200) return;
    lastFlush = Date.now();
    task.items = results.filter(Boolean);
    task.progress = { step: `Анализ чатов: ${done} из ${targets.length}`, done, total: targets.length };
    task.totals = summarizeTotals(task.items);
    task.log = log.slice(-20);
    saveTask(task);
  };

  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, targets.length) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= targets.length) break;
      const target = targets[index];
      const t = target.timing || {};
      const uuid = String(t.uuid || '');
      const sourceUrl = `https://online.saby.ru/consultations/${uuid}`;
      const baseName = `chat_${safeId(t.id) ? `${safeId(t.id)}_` : ''}${uuid}_events`;
      let item;
      try {
        const raw = await fetchChatRawEvents({ chatUuid: uuid, includeHidden: true });
        if (!raw) throw new Error('Saby не вернул EventsList');
        const data = buildExportData(raw, uuid, sourceUrl);
        if (!data.events?.length) throw new Error('В чате нет событий');
        const { xlsxPath, csvPath } = writeExportFiles(data, { outDir, baseName });
        const files = {
          dir: outDir,
          xlsx: xlsxPath,
          csv: csvPath,
          xlsxRel: `long-chats/${taskId}/${path.basename(xlsxPath)}`,
          csvRel: `long-chats/${taskId}/${path.basename(csvPath)}`,
        };
        item = buildChatTaskItem({
          data,
          uuid,
          timing: { ...t, lineKey: target.lineKey, lineName: target.lineName },
          lineName: target.lineName,
          sourceUrl,
          files,
          includeEvents: false,
          thresholdSec,
          extra: {
            lineKey: target.lineKey,
            rank: index + 1,
            solutionSec: numOrNull(t.solutionSec),
            eventsCount: data.events.length,
            firstEventAt: data.events[0]?.dateTime || null,
            lastEventAt: data.events[data.events.length - 1]?.dateTime || null,
          },
        });
        const neg = item.negativity;
        log.push(`[${index + 1}/${targets.length}] #${item.id || uuid.slice(0, 8)} · ${item.operatorName || '—'} · решение ${fmtDur(item.solutionSec)} · ${neg?.negative ? `негатив: ${neg.severityLabel}` : 'без негатива'}${item.autoReplyCount ? ` · ждали клиента ×${item.autoReplyCount}` : ''}`);
        emitLog(log.at(-1));
      } catch (err) {
        failed += 1;
        const errorMessage = String(err?.message || err).slice(0, 400);
        try {
          appendChatLog({
            source: 'chat-task-runner',
            kind: classifyChatError(errorMessage),
            chatId: t.id || null,
            uuid,
            lineKey: target.lineKey || '',
            lineName: target.lineName || '',
            url: sourceUrl,
            message: errorMessage,
          });
        } catch { /* ignore */ }
        item = {
          key: t.key || `${uuid}:${index + 1}`,
          id: t.id || '',
          uuid,
          day: t.day || day,
          lineKey: target.lineKey,
          lineName: target.lineName,
          operatorName: t.operatorName || '',
          operatorDept: t.operatorDept || '',
          client: t.client || '',
          counterparty: t.counterparty || '',
          channel: t.channel || '',
          status: t.status || '',
          solutionSec: numOrNull(t.solutionSec),
          reactionSec: numOrNull(t.reactionSec),
          iterationSec: numOrNull(t.iterationSec),
          iterationsCount: numOrNull(t.iterationsCount),
          autoReplyCount: Number(t.autoReplyCount) || 0,
          noReply: Boolean(t.noReply),
          resumed: Boolean(t.resumed),
          sourceUrl,
          files: null,
          negativity: null,
          error: String(err?.message || err).slice(0, 400),
          rank: index + 1,
        };
        log.push(`[${index + 1}/${targets.length}] #${t.id || uuid.slice(0, 8)} — ошибка: ${item.error}`);
        emitLog(log.at(-1));
      }
      results[index] = item;
      done += 1;
      const progress = {
        step: `Анализ чатов: ${done} из ${targets.length}`,
        done,
        total: targets.length,
        analyzed: done - failed,
        failed,
      };
      task.totals = summarizeTotals(results.filter(Boolean));
      emitProgress(progress);
      flush(false);
    }
  });

  await Promise.all(workers);

  task.items = results.filter(Boolean);
  task.progress = { step: 'Готово', done, total: targets.length, analyzed: done - failed, failed };
  task.totals = summarizeTotals(task.items);
  task.status = failed === targets.length ? 'error' : (failed > 0 ? 'partial' : 'done');
  task.finishedAt = new Date().toISOString();
  if (failed > 0) {
    task.error = failed === targets.length
      ? (task.items.find((i) => i.error)?.error || 'Не удалось получить события чатов')
      : `Не удалось обработать чатов: ${failed} из ${targets.length}`;
  }
  task.log = log.slice(-30);
  saveTask(task);
  emitProgress(task.progress);
  emitLog(`Готово: обработано ${done - failed} из ${targets.length}, негатив — ${task.totals.negative}, требует обработки — ${task.totals.requiresTask}`);
  process.stdout.write(`RESULT ${JSON.stringify({ ok: task.status !== 'error', taskId, total: targets.length, analyzed: done - failed, failed })}\n`);
}

runTask(parseArgs(process.argv.slice(2))).catch((err) => {
  // Фиксируем ошибку в task.json, если задача уже была создана
  try {
    const args = parseArgs(process.argv.slice(2));
    const existing = args.taskId ? readTask(args.taskId) : null;
    if (existing) {
      existing.status = 'error';
      existing.finishedAt = new Date().toISOString();
      existing.error = String(err?.message || err).slice(0, 500);
      existing.log = [...(existing.log || []), `Ошибка: ${existing.error}`].slice(-20);
      saveTask(existing);
    }
  } catch { /* ignore */ }
  process.stderr.write(`LOG Ошибка задачи: ${String(err?.message || err)}\n`);
  process.exit(1);
});
