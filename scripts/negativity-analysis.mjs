/**
 * Анализ негатива в чате по экспортированным событиям.
 *
 * Использует регламенты компании из src/lib/negativityRegulations.js
 * (Энциклопедия специалиста ТП: «Работа с негативом клиента в чате»,
 * «Оформить обработку негатива специалистом техподдержки», «Запрещенные фразы»,
 * «Правила идеального чата» и др.) + общемировые практики снижения негатива.
 *
 * Функция analyzeChatNegativity() возвращает структуру для страницы «Задачи»:
 * признаки негатива и цитаты, уровень, необходимость задачи «Обработка негатива»,
 * сценарий и рекомендованные фразы, проверку ответов оператора, чек-лист,
 * черновик полей задачи «Обработка негатива» и факторы риска.
 */
import {
  NEGATIVE_SCENARIOS,
  NEGATIVE_SIGNS,
  NEGATIVITY_CHECKLIST,
  QUALITY_STANDARDS,
  FORBIDDEN_PHRASES,
  getRegulationScenario,
} from '../src/lib/negativityRegulations.js';
import { filterEffectiveAutoReplyEvents } from './chat-arrivals.mjs';

const SIGN_LABELS = Object.fromEntries(NEGATIVE_SIGNS.map((s) => [s.id, s.label]));
const SIGN_WEIGHTS = {
  profanity: 5,
  explicit: 3,
  competitors_threat: 4,
  competitor_compare: 2,
  quality: 2,
  written_claim: 5,
  gov: 5,
  left_competitor: 4,
  manager: 3,
  incompetence: 3,
  consequences: 4,
  tone: 1,
  repeat_unresolved: 1,
  waiting_complaint: 1,
  complaint_threat: 4,
};

const CRITICAL_SIGNS = new Set(['profanity', 'written_claim', 'gov', 'consequences', 'left_competitor', 'complaint_threat']);

function lowerClean(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»“”„]/g, '"')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function wordsOnly(text) {
  return lowerClean(text)
    .replace(/[^\p{L}\p{N}\s/]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(text, max = 280) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function fmtDurSec(sec) {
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

function toNum(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/* ----------------------------- Признаки негатива ----------------------------- */

function isElevatedTone(raw) {
  const s = String(raw || '');
  // Коды, GUID и сообщения без русских слов не считаем «повышенным тоном»
  if (!/[А-Яа-яЁё]/.test(s)) return false;
  // Реквизиты и длинные номера (ИНН/ОГРН/КПП/номера документов) пишут капсом,
  // но это не крик и не негатив.
  const hasRequisites = /(?<![А-Яа-яЁё])(?:ИНН|ОГРН|КПП|ОКПО|БИК|ОКВЭД|ГУИД|GUID)(?![А-Яа-яЁё])/i.test(s)
    || /[0-9]{6,}/.test(s);
  if (hasRequisites) return false;
  const letters = [...s].filter((c) => /[A-Za-zА-Яа-яЁё]/.test(c));
  const upper = letters.filter((c) => /[A-ZА-ЯЁ]/.test(c)).length;
  const ratio = letters.length ? upper / letters.length : 0;
  // Слова из 5+ заглавных букв (аббревиатуры ИНН/ЭДО/ООО/СБИС/ИП сюда не попадают)
  const capsWords = (s.match(/(^|[^A-Za-zА-Яа-яЁё])[A-ZА-ЯЁ]{5,}(?=$|[^A-Za-zА-Яа-яЁё])/g) || [])
    .map((w) => w.replace(/[^A-ZА-ЯЁ]/g, ''));
  const normalCapsWords = capsWords.filter((w) => !['СРОЧНО', 'ПОЖАЛУЙСТА'].includes(w));
  const exclaimCount = (s.match(/!/g) || []).length;
  // «Спасибо!!!» / «Благодарю!!» — вежливость, а не повышенный тон.
  const gratitudeOnly = /^(?:(?:большое|огромное)\s+)?(?:спасибо|благодарю|благодарствую|спс)(?:[\s!?.,):)\-]|$)+$/i.test(s)
    || (/^(?:(?:большое|огромное)\s+)?(?:спасибо|благодарю)/i.test(s) && !/(?<![а-я])(?:не работает|не получается|ерунда|ужас|кошмар|безобразие|обман|издевательство|надоело|достали|почему|сколько|что за)(?![а-я])/i.test(s));
  if (gratitudeOnly) return false;
  // Очень много знаков подряд (!!!!! / ?????) — почти всегда эмоциональный выплеск.
  if (/[!?]{5,}/.test(s)) return true;
  const manyExclaim = /[!?]{3,}|!\?|\?!/.test(s);
  const aggressiveWords = /(?<![а-я])(?:почему|сколько|что за|как так|вы что|ерунда|ужас|кошмар|безобразие|не работает|не получается|помогите|срочно|быстро|сейчас же|немедленно|верните|обман|издевательство|достали|надоело)(?![а-я])/i;
  const aggressive = aggressiveWords.test(s);
  const aggressiveQuestion = /(?:почему|сколько|что за|как так|вы что)[^!?]{0,80}[!?]{2,}/i.test(s);
  if (aggressiveQuestion) return true;
  if (manyExclaim && aggressive) return true;
  const hasCue = aggressive || exclaimCount >= 1;
  if (!hasCue) return false;
  const shouting = normalCapsWords.length > 0 && ratio > 0.62 && s.length <= 500;
  const allCapsShort = ratio > 0.8 && letters.length >= 14;
  if (shouting || allCapsShort) return true;
  // «СРОЧНО» в окружении просьбы тоже сигнал повышенного тона
  if (capsWords.includes('СРОЧНО') && /(нужно|надо|помогите|решите|срочно)/i.test(s)) return true;
  return false;
}

const SIGN_TESTS = {
  tone: { test: (norm, raw) => isElevatedTone(raw) },
  explicit: {
    re: /(безобрази|кошмар|ужас|возмутительн|недопустим|издевательств|хамств|наглост|отвратительн|отвратно|обман(?:ы|а|ул|ули|ывает)?(?![а-я])|мошеннич|позор|надоел(?:о|и)?(?![а-я])|достал(?:о|и)?(?![а-я])|бесит|возмуща|возмущен|негодую|разочарован|никогда больше|больше не (?:будем|хотим|обратимся|пользуемся|работаем)|бесполезн|толку (?:ноль|нет|никакого)|никакой помощи|вы что издеваетесь|издеваетесь|прикалываетесь|отписк|наплевать|плевать|терпение закончилось|что за бред|бред(?![а-я])|чушь|ерунда|цирк|бардак|развод(?![а-я])|кидалов|грабеж|нагло врете|стыдно за вас|жалко смотреть|вы издеваетесь|это возмутительно|кошмар какой)/,
  },
  complaint_threat: {
    re: /(?:хочу|буду|напишу|отправлю|подам|оставлю|пожалуюсь|планирую)[^.!?]{0,45}жалоб|(?:напишу|отправлю|подам|оставлю)\s+жалоб|жалоба\s+на\s+(?:вас|сотрудник|оператор|поддержку|сервис)|пожалуюсь(?![а-я])|буду\s+жаловаться|хочу\s+пожаловаться/,
  },
  quality: {
    re: /(недоработ|недодел|сыр(?:ой|ая|ое|ые)(?![а-я])|качество (?:услуг|работы|сервиса|поддержки|продукта|обслуживания)|плохо работает|ужасно работает|стало хуже|раньше работало[^.]{0,25}а теперь|постоянно глючит|вечно глючит|вечно ломается|нестабильно работает|снизил(?:ось|ась) качество|из рук вон|качество упало|что с сервисом|что с программой|сплошные баги|одни баги|вечные баги|функционал сырой|много недочетов|куча недочетов|недочеты)/,
  },
  competitors_threat: {
    re: /(уйдем|перейдем|уйти|перейти|сменить|поменяем|выберем|рассматриваем|ищем|присматриваемся)[^.!?]{0,35}(конкурент|друг(?:ую|ой|ие|ого|их) (?:программ|сервис|систем|подрядчик|поставщик|решение)|другой (?:сервис|программ|систем))|(?:перейдем|перейти|уйдем|уйти) (?:к|на) (?:конкурент|друг)|уйдем от вас|сменим подрядчика|лучше уйдем|рассматриваем других|будем выбирать другой|отдадим предпочтение другому|перейдем на другую систему|уйдем к тем, кто/,
  },
  competitor_compare: {
    re: /(?:лучше|удобнее|дешевле|быстрее|проще|надежнее|понятнее)[^.!?]{0,30}(?:чем у? ?(?:вас|ваш|сбис|saby|тензор)|у (?:конкурент|друг)|в (?:другой|конкурент)|чем (?:в )?(?:другой|конкурент)|чем (?:у )?конкурент)|(?:у конкурент|в другой (?:программе|системе|сервисе)|в других (?:системах|сервисах)|другой сервис)[^.!?]{0,30}(?:лучше|удобнее|дешевле|быстрее|проще|надежнее)|как в (?:другой|конкурент)|1с лучше|в 1с удобнее|у 1с лучше/,
  },
  written_claim: {
    // В ЭДО «претензия» — это часто документ контрагента, поэтому bare «претензия»
    // не считаем жалобой: ищем претензию/жалобу, направленную компании/поддержке.
    re: /(?:досудебн[а-я]* претензи|официальн[а-я]* (?:жалоб|претенз|запрос|письмо)|(?:предъявл|выставл|направл|пишу|подам|подаю|составл|оформл)[а-я]*[^.!?]{0,30}(?:претензи|жалоб)[а-я]*[^.!?]{0,25}(?:вас|вам|компани|сбис|saby|тензор|поддержк|техподдержк)|(?:претензи|жалоб)[а-я]* (?:к|на|в адрес|против) (?:вас|вам|компани|сбис|saby|тензор|поддержк|техподдержк)|за подписью (?:директор|руководител)|(?:жалоб|письмо)[^.!?]{0,25}(?:от|за подписью) (?:директор|генерального директора|руководител)|акт о недостатках|юридическ[а-я]* (?:претенз|запрос))/,
  },
  gov: {
    re: /(?:(?:пожалуюсь|подам жалоб|напишу жалоб|обращусь|пойду|подам (?:иск|заявление)|взыщ[а-я]* через суд|буду судиться|угрожаю)[^.!?]{0,70}(?:суд|прокуратур|роспотреб|фас|фнс|госинспекц|министерств|правительств|трудовую инспекц|антимонопольн)|(?:суд|прокуратур|роспотреб|фас)[^.!?]{0,35}(?:разберет|разберут|проверк|жалоб|иск|застав|обяза)|прокуратуру напишу|в суд подам|подам в суд|жалоба в (?:суд|прокуратур|роспотреб|фас)|угроза (?:суда|жалобы)|напишу в (?:роспотреб|прокуратур|фас|госинспекц)|подам жалобу)/,
  },
  left_competitor: {
    re: /(?:мы уже (?:ушли|перешли|выбрали|пользуемся)|ушли к конкурент|перешли на (?:друг|конкурент)|уже пользуемся (?:друг|конкурент)|выбрали (?:друг|конкурент)[а-я]* (?:сервис|программ|систем|подрядчик)|больше не работаем|расторгаем договор|хотим расторгнуть|переходим к конкурент|уходим к конкурент)/,
  },
  manager: {
    re: /(?:(?:позов|позват|соедин|свяж|дайте|хочу (?:поговорить|пообщаться)|пусть|где ваш|позовите|привлечь|пожалуюсь|жалоба)[^.!?]{0,30}(?:руководител|начальник|директор|главн|шеф)|руководител[а-я]* в курсе|жалоба руководств|позовите руководителя|соедините с руководителем|дайте руководителя|хочу руководителя|позовите начальника|соедините с начальником|привлечь руководство|требую руководителя|позвать руководителя|жаловаться руководителю|пожалуюсь вашему руководителю)/,
  },
  incompetence: {
    re: /(?:некомпетент|бездарн|не умеете|ничего не знаете|вы вообще не разбираетесь|не разбираетесь в|непрофессионал|тупые|тупой|идиот|дурак|дурацк|бездарь|неуч|хам|не компетентн|кто вас нанял|вам нельзя работать|что ты вообще|специалист не (?:знает|умеет|понимает)|оператор не (?:знает|умеет|понимает)|вы не специалист|горе-специалист|вы вообще не понимаете|совсем не понимаете)/,
  },
  consequences: {
    re: /(?:убытк|упущенн[а-я]* выгод|финансов[а-я]* потер|понесли потер|потер[а-я]* из-за|ущерб|компенсац|возместит|из-за вас[^.!?]{0,40}(?:оштрафова|потер|убыт|сорван|пропущен|упустил|лишил)|из-за (?:сбоя|ошибки|вашей)[^.!?]{0,40}(?:убытк|потер|ущерб|сорван|сделк)|сорван[а-я]* сделк|потеряли клиент|угрожа[а-я]* убытк|судебн[а-я]* издержк|оштрафовали из-за|понесли убытки|финансовые потери|упущенная выгода)/,
  },
  profanity: {
    re: /(?:^|[^а-я])(?:бля|блят|хуй|хуе|хуя|пизд|ебал|ебан|ебет|ебу|ебуч|сука|суки|нахуй|нахер|мудак|мудач|гандон|залуп|дебил|долбоеб|пиздец|херня|херню|фигня)(?![а-я])/,
  },
  repeat_unresolved: {
    re: /(?:уже (?:обращался|обращалась|обращал|писал|писала|звонил|звонила|создавал|отправлял)|почему предыдущ|в прошлый раз|во второй раз|второй раз|третий раз|уже третий|опять не|снова не|опять та же|снова та же|проблема не решена|так и не (?:решили|помогли|исправили)|никто не (?:помог|решил|отвечает|реагирует)|не помогли|не решили|сколько можно|сколько раз можно|я уже (?:устал|писал|звонил)|обращаюсь (?:повторно|снова|опять)|повторно обращаюсь|в очередной раз|уже был[а]? (?:у вас|в чате)|уже писала вам|уже звонила вам)/,
  },
  waiting_complaint: {
    re: /(?:сколько можно ждать|сколько (?:мне )?(?:вас|вам|тут) ждать|заждал|уже (?:долго|битый час|третий час|[0-9]+ мин[а-я]*)[^.!?]{0,20}(?:жду|ожидаю)|вы (?:долго )?(?:не отвечаете|молчите|игнорируете)|оператор (?:долго )?не отвечает|поддержка не отвечает|где ответ|когда ответите|ожидание затянулось|я жду уже|почему так долго (?:отвечаете|реагируете|проверяете)|уже час жду|уже полчаса жду|третий час жду|сколько можно проверять)/,
  },
};

function detectSigns(clientMessages) {
  const bySign = new Map();
  const quotes = [];
  for (const msg of clientMessages) {
    const raw = String(msg.text || '');
    const norm = lowerClean(raw);
    if (!norm) continue;
    const matched = [];
    for (const [signId, tester] of Object.entries(SIGN_TESTS)) {
      const ok = tester.re ? tester.re.test(norm) : tester.test(norm, raw);
      if (!ok) continue;
      matched.push(signId);
      if (!bySign.has(signId)) bySign.set(signId, { id: signId, label: SIGN_LABELS[signId] || signId, count: 0, examples: [] });
      const entry = bySign.get(signId);
      entry.count += 1;
      if (entry.examples.length < 3) {
        entry.examples.push({ index: msg.index, at: msg.dateTime || `${msg.date || ''} ${msg.time || ''}`.trim(), quote: clip(raw, 240) });
      }
    }
    if (matched.length) {
      quotes.push({
        index: msg.index,
        at: msg.dateTime || `${msg.date || ''} ${msg.time || ''}`.trim(),
        atMs: msg.atMs != null ? Number(msg.atMs) : null,
        author: msg.author || 'Клиент',
        text: clip(raw, 600),
        signs: matched,
        signLabels: matched.map((id) => SIGN_LABELS[id] || id),
      });
    }
  }
  return { signs: [...bySign.values()].sort((a, b) => (SIGN_WEIGHTS[b.id] || 0) - (SIGN_WEIGHTS[a.id] || 0) || a.label.localeCompare(b.label, 'ru')), quotes };
}

/* --------------------------- Сценарии и формулировки --------------------------- */

const SCENARIO_TRIGGERS = {
  profanity: (text, signs) => signs.has('profanity') || /(?<![а-я])(?:оскорб|нецензур|матом|матерн|заткн|идиот|дурак|туп(?:ой|ая|ые|ых|ым|ую|о)|хамло|грубиян)/.test(text),
  off_topic: () => false,
  nitpicking: (text) => /(?:ничего не получается|все не так|все бесит|что ни сделаю|ничего не работает|все сломалось|одни проблемы|сплошные проблемы|ничего не выходит|как ни попробую)/.test(text),
  criticism: (text, signs) => signs.has('quality') || signs.has('complaint_threat') || /(?:недоработ|недодел|качество (?:услуг|работы|сервиса|поддержки|обслуживания)|жалуюсь|жалоба на (?:сотрудник|оператор|сервис|поддержку)|сотрудник[а-я]* (?:плохо|не помог|нахамил|нагрубил)|оператор[а-я]* (?:плохо|нахамил|нагрубил|не помог)|качество упало|стало хуже|сервис плохо|поддержка плохо|оставить отзыв|оценю работу|буду жаловаться|хочу пожаловаться|напишу отзыв|плохой сервис|ужасный сервис|безобразный сервис)/.test(text),
  repeat_unresolved: (text, signs) => signs.has('repeat_unresolved') || /(?:уже обращал|повторно обращаюсь|почему предыдущ|не помогли|не решили|так и не|в прошлый раз|уже был|уже писала|уже звонила|опять не|снова не)/.test(text),
  remote_request: (text) => /(?:удаленн(?:ое|ого|ую|ым) (?:подключ|помощ|доступ)|подключитесь (?:удаленно|к компьютеру|к моему)|подключиться по удаленке|сделайте за меня|выполните за меня|оставьте заявку на (?:звонок|обратный звонок)|оставить заявку на звонок|перезвоните[^.!?]{0,30}(?:сделайте|выполните)|по удаленному помощнику|удаленный помощник|удалённый помощник)/.test(text),
  waiting_callback: (text) => /(?:долго жду (?:обратн|звонк)|ждал[а-я]* (?:обратн|звонк)|обещали перезвон|не перезвон|так и не перезвон|где (?:мой )?звонок|ожидаю обратн|обратный звонок (?:так и|не)|сколько ждать (?:звонк|обратн)|долго (?:нет|ждать) (?:звонк|обратн)|никто не перезвонил|перезвона нет|жду звонка)/.test(text),
  demand_manager: (text, signs) => signs.has('manager') || /(?:руководител|начальник|директор)[^.!?]{0,25}(?:позов|соедин|свяж|дайте|хочу|поговор|пусть|привлечь)/.test(text),
  no_personal_data: (text) => /(?:не буду (?:говорить|указывать|давать|сообщать) (?:инн|данн)|зачем вам (?:инн|данн|паспорт)|не хочу (?:разглашать|давать|сообщать) (?:личн|данн|инн)|не имею права (?:сообщать|давать) инн|с какой стати вам инн|откуда вы знаете мои данные|не дам инн|не скажу инн)/.test(text),
  financial_losses: (text, signs) => signs.has('consequences') || /(?:убытк|ущерб|финансов[а-я]* потер|компенсац|возместит|упущенн[а-я]* выгод)/.test(text),
  long_wait_chat: (text, signs) => signs.has('waiting_complaint') || /(?:сколько можно ждать|сколько (?:мне )?(?:вас|вам|тут) ждать|долго (?:не отвечаете|отвечает)|вы (?:вообще )?не отвечаете|оператор (?:долго )?не отвечает|поддержка не отвечает|заждал|ожидание затянулось|когда ответите|где ответ|почему так долго|уже час жду|третий час жду)/.test(text),
};

function matchScenarios(clientMessages, signsSet) {
  const clientText = clientMessages.map((m) => lowerClean(m.text)).join(' \n ');
  const out = [];
  for (const scenario of NEGATIVE_SCENARIOS) {
    if (scenario.id === 'generic') continue;
    const test = SCENARIO_TRIGGERS[scenario.id];
    if (!test) continue;
    if (test(clientText, signsSet)) out.push(scenario.id);
  }
  if (!out.length && signsSet.size > 0) out.push('generic');
  // Если сработало несколько сценариев, оставляем все — специалист увидит подходящие фразы.
  // «generic» не дублируем, если есть конкретный сценарий.
  return out.filter((id, i) => id !== 'generic' || out.length === 1 || i === out.length - 1);
}

function buildScenarioDetails(ids) {
  return ids.map((id) => {
    const s = getRegulationScenario(id);
    if (!s) return null;
    return {
      id: s.id,
      title: s.title,
      situation: s.situation,
      actions: s.actions,
      phrases: s.phrases,
    };
  }).filter(Boolean);
}

/* --------------------------- Проверка фраз оператора --------------------------- */

function phraseVariants(phrase) {
  const cleaned = String(phrase || '').replace(/…/g, '').replace(/\.\.\./g, '');
  const parts = cleaned.includes('/') ? cleaned.split('/') : [cleaned];
  const variants = parts
    .map((p) => wordsOnly(p))
    .filter((p) => p.length >= 3);
  return variants.length ? [...new Set(variants)] : [];
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function phraseBoundaryRegex(variant) {
  // Границы слова/фразы: «возможно» не должно находиться внутри «невозможно»,
  // «форматом» не должен считаться «матом» и т.п.
  const body = escapeRegex(variant).replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'u');
}

const FORBIDDEN_VARIANTS = (() => {
  const list = [];
  for (const cat of FORBIDDEN_PHRASES) {
    for (const phrase of cat.phrases) {
      for (const variant of phraseVariants(phrase)) {
        list.push({
          categoryId: cat.id,
          category: cat.category,
          phrase,
          variant,
          variantLen: variant.length,
          re: phraseBoundaryRegex(variant),
        });
      }
    }
  }
  // Длинные варианты первыми — чтобы «Я не знаю, почему» не задваивалось с «Я не знаю».
  return list.sort((a, b) => b.variantLen - a.variantLen);
})();

function checkForbidden(operatorMessages) {
  const matches = [];
  const matchedVariants = [];
  const seen = new Set();
  let total = 0;
  for (const msg of operatorMessages) {
    const textNorm = wordsOnly(msg.text);
    if (!textNorm) continue;
    for (const item of FORBIDDEN_VARIANTS) {
      if (!item.re.test(textNorm)) continue;
      // Уже совпавший более длинный вариант (например, «вроде бы» покрывает «вроде»)
      if (matchedVariants.some((v) => v.includes(item.variant) && v !== item.variant)) continue;
      const key = `${msg.index}|${item.variant}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matchedVariants.push(item.variant);
      total += 1;
      if (matches.length < 60) {
        matches.push({
          categoryId: item.categoryId,
          category: item.category,
          phrase: item.phrase,
          matched: item.variant,
          quote: clip(msg.text, 320),
          at: msg.dateTime || `${msg.date || ''} ${msg.time || ''}`.trim(),
          index: msg.index,
          author: msg.author || 'Оператор',
        });
      }
    }
  }
  return { total, matches };
}

function checkYouAddress(operatorMessages) {
  const re = /(?:^|[^\p{L}])(ты|тебя|тебе|тобой|твой|твоя|твое|твои|твоего|твоей)(?=$|[^\p{L}])/iu;
  const examples = [];
  for (const msg of operatorMessages) {
    if (re.test(lowerClean(msg.text))) {
      examples.push({
        index: msg.index,
        at: msg.dateTime || `${msg.date || ''} ${msg.time || ''}`.trim(),
        quote: clip(msg.text, 240),
      });
      if (examples.length >= 5) break;
    }
  }
  return { ok: examples.length === 0, count: examples.length, examples };
}

function checkOperatorMessages(operatorMessages, timingRows) {
  const forbidden = checkForbidden(operatorMessages);
  const youAddress = checkYouAddress(operatorMessages);
  const thanksRe = /(?:спасибо|благодарю|благодарим)[^.!?]{0,35}(?:ожидани|терпени)|(?:ожидани|терпени)[^.!?]{0,25}(?:спасибо|благодарю)/;
  // «Сожалею, что не смогли помочь» — не извинение: извинением считаем
  // только «извините / приношу извинения / прошу прощения».
  const apologyRe = /(?:приношу извинени|приносим извинени|прошу прощени|просим прощени|извините|извиняюсь)/;
  let thanksFound = false;
  let apologyFound = false;
  for (const msg of operatorMessages) {
    const n = lowerClean(msg.text);
    if (thanksRe.test(n)) thanksFound = true;
    if (apologyRe.test(n)) apologyFound = true;
  }
  const waits = (timingRows || []).map((r) => Number(r.waitSec)).filter((v) => Number.isFinite(v));
  const maxWaitSec = waits.length ? Math.max(...waits) : null;
  const firstWaitSec = waits.length ? waits[0] : null;
  const neededThanks = waits.some((v) => v >= 300) || (maxWaitSec != null && maxWaitSec >= 300);
  const notes = [];
  if (neededThanks && !thanksFound) {
    notes.push('Вернитесь с ответом после ожидания — обязательно поблагодарите клиента за ожидание («Спасибо за ожидание. Я уточнил(а) для Вас информацию...»).');
  }
  if (!youAddress.ok) {
    notes.push('Проверьте обращение к клиенту: по правилам переписки обращаемся только на «Вы».');
  }
  if (forbidden.total > 0) {
    notes.push('Найдены фразы из списка «Запрещенные фразы» / нерекомендованных формулировок — замените их на спокойные фразы действий и уточняющих вопросов.');
  }
  return {
    forbidden,
    youAddress,
    thanksForWaiting: { needed: neededThanks, found: thanksFound },
    apologyFound,
    maxWaitSec,
    firstWaitSec,
    notes,
  };
}

/* ------------------- Коммуникация оператора и эскалация ------------------- */

const STRONG_CLIENT_SIGNS = new Set([
  'explicit', 'complaint_threat', 'profanity', 'manager', 'competitors_threat',
  'written_claim', 'gov', 'consequences', 'incompetence', 'quality',
  'competitor_compare', 'left_competitor',
]);

// Достаточные признаки эмпатии/признания сложности в первом ответе на негатив.
// «Сожалею» само по себе не считаем достаточной реакцией — важна конкретика.
const OPERATOR_EMPATHY_RE = /(?<![а-я])(?:понимаю|понимаем|сочувствую|извините|извиняюсь|приношу\s+извинени|прошу\s+прощени|признаю|сложн[а-я]*|неприятн[а-я]*|давайте\s+(?:разберем|вместе|посмотрим|проверим|сверим|попробуем|решим)|готов[а]?\s+помочь|помогу|сожалею)(?![а-я])/i;

const OPERATOR_COMM_RULES = [
  {
    id: 'dismissive',
    title: 'Резкие или отфутболивающие формулировки',
    severity: 'warn',
    weight: 2,
    why: 'Формулировки звучат как отфутбливание или противоречие клиенту, который просит помочь, и усиливают напряжение.',
    recommendation: 'Объясняйте ограничение без обесценивания и сразу предлагайте следующий шаг. Вместо «Это вообще никак не связано» и «Пусть обращается в ТП самостоятельно» — спокойно объясните причину и что делать клиенту/контрагенту.',
    betterPhrases: [
      'Давайте я подскажу, что передать контрагенту.',
      'Это не входит в мою зону ответственности, но я подскажу, как помочь контрагенту обратиться в поддержку.',
    ],
    patterns: [
      /(?:это|тут)\s+(?:вообще\s+)?никак\s+не\s+связано/,
      /пусть\s+(?:обращается|обратится|пишет)\s+в\s+(?:тп|техподдержку|техническую\s+поддержку|поддержку)\s+самостоятельно/,
      /пусть\s+(?:обращается|обратится)\s+сам[а]?(?![а-я])/,
      /(?:обращайтесь|обратитесь)\s+в\s+(?:тп|техподдержку|техническую\s+поддержку)\s+самостоятельно/,
    ],
  },
  {
    id: 'argument',
    title: 'Переход в спор и провокация',
    severity: 'high',
    weight: 3,
    why: 'Вопросы и реплики вроде «Вы читаете ответы?» воспринимаются как обвинение и провоцируют зеркальную реакцию клиента.',
    recommendation: 'Не спорьте и не оценивайте клиента. Сверяйтесь с фактами: «Давайте сверимся, возможно, я неверно понял, что именно у вас происходит».',
    betterPhrases: [
      'Давайте сверимся, возможно, я неверно понял, что именно у вас происходит.',
      'Правильно понимаю: контрагент работает в Контуре, вам нужно отправить ему документ, Saby просит email, а приглашение не уходит?',
    ],
    patterns: [
      /(?:вы|ты)\s+(?:вообще\s+)?читаете\s+(?:мои\s+)?ответы/,
      /(?:вы|ты)\s+читали\s+(?:мои\s+)?ответы/,
      /(?:вы|ты)\s+читаете,?\s+что\s+(?:я|вам)/,
      /(?:вы|ты)\s+слушаете,?\s+что\s+(?:я|вам)/,
      /читайте\s+внимательн/,
    ],
  },
  {
    id: 'blame_client',
    title: 'Обвинение клиента и перекладывание вины',
    severity: 'high',
    weight: 3,
    why: 'Фразы «Вы так и не нажали…» перекладывают ответственность на клиента вместо признания, что сотрудник не разобрался в его кейсе.',
    recommendation: 'Признайте сложность и предложите другой путь: «Вижу, что у вас не получается, давайте попробуем иначе». В финале извинитесь и дайте конкретный следующий шаг.',
    betterPhrases: [
      'Вижу, что у вас не получается, давайте попробуем иначе.',
      'Похоже, я не полностью учёл вашу ситуацию — давайте проверим вместе.',
    ],
    patterns: [
      /(?:вы|ты)\s+(?:так\s+и\s+)?не\s+(?:нажали|сделали|выполнили|попробовали|посмотрели|проверили|открыли|прочитали|поняли|разобрались)/,
      /(?:вы|ты)\s+(?:опять|снова)\s+не\s+(?:нажали|сделали|выполнили|попробовали|посмотрели|проверили|открыли|прочитали|поняли|разобрались)/,
      /из-за\s+вас(?![а-я])/,
    ],
  },
];

function snippetAround(rawText, normMatched, fallbackIndex, max = 300) {
  const raw = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const words = String(normMatched || '').trim().split(/\s+/).filter(Boolean).map(escapeRegex);
  let idx = -1;
  if (words.length) {
    try {
      const re = new RegExp(words.join('\\s+'), 'i');
      const m = re.exec(raw);
      if (m) idx = m.index;
    } catch { /* используем fallback */ }
  }
  if (idx < 0) idx = Math.max(0, Math.min(raw.length - 1, Number(fallbackIndex) || 0));
  const start = Math.max(0, idx - 85);
  const end = Math.min(raw.length, idx + Math.max(1, String(normMatched || '').length) + 130);
  return clip(`${start > 0 ? '…' : ''}${raw.slice(start, end).trim()}${end < raw.length ? '…' : ''}`, max);
}

function analyzeOperatorCommunication({ quotes, operatorMessages, operatorChecks }) {
  const issues = [];
  const hasClientNegative = quotes.length > 0;

  // 1) Пропущен первый сигнал негатива: клиент уже выразил недовольство,
  // а следующий ответ оператора продолжает инструкцию без эмпатии/признания сложности.
  const firstQuote = quotes.find((q) => (q.signs || []).some((id) => STRONG_CLIENT_SIGNS.has(id)));
  if (firstQuote && Number.isFinite(Number(firstQuote.atMs))) {
    const signalMs = Number(firstQuote.atMs);
    const reply = operatorMessages.find((m) => {
      const t = Number(m.atMs);
      return Number.isFinite(t) && t >= signalMs && t - signalMs <= 30 * 60 * 1000;
    });
    if (reply && !OPERATOR_EMPATHY_RE.test(lowerClean(reply.text))) {
      issues.push({
        id: 'missed_negative_signal',
        title: 'Пропущен первый сигнал негатива',
        severity: 'high',
        weight: 2,
        why: 'Клиент уже выразил недовольство, но следующий ответ оператора продолжил инструкцию и не признал эмоцию и сложность ситуации.',
        recommendation: 'На первом сигнале негатива присоединяйтесь к клиенту, а не продолжайте инструкцию. Сначала услышьте и резюмируйте факты клиента, затем давайте шаги под его ситуацию.',
        betterPhrases: [
          'Понимаю, что могут возникнуть сложности, давайте разберёмся по шагам.',
          'Правильно понимаю: контрагент работает в Контуре, вам нужно отправить ему допсоглашение/документ, Saby просит email, а приглашение не уходит?',
        ],
        matches: [{
          index: firstQuote.index,
          at: firstQuote.at || '',
          quote: firstQuote.text || '',
          operatorIndex: reply.index,
          operatorAt: reply.dateTime || `${reply.date || ''} ${reply.time || ''}`.trim(),
          operatorQuote: clip(reply.text, 320),
          matched: 'после сигнала клиента не было эмпатии или признания сложности',
        }],
      });
    }
  }

  // 2) Формулировки оператора, которые усиливают негатив: отфутбливание,
  // спор/провокация, обвинение клиента.
  for (const rule of OPERATOR_COMM_RULES) {
    const matches = [];
    for (const msg of operatorMessages) {
      const norm = lowerClean(msg.text);
      if (!norm) continue;
      for (const re of rule.patterns) {
        const m = re.exec(norm);
        if (!m) continue;
        matches.push({
          index: msg.index,
          at: msg.dateTime || `${msg.date || ''} ${msg.time || ''}`.trim(),
          quote: snippetAround(msg.text, m[0], m.index, 300),
          matched: m[0],
        });
        break;
      }
    }
    if (matches.length) issues.push({ ...rule, matches });
  }

  // 3) Безличное завершение без настоящего извинения — только когда в чате
  // уже есть негативный контекст.
  const lastOperator = [...operatorMessages]
    .sort((a, b) => (Number(a.atMs) || 0) - (Number(b.atMs) || 0))
    .at(-1);
  if (lastOperator && (hasClientNegative || issues.length > 0)) {
    const norm = lowerClean(lastOperator.text);
    const closingRe = /(?:сожалею|к\s+сожалению)[^.!?]{0,45}(?:не\s+(?:смог|смогла|смогли|получилось|удалось|помог|помогла|помогли))/;
    const m = closingRe.exec(norm);
    if (m && !operatorChecks?.apologyFound) {
      issues.push({
        id: 'impersonal_closing',
        title: 'Безличное завершение без извинения',
        severity: 'warn',
        weight: 1,
        why: 'Фраза «Сожалею, что не смогли Вам помочь» звучит безлично: нет конкретного извинения и признания, что сотрудник не разобрался в кейсе.',
        recommendation: 'Извинитесь конкретно и предложите следующий шаг: «Приношу извинения, что не сразу разобрались в вашей ситуации. Давайте я помогу…». В финале не перекладывайте вину на клиента.',
        betterPhrases: [
          'Приношу извинения, что не сразу разобрались в вашей ситуации. Давайте я помогу…',
        ],
        matches: [{
          index: lastOperator.index,
          at: lastOperator.dateTime || `${lastOperator.date || ''} ${lastOperator.time || ''}`.trim(),
          quote: snippetAround(lastOperator.text, m[0], m.index, 300),
          matched: m[0],
        }],
      });
    }
  }

  return issues;
}

/* ------------------------------- Факторы риска ------------------------------- */

function buildRiskFactors({ timing, events, operatorChecks, communicationIssues = [], solutionSec, autoReplyEvents }) {
  const risks = [];
  const transferStatus = timing?.status === 'transferred';
  const autoReplyCount = Math.max(Number(timing?.autoReplyCount) || 0, autoReplyEvents.length);
  if (autoReplyCount > 0) {
    const times = autoReplyEvents.length
      ? autoReplyEvents.map((ev) => (ev.time || '').slice(0, 5)).filter(Boolean)
      : [];
    const whenText = times.length ? ` (${times.join(', ')})` : '';
    risks.push({
      id: 'auto_reply',
      tone: 'info',
      label: `Оператор ждал ответа клиента${autoReplyCount > 1 ? ` ×${autoReplyCount}` : ''}`,
      detail: `Сервисные уведомления «Жду вашу обратную связь»${whenText}. Это ожидание ответа клиента, а не время работы оператора — учитывайте при разборе длительности чата.`,
    });
  }
  if (communicationIssues?.length) {
    const titles = communicationIssues.map((issue) => (
      issue.matches?.length > 1 ? `${issue.title} ×${issue.matches.length}` : issue.title
    ));
    risks.push({
      id: 'operator_communication',
      tone: communicationIssues.some((issue) => issue.severity === 'high') ? 'high' : 'warn',
      label: `Коммуникация оператора усилила негатив: ${communicationIssues.length}`,
      detail: `${titles.join('; ')}. Это не только реакция клиента: ответы оператора содержат пропуск сигнала, спор, обвинения или отфутбливание.`,
    });
  }
  if (solutionSec != null && solutionSec > 1200) {
    risks.push({
      id: 'long_solution',
      tone: 'warn',
      label: `Длительное решение: ${fmtDurSec(solutionSec)}`,
      detail: `Порог для разбора — более 20 минут.${autoReplyCount > 0 ? ' Часть времени приходится на ожидание ответа клиента.' : ' Проверьте итерации оператора и паузы в диалоге.'}`,
    });
  }
  const reactionSec = toNum(timing?.reactionSec);
  if (reactionSec != null && reactionSec > QUALITY_STANDARDS.acceptSec) {
    risks.push({
      id: 'slow_take',
      tone: 'warn',
      label: `Взятие чата позже 2 минут: ${fmtDurSec(reactionSec)}`,
      detail: 'Стандарт: принять чат в работу в течение 2 минут с момента поступления в очередь.',
    });
  }
  const firstWaitSec = operatorChecks.firstWaitSec;
  if (firstWaitSec != null && firstWaitSec > QUALITY_STANDARDS.firstReplySec) {
    risks.push({
      id: 'slow_first_reply',
      tone: 'warn',
      label: `Первый ответ позже 2 минут: ${fmtDurSec(firstWaitSec)}`,
      detail: 'Первый ответ должен уйти в течение 2 минут с момента поступления чата в очередь; через 5 минут чат становится просроченным.',
    });
  }
  const maxWaitSec = operatorChecks.maxWaitSec;
  if (maxWaitSec != null && maxWaitSec > 600) {
    risks.push({
      id: 'slow_iteration',
      tone: maxWaitSec >= 900 ? 'high' : 'warn',
      label: `Долгая итерация ответа: ${fmtDurSec(maxWaitSec)}`,
      detail: 'Максимальное ожидание ответа оператора по итерациям. Ориентир: первый ответ до 2 минут, уточнения — в рамках 5 минут; длинные паузы повышают риск негатива.',
    });
  }
  if (timing?.noReply) {
    risks.push({
      id: 'no_reply',
      tone: 'high',
      label: 'Оператор не ответил клиенту',
      detail: 'В сессии оператора нет ответа клиенту. Проверьте передачу чата или корректность закрытия.',
    });
  }
  if (timing?.resumed) {
    risks.push({
      id: 'resumed',
      tone: 'info',
      label: 'Возобновлённый чат',
      detail: 'Клиент может возобновить чат в течение 4 часов после автозакрытия. Проверьте, продолжение это ранее зарегистрированного вопроса или новый вопрос (правила обработки возобновлённых чатов).',
    });
  }
  if (transferStatus) {
    risks.push({
      id: 'transferred',
      tone: 'info',
      label: 'Чат передан / эскалирован',
      detail: 'Если обращение эскалировано на 2-ю линию и клиент проявлял негатив на функционал, сотрудник первой линии задачу «Обработка негатива» не фиксирует — проверьте исключение.',
    });
  }
  if (operatorChecks.forbidden.total > 0) {
    risks.push({
      id: 'forbidden',
      tone: 'warn',
      label: `Запрещённые / нерекомендованные фразы оператора: ${operatorChecks.forbidden.total}`,
      detail: 'Сверьте ответы оператора со списком «Запрещенные фразы»: формулировки могут усиливать негатив и снижать доверие.',
    });
  }
  return risks;
}

/* --------------------------------- Главная функция --------------------------------- */

export function analyzeChatNegativity({ data, timing = null, lineName = '', sourceUrl = '', thresholdSec = 1200 } = {}) {
  const events = Array.isArray(data?.events) ? data.events : [];
  const clientMessages = events.filter((ev) => ev.role === 'Клиент' && String(ev.text || '').trim());
  const operatorMessages = events.filter((ev) => ev.role === 'Оператор' && String(ev.text || '').trim());
  const autoReplyEvents = filterEffectiveAutoReplyEvents(events);

  const { signs, quotes } = detectSigns(clientMessages);
  const signsSet = new Set(signs.map((s) => s.id));
  const operatorChecks = checkOperatorMessages(operatorMessages, data?.timingRows || []);
  const communicationIssues = analyzeOperatorCommunication({ quotes, operatorMessages, operatorChecks });

  let score = 0;
  for (const s of signs) score += (SIGN_WEIGHTS[s.id] || 1) + Math.min(2, Math.max(0, s.count - 1));
  let operatorScore = 0;
  for (const issue of communicationIssues) {
    operatorScore += (Number(issue.weight) || 2) + Math.min(2, Math.max(0, (issue.matches?.length || 1) - 1));
  }
  score += operatorScore;
  const clientCritical = signs.some((s) => CRITICAL_SIGNS.has(s.id));
  const operatorCritical = communicationIssues.some((issue) => issue.severity === 'high');
  let severity = 'none';
  if (signs.length || communicationIssues.length) {
    if (score >= 8 || clientCritical || (operatorCritical && signs.length > 0)) severity = 'high';
    else if (score >= 4 || operatorCritical || communicationIssues.length >= 2) severity = 'medium';
    else severity = 'low';
  }
  const negative = signs.length > 0 || communicationIssues.length > 0;
  const requiresTask = negative;

  const matchedScenarioIds = matchScenarios(clientMessages, signsSet);
  const scenarios = buildScenarioDetails(matchedScenarioIds);
  const solutionSec = toNum(timing?.solutionSec) ?? toNum(data?.domainStats?.durationSec);
  const riskFactors = buildRiskFactors({
    timing,
    events,
    operatorChecks,
    communicationIssues,
    solutionSec,
    autoReplyEvents,
  });

  const severityLabel = { high: 'высокий', medium: 'средний', low: 'низкий', none: 'нет' }[severity];
  const topSigns = signs.slice(0, 3).map((s) => s.label);
  const issueTitles = communicationIssues.map((issue) => (
    issue.matches?.length > 1 ? `${issue.title} ×${issue.matches.length}` : issue.title
  ));
  const headlineParts = [];
  if (signs.length) {
    headlineParts.push(`признаки клиента: ${topSigns.join(', ')}${signs.length > 3 ? ` и ещё ${signs.length - 3}` : ''}`);
  }
  if (communicationIssues.length) {
    headlineParts.push(`коммуникация оператора: ${issueTitles.join(', ')}`);
  }
  const headline = negative
    ? `Выявлен негатив (${severityLabel} уровень): ${headlineParts.join('; ')}.`
    : 'Явных признаков негатива и негативных формулировок оператора не выявлено.';

  const transferStatus = timing?.status === 'transferred';
  const firstLineException = {
    applies: transferStatus,
    note: transferStatus
      ? 'Чат передан/эскалирован. Если обращение эскалировано на 2-ю линию и клиент проявлял негатив на функционал, сотрудник первой линии задачу «Обработка негатива» не фиксирует.'
      : '',
  };

  // Чек-лист с автоматическими подсказками по конкретному чату
  const topQuote = quotes[0]?.text || '';
  const productGuess = /эдо/i.test(lineName)
    ? (/ир|интеграц/i.test(lineName) ? 'ЭДО (интеграционные решения)' : /бп/i.test(lineName) ? 'ЭДО / БП' : 'ЭДО')
    : (lineName || '');
  const contractor = [timing?.client, timing?.counterparty].filter(Boolean).join(' · ');
  const signListText = signs.map((s) => s.label).join('; ');
  const causeText = [
    signsSet.has('waiting_complaint') || operatorChecks.maxWaitSec > 600 || (toNum(timing?.reactionSec) || 0) > 120
      ? 'долгое ожидание / скорость ответа'
      : null,
    signsSet.has('repeat_unresolved') ? 'повторное обращение (проблема не решена ранее)' : null,
    signsSet.has('quality') || signsSet.has('criticism') ? 'недоработка / качество сервиса' : null,
    operatorChecks.forbidden.total > 0 ? 'формулировки оператора (запрещённые фразы)' : null,
    communicationIssues.length > 0
      ? `коммуникация оператора (${communicationIssues.map((issue) => issue.title).join(', ')})`
      : null,
    autoReplyEvents.length > 0 ? 'пауза клиента (оператор ждал ответа)' : null,
    qualityOrGenericCause(signsSet),
  ].filter(Boolean);
  const causeSummary = [...new Set(causeText)].join('; ') || 'требует уточнения у оператора/руководителя';

  const checklist = NEGATIVITY_CHECKLIST.map((item) => {
    let autoNote = '';
    if (item.id === 'register') {
      autoNote = negative
        ? 'Требуется: выявлены признаки негатива — оформите связанную задачу из обращения.'
        : 'Не требуется: явных признаков негатива не выявлено.';
    } else if (item.id === 'exception') {
      autoNote = transferStatus
        ? 'Чат передан/эскалирован — проверьте, не подпадает ли случай под исключение (негатив на функционал на 2-й линии).'
        : 'Чат не эскалирован на 2-ю линию.';
    } else if (item.id === 'cause') {
      autoNote = negative || causesExist(signsSet, operatorChecks, autoReplyEvents, timing)
        ? `Автоматические ориентиры: ${causeSummary}.`
        : 'Явных причин по событиям не видно — уточните у оператора.';
    } else if (item.id === 'operator') {
      autoNote = (operatorChecks.forbidden.total > 0 || communicationIssues.length > 0)
        ? `Запрещённых/нерекомендованных фраз: ${operatorChecks.forbidden.total}. Замечаний к коммуникации оператора: ${communicationIssues.length}${communicationIssues.length ? ` (${communicationIssues.map((issue) => issue.title).join('; ')})` : ''}.`
        : 'Совпадений с запрещёнными фразами и замечаний к коммуникации оператора не найдено.';
    } else if (item.id === 'measures') {
      autoNote = scenarios.length
        ? `Подходящий сценарий: ${scenarios.map((s) => s.title).join('; ')}.`
        : 'При признаках негатива используйте фразы для снижения напряжения и зафиксируйте обратную связь.';
    } else if (item.id === 'close') {
      autoNote = timing?.noReply
        ? 'В сессии нет ответа оператора — проверьте, был ли ответ и корректно ли закрыт чат.'
        : 'Проверьте, что клиент получил решение и финальный ответ, и завершите диалог по стандарту.';
    }
    return { ...item, autoNote };
  });

  const draftParts = [];
  if (signListText) draftParts.push(`Признаки клиента: ${signListText}.`);
  if (communicationIssues.length) {
    draftParts.push(`Замечания к коммуникации оператора: ${communicationIssues.map((issue) => issue.title).join('; ')}.`);
  }
  const taskDraft = {
    taskTitle: 'Обработка негатива',
    linkedToAppeal: true,
    contractor,
    descriptionSuggestion: negative
      ? `Негатив в чате${topQuote ? `: ${clip(topQuote, 220)}` : ''}. ${draftParts.join(' ')} Что уже предпринято: <укажите, что сделали, чтобы снять негатив>.`
      : 'Явных признаков негатива не выявлено; при необходимости зафиксируйте обратную связь клиента.',
    product: productGuess,
    sourceUrl,
    sourceNote: 'Ссылка на консультацию в чате; при общении в переписке — приложите скриншоты писем.',
  };

  return {
    version: 'negativity-analysis-2',
    analyzedAt: new Date().toISOString(),
    negative,
    severity,
    severityLabel,
    score,
    requiresTask,
    taskTitle: requiresTask ? 'Обработка негатива' : null,
    headline,
    signs,
    clientQuotes: quotes.slice(0, 12),
    matchedScenarioIds,
    scenarios,
    operatorChecks,
    communicationIssues,
    riskFactors,
    checklist,
    taskDraft,
    firstLineException,
    clientMessagesCount: clientMessages.length,
    operatorMessagesCount: operatorMessages.length,
    autoReplyCount: Math.max(Number(timing?.autoReplyCount) || 0, autoReplyEvents.length),
  };
}

function qualityOrGenericCause(signsSet) {
  if (signsSet.size === 0) return null;
  const handled = new Set(['waiting_complaint', 'repeat_unresolved', 'quality']);
  const rest = [...signsSet].filter((id) => !handled.has(id));
  if (!rest.length) return null;
  return `эмоциональная реакция клиента (${rest.map((id) => SIGN_LABELS[id] || id).join(', ')})`;
}

function causesExist(signsSet, operatorChecks, autoReplyEvents, timing) {
  return signsSet.size > 0
    || operatorChecks.forbidden.total > 0
    || autoReplyEvents.length > 0
    || (toNum(timing?.reactionSec) || 0) > 120
    || (operatorChecks.maxWaitSec || 0) > 600;
}

export { SIGN_LABELS };
