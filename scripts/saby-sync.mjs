#!/usr/bin/env node
/**
 * Живая синхронизация WorkAnalytics с Saby.
 *
 * Что делает:
 *   1. Определяет актуальные периоды (последние 3 месяца + недостающие с последнего
 *      сохранённого периода, но не глубже 6 месяцев).
 *   2. Для каждого периода запрашивает WasabyTimetable по корню «Электронный
 *      документооборот» (Expansion=true — все сотрудники и подразделения разом).
 *   3. Сохраняет нормализованный снимок периода в data/history/violations/<YYYY-MM>/
 *      (если данные изменились — добавляется новый снимок, старые не трогаются).
 *   4. Сохраняет снимок реестра сотрудников в data/history/employees/.
 *   5. Пересобирает public/data/dataset.json (scripts/sync-data.mjs).
 *
 * Сессия Saby берётся из data/saby-session.json (cookies) и не попадает в логи.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  ROOT, loadViolationHistory, parsePeriodKey, periodKey, writeSabyState,
  saveViolationSnapshot, saveEmployeesSnapshot,
} from './history.mjs';
import {
  buildOrgSnapshot, daysInMonth, extractPeriodSnapshot, fetchSabyTimetable,
  loadSabyCookies, monthLabel, SABY_ROOT_DEPT_ID,
} from './saby-client.mjs';
import { collectScheduleViolations, recentMskDates } from './schedule-violations.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function progress(patch) {
  console.log(`PROGRESS ${JSON.stringify(patch)}`);
}

function log(message) {
  console.log(`[saby] ${message}`);
}

function hasSabySnapshot(history, key) {
  return (history.get(key) || []).some((s) => (s.source || 'report') === 'saby');
}

/**
 * Периоды, которые нужно обновить из Saby.
 *
 * По умолчанию (обычная/автоматическая синхронизация) обновляется только
 * ТЕКУЩИЙ календарный месяц — прошедшие месяцы уже закрыты и не меняются;
 * дополнительно добираются только те месяцы из последних трёх, по которым
 * ещё нет снимков Saby (первый запуск / пропуск). При --full принудительно
 * обновляются все последние 3 месяца.
 */
export function getTargetPeriods(now = new Date(), { full = false } = {}) {
  const months = [];
  for (let i = 2; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push({ year: d.getFullYear(), month: d.getMonth() + 1, key: periodKey(d.getFullYear(), d.getMonth() + 1) });
  }
  if (full) return months;

  const history = loadViolationHistory();
  const currentKey = periodKey(now.getFullYear(), now.getMonth() + 1);
  const targets = months.filter((m) => m.key === currentKey || !hasSabySnapshot(history, m.key));

  // Если история заканчивается раньше окна последних 3 месяцев — добираем
  // пропущенные месяцы до окна (не более 6 всего), как и раньше.
  const lastKnown = [...history.keys()].sort().at(-1) || null;
  if (lastKnown && lastKnown < months[0].key) {
    const start = parsePeriodKey(lastKnown);
    const pre = [];
    let y = start.year;
    let m = start.month;
    for (let guard = 0; guard < 12; guard += 1) {
      const k = periodKey(y, m);
      if (k >= months[0].key) break;
      if (!hasSabySnapshot(history, k)) pre.push({ year: y, month: m, key: k });
      m += 1;
      if (m > 12) { m = 1; y += 1; }
    }
    return [...pre, ...targets].slice(-6);
  }
  return targets;
}

async function main() {
  const startedAt = new Date().toISOString();
  const errors = [];
  const periodResults = [];

  let cookies;
  try {
    cookies = loadSabyCookies();
  } catch (err) {
    errors.push(err.message);
    log(err.message);
    writeSabyState({
      startedAt, finishedAt: new Date().toISOString(), ok: false, partial: false,
      successes: 0, totalPeriods: 0, periods: [], employees: null, errors,
    });
    process.exitCode = 1;
    return;
  }

  const full = process.argv.includes('--full');
  const months = getTargetPeriods(new Date(), { full });
  log(
    `К обновлению: ${months.map((m) => monthLabel(m.year, m.month)).join(', ') || 'нет периодов'}` +
    `${full ? ' (полное обновление 3 месяцев)' : ' (текущий месяц + отсутствующие в истории)'}`,
  );
  progress({ step: 'Подключение к Saby…', done: 0, total: months.length });

  let orgSource = null; // ответ Saby для актуального реестра (последний успешный месяц)

  for (let i = 0; i < months.length; i += 1) {
    const { year, month, key } = months[i];
    const label = monthLabel(year, month);
    progress({ step: `${label}: запрос к Saby…`, done: i, total: months.length });

    try {
      const data = await fetchSabyTimetable({
        parentId: SABY_ROOT_DEPT_ID,
        visibleRoot: SABY_ROOT_DEPT_ID,
        startDate: `${key}-01`,
        days: daysInMonth(year, month),
        cookies,
        onRetry: (err, attempt) => log(`${label}: повтор ${attempt} (${err.message})`),
      });
      const capturedAt = new Date().toISOString();
      const snapshot = extractPeriodSnapshot(data, { year, month, capturedAt, source: 'saby' });
      const saved = saveViolationSnapshot(snapshot);
      orgSource = buildOrgSnapshot(data, { capturedAt });
      periodResults.push({
        key, label, ok: true, totalEvents: snapshot.totalEvents,
        byCategory: snapshot.byCategory, deptCount: snapshot.deptStats.length,
        snapshotAdded: saved.added, snapshotFile: saved.file,
      });
      log(`${label}: ${snapshot.totalEvents} событий, подразделений ${snapshot.deptStats.length}${saved.added ? ' · новый снимок' : ' · без изменений'}`);
      progress({ step: `${label}: ${snapshot.totalEvents} событий`, done: i + 1, total: months.length });
    } catch (err) {
      const message = `${label}: ${err.message}`;
      errors.push(message);
      periodResults.push({ key, label, ok: false, error: err.message });
      log(`${message}`);
      progress({ step: `${label}: ошибка`, done: i + 1, total: months.length });
    }

    if (i < months.length - 1) await sleep(350);
  }

  let employeesInfo = null;
  if (orgSource) {
    const saved = saveEmployeesSnapshot(orgSource);
    employeesInfo = {
      total: orgSource.total,
      groups: orgSource.groups.length,
      added: saved.added,
      file: saved.file,
      syncedAt: orgSource.syncedAt,
    };
    log(`Реестр сотрудников: ${orgSource.total} чел., групп ${orgSource.groups.length}${saved.added ? ' · новый снимок' : ' · без изменений'}`);
  }

  // Нарушения рабочего графика: обновляем сегодняшний день и добираем
  // отсутствующие дни за последнюю неделю (уже собранные прошедшие дни не трогаем).
  let scheduleInfo = null;
  try {
    const dates = recentMskDates(7);
    progress({
      step: 'Нарушения графика: сбор активности сотрудников…',
      done: months.length,
      total: months.length + 2,
    });
    const scheduleResults = await collectScheduleViolations({
      dates,
      cookies,
      log,
      onProgress: ({ date, done, total }) => {
        progress({
          step: `Нарушения графика ${date}: ${done}/${total}`,
          done: months.length,
          total: months.length + 2,
        });
      },
    });
    const collected = scheduleResults.filter((r) => !r.skipped);
    scheduleInfo = {
      dates: scheduleResults.map((r) => r.date),
      updated: collected.map((r) => ({ date: r.date, totals: r.totals })),
    };
  } catch (err) {
    log(`Нарушения графика: не удалось обновить (${err?.message || err})`);
  }

  progress({ step: 'Пересборка датасета…', done: months.length + 1, total: months.length + 2 });
  const build = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-data.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (build.stdout) {
    for (const line of build.stdout.split(/\r?\n/).filter(Boolean)) log(line);
  }
  if (build.status !== 0) {
    const msg = (build.stderr || build.stdout || 'неизвестная ошибка').trim().slice(0, 300);
    errors.push(`Пересборка датасета: ${msg}`);
    log(`Ошибка пересборки датасета: ${msg}`);
  }

  const successes = periodResults.filter((p) => p.ok).length;
  const ok = successes > 0 && errors.length === 0;
  const partial = successes > 0 && errors.length > 0;
  const state = {
    startedAt,
    finishedAt: new Date().toISOString(),
    ok,
    partial,
    successes,
    totalPeriods: months.length,
    periods: periodResults,
    employees: employeesInfo,
    schedule: scheduleInfo,
    errors,
  };
  writeSabyState(state);
  progress({
    step: ok ? 'Готово' : partial ? 'Готово (частично)' : 'Ошибка синхронизации',
    done: months.length + 2,
    total: months.length + 2,
  });

  if (!successes) process.exitCode = 1;
}

main().catch((err) => {
  try {
    writeSabyState({
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      ok: false, partial: false, successes: 0, totalPeriods: 0, periods: [], employees: null,
      errors: [err?.message || String(err)],
    });
  } catch {
    // ignore
  }
  console.error(`[saby] Критическая ошибка: ${err?.stack || err}`);
  process.exitCode = 1;
});
