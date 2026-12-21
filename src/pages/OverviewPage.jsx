import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  MessageSquare,
  RotateCcw,
  X,
} from 'lucide-react';
import {
  CATEGORY_KEYS,
  CATEGORY_META,
  CHAT_METRICS,
} from '../lib/constants';
import { buildPeriodTrend, useViolationSummary } from '../lib/analytics';
import {
  fmtDate, fmtDuration, fmtNum, fmtRange, pct,
} from '../lib/format';
import { usePersistentState } from '../lib/persistentState';
import { averageMpspScopes, buildMpspDetailRows } from '../lib/mpsp';
import { isSameChatTarget, useLastOpenedChat } from '../lib/chatOpenTracker';
import {
  findExistingWorkForAudit,
  findExistingWorkForChat,
  findExistingWorkForCsatNegative,
  findExistingWorkForCsatRating,
  saveWorkDraft,
  workIndicatorShort,
  workIndicatorTitle,
} from '../lib/works';
import {
  OVERVIEW_DIRECTIONS,
  buildDeptStatsForEvents,
  buildEmployeeScopeLookup,
  filterEventsForScope,
  getOverviewLine,
  linesForDirection,
  normalizeDirectionId,
  normalizeLineId,
} from '../lib/overviewScope';
import WorkEditor from '../components/WorkEditor';
import ChatOpenLink from '../components/ChatOpenLink';
import MonthPeriodPicker from '../components/MonthPeriodPicker';
import PeriodRangePicker from '../components/PeriodRangePicker';
import {
  Card,
  CardHeader,
  ChartTooltip,
  EmptyState,
  PageHeader,
  ProgressBar,
} from '../components/ui';

const MPSP_COLORS = {
  solution: '#34d399',
  iteration: '#fbbf24',
  reaction: '#60a5fa',
  resumed: '#fb923c',
  iterations: '#a78bfa',
  escalation: '#f87171',
  fg: '#2dd4bf',
  csat: '#f472b6',
  remaining: 'rgba(148, 163, 184, 0.16)',
};

// Короткие подписи показателей в чипах детализации (полное название — в title).
const MPSP_CHIP_TITLES = {
  solution: 'Решение',
  iteration: 'Итерации',
  reaction: 'Реакции',
  resumed: 'Реопены',
  iterations: 'Сообщений',
  escalation: 'Эскалация 2л',
  fg: 'FG',
  csat: 'Оценка',
};

// Подписи фильтров по показателям слева от детализации.
const MPSP_FILTER_TITLES = {
  solution: 'Решение',
  iteration: 'Итерации',
  reaction: 'Реакции',
  resumed: 'Возобновлённые',
  iterations: 'Сообщений',
  escalation: 'Эскалация 2л',
  fg: 'FG',
  csat: 'Оценка',
};

// В детализации МПСП показатель количества итераций называется «Сообщений»
// (ключ и расчёт в снимках остаются прежними — iterations).
function displayMpspIndicatorTitle(key, fallback = '') {
  if (key === 'iterations') return 'Количество сообщений';
  return fallback || key || '';
}

/** Ссылка на KPI-раздел Saby с месяцем из фильтра «Период» (YYYY-MM → YY.MM). */
function buildKpiMonthUrl(baseUrl, periodKey) {
  const base = baseUrl || 'https://online.saby.ru/page/kpi-employees?scheme=4893';
  const m = /^(\d{4})-(\d{2})$/.exec(String(periodKey || ''));
  const month = m ? `${m[1].slice(2, 4)}.${m[2]}` : '';
  try {
    const url = new URL(base);
    if (month) url.searchParams.set('month', month);
    return url.toString();
  } catch {
    return base;
  }
}

function fmtClock(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return '—';
  const total = Math.round(n);
  const minutes = Math.floor(total / 60);
  const rem = total % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours}:${String(minutes % 60).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${minutes}:${String(rem).padStart(2, '0')}`;
}

function problemChatMetric(key, chat, targetLabel = '') {
  const target = targetLabel ? ` · цель ${targetLabel}` : '';
  switch (key) {
    case 'solution': return `Время решения: ${fmtDuration(chat?.solutionSec)}${target}`;
    case 'iteration': return `Время итерации: ${fmtDuration(chat?.iterationSec)}${target}`;
    case 'reaction': return `Время реакции: ${fmtDuration(chat?.reactionSec)}${target}`;
    case 'iterations': return `Количество сообщений: ${chat?.iterationsCount ?? '—'}${target}`;
    case 'resumed': return `Чат возобновлялся${target}`;
    case 'escalation': return `Эскалация на 2-ю линию${target}`;
    default: return targetLabel ? `цель ${targetLabel}` : '';
  }
}

function chatCountWord(count) {
  const n = Math.abs(Number(count) || 0);
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 > 10 && mod100 < 20) return 'чатов';
  if (mod10 === 1) return 'чат';
  if (mod10 >= 2 && mod10 <= 4) return 'чата';
  return 'чатов';
}

function dateCountWord(count) {
  const n = Math.abs(Number(count) || 0);
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 > 10 && mod100 < 20) return 'дат';
  if (mod10 === 1) return 'дата';
  if (mod10 >= 2 && mod10 <= 4) return 'даты';
  return 'дат';
}

function problemChatBadge(key, chat) {
  switch (key) {
    case 'solution':
      return { text: fmtClock(chat?.solutionSec), title: `Время решения: ${fmtDuration(chat?.solutionSec)}`, wide: false };
    case 'iteration':
      return { text: fmtClock(chat?.iterationSec), title: `Время итерации: ${fmtDuration(chat?.iterationSec)}`, wide: false };
    case 'reaction':
      return { text: fmtClock(chat?.reactionSec), title: `Время реакции: ${fmtDuration(chat?.reactionSec)}`, wide: false };
    case 'iterations':
      return { text: String(chat?.iterationsCount ?? '—'), title: `Количество сообщений: ${chat?.iterationsCount ?? '—'}`, wide: false };
    case 'resumed':
      return { text: 'реопен', title: 'Чат возобновлялся (реопен)', wide: true };
    case 'escalation':
      return { text: '2л', title: 'Эскалация на 2-ю линию', wide: false };
    default:
      return { text: '—', title: '', wide: false };
  }
}

/**
 * Проблемный чат в модальном окне чатового показателя МПСП: ссылка на чат,
 * кнопка «Проработка» и раскрывающаяся форма (Причина, Мера, ссылки
 * «Название — Ссылка», файлы). Сохранение отправляет проработку в
 * «Задачи → Проработки» (POST /api/works).
 */
function ProblemChatWorkItem({
  chat, indicatorKey, indicatorTitle, indicatorShort, targetLabel,
  employeeId, employeeName, groupName, indicatorValue, indicatorDetail, periodLabel,
  existingWork = null, onWorkChanged = null,
}) {
  const [expanded, setExpanded] = useState(false);
  const [savedWork, setSavedWork] = useState(existingWork || null);
  useEffect(() => {
    if (existingWork) setSavedWork(existingWork);
  }, [existingWork]);
  const effectiveWork = savedWork || existingWork;
  // Связь проработок между реестрами: если чат уже прорабатывался в другом
  // показателе (например, в «Решении», а открыт в «Сообщениях») — показываем,
  // по какому реестру найдена существующая запись, и редактируем её через PUT.
  const existingIndicatorKey = String(effectiveWork?.indicatorKey || '');
  const currentIndicatorKey = String(indicatorKey || '');
  const workFromOtherRegistry = Boolean(
    effectiveWork && existingIndicatorKey && currentIndicatorKey
    && existingIndicatorKey !== currentIndicatorKey,
  );
  const otherRegistryShort = workFromOtherRegistry
    ? workIndicatorShort(
      existingIndicatorKey,
      effectiveWork?.indicatorShort || effectiveWork?.indicatorTitle || existingIndicatorKey,
    )
    : '';
  const otherRegistryTitle = workFromOtherRegistry
    ? workIndicatorTitle(
      existingIndicatorKey,
      effectiveWork?.indicatorTitle || effectiveWork?.indicatorShort || existingIndicatorKey,
    )
    : '';
  const workToggleTitle = effectiveWork
    ? (workFromOtherRegistry
      ? `Чат уже прорабатывался по другому реестру — «${otherRegistryShort}» (${otherRegistryTitle}). Нажмите, чтобы открыть и отредактировать существующую проработку`
      : 'Открыть и отредактировать существующую проработку')
    : 'Создать проработку';
  const lastOpenedChat = useLastOpenedChat();
  const chatUrl = chat?.url || (chat?.uuid ? `https://online.saby.ru/consultations/${chat.uuid}` : '');
  const isLastOpened = isSameChatTarget({ uuid: chat?.uuid, url: chatUrl, chatId: chat?.chatId }, lastOpenedChat);
  const metricText = problemChatMetric(indicatorKey, chat, targetLabel);
  const badge = problemChatBadge(indicatorKey, chat);
  const chatTitle = `Чат № ${chat?.chatId || '—'}${chat?.client ? ` · ${chat.client}` : ''}`;
  const subParts = [
    chat?.day ? fmtDate(chat.day) : null,
    chat?.createdAt ? `в ${String(chat.createdAt).slice(11, 16)}` : null,
    chat?.channel || null,
    metricText || null,
  ].filter(Boolean);

  const handleSave = async (draft) => {
    const payload = {
      indicatorKey,
      indicatorTitle,
      indicatorShort,
      targetLabel: targetLabel || '',
      indicatorValue: indicatorValue || '',
      indicatorDetail: indicatorDetail || '',
      metricText,
      periodLabel: periodLabel || '',
      employeeId: employeeId != null ? String(employeeId) : null,
      employeeName,
      groupName: groupName || null,
      chat: {
        chatId: chat?.chatId || null,
        chatUuid: chat?.uuid || null,
        chatUrl: chatUrl || null,
        day: chat?.day || null,
        client: chat?.client || null,
        channel: chat?.channel || null,
        createdAt: chat?.createdAt || null,
        timingKey: chat?.timingKey || null,
        segment: chat?.segment ?? null,
      },
    };
    const work = await saveWorkDraft({ existingWork: effectiveWork, payload, draft });
    setSavedWork(work);
    if (onWorkChanged) onWorkChanged(work);
    setExpanded(false);
    return work;
  };

  return (
    <div className={`mpsp-drill-item is-chat-item ${expanded ? 'is-expanded' : ''} ${isLastOpened ? 'is-last-opened-chat' : ''}`}>
      <div className="mpsp-drill-item-main">
        <span
          className={`mpsp-drill-score is-bad ${badge.wide ? 'is-text' : ''}`}
          title={badge.title}
        >
          {badge.text}
        </span>
        <div className="mpsp-drill-item-text">
          <div className="mpsp-drill-item-title">{chatTitle}</div>
          <div className="mpsp-drill-item-sub">
            {subParts.map((part, index) => (
              <span key={`${index}-${String(part).slice(0, 14)}`}>{part}</span>
            ))}
          </div>
          {workFromOtherRegistry ? (
            <div
              className="mpsp-work-cross-note"
              title={`Чат уже прорабатывался по другому реестру — «${otherRegistryShort}» (${otherRegistryTitle}). Нажмите «Проработка уже есть», чтобы открыть и отредактировать существующую запись.`}
            >
              Уже прорабатывался по другому реестру: «{otherRegistryShort}»
            </div>
          ) : null}
        </div>
      </div>
      <div className="mpsp-drill-links">
        {chatUrl ? (
          <ChatOpenLink href={chatUrl} target="_blank" rel="noopener noreferrer">Открыть чат</ChatOpenLink>
        ) : (
          <span className="mpsp-drill-no-link">ссылка на чат не указана</span>
        )}
        <button
          type="button"
          className={`mpsp-work-toggle ${expanded ? 'is-active' : ''} ${effectiveWork ? 'is-existing' : ''}`}
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          title={workToggleTitle}
        >
          {effectiveWork ? 'Проработка уже есть' : 'Проработка'}
        </button>
      </div>
      {expanded ? (
        <div className="mpsp-work-panel">
          <WorkEditor
            initial={effectiveWork ? {
              reason: effectiveWork.reason,
              measure: effectiveWork.measure,
              links: effectiveWork.links,
              attachments: effectiveWork.attachments,
            } : null}
            onSave={handleSave}
            onCancel={() => setExpanded(false)}
            saveLabel={effectiveWork ? 'Сохранить изменения' : 'Сохранить проработку'}
          />
        </div>
      ) : null}
    </div>
  );
}

/** Базовые поля проработки из контекста показателя/сотрудника/периода. */
function workBasePayload(meta) {
  return {
    indicatorKey: meta.indicatorKey,
    indicatorTitle: meta.indicatorTitle,
    indicatorShort: meta.indicatorShort,
    targetLabel: meta.targetLabel || '',
    indicatorValue: meta.indicatorValue || '',
    indicatorDetail: meta.indicatorDetail || '',
    periodLabel: meta.periodLabel || '',
    employeeId: meta.employeeId != null ? String(meta.employeeId) : null,
    employeeName: meta.employeeName,
    groupName: meta.groupName || null,
  };
}

/** Сохранение проработки в «Задачи → Проработки» (POST /api/works или PUT при наличии). */
function useMpspWorkSaver(payload, existingWork = null, onWorkChanged = null) {
  const [expanded, setExpanded] = useState(false);
  const [savedWork, setSavedWork] = useState(existingWork || null);
  useEffect(() => {
    if (existingWork) setSavedWork(existingWork);
  }, [existingWork]);
  const effectiveWork = savedWork || existingWork;
  const handleSave = async (draft) => {
    const work = await saveWorkDraft({ existingWork: effectiveWork, payload, draft });
    setSavedWork(work);
    if (onWorkChanged) onWorkChanged(work);
    setExpanded(false);
    return work;
  };
  return { expanded, setExpanded, savedWork: effectiveWork, handleSave };
}

function MpspWorkToggle({ expanded, onToggle, hasWork = false }) {
  return (
    <button
      type="button"
      className={`mpsp-work-toggle ${expanded ? 'is-active' : ''} ${hasWork ? 'is-existing' : ''}`}
      onClick={onToggle}
      aria-expanded={expanded}
    >
      {hasWork ? 'Проработка уже есть' : 'Проработка'}
    </button>
  );
}

function MpspWorkExtras({ expanded, setExpanded, savedWork, handleSave }) {
  if (!expanded) return null;
  return (
    <div className="mpsp-work-panel">
      <WorkEditor
        initial={savedWork ? {
          reason: savedWork.reason,
          measure: savedWork.measure,
          links: savedWork.links,
          attachments: savedWork.attachments,
        } : null}
        onSave={handleSave}
        onCancel={() => setExpanded(false)}
        saveLabel={savedWork ? 'Сохранить изменения' : 'Сохранить проработку'}
      />
    </div>
  );
}

/** Проблемный аудит FG с кнопкой «Проработка» (Задачи → Проработки). */
function FgAuditWorkItem({ audit, meta, existingWork = null, onWorkChanged = null }) {
  const lastOpenedChat = useLastOpenedChat();
  const isLastOpened = isSameChatTarget(audit.chatUrl, lastOpenedChat);
  const score = Number(audit.score);
  const scoreClass = Number.isFinite(score) && score >= 80 ? 'is-warn' : 'is-bad';
  const contextLinks = [
    audit.auditUrl ? { title: 'Открыть аудит', url: audit.auditUrl } : null,
    audit.chatUrl ? { title: 'Открыть чат', url: audit.chatUrl } : null,
    audit.recordingUrl ? { title: 'Открыть звонок', url: audit.recordingUrl } : null,
    audit.requestUrl ? { title: 'Обращение', url: audit.requestUrl } : null,
  ].filter(Boolean);
  const kindLabel = audit.kind === 'call' ? 'аудит звонка' : 'аудит чата';
  const metricText = `Аудит FG: балл ${fmtMpspKpiValue(audit.score)}`
    + `${audit.regulation ? ` · ${audit.regulation}` : ''}`
    + `${audit.docNumber ? ` · № ${audit.docNumber}` : ''}`
    + `${audit.date ? ` · ${fmtDate(audit.date)}` : ''}`;
  const { expanded, setExpanded, savedWork, handleSave } = useMpspWorkSaver({
    ...workBasePayload(meta),
    metricText,
    chat: {
      day: audit.date || null,
      channel: audit.regulation || kindLabel,
      chatUrl: null,
    },
    contextLinks,
  }, existingWork, onWorkChanged);
  return (
    <div className={`mpsp-drill-item is-work-item ${expanded ? 'is-expanded' : ''} ${isLastOpened ? 'is-last-opened-chat' : ''}`}>
      <div className="mpsp-drill-item-main">
        <span
          className={`mpsp-drill-score ${scoreClass}`}
          title={`Балл FG: ${fmtMpspKpiValue(audit.score)}`}
        >
          {fmtMpspKpiValue(audit.score)}
        </span>
        <div className="mpsp-drill-item-text">
          <div className="mpsp-drill-item-title">
            {audit.regulation || (audit.kind === 'call' ? 'Аудит звонка в ТП' : 'Аудит чата в ТП')}
            {audit.docNumber ? ` · № ${audit.docNumber}` : ''}
          </div>
          <div className="mpsp-drill-item-sub">
            <span>{audit.date ? fmtDate(audit.date) : 'дата не указана'}</span>
            <span>{kindLabel}</span>
            {audit.auditType ? <span>{audit.auditType}</span> : null}
            {audit.sumScore != null ? (
              <span>сумма баллов {fmtMpspKpiValue(audit.sumScore)}</span>
            ) : null}
            <span>балл FG {fmtMpspKpiValue(audit.score)}</span>
          </div>
        </div>
      </div>
      <div className="mpsp-drill-links">
        {audit.auditUrl ? (
          <a href={audit.auditUrl} target="_blank" rel="noopener noreferrer">
            Открыть аудит
          </a>
        ) : null}
        {audit.chatUrl ? (
          <ChatOpenLink href={audit.chatUrl} target="_blank" rel="noopener noreferrer">
            Открыть чат
          </ChatOpenLink>
        ) : null}
        {audit.recordingUrl ? (
          <a href={audit.recordingUrl} target="_blank" rel="noopener noreferrer">
            Открыть звонок
          </a>
        ) : null}
        {audit.requestUrl ? (
          <a href={audit.requestUrl} target="_blank" rel="noopener noreferrer">
            Обращение
          </a>
        ) : null}
        {!audit.auditUrl && !audit.chatUrl && !audit.recordingUrl && !audit.requestUrl ? (
          <span className="mpsp-drill-no-link">ссылки не загружены</span>
        ) : null}
        <MpspWorkToggle expanded={expanded} onToggle={() => setExpanded((prev) => !prev)} hasWork={Boolean(savedWork)} />
      </div>
      <MpspWorkExtras
        expanded={expanded}
        setExpanded={setExpanded}
        savedWork={savedWork}
        handleSave={handleSave}
      />
    </div>
  );
}

/** Низкая оценка CSAT (1–4) по дню с кнопкой «Проработка». */
function CsatRatingWorkItem({ item, meta, csatThreshold, existingWork = null, onWorkChanged = null }) {
  const lastOpenedChat = useLastOpenedChat();
  const itemChats = Array.isArray(item.chats) ? item.chats : [];
  const isLastOpened = itemChats.some((chat) => isSameChatTarget(chat?.url, lastOpenedChat));
  const firstComment = itemChats.find((chat) => chat?.comment)?.comment || null;
  const contextLinks = itemChats
    .filter((chat) => chat?.url)
    .map((chat, index) => ({
      title: itemChats.length > 1 ? `Чат ${index + 1}` : 'Открыть чат',
      url: chat.url,
    }));
  const metricText = `Оценка клиента «${item.rating}» — ${fmtMpspKpiValue(item.count)} `
    + `${chatCountWord(item.count)}`
    + `${item.date ? ` · ${fmtDate(item.date)}` : ''}`
    + `${firstComment ? ` · комментарий клиента: ${firstComment}` : ''}`;
  const { expanded, setExpanded, savedWork, handleSave } = useMpspWorkSaver({
    ...workBasePayload(meta),
    metricText,
    chat: {
      day: item.date || null,
      channel: null,
      chatUrl: null,
    },
    contextLinks,
  }, existingWork, onWorkChanged);
  return (
    <div className={`mpsp-drill-item is-work-item ${expanded ? 'is-expanded' : ''} ${isLastOpened ? 'is-last-opened-chat' : ''}`}>
      <div className="mpsp-drill-item-main">
        <span
          className={`mpsp-drill-score ${Number(item.rating) <= 2 ? 'is-bad' : 'is-warn'}`}
          title={`Оценка клиента: ${item.rating}`}
        >
          {item.rating}
        </span>
        <div className="mpsp-drill-item-text">
          <div className="mpsp-drill-item-title">
            Оценка «{item.rating}» — {fmtMpspKpiValue(item.count)}{' '}
            {chatCountWord(item.count)}
          </div>
          <div className="mpsp-drill-item-sub">
            <span>{item.date ? fmtDate(item.date) : 'дата не указана'}</span>
            <span>ниже цели CSAT ≥ {fmtMpspKpiValue(csatThreshold)}</span>
            {firstComment ? <span>комментарий клиента: {firstComment}</span> : null}
          </div>
        </div>
      </div>
      <div className="mpsp-drill-links">
        {itemChats.map((chat, chatIndex) => (chat?.url ? (
          <ChatOpenLink
            key={chat.uuid || `${item.date}-${item.rating}-${chatIndex}`}
            href={chat.url}
            target="_blank"
            rel="noopener noreferrer"
            title={chat.comment ? `Комментарий клиента: ${chat.comment}` : chat.url}
          >
            {itemChats.length > 1 ? `Чат ${chatIndex + 1}` : 'Открыть чат'}
          </ChatOpenLink>
        ) : null))}
        <MpspWorkToggle expanded={expanded} onToggle={() => setExpanded((prev) => !prev)} hasWork={Boolean(savedWork)} />
      </div>
      <MpspWorkExtras
        expanded={expanded}
        setExpanded={setExpanded}
        savedWork={savedWork}
        handleSave={handleSave}
      />
    </div>
  );
}

/** Подтверждённый негатив CSAT с кнопкой «Проработка». */
function CsatNegativeWorkItem({ meta, negatives, existingWork = null, onWorkChanged = null }) {
  const metricText = `Подтверждённый негатив — снижение CSAT на 1 · негативов: ${fmtMpspKpiValue(negatives)}`;
  const { expanded, setExpanded, savedWork, handleSave } = useMpspWorkSaver({
    ...workBasePayload(meta),
    metricText,
    chat: {},
    contextLinks: [],
  }, existingWork, onWorkChanged);
  return (
    <div className={`mpsp-drill-item is-work-item ${expanded ? 'is-expanded' : ''}`}>
      <div className="mpsp-drill-item-main">
        <span
          className="mpsp-drill-score is-bad"
          title="Подтверждённый негатив снижает оценку клиента на 1"
        >
          −1
        </span>
        <div className="mpsp-drill-item-text">
          <div className="mpsp-drill-item-title">
            Подтверждённый негатив — снижение CSAT на 1
          </div>
          <div className="mpsp-drill-item-sub">
            <span>негативов: {fmtMpspKpiValue(negatives)}</span>
            <span>подневная разбивка негативов в KPI-схеме Saby не загружается</span>
          </div>
        </div>
      </div>
      <div className="mpsp-drill-links">
        <MpspWorkToggle expanded={expanded} onToggle={() => setExpanded((prev) => !prev)} hasWork={Boolean(savedWork)} />
      </div>
      <MpspWorkExtras
        expanded={expanded}
        setExpanded={setExpanded}
        savedWork={savedWork}
        handleSave={handleSave}
      />
    </div>
  );
}

/**
 * Модальное окно проблемных показателей сотрудника из детализации:
 *   FG   — перечень проблемных аудитов (балл < 90): дата, балл, ссылки на
 *          аудит в Saby и на чат из «Дополнительных полей» карточки аудита;
 *   CSAT — низкие оценки (1–4) по дням и сводка количеств оценок/негативов;
 *   чатовые показатели (Решение, Итерации, Реакции, Реопены,
 *   Количество итераций, Эскалация на 2л) — проблемные чаты сотрудника
 *   с переходом в чат и формой «Проработка».
 */
function MpspDrillModal({
  drill, employee, kpiMeta, fgThreshold, csatThreshold,
  row = null, indicator = null, indicatorDef = null, periodLabel = '',
  onClose,
}) {
  const [works, setWorks] = useState([]);

  useEffect(() => {
    if (!drill) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drill, onClose]);

  useEffect(() => {
    if (!drill) return undefined;
    let cancelled = false;
    fetch(`/api/works?t=${Date.now()}`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled && json && Array.isArray(json.works)) setWorks(json.works);
      })
      .catch(() => { /* API проработок доступно только в dev-режиме */ });
    return () => { cancelled = true; };
  }, [drill]);

  const handleWorkChanged = (work) => {
    if (!work?.id) return;
    setWorks((prev) => {
      const index = prev.findIndex((item) => String(item.id) === String(work.id));
      if (index < 0) return [work, ...prev];
      const next = prev.slice();
      next[index] = work;
      return next;
    });
  };

  if (!drill) return null;
  const isFg = drill.kind === 'fg';
  const isCsat = drill.kind === 'csat';
  const isChat = !isFg && !isCsat;
  const indicatorKey = drill.kind;
  const chatIndicatorKey = isChat ? drill.kind : null;
  const chatIndicatorTitle = displayMpspIndicatorTitle(
    indicatorKey,
    indicatorDef?.title || indicator?.title || indicatorKey || '',
  );
  const chatIndicatorShort = MPSP_FILTER_TITLES[indicatorKey] || chatIndicatorTitle;
  const chatList = chatIndicatorKey && Array.isArray(row?.problemChats?.[chatIndicatorKey])
    ? row.problemChats[chatIndicatorKey]
    : [];
  const workMeta = {
    indicatorKey,
    indicatorTitle: chatIndicatorTitle,
    indicatorShort: chatIndicatorShort,
    targetLabel: indicator?.targetLabel || indicatorDef?.targetLabel || '',
    indicatorValue: indicator?.valueText || '',
    indicatorDetail: indicator?.detailLabel || '',
    periodLabel: periodLabel || '',
    employeeId: row?.id ?? drill.employeeId,
    employeeName: drill.employeeName,
    groupName: row?.groupName || employee?.groupName || null,
  };
  const audits = Array.isArray(employee?.fgAudits) ? employee.fgAudits : [];
  const lowRatings = Array.isArray(employee?.csatLowRatings) ? employee.csatLowRatings : [];
  const counts = employee?.csatRatingCounts || null;
  const negatives = Number(counts?.negatives) || 0;
  const ratingCounts = ['1', '2', '3', '4', '5'].map((rating) => Number(counts?.[rating]) || 0);
  const ratingsTotal = ratingCounts.reduce((sum, value) => sum + value, 0);
  const ratingsAverage = ratingsTotal > 0
    ? ratingCounts.reduce((sum, value, index) => sum + value * (index + 1), 0) / ratingsTotal
    : null;
  const lowRatingGroups = ['1', '2', '3', '4']
    .map((rating) => {
      const items = lowRatings
        .filter((item) => String(item.rating) === rating)
        .sort((a, b) => (
          String(b.date || '').localeCompare(String(a.date || ''))
          || (Number(b.count) || 0) - (Number(a.count) || 0)
        ));
      if (!items.length) return null;
      const chatsCount = items.reduce((sum, item) => sum + (Number(item.count) || 0), 0);
      const datesCount = new Set(items.map((item) => item.date).filter(Boolean)).size;
      const hasWork = items.some((item) => Boolean(findExistingWorkForCsatRating(works, item, workMeta)));
      return { rating, items, chatsCount, datesCount, hasWork };
    })
    .filter(Boolean);
  const title = isFg
    ? 'Проблемные аудиты FG'
    : isChat
      ? `Проблемные чаты: ${chatIndicatorShort}`
      : 'Проблемные чаты CSAT';
  const targetText = isFg
    ? `FG ${fmtMpspKpiValue(employee?.fg)} · цель ≥ ${fmtMpspKpiValue(fgThreshold)} (80–90 — зачёт 50%)`
    : isChat
      ? `${chatIndicatorTitle}: ${indicator?.valueText || '—'} · цель ${indicator?.targetLabel || indicatorDef?.targetLabel || '—'}`
      : `CSAT ${fmtMpspKpiValue(employee?.csat)} · цель ≥ ${fmtMpspKpiValue(csatThreshold)}`;

  return (
    <div
      className="modal-backdrop emp-modal-backdrop mpsp-drill-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="emp-modal mpsp-drill-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`${title}: ${drill.employeeName}`}
      >
        <div className="mpsp-drill-head">
          <div className="mpsp-drill-head-text">
            <div className="mpsp-drill-eyebrow">{title}</div>
            <h3>{drill.employeeName}</h3>
            <div className="mpsp-drill-sub">
              <span>{targetText}</span>
              {(row?.groupName || employee?.groupName) ? (
                <span>{row?.groupName || employee?.groupName}</span>
              ) : null}
              {isChat && periodLabel ? (
                <span>период {periodLabel}</span>
              ) : null}
              {!isChat && kpiMeta?.period ? (
                <span>KPI {fmtRange(kpiMeta.period.dateStart, kpiMeta.period.dateEnd)}</span>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            className="mpsp-drill-close"
            onClick={onClose}
            aria-label="Закрыть"
            title="Закрыть"
          >
            <X size={18} />
          </button>
        </div>

        {isChat ? (
          chatList.length ? (
            <>
              <div className="mpsp-drill-caption">
                Проблемные чаты по показателю «{chatIndicatorTitle}» — {chatList.length}
                {indicator?.detailLabel ? ` · ${indicator.detailLabel}` : ''}
              </div>
              <div className="mpsp-drill-list mpsp-drill-chat-list">
                {chatList.map((chat, index) => (
                  <ProblemChatWorkItem
                    key={`${chat.chatId || 'chat'}-${chat.timingKey || ''}-${chat.day || ''}-${index}`}
                    chat={chat}
                    indicatorKey={chatIndicatorKey}
                    indicatorTitle={chatIndicatorTitle}
                    indicatorShort={chatIndicatorShort}
                    targetLabel={indicator?.targetLabel || indicatorDef?.targetLabel || ''}
                    employeeId={row?.id ?? drill.employeeId}
                    employeeName={drill.employeeName}
                    groupName={row?.groupName || employee?.groupName || null}
                    indicatorValue={indicator?.valueText || ''}
                    indicatorDetail={indicator?.detailLabel || ''}
                    periodLabel={periodLabel || ''}
                    existingWork={findExistingWorkForChat(works, chat, chatIndicatorKey)}
                    onWorkChanged={handleWorkChanged}
                  />
                ))}
              </div>
            </>
          ) : (
            <div className="mpsp-detail-empty">
              Проблемные чаты по показателю «{chatIndicatorTitle}» за выбранный период не найдены.
            </div>
          )
        ) : isFg ? (
          audits.length ? (
            <>
              <div className="mpsp-drill-caption">
                Аудиты с баллом ниже цели (FG &lt; {fmtMpspKpiValue(fgThreshold)}) — {audits.length}
              </div>
              <div className="mpsp-drill-list">
                {audits.map((audit, index) => (
                  <FgAuditWorkItem
                    key={`${audit.uuid || audit.docId || audit.docNumber || index}`}
                    audit={audit}
                    meta={workMeta}
                    existingWork={findExistingWorkForAudit(works, audit, workMeta)}
                    onWorkChanged={handleWorkChanged}
                  />
                ))}
              </div>
            </>
          ) : (
            <div className="mpsp-detail-empty">
              Проблемные аудиты FG по этому сотруднику не загружены в KPI-снимок. Проверьте
              синхронизацию KPI или откройте раздел KPI в Saby.
            </div>
          )
        ) : (
          <>
            {counts ? (
              <div className="mpsp-drill-summary" aria-label="Количество оценок CSAT">
                {['1', '2', '3', '4', '5'].map((rating) => (
                  <span
                    key={rating}
                    className={`mpsp-drill-summary-item ${Number(rating) <= 4 ? 'is-bad' : 'is-good'}`}
                  >
                    Оценок «{rating}»
                    <b>{fmtMpspKpiValue(counts[rating] ?? 0)}</b>
                  </span>
                ))}
                {counts.negatives != null ? (
                  <span className="mpsp-drill-summary-item is-bad">
                    Негативов
                    <b>{fmtMpspKpiValue(counts.negatives)}</b>
                  </span>
                ) : null}
              </div>
            ) : null}
            {counts && ratingsAverage != null ? (
              <div className="mpsp-drill-formula">
                Среднее по оценкам клиентов: <b>{ratingsAverage.toFixed(2).replace('.', ',')}</b>
                {' '}· подтверждённые негативы: <b>{fmtMpspKpiValue(negatives)}</b> (каждый снижает оценку на 1 балл из 5)
                {' '}→ CSAT <b>{fmtMpspKpiValue(employee?.csat)}</b>
              </div>
            ) : null}
            {lowRatings.length || negatives > 0 ? (
              <>
                {lowRatingGroups.length ? (
                  <div className="mpsp-csat-groups">
                    {lowRatingGroups.map((group) => (
                      <details className="mpsp-csat-group" key={group.rating}>
                        <summary className="mpsp-csat-group-summary">
                          <span className="mpsp-csat-group-rating">Оценка «{group.rating}»</span>
                          <span className="mpsp-csat-group-meta">
                            {fmtMpspKpiValue(group.chatsCount)} {chatCountWord(group.chatsCount)}
                            {' · '}
                            {fmtMpspKpiValue(group.datesCount)} {dateCountWord(group.datesCount)}
                          </span>
                          {group.hasWork ? (
                            <span className="mpsp-csat-group-work">проработка уже есть</span>
                          ) : null}
                        </summary>
                        <div className="mpsp-csat-group-body mpsp-drill-list">
                          {group.items.map((item, index) => (
                            <CsatRatingWorkItem
                              key={`${item.rating}-${item.date}-${index}`}
                              item={item}
                              meta={workMeta}
                              csatThreshold={csatThreshold}
                              existingWork={findExistingWorkForCsatRating(works, item, workMeta)}
                              onWorkChanged={handleWorkChanged}
                            />
                          ))}
                        </div>
                      </details>
                    ))}
                  </div>
                ) : null}
                {negatives > 0 ? (
                  <div className="mpsp-drill-list mpsp-csat-negative-list">
                    <CsatNegativeWorkItem
                      meta={workMeta}
                      negatives={negatives}
                      existingWork={findExistingWorkForCsatNegative(works, workMeta)}
                      onWorkChanged={handleWorkChanged}
                    />
                  </div>
                ) : null}
              </>
            ) : (
              <div className="mpsp-detail-empty">
                Низкие оценки CSAT по этому сотруднику не загружены в KPI-снимок (нет оценок 1–4
                и подтверждённых негативов в KPI-схеме Saby).
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function fmtScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toFixed(1).replace('.', ',');
}

const mpspKpiNumberFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

function fmtMpspKpiValue(value) {
  if (value == null || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return mpspKpiNumberFormat.format(n);
}

function deltaVs(prev, cur) {
  if (!prev || prev === 0) return null;
  return Math.round(((cur - prev) / prev) * 100);
}

function formatMpspPeriodLabel(startDay, endDay) {
  if (!startDay) return '—';
  const end = endDay || startDay;
  return startDay === end ? fmtDate(startDay) : fmtRange(startDay, end);
}

function coverageStatusOf(days, day) {
  const snap = days?.[day];
  if (!snap) return 'none';
  const status = snap.coverage?.status;
  if (status === 'none') return 'none';
  if (status === 'partial' || status === 'night_gap' || status === 'full') return status;
  return 'full';
}

const MPSP_STATUS_LABELS = {
  none: 'данных нет',
  partial: 'данные менее чем за полдня',
  night_gap: 'нет данных за ночной промежуток 20–24, 0–8',
  full: 'данные за весь день',
};

const MPSP_CAL_LEGEND = [
  { status: 'none', label: 'нет данных' },
  { status: 'partial', label: 'меньше полдня' },
  { status: 'night_gap', label: 'нет ночных данных 20–24, 0–8' },
  { status: 'full', label: 'данные за весь день' },
];


export default function OverviewPage({ dataset, onNavigate }) {
  const periods = dataset.violations.periods || [];
  const [periodKey, setPeriodKey] = usePersistentState('overview.periodKey', periods.at(-1)?.key || '');
  const [directionRaw, setDirectionKey] = usePersistentState('overview.directionKey', 'edo');
  const directionId = normalizeDirectionId(directionRaw);
  const [lineRaw, setLineId] = usePersistentState('overview.lineKey', 'edo-1l');
  const activeLineId = normalizeLineId(lineRaw, directionId);
  const activeLine = getOverviewLine(activeLineId);
  const availableLines = linesForDirection(directionId);
  const [mpspGroupRaw, setMpspGroupRaw] = usePersistentState('overview.groupKey', '');
  const [absenceGroupRaw, setAbsenceGroupRaw] = usePersistentState('overview.absenceGroupKey', '');
  const mpspGroupOption = activeLine.groups.find((group) => group.value === mpspGroupRaw) || null;
  const absenceGroupOption = activeLine.groups.find((group) => group.value === absenceGroupRaw) || null;
  const [mpspPeriod, setMpspPeriod] = usePersistentState('overview.mpspPeriod', null);
  const [mpspDetailIndicator, setMpspDetailIndicator] = useState(null);
  const [mpspDrill, setMpspDrill] = useState(null);
  const [mpspHoverKey, setMpspHoverKey] = useState(null);

  const resetMpspDetailState = () => {
    setMpspDetailIndicator(null);
    setMpspDrill(null);
  };

  const handleLineChange = (nextLineId) => {
    const nextLine = getOverviewLine(nextLineId);
    setLineId(nextLine.id);
    setMpspGroupRaw('');
    setAbsenceGroupRaw('');
    resetMpspDetailState();
  };

  const handleDirectionChange = (nextDirectionRaw) => {
    const nextDirection = normalizeDirectionId(nextDirectionRaw);
    setDirectionKey(nextDirection);
    const nextLines = linesForDirection(nextDirection);
    if (!nextLines.some((line) => line.id === activeLineId)) {
      handleLineChange(nextLines[0]?.id || activeLineId);
    }
  };

  const employeeScopeByName = useMemo(
    () => buildEmployeeScopeLookup(dataset.employees?.groups || []),
    [dataset.employees],
  );

  // Фильтры «Направление → Линия → Группа» сужают события отсутствий:
  // сначала берём подразделения выбранной линии, затем (если выбрана) группу.
  const scopedPeriods = useMemo(() => periods.map((p) => {
    const events = filterEventsForScope(p.events || [], activeLine, absenceGroupOption, employeeScopeByName);
    const byCategory = Object.fromEntries(
      CATEGORY_KEYS.map((k) => [k, events.filter((e) => e.category === k).length]),
    );
    const deptStats = buildDeptStatsForEvents(events, p.deptStats || [], employeeScopeByName);
    return { ...p, events, totalEvents: events.length, byCategory, deptStats };
  }), [periods, activeLine, absenceGroupOption, employeeScopeByName]);

  const persistedPeriodIndex = scopedPeriods.findIndex((p) => p.key === periodKey);
  const periodIndex = persistedPeriodIndex >= 0 ? persistedPeriodIndex : Math.max(0, scopedPeriods.length - 1);
  const activePeriodKey = scopedPeriods[periodIndex]?.key || periodKey || '';
  const period = scopedPeriods[periodIndex] || scopedPeriods.at(-1) || null;
  const prevPeriod = periodIndex > 0 ? scopedPeriods[periodIndex - 1] : null;
  const summary = useViolationSummary(period);

  const trend = useMemo(
    () =>
      buildPeriodTrend(scopedPeriods).map((row) => ({
        ...row,
        fullLabel: row.fullLabel,
      })),
    [scopedPeriods],
  );

  // Блок «Чаты» показывает мониторируемую линию, соответствующую выбранной
  // линии «Сводки» (для линий без мониторинга чатов блок не выводится).
  const chatLineOptions = useMemo(() => {
    if (dataset.chats.lines?.length) return dataset.chats.lines;
    const key = dataset.chats.line?.folder || dataset.chats.line?.key || 'channel,334073';
    return [{
      key,
      folder: key,
      name: dataset.chats.line?.name || '1-я линия ЭДО',
      channels: dataset.chats.line?.channels || [],
    }];
  }, [dataset.chats]);
  const defaultChatLineKey = chatLineOptions[0]?.folder || chatLineOptions[0]?.key || 'channel,334073';
  const activeChatLineKey = activeLine.chatLineKey
    && chatLineOptions.some((line) => (line.folder || line.key) === activeLine.chatLineKey)
    ? activeLine.chatLineKey
    : null;
  const activeLineData = activeChatLineKey === defaultChatLineKey
    ? dataset.chats
    : (dataset.chats.byLine?.[activeChatLineKey] || { snapshots: [] });
  // Виджет «Чаты» на «Сводке» тоже показывает актуальный срез текущего дня:
  // запрашиваем лёгкий /api/chats/live только для выбранной линии, не перечитывая
  // весь dataset.json.
  const [liveChatSlice, setLiveChatSlice] = useState(null);
  const liveChatDay = useMemo(
    () => new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10),
    [],
  );
  useEffect(() => {
    if (!activeChatLineKey) {
      setLiveChatSlice(null);
      return undefined;
    }
    const controller = new AbortController();
    let cancelled = false;
    const fetchLive = async () => {
      try {
        const res = await fetch(
          `/api/chats/live?lineKey=${encodeURIComponent(activeChatLineKey)}&day=${encodeURIComponent(liveChatDay)}`,
          { cache: 'no-store', signal: controller.signal },
        );
        if (!res.ok) return;
        const json = await res.json().catch(() => null);
        if (cancelled || !json?.ok) return;
        setLiveChatSlice({
          lineKey: json.lineKey || activeChatLineKey,
          day: json.day || liveChatDay,
          lineData: json.lineData || null,
        });
      } catch {
        // оставляем данные из датасета; следующий тик повторит запрос
      }
    };
    fetchLive();
    const timer = setInterval(fetchLive, 15000);
    return () => {
      cancelled = true;
      controller.abort();
      clearInterval(timer);
    };
  }, [activeChatLineKey, liveChatDay]);
  const liveChatLineData = liveChatSlice
    && liveChatSlice.lineKey === activeChatLineKey
    && liveChatSlice.day === liveChatDay
    && liveChatSlice.lineData
    ? liveChatSlice.lineData
    : null;
  const chatSnapshots = activeLineData.snapshots || [];
  const liveLatestSnap = liveChatLineData?.snapshots?.length
    ? liveChatLineData.snapshots[liveChatLineData.snapshots.length - 1]
    : null;
  const latestSnap = activeChatLineKey ? (liveLatestSnap || chatSnapshots.at(-1) || null) : null;
  const chatTotals = latestSnap?.totals || null;
  const chatResumedCount = useMemo(() => {
    if (!activeChatLineKey || !latestSnap?.day) return null;
    const ids = new Set();
    const timings = liveChatLineData?.chatTimings?.length
      ? liveChatLineData.chatTimings
      : (activeLineData.chatTimings || []);
    for (const timing of timings) {
      if (!timing?.resumed) continue;
      const rawTs = timing.sessionStartRaw || timing.takenAt || timing.closedAt || timing.lastMessageAt || '';
      const day = timing.day || String(rawTs).slice(0, 10);
      if (day !== latestSnap.day) continue;
      ids.add(String(timing.id || rawTs));
    }
    return ids.size;
  }, [activeChatLineKey, latestSnap, activeLineData, liveChatLineData]);

  // МПСП: снимки закрытых дней; период может включать несколько дней —
  // итог и показатели усредняются только по дням, где есть данные.
  const mpspDaysMap = dataset.mpsp?.days || {};
  const mpspAllDays = useMemo(() => Object.keys(mpspDaysMap).sort(), [mpspDaysMap]);
  const mpspLatestDay = dataset.mpsp?.latestDay || mpspAllDays.at(-1) || null;
  // Группа МПСП зависит от выбранной линии: для 1л ЭДО — агрегат пяти групп
  // (group = null), для остальных линий — их группа/подгруппа из снимка.
  const activeMpspGroup = mpspGroupOption?.mpspGroup ?? activeLine.defaultMpspGroup ?? '';
  const mpspScopeLabel = mpspGroupOption?.label || activeLine.label;
  const persistedMpspPeriod = mpspPeriod
    && /^\d{4}-\d{2}-\d{2}$/.test(String(mpspPeriod.start || ''))
    && /^\d{4}-\d{2}-\d{2}$/.test(String(mpspPeriod.end || ''))
    ? mpspPeriod
    : null;
  const mpspStartDay = persistedMpspPeriod?.start || mpspLatestDay || null;
  const mpspEndDay = persistedMpspPeriod?.end || mpspStartDay || null;
  const [mpspRangeStart, mpspRangeEnd] = mpspStartDay && mpspEndDay && mpspStartDay > mpspEndDay
    ? [mpspEndDay, mpspStartDay]
    : [mpspStartDay, mpspEndDay];

  const mpspDayScopes = useMemo(() => {
    if (!mpspRangeStart || !mpspRangeEnd) return [];
    const result = [];
    for (const day of Object.keys(mpspDaysMap).sort()) {
      if (day < mpspRangeStart || day > mpspRangeEnd) continue;
      const snap = mpspDaysMap[day];
      const scope = activeMpspGroup ? snap?.groups?.[activeMpspGroup] : snap;
      if (!scope || scope.hasData === false || !Array.isArray(scope.indicators)) continue;
      result.push({ day, snap, scope });
    }
    return result;
  }, [mpspDaysMap, mpspRangeStart, mpspRangeEnd, activeMpspGroup]);

  const mpspAverage = useMemo(() => averageMpspScopes(mpspDayScopes), [mpspDayScopes]);
  const mpspIndicators = mpspAverage?.indicators || [];
  const mpspEarnedExact = mpspIndicators.reduce(
    (sum, ind) => sum + (Number(ind.earnedExact) || Number(ind.earned) || 0),
    0,
  );
  const mpspRemaining = Math.max(0, 100 - mpspEarnedExact);
  const mpspChartData = [
    ...mpspIndicators
      .map((ind) => ({
        key: ind.key,
        name: ind.title,
        value: Math.max(0, Number(ind.earnedExact ?? ind.earned) || 0),
        fill: MPSP_COLORS[ind.key] || '#7c8cff',
      }))
      .filter((item) => item.value > 0.0001),
    ...(mpspRemaining > 0.005
      ? [{
          key: 'remaining',
          name: 'Не достигнуто',
          value: mpspRemaining,
          fill: MPSP_COLORS.remaining,
        }]
      : []),
  ];
  const mpspHoverItem = mpspHoverKey
    ? mpspChartData.find((item) => item.key === mpspHoverKey) || null
    : null;

  if (!period || !summary) {
    return (
      <div className="page">
        <PageHeader eyebrow="Сводка" title="Сводка аналитики" />
        <Card>
          <EmptyState
            title="Нет данных по отсутствиям"
            text="Положите отчёты report_*.json в папку «Нарушения/data» или синхронизируйте данные с Saby."
          />
        </Card>
      </div>
    );
  }

  // Детализация МПСП по сотрудникам за выбранный период: все показатели МПСП
  // (чатовые — по таймингам сотрудника, FG/CSAT — из KPI) и средний дневной
  // вклад/недобор FG и CSAT; дни без данных в среднем не участвуют.
  const mpspDetail = buildMpspDetailRows(mpspDayScopes);
  const mpspDetailRows = mpspDetail.rows;
  const mpspDetailChatRowsCount = mpspDetailRows.filter((row) => row.hasChatData).length;
  const mpspDetailFilterDefs = mpspDetail.indicatorDefs.map((def) => ({
    ...def,
    title: displayMpspIndicatorTitle(def.key, def.title),
    label: MPSP_FILTER_TITLES[def.key] || def.title,
    count: mpspDetailRows.filter((row) => (
      row.indicators.some((ind) => ind.key === def.key && ind.problem)
    )).length,
  }));
  const mpspDetailVisible = mpspDetailIndicator
    ? mpspDetailRows.filter((row) => (
      row.indicators.some((ind) => ind.key === mpspDetailIndicator && ind.problem)
    ))
    : mpspDetailRows;
  const mpspDetailFilterDef = mpspDetailIndicator
    ? (mpspDetail.indicatorDefs.find((def) => def.key === mpspDetailIndicator) || null)
    : null;
  const mpspFgThreshold = mpspDetail.thresholds.fg;
  const mpspCsatThreshold = mpspDetail.thresholds.csat;
  const mpspLatestScope = mpspDayScopes.at(-1) || null;
  const mpspKpiMeta = mpspLatestScope?.scope?.kpi || mpspLatestScope?.snap?.kpi || null;
  const mpspKpiUrl = buildKpiMonthUrl(
    mpspKpiMeta?.sourceUrl || dataset.mpsp?.sourceUrl,
    mpspRangeEnd?.slice(0, 7) || activePeriodKey || period?.key,
  );
  const mpspDrillEmployee = mpspDrill
    ? (mpspKpiMeta?.employees || []).find((emp) => (
      mpspDrill.employeeId != null
        ? String(emp.id) === String(mpspDrill.employeeId)
        : emp.name === mpspDrill.employeeName
    )) || null
    : null;
  const mpspDrillRow = mpspDrill
    ? mpspDetailRows.find((row) => (
      mpspDrill.employeeId != null
        ? String(row.id) === String(mpspDrill.employeeId)
        : row.name === mpspDrill.employeeName
    )) || null
    : null;
  const mpspDrillIndicator = mpspDrill && mpspDrillRow
    ? (mpspDrillRow.indicators.find((ind) => ind.key === mpspDrill.kind) || null)
    : null;
  const mpspDrillDef = mpspDrill
    ? (mpspDetail.indicatorDefs.find((def) => def.key === mpspDrill.kind) || null)
    : null;
  const mpspDetailPeriodLabel = mpspRangeStart
    ? formatMpspPeriodLabel(mpspRangeStart, mpspRangeEnd)
    : '';
  const pieData = CATEGORY_KEYS.map((key) => ({
    key,
    name: CATEGORY_META[key].label,
    value: summary.byCategory[key],
    fill: CATEGORY_META[key].color,
  })).filter((d) => d.value > 0);

  const deptData = [...summary.departments].sort((a, b) => b.events - a.events);

  const chatTiles = [
    { key: 'new', value: chatTotals?.new, icon: MessageSquare },
    { key: 'inProgress', value: chatTotals?.inProgress, icon: Clock },
    { key: 'unanswered', value: chatTotals?.unanswered, icon: AlertTriangle },
    { key: 'completed', value: chatTotals?.completed, icon: CheckCircle2 },
    { key: 'resumed', value: chatResumedCount, icon: RotateCcw },
  ];

  const absenceTiles = [
    {
      key: 'total',
      label: 'Всего событий',
      value: summary.total,
      color: '#7c8cff',
      onClick: () => onNavigate('violations', { period: period.key }),
      title: `Открыть сводку по всем категориям · ${period.label}`,
    },
    ...CATEGORY_KEYS.map((key) => ({
      key,
      label: CATEGORY_META[key].label,
      value: summary.byCategory[key],
      color: CATEGORY_META[key].color,
      onClick: () => onNavigate('violations', { category: key, period: period.key }),
      title: `Открыть сводку: ${CATEGORY_META[key].label} · ${period.label}`,
    })),
  ];

  return (
    <div className="page">
      <PageHeader
        eyebrow="Сводка"
        title="Сводка аналитики"
        actions={
          <div className="overview-filters">
            <label className="select-wrap">
              <span className="select-label">Направление</span>
              <select
                className="select overview-direction-select"
                value={directionId}
                onChange={(e) => handleDirectionChange(e.target.value)}
                aria-label="Направление"
              >
                {OVERVIEW_DIRECTIONS.map((direction) => (
                  <option key={direction.id} value={direction.id}>{direction.label}</option>
                ))}
              </select>
            </label>
            <label className="select-wrap">
              <span className="select-label">Линия</span>
              <select
                className="select overview-line-select"
                value={activeLineId}
                onChange={(e) => handleLineChange(e.target.value)}
                aria-label="Линия"
              >
                {availableLines.map((line) => (
                  <option key={line.id} value={line.id}>{line.label}</option>
                ))}
              </select>
            </label>
          </div>
        }
      />

      <Card className="mpsp-card">
        <CardHeader
          title="МПСП"
          subtitle="Мульти-показательная система поддержки"
          actions={
            <div className="mpsp-controls">
              <label className="select-wrap select-wrap-compact mpsp-group-select">
                <select
                  className="select"
                  value={mpspGroupOption?.value || ''}
                  onChange={(e) => {
                    setMpspGroupRaw(e.target.value);
                    resetMpspDetailState();
                  }}
                  aria-label="Группа для расчёта МПСП"
                >
                  <option value="">Все группы</option>
                  {activeLine.groups.map((group) => (
                    <option key={group.value} value={group.value}>{group.label}</option>
                  ))}
                </select>
              </label>
              <PeriodRangePicker
                latestDay={mpspLatestDay}
                value={mpspRangeStart ? { start: mpspRangeStart, end: mpspRangeEnd } : null}
                onChange={(next) => {
                  setMpspPeriod(next);
                  resetMpspDetailState();
                }}
                statusOf={(day) => coverageStatusOf(mpspDaysMap, day)}
                statusLabels={MPSP_STATUS_LABELS}
                legend={MPSP_CAL_LEGEND}
                showLabel={false}
                dialogLabel="Выбор периода МПСП"
              />
            </div>
          }
        />
        {!mpspAverage ? (
          <EmptyState
            title={mpspRangeStart ? 'Нет данных за выбранный период' : 'Нет зафиксированного расчёта МПСП'}
            text={mpspRangeStart
              ? `За период ${formatMpspPeriodLabel(mpspRangeStart, mpspRangeEnd)} нет зафиксированных снимков МПСП по группе «${mpspScopeLabel}». Дни без данных не учитываются в среднем — выберите другой период или группу.`
              : 'МПСП фиксируется после закрытия дня, когда в данных есть тайминги чатов и KPI-снимок FG/CSAT из Saby. Проверьте синхронизацию KPI или повторите сбор данных.'}
          />
        ) : (
          <>
            <div className="mpsp-layout">
              <div className="mpsp-chart-panel">
              <div className="mpsp-chart-area">
              <div className="mpsp-chart-wrap">
                <ResponsiveContainer width="100%" height={270}>
                  <PieChart accessibilityLayer={false}>
                    <Pie
                      isAnimationActive={false}
                      data={mpspChartData}
                      dataKey="value"
                      nameKey="name"
                      innerRadius="66%"
                      outerRadius="92%"
                      startAngle={90}
                      endAngle={-270}
                      paddingAngle={mpspChartData.length > 1 ? 1.6 : 0}
                      cornerRadius={4}
                      stroke="none"
                      onMouseEnter={(_, index) => setMpspHoverKey(mpspChartData[index]?.key || null)}
                      onMouseLeave={() => setMpspHoverKey(null)}
                    >
                      {mpspChartData.map((entry) => (
                        <Cell key={entry.key} fill={entry.fill} />
                      ))}
                    </Pie>
                  </PieChart>
                </ResponsiveContainer>
                <div className="mpsp-center" aria-label={`Итог МПСП ${fmtScore(mpspAverage.total)} процентов`}>
                  <div className="mpsp-total">{fmtScore(mpspAverage.total)}%</div>
                  <div className="mpsp-total-cap">итог МПСП</div>
                  <div className="mpsp-total-sub">{fmtScore(mpspEarnedExact)} из 100</div>
                </div>
              </div>
              </div>

              <div
                className={`mpsp-hover-readout ${mpspHoverItem ? 'is-active' : ''}`}
                aria-live="polite"
              >
                {mpspHoverItem ? (
                  <>
                    <span className="mpsp-hover-dot" style={{ background: mpspHoverItem.fill }} />
                    <span className="mpsp-hover-name">{mpspHoverItem.name}</span>
                    <span className="mpsp-hover-value" title="Вклад показателя в итог МПСП">
                      {fmtScore(mpspHoverItem.value)}
                    </span>
                  </>
                ) : (
                  <span className="mpsp-hover-hint">
                    Наведите на сегмент, чтобы увидеть вклад показателя
                  </span>
                )}
              </div>

              <div className="mpsp-chart-footer">
              <a
                className="mpsp-source-link"
                href={mpspKpiUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                Открыть KPI-раздел Saby
              </a>

              <details className="mpsp-formula">
                <summary>Как считается итог МПСП</summary>
                <div className="mpsp-formula-body">
                  <p>
                    Итог — сумма вкладов по весам: вес показателя × достижение цели.
                    Для возобновлённых чатов цель — не более 10%, для эскалаций на 2л — не более 5%
                    (меньше — лучше): при факте в пределах цели вклад полный, при превышении
                    он снижается пропорционально (цель / факт). Чатовые показатели считаются
                    по сотрудникам с данными о времени решения, итерации и реакции (работающие
                    с чатами); FG и CSAT берутся из месячного KPI-схемы Saby (пять групп
                    1л ЭДО) по всем сотрудникам выбранной группы с заполненной оценкой — без
                    пересчёта по активным в чатах отдельного дня. FG — с частичным зачётом: 90 и выше —
                    100%, 80–90 — 50%, ниже 80 — 0%. CSAT — доля сотрудников с оценкой
                    клиента ≥ 4,5 (оценка клиента — средняя по оценкам клиентов, каждый
                    подтверждённый негатив снижает её на 1 балл из 5). Снимок закрытого дня не пересчитывается при
                    последующих обновлениях данных.
                  </p>
                  <p>
                    За период итог и показатели усредняются по дням, в которых есть
                    зафиксированные данные; дни без записей МПСП не учитываются.
                  </p>
                </div>
              </details>
              </div>
            </div>

            <div className="mpsp-widgets" aria-label="Показатели МПСП">
              {mpspIndicators.map((ind) => {
                const color = MPSP_COLORS[ind.key] || '#7c8cff';
                const achievementPct = Math.max(
                  0,
                  Math.min(100, Number(ind.achievementPct) || 0),
                );
                return (
                  <div
                    className="mpsp-widget"
                    key={ind.key}
                    title={`${ind.title}: ${ind.factLabel} · ${ind.detailLabel}`}
                  >
                    <div className="mpsp-widget-head">
                      <span className="mpsp-widget-name">
                        <span className="mpsp-widget-dot" style={{ background: color }} />
                        {ind.title}
                      </span>
                      <span
                        className="mpsp-widget-weight"
                        title={`Вес показателя в итоге МПСП — ${ind.weight}%`}
                      >
                        вес {ind.weight}%
                      </span>
                    </div>
                    <div className="mpsp-widget-values">
                      <span className="mpsp-widget-fact">{ind.factLabel}</span>
                      <span className="mpsp-widget-target">{ind.targetLabel}</span>
                    </div>
                    <ProgressBar value={achievementPct} color={color} height={5} />
                    <div className="mpsp-widget-foot">
                      <span className="mpsp-widget-detail">{ind.detailLabel}</span>
                      <span
                        className="mpsp-widget-earned"
                        title={`Вклад в итог: ${fmtScore(ind.earned)} из ${ind.weight}`}
                      >
                        {fmtScore(ind.earned)} <em>из {ind.weight}</em>
                      </span>
                    </div>
                  </div>
                );
              })}
              </div>
            </div>

            <details className="mpsp-detail-spoiler">
              <summary className="mpsp-detail-summary">
                <span className="mpsp-detail-summary-title">Детализация</span>
              </summary>
              <div className="mpsp-detail-body">
                <aside className="mpsp-detail-sidebar" aria-label="Фильтры по показателям МПСП">
                  <div className="mpsp-detail-sidebar-title">Показатели</div>
                  <button
                    type="button"
                    className={`mpsp-detail-filter ${!mpspDetailIndicator ? 'is-active' : ''}`}
                    onClick={() => setMpspDetailIndicator(null)}
                    aria-pressed={!mpspDetailIndicator}
                  >
                    <span>Все показатели</span>
                    <b>{mpspDetailRows.length}</b>
                  </button>
                  {mpspDetailFilterDefs.map((def) => (
                    <button
                      key={def.key}
                      type="button"
                      className={`mpsp-detail-filter ${mpspDetailIndicator === def.key ? 'is-active' : ''}`}
                      onClick={() => setMpspDetailIndicator((prev) => (prev === def.key ? null : def.key))}
                      aria-pressed={mpspDetailIndicator === def.key}
                      title={`${def.title}: сотрудники, у которых показатель ниже цели`}
                    >
                      <span>{def.label}</span>
                      <b>{def.count}</b>
                    </button>
                  ))}
                </aside>
                <div className="mpsp-detail-main">
                  <div className="mpsp-detail-head">
                    {mpspDetailFilterDef ? (
                      <button
                        type="button"
                        className="mpsp-detail-reset"
                        onClick={() => setMpspDetailIndicator(null)}
                      >
                        Сбросить фильтр: {displayMpspIndicatorTitle(mpspDetailFilterDef.key, mpspDetailFilterDef.title)}
                      </button>
                    ) : null}
                    {mpspDetailRows.length > 0 ? (
                      <div className="mpsp-detail-note">
                        {mpspDetailChatRowsCount > 0
                          ? `Чатовые показатели есть у ${mpspDetailChatRowsCount} из ${mpspDetailRows.length} сотрудников за период; у остальных отображается «—».`
                          : 'Чатовых данных за период нет ни у одного сотрудника — показатели чатов отображаются как «—».'}
                      </div>
                    ) : null}
                  </div>

                  {!mpspDetailRows.length ? (
                    <div className="mpsp-detail-empty">
                      {mpspKpiMeta?.employees?.length === 0
                        ? `В KPI-схеме ${mpspKpiMeta?.schemeId || 4893} нет сотрудников с данными KPI по группе «${mpspScopeLabel}» — детализация недоступна.`
                        : 'Нет данных KPI для детализации по сотрудникам.'}
                    </div>
                  ) : mpspDetailVisible.length === 0 ? (
                    <div className="mpsp-detail-empty">
                      {mpspDetailIndicator
                        ? `В выборке нет сотрудников с показателем ниже цели по «${displayMpspIndicatorTitle(mpspDetailFilterDef?.key, mpspDetailFilterDef?.title) || mpspDetailIndicator}».`
                        : 'Нет сотрудников для отображения.'}
                    </div>
                  ) : (
                    <div className="mpsp-detail-list">
                      {mpspDetailVisible.map((row) => {
                        const failed = row.loss > 0.0005;
                        // Показываем все показатели МПСП, даже если у сотрудника
                        // нет чатов за период; пустые значения отображаются как «—».
                        const rowIndicators = row.indicators;
                        const hasIndicatorData = rowIndicators.some((ind) => ind.tone !== 'empty');
                        const neutral = !hasIndicatorData;
                        const rowClass = failed ? 'is-bad' : neutral ? 'is-empty' : 'is-good';
                        const fgStateLabel = row.fgStatus === 'met'
                          ? 'цель достигнута'
                          : row.fgStatus === 'partial'
                            ? 'частично (50%)'
                            : row.fgStatus === 'below'
                              ? 'ниже цели'
                              : 'нет оценки';
                        const csatStateLabel = row.csatMet === null
                          ? 'нет оценки'
                          : row.csatMet
                            ? 'цель достигнута'
                            : 'ниже цели';
                        const impactTitle = failed
                          ? `${mpspAverage?.averaged ? 'Средний недобор за день' : 'Недобор к цели'}: −${fmtScore(row.loss)} · FG: ${fmtMpspKpiValue(row.fg)} (${fgStateLabel}) · CSAT: ${fmtMpspKpiValue(row.csat)} (${csatStateLabel})`
                          : `${mpspAverage?.averaged ? 'Средний вклад за день' : 'Вклад в итог'}: +${fmtScore(row.earned)}`;
                        return (
                          <div
                            className={`mpsp-detail-row ${rowClass}`}
                            key={row.id || row.name}
                          >
                            <div className="mpsp-detail-row-head">
                              <span className="mpsp-detail-name" title={row.name}>{row.name}</span>
                              <span
                                className={`mpsp-detail-impact ${failed ? 'is-bad' : neutral ? 'is-empty' : 'is-good'}`}
                                title={impactTitle}
                              >
                                {failed ? `−${fmtScore(row.loss)}` : neutral ? '—' : `+${fmtScore(row.earned)}`}
                              </span>
                            </div>
                            {rowIndicators.length ? (
                              <div className="mpsp-detail-indicators" aria-label={`Показатели МПСП: ${row.name}`}>
                                {rowIndicators.map((ind) => {
                                  const chipLabel = MPSP_CHIP_TITLES[ind.key] || ind.title;
                                  const selectedClass = mpspDetailIndicator === ind.key ? ' is-selected' : '';
                                  const drillPhrase = ind.kind === 'fg'
                                    ? 'проблемные аудиты FG'
                                    : ind.kind === 'csat'
                                      ? 'проблемные чаты CSAT'
                                      : `проблемные чаты по показателю «${MPSP_FILTER_TITLES[ind.kind] || ind.title}»`;
                                  const drillListPhrase = ind.kind === 'fg'
                                    ? 'проблемных аудитов FG'
                                    : ind.kind === 'csat'
                                      ? 'проблемных чатов CSAT'
                                      : `проблемных чатов по показателю «${MPSP_FILTER_TITLES[ind.kind] || ind.title}»`;
                                  const indTitle = displayMpspIndicatorTitle(ind.key, ind.title);
                                  const chipTitle = `${indTitle}: ${ind.valueText} · ${ind.detailLabel}`
                                    + (ind.clickable
                                      ? ` · нажмите, чтобы открыть ${drillPhrase}`
                                      : '');
                                  if (ind.clickable) {
                                    return (
                                      <button
                                        type="button"
                                        key={ind.key}
                                        className={`mpsp-detail-chip is-${ind.tone} is-clickable${selectedClass}`}
                                        title={chipTitle}
                                        onClick={() => setMpspDrill({
                                          kind: ind.kind,
                                          employeeId: row.id,
                                          employeeName: row.name,
                                        })}
                                        aria-label={`${row.name}: ${indTitle} ${ind.valueText}. Открыть список ${drillListPhrase}`}
                                      >
                                        <span className="mpsp-detail-chip-title">{chipLabel}</span>
                                        <b>{ind.valueText}</b>
                                      </button>
                                    );
                                  }
                                  return (
                                    <span
                                      key={ind.key}
                                      className={`mpsp-detail-chip is-${ind.tone}${selectedClass}`}
                                      title={chipTitle}
                                    >
                                      <span className="mpsp-detail-chip-title">{chipLabel}</span>
                                      <b>{ind.valueText}</b>
                                    </span>
                                  );
                                })}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </details>
          </>
        )}
      </Card>

      {activeChatLineKey ? (
        <Card className="chat-banner">
          <div className="chat-banner-title">Чаты</div>
          <div className="chat-banner-row">
            <div className="chat-banner-tiles">
              {chatTiles.map(({ key, value, icon: Icon }) => (
                <div className="chat-tile" key={key}>
                  <span
                    className="chat-tile-sticker"
                    aria-hidden="true"
                    style={{ color: CHAT_METRICS[key].color }}
                  >
                    <span className="chat-tile-sticker-glyph">
                      <Icon strokeWidth={1.4} />
                    </span>
                  </span>
                  <div className="chat-tile-content">
                    <div className="chat-tile-value">{value != null ? fmtNum(value) : '—'}</div>
                    <div className="chat-tile-label">{CHAT_METRICS[key].label}</div>
                  </div>
                </div>
              ))}
            </div>
            <button type="button" className="btn-primary chat-banner-open" onClick={() => onNavigate('chats')}>
              Открыть раздел <ArrowRight size={14} />
            </button>
          </div>
        </Card>
      ) : null}

      <Card className="absence-card">
        <CardHeader
          title="Отсутствия"
          actions={
            <div className="absence-controls">
              <label className="select-wrap select-wrap-compact absence-group-select">
                <select
                  className="select"
                  value={absenceGroupOption?.value || ''}
                  onChange={(e) => setAbsenceGroupRaw(e.target.value)}
                  aria-label="Группа для отсутствий"
                >
                  <option value="">Все группы</option>
                  {activeLine.groups.map((group) => (
                    <option key={group.value} value={group.value}>{group.label}</option>
                  ))}
                </select>
              </label>
              <MonthPeriodPicker
                value={activePeriodKey}
                periods={periods}
                onChange={(nextKey) => setPeriodKey(nextKey)}
                showLabel={false}
              />
            </div>
          }
        />
        <div className="absence-layout">
          <div className="absence-panel absence-structure-panel">
            <div className="absence-panel-head">
              <span className="absence-panel-title">Структура событий</span>
            </div>
            <div className="absence-donut">
              <div className="absence-donut-chart">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      isAnimationActive={false}
                      data={pieData}
                      dataKey="value"
                      nameKey="name"
                      innerRadius="64%"
                      outerRadius="90%"
                      paddingAngle={3}
                      cornerRadius={5}
                      stroke="none"
                    >
                      {pieData.map((entry) => (
                        <Cell key={entry.key} fill={entry.fill} />
                      ))}
                    </Pie>
                    <Tooltip content={<ChartTooltip />} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="absence-donut-center">
                  <div className="absence-donut-total">{fmtNum(summary.total)}</div>
                  <div className="absence-donut-caption">событий</div>
                </div>
              </div>
              <div className="absence-legend">
                {CATEGORY_KEYS.map((key) => {
                  const meta = CATEGORY_META[key];
                  const value = summary.byCategory[key];
                  return (
                    <div className="absence-legend-row" key={key}>
                      <span className="absence-legend-dot" style={{ background: meta.color }} />
                      <span className="absence-legend-name">{meta.label}</span>
                      <span className="absence-legend-value">{fmtNum(value)}</span>
                      <span className="absence-legend-pct">{pct(value, summary.total)}%</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="absence-main">
            <div className="absence-tiles" aria-label="Сводные показатели отсутствий">
              {absenceTiles.map((tile) => {
                const prevValue = tile.key === 'total'
                  ? prevPeriod?.totalEvents
                  : prevPeriod?.byCategory?.[tile.key];
                const d = deltaVs(prevValue, tile.value);
                const isGood = d !== null ? d < 0 : true;
                return (
                  <button
                    type="button"
                    key={tile.key}
                    className="absence-tile"
                    style={{ '--tile-color': tile.color }}
                    onClick={tile.onClick}
                    title={tile.title}
                    aria-label={`${tile.label}: ${fmtNum(tile.value)}. ${tile.title}`}
                  >
                    <span className="absence-tile-head">
                      <span className="absence-tile-name">
                        <i className="absence-tile-dot" style={{ background: tile.color }} />
                        {tile.label}
                      </span>
                    </span>
                    <span className="absence-tile-value">{fmtNum(tile.value)}</span>
                    <span className="absence-tile-meta">
                      {d !== null ? (
                        <span className={`absence-tile-delta ${isGood ? 'is-good' : 'is-bad'}`}>
                          {d >= 0 ? <ArrowUpRight size={12} /> : <ArrowDownRight size={12} />}
                          {d > 0 ? '+' : ''}{d}%
                          <em title={prevPeriod?.label ? `к ${prevPeriod.label}` : undefined}>к пред.</em>
                        </span>
                      ) : <span className="absence-tile-delta is-muted">—</span>}
                      <span className="absence-tile-share">
                        {tile.key === 'total' ? 'за период' : `${pct(tile.value, summary.total)}%`}
                      </span>
                    </span>
                    <ProgressBar
                      value={tile.key === 'total' ? 100 : pct(tile.value, summary.total)}
                      color={tile.color}
                      height={4}
                    />
                  </button>
                );
              })}
            </div>

            <div className="absence-panel absence-dept-panel">
              <div className="absence-panel-head">
                <span className="absence-panel-title">События по подразделениям</span>
              </div>
              {deptData.length === 0 ? (
                <EmptyState
                  title="Событий нет"
                  text="За выбранный период и фильтр отсутствий нет."
                />
              ) : (
                <div className="chart-box absence-dept-chart" style={{ height: 210 }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={deptData}
                      layout="vertical"
                      margin={{ top: 2, right: 16, bottom: 0, left: 2 }}
                      barCategoryGap="24%"
                    >
                      <CartesianGrid horizontal={false} stroke="rgba(148,163,184,0.12)" />
                      <XAxis
                        type="number"
                        allowDecimals={false}
                        tick={{ fill: '#8b98b8', fontSize: 11 }}
                        axisLine={false}
                        tickLine={false}
                      />
                      <YAxis
                        type="category"
                        dataKey="label"
                        width={118}
                        tick={{ fill: '#c7d0e6', fontSize: 11.5 }}
                        axisLine={false}
                        tickLine={false}
                      />
                      <Tooltip
                        cursor={{ fill: 'rgba(124,140,255,0.07)' }}
                        content={<ChartTooltip />}
                      />
                      <Bar isAnimationActive={false}
                        dataKey="vacation"
                        stackId="events"
                        name="Отпуска"
                        fill={CATEGORY_META.vacation.color}
                        radius={[4, 0, 0, 4]}
                      />
                      <Bar isAnimationActive={false}
                        dataKey="sick_leave"
                        stackId="events"
                        name="Больничные"
                        fill={CATEGORY_META.sick_leave.color}
                      />
                      <Bar isAnimationActive={false}
                        dataKey="timeoff"
                        stackId="events"
                        name="Отгулы"
                        fill={CATEGORY_META.timeoff.color}
                      />
                      <Bar isAnimationActive={false}
                        dataKey="downtime"
                        stackId="events"
                        name="Простой"
                        fill={CATEGORY_META.downtime.color}
                        radius={[0, 4, 4, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="absence-panel absence-trend-panel">
          <div className="absence-panel-head">
            <span className="absence-panel-title">Динамика по месяцам</span>
          </div>
          <div className="chart-box absence-trend-chart" style={{ height: 132 }}>
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trend} margin={{ top: 6, right: 14, bottom: 0, left: 0 }}>
                <defs>
                  <linearGradient id="absenceTrendFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#7c8cff" stopOpacity={0.42} />
                    <stop offset="100%" stopColor="#7c8cff" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke="rgba(148,163,184,0.12)" />
                <XAxis
                  dataKey="label"
                  tick={{ fill: '#8b98b8', fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  allowDecimals={false}
                  width={40}
                  tick={{ fill: '#8b98b8', fontSize: 10.5 }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip content={<ChartTooltip />} />
                <Area
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="total"
                  name="Событий"
                  stroke="#7c8cff"
                  strokeWidth={2.2}
                  fill="url(#absenceTrendFill)"
                  activeDot={{ r: 4, strokeWidth: 0, fill: '#a5b0ff' }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </Card>

      <MpspDrillModal
        drill={mpspDrill}
        employee={mpspDrillEmployee}
        kpiMeta={mpspKpiMeta}
        fgThreshold={mpspFgThreshold}
        csatThreshold={mpspCsatThreshold}
        row={mpspDrillRow}
        indicator={mpspDrillIndicator}
        indicatorDef={mpspDrillDef}
        periodLabel={mpspDetailPeriodLabel}
        onClose={() => setMpspDrill(null)}
      />
    </div>
  );
}
