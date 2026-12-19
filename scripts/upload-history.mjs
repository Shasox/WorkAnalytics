/**
 * Загрузка и анализ исторических данных из XML / XLS(X).
 *
 * Поддерживаемые форматы:
 *   - XML: таблицы Excel 2003 (SpreadsheetML), а также произвольный XML со
 *     списком однотипных записей (строка = запись, теги/атрибуты = колонки);
 *   - XLS/XLSX: бинарные книги Excel и текстовые .xls (HTML/CSV/XML-экспорт);
 *   - CSV/TSV (если файл пришёл с таким расширением).
 *
 * Файл разбирается в таблицы, определяется схема колонок (дата/время, оператор,
 * линия, счётчики чатов). Если схема похожа на срезы операторов (как
 * chats_stats.csv/xlsx), строки нормализуются в снимки и сохраняются в
 * data/uploads/imported — sync-data подхватывает их в дашборд как исторические
 * данные. Любая загрузка (успешная или с ошибкой) пишется в data/upload-logs.jsonl.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import XLSX from 'xlsx';
import { XMLParser } from 'fast-xml-parser';
import { DATA_DIR, ROOT, pad2, readJsonFile, writeJsonFile } from './history.mjs';
import { CHAT_LINES, getChatLine } from './chats-line.mjs';
import {
  PRINTED_CHAT_LIST_MISSING_FIELDS,
  buildPrintedChatListImport,
  resolvePrintedChatRoles,
} from './printed-chat-list.mjs';

export const UPLOADS_DIR = path.join(ROOT, 'data', 'uploads');
export const IMPORTED_DIR = path.join(UPLOADS_DIR, 'imported');
export const UPLOAD_LOG_FILE = path.join(DATA_DIR, 'upload-logs.jsonl');
const UPLOAD_LOG_LIMIT = 1000;

/* ------------------------------------------------------------------ */
/*  Лог загрузок / отчётов                                             */
/* ------------------------------------------------------------------ */

export function readUploadLogs(limit = 500) {
  try {
    const lines = fs.readFileSync(UPLOAD_LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-limit).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean).reverse();
  } catch {
    return [];
  }
}

export function appendUploadLog(entry) {
  try {
    fs.mkdirSync(path.dirname(UPLOAD_LOG_FILE), { recursive: true });
    fs.appendFileSync(UPLOAD_LOG_FILE, `${JSON.stringify(entry)}\n`, 'utf8');
    const lines = fs.readFileSync(UPLOAD_LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
    if (lines.length > UPLOAD_LOG_LIMIT + 200) {
      fs.writeFileSync(UPLOAD_LOG_FILE, `${lines.slice(-UPLOAD_LOG_LIMIT).join('\n')}\n`, 'utf8');
    }
  } catch {
    // ошибка записи лога не должна ломать загрузку
  }
}

/* ------------------------------------------------------------------ */
/*  Разбор файла в таблицы                                             */
/* ------------------------------------------------------------------ */

function decodeTextBuffer(buffer) {
  if (!buffer || !buffer.length) return '';
  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
    return buffer.slice(2).toString('utf16le');
  }
  if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
    const swapped = Buffer.from(buffer.slice(2));
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const t = swapped[i]; swapped[i] = swapped[i + 1]; swapped[i + 1] = t;
    }
    return swapped.toString('utf16le');
  }
  if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
    return buffer.slice(3).toString('utf8');
  }
  return buffer.toString('utf8');
}

function cleanHeader(value, fallbackIndex = 0) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s || `Колонка ${fallbackIndex + 1}`;
}

function dedupeHeaders(headers) {
  const seen = new Map();
  return headers.map((h, i) => {
    const base = cleanHeader(h, i);
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    return count ? `${base} (${count + 1})` : base;
  });
}

function matrixToTable(name, matrix) {
  const rows = (matrix || []).map((r) => (Array.isArray(r) ? r : [r]));
  const nonEmpty = rows.filter((r) => r.some((c) => String(c ?? '').trim() !== ''));
  if (!nonEmpty.length) return null;
  let headerIdx = 0;
  let bestScore = -1;
  nonEmpty.slice(0, 10).forEach((row, idx) => {
    const score = row.filter((c) => typeof c === 'string' && c.trim() && !/^-?\d+([.,]\d+)?$/.test(c.trim())).length;
    if (score > bestScore) {
      bestScore = score;
      headerIdx = idx;
    }
  });
  const headerRow = nonEmpty[headerIdx] || [];
  const headers = dedupeHeaders(headerRow.map((c, i) => cleanHeader(c, i)));
  const dataRows = [];
  for (let i = headerIdx + 1; i < nonEmpty.length; i += 1) {
    const raw = nonEmpty[i];
    if (!raw.some((c) => String(c ?? '').trim() !== '')) continue;
    const obj = {};
    let nonEmptyCells = 0;
    headers.forEach((h, cIdx) => {
      const val = raw[cIdx] ?? '';
      if (String(val).trim() !== '') nonEmptyCells += 1;
      obj[h] = val;
    });
    if (nonEmptyCells) dataRows.push(obj);
  }
  if (!dataRows.length) return null;
  return {
    name: name || 'Лист 1',
    headers,
    rows: dataRows,
    rawRows: nonEmpty.map((r) => r.map((c) => normalizeCellValue(c))),
  };
}

function normalizeCellValue(v) {
  if (v == null) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (v instanceof Date) return v.toISOString();
  return String(v).replace(/\u00A0/g, ' ').trim();
}

function columnLetterIndex(ref) {
  const m = /^([A-Z]+)/i.exec(String(ref || '').trim());
  if (!m) return 0;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, n - 1);
}

function parseSpreadsheetXmlRows(workbook) {
  const sheets = Array.isArray(workbook?.Worksheet) ? workbook.Worksheet : (workbook?.Worksheet ? [workbook.Worksheet] : []);
  const tables = [];
  sheets.forEach((sheet, sIdx) => {
    const rows = [];
    const rowNodes = sheet?.Table?.Row ? (Array.isArray(sheet.Table.Row) ? sheet.Table.Row : [sheet.Table.Row]) : [];
    for (const row of rowNodes) {
      const cells = Array.isArray(row?.Cell) ? row.Cell : (row?.Cell ? [row.Cell] : []);
      const arr = [];
      let nextIdx = 0;
      for (const cell of cells) {
        const attrs = cell?.['@_'] && typeof cell['@_'] === 'object' ? cell['@_'] : {};
        const idxAttr = attrs['ss:Index'] ?? attrs.Index ?? cell?.['@_Index'];
        const explicit = idxAttr != null ? Number(idxAttr) - 1 : null;
        if (Number.isFinite(explicit) && explicit >= 0) nextIdx = explicit;
        const data = cell?.Data;
        let value = '';
        if (Array.isArray(data)) {
          value = data.map((d) => (typeof d === 'object' ? (d['#text'] ?? '') : d)).join('');
        } else if (data && typeof data === 'object') {
          value = data['#text'] ?? '';
        } else if (data != null) {
          value = data;
        }
        arr[nextIdx] = value;
        nextIdx += 1;
      }
      if (arr.some((c) => String(c ?? '').trim() !== '')) rows.push(arr);
    }
    const table = matrixToTable(sheet?.['@_Name'] || sheet?.Name || `Лист ${sIdx + 1}`, rows);
    if (table) tables.push(table);
  });
  return tables;
}

function flattenXmlValue(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(flattenXmlValue).join(' ');
  if (typeof v === 'object') {
    if ('#text' in v) return String(v['#text'] ?? '');
    const parts = [];
    for (const [k, val] of Object.entries(v)) {
      if (k.startsWith('@_')) parts.push(`${k.slice(2)}=${flattenXmlValue(val)}`);
      else parts.push(flattenXmlValue(val));
    }
    return parts.filter(Boolean).join(' ').trim();
  }
  return String(v);
}

function xmlRecordToRow(record) {
  const row = {};
  if (!record || typeof record !== 'object') return row;
  for (const [k, v] of Object.entries(record)) {
    if (k.startsWith('@_')) {
      if (v != null && typeof v !== 'object') row[k.slice(2)] = flattenXmlValue(v);
    } else if (!Array.isArray(v) && v && typeof v === 'object') {
      const flat = flattenXmlValue(v);
      if (flat) row[k] = flat;
    } else if (Array.isArray(v)) {
      const flat = v.map(flattenXmlValue).filter(Boolean).join(', ');
      if (flat) row[k] = flat;
    } else if (v != null) {
      row[k] = flattenXmlValue(v);
    }
  }
  return row;
}

function parseGenericXmlTables(parsed) {
  const candidates = [];
  const walk = (node, depth, name) => {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) {
      if (node.length && node.some((item) => item && typeof item === 'object')) {
        const rows = node.map(xmlRecordToRow).filter((r) => Object.values(r).some((v) => String(v).trim() !== ''));
        const cols = new Set();
        for (const r of rows) for (const k of Object.keys(r)) cols.add(k);
        if (rows.length >= 1 && cols.size >= 2) {
          candidates.push({ name: name || 'Данные', rows, headers: [...cols], rawRows: rows.map((r) => [...cols].map((c) => r[c] ?? '')) });
        }
      }
      return;
    }
    for (const [k, v] of Object.entries(node)) walk(v, depth + 1, k);
  };
  walk(parsed, 0, 'root');
  if (!candidates.length) return [];
  candidates.sort((a, b) => (b.rows.length * b.headers.length) - (a.rows.length * a.headers.length));
  return candidates.slice(0, 3);
}

function parseXmlBuffer(buffer) {
  const text = decodeTextBuffer(buffer);
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true,
    removeNSPrefix: true,
    allowBooleanAttributes: true,
  });
  const parsed = parser.parse(text);
  const tables = [];
  // Excel 2003 SpreadsheetML (с обёрткой Worksheets и без неё)
  const workbook = parsed?.Workbook?.Worksheets || parsed?.Workbook;
  if (workbook?.Worksheet) {
    tables.push(...parseSpreadsheetXmlRows(workbook));
  }
  if (tables.length) return tables;
  // HTML-таблицы, сохранённые как .xml/.xls
  if (/<table[\s>]/i.test(text)) {
    const htmlTables = parseHtmlTables(text);
    if (htmlTables.length) return htmlTables;
  }
  return parseGenericXmlTables(parsed);
}

function parseHtmlTables(text) {
  const tables = [];
  const tableRegex = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tMatch;
  while ((tMatch = tableRegex.exec(text))) {
    const rows = [];
    const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rMatch;
    while ((rMatch = trRegex.exec(tMatch[1]))) {
      const cells = [];
      const cellRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let cMatch;
      while ((cMatch = cellRegex.exec(rMatch[1]))) {
        const val = cMatch[1]
          .replace(/<br\s*\/?>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/gi, ' ')
          .replace(/&amp;/gi, '&')
          .replace(/&lt;/gi, '<')
          .replace(/&gt;/gi, '>')
          .replace(/&quot;/gi, '"')
          .replace(/\s+/g, ' ')
          .trim();
        cells.push(val);
      }
      if (cells.some((c) => String(c).trim() !== '')) rows.push(cells);
    }
    const table = matrixToTable(`Таблица ${tables.length + 1}`, rows);
    if (table) tables.push(table);
  }
  return tables;
}

function detectDelimiter(text) {
  const firstLines = String(text || '').split(/\r?\n/).slice(0, 5).join('\n');
  const counts = [
    [';', (firstLines.match(/;/g) || []).length],
    ['\t', (firstLines.match(/\t/g) || []).length],
    [',', (firstLines.match(/,/g) || []).length],
  ].sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ';';
}

function parseDelimitedText(text, delimiter = null) {
  const delim = delimiter || detectDelimiter(text);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; } else { inQuotes = false; }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(field.trim());
      field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field.trim());
    if (row.some((c) => c !== '')) rows.push(row);
  }
  const table = matrixToTable('Данные', rows);
  return table ? [table] : [];
}

/**
 * Матрица листа по фактическим ячейкам, а не по `!ref`: печатные формы Saby
 * иногда приходят с устаревшим/урезанным `!ref` (например, `A1:S2` при 50
 * заполненных строках), из-за чего стандартный `sheet_to_json` теряет данные.
 * Возвращаем сырые значения ячеек (даты — числа Excel), чтобы не терять секунды.
 */
function sheetToRawMatrix(sheet) {
  let maxRow = 0;
  let maxCol = 0;
  for (const key of Object.keys(sheet || {})) {
    if (!key || key[0] === '!') continue;
    const m = /^([A-Z]+)(\d+)$/i.exec(key);
    if (!m) continue;
    const rowNum = Number(m[2]);
    if (!Number.isFinite(rowNum)) continue;
    let colNum = 0;
    for (const ch of m[1].toUpperCase()) colNum = colNum * 26 + (ch.charCodeAt(0) - 64);
    if (rowNum > maxRow) maxRow = rowNum;
    if (colNum > maxCol) maxCol = colNum;
  }
  if (!maxRow || !maxCol) return [];
  const rows = [];
  for (let r = 1; r <= maxRow; r += 1) {
    const arr = new Array(maxCol).fill('');
    let hasValue = false;
    for (let c = 1; c <= maxCol; c += 1) {
      const cell = sheet[XLSX.utils.encode_cell({ r: r - 1, c: c - 1 })];
      if (!cell) continue;
      let val = cell.v;
      if (val == null) val = cell.w ?? '';
      if (val == null) val = '';
      arr[c - 1] = val;
      if (String(val).trim() !== '') hasValue = true;
    }
    if (hasValue) rows.push(arr);
  }
  return rows;
}

function parseWorkbookBuffer(buffer, filename) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  const tables = [];
  for (const sheetName of wb.SheetNames || []) {
    const sheet = wb.Sheets[sheetName];
    if (!sheet) continue;
    const matrix = sheetToRawMatrix(sheet);
    if (!matrix.length) continue;
    const table = matrixToTable(sheetName, matrix);
    if (table) tables.push(table);
  }
  return tables;
}

function parseFileToTables(filename, buffer) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const attempts = [];
  const tryParse = (label, fn) => {
    try {
      const tables = fn();
      if (tables && tables.length) return { tables, parser: label };
    } catch (err) {
      attempts.push(`${label}: ${String(err?.message || err).slice(0, 160)}`);
    }
    return null;
  };

  if (ext === '.xml') {
    const fromXml = tryParse('XML', () => parseXmlBuffer(buffer));
    if (fromXml) return { ...fromXml, attempts };
  }
  if (ext === '.xls' || ext === '.xlsx') {
    // Сначала пробуем как настоящую книгу Excel (xlsx / biff8 xls)
    const fromExcel = tryParse('Excel', () => parseWorkbookBuffer(buffer, filename));
    if (fromExcel) return { ...fromExcel, attempts };
    // Многие выгрузки «.xls» на самом деле HTML/XML/CSV — пробуем текстовые форматы
    const text = decodeTextBuffer(buffer);
    if (/^\s*</.test(text)) {
      const fromXml = tryParse('XML/HTML', () => (text.includes('<Row') || text.includes('<row')
        ? parseXmlBuffer(buffer)
        : parseHtmlTables(text)));
      if (fromXml) return { ...fromXml, attempts };
      const fromXml2 = tryParse('XML', () => parseXmlBuffer(buffer));
      if (fromXml2) return { ...fromXml2, attempts };
    }
    const fromCsv = tryParse('CSV', () => parseDelimitedText(text));
    if (fromCsv) return { ...fromCsv, attempts };
  }
  if (ext === '.csv' || ext === '.txt' || ext === '.tsv') {
    const text = decodeTextBuffer(buffer);
    const fromCsv = tryParse('CSV', () => parseDelimitedText(text));
    if (fromCsv) return { ...fromCsv, attempts };
  }
  // Последняя попытка для неизвестного расширения: текст/XML/HTML/CSV
  const text = decodeTextBuffer(buffer);
  if (/^\s*</.test(text)) {
    const fromXml = tryParse('XML/HTML', () => parseXmlBuffer(buffer));
    if (fromXml) return { ...fromXml, attempts };
  }
  const fromCsv = tryParse('CSV', () => parseDelimitedText(text));
  if (fromCsv) return { ...fromCsv, attempts };
  return { tables: [], parser: null, attempts };
}

/* ------------------------------------------------------------------ */
/*  Определение колонок и нормализация                                 */
/* ------------------------------------------------------------------ */

const normHeader = (h) => String(h ?? '')
  .toLowerCase()
  .replace(/ё/g, 'е')
  .replace(/[^a-zа-я0-9]+/g, '');

const HEADER_ALIASES = {
  datetime: ['датаивремя', 'датавремя', 'datetime', 'timestamp', 'датаичас', 'дата', 'date', 'время', 'time', 'период', 'period', 'createdat'],
  operator: ['оператор', 'сотрудник', 'фио', 'operator', 'employee', 'name', 'специалист', 'пользователь', 'автор'],
  line: ['линия', 'line', 'линиячата', 'канал', 'channel', 'очередь', 'queue', 'подразделение', 'отдел', 'dept'],
  n: ['новые', 'new', 'newcnt', 'newchats', 'новых'],
  u: ['неотвеченные', 'unanswered', 'u', 'unansweredcnt', 'ждутответа'],
  a: ['отвеченные', 'answered', 'a', 'answeredcnt'],
  w: ['в работе', 'вработе', 'in progress', 'inprogress', 'inprogresscnt', 'w', 'wip'],
  c: ['завершенные', 'завершённые', 'завершено', 'completed', 'closed', 'c', 'completedcnt', 'closedcnt', 'закрыто'],
  alert: ['алерт', 'alert', 'alerts'],
  overdue: ['просрочено', 'просроченные', 'overdue'],
  chatId: ['id', 'idчата', 'чат', 'chat', 'chatid', 'uuid', 'диалог', 'номерчата'],
  client: ['клиент', 'client', 'контрагент', 'компания', 'counterparty'],
  status: ['статус', 'status', 'состояние'],
  takenAt: ['взята', 'взят', 'taken', 'takenat', 'взятавработу', 'датавзятия'],
  closedAt: ['закрыта', 'закрыт', 'closed', 'closedat', 'датазакрытия'],
  createdAt: ['создана', 'создан', 'created', 'createdat', 'датасоздания'],
  lastMessageAt: ['последнеесообщение', 'lastmessage', 'lastmessageat', 'датапоследнегосообщения'],
  reaction: ['реакция', 'reaction', 'reactionsec', 'времяреакции'],
  iteration: ['итерация', 'iteration', 'iterationsec', 'времяитерации'],
  solution: ['решение', 'solution', 'solutionsec', 'времярешения'],
};

function resolveColumnRoles(headers) {
  const roles = {};
  const used = new Map();
  for (const header of headers) {
    const nh = normHeader(header);
    let found = null;
    for (const [role, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.some((a) => normHeader(a) === nh)) { found = role; break; }
    }
    if (!found) {
      // допускаем вхождения для составных названий вроде «Кол-во завершенных чатов»
      for (const [role, aliases] of Object.entries(HEADER_ALIASES)) {
        if (aliases.some((a) => normHeader(a).length >= 4 && nh.includes(normHeader(a)))) { found = role; break; }
      }
    }
    if (!found) continue;
    if (!used.has(found)) { roles[found] = header; used.set(found, header); }
  }
  return roles;
}

function parseNumber(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let s = String(value).replace(/\u00A0/g, ' ').trim();
  if (!s) return null;
  s = s.replace(/\s+/g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseDateValue(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const ms = value.getTime() + 3 * 60 * 60 * 1000;
    const d = new Date(ms);
    return {
      day: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
      time: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`,
    };
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 20000 && value < 80000) {
    // Серийный номер Excel (1899-12-30): локальные дата/время без сдвига зоны.
    const ms = Math.round((value - 25569) * 86400 * 1000);
    const d = new Date(ms);
    return {
      day: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
      time: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`,
    };
  }
  let s = String(value).trim().replace(/\u00A0/g, ' ');
  if (!s) return null;
  let m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?/.exec(s);
  if (m) return { day: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}:${m[6] || '00'}` };
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return { day: `${m[1]}-${m[2]}-${m[3]}`, time: '00:00:00' };
  m = /^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (m) {
    const day = `${m[3]}-${pad2(m[2])}-${pad2(m[1])}`;
    const time = `${pad2(m[4] || 0)}:${pad2(m[5] || 0)}:${pad2(m[6] || 0)}`;
    return { day, time };
  }
  m = /^(\d{1,2})[./](\d{1,2})[./](\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    const yy = Number(m[3]);
    const yyyy = yy < 70 ? 2000 + yy : 1900 + yy;
    const day = `${yyyy}-${pad2(m[2])}-${pad2(m[1])}`;
    const time = `${pad2(m[4] || 0)}:${pad2(m[5] || 0)}:${pad2(m[6] || 0)}`;
    return { day, time };
  }
  const ms = Date.parse(s.includes('T') ? s : s.replace(' ', 'T'));
  if (Number.isFinite(ms)) {
    const d = new Date(ms + 3 * 60 * 60 * 1000);
    return {
      day: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
      time: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`,
    };
  }
  if (/^\d+(\.\d+)?$/.test(s)) return parseDateValue(Number(s));
  return null;
}

function resolveLineFolder(rawLine, fallbackFolder) {
  const s = String(rawLine || '').toLowerCase();
  if (s) {
    for (const line of CHAT_LINES) {
      if (s.includes(line.folder.toLowerCase()) || s.includes(line.key.toLowerCase())) return line.folder;
      if (line.channels?.some((ch) => s === ch.toLowerCase())) return line.folder;
    }
    if (/ир|интеграц/.test(s) && /2|втор/.test(s)) return 'channel,2834853';
    if (/эдо.*бп|бп.*эдо|2л.*эдо|2.*линия.*эдо/.test(s)) return 'channel,2834849';
    if (/1.*лини|перв.*лини|1л/.test(s)) return 'channel,334073';
  }
  return fallbackFolder || CHAT_LINES[0].folder;
}

function lineNameOf(folder) {
  return (CHAT_LINES.find((l) => l.folder === folder || l.key === folder) || CHAT_LINES[0]).name;
}

function analyzeTable(table, options = {}) {
  const roles = resolveColumnRoles(table.headers);
  const printedRoles = resolvePrintedChatRoles(table.headers);
  const printedMatched = Object.keys(printedRoles).length;
  const isPrintedChatList = Boolean(
    printedRoles.date
    && printedRoles.operator
    && (printedRoles.chatUrl || printedRoles.appealId)
    && (printedRoles.closedAt || printedRoles.takenAt)
    && printedRoles.queueSec
    && printedRoles.solutionSec
    && printedMatched >= 8
  );
  if (isPrintedChatList) {
    const rows = table.rows || [];
    const dates = [];
    const operators = new Set();
    const lines = new Set();
    for (const row of rows) {
      const d = parseDateValue(row[printedRoles.date]);
      if (d) dates.push(d.day);
      const op = String(row[printedRoles.operator] ?? '').trim();
      if (op) operators.add(op);
      const line = String(row[printedRoles.operatorDept] ?? '').trim();
      if (line) lines.add(line);
    }
    dates.sort();
    return {
      roles: printedRoles,
      printedRoles,
      formType: 'printedChatList',
      counters: [],
      isSnapshotLike: false,
      dateRange: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
      operatorsCount: operators.size,
      linesCount: lines.size,
      recognizedColumns: Object.fromEntries(Object.entries(printedRoles).map(([k, v]) => [k, v])),
      detectedFields: Object.keys(printedRoles),
      missingFields: [...PRINTED_CHAT_LIST_MISSING_FIELDS],
    };
  }
  const rows = table.rows || [];
  const dates = [];
  const operators = new Set();
  const lines = new Set();
  for (const row of rows) {
    if (roles.datetime) {
      const d = parseDateValue(row[roles.datetime]);
      if (d) dates.push(d.day);
    }
    if (roles.operator) {
      const op = String(row[roles.operator] ?? '').trim();
      if (op) operators.add(op);
    }
    if (roles.line) {
      const lv = String(row[roles.line] ?? '').trim();
      if (lv) lines.add(lv);
    }
  }
  dates.sort();
  const counters = ['n', 'u', 'a', 'w', 'c'].filter((k) => roles[k]);
  const hasTime = Boolean(roles.datetime);
  const isSnapshotLike = hasTime && Boolean(roles.operator) && counters.length >= 2;
  return {
    roles,
    formType: 'table',
    counters,
    isSnapshotLike,
    dateRange: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
    operatorsCount: operators.size,
    linesCount: lines.size,
    recognizedColumns: Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, v])),
    detectedFields: Object.keys(roles),
  };
}

function normalizeSnapshotsFromTable(table, analysis, options = {}) {
  if (!analysis.isSnapshotLike) return { snapshots: [], days: [], operatorsCount: 0 };
  const { roles } = analysis;
  const fallbackFolder = resolveLineFolder(options.lineName || options.lineKey || '', options.lineKey || CHAT_LINES[0].folder);
  const grouped = new Map();
  const daySet = new Set();
  const opSet = new Set();
  for (const row of table.rows || []) {
    const dt = roles.datetime ? parseDateValue(row[roles.datetime]) : null;
    const op = roles.operator ? String(row[roles.operator] ?? '').trim() : '';
    if (!dt || !op) continue;
    const lineFolder = resolveLineFolder(roles.line ? row[roles.line] : '', fallbackFolder);
    const key = `${dt.day} ${dt.time}|${lineFolder}`;
    let snap = grouped.get(key);
    if (!snap) {
      snap = {
        day: dt.day,
        ts: `${dt.day} ${dt.time}`,
        iso: new Date(`${dt.day}T${dt.time}+03:00`).toISOString(),
        complete: true,
        source: 'upload',
        lineKey: lineFolder,
        lineName: lineNameOf(lineFolder),
        operators: [],
        queue: [],
        queueChats: [],
      };
      grouped.set(key, snap);
    }
    const num = (role) => {
      const v = roles[role] ? parseNumber(row[roles[role]]) : null;
      return v == null ? 0 : v;
    };
    const existing = snap.operators.find((o) => o.op === op);
    const rowData = {
      uuid: null,
      op,
      dept: roles.line ? '' : (options.dept || ''),
      position: '',
      n: num('n'),
      u: num('u'),
      a: num('a'),
      w: num('w'),
      c: num('c'),
      alert: roles.alert ? (String(row[roles.alert] ?? '').trim() || null) : null,
      overdue: num('overdue'),
      flag: false,
      chats: [],
      chatDetails: [],
      closedChats: [],
    };
    if (existing) {
      existing.n += rowData.n; existing.u += rowData.u; existing.a += rowData.a;
      existing.w += rowData.w; existing.c += rowData.c;
      existing.overdue += rowData.overdue;
      if (!existing.alert && rowData.alert) existing.alert = rowData.alert;
    } else {
      snap.operators.push(rowData);
    }
    daySet.add(dt.day);
    opSet.add(op);
  }
  const snapshots = [...grouped.values()].sort((a, b) => a.ts.localeCompare(b.ts) || a.lineKey.localeCompare(b.lineKey));
  return {
    snapshots,
    days: [...daySet].sort(),
    operatorsCount: opSet.size,
  };
}

/* ------------------------------------------------------------------ */
/*  Обработка загрузки                                                 */
/* ------------------------------------------------------------------ */

function safeBaseName(name) {
  const base = path.basename(String(name || 'upload')).replace(/\.[^.]+$/, '');
  return base.replace(/[^\wа-яёА-ЯЁ.-]+/g, '_').slice(0, 60) || 'upload';
}

export async function processUploadedFile({
  filename, buffer, lineKey = null, lineName = null, dept = null, enrichChatAnalysis = true,
}) {
  const ts = new Date().toISOString();
  const safeName = path.basename(String(filename || 'file'));
  const ext = path.extname(safeName).toLowerCase();
  const size = buffer?.length || 0;
  const baseLog = {
    ts,
    kind: 'upload',
    action: 'Загрузка данных',
    filename: safeName,
    ext,
    size,
    lineKey: lineKey || null,
    lineName: lineName || (lineKey ? lineNameOf(lineKey) : null),
  };
  if (!buffer || !size) {
    const error = 'Файл пустой';
    appendUploadLog({ ...baseLog, status: 400, ok: false, message: error });
    return { ok: false, status: 400, error };
  }
  if (!['.xml', '.xls', '.xlsx', '.csv', '.txt', '.tsv'].includes(ext)) {
    const error = `Формат ${ext || 'без расширения'} не поддерживается — приложите XML или XLS(X)`;
    appendUploadLog({ ...baseLog, status: 400, ok: false, message: error });
    return { ok: false, status: 400, error };
  }
  let parsed;
  try {
    parsed = parseFileToTables(safeName, buffer);
  } catch (err) {
    const error = `Не удалось разобрать файл: ${String(err?.message || err).slice(225)}`;
    appendUploadLog({ ...baseLog, status: 400, ok: false, message: error });
    return { ok: false, status: 400, error };
  }
  if (!parsed.tables.length) {
    const error = `В файле не найдено табличных данных${parsed.attempts?.length ? ` (${parsed.attempts.slice(0, 2).join('; ')})` : ''}`;
    appendUploadLog({ ...baseLog, status: 400, ok: false, message: error });
    return { ok: false, status: 400, error };
  }
  // Выбираем самую содержательную таблицу (обычно лист 1)
  const table = [...parsed.tables].sort((a, b) => (b.rows.length * b.headers.length) - (a.rows.length * a.headers.length))[0];
  const analysis = analyzeTable(table, { lineKey, lineName });
  const id = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 8)}`;
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });

  let normalized = { snapshots: [], days: [], operatorsCount: 0 };
  let printedResult = null;
  if (analysis.formType === 'printedChatList') {
    const fallbackFolder = resolveLineFolder(lineName || lineKey || '', lineKey || CHAT_LINES[0].folder);
    try {
      printedResult = await buildPrintedChatListImport({
        table,
        roles: analysis.printedRoles || analysis.roles,
        fallbackLineFolder: fallbackFolder,
        enrichChatAnalysis: enrichChatAnalysis !== false,
      });
      normalized = {
        snapshots: printedResult.snapshots,
        days: printedResult.days,
        operatorsCount: printedResult.operatorsCount,
      };
    } catch (err) {
      const error = `Не удалось обработать печатную форму «Список чатов»: ${String(err?.message || err).slice(0, 300)}`;
      appendUploadLog({ ...baseLog, status: 500, ok: false, message: error });
      return { ok: false, status: 500, error };
    }
  } else {
    normalized = normalizeSnapshotsFromTable(table, analysis, {
      lineKey,
      lineName: lineName || (lineKey ? lineNameOf(lineKey) : ''),
      dept,
    });
  }

  let importedFile = null;
  let importedSnapshots = 0;
  let importedDays = [];
  const importedChatTimings = printedResult?.timingsCount || 0;
  if (normalized.snapshots.length) {
    fs.mkdirSync(IMPORTED_DIR, { recursive: true });
    const importFile = path.join(IMPORTED_DIR, `${safeBaseName(safeName)}-${id}.json`);
    writeJsonFile(importFile, {
      id,
      filename: safeName,
      uploadedAt: ts,
      parser: parsed.parser,
      formType: analysis.formType || 'table',
      snapshots: normalized.snapshots,
      ...(printedResult?.chatTimingsByLine ? { chatTimingsByLine: printedResult.chatTimingsByLine } : {}),
    });
    importedFile = path.relative(ROOT, importFile).replace(/\\/g, '/');
    importedSnapshots = normalized.snapshots.length;
    importedDays = normalized.days;
  }

  // Сохраняем разобранные строки для анализа/аудита
  const analysisFile = path.join(UPLOADS_DIR, `${id}.json`);
  writeJsonFile(analysisFile, {
    id,
    filename: safeName,
    uploadedAt: ts,
    size,
    parser: parsed.parser,
    table: table.name,
    headers: table.headers,
    rowsCount: table.rows.length,
    rows: table.rows.slice(0, 5000),
    analysis,
    ...(printedResult ? {
      printedImport: {
        formType: 'printedChatList',
        enrichedChats: printedResult.enrichedChats,
        fallbackChats: printedResult.fallbackChats,
        canEnrich: printedResult.canEnrich,
        enrichmentErrors: printedResult.enrichmentErrors.slice(0, 100),
        missingFields: printedResult.missingFields,
        items: printedResult.items,
        rows: printedResult.printedRows,
        anomalies: printedResult.anomalies || { count: 0, days: [], rows: [] },
        escalations: {
          chats: printedResult.escalationChats || [],
          errors: printedResult.escalationErrors || [],
        },
      },
    } : {}),
    importedFile,
    importedSnapshots,
    importedDays,
  });

  const summary = {
    id,
    filename: safeName,
    parser: parsed.parser,
    tables: parsed.tables.length,
    tableName: table.name,
    rows: table.rows.length,
    columns: table.headers,
    recognizedColumns: analysis.recognizedColumns,
    detectedFields: analysis.detectedFields,
    dateRange: printedResult?.dateRange || analysis.dateRange,
    operatorsCount: normalized.operatorsCount || analysis.operatorsCount,
    linesCount: analysis.linesCount,
    isSnapshotLike: analysis.isSnapshotLike,
    formType: analysis.formType || 'table',
    missingFields: analysis.missingFields || [],
    importedSnapshots,
    importedDays,
    importedChatTimings,
    importedFile,
    ...(printedResult ? {
      printedChatList: {
        enrichedChats: printedResult.enrichedChats,
        fallbackChats: printedResult.fallbackChats,
        canEnrich: printedResult.canEnrich,
        timings: printedResult.timingsCount,
        anomaliesCount: printedResult.anomalies?.count || 0,
        anomaliesDays: printedResult.anomalies?.days || [],
        escalationsCount: (printedResult.escalationChats || []).length,
        escalationChats: printedResult.escalationChats || [],
        escalationErrors: (printedResult.escalationErrors || []).slice(0, 50),
        enrichmentErrors: printedResult.enrichmentErrors.slice(0, 50),
      },
    } : {}),
    analysisFile: path.relative(ROOT, analysisFile).replace(/\\/g, '/'),
  };
  let message;
  if (printedResult) {
    const daysText = importedDays.length
      ? `${importedDays.length} дн. (${importedDays[0]}${importedDays.length > 1 ? `–${importedDays[importedDays.length - 1]}` : ''})`
      : '—';
    const rowsCount = printedResult.rowsCount || (printedResult.acceptedRowsCount || 0) + (printedResult.anomalies?.count || 0);
    const acceptedCount = printedResult.acceptedRowsCount ?? printedResult.rowsCount;
    const anomalyCount = printedResult.anomalies?.count || 0;
    message = `Печатная форма «Список чатов»: строк ${rowsCount}, загружено чатов ${acceptedCount}, проанализировано ${printedResult.enrichedChats}`
      + `${printedResult.fallbackChats ? `, по данным формы ${printedResult.fallbackChats}` : ''}; `
      + `эскалаций на 2л ${(printedResult.escalationChats || []).length}; `
      + `загружено срезов ${importedSnapshots} за ${daysText}, таймингов чатов ${printedResult.timingsCount}`
      + `${anomalyCount ? `; пропущено строк-аномалий ${anomalyCount}` : ''}`;
  } else if (importedSnapshots > 0) {
    message = `Загружено срезов: ${importedSnapshots} за ${importedDays.length} дн. (${importedDays[0]}${importedDays.length > 1 ? `–${importedDays[importedDays.length - 1]}` : ''}), операторов ${normalized.operatorsCount}, строк ${table.rows.length}`;
  } else {
    message = `Файл проанализирован: строк ${table.rows.length}, колонок ${table.headers.length}. Схема срезов операторов не распознана — данные сохранены для анализа`;
  }
  appendUploadLog({
    ...baseLog,
    status: 200,
    ok: true,
    rows: table.rows.length,
    dateRange: summary.dateRange,
    formType: analysis.formType || 'table',
    importedSnapshots,
    importedDays,
    importedChatTimings,
    ...(printedResult ? {
      enrichedChats: printedResult.enrichedChats,
      fallbackChats: printedResult.fallbackChats,
      anomaliesCount: printedResult.anomalies?.count || 0,
      escalationsCount: (printedResult.escalationChats || []).length,
    } : {}),
    fileId: id,
    message,
  });
  const anomalyInfo = printedResult?.anomalies || null;
  if (anomalyInfo?.count > 0) {
    const anomalyDays = anomalyInfo.days || [];
    const anomalyDaysText = anomalyDays
      .map((item) => `${item.day} (${item.count})`)
      .join(', ');
    appendUploadLog({
      ...baseLog,
      ts: new Date().toISOString(),
      kind: 'anomaly',
      action: 'Аномалия загрузки',
      anomaly: true,
      anomalyType: 'upload-outliers',
      scope: 'upload',
      status: 422,
      ok: false,
      rows: anomalyInfo.count,
      dateRange: anomalyDays.length
        ? { from: anomalyDays[0].day, to: anomalyDays[anomalyDays.length - 1].day }
        : null,
      fileId: id,
      message: `Аномалия загрузки · ${safeName}: пропущено строк вне основного периода загрузки — ${anomalyInfo.count}`
        + `${anomalyDaysText ? ` (${anomalyDaysText})` : ''}; в датасет не загружены`,
    });
  }
  return {
    ok: true,
    status: 200,
    summary,
    message,
    formType: analysis.formType || 'table',
    importedSnapshots,
    importedDays,
    importedChatTimings,
    anomaliesCount: anomalyInfo?.count || 0,
    anomalies: anomalyInfo,
    escalationsCount: printedResult ? (printedResult.escalationChats || []).length : 0,
    escalationChats: printedResult?.escalationChats || [],
    analysisFile: summary.analysisFile,
    importedFile,
  };
}

export function logReportGeneration({
  filename, reportType, rangeStart, rangeEnd, rangeLabel, summary, status = 200, error = null,
}) {
  appendUploadLog({
    ts: new Date().toISOString(),
    kind: 'report',
    action: 'Выгрузка отчёта',
    filename,
    reportType,
    rangeStart,
    rangeEnd,
    rangeLabel: rangeLabel || `${rangeStart} — ${rangeEnd}`,
    status,
    ok: status < 400,
    rows: summary?.rows || summary?.totalEvents || null,
    message: error || summary?.message || `Отчёт сформирован за ${rangeLabel || `${rangeStart} — ${rangeEnd}`}`,
  });
}
