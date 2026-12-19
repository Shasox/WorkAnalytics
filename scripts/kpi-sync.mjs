#!/usr/bin/env node
/**
 * Синхронизация KPI-показателей FG и CSAT из раздела Saby
 * «KPI → По сотрудникам» (схема 4893).
 *
 * Страница https://online.saby.ru/page/kpi-employees?scheme=4893
 * отдаёт серверный HTML с таблицей сотрудников. Колонки находятся по их
 * свойствам в шапке:
 *   7658 — «Результат аудита» (FG);
 *   8751 — «Оценка клиента по 1 линии» (CSAT).
 *
 * Строки-группы (например, «Лебедев Алексей (стажеры)») не являются
 * сотрудниками и в расчёт не попадают. Один сотрудник может встречаться в
 * нескольких группах — объединяем по ID и усредняем числовые значения.
 *
 * Результат сохраняется в data/kpi/latest.json и в дневную историю
 * data/history/kpi/<YYYY-MM-DD>.json (дата по МСК). Cookies не логируются.
 *
 * Запуск вручную: npm run kpi:sync (затем пересобирает dataset.json).
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DATA_DIR, HISTORY_DIR, ROOT, readJsonFile, writeJsonFile,
} from './history.mjs';
import { loadSabyCookies } from './saby-client.mjs';
import { mskStamp } from './shifts.mjs';

export const KPI_PAGE_URL = 'https://online.saby.ru/page/kpi-employees?scheme=4893';
export const KPI_SCHEME_ID = 4893;
export const KPI_FG_PROP = '7658';
export const KPI_CSAT_PROP = '8751';
export const KPI_FG_THRESHOLD = 90;
export const KPI_CSAT_THRESHOLD = 4.5;

/**
 * Колонки KPI-схемы 4893 (по data-property в шапке таблицы Saby).
 * FG и CSAT — ключевые показатели МПСП; остальные сохраняются в снимке
 * как дополнительные KPI-показатели сотрудника и показываются в его карточке.
 */
export const KPI_COLUMNS = [
  { prop: '14692', key: 'norm', label: 'Выполнение нормы 1 линии', unit: '%' },
  { prop: '4797', key: 'bonusOver', label: 'Премия за перевыполнение', unit: '₽' },
  { prop: '2666', key: 'lineTime', label: 'Время работы в линии', unit: '%' },
  { prop: '5580', key: 'longCalls', label: 'Длительные звонки на 1 линии', unit: '%' },
  { prop: '17316', key: 'chats20', label: 'Чаты не дольше 20 минут с момента взятия', unit: '%' },
  { prop: '16374', key: 'overdueChats', label: 'Просроченные чаты по 1 линии', unit: '%' },
  { prop: '4798', key: 'aboveNorm', label: 'Закрытых обращений сверх нормы 1 линии', unit: 'шт.' },
  { prop: '16344', key: 'transferred2l', label: 'Передано обращений на 2 линию', unit: '%' },
  { prop: '7658', key: 'fg', label: 'Результат аудита (FG)', unit: '' },
  { prop: '8751', key: 'csat', label: 'Оценка клиента по 1 линии (CSAT)', unit: '' },
  { prop: '14910', key: 'missedCalls', label: 'Количество пропущенных звонков', unit: '' },
  { prop: '2006', key: 'bonusOrders', label: 'Бонус за работу по нарядам', unit: '₽' },
  { prop: '16513', key: 'normShare', label: 'Доля сотрудников с выполненной нормой 1 линии', unit: '%' },
];
const KPI_COLUMN_BY_PROP = new Map(KPI_COLUMNS.map((c) => [c.prop, c]));

export const KPI_DIR = path.join(DATA_DIR, 'kpi');
export const KPI_LATEST_FILE = path.join(KPI_DIR, 'latest.json');
export const KPI_HISTORY_DIR = path.join(HISTORY_DIR, 'kpi');
export const KPI_SYNC_STATE_FILE = path.join(DATA_DIR, 'kpi-sync-state.json');

const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function log(message) {
  console.log(`[kpi] ${message}`);
}

function errorText(err) {
  return String(err?.message || err || 'неизвестная ошибка').replace(/\s+/g, ' ').slice(0, 300);
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#x2F;/g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#x2F;/g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

/** Числовое значение из ячейки KPI (пустая ячейка → null). */
function parseCellNumber(cellHtml) {
  const text = stripHtml(cellHtml).replace(/\u00a0/g, ' ').trim();
  if (!text) return null;
  // «3 480 .00» / «25.12 %» → «3480.00» / «25.12%»
  const compact = text
    .replace(/(\d)\s+(?=[.,]\d)/g, '$1')
    .replace(/\s+/g, '');
  const m = /-?\d+(?:[.,]\d+)?/.exec(compact);
  if (!m) return null;
  const n = Number(m[0].replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/** Имя сотрудника из ячейки персоны (title у span ФИО). */
function parsePersonName(nameCellHtml) {
  const tag = /<span\b[^>]*data-qa="person-Information__fio"[^>]*>/i.exec(nameCellHtml || '');
  if (!tag) return '';
  const title = /\btitle="([^"]*)"/i.exec(tag[0]);
  if (title) return decodeEntities(title[1]);
  const after = nameCellHtml.slice(tag.index + tag[0].length);
  return stripHtml(after.split(/<\/span>/i)[0] || '');
}

/** Корневое подразделение KPI-схемы (root в состоянии страницы). */
function parseRootFromHtml(html) {
  const m = /"root":"(\d+)"/.exec(String(html || ''));
  return m ? m[1] : null;
}

function parsePeriodFromHtml(html) {
  const fallbackMonth = mskStamp().day.slice(0, 7);
  const fallback = {
    dateStart: `${fallbackMonth}-01`,
    dateEnd: mskStamp().day,
  };
  const anchor = html.indexOf('"writeRights":{"indicators"');
  if (anchor < 0) return fallback;
  const seg = html.slice(anchor, anchor + 2500);
  const dates = [...seg.matchAll(/ISO:(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]);
  if (dates.length >= 2) return { dateStart: dates[0], dateEnd: dates[1] };
  return fallback;
}

/**
 * Разбирает HTML страницы KPI и возвращает сотрудников с FG и CSAT.
 * Бросает ошибку, если таблица/колонки не найдены — вызывающий код сохраняет
 * предыдущий снимок и не портит расчёт МПСП.
 */
export function parseKpiEmployeesHtml(html) {
  const text = String(html || '');
  if (!text) throw new Error('Пустой ответ KPI-страницы');

  const itemsIdx = text.indexOf('data-qa="items-container"');
  if (itemsIdx < 0) {
    throw new Error('На KPI-странице не найдена таблица сотрудников (возможно, истекла сессия Saby)');
  }

  // Порядок колонок в шапке таблицы (data-property у кнопок сортировки).
  const headerStart = Math.max(0, text.lastIndexOf('data-qa="header"', itemsIdx));
  const headerArea = text.slice(headerStart, itemsIdx);
  const rawColumns = [];
  for (const m of headerArea.matchAll(/data-property="(\d+)"/g)) {
    if (!rawColumns.some((c) => c.prop === m[1])) rawColumns.push({ prop: m[1], index: m.index });
  }
  const columnDefs = rawColumns.map((col, i) => {
    const known = KPI_COLUMN_BY_PROP.get(col.prop);
    if (known) return known;
    const seg = headerArea.slice(col.index, i + 1 < rawColumns.length ? rawColumns[i + 1].index : headerArea.length);
    const title = decodeEntities(/\btitle="([^"]*)"/.exec(seg)?.[1] || '');
    return {
      prop: col.prop,
      key: `kpi${col.prop}`,
      label: title.split(' / ')[0].trim() || `Показатель ${col.prop}`,
      unit: '',
    };
  });
  const fgIndex = columnDefs.findIndex((c) => c.prop === KPI_FG_PROP);
  const csatIndex = columnDefs.findIndex((c) => c.prop === KPI_CSAT_PROP);
  if (fgIndex < 0 || csatIndex < 0) {
    throw new Error('В KPI-таблице не найдены колонки FG (7658) и/или CSAT (8751)');
  }

  const endSearch = text.indexOf('data-qa="loading-trigger-bottom"', itemsIdx);
  const area = text.slice(itemsIdx, endSearch > itemsIdx ? endSearch : Math.min(text.length, itemsIdx + 1_500_000));
  const parts = area.split(/(?=<div tabindex="0" class="[^"]*controls-ListView__itemV[^"]*" item-key=")/);
  const byPerson = new Map();
  const groupRows = [];
  let employeeRows = 0;

  for (const part of parts.slice(1)) {
    const key = /item-key="([^"]+)"/.exec(part)?.[1];
    if (!key) continue;
    const parent = /item-parent-key="([^"]+)"/.exec(part)?.[1] || '';
    const cells = part.split(/(?=<div class="controls-GridReact__cell [^"]*" data-qa="cell">)/);
    const cellHtml = cells.slice(1);
    if (cellHtml.length < 3) continue;

    // cellHtml[0] — чекбокс, cellHtml[1] — имя/группа, далее колонки как в шапке.
    const nameCell = cellHtml[1] || '';
    const hasPerson = /data-qa="person-Information__fio"/i.test(nameCell);
    const isEmployee = key.includes(',') && hasPerson;

    // Значения всех колонок строки: ключ показателя → число (пустые пропускаем).
    const rowValues = new Map();
    for (let ci = 0; ci < columnDefs.length; ci += 1) {
      const val = parseCellNumber(cellHtml[ci + 2] || '');
      if (val != null) rowValues.set(columnDefs[ci].key, val);
    }
    const fg = rowValues.has('fg') ? rowValues.get('fg') : null;
    const csat = rowValues.has('csat') ? rowValues.get('csat') : null;

    if (!isEmployee) {
      const groupNameMatch = /kpi-statistics-departmentName[^>]*>([\s\S]*?)<\/div>/i.exec(nameCell);
      groupRows.push({
        id: key,
        parent,
        name: groupNameMatch ? stripHtml(groupNameMatch[1]) : stripHtml(nameCell),
        fg,
        csat,
      });
      continue;
    }

    employeeRows += 1;
    const name = parsePersonName(nameCell) || stripHtml(nameCell);
    const personId = key.split(',')[0];
    let entry = byPerson.get(personId);
    if (!entry) {
      entry = { id: personId, name, valueMap: new Map(), memberships: [] };
      byPerson.set(personId, entry);
    }
    if (!entry.name && name) entry.name = name;
    for (const [valueKey, value] of rowValues.entries()) {
      if (!entry.valueMap.has(valueKey)) entry.valueMap.set(valueKey, []);
      entry.valueMap.get(valueKey).push(value);
    }
    entry.memberships.push({
      key,
      parent,
      ...(fg != null ? { fg } : {}),
      ...(csat != null ? { csat } : {}),
    });
  }

  if (!employeeRows) {
    throw new Error('В KPI-таблице не найдено строк сотрудников');
  }

  const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
  const employees = [...byPerson.values()]
    .map((p) => {
      const fg = avg(p.valueMap.get('fg') || []);
      const csat = avg(p.valueMap.get('csat') || []);
      // Дополнительные KPI-показатели строки (всё, кроме FG и CSAT, которые
      // вынесены в ключевые поля и участвуют в расчёте МПСП).
      const indicators = [];
      for (const def of columnDefs) {
        if (def.key === 'fg' || def.key === 'csat') continue;
        const values = p.valueMap.get(def.key) || [];
        if (!values.length) continue;
        indicators.push({
          key: def.key,
          label: def.label,
          value: round2(avg(values)),
          unit: def.unit || '',
        });
      }
      return {
        id: p.id,
        name: p.name,
        fg: fg != null ? round2(fg) : null,
        csat: csat != null ? round2(csat) : null,
        indicators,
        memberships: p.memberships,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'ru'));

  return {
    period: parsePeriodFromHtml(text),
    rootId: parseRootFromHtml(text),
    employees,
    meta: {
      groupRows: groupRows.length,
      employeeRows,
      uniqueEmployees: employees.length,
      columns: columnDefs.length,
    },
  };
}

/** Сводка FG/CSAT по сотрудникам: доля сотрудников с FG > 90 и CSAT > 4,5. */
export function summarizeKpiEmployees(employees) {
  const list = Array.isArray(employees) ? employees : [];
  const fgValues = list.map((e) => e?.fg).filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
  const csatValues = list.map((e) => e?.csat).filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
  const fgMet = fgValues.filter((v) => v > KPI_FG_THRESHOLD).length;
  const csatMet = csatValues.filter((v) => v > KPI_CSAT_THRESHOLD).length;
  return {
    total: list.length,
    fg: {
      count: fgValues.length,
      met: fgMet,
      below: fgValues.length - fgMet,
      share: fgValues.length ? round2((fgMet / fgValues.length) * 100) : null,
      threshold: KPI_FG_THRESHOLD,
    },
    csat: {
      count: csatValues.length,
      met: csatMet,
      below: csatValues.length - csatMet,
      share: csatValues.length ? round2((csatMet / csatValues.length) * 100) : null,
      threshold: KPI_CSAT_THRESHOLD,
    },
  };
}

function buildSnapshot(parsed, { url = KPI_PAGE_URL } = {}) {
  return {
    schemaVersion: 1,
    source: 'saby-kpi',
    sourceUrl: url,
    schemeId: KPI_SCHEME_ID,
    rootId: parsed.rootId || null,
    fetchedAt: new Date().toISOString(),
    period: parsed.period,
    employees: parsed.employees,
    stats: summarizeKpiEmployees(parsed.employees),
    meta: parsed.meta,
  };
}

export async function fetchKpiFromSaby({ url = KPI_PAGE_URL, cookies = null } = {}) {
  const cookieMap = cookies || loadSabyCookies();
  const cookieHeader = Object.entries(cookieMap || {})
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
  const res = await fetch(url, {
    headers: {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`KPI-страница Saby вернула HTTP ${res.status}`);
  const html = await res.text();
  const parsed = parseKpiEmployeesHtml(html);
  return buildSnapshot(parsed, { url });
}

export function saveKpiSnapshot(snapshot) {
  writeJsonFile(KPI_LATEST_FILE, snapshot);
  const day = mskStamp(new Date(snapshot.fetchedAt || Date.now())).day;
  writeJsonFile(path.join(KPI_HISTORY_DIR, `${day}.json`), snapshot);
  return KPI_LATEST_FILE;
}

export function loadKpiLatest() {
  const data = readJsonFile(KPI_LATEST_FILE, null);
  if (!data || !Array.isArray(data.employees)) return null;
  return data;
}

/** Снимок KPI, сохранённый в конкретный день по МСК (для фиксации на стыке месяцев). */
export function loadKpiSnapshotForDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return null;
  const data = readJsonFile(path.join(KPI_HISTORY_DIR, `${day}.json`), null);
  if (!data || !Array.isArray(data.employees)) return null;
  return data;
}

/** Относится ли период KPI-схемы снимка к указанному дню. */
export function kpiCoversDay(snapshot, day) {
  const period = snapshot?.period;
  if (!period?.dateStart || !period?.dateEnd) return true;
  const d = String(day || '');
  return d >= period.dateStart && d <= period.dateEnd;
}

export function isKpiStale(maxAgeMs = DEFAULT_MAX_AGE_MS, now = Date.now()) {
  const data = loadKpiLatest();
  if (!data) return true;
  const t = Date.parse(data.fetchedAt || '');
  if (!Number.isFinite(t)) return true;
  if (now - t > maxAgeMs) return true;
  // После смены календарного дня (МСК) обновляем KPI сразу, не дожидаясь
  // часового интервала — чтобы закрытый день фиксировался со свежими FG/CSAT.
  return mskStamp(new Date(t)).day !== mskStamp(new Date(now)).day;
}

/**
 * Обновляет KPI-снимок из Saby и сохраняет его. При ошибке не затирает
 * предыдущий снимок и возвращает понятную ошибку вызывающему коду.
 */
export async function syncKpiFromSaby({ cookies = null, url = KPI_PAGE_URL, logSuccess = true } = {}) {
  const snapshot = await fetchKpiFromSaby({ url, cookies });
  saveKpiSnapshot(snapshot);
  writeJsonFile(KPI_SYNC_STATE_FILE, {
    ok: true,
    fetchedAt: snapshot.fetchedAt,
    period: snapshot.period,
    stats: snapshot.stats,
    error: null,
  });
  if (logSuccess) {
    const fg = snapshot.stats.fg;
    const csat = snapshot.stats.csat;
    log(
      `KPI обновлены: сотрудников ${snapshot.stats.total}, FG > ${fg.threshold} — ${fg.met} из ${fg.count}` +
      `${fg.share != null ? ` (${fg.share}%)` : ''}, CSAT > ${String(csat.threshold).replace('.', ',')} — ` +
      `${csat.met} из ${csat.count}${csat.share != null ? ` (${csat.share}%)` : ''}; период ${snapshot.period.dateStart}…${snapshot.period.dateEnd}`,
    );
  }
  return snapshot;
}

/**
 * Обновляет KPI только если снимок отсутствует или старше maxAgeMs.
 * Используется фоновым сбором чатов, чтобы не ходить на KPI-страницу каждую минуту.
 */
export async function syncKpiIfStale({
  maxAgeMs = DEFAULT_MAX_AGE_MS, cookies = null, now = Date.now(), logSuccess = true,
} = {}) {
  if (!isKpiStale(maxAgeMs, now)) {
    return { refreshed: false, snapshot: loadKpiLatest(), error: null };
  }
  try {
    const snapshot = await syncKpiFromSaby({ cookies, logSuccess });
    return { refreshed: true, snapshot, error: null };
  } catch (err) {
    const message = errorText(err);
    // Ошибку KPI не считаем критичной для сбора чатов: старый снимок остаётся.
    writeJsonFile(KPI_SYNC_STATE_FILE, {
      ok: false,
      fetchedAt: new Date().toISOString(),
      error: message,
      previousFetchedAt: loadKpiLatest()?.fetchedAt || null,
    });
    return { refreshed: false, snapshot: loadKpiLatest(), error: message };
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    try {
      await syncKpiFromSaby();
      const build = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-data.mjs')], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      if (build.stdout) process.stdout.write(build.stdout);
      if (build.stderr) process.stderr.write(build.stderr);
      if (build.status !== 0) process.exitCode = build.status || 1;
    } catch (err) {
      const message = errorText(err);
      try {
        writeJsonFile(KPI_SYNC_STATE_FILE, {
          ok: false,
          fetchedAt: new Date().toISOString(),
          error: message,
          previousFetchedAt: loadKpiLatest()?.fetchedAt || null,
        });
      } catch { /* ignore */ }
      console.error(`[kpi] Ошибка синхронизации KPI: ${message}`);
      process.exitCode = 1;
    }
  })();
}
