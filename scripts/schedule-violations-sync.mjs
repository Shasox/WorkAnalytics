#!/usr/bin/env node
/**
 * Сбор анализа нарушений рабочего графика из Saby.
 *
 * Примеры:
 *   npm run schedule:sync                    # сегодня (и недостающие дни за 7 дней)
 *   npm run schedule:sync -- --days=7        # последние 7 календарных дней
 *   npm run schedule:sync -- --date=2026-12-16 --force
 *   npm run schedule:sync -- --from=2026-12-01 --to=2026-12-17
 *
 * Результаты сохраняются в data/history/schedule-violations/<day>.json
 * и затем пересобирается public/data/dataset.json.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { ROOT } from './history.mjs';
import {
  collectScheduleViolations, recentMskDates,
} from './schedule-violations.mjs';

function parseArgs(argv) {
  const out = { dates: [], days: null, from: null, to: null, force: false, rebuild: true, concurrency: 6 };
  for (const arg of argv) {
    if (arg === '--force') out.force = true;
    else if (arg === '--no-rebuild') out.rebuild = false;
    else if (arg.startsWith('--days=')) out.days = Math.max(1, Math.min(60, Number(arg.split('=')[1]) || 1));
    else if (arg.startsWith('--date=')) out.dates.push(arg.slice('--date='.length));
    else if (arg.startsWith('--from=')) out.from = arg.slice('--from='.length);
    else if (arg.startsWith('--to=')) out.to = arg.slice('--to='.length);
    else if (arg.startsWith('--concurrency=')) out.concurrency = Math.max(1, Math.min(12, Number(arg.split('=')[1]) || 6));
  }
  return out;
}

function datesFromRange(from, to) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  const out = [];
  for (let t = start; t <= end; t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let dates;
  if (args.dates.length) dates = args.dates;
  else if (args.from && args.to) dates = datesFromRange(args.from, args.to);
  else if (args.days) dates = recentMskDates(args.days);
  else dates = recentMskDates(7); // прошедшие уже собранные дни пропускаются, сегодня обновляется

  const results = await collectScheduleViolations({
    dates,
    force: args.force,
    concurrency: args.concurrency,
    log: (line) => console.log(`[schedule] ${line}`),
    onProgress: ({ done, total }) => {
      if (done === total || done % 20 === 0) {
        console.log(`PROGRESS ${JSON.stringify({ step: `Нарушения графика: ${done}/${total}`, done, total })}`);
      }
    },
  });

  if (args.rebuild) {
    console.log('[schedule] Пересборка датасета…');
    const build = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-data.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    if (build.stdout) process.stdout.write(build.stdout);
    if (build.stderr) process.stderr.write(build.stderr);
    if (build.status !== 0) process.exitCode = 1;
  }

  const failed = results.filter((r) => !r.skipped && Number(r.totals?.errors) >= 218).length;
  if (failed && failed === results.filter((r) => !r.skipped).length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[schedule] Ошибка: ${err?.stack || err}`);
  process.exitCode = 1;
});
