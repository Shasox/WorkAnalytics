/**
 * Анализ корректности эскалации чата на 2-ю линию по обращению Saby.
 *
 * Источники:
 *   - обращение https://online.saby.ru/doc/<uuid>: «С чем обратился клиент»,
 *     «Вид обращения» (название скрипта), «Решение», «Дополнительные рекомендации»,
 *     UUID связанного чата и комментарии в «Ленте» (ответ 2-й линии при переводе
 *     на этап «Завершение»);
 *   - скрипт Saby (SaleScripts → ScriptRoute.Read) по ScriptsIds вида обращения;
 *   - диалог чата до передачи на 2-ю линию (Consultation.EventsList, с текстами);
 *   - текст «Дополнительные рекомендации», введённый пользователем (приоритетный),
 *     либо одноимённое поле обращения / ответ 2-й линии из «Ленты».
 *
 * Анализ локальный (без внешних LLM): шаги рекомендаций сопоставляются с
 * сообщениями операторов 1л до line_transfer на 2-ю линию; определяется, до
 * какого шага дошёл 1л и на чём остановился/передал чат.
 */
import { loadSabyCookies } from './saby-client.mjs';
import { fetchChatRawEvents } from './chats-client.mjs';
import { extractChatEventData } from './chat-arrivals.mjs';
import { CHAT_LINES } from './chats-line.mjs';

const SABY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
const SABY_SERVICE_VERSION = '26.6213-98.3';
const SECOND_LINE_CHANNELS = new Set(
  CHAT_LINES.slice(1).flatMap((line) => line.channels.map((ch) => String(ch).replace(/^channel,/, ''))),
);
const DOC_CACHE_TTL_MS = 5 * 60 * 1000;
const docCache = new Map();

/* ------------------------------------------------------------------ */
/*  Разбор ссылки и загрузка обращения                                  */
/* ------------------------------------------------------------------ */

export function parseEscalationDocUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new Error('Укажите ссылку на обращение Saby');
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Некорректная ссылка на обращение');
  }
  const m = /^\/(?:doc|docs)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i.exec(url.pathname);
  if (!m) {
    throw new Error('Ожидается ссылка вида https://online.saby.ru/doc/<uuid обращения>');
  }
  const uuid = m[1].toLowerCase();
  return { uuid, url: `https://online.saby.ru/doc/${uuid}` };
}

function cookieHeaderOf(cookies) {
  return Object.entries(cookies || {}).map(([k, v]) => `${k}=${v}`).join('; ');
}

function decodeHtmlEntities(value) {
  return String(value ?? '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)));
}

function htmlToText(html) {
  const withBreaks = String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|ol|ul)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(withBreaks)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Фрагмент HTML между видимым заголовком поля и следующим заголовком. */
function fieldSectionHtml(html, label, nextLabels = []) {
  const re = new RegExp(`>\\s*${escapeRegExp(label)}\\s*<`);
  const m = re.exec(html);
  if (!m) return '';
  // Пропускаем закрывающий тег самого заголовка поля (</div> / </span>).
  const afterLabel = m.index + m[0].length;
  const closeTagEnd = html.indexOf('>', afterLabel);
  const start = closeTagEnd >= 0 ? closeTagEnd + 1 : afterLabel;
  let end = html.length;
  for (const next of nextLabels) {
    const nr = new RegExp(`>\\s*${escapeRegExp(next)}\\s*<`, 'g');
    nr.lastIndex = start;
    const nm = nr.exec(html);
    if (nm) {
      const tagStart = html.lastIndexOf('<', nm.index);
      const cut = tagStart >= start ? tagStart : nm.index;
      if (cut < end) end = cut;
    }
  }
  return html.slice(start, end);
}

function fieldText(html, label, nextLabels = []) {
  const section = fieldSectionHtml(html, label, nextLabels);
  if (!section) return '';
  return htmlToText(section).replace(/^•\s*/, '').trim();
}

function fieldListItems(html, label, nextLabels = []) {
  const section = fieldSectionHtml(html, label, nextLabels);
  if (!section) return [];
  const items = [];
  const re = /<li[^>]*>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = re.exec(section))) {
    const text = htmlToText(m[1]).trim();
    if (text) items.push(text);
  }
  return items;
}

function normalizeInlineText(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/([.!?])(?=[А-ЯЁA-Z«"])/g, '$1 ')
    .trim();
}

function extractLentaComments(html) {
  const comments = [];
  const re = /<div[^>]*data-qa="edo3-Comment__authorName-comment"[^>]*title="([^"]*)"/g;
  let m;
  while ((m = re.exec(html))) {
    const decoded = decodeHtmlEntities(m[1]).trim();
    if (!decoded) continue;
    const colon = decoded.indexOf(':');
    const author = (colon > 0 ? decoded.slice(0, colon) : '').trim();
    const text = normalizeInlineText(colon > 0 ? decoded.slice(colon + 1) : decoded);
    if (!text) continue;
    const before = html.slice(Math.max(0, m.index - 1200), m.index);
    const dates = [...before.matchAll(/data-qa="edo3-Comment__eventDate-comment"[^>]*title="([^"]+)"/g)];
    const date = dates.length ? decodeHtmlEntities(dates[dates.length - 1][1]).trim() : '';
    if (!comments.some((c) => c.author === author && c.text === text)) {
      comments.push({ author, date, text });
    }
  }
  return comments;
}

function extractChatUuidFromDocHtml(html, docUuid) {
  const docPos = html.indexOf(docUuid);
  const candidates = [];
  const reUrl = /consultations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
  const reChat = /"(?:Chat|chatUuid|ChatUuid|chat_uuid)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/g;
  for (const re of [reUrl, reChat]) {
    let m;
    while ((m = re.exec(html))) {
      const uuid = m[1].toLowerCase();
      if (uuid === docUuid) continue;
      candidates.push({ uuid, pos: m.index });
    }
  }
  if (!candidates.length) return '';
  candidates.sort((a, b) => {
    const da = docPos >= 0 ? Math.abs(a.pos - docPos) : 0;
    const db = docPos >= 0 ? Math.abs(b.pos - docPos) : 0;
    return da - db;
  });
  return candidates[0].uuid;
}

function extractScriptIdFromDocHtml(html, appealType) {
  const value = String(appealType || '').trim();
  if (!value) return '';
  let pos = 0;
  let last = -1;
  while ((pos = html.indexOf(value, pos)) >= 0) {
    last = pos;
    pos += value.length;
  }
  if (last < 0) return '';
  const chunk = html.slice(last, last + 3000);
  const m = /\["([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"\]/i.exec(chunk);
  return m ? m[1].toLowerCase() : '';
}

function extractFaqUrlFromDocHtml(html, appealType) {
  const value = String(appealType || '').trim();
  if (!value) return '';
  let pos = 0;
  let last = -1;
  while ((pos = html.indexOf(value, pos)) >= 0) {
    last = pos;
    pos += value.length;
  }
  if (last < 0) return '';
  const chunk = html.slice(last, last + 3000);
  const m = /(https:\/\/(?:online\.)?(?:saby|sbis)\.ru\/article\/[0-9a-f-]{36})/i.exec(chunk);
  return m ? m[1] : '';
}

export function parseEscalationDocHtml(html, docUuid) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const pageTitle = titleMatch ? htmlToText(titleMatch[1]) : '';
  const titleBits = /Обращение\s*№\s*(\d+)\s*от\s*([\d.]+)/i.exec(pageTitle) || [];
  const clientQuestion = normalizeInlineText(fieldText(html, 'С чем обратился клиент', ['Вид обращения']));
  const appealType = fieldText(html, 'Вид обращения', ['Решение']);
  const solution = fieldText(html, 'Решение', ['Дополнительные рекомендации']);
  const recommendationsRaw = fieldText(html, 'Дополнительные рекомендации', ['Подзадача', 'Лента', 'Заказчик', 'Исполнитель']);
  const recommendationItems = fieldListItems(html, 'Дополнительные рекомендации', ['Подзадача', 'Лента', 'Заказчик', 'Исполнитель']);
  const recommendations = recommendationItems.length
    ? recommendationItems.map((item, idx) => `${idx + 1}. ${item}`).join('\n')
    : recommendationsRaw;
  const lentaComments = extractLentaComments(html);
  const lastComment = lentaComments.length ? lentaComments[lentaComments.length - 1] : null;
  const chatUuid = extractChatUuidFromDocHtml(html, docUuid);
  const scriptId = extractScriptIdFromDocHtml(html, appealType);
  const faqUrl = extractFaqUrlFromDocHtml(html, appealType);
  return {
    docUuid,
    docUrl: `https://online.saby.ru/doc/${docUuid}`,
    title: pageTitle,
    number: titleBits[1] || '',
    date: titleBits[2] || '',
    clientQuestion,
    appealType,
    solution,
    recommendations,
    recommendationItems,
    recommendationSteps: parseStepsFromText(recommendationsRaw, recommendationItems),
    lentaComments,
    secondLineAnswer: lastComment ? lastComment.text : '',
    secondLineAuthor: lastComment ? lastComment.author : '',
    secondLineDate: lastComment ? lastComment.date : '',
    chatUuid,
    chatUrl: chatUuid ? `https://online.saby.ru/consultations/${chatUuid}` : '',
    scriptId,
    faqUrl,
  };
}

export async function fetchEscalationDoc(docUrlInput) {
  const { uuid, url } = parseEscalationDocUrl(docUrlInput);
  const cached = docCache.get(uuid);
  if (cached && Date.now() - cached.at < DOC_CACHE_TTL_MS) return cached.data;
  const cookies = loadSabyCookies();
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
      'user-agent': SABY_UA,
      cookie: cookieHeaderOf(cookies),
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    throw new Error(`Saby вернул HTTP ${res.status} при загрузке обращения`);
  }
  const html = await res.text();
  if (!/<title[^>]*>[\s\S]*?Обращение/i.test(html) && !/claims-card/i.test(html)) {
    throw new Error('Не удалось прочитать обращение: проверьте сессию Saby и ссылку');
  }
  const data = parseEscalationDocHtml(html, uuid);
  docCache.set(uuid, { at: Date.now(), data });
  return data;
}

/* ------------------------------------------------------------------ */
/*  Скрипт Saby (SaleScripts.ScriptRoute.Read)                          */
/* ------------------------------------------------------------------ */

function collectSabyFormats(node, map) {
  if (Array.isArray(node)) {
    for (const value of node) collectSabyFormats(value, map);
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (node.f != null && Array.isArray(node.s)) map.set(String(node.f), node.s);
  for (const value of Object.values(node)) collectSabyFormats(value, map);
}

function decodeSabyCells(cells, schema, formats) {
  if (!Array.isArray(cells)) return decodeSabyNode(cells, formats);
  const obj = {};
  schema.forEach((col, i) => { obj[col?.n] = decodeSabyNode(cells[i], formats); });
  return obj;
}

function decodeSabyNode(node, formats) {
  if (Array.isArray(node)) return node.map((x) => decodeSabyNode(x, formats));
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node.d) && (Array.isArray(node.s) || node.f != null)) {
    const schema = Array.isArray(node.s) ? node.s : formats.get(String(node.f));
    if (schema) {
      const isRecordset = node._type === 'recordset'
        || (/recordset/i.test(String(node._type || '')) || node._type === 'Выборка')
        || (Array.isArray(node.d[0]) && node.d.length !== schema.length);
      if (isRecordset) {
        return node.d.map((row) => (Array.isArray(row) ? decodeSabyCells(row, schema, formats) : decodeSabyNode(row, formats)));
      }
      return decodeSabyCells(node.d, schema, formats);
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 's' || k === 'f' || k === '_type') continue;
    out[k] = decodeSabyNode(v, formats);
  }
  return out;
}

/** Текст из rich-редактора Saby (JSON-массив вида ["p", {...}, "текст"]). */
export function richTextFromAny(value) {
  let v = value;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (trimmed.startsWith('[[') || trimmed.startsWith('{"') || trimmed.startsWith('[{')) {
      try { v = JSON.parse(trimmed); } catch { return trimmed.replace(/\s+/g, ' ').trim(); }
    } else {
      return trimmed.replace(/\s+/g, ' ').trim();
    }
  }
  const tags = new Set(['p', 'span', 'br', 'a', 'strong', 'em', 'b', 'i', 'u', 's', 'ol', 'ul', 'li', 'pre', 'code', 'div', 'frame', 'table', 'tr', 'td', 'th']);
  const walk = (node) => {
    if (node == null) return '';
    if (typeof node === 'string') return tags.has(node.toLowerCase()) ? '' : node;
    if (typeof node === 'number') return '';
    if (Array.isArray(node)) {
      if (typeof node[0] === 'string' && tags.has(node[0].toLowerCase())) {
        if (node[0].toLowerCase() === 'br') return ' ';
        return node.slice(1)
          .map((child) => (child && typeof child === 'object' && !Array.isArray(child) ? '' : walk(child)))
          .filter(Boolean)
          .join(' ');
      }
      return node.map(walk).filter(Boolean).join(' ');
    }
    if (typeof node === 'object') return '';
    return '';
  };
  return walk(v).replace(/\s+/g, ' ').trim();
}

export async function fetchSabyScript(scriptId) {
  const id = String(scriptId || '').trim().toLowerCase();
  if (!id) return null;
  try {
    const cookies = loadSabyCookies();
    const res = await fetch(`https://online.saby.ru/sale_scripts/service/?x_version=${SABY_SERVICE_VERSION}`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/javascript, */*; q=0.01',
        'accept-language': 'ru-RU,ru;q=0.9',
        'content-type': 'application/json; charset=UTF-8',
        origin: 'https://online.saby.ru',
        referer: 'https://online.saby.ru/',
        'user-agent': SABY_UA,
        cookie: cookieHeaderOf(cookies),
        'x-adaptive': 'false',
        'x-requested-with': 'XMLHttpRequest',
        'x-saby-appid': 'd7b1d6a5-e59d-4b03-b823-726fbdc35d09',
        'x-saby-appversion': '26.6213',
        'x-saby-cfgid': '2725babf-70e1-4f04-8e78-1b4272de7b21',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        protocol: 7,
        method: 'ScriptRoute.Read',
        params: { Client: 3, ServiceVersion: '26.6213', Params: { Uuid: id } },
        id: 1,
      }),
      signal: AbortSignal.timeout(30000),
    });
    const json = await res.json();
    if (json?.error) throw new Error(json.error.details || json.error.message || 'ошибка RPC');
    const raw = json?.result;
    if (!raw) return null;
    const formats = new Map();
    collectSabyFormats(raw, formats);
    const decoded = decodeSabyNode(raw, formats);
    const nodes = Array.isArray(decoded?.Nodes) ? decoded.Nodes : [];
    const steps = nodes
      .map((node) => ({
        name: richTextFromAny(node?.Name),
        description: richTextFromAny(node?.Description),
        order: Number.isFinite(Number(node?.Order)) ? Number(node.Order) : null,
        type: node?.Type != null ? Number(node.Type) : null,
        isFolder: Boolean(node?.IsFolder),
      }))
      .filter((step) => step.name && step.name.toLowerCase() !== 'start');
    return {
      id,
      name: richTextFromAny(decoded?.Name) || '',
      steps,
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  Чат до эскалации                                                    */
/* ------------------------------------------------------------------ */

function parseTsMs(value) {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  if (!s) return null;
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

export async function fetchChatDialogBeforeEscalation(chatUuid) {
  const uuid = String(chatUuid || '').trim().toLowerCase();
  if (!uuid) throw new Error('В обращении не найдена ссылка на чат');
  const raw = await fetchChatRawEvents({ chatUuid: uuid, includeHidden: false });
  if (!raw) throw new Error('Saby не вернул историю чата');
  const data = extractChatEventData(raw, uuid, { includeText: true });
  const events = Array.isArray(data?.events) ? data.events : [];
  const escalationIndex = events.findIndex((ev) => (
    ev?.type === 'line_transfer'
    && SECOND_LINE_CHANNELS.has(String(ev.channelResponsible ?? ''))
  ));
  const escalationEvent = escalationIndex >= 0 ? events[escalationIndex] : null;
  const before = escalationIndex >= 0 ? events.slice(0, escalationIndex) : events;
  const messageEvents = before
    .filter((ev) => ev?.type === 'message' && !ev.robot)
    .map((ev) => ({
      ...ev,
      cleanText: richTextFromAny(ev.text),
    }))
    .filter((ev) => ev.cleanText);
  const firstClientMsg = messageEvents.find((ev) => ev.name && ev.atMs != null)
    || messageEvents[0]
    || null;
  const clientPerson = firstClientMsg?.person ? String(firstClientMsg.person).toLowerCase() : '';
  const clientName = firstClientMsg?.name ? String(firstClientMsg.name).trim() : '';
  const isClientEvent = (ev) => {
    if (!ev || ev.type !== 'message' || ev.robot) return false;
    if (clientPerson && ev.person && String(ev.person).toLowerCase() === clientPerson) return true;
    return !clientPerson && clientName && ev.name === clientName;
  };
  const dialog = before
    .filter((ev) => ev?.type === 'message' || ev?.type === 'take' || ev?.type === 'line_transfer' || ev?.type === 'queue_return')
    .map((ev) => {
      if (ev.type === 'message') {
        const text = richTextFromAny(ev.text);
        if (!text) return null;
        return {
          type: 'message',
          role: isClientEvent(ev) ? 'client' : 'operator',
          author: String(ev.name || '').trim(),
          at: String(ev.at || ''),
          atMs: Number(ev.atMs) || null,
          text,
        };
      }
      if (ev.type === 'take') {
        return { type: 'take', role: 'system', author: String(ev.name || '').trim(), at: String(ev.at || ''), atMs: Number(ev.atMs) || null, text: `Взял(а) в работу: ${ev.name || 'оператор'}` };
      }
      if (ev.type === 'line_transfer') {
        return { type: 'line_transfer', role: 'system', author: '', at: String(ev.at || ''), atMs: Number(ev.atMs) || null, text: `Перенаправление в канал ${ev.channelResponsible || '—'}` };
      }
      if (ev.type === 'queue_return') {
        return { type: 'queue_return', role: 'system', author: String(ev.name || '').trim(), at: String(ev.at || ''), atMs: Number(ev.atMs) || null, text: 'Возврат в очередь' };
      }
      return null;
    })
    .filter(Boolean);
  const operatorMessages = dialog.filter((item) => item.type === 'message' && item.role === 'operator');
  const operators = [...new Set(operatorMessages.map((m) => m.author).filter(Boolean))];
  return {
    chatUuid: uuid,
    chatUrl: `https://online.saby.ru/consultations/${uuid}`,
    clientName,
    clientPerson,
    operators,
    escalationAt: escalationEvent ? String(escalationEvent.at || '') : '',
    escalationAtMs: escalationEvent ? Number(escalationEvent.atMs) || null : null,
    escalationChannel: escalationEvent ? String(escalationEvent.channelResponsible || '') : '',
    operatorMessages,
    dialog,
    eventsCount: events.length,
  };
}

/* ------------------------------------------------------------------ */
/*  Шаги и анализ                                                       */
/* ------------------------------------------------------------------ */

const STOP_WORDS = new Set([
  'для', 'при', 'или', 'его', 'ее', 'это', 'как', 'что', 'чтобы', 'вас', 'вам', 'ваш', 'ваши', 'если', 'уже',
  'после', 'перед', 'через', 'также', 'только', 'нужно', 'можно', 'будет', 'были', 'было', 'есть', 'нет',
  'она', 'они', 'оно', 'вы', 'мы', 'я', 'он', 'все', 'всю', 'всех', 'этот', 'эта', 'эти', 'того', 'тому',
  'тем', 'чем', 'кто', 'где', 'когда', 'зачем', 'почему', 'пожалуйста', 'добрый', 'день', 'здравствуйте',
  'спасибо', 'всего', 'доброго', 'свидания', 'ваш', 'вашей', 'вашей', 'данный', 'данного', 'данной', 'нужен',
  'нужна', 'нужны', 'этом', 'этого', 'этой', 'будете', 'буду', 'вами', 'него', 'нее', 'них', 'себя',
]);

const ACTION_VERBS = new Set([
  'перейд', 'перейти', 'найд', 'найти', 'установ', 'установить', 'нажм', 'нажать', 'повтор',
  'повторить', 'пришл', 'прислать', 'сделать', 'сделай', 'откр', 'открыть', 'укаж', 'указать',
  'выбер', 'выбрать', 'провер', 'проверить', 'заполн', 'заполнить', 'перезап', 'создать', 'создай',
]);

function normalizeWord(word) {
  return String(word || '').toLowerCase().replace(/ё/g, 'е');
}

function tokenize(text) {
  const words = normalizeWord(text).match(/[a-zа-я0-9]+/g) || [];
  const out = [];
  for (const w of words) {
    if (w.length < 3 || STOP_WORDS.has(w)) continue;
    out.push(w);
  }
  return [...new Set(out)];
}

function tokenMatches(a, b) {
  const x = normalizeWord(a);
  const y = normalizeWord(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const min = Math.min(x.length, y.length);
  if (min >= 4 && (x.startsWith(y) || y.startsWith(x))) return true;
  if (min >= 5 && x.slice(0, 4) === y.slice(0, 4)) return true;
  return false;
}

function extractQuotedPhrases(text) {
  const out = [];
  const re = /[«"]([^»"]+)[»"]/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const value = m[1].trim();
    if (value) out.push(value);
  }
  return out;
}

function splitNumberedText(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [];
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const numbered = [];
  for (const line of lines) {
    const m = /^(?:\d+[.)]|[•\-–—*])\s*(.+)$/.exec(line);
    if (m) numbered.push(m[1].trim());
    else if (numbered.length && /^[а-яa-z(]/.test(line) && !/^\d/.test(line)) {
      // продолжение предыдущего пункта
      numbered[numbered.length - 1] += ` ${line}`;
    }
  }
  if (numbered.length >= 2) return numbered;
  // Нумерация в одну строку: «1. ... 2. ... 3. ...»
  const inlineParts = raw.split(/(?=(?:^|\s)\d+[.)]\s+[А-ЯЁA-Zа-яёa-z«"])/).map((s) => s.trim()).filter(Boolean);
  const inline = inlineParts
    .map((s) => s.replace(/^\d+[.)]\s+/, '').trim())
    .filter((s) => s.length > 3);
  if (inline.length >= 2) return inline;
  // Предложения (если текст пришёл одной строкой без нумерации)
  const sentences = raw
    .split(/(?<=[.!?])\s*(?=[А-ЯЁA-Z])|\.(?=[А-ЯЁ])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 3);
  if (sentences.length >= 2) return sentences;
  return raw ? [raw] : [];
}

export function parseStepsFromText(text, listItems = null) {
  if (Array.isArray(listItems) && listItems.length) {
    return listItems.map((s) => String(s).trim()).filter(Boolean);
  }
  return splitNumberedText(text);
}

function scoreStepAgainstMessage(step, messageText) {
  const stepTokens = tokenize(step);
  if (!stepTokens.length) return { matched: false, score: 0, matchedTokens: [] };
  const msgTokens = tokenize(messageText);
  if (!msgTokens.length) return { matched: false, score: 0, matchedTokens: [] };
  const matchedTokens = [];
  let weightSum = 0;
  let matchedWeight = 0;
  let strongMatched = 0;
  for (const token of stepTokens) {
    const isAction = ACTION_VERBS.has(token) || ACTION_VERBS.has(token.slice(0, 6));
    const weight = isAction ? 0.5 : 1;
    weightSum += weight;
    const matched = msgTokens.some((m) => tokenMatches(token, m));
    if (matched) {
      matchedWeight += weight;
      matchedTokens.push(token);
      if (!isAction) strongMatched += 1;
    }
  }
  const quoted = extractQuotedPhrases(step);
  if (quoted.length) {
    const quotedTokens = tokenize(quoted.join(' '));
    if (quotedTokens.length) {
      const quotedMatched = quotedTokens.filter((token) => msgTokens.some((m) => tokenMatches(token, m)));
      const quotedRatio = quotedMatched.length / quotedTokens.length;
      // Ключевая фраза в кавычках (например, «Еще → Файлы настроек») должна
      // совпасть почти целиком, иначе «Еще → Настройки» ложно засчитается.
      if (quotedRatio < 0.75 || !quotedMatched.length) {
        return { matched: false, score: matchedWeight / weightSum, matchedTokens };
      }
    }
  }
  const score = weightSum ? matchedWeight / weightSum : 0;
  const minStrong = stepTokens.length <= 2 ? 1 : 1;
  const threshold = stepTokens.length <= 2 ? 0.5 : 0.45;
  const matched = score >= threshold && matchedTokens.length >= minStrong && (strongMatched >= 1 || stepTokens.length === 1);
  return { matched, score, matchedTokens, strongMatched, quoted };
}

function snippet(text, max = 220) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function evaluateSteps({ steps, operatorMessages, escalationAtMs, dialog }) {
  const stepResults = [];
  let cursor = 0;
  let reached = 0;
  let firstUnmatched = null;
  let stopped = false;
  const usedMessageIndexes = new Set();
  for (let i = 0; i < steps.length; i += 1) {
    const text = steps[i];
    if (stopped) {
      stepResults.push({
        index: i + 1,
        text,
        matched: false,
        skipped: true,
        score: 0,
        matchedAt: null,
        matchedBy: '',
        matchedTokens: [],
        evidence: '',
      });
      continue;
    }
    let best = null;
    for (let j = cursor; j < operatorMessages.length; j += 1) {
      const msg = operatorMessages[j];
      if (escalationAtMs != null && msg.atMs != null && msg.atMs > escalationAtMs) break;
      const res = scoreStepAgainstMessage(text, msg.text);
      if (res.matched && (!best || res.score > best.res.score)) {
        best = { index: j, msg, res };
        if (res.score >= 0.75) break;
      }
    }
    if (best) {
      cursor = best.index;
      usedMessageIndexes.add(best.index);
      reached = i + 1;
      stepResults.push({
        index: i + 1,
        text,
        matched: true,
        score: Math.round(best.res.score * 100) / 100,
        matchedAt: best.msg.at,
        matchedBy: best.msg.author,
        matchedTokens: best.res.matchedTokens,
        evidence: best.msg.text,
      });
    } else {
      stopped = true;
      if (firstUnmatched == null) firstUnmatched = i + 1;
      stepResults.push({
        index: i + 1,
        text,
        matched: false,
        skipped: false,
        score: 0,
        matchedAt: null,
        matchedBy: '',
        matchedTokens: [],
        evidence: '',
      });
    }
  }
  const operatorMessagesAfterLastMatch = operatorMessages.slice(cursor + 1);
  const offScriptMessages = operatorMessages
    .map((msg, idx) => ({ msg, idx }))
    .filter(({ idx }) => !usedMessageIndexes.has(idx))
    .filter(({ msg }) => (escalationAtMs == null || msg.atMs == null || msg.atMs <= escalationAtMs))
    .map(({ msg, idx }) => ({
      at: msg.at,
      author: msg.author,
      text: msg.text,
      afterReachedStep: stepResults.filter((s) => s.matched && (msg.atMs || 0) >= (parseTsMs(s.matchedAt) || 0)).length,
      index: idx,
    }));
  return {
    steps: stepResults,
    reachedSteps: reached,
    totalSteps: steps.length,
    firstUnmatchedStep: firstUnmatched,
    offScriptMessages,
    lastMatched: reached > 0 ? stepResults[reached - 1] : null,
    nextStep: firstUnmatched != null ? stepResults[firstUnmatched - 1] : null,
    operatorMessagesAfterLastMatch: operatorMessagesAfterLastMatch.map((m) => ({ at: m.at, author: m.author, text: m.text })),
    dialogCount: dialog.length,
  };
}

function detectDetourTopics(messages) {
  const topics = [];
  const add = (topic, re, label) => {
    const hits = (messages || []).filter((m) => re.test(String(m.text || '').toLowerCase()));
    if (hits.length) topics.push({ topic, label, count: hits.length, firstAt: hits[0].at, examples: hits.slice(0, 3).map((m) => snippet(m.text, 180)) });
  };
  add('logs', /\bлоги\b|логов|логирован|отладк|сохранять логи/, 'Сбор логов/отладки');
  add('email', /почт|e-mail|email|@/, 'Уточнение e-mail для связи');
  add('archive', /архив|zip/, 'Архив/выгрузка файлов');
  add('update', /обновлен|обновить|верси[яию]|устанавливать обновления/, 'Обновление внешней обработки');
  const order = ['update', 'logs', 'archive', 'email'];
  return topics.sort((a, b) => {
    const ia = order.indexOf(a.topic);
    const ib = order.indexOf(b.topic);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
}

function buildVerdict({ doc, steps, evaluation, escalationAt, dialog, recommendationsSource }) {
  const total = evaluation.totalSteps;
  const reached = evaluation.reachedSteps;
  if (!total) {
    return {
      cause: 'Не удалось выделить шаги решения из рекомендаций по обращению',
      premature: null,
      summary: 'В поле «Дополнительные рекомендации» и в обращении не найдено шагов решения — анализ эскалации невозможен. Вставьте шаги решения в поле «Дополнительные рекомендации».',
      nextStep: null,
    };
  }
  const next = evaluation.nextStep;
  if (reached >= total) {
    return {
      cause: 'Все шаги рекомендаций отражены в чате 1л — эскалация не выглядит преждевременной',
      premature: false,
      summary: `В диалоге 1л до эскалации (${escalationAt || 'момент передачи не найден'}) найдены признаки всех ${total} шагов рекомендаций. Проверьте достаточность действий 1л вручную.`,
      nextStep: null,
    };
  }
  const last = evaluation.lastMatched;
  const detours = detectDetourTopics(evaluation.operatorMessagesAfterLastMatch);
  const parts = [];
  if (reached === 0) {
    parts.push(`Ни один из ${total} шагов рекомендаций в чате 1л до эскалации не отработан.`);
  } else {
    const stepsLabel = reached === 1 ? `подтверждён шаг 1 из ${total}` : `подтверждены шаги 1–${reached} из ${total}`;
    parts.push(`В чате 1л до эскалации ${stepsLabel}: последний — шаг ${reached} «${snippet(last?.text || steps[reached - 1], 160)}» (${last?.matchedAt || 'время не определено'}).`);
    parts.push(`Шаг ${next?.index || reached + 1} «${snippet(next?.text || '', 180)}» в переписке 1л не отработан.`);
  }
  if (evaluation.offScriptMessages.length) {
    parts.push(`Вне шагов рекомендаций 1л отправлял: ${evaluation.offScriptMessages.slice(0, 4).map((m) => `«${snippet(m.text, 110)}»`).join(', ')}${evaluation.offScriptMessages.length > 4 ? ' и др.' : ''}`.replace(/\.$/, '') + '.');
  }
  if (detours.length) {
    parts.push(`После остановки на шаге ${Math.max(1, reached)} 1л переключился на: ${detours.map((d) => d.label.toLowerCase()).join(', ')}.`);
  }
  if (doc.secondLineAuthor || doc.secondLineAnswer) {
    parts.push(`2-я линия (${doc.secondLineAuthor || 'автор ответа в «Ленте»'}) привела решение по ${total} шагам рекомендаций.`);
  }
  const escText = escalationAt ? `Чат передан на 2-ю линию в ${escalationAt}` : 'Момент передачи на 2-ю линию в событиях не найден';
  parts.push(`${escText}${last?.matchedAt ? ` — через ${Math.max(0, Math.round(((parseTsMs(escalationAt) || 0) - (parseTsMs(last.matchedAt) || 0)) / 60000))} мин после последнего подтверждённого шага.` : '.'}`);
  const cause = 'Не дошёл до решения по скрипту + рекомендации согласно тексту взаимодействия 1л с клиентом';
  return {
    cause,
    premature: true,
    summary: parts.join(' '),
    reachedStep: reached,
    totalSteps: total,
    stoppedAtStep: reached,
    missedStep: next?.index || null,
    missedStepText: next?.text || '',
    detourTopics: detours,
    recommendationsSource,
    secondLineAuthor: doc.secondLineAuthor || '',
    secondLineAnswer: doc.secondLineAnswer || '',
  };
}

export async function analyzeEscalation({ docUrl, recommendations = '' }) {
  const doc = await fetchEscalationDoc(docUrl);
  const [script, chat] = await Promise.all([
    fetchSabyScript(doc.scriptId),
    doc.chatUuid ? fetchChatDialogBeforeEscalation(doc.chatUuid) : Promise.resolve(null),
  ]);
  if (!chat) throw new Error('В обращении не найдена ссылка на чат (consultations/<uuid>)');
  const userText = String(recommendations || '').trim();
  let recommendationsText = '';
  let recommendationsSource = '';
  let steps = [];
  if (userText) {
    recommendationsText = userText;
    recommendationsSource = 'Поле «Дополнительные рекомендации» (введено вручную)';
    steps = parseStepsFromText(userText);
  } else if (doc.recommendationSteps?.length) {
    recommendationsText = doc.recommendations;
    recommendationsSource = 'Поле «Дополнительные рекомендации» обращения';
    steps = doc.recommendationSteps;
  } else if (doc.secondLineAnswer) {
    recommendationsText = doc.secondLineAnswer;
    recommendationsSource = 'Ответ 2-й линии в «Ленте» (этап «Завершение»)';
    steps = parseStepsFromText(doc.secondLineAnswer);
  } else if (script?.steps?.length) {
    steps = script.steps.map((s) => s.name).filter(Boolean);
    recommendationsText = steps.join('\n');
    recommendationsSource = 'Скрипт Saby (ScriptRoute.Read)';
  }
  const evaluation = evaluateSteps({
    steps,
    operatorMessages: chat.operatorMessages,
    escalationAtMs: chat.escalationAtMs,
    dialog: chat.dialog,
  });
  const verdict = buildVerdict({
    doc,
    steps,
    evaluation,
    escalationAt: chat.escalationAt,
    dialog: chat.dialog,
    recommendationsSource,
  });
  return {
    ok: true,
    analyzedAt: new Date().toISOString(),
    doc: {
      uuid: doc.docUuid,
      url: doc.docUrl,
      title: doc.title,
      number: doc.number,
      date: doc.date,
      clientQuestion: doc.clientQuestion,
      appealType: doc.appealType,
      solution: doc.solution,
      recommendations: doc.recommendations,
      recommendationSourceText: doc.secondLineAnswer,
      lentaComments: doc.lentaComments,
      secondLineAnswer: doc.secondLineAnswer,
      secondLineAuthor: doc.secondLineAuthor,
      secondLineDate: doc.secondLineDate,
      chatUuid: doc.chatUuid,
      chatUrl: doc.chatUrl,
      scriptId: doc.scriptId,
      faqUrl: doc.faqUrl,
    },
    script,
    recommendations: {
      text: recommendationsText,
      source: recommendationsSource,
      steps,
    },
    chat: {
      uuid: chat.chatUuid,
      url: chat.chatUrl,
      clientName: chat.clientName,
      operators: chat.operators,
      escalationAt: chat.escalationAt,
      escalationChannel: chat.escalationChannel,
      dialog: chat.dialog,
    },
    evaluation,
    verdict,
  };
}
